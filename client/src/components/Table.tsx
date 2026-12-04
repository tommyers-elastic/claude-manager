import type { JSX } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import type { SessionRow } from '../../../shared/types.ts'
import { copyWithToast, safeHttpUrl, setMeta } from '../actions.ts'
import {
  STATUS_LABEL,
  bytes,
  compact,
  costText,
  costTitle,
  duration,
  exactTime,
  modelFamily,
  relTime,
  shortModel,
  shortPath,
  tokenBreakdown,
  totalTokens,
} from '../format.ts'
import {
  type ColumnId,
  type SortKey,
  applyPendingOrder,
  checked,
  drawerId,
  hiddenColumns,
  home,
  meta,
  movedAt,
  now,
  pendingUpdates,
  pointerActive,
  pointerOverTable,
  releaseFreeze,
  rows,
  selectedId,
  setChecked,
  showStale,
  shownSections,
  sort,
  staleHiddenCount,
  toggleChecked,
  visibleIds,
} from '../store.ts'

interface Column {
  id: ColumnId
  title: string
  sortKey?: SortKey
  className?: string
  cell: (r: SessionRow) => JSX.Element | string
}

export function StatusBadge({ r }: { r: SessionRow }) {
  return (
    <span class={`badge s-${r.status}`} title={r.waitingFor ?? STATUS_LABEL[r.status]}>
      <span class="dot" aria-hidden="true" />
      {STATUS_LABEL[r.status]}
    </span>
  )
}

/** A cwd abbreviated with ~, the repo name kept whole and the rest left to ellipsise. */
export function DirPath({ cwd, repo, gone }: { cwd: string; repo: string | null; gone?: boolean }) {
  const p = shortPath(cwd, home.value)
  let body: JSX.Element = <span class="dir-head">{p}</span>
  const i = repo ? p.lastIndexOf('/' + repo) : -1
  if (repo && i >= 0) {
    const tail = p.slice(i + 1 + repo.length)
    body = (
      <>
        <span class="dir-head muted">{p.slice(0, i + 1)}</span>
        <strong class="dir-repo">{repo}</strong>
        {tail && <span class="dir-tail muted">{tail}</span>}
      </>
    )
  }
  return <span class={`dir-path${gone ? ' gone' : ''}`}>{body}</span>
}

function DirCell({ r }: { r: SessionRow }) {
  if (!r.cwd) return <span class="muted">—</span>
  return (
    <span class="dir" title={r.cwd + (r.cwdExists === false ? '\n(directory no longer exists)' : '')}>
      <DirPath cwd={r.cwd} repo={r.worktree?.name ?? r.repoName} gone={r.cwdExists === false} />
      {r.worktree && (
        <span class="tag wt" title={`Git worktree "${r.worktree.name}" of ${shortPath(r.worktree.mainRoot, home.value)}`}>
          worktree
        </span>
      )}
      <button
        class="icon-btn copy"
        aria-label="Copy directory path"
        title="Copy path"
        onClick={(e) => {
          e.stopPropagation()
          void copyWithToast(r.cwd!, 'Path')
        }}
      >
        <CopyIcon />
      </button>
    </span>
  )
}

export function CopyIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="5" y="5" width="9" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4" />
      <path d="M3 11V3.5A1.5 1.5 0 0 1 4.5 2H11" fill="none" stroke="currentColor" stroke-width="1.4" />
    </svg>
  )
}

