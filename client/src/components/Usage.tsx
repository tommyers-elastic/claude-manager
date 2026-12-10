import type { ComponentChildren } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { UsageBucket, UsageReport } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { PROVIDER_LABEL, compact, costText, estUsd, shortPath } from '../format.ts'
import { drawerId, home, providersPresent, rows, selectedId, usageDays } from '../store.ts'
import { DirPath, ModelName } from './Table.tsx'

const RANGES = [7, 30, 90]
const REFRESH_MS = 60_000

/** 'YYYY-MM-DD' (local) -> Date at local midnight. */
const parseDay = (d: string) => {
  const [y, m, day] = d.split('-').map(Number)
  return new Date(y, m - 1, day)
}
const localDay = (t: Date) =>
  `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`
const dayLabel = (d: string, long = false) =>
  parseDay(d).toLocaleDateString(undefined, long ? { weekday: 'short', month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric' })

const ESTIMATE_NOTE =
  "Estimates: each session's cost (as on its row) spread over its days by usage, priced with rates learned from Claude Code cost records. Indicative on subscription plans."
const OPENCODE_NOTE = " opencode sessions use opencode's own per-request figures."

function useUsage(days: number) {
  const [report, setReport] = useState<UsageReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const seq = useRef(0)
  useEffect(() => {
    const load = async () => {
      const n = ++seq.current
      setLoading(true)
      try {
        const r = await api.usage(days)
        // A newer request (range change, refresh) supersedes this one.
        if (n !== seq.current) return
        setReport(r)
        setError(null)
      } catch (err) {
        if (n === seq.current) setError((err as Error).message)
      } finally {
        if (n === seq.current) setLoading(false)
      }
    }
    void load()
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load()
    }, REFRESH_MS)
    const onVis = () => {
      if (document.visibilityState === 'visible') void load()
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVis)
      seq.current++
    }
  }, [days])
  return { report, error, loading }
}

