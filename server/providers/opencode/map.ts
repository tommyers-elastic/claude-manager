// opencode records to the Store's shapes: one SessionAcc per top-level session,
// its child sessions (opencode's subagents, `parent_id` set) as subagents.
// Pure: no I/O, so it can be tested with plain records.
//
// opencode's own cost is authoritative (it prices every request with its model
// list), so it travels in `acc.provided` and the Store never re-prices these
// tokens with rates learned from Claude Code.

import path from 'node:path'
import type { TokenTotals } from '../../../shared/types.ts'
import type { SubagentMeta } from '../../indexer.ts'
import {
  addDaily, addTokens, cap, emptyTokens, localDay, newSessionAcc, newSubagentAcc, noteFile, pushSeries,
  type SessionAcc, type SubagentAcc,
} from '../../parse.ts'
import type { OcMessage, OcSession, OcTokens, OcTool } from './schema.ts'

export interface BuiltSub { agentId: string; acc: SubagentAcc; meta: SubagentMeta; mtimeMs: number }
export interface Built { acc: SessionAcc; subs: BuiltSub[]; mtimeMs: number }
/** Messages, or null when they couldn't be read: the session row's totals stand in. */
export interface Node { session: OcSession; messages: OcMessage[] | null }

const iso = (ms: number | null): string | null => (ms ? new Date(ms).toISOString() : null)

/** opencode names untitled sessions after their creation time. */
const DEFAULT_TITLE = /^(New|Child) session - \d{4}-\d\d-\d\dT/

export function titleOf(s: OcSession): string | null {
  return s.title && !DEFAULT_TITLE.test(s.title) ? s.title : null
}

/** Reasoning is billed as output; Claude's output count includes thinking too. */
export function totalsOf(t: OcTokens): TokenTotals {
  return { ...emptyTokens(), input: t.input, output: t.output + t.reasoning, cacheRead: t.cacheRead, cacheWrite5m: t.cacheWrite, requests: 1 }
}

const hasTokens = (t: OcTokens | null): t is OcTokens => !!t && t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite > 0

/** The single most telling argument of a tool call, for "last tool". */
function toolSummary(t: OcTool): string {
  const i = t.input
  const pick = i?.command ?? i?.filePath ?? i?.path ?? i?.pattern ?? i?.url ?? i?.description ?? i?.prompt ?? i?.query
  return typeof pick === 'string' ? cap(pick, 200) : t.name
}

/** Tool paths may be relative to the session's directory (2.5 `read` takes `path: "README.md"`). */
function noteFiles(acc: { filesTouched: string[] }, t: OcTool, cwd: string | null) {
  for (const p of [t.input?.filePath, t.input?.path]) {
    if (typeof p !== 'string' || !p) continue
    noteFile(acc, path.isAbsolute(p) ? p : cwd && path.isAbsolute(cwd) ? path.resolve(cwd, p) : null)
  }
}

/** The model a request is counted under, for tokens and cost alike. */
const keyOf = (m: OcMessage, s: OcSession) => m.model ?? s.model ?? 'unknown'

/** Where cost with no per-request split goes: the model with the most tokens, else the session's. */
function heaviest(byModel: Record<string, TokenTotals>, s: OcSession): string {
  let best: string | null = null
  let n = -1
  for (const [m, t] of Object.entries(byModel)) {
    const k = t.input + t.output + t.cacheRead + t.cacheWrite5m
    if (k > n) { best = m; n = k }
  }
  return best ?? s.model ?? 'unknown'
}

type CostDaily = Record<string, Record<string, number>>

/** Per-model and per-day cost of one session, scaled to its recorded total. */
function costsOf(n: Node, fallbackModel: string, fallbackAt: string | null) {
  const byModel: Record<string, number> = {}
  const daily: CostDaily = {}
  let sum = 0
  for (const m of n.messages ?? []) {
    if (m.kind !== 'assistant' || !(m.cost > 0)) continue
    const model = keyOf(m, n.session)
    const day = m.at ? localDay(new Date(m.at).toISOString()) : null
    byModel[model] = (byModel[model] ?? 0) + m.cost
    if (day) (daily[day] ??= {})[model] = (daily[day][model] ?? 0) + m.cost
    sum += m.cost
  }
  // The session row's figure is opencode's running total; messages split it up.
  const total = n.session.cost > 0 ? n.session.cost : sum
  if (sum > 0 && total !== sum) {
    const k = total / sum
    for (const m of Object.keys(byModel)) byModel[m] *= k
    for (const d of Object.values(daily)) for (const m of Object.keys(d)) d[m] *= k
  } else if (sum === 0 && total > 0) {
    const model = fallbackModel
    byModel[model] = total
    const day = fallbackAt ? localDay(fallbackAt) : null
    if (day) daily[day] = { [model]: total }
  }
  return { total, byModel, daily }
}

function mergeCost(into: { byModel: Record<string, number>; daily: CostDaily }, c: { byModel: Record<string, number>; daily: CostDaily }) {
  for (const [m, v] of Object.entries(c.byModel)) into.byModel[m] = (into.byModel[m] ?? 0) + v
  for (const [d, models] of Object.entries(c.daily)) {
    const day = (into.daily[d] ??= {})
    for (const [m, v] of Object.entries(models)) day[m] = (day[m] ?? 0) + v
  }
}

/** Requests with no per-message tokens (messages unreadable): the session row's totals, under its model. */
function rowTokens(s: OcSession): { model: string; t: TokenTotals } | null {
  if (!hasTokens(s.tokens)) return null
  return { model: s.model ?? 'unknown', t: { ...totalsOf(s.tokens), requests: 0 } }
}

