import type { JSX } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import type { Cost, ProviderId, SessionRow } from '../../../shared/types.ts'
import { blocksResume, caps, isBackground, isLiveInteractive, primaryLabel, primaryLaunch, runLaunch, safeHttpUrl, setMeta } from '../actions.ts'
import {
  STATUS_LABEL,
  bytes,
  compact,
  costTitle,
  duration,
  exactTime,
  modelFamily,
  modelTitle,
  plainLine,
  relTime,
  shortModel,
  shortPath,
  tokenBreakdown,
  totalTokens,
  upperFirst,
} from '../format.ts'
import {
  type ColumnId,
  type SortKey,
  applyPendingOrder,
  archivedOnly,
  checked,
  clearFilters,
  drawerId,
  filterText,
  groupBy,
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
  keyboardNav,
  setChecked,
  showStale,
  shownSections,
  sort,
  staleHiddenCount,
  statusCounts,
  statusFilter,
  toggleChecked,
  visibleIds,
  worktreeFilter,
} from '../store.ts'
import { IconCheck, IconPin, StatusGlyph } from './Icons.tsx'

interface Column {
  id: ColumnId
  title: string
  sortKey?: SortKey
  className?: string
  cell: (r: SessionRow) => JSX.Element | string
}

/** Status as glyph + word (drawer header, dialogs). */
export function StatusBadge({ r }: { r: SessionRow }) {
  return (
    <span class={`status-label s-${r.status}`} title={r.waitingFor ?? STATUS_LABEL[r.status]}>
      <StatusGlyph status={r.status} />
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

export function CopyIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="5" y="5" width="9" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4" />
      <path d="M3 11V3.5A1.5 1.5 0 0 1 4.5 2H11" fill="none" stroke="currentColor" stroke-width="1.4" />
    </svg>
  )
}

/** Cost for the list: no estimate marker (the tooltip and drawer say which it is); a lower bound keeps ≥. */
export function costShort(c: Cost): string {
  if (c.usd == null || c.source === 'unknown') return '—'
  const v = c.usd >= 100 ? c.usd.toFixed(0) : c.usd.toFixed(2)
  return (c.source === 'partial' ? '≥$' : '$') + v
}

const SPARK_W = 60
const SPARK_H = 18

/**
 * Context over the session as a tiny line chart on a gauge: the line is the
 * history (each compaction is a drop), the shaded fill behind it is how full
 * the context is now, and the percentage beside it says the same in numbers. Scaled to the
 * session's own peak, with a floor at 40% of the limit so a barely-used
 * session doesn't look full.
 */
function Spark({ trend, limit, level, pct }: { trend: number[]; limit: number | null; level: string; pct: number | null }) {
  const scale = Math.max(...trend, (limit ?? 0) * 0.4, 1)
  const pad = 1.5
  const x = (i: number) => pad + (i * (SPARK_W - 2 * pad)) / (trend.length - 1)
  const y = (v: number) => SPARK_H - pad - Math.min(1, v / scale) * (SPARK_H - 2 * pad)
  const line = trend.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('')
  const end = trend[trend.length - 1]
  return (
    <svg class={`ctx-spark ${level}`} width={SPARK_W} height={SPARK_H} viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} aria-hidden="true">
      <rect class="track" x="0" y="0" width={SPARK_W} height={SPARK_H} rx="3" />
      {pct != null && <rect class="gauge" x="0" y="0" width={(Math.min(100, pct) / 100) * SPARK_W} height={SPARK_H} rx="3" />}
      <path class="line" d={line} />
      <circle class="dot" cx={x(trend.length - 1)} cy={y(end)} r="1.8" />
    </svg>
  )
}

