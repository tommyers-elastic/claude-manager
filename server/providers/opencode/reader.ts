// Keeps the Store in step with opencode's database: a full read at start, then
// a cheap check every few seconds (PRAGMA data_version, which changes when any
// other connection commits) and a re-read of only the sessions whose change key
// moved. Works whether or not opencode is running.
//
// Read-only, always: the database is opened with readOnly and query_only, so
// nothing is written, migrated or checkpointed. A busy or locked database just
// means trying again next tick. A missing database is one log line, not an error.

import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { IndexerEvents } from '../../indexer.ts'
import { buildSession, type Node } from './map.ts'
import { isBusy, readMessages, readSessions, readSignatures, SIG_BROKEN, tables, type OcSession } from './schema.ts'

type Events = Pick<IndexerEvents, 'session' | 'subagent' | 'removed'>

interface Group { root: OcSession; children: OcSession[] }

/**
 * Sessions grouped under their top-level ancestor. A child whose parent is
 * gone (or a cycle) stands on its own as a top-level session.
 */
export function groupSessions(sessions: OcSession[]): Map<string, Group> {
  const byId = new Map(sessions.map((s) => [s.id, s]))
  const rootOf = (s: OcSession): OcSession => {
    let cur = s
    const seen = new Set<string>([s.id])
    while (cur.parentId && byId.has(cur.parentId) && !seen.has(cur.parentId)) {
      cur = byId.get(cur.parentId)!
      seen.add(cur.id)
    }
    return cur
  }
  const groups = new Map<string, Group>()
  for (const s of sessions) {
    const r = rootOf(s)
    let g = groups.get(r.id)
    if (!g) groups.set(r.id, (g = { root: r, children: [] }))
    if (r !== s) g.children.push(s)
  }
  return groups
}

/** Context limits from opencode's cached model list, re-read when the file changes. */
export class ModelLimits {
  private mtimeMs = -1
  private checkedAt = 0
  private data: Record<string, any> | null = null
  private file: string
  constructor(file: string) { this.file = file }

  of(model: string): number | null {
    this.refresh()
    const i = model.indexOf('/')
    if (i <= 0 || !this.data) return null
    const lim = this.data[model.slice(0, i)]?.models?.[model.slice(i + 1)]?.limit
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
    // What opencode compacts against: the input limit, else the window less the output reserve.
    const limit = n(lim?.input) || (n(lim?.context) ? n(lim.context) - n(lim.output) : 0)
    return limit >= 1000 ? limit : null
  }

  private refresh() {
    if (Date.now() - this.checkedAt < 60_000) return
    this.checkedAt = Date.now()
    try {
      const st = fs.statSync(this.file)
      if (st.mtimeMs === this.mtimeMs) return
      this.mtimeMs = st.mtimeMs
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      this.data = raw && typeof raw === 'object' ? raw : null
    } catch {
      this.data = null
    }
  }
}

export class OpencodeReader {
  readonly file: string
  readonly dir: string
  private ev: Events
  private limits: Pick<ModelLimits, 'of'>
  private intervalMs: number
  private db: DatabaseSync | null = null
  private ino = 0
  private dataVersion: number | null = null
  /** Top-level session id -> change key of it and its children. */
  private sigs = new Map<string, string>()
  private subsOf = new Map<string, Set<string>>()
  /** Session id (top-level or child) -> its top-level session id, as of the last read. */
  private roots = new Map<string, string>()
  private timer: NodeJS.Timeout | null = null
  private busy = false
  private said = new Set<string>() // log lines already printed

  constructor(dir: string, ev: Events, limits: Pick<ModelLimits, 'of'>, intervalMs = 3000) {
    this.dir = dir
    this.ev = ev
    this.limits = limits
    this.intervalMs = intervalMs
    this.file = path.join(dir, 'opencode.db')
  }

  /** First full read (resolves when done), then polling. */
  async start() {
    await this.sync()
    this.timer = setInterval(() => void this.sync(), this.intervalMs)
    this.timer.unref()
  }

  /**
   * The top-level session a session belongs to (itself, for a top-level one):
   * the row its live state shows on. Null for a session not read yet, which
   * would otherwise appear as a row of its own until the next read.
   */
  rootOf(id: string): string | null {
    return this.roots.get(id) ?? null
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.close()
  }

  private once(key: string, msg: string, err = false) {
    if (this.said.has(key)) return
    this.said.add(key)
    ;(err ? console.error : console.log)(msg)
  }