export function ContextBar({ r }: { r: SessionRow }) {
  const c = r.context
  const cfg = meta.value?.config
  if (c.tokens == null) return <span class="muted" title="No context data">—</span>
  const pct = c.pct
  const level = pct == null || !cfg ? '' : pct >= cfg.contextDangerPct ? 'danger' : pct >= cfg.contextWarnPct ? 'warn' : ''
  const assumed = c.limitSource === 'assumed'
  const title = [
    `Context at last request: ${c.tokens.toLocaleString()} tokens`,
    c.limit != null
      ? assumed
        ? `~ means the limit is assumed (${c.limit.toLocaleString()}): this model hasn't auto-compacted yet, which is how the real limit is learned.`
        : `Limit ${c.limit.toLocaleString()}, learned from this model's automatic compactions.`
      : 'Limit unknown',
    c.compactions
      ? `↻ ${c.compactions} compaction${c.compactions === 1 ? '' : 's'}${c.lastCompactedAt ? `, last ${exactTime(c.lastCompactedAt)}` : ''}`
      : 'Never compacted',
  ].join('\n')
  return (
    <span class="ctx" title={title}>
      <span class="ctx-bar" aria-hidden="true">
        <span class={`ctx-fill ${level}`} style={{ width: `${Math.min(100, pct ?? 0)}%` }} />
      </span>
      <span class="num">{compact(c.tokens)}</span>
      {pct != null && (
        <span class="num ctx-pct">
          {assumed ? '~' : ''}
          {Math.round(pct)}%
        </span>
      )}
      {c.compactions > 0 && <span class="muted num ctx-compactions">↻{c.compactions}</span>}
    </span>
  )
}

export function SubagentCell({ r }: { r: SessionRow }) {
  const s = r.subagents
  if (!s.running && !s.done && !s.failed) return <span class="muted">—</span>
  const parts: string[] = []
  if (s.running) parts.push(`${s.running} running`)
  if (s.done) parts.push(`${s.done} done`)
  if (s.failed) parts.push(`${s.failed} failed`)
  return (
    <span class="subs">
      {s.running > 0 && <span class="pulse" aria-hidden="true" />}
      {parts.join(' · ')}
    </span>
  )
}

export function ModelBadge({ model }: { model: string | null }) {
  return <span class={`model-badge m-${modelFamily(model)}`}>{shortModel(model)}</span>
}

export function displayLabel(r: SessionRow) {
  return r.userLabel ?? r.label
}

const COLUMNS: Column[] = [
  {
    id: 'status',
    title: 'Status',
    cell: (r) => (
      <span class="status-cell">
        <StatusBadge r={r} />
        {r.waitingFor && <span class="waiting">{r.waitingFor}</span>}
        {r.status === 'idle' && r.subagents.running > 0 && (
          <span class="waiting muted">{r.subagents.running} subagents</span>
        )}
      </span>
    ),
  },
  {
    id: 'label',
    title: 'Session',
    sortKey: 'label',
    className: 'col-label',
    cell: (r) => (
      <span
        class="label"
        title={[displayLabel(r), r.summary, r.firstPrompt && `First prompt: ${r.firstPrompt}`].filter(Boolean).join('\n\n')}
      >
        {r.pinned && (
          <span class="pin" aria-label="Pinned" title="Pinned">
            ●
          </span>
        )}
        {r.isCoordinator && (
          <span class="tag" title="Coordinator: has spawned many subagents or background work">
            coord
          </span>
        )}
        <span class="label-text">{displayLabel(r)}</span>
      </span>
    ),
  },
  { id: 'dir', title: 'Directory', className: 'col-dir', cell: (r) => <DirCell r={r} /> },
  {
    id: 'branch',
    title: 'Branch',
    className: 'col-branch',
    cell: (r) => (
      <span class="branch" title={r.gitBranch ?? ''}>
        <span class="branch-name">{r.gitBranch ?? '—'}</span>
        {r.pr && (safeHttpUrl(r.pr.url) ? (
          <a class="pr" href={safeHttpUrl(r.pr.url)!} target="_blank" rel="noreferrer noopener" onClick={(e) => e.stopPropagation()}>
            #{r.pr.number}
          </a>
        ) : (
          <span class="pr">#{r.pr.number}</span>
        ))}
      </span>
    ),
  },
  {
    id: 'activity',
    title: 'Activity',
    sortKey: 'activity',
    cell: (r) => <span title={exactTime(r.lastActivityAt)}>{relTime(r.lastActivityAt, now.value)}</span>,
  },
  {
    id: 'age',
    title: 'Age',
    sortKey: 'age',
    cell: (r) => <span title={exactTime(r.startedAt)}>{duration(r.startedAt, now.value)}</span>,
  },
  {
    id: 'tokens',
    title: 'Tokens',
    sortKey: 'tokens',
    className: 'num',
    cell: (r) => <span title={tokenBreakdown(r.tokens)}>{compact(totalTokens(r.tokens))}</span>,
  },
  {
    id: 'cost',
    title: 'Cost',
    sortKey: 'cost',
    className: 'num',
    cell: (r) => <span title={costTitle(r.cost)}>{costText(r.cost)}</span>,
  },
  {
    id: 'size',
    title: 'Size',
    sortKey: 'size',
    className: 'num',
    cell: (r) => (
      <span title={`${r.messageCount.toLocaleString()} messages, ${r.toolCallCount.toLocaleString()} tool calls`}>
        {bytes(r.transcriptBytes)} <span class="muted">· {compact(r.messageCount)}</span>
      </span>
    ),
  },
  {
    id: 'kind',
    title: 'Kind',
    cell: (r) => (
      <span>
        {r.kind === 'background' ? 'bg' : r.kind === 'interactive' ? 'tty' : <span class="muted">—</span>}
        {r.pid != null && <span class="muted num"> {r.pid}</span>}
      </span>
    ),
  },
  {
    id: 'model',
    title: 'Model',
    cell: (r) => {
      const others = r.models.filter((m) => m !== r.model)
      if (!r.model) return <span class="muted">—</span>
      return (
        <span
          class="model-cell"
          title={[r.model, others.length ? `Also used: ${others.map(shortModel).join(', ')}` : ''].filter(Boolean).join('\n')}
        >
          <ModelBadge model={r.model} />
          {others.length > 0 && <span class="muted small">+{others.length}</span>}
        </span>
      )
    },
  },
  { id: 'subagents', title: 'Subagents', cell: (r) => <SubagentCell r={r} /> },
  { id: 'context', title: 'Context', sortKey: 'context', cell: (r) => <ContextBar r={r} /> },
]