function buildSub(n: Node): BuiltSub {
  const s = n.session
  const acc = newSubagentAcc(s.id)
  acc.firstAt = iso(s.created)
  acc.lastAt = iso(s.updated)
  let lastAssistant: OcMessage | null = null
  let any = false
  for (const m of n.messages ?? []) {
    const at = iso(m.at)
    if (at && (!acc.firstAt || at < acc.firstAt)) acc.firstAt = at
    const end = iso(m.completedAt) ?? at
    if (end && (!acc.lastAt || end > acc.lastAt)) acc.lastAt = end
    if (m.kind !== 'assistant') continue
    lastAssistant = m
    for (const t of m.tools) { acc.lastTool = toolSummary(t); noteFiles(acc, t, s.directory) }
    if (!hasTokens(m.tokens)) continue
    any = true
    const model = keyOf(m, s)
    acc.model = model
    const t = totalsOf(m.tokens)
    acc.tokensByModel[model] = addTokens(acc.tokensByModel[model] ?? emptyTokens(), t)
    addDaily(acc.daily, at, model, t)
  }
  if (!any) {
    const r = rowTokens(s)
    if (r) { acc.tokensByModel[r.model] = r.t; addDaily(acc.daily, acc.lastAt, r.model, r.t) }
  }
  acc.model ??= lastAssistant?.model ?? s.model
  // Done once its last request finished without asking for more tool calls.
  const finished = lastAssistant?.completedAt && lastAssistant.finish !== 'tool-calls' ? true : null
  const meta: SubagentMeta = {
    agentType: s.agent,
    description: titleOf(s),
    model: acc.model,
    toolUseId: null,
    finished,
    stoppedByUser: !!lastAssistant?.error && /abort/i.test(lastAssistant.error),
  }
  return { agentId: s.id, acc, meta, mtimeMs: s.updated ?? s.created ?? 0 }
}

/**
 * One top-level session and every session below it (any depth). `limitOf`
 * gives a model's context limit from opencode's model list, or null.
 */
export function buildSession(root: Node, children: Node[], limitOf: (model: string) => number | null = () => null): Built {
  const s = root.session
  const acc = newSessionAcc(s.id)
  acc.cwd = s.directory
  acc.version = s.version
  acc.aiTitle = titleOf(s)
  acc.firstAt = iso(s.created)
  acc.lastAt = iso(s.updated)

  let any = false
  for (const m of root.messages ?? []) {
    const at = iso(m.at)
    if (at && (!acc.firstAt || at < acc.firstAt)) acc.firstAt = at
    const end = iso(m.completedAt) ?? at
    if (end && (!acc.lastAt || end > acc.lastAt)) acc.lastAt = end

    if (m.kind === 'user') {
      acc.humanPrompts++
      if (m.text) {
        acc.firstPrompt ??= cap(m.text)
        acc.lastPrompt = cap(m.text)
      }
    } else if (m.kind === 'compaction') {
      acc.compactions.push({
        at: at ?? acc.lastAt ?? new Date(0).toISOString(),
        trigger: m.auto === true ? 'auto' : m.auto === false ? 'manual' : 'unknown',
        preTokens: acc.lastContext, postTokens: null, model: acc.lastContextModel,
      })
    } else if (m.kind === 'assistant') {
      acc.assistantMessages++
      if (m.text) acc.lastAssistant = cap(m.text)
      for (const t of m.tools) {
        acc.toolCalls++
        acc.lastTool = { name: t.name, summary: toolSummary(t), at: at ?? '' }
        noteFiles(acc, t, s.directory)
      }
      if (!hasTokens(m.tokens)) continue
      any = true
      const model = keyOf(m, s)
      const t = totalsOf(m.tokens)
      acc.requests++
      acc.lastModel = model
      acc.tokensByModel[model] = addTokens(acc.tokensByModel[model] ?? emptyTokens(), t)
      addDaily(acc.daily, at, model, t)
      // What was sent: the context at this request (same definition as Claude rows).
      const ctx = m.tokens.input + m.tokens.cacheRead + m.tokens.cacheWrite
      if (ctx > 0) {
        acc.lastContext = ctx
        acc.lastContextModel = model
        if (at) pushSeries(acc, at, ctx)
      }
    }
  }
  if (!any) {
    const r = rowTokens(s)
    if (r) { acc.tokensByModel[r.model] = r.t; addDaily(acc.daily, acc.lastAt, r.model, r.t) }
  }
  // Failed requests carry no tokens but still name the model last chosen.
  acc.lastModel ??= s.model ?? [...(root.messages ?? [])].reverse().find((m) => m.model)?.model ?? null

  const subs = children.map(buildSub)
  const own = costsOf(root, heaviest(acc.tokensByModel, s), acc.lastAt)
  const cost = { byModel: { ...own.byModel }, daily: structuredClone(own.daily) }
  let total = own.total
  for (const [i, c] of children.entries()) {
    const sc = costsOf(c, heaviest(subs[i].acc.tokensByModel, c.session), subs[i].acc.lastAt)
    total += sc.total
    mergeCost(cost, sc)
  }
  const limitModel = acc.lastContextModel ?? acc.lastModel
  acc.provided = {
    costUSD: total,
    costByModel: cost.byModel,
    costDaily: cost.daily,
    contextLimit: limitModel ? limitOf(limitModel) : null,
    archivedAt: iso(s.archived),
  }
  const mtimeMs = Math.max(s.updated ?? 0, ...subs.map((x) => x.mtimeMs))
  return { acc, subs, mtimeMs }
}
