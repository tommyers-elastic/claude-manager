import type { ComponentChildren } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { PeekMessage, PrState, SessionDetail, SessionRow, WorktreeStatus } from '../../../shared/types.ts'
import { blocksResume, caps, copyWithToast, safeHttpUrl, isBackground, isLiveInteractive, primaryLabel, primaryLaunch, resumeCommand, runLaunch, setMeta } from '../actions.ts'
import { api } from '../api.ts'
import { compact, exactTime, modelTitle, relTime, shortModel, shortPath, totalTokens, upperFirst } from '../format.ts'
import { drawerId, drawerTab, home, now, rowChanged, rows, showToast, view, worktreeFilter } from '../store.ts'
import { useDismiss } from './Header.tsx'
import { Markdown } from './Markdown.tsx'
import { IconClose, IconMore, IconPencil, IconPin } from './Icons.tsx'
import { ContextBar, CopyIcon, ModelName, ProviderBadge, StatusBadge, TitleMeta, costShort, displayLabel } from './Table.tsx'

function useDetail(id: string | null) {
  const [detail, setDetail] = useState<SessionDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const last = useRef(0)
  const timer = useRef<number | null>(null)

  const load = (sid: string) =>
    api
      .detail(sid)
      .then((d) => {
        if (drawerId.peek() === sid) {
          setDetail(d)
          setError(null)
        }
      })
      .catch((e: Error) => {
        if (drawerId.peek() === sid) setError(e.message)
      })

  useEffect(() => {
    setDetail(null)
    setError(null)
    if (id) void load(id)
  }, [id])

  // Refetch when this row changes, at most about once a second.
  const change = rowChanged.value
  useEffect(() => {
    if (!id || change.id !== id) return
    const wait = Math.max(0, 1000 - (Date.now() - last.current))
    if (timer.current) clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      last.current = Date.now()
      void load(id)
    }, wait)
  }, [change.n])

  // Never show (or act on) the previous session's details while the new ones load.
  return { detail: detail && detail.row.sessionId === id ? detail : null, error }
}

function Copyable({ text, label }: { text: string; label: string }) {
  return (
    <div class="kv-copy">
      <code title={text}>{text}</code>
      <button class="icon-btn" aria-label={`Copy ${label}`} title={`Copy ${label}`} onClick={() => copyWithToast(text, label)}>
        <CopyIcon />
      </button>
    </div>
  )
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [w, setW] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => setW(Math.floor(e.contentRect.width)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, w] as const
}

function niceStep(x: number) {
  if (x <= 0) return 1
  const p = 10 ** Math.floor(Math.log10(x))
  const f = x / p
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p
}

const axisTime = (t: number, span: number) =>
  new Date(t).toLocaleString(undefined, span > 36 * 3600e3 ? { month: 'short', day: 'numeric' } : { hour: 'numeric', minute: '2-digit' })

