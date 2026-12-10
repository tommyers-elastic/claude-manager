// In-memory merge of transcript, live and hook data into SessionRows, with a
// monotonically versioned event stream for the browser.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  AppConfig, Compaction, Context, DerivedStatus, Meta, PeekMessage, ProviderId, ServerEvent, SessionDetail, SessionRow,
  SessionPr, Subagent, SubagentCounts, SessionWorktree, SubagentStatus, TokenTotals, UsageBucket, UsageReport,
} from '../shared/types.ts'
import type { SubagentMeta } from './indexer.ts'
import type { LiveEntry } from './providers/types.ts'
import { addTokens, emptyTokens, localDay, peekEntries, totalTokens, type SessionAcc, type SubagentAcc } from './parse.ts'
import { Pricing, sessionCost } from './pricing.ts'
import type { UserMeta } from './db.ts'
import { claudeRoots } from './config.ts'
import { COMPACT_BUFFER, readWindows, type Windows } from './window.ts'
import { providerFor, providerOf } from './providers/index.ts'

export { shellQuote } from './shell.ts' // its old home; worktrees.ts and tests import it from here

interface SubState { acc: SubagentAcc; meta: SubagentMeta | null; mtimeMs: number; path: string }
interface HookEvent { event: string; at: string; detail?: string }

interface SessionState {
  sessionId: string
  provider: ProviderId
  root: string | null
  projectDir: string | null
  path: string | null
  size: number
  mtimeMs: number
  acc: SessionAcc | null
  subs: Map<string, SubState>
  live: LiveEntry | null
  hooks: HookEvent[]
}

const RUNNING_MS = 2 * 60_000
const PROBABLY_RUNNING_MS = 30 * 60_000
const HOOK_FRESH_MS = 10 * 60_000
const REPLAY = 2000

const iso = (ms: number) => new Date(ms).toISOString()
const maxIso = (...xs: (string | null | undefined)[]) =>
  xs.filter((x): x is string => !!x).reduce<string | null>((a, b) => (!a || b > a ? b : a), null)

export class Store {
  private sessions = new Map<string, SessionState>()
  private rows = new Map<string, SessionRow>()
  private rowJson = new Map<string, string>()
  private log: ServerEvent[] = []
  private listeners = new Set<(e: ServerEvent) => void>()
  version = 0
  readonly boot = `${Date.now().toString(36)}-${process.pid}`
  ready = false
  private notified = new Map<string, Set<string>>() // sessionId -> fired alert keys
  private gitCache = new Map<string, { loc: GitLocation; at: number }>()
  private existsCache = new Map<string, { v: boolean; at: number }>()

  meta: Omit<Meta, 'version' | 'config' | 'tokensToday' | 'oldestTranscriptAt'> = {
    daemon: null, retentionDays: 30, indexing: null, hooksInstalled: false, claudeVersion: null,
  }

  config: AppConfig
  pricing: Pricing
  private userMeta: Map<string, UserMeta>

  constructor(config: AppConfig, pricing: Pricing, userMeta: Map<string, UserMeta>) {
    this.config = config
    this.pricing = pricing
    this.userMeta = userMeta
  }

  // ---- inputs

  /** Null for an id no provider recognises: callers drop the input. */
  private state(sessionId: string): SessionState | null {
    let s = this.sessions.get(sessionId)
    if (!s) {
      // Id shapes are disjoint per provider (providers/ids.ts), so one map keyed by id holds them all.
      const provider = providerOf(sessionId)
      if (!provider) return null
      s = { sessionId, provider, root: null, projectDir: null, path: null, size: 0, mtimeMs: 0, acc: null, subs: new Map(), live: null, hooks: [] }
      this.sessions.set(sessionId, s)
    }
    return s
  }

