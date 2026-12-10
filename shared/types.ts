// Contract between the server and the browser. Plain data only: everything here
// is JSON-serialisable and travels over /api and the SSE stream.

/** The coding agent a session belongs to. Its id shape says which (server/providers/ids.ts). */
export type ProviderId = 'claude' | 'opencode'

export type LiveStatus = 'busy' | 'waiting' | 'idle'
export type BgState = 'working' | 'blocked' | 'done' | 'failed' | 'stopped'

/** One badge per row; first match wins (see docs/spec.md, "Derived status"). */
export type DerivedStatus =
  | 'needs_you' // live, waiting
  | 'working' // live, busy
  | 'idle' // live, idle (open)
  | 'failed' // background, no process, failed
  | 'stopped' // background, no process, stopped
  | 'recent' // closed, within the staleness threshold
  | 'stale' // closed, older than the threshold

export interface TokenTotals {
  input: number
  output: number
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
  requests: number
  webSearches: number
}

export type CostSource =
  | 'reported' // Claude Code's own cost-state, written at session exit, still current
  | 'estimated' // tokens x rates (learned from cost-state history, or seeded)
  | 'partial' // some models had no known rate: total is a lower bound
  | 'provider' // the session's own tool recorded it per request (opencode), subagents included: authoritative
  | 'unknown'

export interface Cost {
  usd: number | null
  source: CostSource
  /** Models whose tokens could not be priced. */
  unpricedModels?: string[]
}

export interface Compaction {
  at: string // ISO timestamp
  trigger: 'auto' | 'manual' | 'unknown'
  preTokens: number | null
  postTokens: number | null
  /** Compacted while idle (arbitrary size): not used to calibrate limits. */
  idle?: boolean
  /** Model of the last request before it. */
  model?: string | null
}

export type SubagentStatus = 'running' | 'probably_running' | 'done' | 'stopped' | 'unknown'

export interface Subagent {
  agentId: string
  agentType: string | null
  description: string | null
  model: string | null
  status: SubagentStatus
  startedAt: string | null
  lastActivityAt: string | null
  lastTool: string | null
  tokens: TokenTotals
}

export interface SubagentCounts {
  running: number // includes probably_running
  done: number
  failed: number // stopped by user
}

export interface Context {
  /** input + cache read + cache write of the latest main-thread request. */
  tokens: number | null
  /** Effective limit used for pct, and where it came from. */
  limit: number | null
  /** 'model': the tool's own model list (opencode's models.dev cache), the input limit it compacts against. */
  limitSource: 'calibrated' | 'window' | 'reported' | 'model' | null
  pct: number | null
  /** The model whose limit this is: the one in use at the latest request. */
  model: string | null
  compactions: number
  lastCompactedAt: string | null
}

export interface PrLink {
  number: number
  url: string
  repository: string
}

/** Every PR a session linked, latest first. */
export interface SessionPr extends PrLink {
  firstAt: string | null
  lastAt: string | null
}

/** From `gh pr view`, when gh is installed and signed in; otherwise never sent. */
export interface PrState {
  url: string
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  isDraft: boolean
  title: string
}

/** A row in the list. Kept small: the drawer fetches SessionDetail on demand. */
export interface SessionRow {
  sessionId: string
  provider: ProviderId
  configRoot: string
  projectDir: string
  transcriptPath: string
  cwd: string | null
  cwdExists: boolean | null
  repoName: string | null
  /** Root of the git repository cwd is in (sessions start in main checkouts; worktrees are linked by the files they touch). */
  repoRoot: string | null
  gitBranch: string | null
  pr: PrLink | null // the latest
  prs: SessionPr[] // all of them, latest first

  label: string // name, else title, else first prompt, else session id
  labelSource: 'custom' | 'agent' | 'ai' | 'prompt' | 'live' | 'id'
  firstPrompt: string | null
  summary: string | null
  /** The latest thing Claude said, collapsed to one line (capped). */
  lastMessage: string | null
  /** Linked git worktrees this session (or its subagents) read or edited files in, most-used first. */
  worktrees: SessionWorktree[]

  status: DerivedStatus
  liveStatus: LiveStatus | null
  waitingFor: string | null
  bgState: BgState | null
  bgId: string | null
  kind: 'interactive' | 'background' | null
  pid: number | null
  liveName: string | null
  statusSource: 'hooks' | 'polling' | 'transcript'

  startedAt: string | null
  lastActivityAt: string | null

  messageCount: number
  toolCallCount: number
  transcriptBytes: number

  /** Latest model used by the main thread: a switch mid-session shows here. */
  model: string | null
  /** Every other model used (earlier main-thread models and subagents), excluding `model`. */
  models: string[]
  tokens: TokenTotals // main thread + subagents
  cost: Cost
  context: Context
  /** Main-thread context size over the session, thinned to about 40 points that keep every peak and drop (compactions show as cliffs). */
  contextTrend: number[]
  subagents: SubagentCounts
  isCoordinator: boolean

  permissionMode: string | null
  version: string | null
  continuedIn: string | null

  // App-owned metadata (never written to Claude's files)
  pinned: boolean
  archived: boolean
  userLabel: string | null
  notes: string | null
}

export interface SessionWorktree {
  name: string
  path: string
  branch: string | null
  /** Files touched there: ranks which worktree the session mostly worked in. */
  files: number
}

export interface PeekMessage {
  uuid: string | null
  role: 'user' | 'assistant' | 'tool' | 'system'
  at: string | null
  text: string
  toolName?: string
}

