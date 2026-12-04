// Cost estimation without hard-coded prices.
//
// Claude Code writes a `cost-state` entry (cumulative across resumes) with
// per-model token totals and the dollar cost it computed. Each one is an
// equation:   cost = p*(input + 1.25*write5m + 2*write1h) + o*output + r*cacheRead + s*webSearches
// The cache-write multipliers were checked against real data (docs/spike.md).
// Fitting p, o, r per model across many entries recovers the rates Claude Code
// itself used, and they follow price changes automatically. Seed prices from
// the config are only a fallback for models never seen in a cost-state.

import type { AppConfig, Cost, TokenTotals } from '../shared/types.ts'

export interface Rates {
  input: number // $ per token
  output: number
  /** null when never observed: tokens of that kind can't be priced. */
  cacheRead: number | null
  source: 'learned' | 'seed'
}

/** $ per web search request (Anthropic list price, $10 / 1000). */
const WEB_SEARCH_USD = 0.01

interface Sample { tokens: TokenTotals; costUSD: number }

export class Pricing {
  private samples = new Map<string, Map<string, Sample>>()
  private learned = new Map<string, Rates>()
  private dirty = true
  private seeds: AppConfig['seedPrices'] = {}

  setSeeds(seeds: AppConfig['seedPrices']) { this.seeds = seeds; this.dirty = true }

  /** Record a cost-state model entry. Keyed so repeats of one entry don't double-weight. */
  addSample(model: string, tokens: TokenTotals, costUSD: number) {
    if (!(costUSD > 0)) return
    const key = [tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite5m, tokens.cacheWrite1h, tokens.webSearches].join(',')
    let m = this.samples.get(model)
    if (!m) this.samples.set(model, (m = new Map()))
    if (!m.has(key)) { m.set(key, { tokens, costUSD }); this.dirty = true }
  }

  rates(model: string): Rates | null {
    if (this.dirty) this.refit()
    const l = this.learned.get(model)
    if (l) return l
    const base = baseModel(model)
    const seed = this.seeds[model] ?? this.seeds[base]
    if (seed) return { input: seed.input / 1e6, output: seed.output / 1e6, cacheRead: seed.cacheRead / 1e6, source: 'seed' }
    return this.learned.get(base) ?? null
  }

  price(model: string, t: TokenTotals): number | null {
    const r = this.rates(model)
    if (!r) return null
    if (r.cacheRead === null && t.cacheRead > 0) return null
    return r.input * (t.input + 1.25 * t.cacheWrite5m + 2 * t.cacheWrite1h) +
      r.output * t.output + (r.cacheRead ?? 0) * t.cacheRead + WEB_SEARCH_USD * t.webSearches
  }

  /** Price a per-model token map. */
  priceAll(byModel: Record<string, TokenTotals>): { usd: number; unpriced: string[]; anySeed: boolean } {
    let usd = 0
    const unpriced: string[] = []
    let anySeed = false
    for (const [model, t] of Object.entries(byModel)) {
      const p = this.price(model, t)
      if (p === null) unpriced.push(model)
      else {
        usd += p
        if (this.rates(model)?.source === 'seed') anySeed = true
      }
    }
    return { usd, unpriced, anySeed }
  }

  /** For the UI / debugging. */
  table(): Record<string, { input: number; output: number; cacheRead: number; source: string; samples: number }> {
    if (this.dirty) this.refit()
    const out: Record<string, any> = {}
    for (const [m, r] of this.learned) {
      out[m] = { input: r.input * 1e6, output: r.output * 1e6, cacheRead: r.cacheRead === null ? null : r.cacheRead * 1e6, source: r.source, samples: this.samples.get(m)?.size ?? 0 }
    }
    return out
  }

  private refit() {
    this.learned.clear()
    for (const [model, m] of this.samples) {
      const r = fit([...m.values()])
      if (r) this.learned.set(model, r)
    }
    this.dirty = false
  }
}

/** `claude-sonnet-5[1m]` -> `claude-sonnet-5` */
export function baseModel(model: string): string {
  return model.replace(/\[[^\]]*\]$/, '')
}

/**
 * Least-squares fit of (input, output, cacheRead) rates, made robust by
 * repeatedly dropping the worst-fitting sample until the rest agree within 1%.
 * Outliers are real (fast mode and long-context pricing, entries without a
 * cache-write tier split), so a fit is trusted only if at least 4 samples and
 * three quarters of them agree. Otherwise we'd rather fall back than mislead.
 */
export function fit(samples: Sample[]): Rates | null {
  let rows = samples.map((s) => {
    const t = s.tokens
    return {
      x: [t.input + 1.25 * t.cacheWrite5m + 2 * t.cacheWrite1h, t.output, t.cacheRead],
      y: s.costUSD - WEB_SEARCH_USD * t.webSearches,
    }
  })
  const minInliers = Math.max(4, Math.ceil(rows.length * 0.75))
  while (rows.length >= minInliers) {
    const r = lsq(rows)
    if (!r) return null
    const errs = rows.map((row) => Math.abs(dot(r.perTok, row.x) - row.y) / Math.max(row.y, 0.001))
    const worst = errs.indexOf(Math.max(...errs))
    if (errs[worst] <= 0.01) {
      if (!r.used.includes(0) || !r.used.includes(1)) return null // unknown, not free
      return { input: r.perTok[0], output: r.perTok[1], cacheRead: r.used.includes(2) ? r.perTok[2] : null, source: 'learned' }
    }
    rows = rows.filter((_, i) => i !== worst)
  }
  return null
}

