import { useEffect, useRef, useState } from 'preact/hooks'
import type { RepoWorktrees, WorktreeInfo, WorktreeStatus, WorktreesReport } from '../../../shared/types.ts'
import { copyWithToast, safeHttpUrl } from '../actions.ts'
import { api } from '../api.ts'
import { exactTime, relTime, shortPath } from '../format.ts'
import { drawerId, home, meta, now, rows, selectedId, view, worktreeFilter } from '../store.ts'
import { CopyIcon } from './Table.tsx'

/** git status takes ~2 s per worktree in a large repo: a few at a time. */
const STATUS_CONCURRENCY = 3

function useWorktrees() {
  const [report, setReport] = useState<WorktreesReport | null>(null)
  const [status, setStatus] = useState<Map<string, WorktreeStatus>>(new Map())
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const seq = useRef(0)

  const load = async () => {
    const n = ++seq.current
    setLoading(true)
    try {
      const r = await api.worktrees()
      if (n !== seq.current) return
      setReport(r)
      setError(null)
      setStatus(new Map())
      // Linked worktrees first: they are the ones you might clean up.
      const paths = r.repos
        .flatMap((x) => x.worktrees)
        .filter((w) => w.exists)
        .sort((a, b) => Number(a.isMain) - Number(b.isMain))
        .map((w) => w.path)
      let i = 0
      const worker = async () => {
        while (i < paths.length && n === seq.current) {
          const p = paths[i++]
          const st = await api.worktreeStatus(p).catch(
            (e: Error): WorktreeStatus => ({ path: p, changed: 0, untracked: 0, ahead: null, behind: null, upstream: null, error: e.message }),
          )
          if (n === seq.current) setStatus((m) => new Map(m).set(p, st))
        }
      }
      await Promise.all(Array.from({ length: STATUS_CONCURRENCY }, worker))
    } catch (err) {
      if (n === seq.current) setError((err as Error).message)
    } finally {
      if (n === seq.current) setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    return () => {
      seq.current++
    }
  }, [])
  return { report, status, error, loading, reload: load }
}

function openSession(id: string | null) {
  if (!id || !rows.value.has(id)) return
  selectedId.value = id
  drawerId.value = id
}

function StatusCell({ w, st }: { w: WorktreeInfo; st: WorktreeStatus | undefined }) {
  if (!w.exists) return <span class="wt-state bad">directory gone</span>
  if (!st)
    return (
      <span class="faint checking">
        <span class="spinner" aria-hidden="true" /> checking
      </span>
    )
  if (st.error) return <span class="muted" title={st.error}>couldn't check</span>
  const parts: { text: string; warn: boolean; title?: string }[] = []
  if (st.changed) parts.push({ text: `${st.changed} changed`, warn: true })
  if (st.untracked) parts.push({ text: `${st.untracked} untracked`, warn: true })
  if (st.ahead) parts.push({ text: `↑${st.ahead} unpushed`, warn: true, title: `${st.ahead} commit(s) not on ${st.upstream}` })
  if (st.behind) parts.push({ text: `↓${st.behind}`, warn: false, title: `${st.behind} commit(s) behind ${st.upstream}` })
  if (!st.upstream && w.branch) parts.push({ text: 'no upstream', warn: true, title: 'The branch has never been pushed' })
  if (!parts.length) return <span class="wt-state ok">clean</span>
  return (
    <span class="wt-status">
      {parts.map((p) => (
        <span key={p.text} class={p.warn ? 'wt-state warn' : 'muted'} title={p.title}>
          {p.text}
        </span>
      ))}
    </span>
  )
}

/** Safe to remove: exists, nothing uncommitted, nothing unpushed. Unknown counts as not safe. */
function isClean(st: WorktreeStatus | undefined) {
  return !!st && !st.error && !st.changed && !st.untracked && !st.ahead && !!st.upstream
}