export function ContextBar({ r, wide }: { r: SessionRow; wide?: boolean }) {
  const c = r.context
  const cfg = meta.value?.config
  if (c.tokens == null) return <span class="faint">—</span>
  const pct = c.pct
  const level = pct == null || !cfg ? '' : pct >= cfg.contextDangerPct ? 'danger' : pct >= cfg.contextWarnPct ? 'warn' : ''
  const title = [
    `Context at last request: ${c.tokens.toLocaleString()} tokens`,
    c.limit != null
      ? c.limitSource === 'reported'
        ? `Limit ${c.limit.toLocaleString()}: this session ran the 1M-context variant.`
        : c.limitSource === 'window'
          ? `Compacts at about ${c.limit.toLocaleString()}: Claude Code's auto-compact window for this model, less its 33k buffer.`
          : c.limitSource === 'model'
            ? `Limit ${c.limit.toLocaleString()}: the model's input limit in opencode's model list.`
            : `Limit ${c.limit.toLocaleString()}, learned from this model's automatic compactions.`
      : "Limit unknown: it's learned once this model auto-compacts.",
    c.compactions
      ? `Compacted ${c.compactions} time${c.compactions === 1 ? '' : 's'}${c.lastCompactedAt ? `, last ${exactTime(c.lastCompactedAt)}` : ''}`
      : 'Never compacted',
  ].join('\n')
  // In the list, a sparkline of context over the session: every compaction is a visible drop.
  const trend = r.contextTrend
  const spark = !wide && trend.length >= 3
  return (
    <span class="ctx" title={title}>
      {spark ? (
        <Spark trend={trend} limit={c.limit} level={level} pct={pct} />
      ) : (
        <span class={`ctx-bar${wide ? '' : ' in-list'}`} aria-hidden="true">
          <span class={`ctx-fill ${level}`} style={{ width: `${Math.min(100, pct ?? 0)}%` }} />
        </span>
      )}
      {pct != null ? <span class="num ctx-pct">{Math.round(pct)}%</span> : <span class="num ctx-pct faint">—</span>}
      {wide && <span class="faint">{compact(c.tokens)} tokens</span>}
    </span>
  )
}

export function SubagentCell({ r }: { r: SessionRow }) {
  const s = r.subagents
  if (!s.running && !s.done && !s.failed) return <span class="faint">—</span>
  const parts: string[] = []
  if (s.running) parts.push(`${s.running} running`)
  if (s.done) parts.push(`${s.done} done`)
  if (s.failed) parts.push(`${s.failed} stopped`)
  return (
    <span class="subs" title={`Subagents: ${parts.join(', ')}`}>
      {s.running > 0 && <span class="pulse" aria-hidden="true" />}
      {s.running ? `${s.running} running` : `${s.done + s.failed}`}
    </span>
  )
}

export function ModelName({ model, provider }: { model: string | null; provider?: ProviderId }) {
  if (!model) return <span class="faint">—</span>
  return (
    <span class={`model m-${modelFamily(model, provider)}`} title={modelTitle(model, provider)}>
      {shortModel(model, provider)}
    </span>
  )
}

/** Marks sessions from a tool other than Claude Code (the default, so unmarked). */
export function ProviderBadge({ r }: { r: SessionRow }) {
  if (r.provider === 'claude') return null
  return (
    <span class="tag provider" title={`An ${r.provider} session. Fork, Focus, transcript view and full-text search are Claude Code only.`}>
      {r.provider}
    </span>
  )
}

export function displayLabel(r: SessionRow) {
  return r.userLabel ?? r.label
}

const isLiveStatus = (r: SessionRow) => r.status === 'needs_you' || r.status === 'working' || r.status === 'idle'

/** What the second line of a live row says. */
export function subLine(r: SessionRow): { text: string; waiting: boolean } | null {
  if (r.status === 'needs_you') return { text: r.waitingFor ? `Waiting: ${upperFirst(r.waitingFor)}` : 'Waiting for you', waiting: true }
  if (!isLiveStatus(r)) return null
  const t = plainLine(r.lastMessage)
  return t ? { text: t, waiting: false } : null
}

/** repo · branch-or-worktree · #PR */
export function TitleMeta({ r, noRepo }: { r: SessionRow; noRepo?: boolean }) {
  const wt = r.worktrees[0]
  const branch = wt ? wt.branch : r.gitBranch
  const pr = r.pr && safeHttpUrl(r.pr.url)
  const parts: JSX.Element[] = []
  if (r.repoName && !noRepo) parts.push(<span class="repo">{r.repoName}</span>)
  if (wt)
    parts.push(
      <button
        class="wt-chip"
        title={`Worked in worktree ${wt.name}${wt.branch ? ` (${wt.branch})` : ''}${
          r.worktrees.length > 1 ? `\nAlso: ${r.worktrees.slice(1).map((w) => w.name).join(', ')}` : ''
        }\nClick to show sessions that used it`}
        onClick={(e) => {
          e.stopPropagation()
          worktreeFilter.value = wt.path
        }}
      >
        <span aria-hidden="true">⎇</span>
        <span class="wt-chip-name">{wt.name}</span>
        {r.worktrees.length > 1 && <span class="more">+{r.worktrees.length - 1}</span>}
      </button>,
    )
  else if (branch)
    parts.push(
      <span class="branch" title={branch}>
        {branch}
      </span>,
    )
  if (r.pr)
    parts.push(
      pr ? (
        <a class="pr" href={pr} target="_blank" rel="noreferrer noopener" onClick={(e) => e.stopPropagation()} title={`${r.pr.repository}#${r.pr.number}`}>
          #{r.pr.number}
          {r.prs.length > 1 && <span class="more">+{r.prs.length - 1}</span>}
        </a>
      ) : (
        <span class="pr">#{r.pr.number}</span>
      ),
    )
  return (
    <span class="title-meta">
      {parts.map((p, i) => (
        <>
          {i > 0 && <span class="sep">·</span>}
          {p}
        </>
      ))}
    </span>
  )
}

