// Live state from Claude Code's supported CLI. Processes are spawned with
// execFile (no shell) and fixed arguments only.

import { execFile } from 'node:child_process'
import type { BgState, DaemonHealth, LiveStatus } from '../shared/types.ts'
import { UUID_RE } from './indexer.ts'

export interface LiveEntry {
  sessionId: string
  pid: number | null
  cwd: string | null
  kind: 'interactive' | 'background' | null
  startedAt: string | null
  name: string | null
  status: LiveStatus | null
  waitingFor: string | null
  bgId: string | null
  bgState: BgState | null
}

function run(cmd: string, args: string[], timeoutMs = 15_000, root?: string): Promise<{ stdout: string; stderr: string; code: number }> {
  const env = root ? { ...process.env, CLAUDE_CONFIG_DIR: root } : process.env
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') || (err && !stdout ? String(err.message) : ''), code })
    })
  })
}

const LIVE_STATUSES = new Set(['busy', 'waiting', 'idle'])
const BG_STATES = new Set(['working', 'blocked', 'done', 'failed', 'stopped'])

export function parseAgents(json: string): LiveEntry[] {
  const arr = JSON.parse(json)
  if (!Array.isArray(arr)) throw new Error('agents --json did not return an array')
  const out: LiveEntry[] = []
  for (const a of arr) {
    if (!a || typeof a !== 'object') continue
    const sessionId = typeof a.sessionId === 'string' && UUID_RE.test(a.sessionId) ? a.sessionId : null
    if (!sessionId) continue
    out.push({
      sessionId,
      pid: Number.isInteger(a.pid) && a.pid > 0 ? a.pid : null,
      cwd: typeof a.cwd === 'string' ? a.cwd : null,
      kind: a.kind === 'interactive' || a.kind === 'background' ? a.kind : null,
      startedAt: typeof a.startedAt === 'number' ? new Date(a.startedAt).toISOString() : typeof a.startedAt === 'string' ? a.startedAt : null,
      name: typeof a.name === 'string' ? a.name : null,
      status: LIVE_STATUSES.has(a.status) ? a.status : null,
      waitingFor: typeof a.waitingFor === 'string' ? a.waitingFor : null,
      bgId: typeof a.id === 'string' && /^[\w-]{1,128}$/.test(a.id) ? a.id : null,
      bgState: BG_STATES.has(a.state) ? a.state : null,
    })
  }
  return out
}

/** Poll one config root (CLAUDE_CONFIG_DIR may name several; the CLI takes one). */
export async function pollAgents(root?: string): Promise<LiveEntry[]> {
  const r = await run('claude', ['agents', '--json', '--all'], 15_000, root)
  if (r.code !== 0) throw new Error(`claude agents failed (${r.code}): ${r.stderr.slice(0, 300)}`)
  return parseAgents(r.stdout)
}

export async function daemonStatus(root?: string): Promise<DaemonHealth> {
  const r = await run('claude', ['daemon', 'status'], 10_000, root)
  const text = (r.stdout || r.stderr).trim()
  const first = text.split('\n')[0] ?? ''
  const running = r.code === 0 && !/not running/i.test(first)
  const warning = /warning:\s*(.*)/i.exec(text)?.[1]
  return { running, detail: warning ? `${first}. ${warning}` : first || 'unknown', checkedAt: new Date().toISOString() }
}

export async function claudeVersion(): Promise<string | null> {
  const r = await run('claude', ['--version'], 10_000)
  return r.code === 0 ? (r.stdout.trim().split(/\s+/)[0] ?? null) : null
}

/** Controlling terminal of a process, for "where is this session open". */
export async function ttyOf(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null
  const r = await run('ps', ['-o', 'tty=', '-p', String(pid)], 5000)
  const t = r.stdout.trim()
  return r.code === 0 && t && t !== '??' ? (t.startsWith('/dev/') ? t : `/dev/${t}`) : null
}

/** Is this pid still alive? (signal 0 checks without sending anything) */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e: any) {
    return e?.code === 'EPERM'
  }
}