export interface SessionDetail {
  row: SessionRow
  tokensByModel: Record<string, TokenTotals & { usd: number | null }>
  compactions: Compaction[]
  /** [isoTimestamp, contextTokens] samples, oldest first. */
  contextSeries: [string, number][]
  subagents: Subagent[]
  filesTouched: string[]
  lastTool: { name: string; summary: string; at: string } | null
  recent: PeekMessage[]
  resumeCommand: string
  tty: string | null
  hookEvents: { event: string; at: string; detail?: string }[]
}

export interface DaemonHealth {
  running: boolean
  detail: string
  checkedAt: string
}

export interface AppConfig {
  staleDays: number | null // null = never hide
  pollMs: number
  terminal: 'iterm' | 'terminal' | 'copy'
  contextWarnPct: number
  contextDangerPct: number
  /** Used for pct until a model has been seen auto-compacting. */
  notifyNeedsYou: boolean
  notifyContext: boolean
  notifySound: boolean
  /** $/MTok seeds, only used for models with no cost-state history. */
  seedPrices: Record<string, { input: number; output: number; cacheRead: number }>
  searchToolOutput: boolean
  excludeDirs: string[]
}

export interface Meta {
  version: number
  config: AppConfig
  daemon: DaemonHealth | null
  retentionDays: number
  oldestTranscriptAt: string | null
  indexing: { done: number; total: number } | null
  hooksInstalled: boolean
  claudeVersion: string | null
  tokensToday: number
}

export interface Snapshot {
  /** Changes on every server start; versions are only comparable within one boot. */
  boot: string
  version: number
  sessions: SessionRow[]
  meta: Meta
}

/** SSE messages. `version` is monotonic per boot; reconnect with ?since=<version>&boot=<boot>. */
export type ServerEvent =
  | { type: 'snapshot'; snapshot: Snapshot }
  | { type: 'upsert'; version: number; rows: SessionRow[] }
  | { type: 'remove'; version: number; sessionIds: string[] }
  | { type: 'meta'; version: number; meta: Meta }
  | { type: 'notify'; kind: 'needs_you' | 'context'; sessionId: string; title: string; body: string }

export interface SearchHit {
  sessionId: string
  provider: ProviderId
  label: string
  cwd: string | null
  hits: number
  best: { role: string; at: string | null; snippet: string; uuid: string | null }
}

export type LaunchAction = 'resume' | 'fork' | 'attach' | 'focus'

export interface LaunchResult {
  provider: ProviderId
  ok: boolean
  /** What happened, or why not. Shown to the user verbatim. */
  message: string
  /** Always present: the command the user can run themselves. */
  command: string
}

// ---------------------------------------------------------------------------
// Phase 5: usage and bulk actions

/**
 * Tokens over a period, with an *estimated* cost. Claude Code records cost per
 * session, not per day, so each session's days are priced with the learned
 * rates and scaled to add up to the cost on its row (which also covers requests
 * the transcript doesn't log). `usd` is null when nothing in the bucket could be
 * priced; `unpricedTokens` counts tokens of models with no known rate.
 */
export interface UsageBucket {
  tokens: number
  requests: number
  usd: number | null
  unpricedTokens: number
}

export interface UsageReport {
  /** Inclusive local-date range, YYYY-MM-DD. */
  from: string
  to: string
  total: UsageBucket & { sessions: number }
  /** Every day in the range, oldest first, zero-filled. */
  byDay: (UsageBucket & { day: string })[]
  /** Sorted by tokens, descending. */
  byModel: (UsageBucket & { model: string; provider: ProviderId })[]
  /** Grouped by working directory, sorted by usd then tokens, descending. */
  byProject: (UsageBucket & { cwd: string | null; sessions: number })[]
  /** Top sessions in the range by estimated cost (tokens when unpriced). */
  heaviest: (UsageBucket & { sessionId: string; label: string; cwd: string | null })[]
  /** One entry per tool with usage in the range, sorted by tokens, descending. */
  byProvider: (UsageBucket & { provider: ProviderId; sessions: number })[]
  /** Claude Code deletes transcripts after its retention period; nothing before this is counted. */
  oldestTranscriptAt: string | null
}

/** POST /api/sessions/meta: same fields as the per-session meta call, applied to many. */
export interface BulkMetaRequest {
  sessionIds: string[]
  archived?: boolean
  pinned?: boolean
}

// ---------------------------------------------------------------------------
// Worktrees

/** `git status` of one worktree, fetched on demand (about 2 s in a large repo). */
export interface WorktreeStatus {
  path: string
  /** Tracked files with changes (staged or not). */
  changed: number
  untracked: number
  /** Commits not on the upstream; null when the branch has no upstream. */
  ahead: number | null
  behind: number | null
  upstream: string | null
  error?: string
}

export interface WorktreeInfo {
  path: string
  name: string
  isMain: boolean
  /** Null when detached. */
  branch: string | null
  head: string | null
  exists: boolean
  locked: boolean
  /** git reports its directory gone; `git worktree prune` would drop it. */
  prunable: boolean
  /** Created by Claude Code (under .claude/worktrees). */
  claudeManaged: boolean
  sessions: number
  lastSessionAt: string | null
  latestSessionId: string | null
  pr: PrLink | null
  /** Not the main checkout, and no session there within the stale threshold. */
  stale: boolean
  /** For linked worktrees: the command to remove it. Shown to copy, never run by the app. */
  removeCommand: string | null
}

export interface RepoWorktrees {
  mainRoot: string
  name: string
  worktrees: WorktreeInfo[]
  error?: string
}

export interface WorktreesReport {
  repos: RepoWorktrees[]
  /** Sessions whose directory no longer exists. */
  goneSessions: { sessionId: string; label: string; cwd: string; lastActivityAt: string | null }[]
  checkedAt: string
}
