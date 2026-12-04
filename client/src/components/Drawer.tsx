import { useEffect, useRef, useState } from 'preact/hooks'
import type { SessionDetail, SessionRow } from '../../../shared/types.ts'
import {
  copyWithToast,
  isBackground,
  isLiveInteractive,
  primaryLabel,
  primaryLaunch,
  runLaunch,
  setMeta,
  safeHttpUrl,
} from '../actions.ts'
import { api } from '../api.ts'
import { bytes, compact, exactTime, relTime, shortModel, totalTokens } from '../format.ts'
import { drawerId, meta, now, rowChanged, rows, showToast } from '../store.ts'
import { ContextBar, CopyIcon, ModelBadge, StatusBadge, SubagentCell, displayLabel } from './Table.tsx'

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
      <code>{text}</code>
      <button class="icon-btn" aria-label={`Copy ${label}`} title={`Copy ${label}`} onClick={() => copyWithToast(text, label)}>
        <CopyIcon />
      </button>
    </div>
  )
}

function Sparkline({ d }: { d: SessionDetail }) {
  const pts = d.contextSeries
  if (pts.length < 2) return <p class="muted">Not enough requests for a chart.</p>
  const W = 320
  const H = 56
  const t0 = Date.parse(pts[0][0])
  const t1 = Date.parse(pts[pts.length - 1][0])
  const span = Math.max(1, t1 - t0)
  const max = Math.max(...pts.map((p) => p[1]), d.row.context.limit ?? 0, 1)
  const x = (t: number) => ((t - t0) / span) * W
  const y = (v: number) => H - 2 - (v / max) * (H - 4)
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(Date.parse(p[0])).toFixed(1)},${y(p[1]).toFixed(1)}`).join('')
  const limit = d.row.context.limit
  return (
    <svg class="spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Context size over the session">
      {limit != null && <line class="spark-limit" x1="0" x2={W} y1={y(limit)} y2={y(limit)} />}
      {d.compactions.map((c, i) => {
        const t = Date.parse(c.at)
        if (Number.isNaN(t) || t < t0 || t > t1) return null
        return (
          <line key={i} class="spark-tick" x1={x(t)} x2={x(t)} y1="0" y2={H}>
            <title>{`${c.trigger} compaction ${exactTime(c.at)}`}</title>
          </line>
        )
      })}
      <path class="spark-line" d={path} />
    </svg>
  )
}

function Actions({ r, d }: { r: SessionRow; d: SessionDetail | null }) {
  const live = isLiveInteractive(r)
  const iterm = meta.value?.config.terminal === 'iterm'
  return (
    <div class="actions">
      <button class="btn primary" onClick={() => primaryLaunch(r, d?.tty ?? null)}>
        {primaryLabel(r)}
      </button>
      {live && iterm && (
        <button class="btn" onClick={() => runLaunch(r, 'focus')}>
          Focus
        </button>
      )}
      {(live || isBackground(r)) && (
        <button class="btn" onClick={() => runLaunch(r, 'fork')} title="claude --resume <id> --fork-session: the original is untouched">
          Fork
        </button>
      )}
      <button
        class="btn"
        onClick={() => copyWithToast(d?.resumeCommand ?? `claude --resume ${r.sessionId}`, 'Command')}
      >
        Copy command
      </button>
      <span class="muted resume-size" title="Large transcripts cost more to resume">
        {bytes(r.transcriptBytes)}
      </span>
      <span class="sep" aria-hidden="true" />
      <button class="btn" onClick={() => api.open(r.sessionId, 'dir').then((x) => showToast(x.message)).catch((e: Error) => showToast(e.message))} disabled={r.cwdExists === false}>
        Open dir
      </button>
      <button class="btn" onClick={() => api.open(r.sessionId, 'transcript').then((x) => showToast(x.message)).catch((e: Error) => showToast(e.message))}>
        Reveal transcript
      </button>
      <a
        class="btn"
        href={api.exportMarkdownUrl(r.sessionId)}
        download
        title="Download the conversation as Markdown, with secrets redacted"
      >
        Export Markdown
      </a>
      <button class="btn" aria-pressed={r.pinned} onClick={() => setMeta(r, { pinned: !r.pinned })}>
        {r.pinned ? 'Unpin' : 'Pin'}
      </button>
      <button
        class="btn"
        aria-pressed={r.archived}
        onClick={() => setMeta(r, { archived: !r.archived })}
        title="Archive hides it from the list. Claude's files are not touched."
      >
        {r.archived ? 'Unarchive' : 'Archive'}
      </button>
    </div>
  )
}

function EditableLabel({ r }: { r: SessionRow }) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState('')
  if (!editing)
    return (
      <h2 class="drawer-title">
        <span>{displayLabel(r)}</span>
        <button
          class="link-btn"
          onClick={() => {
            setValue(r.userLabel ?? '')
            setEditing(true)
          }}
        >
          Rename
        </button>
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
        aria-label="Your label for this session"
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

function Notes({ r }: { r: SessionRow }) {
  const [value, setValue] = useState(r.notes ?? '')
  useEffect(() => setValue(r.notes ?? ''), [r.sessionId])
  return (
    <textarea
      class="input notes"
      rows={3}
      placeholder="Notes (stored by this app only)"
      aria-label="Notes"
      value={value}
      onInput={(e) => setValue((e.target as HTMLTextAreaElement).value)}
      onBlur={() => {
        if ((value || null) !== (r.notes ?? null)) void setMeta(r, { notes: value || null })
      }}
    />
  )
}

export function Drawer() {
  const id = drawerId.value
  const r = id ? rows.value.get(id) : undefined
  const { detail: d, error } = useDetail(id)
  if (!id) return null
  if (!r)
    return (
      <aside class="drawer" aria-label="Session details">
        <button class="icon-btn close" aria-label="Close" onClick={() => (drawerId.value = null)}>
          ×
        </button>
        <p class="muted">This session is no longer listed (its transcript may have been deleted).</p>
      </aside>
    )

  const byModel = d ? Object.entries(d.tokensByModel) : []
  return (
    <aside class="drawer" aria-label="Session details">
      <header class="drawer-head">
        <StatusBadge r={r} />
        {r.waitingFor && <span class="waiting">{r.waitingFor}</span>}
        <span class="spacer" />
        <span class="muted small">
          status from {r.statusSource}
          {r.pid != null && ` · pid ${r.pid}`}
          {d?.tty && ` · ${d.tty}`}
        </span>
        <button class="icon-btn close" aria-label="Close details" onClick={() => (drawerId.value = null)}>
          ×
        </button>
      </header>
      <EditableLabel r={r} />
      {r.userLabel && <p class="muted small">Claude's title: {r.label}</p>}

      <Actions r={r} d={d} />
      {r.permissionMode === 'bypassPermissions' && !isLiveInteractive(r) && (
        <p class="note">This session ran with bypass permissions, which is not restored on resume.</p>
      )}
      {error && <p class="note error">Couldn't load details: {error}</p>}

      <section>
        <dl class="kv">
          <dt>Directory</dt>
          <dd>
            {r.cwd ? <Copyable text={r.cwd} label="Directory" /> : '—'}
            {r.cwdExists === false && <span class="note error"> no longer exists</span>}
          </dd>
          <dt>Session ID</dt>
          <dd>
            <Copyable text={r.sessionId} label="Session ID" />
          </dd>
          <dt>Resume</dt>
          <dd>
            <Copyable text={d?.resumeCommand ?? `claude --resume ${r.sessionId}`} label="Resume command" />
          </dd>
          <dt>Transcript</dt>
          <dd>
            <Copyable text={r.transcriptPath} label="Transcript path" />
          </dd>
          <dt>Branch</dt>
          <dd>
            {r.gitBranch ?? '—'}
            {r.pr && (
              <>
                {' · '}
                {safeHttpUrl(r.pr.url) ? (
                  <a href={safeHttpUrl(r.pr.url)!} target="_blank" rel="noreferrer noopener">
                    {r.pr.repository}#{r.pr.number}
                  </a>
                ) : (
                  `${r.pr.repository}#${r.pr.number}`
                )}
              </>
            )}
          </dd>
          <dt>Activity</dt>
          <dd title={exactTime(r.lastActivityAt)}>
            {relTime(r.lastActivityAt, now.value)} · started {exactTime(r.startedAt) || '—'}
          </dd>
          <dt>Model</dt>
          <dd class="model-list">
            {r.model ? [r.model, ...r.models].map((m) => <ModelBadge key={m} model={m} />) : '—'}
          </dd>
          <dt>Context</dt>
          <dd>
            <ContextBar r={r} />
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
        <Notes r={r} />
      </section>

      {(r.summary || r.firstPrompt) && (
        <section>
          {r.summary && (
            <>
              <h3>Summary</h3>
              <p class="prose">{r.summary}</p>
            </>
          )}
          {r.firstPrompt && (
            <>
              <h3>First prompt</h3>
              <p class="prose clamp">{r.firstPrompt}</p>
            </>
          )}
        </section>
      )}

      {d && d.recent.length > 0 && (
        <section>
          <h3>Recent messages</h3>
          <ol class="peek">
            {d.recent.map((m, i) => (
              <li key={m.uuid ?? i} class={`msg msg-${m.role}`}>
                <div class="msg-head">
                  <span>{m.role === 'tool' ? (m.toolName ?? 'tool') : m.role}</span>
                  <span class="muted" title={exactTime(m.at)}>
                    {relTime(m.at, now.value)}
                  </span>
                </div>
                <div class="msg-body">{m.text}</div>
              </li>
            ))}
          </ol>
          {d.lastTool && (
            <p class="small muted">
              Last tool: <code>{d.lastTool.name}</code> {d.lastTool.summary} · {relTime(d.lastTool.at, now.value)}
            </p>
          )}
        </section>
      )}

      {d && (
        <section>
          <h3>Context over time</h3>
          <Sparkline d={d} />
          {d.compactions.length > 0 && (
            <p class="small muted">
              {d.compactions.length} compaction{d.compactions.length === 1 ? '' : 's'}:{' '}
              {d.compactions
                .slice(-4)
                .map((c) => `${c.trigger} ${relTime(c.at, now.value)}${c.preTokens ? ` at ${compact(c.preTokens)}` : ''}`)
                .join(', ')}
            </p>
          )}
          {r.context.compactions >= 3 && (
            <p class="note">This session has compacted several times. A handoff note or a fresh session may serve better.</p>
          )}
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
                  <td title={m}>{shortModel(m)}</td>
                  <td class="num">{compact(t.input)}</td>
                  <td class="num">{compact(t.output)}</td>
                  <td class="num">{compact(t.cacheRead)}</td>
                  <td class="num">{compact(t.cacheWrite5m + t.cacheWrite1h)}</td>
                  <td class="num">{t.usd == null ? '—' : `~$${t.usd.toFixed(2)}`}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td>Total</td>
                <td class="num" colSpan={4}>
                  {compact(totalTokens(r.tokens))}
                </td>
                <td class="num">{r.cost.usd == null ? '—' : `${r.cost.source === 'reported' ? '' : '~'}$${r.cost.usd.toFixed(2)}`}</td>
              </tr>
            </tfoot>
          </table>
        </section>
      )}

      {d && d.subagents.length > 0 && (
        <section>
          <h3>
            Subagents <span class="muted small"><SubagentCell r={r} /></span>
          </h3>
          <ul class="subagents">
            {d.subagents.map((s) => (
              <li key={s.agentId}>
                <span class={`sa-status sa-${s.status}`}>{s.status.replace('_', ' ')}</span>
                <span class="sa-type">{s.agentType ?? 'agent'}</span>
                <span class="muted">{shortModel(s.model)}</span>
                <span class="sa-desc" title={s.description ?? ''}>
                  {s.description}
                </span>
                <span class="muted small" title={`Started ${exactTime(s.startedAt)}`}>
                  {relTime(s.lastActivityAt, now.value)}
                  {s.lastTool && ` · ${s.lastTool}`}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {d && d.filesTouched.length > 0 && (
        <section>
          <h3>Files touched</h3>
          <ul class="files">
            {d.filesTouched.slice(0, 60).map((f) => (
              <li key={f}>
                <code>{f}</code>
              </li>
            ))}
            {d.filesTouched.length > 60 && <li class="muted">and {d.filesTouched.length - 60} more</li>}
          </ul>
        </section>
      )}

      {d && d.hookEvents.length > 0 && (
        <section>
          <h3>Hook events</h3>
          <ul class="files">
            {d.hookEvents.slice(-10).map((h, i) => (
              <li key={i} class="small">
                <code>{h.event}</code> <span class="muted">{relTime(h.at, now.value)}</span> {h.detail}
              </li>
            ))}
          </ul>
        </section>
      )}
    </aside>
  )
}