function WorktreeRow({ w, st }: { w: WorktreeInfo; st: WorktreeStatus | undefined }) {
  const pr = w.pr && safeHttpUrl(w.pr.url)
  return (
    <tr class={w.stale ? 'wt-row dim' : 'wt-row'}>
      <td class="wt-name">
        <div class="wt-title">
          <strong>{w.name}</strong>
          {w.isMain && <span class="tag">main</span>}
          {w.claudeManaged && <span class="tag" title="Created by Claude Code under .claude/worktrees">claude</span>}
          {w.locked && <span class="tag" title="git worktree lock: protected from prune and remove">locked</span>}
          {w.stale && (
            <span class="tag stale" title={`No session found using it in the last ${meta.value?.config.staleDays ?? '?'} days`}>
              stale
            </span>
          )}
        </div>
        <div class="muted small wt-path" title={w.path}>
          {shortPath(w.path, home.value)}
        </div>
      </td>
      <td class="wt-branch">
        <span class="branch-name">{w.branch ?? (w.head ? `detached ${w.head.slice(0, 8)}` : '—')}</span>
        {pr && (
          <a class="pr" href={pr} target="_blank" rel="noreferrer noopener">
            #{w.pr!.number}
          </a>
        )}
      </td>
      <td>
        {w.lastSessionAt ? (
          <button class="link-btn" onClick={() => openSession(w.latestSessionId)} title={`Open the latest session · ${exactTime(w.lastSessionAt)}`}>
            {relTime(w.lastSessionAt, now.value)}
          </button>
        ) : (
          <span class="muted" title="No session started here or edited files here (shell-only use isn't tracked)">
            none found
          </span>
        )}
        {w.sessions > 1 && !w.isMain && (
          <>
            {' · '}
            <button
              class="link-btn small"
              title="List these sessions"
              onClick={() => {
                worktreeFilter.value = w.path
                view.value = 'sessions'
              }}
            >
              {w.sessions} sessions
            </button>
          </>
        )}
        {w.sessions > 1 && w.isMain && <span class="muted small"> · {w.sessions} sessions</span>}
      </td>
      <td>
        <StatusCell w={w} st={st} />
      </td>
      <td class="wt-actions">
        {w.removeCommand && (
          <button
            class={`btn small wt-remove${isClean(st) && w.stale ? ' suggest' : ''}`}
            title={
              isClean(st)
                ? `Copies the command (runs nothing): ${w.removeCommand}`
                : `Copies the command (runs nothing): ${w.removeCommand}\ngit will refuse while there are uncommitted changes; check unpushed commits first.`
            }
            onClick={() => void copyWithToast(w.removeCommand!, 'Remove command')}
          >
            <CopyIcon /> Copy remove
          </button>
        )}
      </td>
    </tr>
  )
}

function RepoSection({ repo, status }: { repo: RepoWorktrees; status: Map<string, WorktreeStatus> }) {
  const linked = repo.worktrees.filter((w) => !w.isMain).length
  return (
    <section class="card wt-repo">
      <div class="card-head">
        <h3>{repo.name}</h3>
        <span class="faint small">{linked} linked</span>
        <span class="spacer" />
        <span class="faint small" title={repo.mainRoot}>
          {shortPath(repo.mainRoot, home.value)}
        </span>
      </div>
      {repo.error ? (
        <p class="note error">{repo.error}</p>
      ) : (
        <table class="mini wt-table card-table">
          <thead>
            <tr>
              <th>Worktree</th>
              <th>Branch</th>
              <th>Last session</th>
              <th>Git</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {repo.worktrees.map((w) => (
              <WorktreeRow key={w.path} w={w} st={status.get(w.path)} />
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

export function WorktreesView() {
  const { report, status, error, loading, reload } = useWorktrees()
  const withLinked = report?.repos.filter((r) => r.error || r.worktrees.some((w) => !w.isMain)) ?? []
  const plain = report?.repos.filter((r) => !r.error && !r.worktrees.some((w) => !w.isMain)) ?? []
  const linked = withLinked.flatMap((r) => r.worktrees.filter((w) => !w.isMain))
  const stale = linked.filter((w) => w.stale).length
  const checking = linked.filter((w) => w.exists && !status.has(w.path)).length

  return (
    <>
      <div class="toolbar page-head">
        <h2>
          Worktrees {report && <span class="num">{linked.length}</span>}
        </h2>
        {report && stale > 0 && <span class="tag stale">{stale} stale</span>}
        {checking > 0 && (
          <span class="faint small checking">
            <span class="spinner" aria-hidden="true" /> checking git status for {checking}
          </span>
        )}
        <span class="spacer" />
        {report && <span class="faint small">checked {relTime(report.checkedAt, now.value)}</span>}
        <button class="btn" onClick={() => void reload()} disabled={loading}>
          {loading ? <span class="spinner" aria-hidden="true" /> : null}
          Refresh
        </button>
      </div>
      <div class="page">
      {error && <p class="note error">{error}</p>}
      {report && (
        <>
          <p class="faint small page-note">
            Worktrees of the repositories your sessions worked in. A session, or any of its subagents, counts as using one
            if it read or edited files there. Read-only: the app runs <code>git worktree list</code> and{' '}
            <code>git status</code> and never removes anything; copy a remove command to run it yourself.
          </p>
          {withLinked.map((r) => (
            <RepoSection key={r.mainRoot} repo={r} status={status} />
          ))}
          {plain.length > 0 && (
            <p class="muted small wt-plain">
              No linked worktrees: {plain.map((r) => r.name).join(', ')}
            </p>
          )}
          {report.goneSessions.length > 0 && (
            <section class="card">
              <div class="card-head">
                <h3>Sessions in directories that no longer exist</h3>
                <span class="faint small">{report.goneSessions.length}</span>
              </div>
              <table class="mini card-table">
                <tbody>
                  {report.goneSessions.map((g) => (
                    <tr key={g.sessionId}>
                      <td>
                        <button class="link-btn" onClick={() => openSession(g.sessionId)}>
                          {g.label}
                        </button>
                      </td>
                      <td class="muted">{shortPath(g.cwd, home.value)}</td>
                      <td class="muted">{relTime(g.lastActivityAt, now.value)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </>
      )}
      </div>
    </>
  )
}
