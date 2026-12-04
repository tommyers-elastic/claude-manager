// Discovers and incrementally parses transcripts. Read-only with respect to
// Claude's files: it only ever stats, reads and watches them.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Db, FileRow } from './db.ts'
import {
  applyEntry, applySubagentEntry, newSessionAcc, newSubagentAcc, parseLine, splitLines,
  type SessionAcc, type SubagentAcc, type TextRow,
} from './parse.ts'

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const AGENT_RE = /^agent-([A-Za-z0-9_-]{1,64})\.jsonl$/
const CHUNK = 4 * 1024 * 1024
const SESSION_ACC_V = 10
const SUB_ACC_V = 4

export interface SubagentMeta {
  agentType: string | null
  description: string | null
  model: string | null
  toolUseId: string | null
  finished: boolean | null
  stoppedByUser: boolean
}

export interface IndexerEvents {
  session(info: { sessionId: string; root: string; projectDir: string; path: string; size: number; mtimeMs: number; acc: SessionAcc }): void
  subagent(info: { sessionId: string; agentId: string; path: string; mtimeMs: number; acc: SubagentAcc; meta: SubagentMeta | null }): void
  removed(info: { sessionId: string; agentId: string | null }): void
  progress(done: number, total: number): void
}

interface Found { path: string; root: string; sessionId: string; agentId: string | null; projectDir: string; mtimeMs: number; size: number }

