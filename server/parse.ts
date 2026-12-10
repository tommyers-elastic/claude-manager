// Transcript parsing. The JSONL format is internal to Claude Code and can change
// between releases, so every read here is defensive: unknown entry types are
// ignored, missing fields leave the accumulator untouched, and a bad line is
// skipped rather than failing the file. Everything Claude-format-specific
// lives in this module.
//
// The accumulator is plain JSON so it can be persisted with the byte offset it
// covers; later reads only process appended bytes.

import type { Compaction, TokenTotals } from '../shared/types.ts'

export const emptyTokens = (): TokenTotals => ({
  input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, requests: 0, webSearches: 0,
})

export function addTokens(a: TokenTotals, b: TokenTotals): TokenTotals {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite5m: a.cacheWrite5m + b.cacheWrite5m,
    cacheWrite1h: a.cacheWrite1h + b.cacheWrite1h,
    requests: a.requests + b.requests,
    webSearches: a.webSearches + b.webSearches,
  }
}

export const totalTokens = (t: TokenTotals) =>
  t.input + t.output + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h

/** How many recent assistant message ids to remember for de-duplication. */
const RECENT_IDS = 256
const MAX_SERIES = 400
const MAX_FILES = 300
const TEXT_CAP = 600

export interface CostState {
  totalCostUSD: number
  at: string | null
  /** Tokens per model as reported by Claude Code (main + subagents). */
  modelUsage: Record<string, { tokens: TokenTotals; costUSD: number }>
  /** Assistant requests this file had seen when the cost-state was written. */
  requestsSeen: number
  /** Main-thread tokens per model at that moment, to price what came after. */
  mainTokensAt: Record<string, TokenTotals>
}

export interface PendingAgentCall {
  toolUseId: string
  at: string | null
  description: string | null
  subagentType: string | null
}

/**
 * Facts a provider's tool records itself and the Store takes as given rather
 * than deriving (opencode). Claude sessions never carry this.
 */
export interface ProviderFacts {
  /** The tool's own cost for the whole session, subagents included. */
  costUSD: number
  /** The same, per model (main thread and subagents). */
  costByModel: Record<string, number>
  /** Per local day (YYYY-MM-DD) and model, for the usage view. */
  costDaily: Record<string, Record<string, number>>
  /** Context limit of the latest model, from the tool's model list; null when unknown. */
  contextLimit: number | null
  /** Archived in the tool itself: the app's default until the user sets it here. */
  archivedAt: string | null
}

export interface SessionAcc {
  v: 9
  sessionId: string
  cwd: string | null
  gitBranch: string | null
  version: string | null
  entrypoint: string | null
  isBackground: boolean
  customTitle: string | null
  agentName: string | null
  aiTitle: string | null
  firstPrompt: string | null
  lastPrompt: string | null
  /** The latest thing Claude said (collapsed, capped): "what is it doing". */
  lastAssistant: string | null
  summary: string | null
  firstAt: string | null
  lastAt: string | null
  humanPrompts: number
  assistantMessages: number
  toolCalls: number
  tokensByModel: Record<string, TokenTotals>
  lastModel: string | null
  lastContext: number | null
  lastContextModel: string | null
  contextSeries: [string, number][]
  compactions: Compaction[]
  /** Set when a compact boundary is seen: the next request is the post-compact one. */
  afterCompact: boolean
  costState: CostState | null
  pr: { number: number; url: string; repository: string } | null
  prs: { number: number; url: string; repository: string; firstAt: string | null; lastAt: string | null }[]
  continuedIn: string | null
  permissionMode: string | null
  lastTool: { name: string; summary: string; at: string } | null
  filesTouched: string[]
  pendingAgentCalls: PendingAgentCall[]
  recentIds: string[]
  /** Total assistant requests (deduped) seen, for cost-state staleness. */
  requests: number
  /** Tokens per local calendar day (YYYY-MM-DD) and model, last 120 days. */
  daily: Daily
  /** Set by non-Claude providers only. */
  provided?: ProviderFacts
}

