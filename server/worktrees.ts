// Git worktrees of the repositories sessions ran in. Read-only: git runs with
// GIT_OPTIONAL_LOCKS=0 (status won't rewrite the index), fsmonitor off (a
// repo's config can't make it run a program), fixed arguments, no shell. The
// app never removes a worktree; it shows the command to copy.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { RepoWorktrees, SessionRow, WorktreeInfo, WorktreesReport, WorktreeStatus } from '../shared/types.ts'
import { SAFE_PATH } from './launcher.ts'
import { shellQuote } from './store.ts'

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
const GIT_SAFE = ['-c', 'core.fsmonitor=false']

function git(cwd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...GIT_SAFE, ...args], { env: GIT_ENV, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (e, stdout, stderr) =>
      resolve({ ok: !e, out: String(stdout ?? ''), err: (String(stderr ?? '') || String(e?.message ?? '')).trim().slice(0, 300) }),
    )
  })
}

interface RawWorktree { path: string; head: string | null; branch: string | null; locked: boolean; prunable: boolean; bare: boolean }

export function parseWorktreeList(out: string): RawWorktree[] {
  const list: RawWorktree[] = []
  for (const block of out.split(/\n\n+/)) {
    let w: RawWorktree | null = null
    for (const line of block.split('\n')) {
      const [k, ...rest] = line.split(' ')
      const v = rest.join(' ')
      if (k === 'worktree') w = { path: v, head: null, branch: null, locked: false, prunable: false, bare: false }
      else if (!w) continue
      else if (k === 'HEAD') w.head = v.slice(0, 12)
      else if (k === 'branch') w.branch = v.replace(/^refs\/heads\//, '')
      else if (k === 'locked') w.locked = true
      else if (k === 'prunable') w.prunable = true
      else if (k === 'bare') w.bare = true
    }
    if (w && !w.bare) list.push(w)
  }
  return list
}

/** `git status --porcelain=v2 --branch` -> counts. */
export function parseStatus(p: string, out: string): WorktreeStatus {
  const s: WorktreeStatus = { path: p, changed: 0, untracked: 0, ahead: null, behind: null, upstream: null }
  for (const line of out.split('\n')) {
    if (!line) continue
    if (line.startsWith('# branch.upstream ')) s.upstream = line.slice(18)
    else if (line.startsWith('# branch.ab ')) {
      const m = /\+(\d+) -(\d+)/.exec(line)
      if (m) { s.ahead = Number(m[1]); s.behind = Number(m[2]) }
    } else if (line.startsWith('?')) s.untracked++
    else if (!line.startsWith('#') && !line.startsWith('!')) s.changed++
  }
  return s
}

export class Worktrees {
  private cache: { at: number; key: string; report: WorktreesReport } | null = null
  private known = new Set<string>()

  private rows: () => SessionRow[]
  private staleDays: () => number | null
  private touched: (sessionId: string) => string[]
  constructor(rows: () => SessionRow[], staleDays: () => number | null, touched: (sessionId: string) => string[]) {
    this.rows = rows
    this.staleDays = staleDays
    this.touched = touched
  }

  async report(): Promise<WorktreesReport> {
    const rows = this.rows()
    // Every repository a session ran in, main checkout or worktree.
    const mains = new Set<string>()
    for (const r of rows) {
      const root = r.repoRoot
      if (root && SAFE_PATH.test(root)) mains.add(root)
    }
    const key = [...mains].sort().join('\n')
    if (this.cache && this.cache.key === key && Date.now() - this.cache.at < 30_000) return this.cache.report

    const days = this.staleDays()
    const cutoff = days == null ? null : Date.now() - days * 86_400_000
    const repos: RepoWorktrees[] = []
    const known = new Set<string>()
    for (const mainRoot of [...mains].sort()) {
      const name = path.basename(mainRoot)
      if (!fs.existsSync(mainRoot)) { repos.push({ mainRoot, name, worktrees: [], error: 'Repository no longer exists' }); continue }
      const r = await git(mainRoot, ['worktree', 'list', '--porcelain'], 10_000)
      if (!r.ok) { repos.push({ mainRoot, name, worktrees: [], error: r.err || 'git worktree list failed' }); continue }
      const raw = parseWorktreeList(r.out)
      // A path belongs to the deepest worktree containing it (.claude/worktrees/*
      // live inside the main checkout). A session used a worktree if it started
      // there or edited files there: sessions often start in the main checkout
      // and work in a worktree.
      const ownerOf = (p: string) => {
        let best: string | null = null
        for (const w of raw) if ((p === w.path || p.startsWith(w.path + '/')) && (!best || w.path.length > best.length)) best = w.path
        return best
      }
      const used = new Map<string, Set<SessionRow>>()
      const mark = (w: string | null, s: SessionRow) => { if (w) (used.get(w) ?? used.set(w, new Set()).get(w)!).add(s) }
      for (const s of rows) {
        if (s.cwd) mark(ownerOf(s.cwd), s)
        for (const f of this.touched(s.sessionId)) mark(ownerOf(f), s)
      }
      const worktrees: WorktreeInfo[] = raw.map((w, i) => {
        const isMain = i === 0 // git lists the main worktree first
        const mine = [...(used.get(w.path) ?? [])]
        mine.sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''))
        const last = mine[0]?.lastActivityAt ?? null
        const withPr = mine.find((s) => s.pr && (!w.branch || s.gitBranch === w.branch))
        const exists = fs.existsSync(w.path)
        known.add(w.path)
        return {
          path: w.path,
          name: path.basename(w.path),
          isMain,
          branch: w.branch,
          head: w.head,
          exists,
          locked: w.locked,
          prunable: w.prunable || !exists,
          claudeManaged: w.path.includes('/.claude/worktrees/'),
          sessions: mine.length,
          lastSessionAt: last,
          latestSessionId: mine[0]?.sessionId ?? null,
          pr: withPr?.pr ?? null,
          stale: !isMain && cutoff != null && (!last || Date.parse(last) < cutoff),
          removeCommand: isMain ? null : `git -C ${shellQuote(mainRoot)} worktree remove ${shellQuote(w.path)}`,
        }
      })
      repos.push({ mainRoot, name, worktrees })
    }
    for (const p of known) this.known.add(p)
    const goneSessions = rows
      .filter((r) => r.cwd && r.cwdExists === false)
      .map((r) => ({ sessionId: r.sessionId, label: r.userLabel ?? r.label, cwd: r.cwd!, lastActivityAt: r.lastActivityAt }))
      .sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''))
    const report = { repos, goneSessions, checkedAt: new Date().toISOString() }
    this.cache = { at: Date.now(), key, report }
    return report
  }

  /**
   * Just the linked worktrees of every known repository (cheap: one
   * `git worktree list` per repository), for tagging session rows.
   */
  async linked(): Promise<{ path: string; name: string; branch: string | null }[]> {
    const mains = new Set<string>()
    for (const r of this.rows()) if (r.repoRoot && SAFE_PATH.test(r.repoRoot)) mains.add(r.repoRoot)
    const out: { path: string; name: string; branch: string | null }[] = []
    for (const m of mains) {
      if (!fs.existsSync(m)) continue
      const r = await git(m, ['worktree', 'list', '--porcelain'], 10_000)
      if (!r.ok) continue
      for (const w of parseWorktreeList(r.out).slice(1)) out.push({ path: w.path, name: path.basename(w.path), branch: w.branch })
    }
    for (const w of out) this.known.add(w.path)
    return out
  }

  /** Status of one worktree. Only worktree paths git has listed are accepted. */
  async status(p: string): Promise<WorktreeStatus | null> {
    if (!this.known.has(p)) return null
    if (!fs.existsSync(p)) return { path: p, changed: 0, untracked: 0, ahead: null, behind: null, upstream: null, error: 'Directory no longer exists' }
    const r = await git(p, ['status', '--porcelain=v2', '--branch'], 30_000)
    if (!r.ok) return { path: p, changed: 0, untracked: 0, ahead: null, behind: null, upstream: null, error: r.err || 'git status failed' }
    return parseStatus(p, r.out)
  }
}