/** Context size over the session, with axes. The limit is drawn only when it's one we measured (or it's near the data). */
function Sparkline({ d }: { d: SessionDetail }) {
  const [wrap, width] = useWidth<HTMLDivElement>()
  const pts = d.contextSeries
  if (pts.length < 2) return <p class="faint small">Not enough requests for a chart.</p>
  const H = 150
  const M = { top: 8, right: 8, bottom: 20, left: 40 }
  const plotW = Math.max(0, width - M.left - M.right)
  const plotH = H - M.top - M.bottom
  const t0 = Date.parse(pts[0][0])
  const t1 = Date.parse(pts[pts.length - 1][0])
  const span = Math.max(1, t1 - t0)
  const ctx = d.row.context
  const dataMax = Math.max(...pts.map((p) => p[1]), ...d.compactions.map((c) => c.preTokens ?? 0))
  // Scale to the data: a 1M limit would flatten a session that's only used a fraction of it.
  const limitFits = ctx.limit != null && (ctx.limitSource !== 'reported' || ctx.limit <= dataMax * 1.35)
  const max = Math.max(dataMax, limitFits && ctx.limit ? ctx.limit : 0, 1)
  const step = niceStep(max / 3)
  const top = Math.ceil(max / step) * step
  const x = (t: number) => M.left + ((t - t0) / span) * plotW
  const y = (v: number) => M.top + plotH - (v / top) * plotH
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(Date.parse(p[0])).toFixed(1)},${y(p[1]).toFixed(1)}`).join('')
  const yTicks: number[] = []
  for (let v = 0; v <= top + step / 2; v += step) yTicks.push(v)
  const nx = Math.max(2, Math.min(5, Math.floor(plotW / 90)))
  const xTicks = Array.from({ length: nx }, (_, i) => t0 + (span * i) / (nx - 1))
  const limitModel = ctx.model ? shortModel(ctx.model, d.row.provider) : 'this model'
  return (
    <div class="spark-wrap" ref={wrap}>
      {width > 0 && (
        <svg class="spark" width={width} height={H} role="img" aria-label="Context size over the session">
          {yTicks.map((v) => (
            <g key={v}>
              <line class={v === 0 ? 'spark-base' : 'spark-grid'} x1={M.left} x2={width - M.right} y1={y(v)} y2={y(v)} />
              <text class="spark-tick-label" x={M.left - 6} y={y(v)} dy="0.32em" text-anchor="end">
                {v === 0 ? '0' : compact(v)}
              </text>
            </g>
          ))}
          {xTicks.map((t, i) => (
            <text
              key={i}
              class="spark-tick-label"
              x={x(t)}
              y={H - 5}
              text-anchor={i === 0 ? 'start' : i === nx - 1 ? 'end' : 'middle'}
            >
              {axisTime(t, span)}
            </text>
          ))}
          {limitFits && ctx.limit != null && (
            <g>
              <line class="spark-limit" x1={M.left} x2={width - M.right} y1={y(ctx.limit)} y2={y(ctx.limit)} />
              <title>{`${limitModel} limit ${ctx.limit.toLocaleString()} (${ctx.limitSource === 'calibrated' ? 'learned from its automatic compactions' : ctx.limitSource === 'window' ? "from Claude Code's auto-compact window" : ctx.limitSource === 'model' ? "from opencode's model list" : '1M-context variant'})`}</title>
            </g>
          )}
          {d.compactions.map((c, i) => {
            const t = Date.parse(c.at)
            if (Number.isNaN(t) || t < t0 || t > t1) return null
            return (
              <g key={i}>
                <line class="spark-tick" x1={x(t)} x2={x(t)} y1={M.top} y2={M.top + plotH} />
                {c.preTokens ? <circle class="spark-dot" cx={x(t)} cy={y(c.preTokens)} r="3" /> : null}
                <title>{`${c.trigger}${c.idle ? ' (idle)' : ''} compaction ${exactTime(c.at)}${c.preTokens ? `: ${c.preTokens.toLocaleString()} tokens` : ''}${c.postTokens ? ` → ${c.postTokens.toLocaleString()}` : ''}${c.model ? ` (${shortModel(c.model, d.row.provider)})` : ''}`}</title>
              </g>
            )
          })}
          <path class="spark-line" d={path} />
        </svg>
      )}
      <p class="faint small spark-legend">
        <span class="lg-line" /> context
        {d.compactions.length > 0 && (
          <>
            {' '}
            <span class="lg-tick" /> compaction
          </>
        )}
        {limitFits && ctx.limit != null && (
          <>
            {' '}
            <span class="lg-limit" /> {limitModel} limit {compact(ctx.limit)}
            {ctx.limitSource === 'reported' ? ' (1M variant)' : ctx.limitSource === 'window' ? ' (auto-compact window)' : ctx.limitSource === 'model' ? ' (model input limit)' : ' (learned)'}
          </>
        )}
        {!limitFits && ctx.limit != null && (
          <>
            {' · '}
            {limitModel} has a {compact(ctx.limit)} window (1M variant); this session hasn't come close to it
          </>
        )}
      </p>
    </div>
  )
}

function MoreMenu({ r, d }: { r: SessionRow; d: SessionDetail | null }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLDivElement>(null)
  useDismiss(open, anchor, () => setOpen(false))
  const act = (f: () => unknown) => () => {
    setOpen(false)
    void f()
  }
  const openPath = (target: 'dir' | 'transcript') =>
    api
      .open(r.sessionId, target)
      .then((x) => showToast(x.message))
      .catch((e: Error) => showToast(e.message))
  return (
    <div class="popover-anchor" ref={anchor}>
      <button class="btn" aria-label="More actions" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <IconMore />
      </button>
      {open && (
        <div class="menu" role="menu">
          <button role="menuitem" onClick={act(() => copyWithToast(d?.resumeCommand || resumeCommand(r), 'Command'))}>
            Copy resume command
          </button>
          <button role="menuitem" onClick={act(() => openPath('dir'))} disabled={r.cwdExists === false}>
            Open directory in Finder
          </button>
          {caps(r).transcript && (
            <>
              <button role="menuitem" onClick={act(() => openPath('transcript'))}>
                Reveal transcript
              </button>
              <a role="menuitem" href={api.exportMarkdownUrl(r.sessionId)} download onClick={() => setOpen(false)}>
                Export as Markdown
              </a>
            </>
          )}
          <hr />
          <button role="menuitem" onClick={act(() => setMeta(r, { pinned: !r.pinned }))}>
            {r.pinned ? 'Unpin' : 'Pin to top'}
          </button>
          <button role="menuitem" onClick={act(() => setMeta(r, { archived: !r.archived }))}>
            {r.archived ? 'Unarchive' : 'Archive'}
          </button>
        </div>
      )}
    </div>
  )
}

function Actions({ r, d }: { r: SessionRow; d: SessionDetail | null }) {
  const live = isLiveInteractive(r)
  const c = caps(r)
  return (
    <div class="drawer-actions">
      <button
        class="btn primary"
        onClick={() => primaryLaunch(r, d?.tty ?? null)}
        title={live && c.multiClient ? `Open another window on it: ${c.name} windows share the session` : undefined}
      >
        {blocksResume(r) && c.focus ? 'Focus…' : primaryLabel(r)}
      </button>
      {(live || isBackground(r)) &&
        (c.fork ? (
          <button class="btn" onClick={() => runLaunch(r, 'fork')} title="claude --resume <id> --fork-session: the original is untouched">
            Fork
          </button>
        ) : (
          <button class="btn" disabled title={`Fork isn't available for ${c.name} sessions yet`}>
            Fork
          </button>
        ))}
      <MoreMenu r={r} d={d} />
    </div>
  )
}

