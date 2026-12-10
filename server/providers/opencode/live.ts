// opencode live state, from its background service through its own CLI
// (`opencode api`, which authenticates itself). Processes are spawned with
// execFile and fixed arguments; the only variable part is a session id that
// has passed OPENCODE_ID_RE.
//
// `opencode api` starts the background service when it isn't running (its
// connection code calls service.ensure). This app must never do that, so every
// poll asks `opencode service status` first (discovery only: it prints the URL,
// or "stopped") and stops there unless the service is up. A service stopping in
// the ~50 ms between the two calls could still be restarted by the second one;
// there is no flag to rule that out (`--server <url>` needs a password this app
// doesn't have).
//
// One poll is: status, the busy list, then a permission and a form check for
// each busy session (capped, see checkOrder). Calls time out after 2.5 s. A session blocked on a permission prompt or a
// question is still listed as running, so idle sessions need no checks.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { LiveEntry } from '../types.ts'
import { OPENCODE_ID_RE } from '../ids.ts'

/** Busy sessions checked for a pending prompt per poll; any beyond show as busy. */
export const MAX_CHECKS = 6

// Logging off for our calls: each one would otherwise add a "cli starting" line
// to opencode's own log every poll. And a background poll never self-updates.
const ENV = { ...process.env, OPENCODE_LOG_LEVEL: 'error', OPENCODE_DISABLE_AUTOUPDATE: '1' }

export type Run = (bin: string, args: string[], timeoutMs?: number) => Promise<{ ok: boolean; stdout: string; err: string }>

/** Short: a local call answers in ~50 ms, and a hung one must not stall the poll loop. */
const CALL_TIMEOUT_MS = 2500

const run: Run = (bin, args, timeoutMs = CALL_TIMEOUT_MS) => {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: ENV }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout ?? ''), err: (String(stderr ?? '').trim() || String(err?.message ?? '')).slice(0, 300) })
    })
  })
}

// ---- finding the binary

export interface Binary {
  path: string
  /** Found on PATH, so a terminal can run plain `opencode`. */
  onPath: boolean
}

const isExec = (p: string) => {
  try {
    fs.accessSync(p, fs.constants.X_OK)
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/**
 * CLAUDE_MANAGER_OPENCODE_BIN when set (empty turns opencode live status off),
 * else opencode on PATH, else its installer's default location. Null when none.
 */
export function findBinary(
  envPath = process.env.PATH ?? '', home = os.homedir(), exists = isExec, override = process.env.CLAUDE_MANAGER_OPENCODE_BIN,
): Binary | null {
  if (override !== undefined) return override && path.isAbsolute(override) && exists(override) ? { path: override, onPath: false } : null
  for (const dir of envPath.split(':')) {
    if (!dir || !path.isAbsolute(dir)) continue
    const p = path.join(dir, 'opencode')
    if (exists(p)) return { path: p, onPath: true }
  }
  const p = path.join(home, '.opencode', 'bin', 'opencode')
  return exists(p) ? { path: p, onPath: false } : null
}

let cached: { bin: Binary | null; at: number } | null = null
/** Re-checked once a minute, so installing opencode later is picked up without a restart. */
export function binary(): Binary | null {
  if (!cached || Date.now() - cached.at > 60_000) cached = { bin: findBinary(), at: Date.now() }
  return cached.bin
}

// ---- parsing (pure, tested)

/** The service URL when `opencode service status` says it's running, else null ("stopped" or anything unexpected). */
export function parseServiceStatus(out: string): string | null {
  const first = out.trim().split('\n')[0]?.trim() ?? ''
  return /^https?:\/\/\S+$/.test(first) ? first : null
}

/** Ids from `GET /api/session/active` (`{"data": {"ses_…": {"type": "running"}}}`). Throws on an unknown shape. */
export function parseActive(json: string): string[] {
  const body = JSON.parse(json)
  const data = body && typeof body === 'object' ? body.data : null
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('session/active: unexpected response')
  return Object.keys(data).filter((id) => OPENCODE_ID_RE.test(id))
}

/** One line of text for the UI: no control characters, bounded. */
function clean(s: string, max = 140): string {
  const t = s.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/** "shell permission (echo hi)", from a Permission.Request. */
export function permissionText(p: any): string {
  if (typeof p?.message === 'string' && p.message.trim()) return clean(p.message)
  const action = typeof p?.action === 'string' && p.action.trim() ? p.action.trim() : 'tool'
  const res = Array.isArray(p?.resources) ? p.resources.filter((r: unknown) => typeof r === 'string').join(', ') : ''
  return clean(`${action} permission${res ? ` (${res})` : ''}`)
}

/**
 * "question: <text>", from a Form.Info. The question tool titles every form
 * "Questions", so the first field's description (else its title) says more.
 */
export function formText(f: any): string {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null)
  const field = Array.isArray(f?.fields) ? f.fields[0] : null
  const text = str(field?.description) ?? str(field?.title) ?? str(f?.title)
  return clean(`question${text ? `: ${text}` : ''}`)
}

/**
 * What a session is waiting for, from `GET /api/session/{id}/permission` or
 * `/form` (`{"data": [...]}`), or null when nothing is pending or the response
 * isn't understood. Items naming another session are ignored.
 */
export function parsePending(json: string, sessionId: string, kind: 'permission' | 'form'): string | null {
  let body: any
  try {
    body = JSON.parse(json)
  } catch {
    return null
  }
  const items = Array.isArray(body?.data) ? body.data : []
  const hit = items.find((x: any) => x && typeof x === 'object' && (x.sessionID === undefined || x.sessionID === sessionId))
  if (!hit) return null
  return kind === 'permission' ? permissionText(hit) : formText(hit)
}

export type RootOf = (id: string) => string | null

/**
 * Live entries, one per top-level session. A busy child session (a subagent)
 * makes its parent's row busy, and a prompt pending in a child makes it
 * waiting. Sessions `rootOf` doesn't know yet are left out until the history
 * reader has seen them. Ids are validated again: `rootOf` reads the database.
 */
export function buildEntries(active: string[], waiting: Map<string, string>, rootOf: RootOf = (id) => id): LiveEntry[] {
  const out = new Map<string, LiveEntry>()
  for (const id of active) {
    const root = OPENCODE_ID_RE.test(id) ? rootOf(id) : null
    if (!root || !OPENCODE_ID_RE.test(root)) continue
    const e: LiveEntry = out.get(root) ?? {
      sessionId: root, provider: 'opencode', pid: null, cwd: null, kind: null, startedAt: null, name: null,
      status: 'busy', waitingFor: null, bgId: null, bgState: null,
    }
    const w = waiting.get(id)
    // The session's own prompt wins over a subagent's.
    if (w && (e.status !== 'waiting' || id === root)) {
      e.status = 'waiting'
      e.waitingFor = id === root ? w : `subagent: ${w}`
    }
    out.set(root, e)
  }
  return [...out.values()]
}

// ---- polling

/** Consecutive API failures (with the service reported running) before live entries are cleared. */
export const MAX_FAILURES = 3

/**
 * Which busy sessions get a prompt check this tick, at most `max`: those that
 * were waiting last tick first (so a prompt doesn't flicker away when the cap
 * bites), then top-level sessions before subagents, then by id for a stable order.
 */
export function checkOrder(active: string[], wasWaiting: ReadonlySet<string> | ReadonlyMap<string, unknown>, rootOf: RootOf, max = MAX_CHECKS): string[] {
  const rank = (id: string) => (wasWaiting.has(id) ? 0 : rootOf(id) === id ? 1 : 2)
  return [...active].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0)).slice(0, max)
}