export function newSessionAcc(sessionId: string): SessionAcc {
  return {
    v: 9, sessionId, cwd: null, gitBranch: null, version: null, entrypoint: null, isBackground: false,
    customTitle: null, agentName: null, aiTitle: null, firstPrompt: null, lastPrompt: null, lastAssistant: null, summary: null,
    firstAt: null, lastAt: null, humanPrompts: 0, assistantMessages: 0, toolCalls: 0,
    tokensByModel: {}, lastModel: null, lastContext: null, lastContextModel: null, contextSeries: [],
    compactions: [], afterCompact: false, costState: null, pr: null, prs: [], continuedIn: null, permissionMode: null,
    lastTool: null, filesTouched: [], pendingAgentCalls: [], recentIds: [], requests: 0, daily: {},
  }
}

/** A searchable message produced while parsing (fed to the FTS index). */
export interface TextRow {
  uuid: string | null
  role: 'user' | 'assistant' | 'tool'
  at: string | null
  text: string
}

export interface ParseSink {
  text?(row: TextRow): void
  /** Also emit tool output text (search layer 4, off by default). */
  toolOutput?: boolean
}

export function localDay(iso: string): string | null {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export type Daily = Record<string, Record<string, TokenTotals>>

export function addDaily(daily: Daily, at: string | null, model: string, t: TokenTotals) {
  const day = at ? localDay(at) : null
  if (!day || !totalTokens(t)) return
  const d = (daily[day] ??= {})
  d[model] = addTokens(d[model] ?? emptyTokens(), t)
  const keys = Object.keys(daily)
  if (keys.length > 120) for (const k of keys.sort().slice(0, keys.length - 120)) delete daily[k]
}

// ---------------------------------------------------------------------------

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const obj = (v: unknown): Record<string, any> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null

const NON_HUMAN_PREFIXES = ['<command-', '<local-command-', '<bash-', '<task-notification', '<system-reminder', '<user-prompt-submit-hook']

export function cap(s: string, n = TEXT_CAP): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 1) + '…' : t
}

/** Like cap, but keeps line structure (for Markdown shown in the flyout). */
export function capText(s: string, n = TEXT_CAP): string {
  const t = s.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim()
  return t.length > n ? t.slice(0, n - 1) + '…' : t
}

/** Is this `user` entry something a person typed? */
export function isHumanPrompt(e: Record<string, any>): string | null {
  if (e.isMeta || e.isCompactSummary || e.isVisibleInTranscriptOnly) return null
  const kind = obj(e.origin)?.kind
  if (kind && kind !== 'human') return null
  const content = e.message?.content
  let text: string | null = null
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) {
    if (content.some((b) => b?.type === 'tool_result')) return null
    text = content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n') || null
  }
  if (!text) return null
  const trimmed = text.trimStart()
  if (NON_HUMAN_PREFIXES.some((p) => trimmed.startsWith(p))) return null
  return text
}

function usageTokens(u: Record<string, any>): TokenTotals {
  const cc = obj(u.cache_creation)
  const write = num(u.cache_creation_input_tokens)
  let w5 = num(cc?.ephemeral_5m_input_tokens)
  let w1 = num(cc?.ephemeral_1h_input_tokens)
  // Older entries have no split: treat it as the 5 minute tier (the API default).
  if (w5 + w1 !== write) { w5 = write - w1 }
  return {
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite5m: Math.max(0, w5),
    cacheWrite1h: w1,
    requests: 1,
    webSearches: num(obj(u.server_tool_use)?.web_search_requests),
  }
}

function toolSummary(name: string, input: Record<string, any> | null): string {
  if (!input) return name
  const pick = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.description ?? input.prompt ?? input.query
  return typeof pick === 'string' ? cap(pick, 200) : name
}

function pushCapped<T>(arr: T[], item: T, max: number) {
  arr.push(item)
  if (arr.length > max) arr.splice(0, arr.length - max)
}

export function noteFile(acc: { filesTouched: string[] }, p: unknown) {
  if (typeof p !== 'string' || !p.startsWith('/')) return
  const i = acc.filesTouched.indexOf(p)
  if (i >= 0) acc.filesTouched.splice(i, 1)
  pushCapped(acc.filesTouched, p, MAX_FILES)
}