function EditableTitle({ r }: { r: SessionRow }) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState('')
  useEffect(() => setEditing(false), [r.sessionId])
  if (!editing)
    return (
      <h2 class="drawer-title">
        <button
          class="title-btn"
          title="Rename (stored by this app only)"
          onClick={() => {
            setValue(r.userLabel ?? '')
            setEditing(true)
          }}
        >
          {displayLabel(r)}
        </button>
        <span class="pencil" aria-hidden="true">
          <IconPencil />
        </span>
      </h2>
    )
  const save = () => {
    setEditing(false)
    const v = value.trim()
    if ((v || null) !== r.userLabel) void setMeta(r, { userLabel: v || null })
  }
  return (
    <form
      class="drawer-title"
      onSubmit={(e) => {
        e.preventDefault()
        save()
      }}
    >
      <input
        class="input"
        value={value}
        placeholder={r.label}
        aria-label="Your name for this session"
        autoFocus
        onInput={(e) => setValue((e.target as HTMLInputElement).value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation()
            setEditing(false)
          }
        }}
      />
    </form>
  )
}

function Stat({ label, value, hint, title }: { label: string; value: ComponentChildren; hint?: string; title?: string }) {
  return (
    <div class="stat" title={title}>
      <div class="stat-label">{label}</div>
      <div class="stat-value">{value}</div>
      {hint && <div class="stat-hint">{hint}</div>}
    </div>
  )
}