export const ALL_COLUMNS = COLUMNS.map(({ id, title }) => ({ id, title }))

const SECTION_TITLE: Record<string, string> = {
  needs_you: 'Needs you',
  working: 'Working',
  idle: 'Idle (open)',
  failed: 'Failed',
  stopped: 'Stopped',
  recent: 'Recent',
  stale: 'Stale',
}

function SortHeader({ c }: { c: Column }) {
  if (!c.sortKey) return <th class={c.className}>{c.title}</th>
  const s = sort.value
  const active = s?.key === c.sortKey
  const next = () => {
    if (!active) sort.value = { key: c.sortKey!, dir: c.sortKey === 'label' ? 1 : -1 }
    else if (s!.dir === (c.sortKey === 'label' ? 1 : -1)) sort.value = { key: c.sortKey!, dir: s!.dir === 1 ? -1 : 1 }
    else sort.value = null
  }
  return (
    <th class={c.className} aria-sort={active ? (s!.dir === 1 ? 'ascending' : 'descending') : 'none'}>
      <button class="th-btn" onClick={next} title="Sort (click again to reverse, third click restores grouping)">
        {c.title}
        {active && <span aria-hidden="true">{s!.dir === 1 ? ' ↑' : ' ↓'}</span>}
      </button>
    </th>
  )
}

function SelectAll() {
  const ids = visibleIds.value
  const sel = checked.value
  const n = ids.filter((id) => sel.has(id)).length
  const all = ids.length > 0 && n === ids.length
  return (
    <th class="col-check">
      <input
        type="checkbox"
        aria-label={all ? 'Clear selection' : 'Select all visible sessions'}
        title={all ? 'Clear selection' : 'Select all visible'}
        checked={all}
        indeterminate={n > 0 && !all}
        disabled={!ids.length}
        onClick={() => setChecked(all ? [] : new Set([...sel, ...ids]))}
      />
    </th>
  )
}