const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

function lsq(rows: { x: number[]; y: number }[]): { perTok: number[]; used: number[] } | null {
  // Columns with no data can't be fitted: solve only for the observed ones.
  const used = [0, 1, 2].filter((j) => rows.some((r) => r.x[j] > 0))
  if (used.length === 0 || rows.length < used.length) return null
  const k = used.length
  const A = Array.from({ length: k }, () => new Array(k).fill(0))
  const b = new Array(k).fill(0)
  for (const r of rows) {
    const xs = used.map((j) => r.x[j] / 1e6) // per-million keeps this well conditioned
    for (let i = 0; i < k; i++) {
      b[i] += xs[i] * r.y
      for (let j = 0; j < k; j++) A[i][j] += xs[i] * xs[j]
    }
  }
  const sol = solve(A, b)
  if (!sol || sol.some((v) => !Number.isFinite(v) || v < 0)) return null
  const perTok = [0, 0, 0]
  used.forEach((j, i) => { perTok[j] = sol[i] / 1e6 })
  return { perTok, used }
}

function solve(A: number[][], b: number[]): number[] | null {
  const n = b.length
  const M = A.map((row, i) => [...row, b[i]])
  for (let c = 0; c < n; c++) {
    let p = c
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r
    if (Math.abs(M[p][c]) < 1e-12) return null
    ;[M[c], M[p]] = [M[p], M[c]]
    for (let r = 0; r < n; r++) {
      if (r === c) continue
      const f = M[r][c] / M[c][c]
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]
    }
  }
  return M.map((row, i) => row[n] / row[i])
}

/**
 * Session cost. If Claude Code's own cumulative cost-state is current (no
 * requests since), it is authoritative. Otherwise: reported total plus the
 * estimated cost of main-thread tokens since, plus subagents started since.
 * With no cost-state at all, estimate everything from transcript tokens, which
 * is a slight undercount (side requests such as title generation aren't
 * logged in the transcript), so it is labelled an estimate.
 */
export function sessionCost(
  pricing: Pricing,
  opts: {
    costState: { totalCostUSD: number; requestsSeen: number; mainTokensAt: Record<string, TokenTotals>; at: string | null } | null
    requests: number
    mainByModel: Record<string, TokenTotals>
    subagents: { firstAt: string | null; byModel: Record<string, TokenTotals> }[]
  },
): Cost {
  const { costState } = opts
  const subAfter = (at: string | null) =>
    opts.subagents.filter((s) => !at || !s.firstAt || s.firstAt > at)
  if (costState && costState.requestsSeen === opts.requests && subAfter(costState.at).length === 0) {
    return { usd: costState.totalCostUSD, source: 'reported' }
  }
  const delta: Record<string, TokenTotals> = {}
  const base = costState?.mainTokensAt ?? {}
  for (const [m, t] of Object.entries(opts.mainByModel)) {
    const b = base[m]
    delta[m] = b ? diff(t, b) : { ...t }
  }
  for (const s of costState ? subAfter(costState.at) : opts.subagents) {
    for (const [m, t] of Object.entries(s.byModel)) delta[m] = delta[m] ? add(delta[m], t) : { ...t }
  }
  const priced = pricing.priceAll(delta)
  const usd = (costState?.totalCostUSD ?? 0) + priced.usd
  const hasTokens = Object.keys(delta).length > 0
  if (!costState && !hasTokens) return { usd: null, source: 'unknown' }
  if (priced.unpriced.length) return { usd, source: 'partial', unpricedModels: priced.unpriced }
  return { usd, source: 'estimated' }
}

function diff(a: TokenTotals, b: TokenTotals): TokenTotals {
  return {
    input: Math.max(0, a.input - b.input), output: Math.max(0, a.output - b.output),
    cacheRead: Math.max(0, a.cacheRead - b.cacheRead), cacheWrite5m: Math.max(0, a.cacheWrite5m - b.cacheWrite5m),
    cacheWrite1h: Math.max(0, a.cacheWrite1h - b.cacheWrite1h), requests: Math.max(0, a.requests - b.requests),
    webSearches: Math.max(0, a.webSearches - b.webSearches),
  }
}
function add(a: TokenTotals, b: TokenTotals): TokenTotals {
  return {
    input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite5m: a.cacheWrite5m + b.cacheWrite5m, cacheWrite1h: a.cacheWrite1h + b.cacheWrite1h,
    requests: a.requests + b.requests, webSearches: a.webSearches + b.webSearches,
  }
}