function niceStep(x: number) {
  if (x <= 0) return 1
  const p = 10 ** Math.floor(Math.log10(x))
  const f = x / p
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p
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

type Metric = 'usd' | 'tokens'

function valueText(b: UsageBucket, metric: Metric) {
  if (metric === 'tokens') return `${b.tokens.toLocaleString()} tokens`
  if (b.usd == null) return b.tokens ? `not priced (${compact(b.tokens)} tokens)` : 'no usage'
  return `${estUsd(b.usd)} · ${compact(b.tokens)} tokens`
}

function DailyChart({ report, metric }: { report: UsageReport; metric: Metric }) {
  const [wrap, width] = useWidth<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  const days = report.byDay
  const n = days.length
  const H = 180
  const M = { top: 10, right: 4, bottom: 22, left: 52 }
  const plotW = Math.max(0, width - M.left - M.right)
  const plotH = H - M.top - M.bottom
  const val = (b: UsageBucket) => (metric === 'usd' ? (b.usd ?? 0) : b.tokens)
  const max = Math.max(0, ...days.map(val))
  const step = niceStep(max / 4)
  const top = max > 0 ? Math.ceil(max / step) * step : 4 * step
  const y = (v: number) => M.top + plotH - (v / top) * plotH
  const band = n ? plotW / n : 0
  const bw = Math.max(1, Math.min(24, band - Math.max(2, band * 0.25)))
  const ticks: number[] = []
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(v)
  const tickText = (v: number) =>
    metric === 'usd' ? `$${step < 1 ? v.toFixed(2) : v.toLocaleString()}` : compact(v)
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, plotW / 56)))
  const oldest = report.oldestTranscriptAt ? localDay(new Date(report.oldestTranscriptAt)) : null
  const firstCovered = oldest ? days.findIndex((d) => d.day >= oldest) : 0
  const what = metric === 'usd' ? 'Estimated cost' : 'Tokens'

  const h = hover != null && hover < n ? hover : null
  const hb = h != null ? days[h] : null
  const tipX = h != null ? Math.min(Math.max(M.left + (h + 0.5) * band, 70), width - 70) : 0

  return (
    <div class="chart" ref={wrap}>
      {width > 0 && (
        <svg
          width={width}
          height={H}
          role="group"
          aria-label={`${what} per day, ${dayLabel(report.from)} to ${dayLabel(report.to)}. Left and right arrows step through days.`}
          tabIndex={0}
          onMouseLeave={() => setHover(null)}
          onBlur={() => setHover(null)}
          onFocus={() => setHover((x) => x ?? n - 1)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
              e.preventDefault()
              const d = e.key === 'ArrowLeft' ? -1 : 1
              setHover((x) => Math.max(0, Math.min(n - 1, (x ?? n - 1) + d)))
            } else if (e.key === 'Home' || e.key === 'End') {
              e.preventDefault()
              setHover(e.key === 'Home' ? 0 : n - 1)
            }
          }}
        >
          {firstCovered > 0 && (
            <rect class="chart-uncovered" x={M.left} y={M.top} width={firstCovered * band} height={plotH}>
              <title>Transcripts from these days have been deleted by Claude Code: not counted</title>
            </rect>
          )}
          {ticks.map((v) => (
            <g key={v}>
              <line class={v === 0 ? 'chart-base' : 'chart-grid'} x1={M.left} x2={width - M.right} y1={y(v)} y2={y(v)} />
              <text class="chart-tick" x={M.left - 6} y={y(v)} dy="0.32em" text-anchor="end">
                {tickText(v)}
              </text>
            </g>
          ))}
          {days.map((d, i) => {
            const v = val(d)
            const x = M.left + i * band + (band - bw) / 2
            const label = `${dayLabel(d.day, true)}: ${valueText(d, metric)}`
            const bh = Math.max(0, y(0) - y(v))
            const r = Math.min(4, bw / 2, bh)
            const y0 = y(0)
            const yt = y0 - bh
            const unpriced = metric === 'usd' && d.usd == null && d.tokens > 0
            return (
              <g key={d.day} role="img" aria-label={label}>
                {bh > 0 && (
                  <path
                    class={`chart-bar${h === i ? ' on' : ''}`}
                    d={`M${x},${y0}V${yt + r}A${r},${r} 0 0 1 ${x + r},${yt}H${x + bw - r}A${r},${r} 0 0 1 ${x + bw},${yt + r}V${y0}Z`}
                  />
                )}
                {unpriced && <rect class="chart-unpriced" x={x} y={y0 - 3} width={bw} height={2} />}
                {i % labelEvery === 0 && (
                  <text class="chart-tick" x={M.left + (i + 0.5) * band} y={H - 6} text-anchor="middle">
                    {dayLabel(d.day)}
                  </text>
                )}
                <rect
                  class="chart-hit"
                  x={M.left + i * band}
                  y={M.top}
                  width={band}
                  height={plotH}
                  onMouseEnter={() => setHover(i)}
                />
              </g>
            )
          })}
        </svg>
      )}
      {hb && (
        <div class="chart-tip" style={{ left: `${tipX}px` }} aria-live="polite">
          <strong>{dayLabel(hb.day, true)}</strong>
          <span>{metric === 'usd' ? (hb.usd == null ? (hb.tokens ? 'not priced' : 'no usage') : estUsd(hb.usd)) : `${compact(hb.tokens)} tokens`}</span>
          <span class="muted">
            {metric === 'usd' && `${compact(hb.tokens)} tokens · `}
            {hb.requests.toLocaleString()} requests
          </span>
          {hb.unpricedTokens > 0 && metric === 'usd' && hb.usd != null && (
            <span class="muted">{compact(hb.unpricedTokens)} tokens not priced</span>
          )}
        </div>
      )}
    </div>
  )
}

/** `exact` for a tool's own recorded cost (opencode): shown as is, not as an estimate. */
function CostCell({ b, exact }: { b: UsageBucket; exact?: boolean }) {
  if (exact && b.usd != null) return <span title="opencode's own figure, recorded per request">{costText({ usd: b.usd, source: 'provider' })}</span>
  if (b.usd == null)
    return (
      <span class="muted" title="No known rate for these tokens">
        not priced
      </span>
    )
  return (
    <span
      title={
        b.unpricedTokens
          ? `Lower bound: ${b.unpricedTokens.toLocaleString()} tokens have no known rate`
          : ESTIMATE_NOTE + (providersPresent.value.has('opencode') ? OPENCODE_NOTE : '')
      }
    >
      {estUsd(b.usd, b.unpricedTokens > 0)}
    </span>
  )
}

function Dir({ cwd }: { cwd: string | null }) {
  if (!cwd) return <span class="muted">(unknown directory)</span>
  let repo: string | null = null
  for (const r of rows.value.values())
    if (r.cwd === cwd) {
      repo = r.repoName
      break
    }
  return (
    <span class="dir" title={cwd}>
      <DirPath cwd={cwd} repo={repo} />
    </span>
  )
}

const LIMIT = 12