export function SessionTable() {
  const cols = COLUMNS.filter((c) => !hiddenColumns.value.includes(c.id))
  const sections = shownSections.value
  const all = rows.value
  const tbodyRef = useRef<HTMLDivElement>(null)

  // Keep the keyboard selection in view.
  useEffect(() => {
    if (!selectedId.value) return
    const el = tbodyRef.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(selectedId.value)}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [selectedId.value])

  const total = sections.reduce((n, s) => n + s.ids.filter((id) => all.has(id)).length, 0)

  return (
    <div
      class="table-wrap"
      ref={tbodyRef}
      onMouseEnter={pointerActive}
      onMouseMove={pointerActive}
      onMouseLeave={releaseFreeze}
    >
      {pendingUpdates.value > 0 && pointerOverTable.value && (
        <button class="updates-pill" onClick={applyPendingOrder}>
          {pendingUpdates.value} update{pendingUpdates.value === 1 ? '' : 's'} · apply order
        </button>
      )}
      <table class="sessions">
        <thead>
          <tr>
            <SelectAll />
            {cols.map((c) => (
              <SortHeader key={c.id} c={c} />
            ))}
          </tr>
        </thead>
        {sections.map((s) => {
          const ids = s.ids.filter((id) => all.has(id))
          if (!ids.length) return null
          return (
            <tbody key={s.key}>
              {s.title && (
                <tr class="group-row">
                  <th colSpan={cols.length + 1} scope="rowgroup">
                    {s.status ? SECTION_TITLE[s.status] : s.title}
                    <span class="muted num"> {ids.length}</span>
                  </th>
                </tr>
              )}
              {ids.map((id) => {
                const r = all.get(id)!
                const sel = selectedId.value === id
                const on = checked.value.has(id)
                const moved = movedAt.value.has(id)
                return (
                  <tr
                    key={id}
                    data-id={id}
                    class={`row${sel ? ' selected' : ''}${on ? ' checked' : ''}${r.status === 'stale' ? ' dim' : ''}${r.archived ? ' archived' : ''}${moved ? ' moved' : ''}`}
                    aria-selected={sel}
                    onClick={(e) => {
                      if (e.shiftKey) {
                        // Shift-click selects a range instead of opening the drawer.
                        e.preventDefault()
                        getSelection()?.removeAllRanges()
                        toggleChecked(id, true)
                        return
                      }
                      selectedId.value = id
                      drawerId.value = id
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1) void setMeta(r, { pinned: !r.pinned })
                    }}
                  >
                    <td
                      class="col-check"
                      onClick={(e) => {
                        e.stopPropagation()
                        if (e.target === e.currentTarget) toggleChecked(id, e.shiftKey)
                      }}
                    >
                      <input
                        type="checkbox"
                        aria-label={`Select ${displayLabel(r)}`}
                        checked={on}
                        onClick={(e) => {
                          e.stopPropagation()
                          toggleChecked(id, e.shiftKey)
                        }}
                      />
                    </td>
                    {cols.map((c) => (
                      <td key={c.id} class={c.className}>
                        {c.cell(r)}
                      </td>
                    ))}
                  </tr>
                )
              })}
            </tbody>
          )
        })}
      </table>
      {total === 0 && <p class="empty">No sessions match.</p>}
      {!showStale.value && staleHiddenCount.value > 0 && (
        <button class="show-stale" onClick={() => (showStale.value = true)}>
          Show {staleHiddenCount.value} stale
        </button>
      )}
      {showStale.value && staleHiddenCount.value > 0 && (
        <button class="show-stale" onClick={() => (showStale.value = false)}>
          Hide stale
        </button>
      )}
      {total > 0 && <Legend />}
    </div>
  )
}

/** The table's shorthand, spelled out once. */
function Legend() {
  return (
    <p class="legend">
      <span><b>$</b> Claude Code's own cost</span>
      <span><b>~$</b> estimate (Claude Code has no up-to-date figure)</span>
      <span><b>≥$</b> lower bound (a model has no known price)</span>
      <span><b>~%</b> context against an assumed limit</span>
      <span><b>↻</b> compactions</span>
    </p>
  )
}