export function pushSeries(acc: SessionAcc, at: string, tokens: number) {
  acc.contextSeries.push([at, tokens])
  if (acc.contextSeries.length > MAX_SERIES) {
    // Halve resolution of the older half, keep the newest points intact.
    const half = Math.floor(acc.contextSeries.length / 2)
    const older = acc.contextSeries.slice(0, half).filter((_, i) => i % 2 === 0)
    acc.contextSeries = older.concat(acc.contextSeries.slice(half))
  }
}

/** Apply one parsed entry to a main-session accumulator. */
export function applyEntry(acc: SessionAcc, e: Record<string, any>, sink?: ParseSink): void {
  const type = e.type
  const at = str(e.timestamp)

  if (type === 'user' || type === 'assistant' || type === 'system' || type === 'attachment') {
    if (str(e.cwd)) acc.cwd = e.cwd
    if (str(e.gitBranch)) acc.gitBranch = e.gitBranch
    if (str(e.version)) acc.version = e.version
    if (str(e.entrypoint)) acc.entrypoint = e.entrypoint
    if (e.sessionKind === 'bg') acc.isBackground = true
    if (at) {
      if (!acc.firstAt || at < acc.firstAt) acc.firstAt = at
      if (!acc.lastAt || at > acc.lastAt) acc.lastAt = at
    }
  }

  switch (type) {
    case 'user': {
      if (str(e.permissionMode)) acc.permissionMode = e.permissionMode
      const human = isHumanPrompt(e)
      if (human) {
        acc.humanPrompts++
        if (!acc.firstPrompt) acc.firstPrompt = cap(human)
        sink?.text?.({ uuid: str(e.uuid), role: 'user', at, text: human })
      }
      const content = e.message?.content
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b?.type !== 'tool_result') continue
          if (sink?.toolOutput) {
            const out = typeof b.content === 'string' ? b.content
              : Array.isArray(b.content) ? b.content.filter((x: any) => x?.type === 'text').map((x: any) => x.text).join('\n') : ''
            if (out.trim()) sink.text?.({ uuid: str(e.uuid), role: 'tool', at, text: out.slice(0, 2000) })
          }
          const id = str(b.tool_use_id)
          if (id) {
            const i = acc.pendingAgentCalls.findIndex((p) => p.toolUseId === id)
            if (i >= 0) acc.pendingAgentCalls.splice(i, 1)
          }
        }
      }
      return
    }

    case 'assistant': {
      const m = obj(e.message)
      if (!m) return
      const model = str(m.model)
      const id = str(m.id)
      // Each content block is written as its own entry with the same message id
      // and identical usage: count usage once per id.
      const seen = id ? acc.recentIds.includes(id) : false
      if (!seen && model && model !== '<synthetic>' && obj(m.usage)) {
        if (id) pushCapped(acc.recentIds, id, RECENT_IDS)
        const t = usageTokens(m.usage)
        acc.tokensByModel[model] = addTokens(acc.tokensByModel[model] ?? emptyTokens(), t)
        acc.lastModel = model
        addDaily(acc.daily, at, model, t)
        acc.assistantMessages++
        acc.requests++
        const ctx = t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h
        acc.lastContext = ctx
        acc.lastContextModel = model
        acc.afterCompact = false
        if (at) pushSeries(acc, at, ctx)
      }
      const content = Array.isArray(m.content) ? m.content : []
      for (const b of content) {
        if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          sink?.text?.({ uuid: str(e.uuid), role: 'assistant', at, text: b.text })
          acc.lastAssistant = capText(b.text, 600)
        } else if (b?.type === 'tool_use') {
          acc.toolCalls++
          const name = str(b.name) ?? 'tool'
          const input = obj(b.input)
          acc.lastTool = { name, summary: toolSummary(name, input), at: at ?? acc.lastAt ?? '' }
          noteFile(acc, input?.file_path)
          noteFile(acc, input?.notebook_path)
          if ((name === 'Agent' || name === 'Task') && str(b.id)) {
            acc.pendingAgentCalls.push({
              toolUseId: b.id,
              at,
              description: str(input?.description),
              subagentType: str(input?.subagent_type),
            })
            if (acc.pendingAgentCalls.length > 200) acc.pendingAgentCalls.shift()
          }
          const searchable = [input?.command, input?.file_path, input?.path, input?.pattern, input?.url]
            .filter((x): x is string => typeof x === 'string')
            .join(' ')
          if (searchable) sink?.text?.({ uuid: str(e.uuid), role: 'tool', at, text: `${name} ${searchable}` })
        }
      }
      return
    }

    case 'system': {
      if (e.subtype === 'compact_boundary') {
        const md = obj(e.compactMetadata)
        const trig = md?.trigger
        acc.compactions.push({
          at: at ?? acc.lastAt ?? '',
          trigger: trig === 'auto' || trig === 'manual' ? trig : 'unknown',
          model: acc.lastContextModel,
          preTokens: typeof md?.preTokens === 'number' ? md.preTokens : null,
          postTokens: typeof md?.postTokens === 'number' ? md.postTokens : null,
        })
        if (acc.compactions.length > 500) acc.compactions.shift()
        acc.afterCompact = true
        if (typeof md?.postTokens === 'number') {
          acc.lastContext = md.postTokens
          if (at) pushSeries(acc, at, md.postTokens)
        }
      } else if (e.subtype === 'informational' && typeof e.content === 'string' && /compacted while idle/i.test(e.content)) {
        // Idle compaction happens at an arbitrary size: exclude it from limit calibration.
        const last = acc.compactions[acc.compactions.length - 1]
        if (last && at && last.at && Date.parse(at) - Date.parse(last.at) < 60_000) last.idle = true
      } else if (e.subtype === 'away_summary' && typeof e.content === 'string') {
        acc.summary = cap(e.content, 1000)
      }
      return
    }

    case 'custom-title':
      if (typeof e.customTitle === 'string') acc.customTitle = e.customTitle.trim() || null
      return
    case 'agent-name':
      if (str(e.agentName)) acc.agentName = e.agentName
      return
    case 'ai-title':
      if (str(e.aiTitle)) acc.aiTitle = e.aiTitle
      return
    case 'last-prompt':
      if (str(e.lastPrompt)) acc.lastPrompt = cap(e.lastPrompt)
      return
    case 'permission-mode':
      if (str(e.permissionMode)) acc.permissionMode = e.permissionMode
      return
    case 'pr-link':
      // Only https links: this ends up as an href in the UI.
      if (typeof e.prNumber === 'number' && str(e.prUrl) && /^https:\/\/[^\s"'<>]+$/.test(e.prUrl)) {
        acc.pr = { number: e.prNumber, url: e.prUrl, repository: str(e.prRepository) ?? '' }
        const seen = acc.prs.find((p) => p.url === e.prUrl)
        if (seen) seen.lastAt = at ?? seen.lastAt
        else if (acc.prs.length < 50) acc.prs.push({ ...acc.pr, firstAt: at, lastAt: at })
      }
      return
    case 'continued-in':
      if (str(e.continuedInSessionId)) acc.continuedIn = e.continuedInSessionId
      return
    case 'cost-state': {
      if (typeof e.totalCostUSD !== 'number') return
      const mu: CostState['modelUsage'] = {}
      for (const [model, u] of Object.entries(obj(e.modelUsage) ?? {})) {
        const x = obj(u)
        if (!x) continue
        const write = num(x.cacheCreationInputTokens)
        const w1 = num(x.cacheCreationEphemeral1hInputTokens)
        let w5 = num(x.cacheCreationEphemeral5mInputTokens)
        if (w5 + w1 !== write) w5 = write - w1
        mu[model] = {
          tokens: {
            input: num(x.inputTokens), output: num(x.outputTokens), cacheRead: num(x.cacheReadInputTokens),
            cacheWrite5m: Math.max(0, w5), cacheWrite1h: w1, requests: 0, webSearches: num(x.webSearchRequests),
          },
          costUSD: num(x.costUSD),
        }
      }
      acc.costState = {
        // cost-state entries carry no timestamp: use the last entry's time before it.
        totalCostUSD: e.totalCostUSD, at: at ?? acc.lastAt, modelUsage: mu, requestsSeen: acc.requests,
        mainTokensAt: structuredClone(acc.tokensByModel),
      }
      return
    }
  }
}