function StatStrip({ r }: { r: SessionRow }) {
  const c = r.context
  const s = r.subagents
  const costHint =
    r.cost.source === 'reported' || r.cost.source === 'provider' ? 'reported' : r.cost.source === 'partial' ? 'lower bound' : r.cost.usd == null ? '' : 'estimate'
  return (
    <div class="stat-strip">
      <Stat
        label="Cost"
        value={costShort(r.cost)}
        hint={costHint}
        title={r.cost.source === 'reported' ? "Claude Code's own figure for this session" : r.cost.source === 'provider' ? "opencode's own figure for this session" : 'Priced from transcript tokens with learned rates'}
      />
      <Stat label="Tokens" value={compact(totalTokens(r.tokens))} hint={`${compact(r.tokens.output)} output`} />
      <Stat
        label="Context"
        value={c.pct != null ? `${Math.round(c.pct)}%` : c.tokens != null ? compact(c.tokens) : '—'}
        hint={
          c.tokens == null
            ? ''
            : `${compact(c.tokens)}${c.limit ? ` of ${compact(c.limit)}` : ''}${c.compactions ? ` · ${c.compactions}×` : ''}`
        }
        title={`${c.limit == null ? 'Limit unknown until this model auto-compacts. ' : ''}${c.compactions ? `Compacted ${c.compactions}×.` : ''}`}
      />
      <Stat
        label="Subagents"
        value={s.running ? `${s.running} running` : String(s.done + s.failed)}
        hint={s.running ? `${s.done} done` : s.failed ? `${s.failed} stopped` : ''}
      />
    </div>
  )
}

type Tab = 'overview' | 'activity' | 'subagents' | 'files' | 'details'

function Tabs({ tabs, cur, set }: { tabs: { id: Tab; label: string; n?: number }[]; cur: Tab; set: (t: Tab) => void }) {
  return (
    <div class="tabs" role="tablist">
      {tabs.map((t) => (
        <button key={t.id} role="tab" aria-selected={cur === t.id} class={`tab${cur === t.id ? ' on' : ''}`} onClick={() => set(t.id)}>
          {t.label}
          {t.n ? <span class="n">{t.n}</span> : null}
        </button>
      ))}
    </div>
  )
}

// ---- Overview