  /**
   * Ingestion seam. Every provider hands the Store a session as a SessionAcc
   * (the normalised per-session record: labels, timestamps, tokens by model,
   * context, cost record). Claude's indexer builds one by parsing JSONL;
   * opencode will build one from its database rows and call this too, with
   * `path` naming what to read for the drawer's recent messages. The provider
   * itself comes from the id's shape. Claude's cost record is `costState`;
   * a provider whose tool prices requests itself sets `acc.provided` instead,
   * and those figures are used as given (cost, usage, context limit). An empty
   * `path` means there is no Claude transcript to read for the drawer.
   */
  setSession(i: { sessionId: string; root: string; projectDir: string; path: string; size: number; mtimeMs: number; acc: SessionAcc }) {
    const s = this.state(i.sessionId)
    if (!s) return
    Object.assign(s, { root: i.root, projectDir: i.projectDir, path: i.path, size: i.size, mtimeMs: i.mtimeMs, acc: i.acc })
    const cs = i.acc.costState
    if (cs) for (const [m, u] of Object.entries(cs.modelUsage)) this.pricing.addSample(m, u.tokens, u.costUSD)
    this.touch(i.sessionId)
  }

  setSubagent(i: { sessionId: string; agentId: string; path: string; mtimeMs: number; acc: SubagentAcc; meta: SubagentMeta | null }) {
    const s = this.state(i.sessionId)
    if (!s) return
    s.subs.set(i.agentId, { acc: i.acc, meta: i.meta, mtimeMs: i.mtimeMs, path: i.path })
    this.touch(i.sessionId)
  }

  removed(sessionId: string, agentId: string | null) {
    const s = this.sessions.get(sessionId)
    if (!s) return
    if (agentId) s.subs.delete(agentId)
    else { s.acc = null; s.path = null }
    if (!s.acc && !s.live && s.subs.size === 0) {
      this.sessions.delete(sessionId)
      if (this.rows.delete(sessionId)) {
        this.rowJson.delete(sessionId)
        this.emit({ type: 'remove', version: ++this.version, sessionIds: [sessionId] })
      }
      return
    }
    this.touch(sessionId)
  }

  /** One provider's live sessions; only that provider's entries are cleared when absent. */
  setLive(provider: ProviderId, entries: LiveEntry[]) {
    const seen = new Set<string>()
    for (const e of entries) {
      seen.add(e.sessionId)
      const s = this.state(e.sessionId)
      if (!s) continue
      const prev = s.live
      s.live = e
      if (this.ready && this.config.notifyNeedsYou && e.status === 'waiting' && prev?.status !== 'waiting') {
        this.notify('needs_you', e.sessionId, `${e.waitingFor ?? 'waiting'}`)
      }
      if (JSON.stringify(prev) !== JSON.stringify(e)) this.touch(e.sessionId)
    }
    for (const s of this.sessions.values()) {
      if (s.live?.provider === provider && !seen.has(s.sessionId)) {
        s.live = null
        if (!s.acc && s.subs.size === 0) this.removed(s.sessionId, null)
        else this.touch(s.sessionId)
      }
    }
  }

  addHookEvent(sessionId: string, ev: HookEvent) {
    const s = this.state(sessionId)
    if (!s) return
    s.hooks.push(ev)
    if (s.hooks.length > 50) s.hooks.splice(0, s.hooks.length - 50)
    this.touch(sessionId)
  }

  setUserMeta(m: UserMeta) {
    this.userMeta.set(m.session_id, m)
    this.touch(m.session_id)
  }
  getUserMeta(sessionId: string): UserMeta {
    return this.userMeta.get(sessionId) ?? { session_id: sessionId, pinned: 0, archived: 0, label: null, notes: null }
  }

  has(sessionId: string) { return this.sessions.has(sessionId) }

  // ---- outputs

  subscribe(fn: (e: ServerEvent) => void) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  get clientCount() { return this.listeners.size }

  /** Events since a version, or null if the replay log no longer covers it. */
  since(version: number): ServerEvent[] | null {
    if (version === this.version) return []
    if (version > this.version) return null
    const first = this.log[0]
    const firstV = first && 'version' in first ? first.version : Infinity
    if (version < firstV - 1) return null
    return this.log.filter((e) => 'version' in e && e.version > version)
  }

  snapshot() {
    return { boot: this.boot, version: this.version, sessions: [...this.rows.values()], meta: this.fullMeta() }
  }

  fullMeta(): Meta {
    const today = localDay(new Date().toISOString())!
    let tokensToday = 0
    let oldest: number | null = null
    for (const s of this.sessions.values()) {
      for (const d of [s.acc?.daily, ...[...s.subs.values()].map((x) => x.acc.daily)]) {
        for (const t of Object.values(d?.[today] ?? {})) tokensToday += totalTokens(t)
      }
      if (s.path && s.mtimeMs && (oldest === null || s.mtimeMs < oldest)) oldest = s.mtimeMs
    }
    return { ...this.meta, version: this.version, config: this.config, tokensToday, oldestTranscriptAt: oldest ? iso(oldest) : null }
  }