// ---------------------------------------------------------------------------
// Subagent transcripts

export interface SubagentAcc {
  v: 4
  agentId: string
  firstAt: string | null
  lastAt: string | null
  model: string | null
  lastTool: string | null
  tokensByModel: Record<string, TokenTotals>
  recentIds: string[]
  daily: Daily
  /** Files read or edited (worktree attribution), most recent last. */
  filesTouched: string[]
}

export const newSubagentAcc = (agentId: string): SubagentAcc => ({
  v: 4, agentId, firstAt: null, lastAt: null, model: null, lastTool: null, tokensByModel: {}, recentIds: [], daily: {}, filesTouched: [],
})

export function applySubagentEntry(acc: SubagentAcc, e: Record<string, any>): void {
  const at = str(e.timestamp)
  if (at) {
    if (!acc.firstAt || at < acc.firstAt) acc.firstAt = at
    if (!acc.lastAt || at > acc.lastAt) acc.lastAt = at
  }
  if (e.type !== 'assistant') return
  const m = obj(e.message)
  if (!m) return
  const model = str(m.model)
  const id = str(m.id)
  if (model && model !== '<synthetic>' && obj(m.usage) && !(id && acc.recentIds.includes(id))) {
    if (id) pushCapped(acc.recentIds, id, RECENT_IDS)
    acc.model = model
    const t = usageTokens(m.usage)
    acc.tokensByModel[model] = addTokens(acc.tokensByModel[model] ?? emptyTokens(), t)
    addDaily(acc.daily, at, model, t)
  }
  for (const b of Array.isArray(m.content) ? m.content : []) {
    if (b?.type === 'tool_use') {
      const input = obj(b.input)
      acc.lastTool = toolSummary(str(b.name) ?? 'tool', input)
      noteFile(acc, input?.file_path)
      noteFile(acc, input?.notebook_path)
    }
  }
}