function WorktreesUsed({ r }: { r: SessionRow }) {
  const [status, setStatus] = useState<Map<string, WorktreeStatus>>(new Map())
  const key = r.worktrees.map((w) => w.path).join('\n')
  useEffect(() => {
    let live = true
    setStatus(new Map())
    for (const w of r.worktrees.slice(0, 6)) {
      api
        .worktreeStatus(w.path)
        .then((st) => live && setStatus((m) => new Map(m).set(w.path, st)))
        .catch(() => {})
    }
    return () => {
      live = false
    }
  }, [r.sessionId, key])
  if (!r.worktrees.length) return null
  const describe = (st: WorktreeStatus | undefined) => {
    if (!st)
      return (
        <span class="faint checking">
          <span class="spinner" aria-hidden="true" /> checking
        </span>
      )
    if (st.error) return <span class="faint">{st.error}</span>
    const bits: string[] = []
    if (st.changed) bits.push(`${st.changed} changed`)
    if (st.untracked) bits.push(`${st.untracked} untracked`)
    if (st.ahead) bits.push(`↑${st.ahead} unpushed`)
    if (!st.upstream) bits.push('never pushed')
    return bits.length ? <span class="wt-state warn">{bits.join(' · ')}</span> : <span class="wt-state ok">clean</span>
  }
  return (
    <section>
      <h3>Worktrees</h3>
      <ul class="wt-list">
        {r.worktrees.map((w) => (
          <li key={w.path}>
            <button
              class="link-btn wt-n"
              title="Show sessions that worked in this worktree"
              onClick={() => {
                worktreeFilter.value = w.path
                view.value = 'sessions'
              }}
            >
              {w.name}
            </button>
            <span class="wt-b" title={shortPath(w.path, home.value)}>
              {w.branch ?? 'detached'} · {w.files} file{w.files === 1 ? '' : 's'} touched
            </span>
            <span class="wt-s">{describe(status.get(w.path))}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

function PullRequests({ r }: { r: SessionRow }) {
  const [states, setStates] = useState<Map<string, PrState>>(new Map())
  const key = r.prs.map((p) => p.url).join('\n')
  useEffect(() => {
    let live = true
    setStates(new Map())
    // Best effort through gh; any failure leaves the plain links.
    for (const p of r.prs.slice(0, 12))
      api
        .prState(p.url)
        .then((s) => s && live && setStates((m) => new Map(m).set(p.url, s)))
        .catch(() => {})
    return () => {
      live = false
    }
  }, [r.sessionId, key])
  if (!r.prs.length) return null
  const repos = new Set(r.prs.map((p) => p.repository))
  return (
    <section>
      <h3>Pull requests</h3>
      <ul class="pr-list">
        {r.prs.map((p, i) => {
          const href = safeHttpUrl(p.url)
          const st = states.get(p.url)
          const state = st ? (st.isDraft && st.state === 'OPEN' ? 'draft' : st.state.toLowerCase()) : null
          return (
            <li key={p.url}>
              <div class="pr-main">
                {href ? (
                  <a href={href} target="_blank" rel="noreferrer noopener" class="pr-num">
                    {repos.size > 1 && <span class="pr-repo">{p.repository.split('/').pop()}</span>}#{p.number}
                  </a>
                ) : (
                  <span class="pr-num">#{p.number}</span>
                )}
                {st?.title && (
                  <span class="pr-title" title={st.title}>
                    {st.title}
                  </span>
                )}
              </div>
              <span class="pr-meta">
                {state && <span class={`pr-state ${state}`}>{state}</span>}
                {i === 0 && r.prs.length > 1 && <span class="faint">latest</span>}
                {p.lastAt && <span class="faint" title={exactTime(p.lastAt)}>{relTime(p.lastAt, now.value)}</span>}
              </span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function Notes({ r }: { r: SessionRow }) {
  const [value, setValue] = useState(r.notes ?? '')
  const [open, setOpen] = useState(!!r.notes)
  useEffect(() => {
    setValue(r.notes ?? '')
    setOpen(!!r.notes)
  }, [r.sessionId])
  if (!open)
    return (
      <button class="link-btn small" onClick={() => setOpen(true)}>
        + Add a note
      </button>
    )
  return (
    <section>
      <h3>Notes</h3>
      <textarea
        class="input notes"
        rows={3}
        placeholder="Only stored in this app"
        aria-label="Notes"
        autoFocus={!r.notes}
        value={value}
        onInput={(e) => setValue((e.target as HTMLTextAreaElement).value)}
        onBlur={() => {
          if ((value || null) !== (r.notes ?? null)) void setMeta(r, { notes: value || null })
          if (!value) setOpen(false)
        }}
      />
    </section>
  )
}

function Clamped({ text, md }: { text: string; md?: boolean }) {
  const [more, setMore] = useState(false)
  const long = text.length > 320 || text.split('\n').length > 6
  return (
    <>
      {md ? (
        <div class={long && !more ? 'md-clamp' : undefined}>
          <Markdown text={text} class="small-md" />
        </div>
      ) : (
        <p class={`prose small-prose${long && !more ? ' clamp' : ''}`}>{text}</p>
      )}
      {long && (
        <button class="link-btn small" onClick={() => setMore(!more)}>
          {more ? 'Show less' : 'Show more'}
        </button>
      )}
    </>
  )
}

function Overview({ r }: { r: SessionRow }) {
  return (
    <>
      {r.status === 'needs_you' && (
        <div class="callout" role="status">
          <div>
            <strong>Waiting for you</strong>
            {r.waitingFor ? upperFirst(r.waitingFor) : 'Open its terminal to answer.'}
          </div>
        </div>
      )}
      {r.permissionMode === 'bypassPermissions' && !isLiveInteractive(r) && (
        <p class="note">This session ran with bypass permissions, which is not restored on resume.</p>
      )}
      <section>
        <h3>Summary</h3>
        {r.summary ? <p class="prose">{r.summary}</p> : <p class="faint small">{caps(r).name} hasn't written a summary for this session yet.</p>}
      </section>
      {r.lastMessage && r.lastMessage !== r.summary && (
        <section>
          <h3>Latest from {r.provider === 'claude' ? 'Claude' : caps(r).name}</h3>
          <Clamped text={r.lastMessage} md />
        </section>
      )}
      <PullRequests r={r} />
      <WorktreesUsed r={r} />
      {r.firstPrompt && (
        <section>
          <h3>First prompt</h3>
          <Clamped text={r.firstPrompt} />
        </section>
      )}
      <Notes r={r} />
    </>
  )
}

// ---- Activity

type Block = { kind: 'msg'; m: PeekMessage } | { kind: 'tools'; items: PeekMessage[] }

function blocks(msgs: PeekMessage[]): Block[] {
  const out: Block[] = []
  for (const m of msgs) {
    const last = out[out.length - 1]
    if (m.role === 'tool') {
      if (last?.kind === 'tools') last.items.push(m)
      else out.push({ kind: 'tools', items: [m] })
    } else out.push({ kind: 'msg', m })
  }
  return out
}

function Activity({ r, d }: { r: SessionRow; d: SessionDetail | null }) {
  if (!caps(r).transcript) return <p class="faint small">The conversation isn't shown here for {caps(r).name} sessions yet.</p>
  if (!d) return <p class="faint small">Loading…</p>
  if (!d.recent.length) return <p class="faint small">No messages yet.</p>
  return (
    <ol class="peek">
      {blocks(d.recent).map((b, i) =>
        b.kind === 'tools' ? (
          <li key={i}>
            <details class="tools">
              <summary>
                {b.items.length} tool call{b.items.length === 1 ? '' : 's'} ·{' '}
                {[...new Set(b.items.map((t) => t.toolName ?? 'tool'))].slice(0, 4).join(', ')}
              </summary>
              {b.items.map((t, j) => (
                <div key={j} class="tool-line" title={t.text}>
                  <span class="t-name">{t.toolName ?? 'tool'}</span>
                  <span class="t-arg">{t.text.replace(/^\S+\s*/, '')}</span>
                </div>
              ))}
            </details>
          </li>
        ) : b.m.role === 'system' ? (
          <li key={i} class="msg-system">
            — {b.m.text} {relTime(b.m.at, now.value)} —
          </li>
        ) : (
          <li key={i} class={`msg-${b.m.role}`}>
            <div class="msg-head">
              <span>{b.m.role === 'user' ? 'You' : 'Claude'}</span>
              <span title={exactTime(b.m.at)}>{relTime(b.m.at, now.value)}</span>
            </div>
            {b.m.role === 'assistant' ? <Markdown text={b.m.text} class="msg-body" /> : <div class="msg-body">{b.m.text}</div>}
          </li>
        ),
      )}
    </ol>
  )
}

// ---- Subagents, files, details

function Subagents({ d }: { d: SessionDetail | null }) {
  if (!d) return <p class="faint small">Loading…</p>
  return (
    <ul class="subagents">
      {d.subagents.map((s) => (
        <li key={s.agentId}>
          <span class={`sa-status sa-${s.status}`}>{s.status.replace('_', ' ')}</span>
          <span class="sa-type">{s.agentType ?? 'agent'}</span>
          <ModelName model={s.model} provider={d.row.provider} />
          {s.description && (
            <span class="sa-desc" title={s.description}>
              {s.description}
            </span>
          )}
          <span class="sa-meta" title={`Started ${exactTime(s.startedAt)}`}>
            {relTime(s.lastActivityAt, now.value)}
            {s.lastTool && ` · ${s.lastTool}`}
          </span>
        </li>
      ))}
    </ul>
  )
}

function Files({ d }: { d: SessionDetail | null }) {
  if (!d) return <p class="faint small">Loading…</p>
  const files = d.filesTouched
  return (
    <ul class="files">
      {files.slice(0, 200).map((f) => {
        const i = f.lastIndexOf('/')
        return (
          <li key={f} title={f}>
            <code>
              <span class="f-dir">{shortPath(f.slice(0, i + 1), home.value)}</span>
              {f.slice(i + 1)}
            </code>
          </li>
        )
      })}
      {files.length > 200 && <li class="faint">and {files.length - 200} more</li>}
    </ul>
  )
}

function Details({ r, d }: { r: SessionRow; d: SessionDetail | null }) {
  const byModel = d ? Object.entries(d.tokensByModel) : []
  return (
    <>
      <section>
        <dl class="kv">
          <dt>Directory</dt>
          <dd>
            {r.cwd ? <Copyable text={r.cwd} label="Directory" /> : '—'}
            {r.cwdExists === false && <span class="warn-text"> no longer exists</span>}
          </dd>
          <dt>Session ID</dt>
          <dd>
            <Copyable text={r.sessionId} label="Session ID" />
          </dd>
          <dt>Resume</dt>
          <dd>
            <Copyable text={d?.resumeCommand || resumeCommand(r)} label="Resume command" />
          </dd>
          {caps(r).transcript && (
            <>
              <dt>Transcript</dt>
              <dd>
                <Copyable text={r.transcriptPath} label="Transcript path" />
              </dd>
            </>
          )}
          {r.userLabel && (
            <>
              <dt>{r.provider === 'opencode' ? "opencode's title" : "Claude's title"}</dt>
              <dd>{r.label}</dd>
            </>
          )}
          <dt>Started</dt>
          <dd>{exactTime(r.startedAt) || '—'}</dd>
          <dt>Status from</dt>
          <dd>
            {r.provider === 'opencode' ? (r.liveStatus != null ? 'opencode service' : 'opencode database') : r.statusSource}
            {r.pid != null && ` · pid ${r.pid}`}
            {d?.tty && ` · ${d.tty}`}
          </dd>
          {r.permissionMode && (
            <>
              <dt>Permissions</dt>
              <dd>{r.permissionMode}</dd>
            </>
          )}
          {r.continuedIn && (
            <>
              <dt>Continued in</dt>
              <dd>
                <button class="link-btn" onClick={() => (drawerId.value = r.continuedIn)}>
                  {rows.value.get(r.continuedIn)?.label ?? r.continuedIn}
                </button>
              </dd>
            </>
          )}
        </dl>
      </section>

      {d && (
        <section>
          <h3>Context over time</h3>
          <Sparkline d={d} />
          <p class="faint small">
            <ContextBar r={r} wide />
          </p>
          {d.compactions.length > 0 && (
            <p class="faint small">
              Compactions:{' '}
              {d.compactions
                .slice(-4)
                .map((c) => `${c.trigger}${c.idle ? ' (idle)' : ''} ${relTime(c.at, now.value)}${c.preTokens ? ` at ${compact(c.preTokens)}` : ''}`)
                .join(', ')}
            </p>
          )}
          {r.context.compactions >= 3 && <p class="note">This session has compacted several times. A fresh session with a handoff note may serve better.</p>}
        </section>
      )}

      {byModel.length > 0 && (
        <section>
          <h3>Tokens and cost</h3>
          <table class="mini">
            <thead>
              <tr>
                <th>Model</th>
                <th class="num">Input</th>
                <th class="num">Output</th>
                <th class="num">Cache read</th>
                <th class="num">Cache write</th>
                <th class="num">Cost</th>
              </tr>
            </thead>
            <tbody>
              {byModel.map(([m, t]) => (
                <tr key={m}>
                  <td title={modelTitle(m, r.provider)}>{shortModel(m, r.provider)}</td>
                  <td class="num">{compact(t.input)}</td>
                  <td class="num">{compact(t.output)}</td>
                  <td class="num">{compact(t.cacheRead)}</td>
                  <td class="num">{compact(t.cacheWrite5m + t.cacheWrite1h)}</td>
                  <td class="num">{t.usd == null ? '—' : `$${t.usd.toFixed(2)}`}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td>Total</td>
                <td class="num" colSpan={4}>
                  {compact(totalTokens(r.tokens))}
                </td>
                <td class="num">{costShort(r.cost)}</td>
              </tr>
            </tfoot>
          </table>
          <p class="faint small">
            {r.cost.source === 'provider'
              ? "Per-model figures and the total are opencode's own, recorded per request."
              : "Per-model figures are priced with learned rates; the total is Claude Code's own when it has one."}
          </p>
        </section>
      )}

      {d && d.hookEvents.length > 0 && (
        <section>
          <h3>Hook events</h3>
          <ul class="files">
            {d.hookEvents.slice(-10).map((h, i) => (
              <li key={i}>
                <code>{h.event}</code> <span class="faint">{relTime(h.at, now.value)}</span> {h.detail}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  )
}

export function Drawer() {
  const id = drawerId.value
  const r = id ? rows.value.get(id) : undefined
  const { detail: d, error } = useDetail(id)
  if (!id) return null
  const close = (
    <button class="icon-btn" aria-label="Close details (Esc)" title="Close (Esc)" onClick={() => (drawerId.value = null)}>
      <IconClose />
    </button>
  )
  if (!r)
    return (
      <aside class="drawer" aria-label="Session details">
        <div class="drawer-top">
          <div class="drawer-status">
            <span class="spacer" />
            {close}
          </div>
          <p class="muted">This session is no longer listed (its transcript may have been deleted).</p>
        </div>
      </aside>
    )

  const tabs: { id: Tab; label: string; n?: number }[] = [
    { id: 'overview', label: 'Overview' },
    { id: 'activity', label: 'Activity' },
  ]
  if (r.subagents.running + r.subagents.done + r.subagents.failed > 0)
    tabs.push({ id: 'subagents', label: 'Subagents', n: r.subagents.running + r.subagents.done + r.subagents.failed })
  if (d?.filesTouched.length) tabs.push({ id: 'files', label: 'Files', n: d.filesTouched.length })
  tabs.push({ id: 'details', label: 'Details' })
  const tab: Tab = tabs.some((t) => t.id === drawerTab.value) ? drawerTab.value : 'overview'

  return (
    <aside class="drawer" aria-label="Session details" key={id}>
      <div class="drawer-top">
        <div class="drawer-status">
          <StatusBadge r={r} />
          <span class="faint small">· active {relTime(r.lastActivityAt, now.value)}</span>
          <span class="spacer" />
          <button
            class="icon-btn"
            aria-pressed={r.pinned}
            aria-label={r.pinned ? 'Unpin' : 'Pin to top'}
            title={r.pinned ? 'Unpin (p)' : 'Pin to top (p)'}
            onClick={() => setMeta(r, { pinned: !r.pinned })}
          >
            <IconPin filled={r.pinned} />
          </button>
          {close}
        </div>
        <EditableTitle r={r} />
        <div class="drawer-sub">
          <TitleMeta r={r} />
          {r.model && (
            <>
              {(r.repoName || r.worktrees.length > 0 || r.gitBranch || r.pr) && <span class="sep">·</span>}
              <ModelName model={r.model} provider={r.provider} />
            </>
          )}
          <ProviderBadge r={r} />
        </div>
        <Actions r={r} d={d} />
        {error && <p class="note error">Couldn't load details: {error}</p>}
        <StatStrip r={r} />
        <Tabs tabs={tabs} cur={tab} set={(t) => (drawerTab.value = t)} />
      </div>
      <div class="drawer-body">
        {tab === 'overview' && <Overview r={r} />}
        {tab === 'activity' && <Activity r={r} d={d} />}
        {tab === 'subagents' && <Subagents d={d} />}
        {tab === 'files' && <Files d={d} />}
        {tab === 'details' && <Details r={r} d={d} />}
      </div>
    </aside>
  )
}
