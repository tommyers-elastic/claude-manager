// Claude Code hooks: an observe-only receiver, and an opt-in installer that
// edits ~/.claude/settings.json.
//
// Installer rules: show a diff first; back the file up; only ever append our
// own entries next to existing ones; identify ours by URL (adding unknown keys
// could make Claude Code reject the whole settings file); write atomically and
// verify the result parses, restoring the backup if not.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { APP_DIR, writePrivate } from './config.ts'
import { UUID_RE } from './providers/ids.ts'

/** Lifecycle, notification and compaction events. Tool events stay off: they fire on every call. */
export const HOOK_EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'Stop', 'Notification', 'PreCompact', 'SubagentStop'] as const

const HOOK_TOKEN_PATH = path.join(APP_DIR, 'hook-token')
const BACKUP_DIR = path.join(APP_DIR, 'backups')

/** A separate token for hooks: it lives in settings.json, so it must not unlock the UI. */
export function loadHookToken(): string {
  try {
    const t = fs.readFileSync(HOOK_TOKEN_PATH, 'utf8').trim()
    if (/^[A-Za-z0-9_-]{32,}$/.test(t)) return t
  } catch {}
  const t = crypto.randomBytes(24).toString('base64url')
  writePrivate(HOOK_TOKEN_PATH, t + '\n')
  return t
}

export const hookUrlPrefix = (port: number) => `http://127.0.0.1:${port}/hook/`

interface HookHandler { type?: string; url?: string; [k: string]: unknown }
interface MatcherGroup { matcher?: string; hooks?: HookHandler[]; [k: string]: unknown }
type Settings = { hooks?: Record<string, MatcherGroup[]>; [k: string]: unknown }

/** Ours on any port, so entries left behind by a port change can still be removed. */
const OUR_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}\/hook\/[A-Za-z0-9_-]{32,}$/
const isOurs = (h: HookHandler, _port?: number) => h?.type === 'http' && typeof h.url === 'string' && OUR_URL.test(h.url)

/** The real file, so a symlinked settings.json (dotfiles) is edited in place, not replaced. */
export function settingsPath(root: string) {
  const p = path.join(root, 'settings.json')
  try { return fs.realpathSync(p) } catch { return p }
}

function readSettings(file: string): { raw: string; data: Settings } {
  let raw = ''
  try { raw = fs.readFileSync(file, 'utf8') } catch (e: any) { if (e.code !== 'ENOENT') throw e }
  const data = raw.trim() ? JSON.parse(raw) : {}
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('settings.json is not a JSON object')
  return { raw, data }
}

/** Installed for every event with the current token (an old token counts as not installed). */
export function hooksInstalled(root: string, port: number, token: string): boolean {
  try {
    const { data } = readSettings(settingsPath(root))
    const url = hookUrlPrefix(port) + token
    return HOOK_EVENTS.every((ev) => (data.hooks?.[ev] ?? []).some((g) => (g.hooks ?? []).some((h) => h?.type === 'http' && h.url === url)))
  } catch {
    return false
  }
}

function withoutOurs(data: Settings, port: number): Settings {
  const next: Settings = structuredClone(data)
  if (!next.hooks) return next
  for (const [ev, groups] of Object.entries(next.hooks)) {
    if (!Array.isArray(groups)) continue
    const kept = groups
      .map((g) => (Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter((h) => !isOurs(h, port)) } : g))
      .filter((g) => !Array.isArray(g?.hooks) || g.hooks.length > 0)
    if (kept.length) next.hooks[ev] = kept
    else delete next.hooks[ev]
  }
  if (Object.keys(next.hooks).length === 0) delete next.hooks
  return next
}

function withOurs(data: Settings, port: number, token: string): Settings {
  const next = withoutOurs(data, port)
  next.hooks ??= {}
  for (const ev of HOOK_EVENTS) {
    const groups = Array.isArray(next.hooks[ev]) ? next.hooks[ev] : []
    // Short timeout: if the manager hangs, a session must never wait on it.
    groups.push({ hooks: [{ type: 'http', url: hookUrlPrefix(port) + token, timeout: 3 }] })
    next.hooks[ev] = groups
  }
  return next
}