// ---------------------------------------------------------------------------
// Line splitting over appended bytes

/**
 * Feed a chunk read from `offset`. Returns complete lines and how many bytes
 * they covered, so a trailing partial line (a write in progress) is re-read
 * next time instead of being lost or parsed half-written.
 */
export function splitLines(buf: Buffer): { lines: string[]; consumed: number } {
  const last = buf.lastIndexOf(0x0a)
  if (last < 0) return { lines: [], consumed: 0 }
  const text = buf.subarray(0, last).toString('utf8')
  return { lines: text.split('\n'), consumed: last + 1 }
}

export function parseLine(line: string): Record<string, any> | null {
  if (!line || line.charCodeAt(0) !== 0x7b /* { */) return null
  try {
    const v = JSON.parse(line)
    return obj(v)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Peek: render the tail of a transcript for the drawer (read on demand).

export interface PeekRaw {
  uuid: string | null
  role: 'user' | 'assistant' | 'tool' | 'system'
  at: string | null
  text: string
  toolName?: string
}

/**
 * Render one transcript entry as zero or more readable messages. `full` keeps
 * the original text and whitespace (export); otherwise it's collapsed and capped.
 */
export function renderEntry(e: Record<string, any>, full = false): PeekRaw[] {
  const fmt = (t: string) => (full ? t.trim() : capText(t, 4000))
  const out: PeekRaw[] = []
  const at = str(e.timestamp)
  const uuid = str(e.uuid)
  if (e.type === 'user') {
    const human = isHumanPrompt(e)
    if (human) out.push({ uuid, role: 'user', at, text: fmt(human) })
  } else if (e.type === 'assistant') {
    for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        out.push({ uuid, role: 'assistant', at, text: fmt(b.text) })
      } else if (b?.type === 'tool_use') {
        const name = str(b.name) ?? 'tool'
        out.push({ uuid, role: 'tool', at, text: toolSummary(name, obj(b.input)), toolName: name })
      }
    }
  } else if (e.type === 'system' && e.subtype === 'compact_boundary') {
    out.push({ uuid, role: 'system', at, text: 'Conversation compacted' })
  }
  return out
}

export function peekEntries(lines: string[], limit: number): PeekRaw[] {
  const out: PeekRaw[] = []
  for (const line of lines) {
    const e = parseLine(line)
    if (e) out.push(...renderEntry(e))
  }
  return out.slice(-limit)
}