/** Redact things that look like credentials before they reach the search index. */
const SECRET_PATTERNS: RegExp[] = [
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:bearer|token|apikey|api_key|password|passwd|secret)\s*[:=]\s*["']?[A-Za-z0-9_\-./+=]{12,}/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT
  /(?<=(?:^|[\s'"=])(?:-u|--user)(?:\s+|=)['"]?)[^\s:'"$]+:[^\s'"]+/g, // curl -u user:pass
  /(?<=[a-z][a-z0-9+.-]*:\/\/)[^\s/:@'"]+:[^\s/@'"]+(?=@)/gi, // scheme://user:pass@host
]
/** Bump when SECRET_PATTERNS change: text indexed under older patterns is rebuilt. */
export const REDACT_VERSION = '3'

export function redact(text: string): string {
  let t = text
  for (const re of SECRET_PATTERNS) t = t.replace(re, '[redacted]')
  return t
}

export class Indexer {
  private rows = new Map<string, FileRow>()
  private watchers: fs.FSWatcher[] = []
  private timers = new Map<string, NodeJS.Timeout>()
  private queue: Promise<void> = Promise.resolve()
  private reconcileTimer: NodeJS.Timeout | null = null
  excludeDirs: string[] = []
  searchToolOutput = false

  private db: Db
  private roots: string[]
  private ev: IndexerEvents

  constructor(db: Db, roots: string[], ev: IndexerEvents) {
    this.db = db
    this.roots = roots
    this.ev = ev
    for (const r of db.allFiles()) this.rows.set(r.path, r)
  }

  /** Initial pass: emit cached state immediately, then parse what changed, newest first. */
  async start() {
    const found = this.discover()
    const live = new Set(found.map((f) => f.path))
    // Forget files that vanished while we weren't running.
    for (const p of [...this.rows.keys()]) if (!live.has(p) && isGone(p)) this.forget(p)
    // Emit cached state first so the UI is populated instantly on restart.
    for (const f of found) {
      const row = this.rows.get(f.path)
      if (row) this.emitCached(f, row)
    }
    // Watch first so changes during a long initial pass aren't missed.
    this.watch()
    found.sort((a, b) => b.mtimeMs - a.mtimeMs)
    // Main transcripts before subagents of the same recency.
    let done = 0
    this.ev.progress(0, found.length)
    for (const f of found) {
      await this.enqueue(() => this.process(f))
      done++
      if (done % 10 === 0 || done === found.length) this.ev.progress(done, found.length)
      await new Promise((r) => setImmediate(r)) // keep the server responsive
    }
    this.reconcileTimer = setInterval(() => this.reconcile(), 60_000)
  }

  stop() {
    for (const w of this.watchers) w.close()
    if (this.reconcileTimer) clearInterval(this.reconcileTimer)
    for (const t of this.timers.values()) clearTimeout(t)
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const p = this.queue.then(fn).catch((e) => console.error('[indexer]', e?.message ?? e))
    this.queue = p
    return p
  }

  private discover(): Found[] {
    const out: Found[] = []
    for (const root of this.roots) {
      const projects = path.join(root, 'projects')
      for (const proj of safeReaddir(projects)) {
        const projDir = path.join(projects, proj.name)
        if (!proj.isDirectory()) continue
        for (const ent of safeReaddir(projDir)) {
          if (ent.isFile() && ent.name.endsWith('.jsonl')) {
            const sid = ent.name.slice(0, -6)
            if (!UUID_RE.test(sid)) continue
            const f = this.statFound(path.join(projDir, ent.name), root, sid, null, projDir)
            if (f) out.push(f)
          } else if (ent.isDirectory() && UUID_RE.test(ent.name)) {
            const subDir = path.join(projDir, ent.name, 'subagents')
            for (const s of safeReaddir(subDir)) {
              const m = s.isFile() ? AGENT_RE.exec(s.name) : null
              if (!m) continue
              const f = this.statFound(path.join(subDir, s.name), root, ent.name, m[1], projDir)
              if (f) out.push(f)
            }
          }
        }
      }
    }
    return out
  }

  private statFound(p: string, root: string, sessionId: string, agentId: string | null, projectDir: string): Found | null {
    try {
      const st = fs.lstatSync(p)
      if (!st.isFile()) return null // never follow symlinks
      return { path: p, root, sessionId, agentId, projectDir, mtimeMs: st.mtimeMs, size: st.size }
    } catch {
      return null
    }
  }

  /** Map a changed path to what it belongs to. */
  private classify(p: string): Found | null {
    for (const root of this.roots) {
      const projects = path.join(root, 'projects') + path.sep
      if (!p.startsWith(projects)) continue
      const rel = p.slice(projects.length).split(path.sep)
      const projectDir = path.join(projects, rel[0])
      if (rel.length === 2 && rel[1].endsWith('.jsonl') && UUID_RE.test(rel[1].slice(0, -6))) {
        return this.statFound(p, root, rel[1].slice(0, -6), null, projectDir) ?? this.ghost(p, root, rel[1].slice(0, -6), null, projectDir)
      }
      if (rel.length === 4 && UUID_RE.test(rel[1]) && rel[2] === 'subagents') {
        const m = AGENT_RE.exec(rel[3]) ?? /^agent-([A-Za-z0-9_-]{1,64})\.meta\.json$/.exec(rel[3])
        if (!m) return null
        const jsonl = path.join(projectDir, rel[1], 'subagents', `agent-${m[1]}.jsonl`)
        return this.statFound(jsonl, root, rel[1], m[1], projectDir) ?? this.ghost(jsonl, root, rel[1], m[1], projectDir)
      }
    }
    return null
  }

  /** A path that no longer exists (deleted): size -1 marks it. */
  private ghost(p: string, root: string, sessionId: string, agentId: string | null, projectDir: string): Found {
    return { path: p, root, sessionId, agentId, projectDir, mtimeMs: 0, size: -1 }
  }

  private watch() {
    for (const root of this.roots) {
      const projects = path.join(root, 'projects')
      try {
        const w = fs.watch(projects, { recursive: true, persistent: true }, (_type, name) => {
          if (!name) return
          const p = path.join(projects, name.toString())
          this.debounce(p)
        })
        w.on('error', (e) => console.error('[watch]', e.message))
        this.watchers.push(w)
      } catch (e: any) {
        console.error(`[watch] cannot watch ${projects}: ${e.message}; relying on periodic rescans`)
      }
    }
  }

  private debounce(p: string) {
    const f = this.classify(p)
    if (!f) return
    const key = f.path
    clearTimeout(this.timers.get(key))
    this.timers.set(key, setTimeout(() => {
      this.timers.delete(key)
      const fresh = this.classify(key) ?? f
      void this.enqueue(() => this.process(fresh, true))
    }, 250))
  }

  /** Catch anything the watcher missed (events can be dropped under load). */
  private reconcile() {
    const found = this.discover()
    const live = new Set(found.map((f) => f.path))
    for (const p of [...this.rows.keys()]) {
      // Only forget files that are really gone (a failed directory read is not deletion).
      if (!live.has(p)) void this.enqueue(async () => { if (isGone(p)) this.forget(p) })
    }
    for (const f of found) {
      const r = this.rows.get(f.path)
      if (!r || r.size !== f.size || r.mtime_ms !== f.mtimeMs) void this.enqueue(() => this.process(f))
    }
  }

  private forget(p: string, r = this.rows.get(p)) {
    if (!r) return
    this.rows.delete(p)
    this.db.deleteFile(p)
    if (r.kind === 'main') this.db.clearTexts(r.session_id)
    this.ev.removed({ sessionId: r.session_id, agentId: r.agent_id })
  }

  private emitCached(f: Found, row: FileRow) {
    try {
      const acc = JSON.parse(row.state)
      if (row.kind === 'main') {
        if (acc?.v !== SESSION_ACC_V) return
        this.ev.session({ sessionId: f.sessionId, root: f.root, projectDir: f.projectDir, path: f.path, size: row.size, mtimeMs: row.mtime_ms, acc })
      } else {
        if (acc?.v !== SUB_ACC_V) return
        this.ev.subagent({ sessionId: f.sessionId, agentId: f.agentId!, path: f.path, mtimeMs: row.mtime_ms, acc, meta: readMeta(f.path) })
      }
    } catch {}
  }

  private async process(f: Found, fromWatch = false) {
    if (f.size < 0) {
      // Deleted (subagent meta-only changes also land here if the jsonl is gone).
      if (isGone(f.path)) this.forget(f.path)
      return
    }
    const row = this.rows.get(f.path)
    const isMain = f.agentId === null
    const rowVersionOk = (r: FileRow) => {
      try { return JSON.parse(r.state)?.v === (isMain ? SESSION_ACC_V : SUB_ACC_V) } catch { return false }
    }
    // "Unchanged" only counts if the cached state came from this parser version.
    const unchanged = row && row.size === f.size && row.mtime_ms === f.mtimeMs && rowVersionOk(row)
    if (unchanged) {
      // Subagent meta.json may change without the transcript changing.
      if (fromWatch && f.agentId) this.emitCached(f, row)
      return
    }

    let acc: any = null
    let offset = 0
    if (row) {
      try { acc = JSON.parse(row.state) } catch { acc = null }
      offset = row.offset
      const versionOk = isMain ? acc?.v === SESSION_ACC_V : acc?.v === SUB_ACC_V
      // Parser upgrade, shrunk file, or a replaced/rewritten file: start over.
      if (!versionOk || f.size < row.offset || (await fingerprint(f.path, row.offset)) !== row.fp) { acc = null; offset = 0 }
    }
    if (!acc) {
      acc = isMain ? newSessionAcc(f.sessionId) : newSubagentAcc(f.agentId!)
      offset = 0
      if (isMain) this.db.clearTexts(f.sessionId)
    }

    const texts: TextRow[] = []
    const sink = isMain ? { text: (t: TextRow) => texts.push(t), toolOutput: this.searchToolOutput } : undefined
    let fh: fs.promises.FileHandle | null = null
    try {
      fh = await fs.promises.open(f.path, 'r')
      const st = await fh.stat()
      const end = st.size
      let pos = offset
      while (pos < end) {
        const len = Math.min(CHUNK, end - pos)
        const buf = Buffer.alloc(len)
        const { bytesRead } = await fh.read(buf, 0, len, pos)
        if (bytesRead <= 0) break
        let { lines, consumed } = splitLines(buf.subarray(0, bytesRead))
        if (consumed === 0) {
          // One line longer than a chunk: grow until it ends or the file does.
          if (bytesRead < CHUNK) break // partial last line still being written
          const big = await readLine(fh, pos, end)
          if (!big) break
          lines = [big.line]
          consumed = big.consumed
        }
        for (const line of lines) {
          const e = parseLine(line)
          if (!e) continue
          if (isMain) applyEntry(acc, e, sink)
          else applySubagentEntry(acc, e)
        }
        pos += consumed
      }
      offset = pos
      f = { ...f, size: st.size, mtimeMs: st.mtimeMs }
    } catch (e: any) {
      if (e?.code === 'ENOENT') { this.forget(f.path); return }
      throw e
    } finally {
      await fh?.close()
    }

    const newRow: FileRow = {
      path: f.path, root: f.root, session_id: f.sessionId, agent_id: f.agentId, kind: isMain ? 'main' : 'sub',
      mtime_ms: f.mtimeMs, size: f.size, offset, fp: await fingerprint(f.path, offset), state: JSON.stringify(acc),
    }
    this.db.tx(() => {
      this.db.putFile(newRow)
      if (isMain && texts.length && !this.isExcluded(acc.cwd)) {
        this.db.addTexts(f.sessionId, texts.map((t) => ({ ...t, text: redact(t.text).slice(0, 20_000) })))
      }
    })
    this.rows.set(f.path, newRow)

    if (isMain) {
      this.ev.session({ sessionId: f.sessionId, root: f.root, projectDir: f.projectDir, path: f.path, size: f.size, mtimeMs: f.mtimeMs, acc })
    } else {
      this.ev.subagent({ sessionId: f.sessionId, agentId: f.agentId!, path: f.path, mtimeMs: f.mtimeMs, acc, meta: readMeta(f.path) })
    }
  }

  private isExcluded(cwd: string | null): boolean {
    if (!cwd) return false
    return this.excludeDirs.some((d) => cwd === d || cwd.startsWith(d.endsWith('/') ? d : d + '/'))
  }

  /** Rebuild the search index from scratch (after changing exclusions). */
  async reindexAll() {
    await this.enqueue(async () => {
      this.db.db.exec('DELETE FROM messages')
      // Dropping the cached row makes process() start from byte 0 with a fresh
      // accumulator (reusing the old one would double-count every token).
      for (const r of [...this.rows.values()]) if (r.kind === 'main') this.rows.delete(r.path)
    })
    for (const f of this.discover()) await this.enqueue(() => this.process(f))
  }
}

async function readLine(fh: fs.promises.FileHandle, start: number, end: number): Promise<{ line: string; consumed: number } | null> {
  const parts: Buffer[] = []
  let pos = start
  while (pos < end) {
    const len = Math.min(CHUNK, end - pos)
    const buf = Buffer.alloc(len)
    const { bytesRead } = await fh.read(buf, 0, len, pos)
    if (bytesRead <= 0) return null
    const nl = buf.subarray(0, bytesRead).indexOf(0x0a)
    if (nl >= 0) {
      parts.push(buf.subarray(0, nl))
      return { line: Buffer.concat(parts).toString('utf8'), consumed: pos + nl + 1 - start }
    }
    parts.push(buf.subarray(0, bytesRead))
    pos += bytesRead
    if (pos - start > 256 * 1024 * 1024) return null // absurd line: give up
  }
  return null
}

function isGone(p: string): boolean {
  try { fs.lstatSync(p); return false } catch (e: any) { return e?.code === 'ENOENT' || e?.code === 'ENOTDIR' }
}

/** inode + hash of the 64 bytes before offset. Changes if the file was replaced or rewritten. */
async function fingerprint(p: string, offset: number): Promise<string | null> {
  let fh: fs.promises.FileHandle | null = null
  try {
    fh = await fs.promises.open(p, 'r')
    const st = await fh.stat()
    const len = Math.min(64, offset)
    const buf = Buffer.alloc(len)
    if (len) await fh.read(buf, 0, len, offset - len)
    return `${st.ino}:${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16)}`
  } catch {
    return null
  } finally {
    await fh?.close()
  }
}

function safeReaddir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

export function readMeta(jsonlPath: string): SubagentMeta | null {
  try {
    const raw = JSON.parse(fs.readFileSync(jsonlPath.replace(/\.jsonl$/, '.meta.json'), 'utf8'))
    const s = (v: unknown) => (typeof v === 'string' && v ? v : null)
    return {
      agentType: s(raw.agentType),
      description: s(raw.description),
      model: s(raw.model),
      toolUseId: s(raw.toolUseId),
      finished: typeof raw.finished === 'boolean' ? raw.finished : null,
      stoppedByUser: raw.stoppedByUser === true,
    }
  } catch {
    return null
  }
}