  private close() {
    try { this.db?.close() } catch {}
    this.db = null
    this.dataVersion = null
  }

  /** Open (or reopen, if the file was replaced). False when there is no database. */
  private open(): boolean {
    let st: fs.Stats
    try {
      st = fs.statSync(this.file)
    } catch {
      this.once('missing', `[opencode] no database at ${this.file}; opencode sessions will appear once it exists`)
      this.close()
      for (const id of [...this.sigs.keys()]) this.removeRoot(id)
      return false
    }
    if (this.db && st.ino === this.ino) return true
    this.close()
    this.db = new DatabaseSync(this.file, { readOnly: true, timeout: 10 })
    this.db.exec('PRAGMA query_only = ON')
    this.ino = st.ino
    this.once(`open:${st.ino}`, `[opencode] reading ${this.file} (read-only)`)
    return true
  }

  async sync() {
    if (this.busy) return
    this.busy = true
    try {
      if (!this.open()) return
      const db = this.db!
      const dv = Number((db.prepare('PRAGMA data_version').get() as { data_version: number }).data_version)
      if (dv === this.dataVersion) return
      await this.load(db)
      this.dataVersion = dv
      this.said.delete('error')
    } catch (e: any) {
      if (isBusy(e)) return // opencode is writing: next tick
      this.once('error', `[opencode] ${e?.message ?? e}`, true)
      this.close() // the schema may have changed under us: reopen next tick
    } finally {
      this.busy = false
    }
  }

  private async load(db: DatabaseSync) {
    const t = tables(db)
    if (!t.has('session') && !t.has('session_v2')) {
      for (const id of [...this.sigs.keys()]) this.removeRoot(id)
      return
    }
    const sessions = readSessions(db, t)
    const sigs = readSignatures(db, t)
    const groups = groupSessions(sessions)

    for (const id of [...this.sigs.keys()]) if (!groups.has(id)) this.removeRoot(id)
    this.roots = new Map([...groups.values()].flatMap((g) => [g.root, ...g.children].map((c) => [c.id, g.root.id] as [string, string])))

    const sigOf = (g: Group) =>
      (sigs.get(SIG_BROKEN) ?? '') + [g.root, ...[...g.children].sort((a, b) => a.id.localeCompare(b.id))].map((s) => `${s.id}=${sigs.get(s.id) ?? ''}`).join('|')
    const changed = [...groups.values()]
      .map((g) => ({ g, sig: sigOf(g) }))
      .filter(({ g, sig }) => this.sigs.get(g.root.id) !== sig)
      .sort((a, b) => (b.g.root.updated ?? 0) - (a.g.root.updated ?? 0)) // newest first

    let slice = Date.now()
    for (const { g, sig } of changed) {
      this.emit(g, (s) => this.messages(db, s, t))
      this.sigs.set(g.root.id, sig)
      // Keep the server responsive through a large first read.
      if (Date.now() - slice > 30) {
        await new Promise((r) => setImmediate(r))
        slice = Date.now()
      }
    }
  }

  private messages(db: DatabaseSync, s: OcSession, t: Set<string>): Node {
    try {
      return { session: s, messages: readMessages(db, s, t) }
    } catch (e: any) {
      if (isBusy(e)) throw e
      // Unexpected shape: the session row's own totals still give a usable row.
      this.once(`msg:${e?.message}`, `[opencode] couldn't read messages (${e?.message}); showing session totals only`, true)
      return { session: s, messages: null }
    }
  }

  private emit(g: Group, read: (s: OcSession) => Node) {
    const built = buildSession(read(g.root), g.children.map(read), (m) => this.limits.of(m))
    const id = g.root.id
    const now = new Set(built.subs.map((x) => x.agentId))
    for (const old of this.subsOf.get(id) ?? []) if (!now.has(old)) this.ev.removed({ sessionId: id, agentId: old })
    this.subsOf.set(id, now)
    this.ev.session({ sessionId: id, root: this.dir, projectDir: '', path: '', size: 0, mtimeMs: built.mtimeMs, acc: built.acc })
    for (const x of built.subs) this.ev.subagent({ sessionId: id, agentId: x.agentId, path: '', mtimeMs: x.mtimeMs, acc: x.acc, meta: x.meta })
  }

  private removeRoot(id: string) {
    for (const sub of this.subsOf.get(id) ?? []) this.ev.removed({ sessionId: id, agentId: sub })
    this.ev.removed({ sessionId: id, agentId: null })
    this.subsOf.delete(id)
    this.sigs.delete(id)
  }
}