  emitMeta() {
    this.emit({ type: 'meta', version: ++this.version, meta: this.fullMeta() })
  }

  private emit(e: ServerEvent) {
    if (e.type !== 'notify') {
      this.log.push(e)
      if (this.log.length > REPLAY) this.log.splice(0, this.log.length - REPLAY)
    }
    for (const l of this.listeners) l(e)
  }

  private notify(kind: 'needs_you' | 'context', sessionId: string, body: string) {
    const row = this.rows.get(sessionId)
    const title = kind === 'needs_you' ? `Needs you: ${row?.userLabel ?? row?.label ?? sessionId.slice(0, 8)}` : `Context: ${row?.userLabel ?? row?.label ?? sessionId.slice(0, 8)}`
    this.emit({ type: 'notify', kind, sessionId, title, body })
  }

  // ---- row building

  private pending = new Set<string>()
  private flushTimer: NodeJS.Timeout | null = null

  /** Mark a session dirty; rows are rebuilt and emitted in small batches. */
  touch(sessionId: string) {
    this.pending.add(sessionId)
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 50)
  }

  /** Recompute everything (time-dependent status, config changes). */
  touchAll() {
    for (const id of this.sessions.keys()) this.pending.add(id)
    this.flush()
  }

  flush() {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null }
    const changed: SessionRow[] = []
    const removed: string[] = []
    for (const id of this.pending) {
      const s = this.sessions.get(id)
      if (!s) continue
      if (!s.acc && !s.live) {
        // Subagent files with no main transcript (yet): nothing to show.
        if (this.rows.delete(id)) { this.rowJson.delete(id); removed.push(id) }
        continue
      }
      const row = this.buildRow(s)
      const json = JSON.stringify(row)
      if (this.rowJson.get(id) === json) continue
      const prev = this.rows.get(id)
      this.rows.set(id, row)
      this.rowJson.set(id, json)
      changed.push(row)
      this.checkContextAlert(prev, row)
    }
    this.pending.clear()
    if (removed.length) this.emit({ type: 'remove', version: ++this.version, sessionIds: removed })
    if (changed.length) this.emit({ type: 'upsert', version: ++this.version, rows: changed })
  }

  private checkContextAlert(prev: SessionRow | undefined, row: SessionRow) {
    if (!this.ready || !this.config.notifyContext || row.context.pct === null) return
    const fired = this.notified.get(row.sessionId) ?? new Set()
    for (const t of [this.config.contextWarnPct, this.config.contextDangerPct]) {
      const key = `ctx:${t}`
      const was = prev?.context.pct ?? 0
      if (row.context.pct >= t && was < t && !fired.has(key)) {
        fired.add(key)
        this.notified.set(row.sessionId, fired)
        this.notify('context', row.sessionId, `Context at ${Math.round(row.context.pct)}% (of ${Math.round(row.context.limit ?? 0).toLocaleString()})`)
      }
      if (row.context.pct < t) fired.delete(key) // re-arm after compaction
    }
  }

  private calibration: Map<string, number> | null = null
  private calibrationAt = 0

  /** Per-model context limit learned from automatic (non-idle) compactions. */
  private limits(): Map<string, number> {
    if (this.calibration && Date.now() - this.calibrationAt < 30_000) return this.calibration
    const samples = new Map<string, number[]>()
    for (const s of this.sessions.values()) {
      const acc = s.acc
      if (!acc || s.provider !== 'claude') continue
      for (const c of acc.compactions) {
        // Keyed by the exact model and window variant in use when it compacted.
        const m = c.model ?? null
        if (c.trigger !== 'auto' || c.idle || !c.preTokens || !m) continue
        const k = limitKey(m, hasOneMillion(acc, m))
        samples.set(k, [...(samples.get(k) ?? []), c.preTokens])
      }
    }
    const out = new Map<string, number>()
    for (const [m, xs] of samples) {
      xs.sort((a, b) => a - b)
      out.set(m, xs[Math.floor(xs.length / 2)])
    }
    this.calibration = out
    this.calibrationAt = Date.now()
    return out
  }

  private winCache: { at: number; w: Windows } | null = null

  /** Claude Code's own auto-compact windows, re-read at most every 30 s. */
  private windows(): Windows {
    if (!this.winCache || Date.now() - this.winCache.at > 30_000) {
      this.winCache = { at: Date.now(), w: readWindows(claudeRoots()[0] ?? path.join(os.homedir(), '.claude')) }
    }
    return this.winCache.w
  }

  private context(acc: SessionAcc | null): Context {
    const compactions = acc?.compactions ?? []
    const tokens = acc?.lastContext ?? null
    const model = acc?.lastContextModel ?? null
    if (acc?.provided) {
      // The tool's own model list; Claude Code's windows and calibration don't apply.
      const limit = acc.provided.contextLimit
      return {
        tokens, limit, limitSource: limit ? 'model' : null,
        pct: tokens !== null && limit ? Math.min(100, (tokens / limit) * 100) : null,
        model, compactions: compactions.length, lastCompactedAt: compactions.at(-1)?.at ?? null,
      }
    }
    // No guessing: the limit is learned from this model's own auto-compactions, or
    // read from a 1M-variant marker in the session's cost record. Otherwise unknown.
    const oneM = !!(acc && model && hasOneMillion(acc, model))
    const cal = model ? this.limits().get(limitKey(model, oneM)) : undefined
    const win = model ? this.windows().of(model) : null
    const limit = cal ?? (win ? win - COMPACT_BUFFER : oneM ? ONE_MILLION : null)
    return {
      tokens,
      limit,
      limitSource: cal ? 'calibrated' : win ? 'window' : limit ? 'reported' : null,
      pct: tokens !== null && limit ? Math.min(100, (tokens / limit) * 100) : null,
      model,
      compactions: compactions.length,
      lastCompactedAt: compactions.at(-1)?.at ?? null,
    }
  }

  private subagentList(s: SessionState): Subagent[] {
    const liveSession = !!s.live
    const now = Date.now()
    const out: Subagent[] = []
    const byToolUse = new Set<string>()
    for (const [agentId, sub] of s.subs) {
      const m = sub.meta
      if (m?.toolUseId) byToolUse.add(m.toolUseId)
      let status: SubagentStatus
      if (m?.stoppedByUser) status = 'stopped'
      else if (m?.finished === true) status = 'done'
      else if (liveSession && now - sub.mtimeMs < RUNNING_MS) status = 'running'
      else if (liveSession && now - sub.mtimeMs < PROBABLY_RUNNING_MS) status = 'probably_running'
      else status = 'unknown'
      const tokens = Object.values(sub.acc.tokensByModel).reduce(addTokens, emptyTokens())
      out.push({
        agentId, agentType: m?.agentType ?? null, description: m?.description ?? null,
        model: sub.acc.model ?? m?.model ?? null, status,
        startedAt: sub.acc.firstAt, lastActivityAt: maxIso(sub.acc.lastAt, iso(sub.mtimeMs)),
        lastTool: sub.acc.lastTool, tokens,
      })
    }
    // Agent tool calls with no result and no transcript yet: just launched.
    if (liveSession && s.acc) {
      for (const p of s.acc.pendingAgentCalls) {
        if (byToolUse.has(p.toolUseId)) continue
        if (p.at && now - Date.parse(p.at) > PROBABLY_RUNNING_MS) continue
        out.push({
          agentId: p.toolUseId, agentType: p.subagentType, description: p.description, model: null,
          status: 'probably_running', startedAt: p.at, lastActivityAt: p.at, lastTool: null, tokens: emptyTokens(),
        })
      }
    }
    return out.sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''))
  }

  /** The git repository cwd is in. Cached for 5 minutes. */
  gitLocation(cwd: string | null): GitLocation {
    if (!cwd) return { repoName: null, repoRoot: null }
    const hit = this.gitCache.get(cwd)
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.loc
    const root = findRepoRoot(cwd)
    const loc = { repoName: root ? path.basename(root) : null, repoRoot: root }
    this.gitCache.set(cwd, { loc, at: Date.now() })
    return loc
  }

  private exists(p: string | null): boolean | null {
    if (!p) return null
    const hit = this.existsCache.get(p)
    if (hit && Date.now() - hit.at < 60_000) return hit.v
    const v = fs.existsSync(p)
    this.existsCache.set(p, { v, at: Date.now() })
    return v
  }

  private buildRow(s: SessionState): SessionRow {
    const acc = s.acc
    const live = s.live
    const um = this.getUserMeta(s.sessionId)
    const cwd = live?.cwd ?? acc?.cwd ?? null

    let label: string
    let labelSource: SessionRow['labelSource']
    if (acc?.customTitle) { label = acc.customTitle; labelSource = 'custom' }
    else if (acc?.agentName) { label = acc.agentName; labelSource = 'agent' }
    else if (acc?.aiTitle) { label = acc.aiTitle; labelSource = 'ai' }
    else if (acc?.firstPrompt) { label = acc.firstPrompt; labelSource = 'prompt' }
    else if (live?.name) { label = live.name; labelSource = 'live' }
    else { label = s.sessionId.slice(0, 8); labelSource = 'id' }

    const subs = this.subagentList(s)
    const counts: SubagentCounts = { running: 0, done: 0, failed: 0 }
    for (const x of subs) {
      if (x.status === 'running' || x.status === 'probably_running') counts.running++
      else if (x.status === 'done') counts.done++
      else if (x.status === 'stopped') counts.failed++
      // 'unknown' (no finished flag, session gone) is neither: not counted.
    }

    const mainByModel = acc?.tokensByModel ?? {}
    let tokens = Object.values(mainByModel).reduce(addTokens, emptyTokens())
    const models = new Set(Object.keys(mainByModel))
    for (const sub of s.subs.values()) {
      for (const [m, t] of Object.entries(sub.acc.tokensByModel)) { tokens = addTokens(tokens, t); models.add(m) }
    }

    const cost: SessionRow['cost'] = acc?.provided ? { usd: acc.provided.costUSD, source: 'provider' } : sessionCost(this.pricing, {
      costState: acc?.costState ?? null,
      requests: acc?.requests ?? 0,
      mainByModel,
      subagents: [...s.subs.values()].map((x) => ({ firstAt: x.acc.firstAt, byModel: x.acc.tokensByModel })),
    })

    const lastActivityAt = maxIso(acc?.lastAt, s.mtimeMs ? iso(s.mtimeMs) : null,
      // A busy session is active now even between transcript writes (minute resolution keeps patches quiet).
      live?.status === 'busy' ? new Date().toISOString().slice(0, 16) + ':00.000Z' : null)
    const status = this.derive(s, lastActivityAt, um)

    const hookFresh = s.hooks.length > 0 && Date.now() - Date.parse(s.hooks.at(-1)!.at) < HOOK_FRESH_MS
    return {
      sessionId: s.sessionId,
      provider: s.provider,
      configRoot: s.root ?? '',
      projectDir: s.projectDir ?? '',
      transcriptPath: s.path ?? '',
      cwd,
      cwdExists: this.exists(cwd),
      ...this.gitLocation(cwd),
      gitBranch: acc?.gitBranch ?? null,
      pr: acc?.pr ?? null,
      prs: prsOf(acc),
      label,
      labelSource,
      firstPrompt: acc?.firstPrompt ?? null,
      summary: acc?.summary ?? null,
      lastMessage: acc?.lastAssistant ?? null,
      worktrees: this.worktreesOf(s.sessionId),
      status,
      liveStatus: live?.status ?? null,
      waitingFor: live?.status === 'waiting' ? live.waitingFor : null,
      bgState: live?.bgState ?? null,
      bgId: live?.bgId ?? null,
      kind: live?.kind ?? (acc?.isBackground ? 'background' : acc ? 'interactive' : null),
      pid: live?.pid ?? null,
      liveName: live?.name ?? null,
      statusSource: hookFresh ? 'hooks' : live ? 'polling' : 'transcript',
      startedAt: live?.startedAt ?? acc?.firstAt ?? null,
      lastActivityAt,
      messageCount: (acc?.humanPrompts ?? 0) + (acc?.assistantMessages ?? 0),
      toolCallCount: acc?.toolCalls ?? 0,
      transcriptBytes: s.size,
      model: acc?.lastModel ?? null,
      models: [...models].filter((m) => m !== acc?.lastModel).sort(),
      tokens,
      cost,
      context: this.context(acc),
      contextTrend: trendOf(acc?.contextSeries ?? []),
      subagents: counts,
      isCoordinator: subs.length >= 5 || counts.running >= 2 || live?.kind === 'background',
      permissionMode: acc?.permissionMode ?? null,
      version: acc?.version ?? null,
      continuedIn: acc?.continuedIn ?? null,
      pinned: um.pinned === 1,
      // Unset (0) falls back to the tool's own archive (opencode); 1 and -1 are the user's choice here.
      archived: um.archived === 1 || (um.archived === 0 && !!acc?.provided?.archivedAt),
      userLabel: um.label,
      notes: um.notes,
    }
  }

  private derive(s: SessionState, lastActivityAt: string | null, um: UserMeta): DerivedStatus {
    const live = s.live
    // A live entry whose process is gone is not trustworthy as live.
    if (live?.status === 'waiting') return 'needs_you'
    if (live?.status === 'busy') return 'working'
    if (live?.status === 'idle') return 'idle'
    if (live?.bgState === 'working' || live?.bgState === 'blocked') return live.bgState === 'blocked' ? 'needs_you' : 'working'
    if (live?.bgState === 'failed') return 'failed'
    if (live?.bgState === 'stopped') return 'stopped'
    const days = this.config.staleDays
    if (days === null || um.pinned) return 'recent'
    const age = lastActivityAt ? Date.now() - Date.parse(lastActivityAt) : Infinity
    return age <= days * 86_400_000 ? 'recent' : 'stale'
  }

  // ---- detail

  detail(sessionId: string, tty: string | null): SessionDetail | null {
    const s = this.sessions.get(sessionId)
    const row = this.rows.get(sessionId)
    if (!s || !row) return null
    const acc = s.acc
    const byModel: SessionDetail['tokensByModel'] = {}
    const add = (m: string, t: TokenTotals) => { byModel[m] = { ...addTokens(byModel[m] ?? { ...emptyTokens(), usd: null } as any, t), usd: null } }
    for (const [m, t] of Object.entries(acc?.tokensByModel ?? {})) add(m, t)
    for (const sub of s.subs.values()) for (const [m, t] of Object.entries(sub.acc.tokensByModel)) add(m, t)
    const provided = acc?.provided
    for (const [m, t] of Object.entries(byModel)) t.usd = provided ? (provided.costByModel[m] ?? 0) : this.pricing.price(m, t)

    return {
      row,
      tokensByModel: byModel,
      compactions: (acc?.compactions ?? []) as Compaction[],
      contextSeries: acc?.contextSeries ?? [],
      subagents: this.subagentList(s),
      filesTouched: [...(acc?.filesTouched ?? [])].reverse(),
      lastTool: acc?.lastTool ?? null,
      recent: s.path && s.provider === 'claude' ? readTail(s.path, 40) : [],
      resumeCommand: providerFor(row.provider)?.displayCommand(row) ?? '',
      tty,
      hookEvents: [...s.hooks].reverse(),
    }
  }

  // ---- usage

  /**
   * Usage over the last `days` local days. Claude Code's own cost records are
   * per session, not per day, and they include requests the transcript never
   * logs (compaction summaries, titles, side calls). So each session's tokens
   * are priced per day with the learned rates, then scaled so the session's
   * days add up to the cost shown on its row. Tokens are transcript tokens.
   */
  usage(days: number): UsageReport {
    const now = new Date()
    const dayList: string[] = []
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i, 12)
      dayList.push(localDay(d.toISOString())!)
    }
    const inRange = new Set(dayList)
    const bucket = (): UsageBucket => ({ tokens: 0, requests: 0, usd: null, unpricedTokens: 0 })
    let scale = 1
    // Set for sessions whose tool recorded cost per request (opencode): used as given.
    let given: Record<string, Record<string, number>> | null = null
    let day = ''
    const add = (b: UsageBucket, model: string, t: TokenTotals) => {
      const n = totalTokens(t)
      b.tokens += n
      b.requests += t.requests
      const p = given ? (given[day]?.[model] ?? 0) : this.pricing.price(model, t)
      if (p === null) b.unpricedTokens += n
      else b.usd = (b.usd ?? 0) + p * scale
    }
    const total = { ...bucket(), sessions: 0 }
    const byDay = new Map(dayList.map((d) => [d, { ...bucket(), day: d }]))
    const byModel = new Map<string, UsageBucket & { model: string; provider: ProviderId }>()
    const byProject = new Map<string, UsageBucket & { cwd: string | null; sessions: number }>()
    const perSession: (UsageBucket & { sessionId: string; label: string; cwd: string | null })[] = []
    const byProvider = new Map<ProviderId, UsageBucket & { provider: ProviderId; sessions: number }>()

    for (const [id, s] of this.sessions) {
      const row = this.rows.get(id)
      if (!row) continue
      const mine = { ...bucket(), sessionId: id, label: row.userLabel ?? row.label, cwd: row.cwd }
      const projKey = row.cwd ?? ''
      let pv = byProvider.get(row.provider)
      if (!pv) byProvider.set(row.provider, (pv = { ...bucket(), provider: row.provider, sessions: 0 }))
      let dailies = [s.acc?.daily, ...[...s.subs.values()].map((x) => x.acc.daily)]
      scale = 1
      given = s.acc?.provided?.costDaily ?? null
      if (given) {
        // Its cost is per day and model across the session and its subagents, so merge their tokens to match.
        const merged: Record<string, Record<string, TokenTotals>> = {}
        for (const daily of dailies) for (const [d, models] of Object.entries(daily ?? {})) {
          const into = (merged[d] ??= {})
          for (const [m, t] of Object.entries(models)) into[m] = addTokens(into[m] ?? emptyTokens(), t)
        }
        dailies = [merged]
      } else if (row.cost.usd !== null) {
        const lifetime = bucket()
        for (const daily of dailies) for (const models of Object.values(daily ?? {})) for (const [m, t] of Object.entries(models)) add(lifetime, m, t)
        if (lifetime.usd && !lifetime.unpricedTokens) scale = row.cost.usd / lifetime.usd
      }
      for (const daily of dailies) {
        for (const [d, models] of Object.entries(daily ?? {})) {
          if (!inRange.has(d)) continue
          day = d
          for (const [model, t] of Object.entries(models)) {
            add(byDay.get(d)!, model, t)
            add(total, model, t)
            add(mine, model, t)
            const mk = `${row.provider}\0${model}`
            let m = byModel.get(mk)
            if (!m) byModel.set(mk, (m = { ...bucket(), model, provider: row.provider }))
            add(m, model, t)
            let pr = byProject.get(projKey)
            if (!pr) byProject.set(projKey, (pr = { ...bucket(), cwd: row.cwd, sessions: 0 }))
            add(pr, model, t)
            add(pv, model, t)
          }
        }
      }
      if (mine.tokens) {
        perSession.push(mine)
        total.sessions++
        byProject.get(projKey)!.sessions++
        pv.sessions++
      }
    }
    const heavier = (a: UsageBucket, b: UsageBucket) => (b.usd ?? -1) - (a.usd ?? -1) || b.tokens - a.tokens
    return {
      from: dayList[0],
      to: dayList[dayList.length - 1],
      total,
      byDay: [...byDay.values()],
      byModel: [...byModel.values()].sort((a, b) => b.tokens - a.tokens),
      byProject: [...byProject.values()].sort(heavier),
      heaviest: perSession.sort(heavier).slice(0, 15),
      byProvider: [...byProvider.values()].filter((p) => p.tokens > 0).sort((a, b) => b.tokens - a.tokens),
      oldestTranscriptAt: this.fullMeta().oldestTranscriptAt,
    }
  }

  // ---- worktrees

  private linkedWorktrees: { path: string; name: string; branch: string | null }[] = []

  /** Linked worktrees of known repositories (from git); rows are rebuilt when they change. */
  setWorktrees(list: { path: string; name: string; branch: string | null }[]) {
    const sorted = [...list].sort((a, b) => b.path.length - a.path.length) // deepest first
    if (JSON.stringify(sorted) === JSON.stringify(this.linkedWorktrees)) return
    this.linkedWorktrees = sorted
    this.touchAll()
  }

  private worktreesOf(sessionId: string): SessionWorktree[] {
    if (!this.linkedWorktrees.length) return []
    const counts = new Map<string, number>()
    for (const f of this.filesTouched(sessionId)) {
      const w = this.linkedWorktrees.find((x) => f.startsWith(x.path + '/'))
      if (w) counts.set(w.path, (counts.get(w.path) ?? 0) + 1)
    }
    return this.linkedWorktrees
      .filter((w) => counts.has(w.path))
      .map((w) => ({ ...w, files: counts.get(w.path)! }))
      .sort((a, b) => b.files - a.files)
  }

  /** Files the session wrote or edited (absolute paths, most recent last). */
  filesTouched(sessionId: string): string[] {
    const s = this.sessions.get(sessionId)
    if (!s) return []
    return [...(s.acc?.filesTouched ?? []), ...[...s.subs.values()].flatMap((x) => x.acc.filesTouched ?? [])]
  }

  liveOf(sessionId: string): LiveEntry | null { return this.sessions.get(sessionId)?.live ?? null }
  row(sessionId: string): SessionRow | undefined { return this.rows.get(sessionId) }
}