function Panel({ title, total, children }: { title: string; total: number; children: (limit: number) => ComponentChildren }) {
  const [all, setAll] = useState(false)
  return (
    <section class="card">
      <div class="card-head">
        <h3>{title}</h3>
        {total > 0 && <span class="faint small">{total}</span>}
      </div>
      {total === 0 ? <p class="muted small">Nothing in this range.</p> : children(all ? Infinity : LIMIT)}
      {total > LIMIT && (
        <button class="link-btn small" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${total}`}
        </button>
      )}
    </section>
  )
}

function Tables({ report }: { report: UsageReport }) {
  const open = (id: string) => {
    selectedId.value = id
    drawerId.value = id
  }
  return (
    <div class="usage-grid">
      <Panel title="By model" total={report.byModel.length}>
        {(limit) => (
          <table class="mini card-table">
            <thead>
              <tr>
                <th>Model</th>
                <th class="num">Tokens</th>
                <th class="num">Requests</th>
                <th class="num">Est. cost</th>
              </tr>
            </thead>
            <tbody>
              {report.byModel.slice(0, limit).map((m) => (
                <tr key={`${m.provider}:${m.model}`}>
                  <td>
                    <ModelName model={m.model} provider={m.provider} />
                  </td>
                  <td class="num">{compact(m.tokens)}</td>
                  <td class="num">{m.requests.toLocaleString()}</td>
                  <td class="num">
                    <CostCell b={m} exact={m.provider !== 'claude'} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
      <Panel title="By project" total={report.byProject.length}>
        {(limit) => (
          <table class="mini card-table">
            <thead>
              <tr>
                <th>Directory</th>
                <th class="num">Sessions</th>
                <th class="num">Tokens</th>
                <th class="num">Est. cost</th>
              </tr>
            </thead>
            <tbody>
              {report.byProject.slice(0, limit).map((p) => (
                <tr key={p.cwd ?? ''}>
                  <td class="cell-clip">
                    <Dir cwd={p.cwd} />
                  </td>
                  <td class="num">{p.sessions.toLocaleString()}</td>
                  <td class="num">{compact(p.tokens)}</td>
                  <td class="num">
                    <CostCell b={p} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
      <Panel title="Heaviest sessions" total={report.heaviest.length}>
        {(limit) => (
          <table class="mini card-table">
            <thead>
              <tr>
                <th>Session</th>
                <th class="num">Tokens</th>
                <th class="num">Est. cost</th>
              </tr>
            </thead>
            <tbody>
              {report.heaviest.slice(0, limit).map((s) => {
                const row = rows.value.get(s.sessionId)
                const label = row?.userLabel ?? s.label
                return (
                  <tr key={s.sessionId}>
                    <td class="cell-clip">
                      <button
                        class="link-btn heavy"
                        title={[label, s.cwd].filter(Boolean).join('\n')}
                        onClick={() => open(s.sessionId)}
                      >
                        <span class="label-text">{label}</span>
                        <span class="muted small">{shortPath(s.cwd, home.value)}</span>
                      </button>
                    </td>
                    <td class="num">{compact(s.tokens)}</td>
                    <td class="num">
                      <CostCell b={s} exact={row != null && row.provider !== 'claude'} />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </Panel>
    </div>
  )
}

function DayTable({ report }: { report: UsageReport }) {
  return (
    <details class="usage-days">
      <summary class="small muted">Daily figures as a table</summary>
      <table class="mini">
        <thead>
          <tr>
            <th>Day</th>
            <th class="num">Tokens</th>
            <th class="num">Requests</th>
            <th class="num">Est. cost</th>
          </tr>
        </thead>
        <tbody>
          {[...report.byDay].reverse().map((d) => (
            <tr key={d.day}>
              <td>{dayLabel(d.day, true)}</td>
              <td class="num">{d.tokens.toLocaleString()}</td>
              <td class="num">{d.requests.toLocaleString()}</td>
              <td class="num">{d.tokens || d.usd != null ? <CostCell b={d} /> : <span class="muted">—</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  )
}

export function UsageView() {
  const days = RANGES.includes(usageDays.value) ? usageDays.value : 30
  const { report, error, loading } = useUsage(days)
  const [metricPref, setMetric] = useState<Metric>('usd')
  const anyPriced = !!report?.byDay.some((d) => d.usd != null && d.usd > 0)
  const metric: Metric = anyPriced ? metricPref : 'tokens'
  const t = report?.total
  const oldest = report?.oldestTranscriptAt ? new Date(report.oldestTranscriptAt) : null
  const partial = !!(report && oldest && localDay(oldest) > report.from)

  const today = report?.byDay.length ? report.byDay[report.byDay.length - 1] : null
  const activeDays = report?.byDay.filter((d) => d.tokens > 0).length ?? 0
  const opencode = providersPresent.value.has('opencode')
  const byProvider = report?.byProvider ?? []

  return (
    <>
      <div class="toolbar page-head">
        <h2>Usage</h2>
        <div class="seg" role="group" aria-label="Range">
          {RANGES.map((n) => (
            <button key={n} class={days === n ? 'on' : ''} aria-pressed={days === n} onClick={() => (usageDays.value = n)}>
              {n} days
            </button>
          ))}
        </div>
        {report && (
          <span class="faint small">
            {dayLabel(report.from)} – {dayLabel(report.to)}
          </span>
        )}
        <span class="spacer" />
        {loading && <span class="spinner" aria-label="Updating" />}
      </div>

      <div class="page">
      {error && <p class="note error">Couldn't load usage: {error}</p>}
      {!report && !error && <p class="muted">Loading…</p>}

      {report && t && (
        <>
          <div class="kpis">
            <div class="kpi" title={ESTIMATE_NOTE + (opencode ? OPENCODE_NOTE : '')}>
              <div class="kpi-label">Estimated cost</div>
              <div class="kpi-value">{estUsd(t.usd, t.unpricedTokens > 0)}</div>
              <div class="kpi-hint">
                {t.usd != null && activeDays ? `${estUsd(t.usd / activeDays)} per active day` : 'Not priced'}
              </div>
            </div>
            <div class="kpi">
              <div class="kpi-label">Tokens</div>
              <div class="kpi-value">{compact(t.tokens)}</div>
              <div class="kpi-hint">{today ? `${compact(today.tokens)} today` : ''}</div>
            </div>
            <div class="kpi">
              <div class="kpi-label">Requests</div>
              <div class="kpi-value">{t.requests.toLocaleString()}</div>
              <div class="kpi-hint">{today ? `${today.requests.toLocaleString()} today` : ''}</div>
            </div>
            <div class="kpi">
              <div class="kpi-label">Sessions</div>
              <div class="kpi-value">{t.sessions.toLocaleString()}</div>
              <div class="kpi-hint">
                active on {activeDays} of {report.byDay.length} days
              </div>
            </div>
          </div>
          {byProvider.length > 1 && (
            <p class="muted small page-note">
              {byProvider.map((p, i) => (
                <span key={p.provider}>
                  {i > 0 && ' · '}
                  <strong>{PROVIDER_LABEL[p.provider] ?? p.provider}</strong>{' '}
                  {p.provider === 'claude' ? estUsd(p.usd, p.unpricedTokens > 0) : costText({ usd: p.usd, source: 'provider' })}, {compact(p.tokens)} tokens,{' '}
                  {p.sessions.toLocaleString()} session{p.sessions === 1 ? '' : 's'}
                </span>
              ))}
            </p>
          )}
          <p class="faint small page-note">
            Estimates, not billed amounts: each session's cost (as on its row) is spread over its days by usage, priced with rates learned from Claude Code's cost records.
            {opencode && OPENCODE_NOTE}
            {t.unpricedTokens > 0 &&
              ` ${compact(t.unpricedTokens)} tokens are from models with no known rate and aren't priced, so totals are lower bounds.`}
          </p>
          {partial && oldest && (
            <p class="note">
              Claude Code has deleted transcripts from before {oldest.toLocaleDateString()}, so earlier days in this range
              aren't covered.
            </p>
          )}

          <section class="card">
            <div class="card-head">
              <h3>{metric === 'usd' ? 'Estimated cost per day' : 'Tokens per day'}</h3>
              <span class="spacer" />
              {anyPriced ? (
                <div class="seg small" role="group" aria-label="Chart measure">
                  <button class={metric === 'usd' ? 'on' : ''} aria-pressed={metric === 'usd'} onClick={() => setMetric('usd')}>
                    Cost
                  </button>
                  <button
                    class={metric === 'tokens' ? 'on' : ''}
                    aria-pressed={metric === 'tokens'}
                    onClick={() => setMetric('tokens')}
                  >
                    Tokens
                  </button>
                </div>
              ) : (
                <span class="muted small">Nothing in this range could be priced</span>
              )}
            </div>
            <DailyChart report={report} metric={metric} />
            <DayTable report={report} />
          </section>

          <Tables report={report} />
        </>
      )}
      </div>
    </>
  )
}
