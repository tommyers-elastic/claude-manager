import type { Cost, DerivedStatus, ProviderId, SessionRow, TokenTotals } from '../../shared/types.ts'

export function relTime(iso: string | null, now: number): string {
  if (!iso) return '—'
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return '—'
  const s = Math.max(0, Math.round((now - t) / 1000))
  if (s < 45) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 36) return `${h}h ago`
  const d = Math.round(h / 24)
  if (d < 60) return `${d}d ago`
  return `${Math.round(d / 30)}mo ago`
}

export function duration(iso: string | null, now: number): string {
  if (!iso) return '—'
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return '—'
  const m = Math.max(0, Math.round((now - t) / 60000))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ${m % 60}m`
  return `${Math.floor(h / 24)}d`
}

export function exactTime(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString()
}

export function compact(n: number | null | undefined): string {
  if (n == null) return '—'
  if (n < 1000) return String(n)
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}k`
  if (n < 1e9) return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)}M`
  return `${(n / 1e9).toFixed(1)}B`
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(1)} GB`
}

export function totalTokens(t: TokenTotals): number {
  return t.input + t.output + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h
}

export function tokenBreakdown(t: TokenTotals): string {
  return [
    `Input ${t.input.toLocaleString()}`,
    `Output ${t.output.toLocaleString()}`,
    `Cache read ${t.cacheRead.toLocaleString()}`,
    `Cache write (5m) ${t.cacheWrite5m.toLocaleString()}`,
    `Cache write (1h) ${t.cacheWrite1h.toLocaleString()}`,
    `${t.requests.toLocaleString()} requests`,
  ].join('\n')
}

function usd(n: number): string {
  if (n < 0.01) return n === 0 ? '0.00' : '<0.01'
  if (n < 100) return n.toFixed(2)
  return Math.round(n).toLocaleString()
}

export function costText(c: Cost): string {
  if (c.usd == null || c.source === 'unknown') return '—'
  const prefix = c.source === 'reported' || c.source === 'provider' ? '$' : c.source === 'partial' ? '≥$' : '~$'
  return prefix + usd(c.usd)
}

/** An estimated amount (learned rates, never Claude Code's own records); a lower bound when some tokens had no rate. */
export function estUsd(n: number | null | undefined, lowerBound = false): string {
  return n == null ? '—' : (lowerBound ? '≥$' : '~$') + usd(n)
}

export function costTitle(c: Cost): string {
  switch (c.source) {
    case 'reported':
      return "$ — Claude Code's own figure, recorded when the session last exited. Indicative on subscription plans."
    case 'estimated':
      return '~$ — estimate: Claude Code records a cost when a session exits, and there is none covering this session\'s latest work (it is running, was resumed, or never exited cleanly). Those tokens are priced with rates learned from earlier records. Indicative on subscription plans.'
    case 'provider':
      return "$ — opencode's own figure, recorded per request (subagents included)."
    case 'partial':
      return `Lower bound: no known rate for ${c.unpricedModels?.join(', ') ?? 'some models'}.`
    default:
      return 'Unknown: no token data or no known rate.'
  }
}

export type ModelFamily = 'opus' | 'sonnet' | 'haiku' | 'fable' | 'other'

/**
 * opencode ids are `providerID/modelID`, where the model id may itself hold
 * slashes (openrouter/anthropic/claude-sonnet-4.5): the provider is the first
 * segment and the model name the last. Other tools' ids are used whole (a
 * Claude row may carry a Vertex resource path or an ARN).
 */
export function splitModel(m: string, provider?: ProviderId): { provider: string | null; id: string } {
  if (provider !== 'opencode') return { provider: null, id: m }
  const parts = m.split('/').filter(Boolean)
  return parts.length > 1 ? { provider: parts[0], id: parts[parts.length - 1] } : { provider: null, id: m }
}

/** claude-opus-5-5 (or opencode's anthropic/claude-opus-5-5) -> opus; drives the badge colour. */
export function modelFamily(m: string | null, provider?: ProviderId): ModelFamily {
  const f = m ? /^claude-([a-z]+)/.exec(splitModel(m, provider).id)?.[1] : null
  return f === 'opus' || f === 'sonnet' || f === 'haiku' || f === 'fable' ? f : 'other'
}

/**
 * claude-opus-5-5 -> Opus 5.5; opencode's openai/gpt-5.2-codex -> gpt-5.2-codex
 * (modelTitle carries the provider). A trailing date is not a minor version.
 */
export function shortModel(m: string | null, provider?: ProviderId): string {
  if (!m) return '—'
  const id = splitModel(m, provider).id
  const match = /^claude-([a-z]+)-(\d+)(?:[-.](\d{1,2})(?!\d))?/.exec(id)
  if (!match) return id
  const family = match[1][0].toUpperCase() + match[1].slice(1)
  return `${family} ${match[2]}${match[3] ? '.' + match[3] : ''}${id.includes('[1m]') ? ' 1M' : ''}`
}

/** Tooltip for a model: the full id, plus the provider for opencode's `providerID/modelID`. */
export function modelTitle(m: string, provider?: ProviderId): string {
  const p = splitModel(m, provider).provider
  return p ? `${m}\nProvider: ${p}` : m
}

/** Whether a search-box query has a term matched against transcript text, not only filters like dir: (mirrors server/search.ts parseQuery). */
export function hasFullTextTerm(q: string): boolean {
  const re = /(\w+):("([^"]*)"|\S+)|"([^"]*)"|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(q))) {
    const [, key, , , phrase, word] = m
    if (key) {
      if (!['dir', 'branch', 'model', 'status', 'after', 'role'].includes(key.toLowerCase())) return true
    } else if (phrase !== undefined ? phrase.trim() : word) return true
  }
  return false
}

export function shortPath(p: string | null, home: string | null): string {
  if (!p) return '—'
  if (home && (p === home || p.startsWith(home + '/'))) return '~' + p.slice(home.length)
  return p
}

/** Best guess at the home directory from the paths we've seen. */
export function guessHome(rows: SessionRow[]): string | null {
  for (const r of rows) {
    const m = r.cwd ? /^(\/Users\/[^/]+|\/home\/[^/]+)/.exec(r.cwd) : null
    if (m) return m[1]
  }
  return null
}

export const PROVIDER_LABEL: Record<ProviderId, string> = { claude: 'Claude Code', opencode: 'opencode' }

export const STATUS_LABEL: Record<DerivedStatus, string> = {
  needs_you: 'Needs you',
  working: 'Working',
  idle: 'Idle',
  failed: 'Failed',
  stopped: 'Stopped',
  recent: 'Recent',
  stale: 'Stale',
}

export const STATUS_ORDER: DerivedStatus[] = ['needs_you', 'working', 'idle', 'failed', 'stopped', 'recent', 'stale']

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

/** One readable line from Markdown-ish text: drop emphasis, code ticks, list and heading markers. */
export function plainLine(s: string | null | undefined): string {
  if (!s) return ''
  return s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*(?:[-*+]|\d+\.|#{1,6})\s+/gm, '')
    .replace(/(\*\*|__|`)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

export const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