function RowActions({ r }: { r: SessionRow }) {
  const live = isLiveInteractive(r)
  const c = caps(r)
  const title = blocksResume(r)
    ? 'Focus its terminal or fork it'
    : live
      ? `Open another window on it: ${c.name} windows share the session (r)`
      : 'Resume in a new terminal (r)'
  return (
    <span class="row-actions">
      <button
        class="btn small"
        tabIndex={-1}
        onClick={(e) => {
          e.stopPropagation()
          primaryLaunch(r)
        }}
        title={title}
      >
        {primaryLabel(r)}
      </button>
      {(live || isBackground(r)) && c.fork && (
        <button
          class="btn small"
          tabIndex={-1}
          onClick={(e) => {
            e.stopPropagation()
            void runLaunch(r, 'fork')
          }}
          title="Fork: claude --resume <id> --fork-session (the original is untouched)"
        >
          Fork
        </button>
      )}
    </span>
  )
}

function TitleCell({ r }: { r: SessionRow }) {
  const sub = subLine(r)
  return (
    <div class="title-cell">
      <span title={r.waitingFor ?? STATUS_LABEL[r.status]}>
        <StatusGlyph status={r.status} />
      </span>
      <div class="title-main">
        <div class="title-line">
          {r.pinned && (
            <span class="pin" title="Pinned">
              <IconPin filled />
            </span>
          )}
          <span
            class="title-text"
            title={[displayLabel(r), r.summary, r.firstPrompt && `First prompt: ${r.firstPrompt}`].filter(Boolean).join('\n\n')}
          >
            {displayLabel(r)}
          </span>
          {r.isCoordinator && (
            <span class="tag" title="Coordinator: has spawned many subagents or background work">
              coordinator
            </span>
          )}
          <ProviderBadge r={r} />
          <TitleMeta r={r} noRepo={groupBy.value === 'repo' && !sort.value} />
        </div>
        {sub && <div class={`sub-line${sub.waiting ? ' waiting' : ''}`}>{sub.text}</div>}
      </div>
      <RowActions r={r} />
    </div>
  )
}

const COLUMNS: Column[] = [
  {
    id: 'model',
    title: 'Model',
    cell: (r) => {
      const others = r.models.filter((m) => m !== r.model)
      return (
        <span title={[r.model && modelTitle(r.model, r.provider), others.length ? `Also used: ${others.map((m) => shortModel(m, r.provider)).join(', ')}` : ''].filter(Boolean).join('\n')}>
          <ModelName model={r.model} provider={r.provider} />
          {others.length > 0 && <span class="faint"> +{others.length}</span>}
        </span>
      )
    },
  },
  { id: 'subagents', title: 'Agents', className: 'num', cell: (r) => <SubagentCell r={r} /> },
  { id: 'context', title: 'Context', sortKey: 'context', cell: (r) => <ContextBar r={r} /> },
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
    cell: (r) => (
      <span class="cost" title={`${costTitle(r.cost)}\n${compact(totalTokens(r.tokens))} tokens`}>
        {costShort(r.cost)}
      </span>
    ),
  },
  {
    id: 'size',
    title: 'Size',
    sortKey: 'size',
    className: 'num',
    cell: (r) => <span title={`${r.messageCount.toLocaleString()} messages, ${r.toolCallCount.toLocaleString()} tool calls`}>{bytes(r.transcriptBytes)}</span>,
  },
  {
    id: 'kind',
    title: 'Kind',
    cell: (r) => <span>{r.kind === 'background' ? 'background' : r.kind === 'interactive' ? 'terminal' : '—'}</span>,
  },
  {
    id: 'age',
    title: 'Age',
    sortKey: 'age',
    className: 'num',
    cell: (r) => <span title={exactTime(r.startedAt)}>{duration(r.startedAt, now.value)}</span>,
  },
  {
    id: 'activity',
    title: 'Active',
    sortKey: 'activity',
    className: 'num',
    cell: (r) => <span title={exactTime(r.lastActivityAt)}>{relTime(r.lastActivityAt, now.value)}</span>,
  },
]

export const ALL_COLUMNS = COLUMNS.map(({ id, title }) => ({ id, title }))

const SECTION_TITLE: Record<string, string> = {
  needs_you: 'Needs you',
  working: 'Working',
  idle: 'Idle',
  failed: 'Failed',
  stopped: 'Stopped',
  recent: 'Recent',
  stale: 'Stale',
}