/** Read the last ~512KB of a transcript and render recent messages. */
function readTail(file: string, limit: number): PeekMessage[] {
  let fd: number | null = null
  try {
    fd = fs.openSync(file, 'r')
    const size = fs.fstatSync(fd).size
    const len = Math.min(size, 512 * 1024)
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, size - len)
    let text = buf.toString('utf8')
    if (len < size) text = text.slice(text.indexOf('\n') + 1) // drop the partial first line
    return peekEntries(text.split('\n'), limit)
  } catch {
    return []
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

export { totalTokens }

export interface GitLocation {
  repoName: string | null
  repoRoot: string | null
}

/** Nearest ancestor of `dir` (inclusive) containing a .git entry. Reads nothing; git isn't run. */
export function findRepoRoot(dir: string): string | null {
  let d = dir
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(path.join(d, '.git'))) return d
    const up = path.dirname(d)
    if (up === d) return null
    d = up
  }
  return null
}

/** Latest first; the one Claude Code last linked always leads. */
function prsOf(acc: { pr: { url: string } | null; prs?: SessionPr[] } | null | undefined): SessionPr[] {
  const list = [...(acc?.prs ?? [])]
  list.sort((a, b) => (b.lastAt ?? '').localeCompare(a.lastAt ?? ''))
  const i = list.findIndex((p) => p.url === acc?.pr?.url)
  if (i > 0) list.unshift(...list.splice(i, 1))
  return list
}