export function plan(root: string, port: number, token: string, install: boolean) {
  const file = settingsPath(root)
  const { raw, data } = readSettings(file)
  const next = install ? withOurs(data, port, token) : withoutOurs(data, port)
  // Keep the file's own indentation so the diff is only our change.
  const indent = /\n([ \t]+)"/.exec(raw)?.[1] ?? '  '
  const after = JSON.stringify(next, null, indent) + '\n'
  const before = raw || '{}\n'
  // The diff shown in the UI must not reveal the hook token.
  const mask = (s: string) => s.replace(/(\/hook\/)[A-Za-z0-9_-]{32,}/g, '$1<hook-token>')
  // Semantic comparison: never rewrite a file only to reformat it.
  const changed = JSON.stringify(data) !== JSON.stringify(next)
  return { file, before, after, diff: changed ? lineDiff(mask(before), mask(after)) : '', changed }
}

export function apply(root: string, port: number, token: string, install: boolean): { ok: boolean; message: string; backupPath?: string } {
  const p = plan(root, port, token, install)
  if (!p.changed) return { ok: true, message: install ? 'Hooks were already installed.' : 'No manager hooks to remove.' }
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 })
  const backupPath = path.join(BACKUP_DIR, `settings.json.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`)
  fs.writeFileSync(backupPath, p.before, { mode: 0o600 })
  const mode = (() => { try { return fs.statSync(p.file).mode & 0o777 } catch { return 0o600 } })()
  const tmp = path.join(path.dirname(p.file), `.settings.json.claude-manager.${process.pid}.tmp`)
  try {
    fs.writeFileSync(tmp, p.after, { mode })
    fs.renameSync(tmp, p.file)
    JSON.parse(fs.readFileSync(p.file, 'utf8')) // verify
  } catch (e: any) {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    fs.writeFileSync(p.file, p.before, { mode })
    return { ok: false, message: `Write failed and the original was restored: ${e.message}`, backupPath }
  }
  return {
    ok: true,
    message: install
      ? 'Installed. Running sessions pick up hook changes; the poller still covers anything hooks miss.'
      : 'Removed the manager hooks. Your other hooks are untouched.',
    backupPath,
  }
}

/** Minimal line diff (LCS) rendered as unified-style lines with 2 lines of context. */
export function lineDiff(a: string, b: string): string {
  const x = a.split('\n'), y = b.split('\n')
  const n = x.length, m = y.length
  if (n * m > 4_000_000) return '(file too large to diff)'
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  const ops: [' ' | '-' | '+', string][] = []
  let i = 0, j = 0
  while (i < n && j < m) {
    if (x[i] === y[j]) { ops.push([' ', x[i]]); i++; j++ }
    else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push(['-', x[i++]])
    else ops.push(['+', y[j++]])
  }
  while (i < n) ops.push(['-', x[i++]])
  while (j < m) ops.push(['+', y[j++]])
  const keep = new Set<number>()
  ops.forEach(([op], k) => { if (op !== ' ') for (let d = -2; d <= 2; d++) keep.add(k + d) })
  const out: string[] = []
  let last = -1
  ops.forEach(([op, line], k) => {
    if (!keep.has(k)) return
    if (last >= 0 && k > last + 1) out.push('…')
    out.push(`${op} ${line}`)
    last = k
  })
  return out.join('\n')
}

/** Normalised view of a hook POST body. Every field is optional and checked. */
export function parseHookEvent(body: unknown): { sessionId: string; event: string; detail?: string } | null {
  if (!body || typeof body !== 'object') return null
  const b = body as Record<string, unknown>
  const sid = typeof b.session_id === 'string' ? b.session_id : null
  const event = typeof b.hook_event_name === 'string' ? b.hook_event_name.slice(0, 64) : null
  if (!sid || !event || !UUID_RE.test(sid)) return null
  const s = (k: string) => (typeof b[k] === 'string' ? (b[k] as string) : null)
  const detail =
    event === 'Notification' ? [s('notification_type'), s('message')].filter(Boolean).join(': ')
    : event === 'SessionStart' ? s('source')
    : event === 'SessionEnd' ? s('reason')
    : event === 'PreCompact' ? s('trigger')
    : event === 'SubagentStop' ? s('agent_type')
    : null
  return { sessionId: sid, event, detail: detail ? detail.slice(0, 300) : undefined }
}