/** One session's check: the prompt text, null for none, or 'failed' when a call didn't answer. */
export type CheckResult = string | null | 'failed'

/**
 * Waiting text per busy session. A failed check, or one skipped by the cap,
 * keeps last tick's waiting state instead of downgrading it to busy: an API
 * hiccup must not make "Needs you" flap (and re-notify).
 */
export function resolveWaiting(active: string[], checks: Map<string, CheckResult>, prev: ReadonlyMap<string, string>): Map<string, string> {
  const out = new Map<string, string>()
  for (const id of active) {
    const c = checks.get(id)
    if (typeof c === 'string' && c !== 'failed') out.set(id, c)
    else if ((c === 'failed' || c === undefined) && prev.has(id)) out.set(id, prev.get(id)!)
  }
  return out
}

/**
 * Polls opencode, keeping what it needs across ticks: last waiting states, and
 * a failure count. After a failed busy-list call it backs off (2 s, 4 s, …,
 * 30 s), keeping the last entries; after MAX_FAILURES in a row it clears them,
 * so a broken API can't leave sessions stuck as busy.
 */
export class OpencodePoller {
  private waiting = new Map<string, string>()
  private last: LiveEntry[] = []
  private failures = 0
  private retryAt = 0
  private bin: () => Binary | null
  private run: Run
  private rootOf: RootOf
  private now: () => number

  constructor(deps: { bin: () => Binary | null; rootOf: RootOf; run?: Run; now?: () => number }) {
    this.bin = deps.bin
    this.rootOf = deps.rootOf
    this.run = deps.run ?? run
    this.now = deps.now ?? Date.now
  }

  private reset(): LiveEntry[] {
    this.waiting.clear()
    this.last = []
    this.failures = 0
    this.retryAt = 0
    return []
  }

  async poll(): Promise<LiveEntry[]> {
    const bin = this.bin()
    if (!bin) return this.reset() // not installed (or turned off): nothing is live
    if (this.now() < this.retryAt) return this.last
    const status = await this.run(bin.path, ['service', 'status'])
    if (!status.ok || !parseServiceStatus(status.stdout)) return this.reset() // not running: never start it

    let active: string[]
    try {
      const act = await this.run(bin.path, ['api', 'GET', '/api/session/active'])
      if (!act.ok) throw new Error(`opencode api session/active failed: ${act.err}`)
      active = parseActive(act.stdout)
    } catch (e) {
      this.failures++
      this.retryAt = this.now() + Math.min(30_000, 2000 * 2 ** (this.failures - 1))
      if (this.failures >= MAX_FAILURES) {
        this.waiting.clear()
        this.last = []
        return []
      }
      throw e // the caller keeps the last state and logs it
    }
    this.failures = 0
    this.retryAt = 0

    const checks = new Map<string, CheckResult>()
    await Promise.all(checkOrder(active, this.waiting, this.rootOf).map(async (id) => {
      const [perm, form] = await Promise.all([
        this.run(bin.path, ['api', 'GET', `/api/session/${id}/permission`]),
        this.run(bin.path, ['api', 'GET', `/api/session/${id}/form`]),
      ])
      const text = (perm.ok ? parsePending(perm.stdout, id, 'permission') : null) ?? (form.ok ? parsePending(form.stdout, id, 'form') : null)
      checks.set(id, text ?? (perm.ok && form.ok ? null : 'failed'))
    }))
    this.waiting = resolveWaiting(active, checks, this.waiting)
    this.last = buildEntries(active, this.waiting, this.rootOf)
    return this.last
  }
}

export async function opencodeVersion(): Promise<string | null> {
  const bin = binary()
  if (!bin) return null
  const r = await run(bin.path, ['--version'], 10_000)
  return r.ok ? (/\d+\.\d+\.\d+[\w.+-]*/.exec(r.stdout)?.[0] ?? null) : null
}