/**
 * Thin a context series for the list sparkline: per bucket keep the lowest and
 * highest value in time order, so peaks and the drop at each compaction survive.
 * Always ends on the latest value.
 */
export function trendOf(series: readonly (readonly [string, number])[], buckets = 20): number[] {
  const n = series.length
  if (n <= buckets * 2) return series.map((p) => p[1])
  const out: number[] = []
  for (let b = 0; b < buckets; b++) {
    const lo = Math.floor((b * n) / buckets)
    const hi = Math.floor(((b + 1) * n) / buckets)
    let iMin = lo
    let iMax = lo
    for (let i = lo; i < hi; i++) {
      if (series[i][1] < series[iMin][1]) iMin = i
      if (series[i][1] > series[iMax][1]) iMax = i
    }
    if (iMin === iMax) out.push(series[iMin][1])
    else out.push(...(iMin < iMax ? [series[iMin][1], series[iMax][1]] : [series[iMax][1], series[iMin][1]]))
  }
  const last = series[n - 1][1]
  if (out[out.length - 1] !== last) out.push(last)
  return out
}

const ONE_MILLION = 1_000_000

/** Calibration key: the model, plus its window variant when that is known. */
export function limitKey(model: string, oneM: boolean): string {
  return oneM ? `${model}[1m]` : model
}

/**
 * Claude Code's cost record names the 1M-window variant `<model>[1m]` (the
 * message entries carry the bare name). True when this session's record has such
 * a key for the model it was using.
 */
export function hasOneMillion(acc: SessionAcc, model: string): boolean {
  for (const k of Object.keys(acc.costState?.modelUsage ?? {})) {
    if (!k.endsWith('[1m]')) continue
    const base = k.slice(0, -4)
    if (model === base || model.startsWith(base + '-')) return true
  }
  return false
}