function SortHeader({ c }: { c: Column }) {
  if (!c.sortKey) return <th class={`${c.className ?? ""} c-${c.id}`}>{c.title}</th>
  const s = sort.value
  const active = s?.key === c.sortKey
  const next = () => {
    if (!active) sort.value = { key: c.sortKey!, dir: -1 }
    else if (s!.dir === -1) sort.value = { key: c.sortKey!, dir: 1 }
    else sort.value = null
  }
  return (
    <th class={`${c.className ?? ""} c-${c.id}`} aria-sort={active ? (s!.dir === 1 ? 'ascending' : 'descending') : 'none'}>
      <button class="th-btn" onClick={next} title="Sort (click again to reverse, a third time to restore grouping)">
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
  const wrapRef = useRef<HTMLDivElement>(null)

  // Keep the keyboard selection in view.
  useEffect(() => {
    if (!selectedId.value) return
    const el = wrapRef.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(selectedId.value)}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [selectedId.value])

  const total = sections.reduce((n, s) => n + s.ids.filter((id) => all.has(id)).length, 0)
  const span = cols.length + 2
  const anyFilter = !!(filterText.value.trim() || statusFilter.value.length || archivedOnly.value || worktreeFilter.value)
  // Reassurance at a glance: say so when nothing is waiting.
  const calm = groupBy.value === 'status' && !sort.value && !anyFilter && !(statusCounts.value.needs_you ?? 0) && total > 0

  return (
    <div
      class={`table-wrap${checked.value.size ? ' has-checked' : ''}`}
      ref={wrapRef}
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
            <th class="col-title">
              <button class="th-btn" onClick={() => (sort.value = sort.value?.key === 'label' ? null : { key: 'label', dir: 1 })}>
                Session{sort.value?.key === 'label' ? ' ↑' : ''}
              </button>
            </th>
            {cols.map((c) => (
              <SortHeader key={c.id} c={c} />
            ))}
          </tr>
        </thead>
        {calm && (
          <tbody>
            <tr class="calm-row">
              <td />
              <td colSpan={span - 1}>
                <span class="calm">
                  <IconCheck /> Nothing needs you right now
                </span>
              </td>
            </tr>
          </tbody>
        )}
        {sections.map((s) => {
          const ids = s.ids.filter((id) => all.has(id))
          if (!ids.length) return null
          return (
            <tbody key={s.key}>
              {s.title && (
                <tr class={`group-row${s.status === 'needs_you' ? ' g-needs' : ''}`}>
                  <th colSpan={span} scope="rowgroup">
                    {s.status ? SECTION_TITLE[s.status] : s.title}
                    <span class="group-count num">{ids.length}</span>
                  </th>
                </tr>
              )}
              {ids.map((id) => {
                const r = all.get(id)!
                const sel = selectedId.value === id && (drawerId.value === id || keyboardNav.value)
                const on = checked.value.has(id)
                const cls = [
                  'row',
                  sel && 'selected',
                  on && 'checked',
                  r.status === 'stale' && 'dim',
                  r.status === 'needs_you' && 'needs',
                  r.archived && 'archived',
                  movedAt.value.has(id) && 'moved',
                  subLine(r) && 'two-line',
                ]
                  .filter(Boolean)
                  .join(' ')
                return (
                  <tr
                    key={id}
                    data-id={id}
                    class={cls}
                    aria-selected={sel}
                    onClick={(e) => {
                      if (e.shiftKey) {
                        e.preventDefault()
                        getSelection()?.removeAllRanges()
                        toggleChecked(id, true)
                        return
                      }
                      keyboardNav.value = false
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
                    <td class="col-title">
                      <TitleCell r={r} />
                    </td>
                    {cols.map((c) => (
                      <td key={c.id} class={`meta-col ${c.className ?? ''} c-${c.id}`}>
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
      {total === 0 && (
        <div class="empty">
          <strong>No sessions match</strong>
          {filterText.value.trim() ? (
            <>Press ↵ in the search box to search transcripts for “{filterText.value.trim()}”.</>
          ) : (
            <button class="link-btn" onClick={clearFilters}>
              Clear filters
            </button>
          )}
        </div>
      )}
      {staleHiddenCount.value > 0 && (
        <div class="list-foot">
          <button class="link-btn" onClick={() => (showStale.value = !showStale.value)}>
            {showStale.value ? 'Hide stale sessions' : `Show ${staleHiddenCount.value} stale session${staleHiddenCount.value === 1 ? '' : 's'}`}
          </button>
        </div>
      )}
    </div>
  )
}
