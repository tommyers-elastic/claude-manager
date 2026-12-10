// claude-manager: a local dashboard of every Claude Code session on this machine.
// One process, bound to 127.0.0.1. See docs/spec.md.

import type { AppConfig, LaunchAction, ProviderId } from '../shared/types.ts'
import {
  APP_DIR, claudeRoots, ensureAppDir, HOST, loadConfig, loadToken, opencodeDataDir, opencodeModelsFile, PORT, readRetentionDays,
  sanitizeConfig, saveConfig,
} from './config.ts'
import { Db } from './db.ts'
import * as hooks from './hooks.ts'
import { Indexer, REDACT_VERSION } from './indexer.ts'
import { launch, openPath } from './launcher.ts'
import { daemonStatus, ttyOf } from './live.ts'
import { isSessionId, type Provider, providers } from './providers/index.ts'
import { claude } from './providers/claude.ts'
import { setSessionTree } from './providers/opencode/provider.ts'
import { ModelLimits, OpencodeReader } from './providers/opencode/reader.ts'
import { Pricing } from './pricing.ts'
import { search } from './search.ts'
import { Store } from './store.ts'
import { PrStates } from './prs.ts'
import { Worktrees } from './worktrees.ts'
import { createServer } from './http.ts'

const dev = process.argv.includes('--dev')
const noOpen = process.argv.includes('--no-open')

ensureAppDir()
const token = loadToken()
const hookToken = hooks.loadHookToken()
let config = loadConfig()
const roots = claudeRoots()
const primaryRoot = roots[0]
const db = new Db()
// Search text indexed under older redaction patterns may hold secrets the
// current ones catch: rebuild it (costs one cold index, about a second).
if (db.getKv('redact') !== REDACT_VERSION) {
  db.resetIndex()
  db.setKv('redact', REDACT_VERSION)
}
const pricing = new Pricing()
pricing.setSeeds(config.seedPrices)
const store = new Store(config, pricing, db.allMeta())
store.meta.retentionDays = readRetentionDays(primaryRoot)
store.meta.hooksInstalled = hooks.hooksInstalled(primaryRoot, PORT, hookToken)

const indexer = new Indexer(db, roots, {
  session: (i) => store.setSession(i),
  subagent: (i) => store.setSubagent(i),
  removed: (i) => store.removed(i.sessionId, i.agentId),
  progress: (done, total) => {
    store.meta.indexing = done >= total ? null : { done, total }
    if (done % 50 === 0 || done >= total) store.emitMeta()
  },
})
indexer.excludeDirs = config.excludeDirs
indexer.searchToolOutput = config.searchToolOutput

// opencode history, read-only from its own database. Live status comes from its
// provider's poll, which folds busy child sessions into their parent's row.
const opencode = new OpencodeReader(opencodeDataDir(), {
  session: (i) => store.setSession(i),
  subagent: (i) => store.setSubagent(i),
  removed: (i) => store.removed(i.sessionId, i.agentId),
}, new ModelLimits(opencodeModelsFile()))
setSessionTree((id) => opencode.rootOf(id))

// ---- live polling: only while a tab is open (or right after a hook event)

let pollTimer: NodeJS.Timeout | null = null
const pollErrors = new Map<string, string>() // provider -> last error, logged once
const inFlight = new Map<ProviderId, Promise<void>>()
let lastPoll = 0
let hookPollTimer: NodeJS.Timeout | null = null

/** One provider's poll; a caller arriving while one is running waits for that one. */
function pollOne(p: Provider): Promise<void> {
  const running = inFlight.get(p.id)
  if (running) return running
  const run = (async () => {
    try {
      store.setLive(p.id, await p.poll(roots))
      if (pollErrors.delete(p.id)) console.log(`[poll ${p.id}] recovered`)
    } catch (e: any) {
      if (pollErrors.get(p.id) !== e.message) console.error(`[poll ${p.id}]`, e.message)
      pollErrors.set(p.id, e.message)
    } finally {
      inFlight.delete(p.id)
      store.flush()
    }
  })()
  inFlight.set(p.id, run)
  return run
}

/**
 * Each provider separately, with its own in-flight flag: one tool failing keeps
 * its last state, and one being slow holds up neither the others nor callers
 * that only need another provider (`only`).
 */
async function poll(only?: ProviderId) {
  await Promise.all(providers.filter((p) => !only || p.id === only).map(pollOne))
  if (!only) lastPoll = Date.now()
}

function schedulePoll(delay = config.pollMs) {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = setTimeout(async () => {
    pollTimer = null
    if (store.clientCount > 0) await poll()
    // With no tab open, check rarely so a newly opened tab starts from fresh data.
    // With hooks installed, events trigger immediate polls, so the regular one
    // is only a reconciliation pass and can back off.
    const every = store.meta.hooksInstalled ? Math.max(config.pollMs, 8000) : config.pollMs
    schedulePoll(store.clientCount > 0 ? every : 60_000)
  }, delay)
}

let daemonTimer: NodeJS.Timeout | null = null
async function checkDaemon() {
  try { store.meta.daemon = await daemonStatus() } catch {}
  store.emitMeta()
}

// ---- HTTP

const prStates = new PrStates(() => store.snapshot().sessions)
const worktrees = new Worktrees(() => store.snapshot().sessions, () => config.staleDays, (id) => store.filesTouched(id))

/** Merge a meta patch into the app's own database (never Claude's files). */
function applyMeta(id: string, patch: Record<string, unknown>) {
  const cur = store.getUserMeta(id)
  const str = (v: unknown, max: number) => (typeof v === 'string' ? (v.trim() ? v.slice(0, max) : null) : undefined)
  const next = {
    session_id: id,
    pinned: typeof patch.pinned === 'boolean' ? (patch.pinned ? 1 : 0) : cur.pinned,
    // Only an explicit choice is stored; otherwise the current value (possibly unset) is kept.
    archived: typeof patch.archived === 'boolean' ? (patch.archived ? 1 : -1) : cur.archived,
    label: 'userLabel' in patch ? (str(patch.userLabel, 200) ?? null) : cur.label,
    notes: 'notes' in patch ? (str(patch.notes, 20_000) ?? null) : cur.notes,
  }
  db.putMeta(next)
  store.setUserMeta(next)
}

const server = createServer({ host: HOST, port: PORT, token, hookToken, dev }, {
  boot: store.boot,
  snapshot: () => store.snapshot(),
  since: (v) => store.since(v),
  subscribe: (fn) => store.subscribe(fn),
  onClientsChanged: () => {
    // A tab just connected and data may be stale: poll now.
    if (store.clientCount > 0 && Date.now() - lastPoll > 1000) { void poll(); schedulePoll() }
  },
  detail: async (id) => {
    const row = store.row(id)
    if (!row) return null
    const tty = row.pid ? await ttyOf(row.pid) : null
    return store.detail(id, tty)
  },
  setMeta: (id, patch) => {
    if (!store.row(id)) return null
    applyMeta(id, patch)
    store.flush()
    return store.row(id)
  },
  bulkMeta: (body) => {
    const ids = body.sessionIds
    if (!Array.isArray(ids) || ids.length > 1000 || !ids.every(isSessionId)) return null
    const patch: Record<string, unknown> = {}
    if (typeof body.archived === 'boolean') patch.archived = body.archived
    if (typeof body.pinned === 'boolean') patch.pinned = body.pinned
    if (!Object.keys(patch).length) return null
    let updated = 0
    db.tx(() => {
      for (const id of new Set(ids as string[])) if (store.row(id)) { applyMeta(id, patch); updated++ }
    })
    store.flush()
    return { updated }
  },
  usage: (days) => store.usage(days),
  worktrees: () => worktrees.report(),
  worktreeStatus: (p) => worktrees.status(p),
  prState: (u) => prStates.state(u),
  exportRow: (id) => store.row(id) ?? null,
  launch: async (id, action: LaunchAction) => {
    const known = store.row(id)
    if (!known) return null
    await poll(known.provider) // decide on the freshest live state of this row's tool only
    const row = store.row(id)
    if (!row) return null
    return launch(row, action, config, roots)
  },
  open: async (id, target) => {
    const row = store.row(id)
    return row ? openPath(target, row) : null
  },
  search: (q, limit) => search(db, store.snapshot().sessions, q, limit),
  setConfig: (patch) => {
    const prev = config
    config = sanitizeConfig(patch as AppConfig & Record<string, unknown>, config)
    saveConfig(config)
    store.config = config
    pricing.setSeeds(config.seedPrices)
    indexer.excludeDirs = config.excludeDirs
    indexer.searchToolOutput = config.searchToolOutput
    if (JSON.stringify(prev.excludeDirs) !== JSON.stringify(config.excludeDirs) || prev.searchToolOutput !== config.searchToolOutput) {
      void indexer.reindexAll()
    }
    store.touchAll()
    store.emitMeta()
    return config
  },
  hooksStatus: () => {
    try {
      const install = !store.meta.hooksInstalled
      const p = hooks.plan(primaryRoot, PORT, hookToken, install)
      return { installed: store.meta.hooksInstalled, settingsPath: p.file, diff: p.diff }
    } catch (e: any) {
      return { installed: store.meta.hooksInstalled, settingsPath: hooks.settingsPath(primaryRoot), diff: '', error: e.message }
    }
  },
  hooksApply: (install) => {
    try {
      const r = hooks.apply(primaryRoot, PORT, hookToken, install)
      store.meta.hooksInstalled = hooks.hooksInstalled(primaryRoot, PORT, hookToken)
      store.emitMeta()
      return r
    } catch (e: any) {
      return { ok: false, message: e.message }
    }
  },
  hook: (body) => {
    const ev = hooks.parseHookEvent(body)
    if (!ev) return
    store.addHookEvent(ev.sessionId, { event: ev.event, at: new Date().toISOString(), detail: ev.detail })
    // Hooks are a wake-up signal: the CLI stays the source of truth for status.
    // A burst of events must not keep postponing the poll, so don't reset a pending one.
    if (!hookPollTimer) hookPollTimer = setTimeout(() => { hookPollTimer = null; void poll() }, 300)
  },
  pricing: () => pricing.table(),
})

server.on('error', (e: any) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is in use. Is claude-manager already running? (set CLAUDE_MANAGER_PORT to change it)`)
    process.exit(1)
  }
  throw e
})

server.listen(PORT, HOST, async () => {
  const url = `http://${HOST}:${PORT}/?t=${token}`
  console.log(`claude-manager listening on http://${HOST}:${PORT}`)
  console.log(`Open: ${url}`)
  console.log(`Data: ${APP_DIR}   Transcripts: ${roots.join(', ')}`)
  if (!dev && !noOpen && process.platform === 'darwin') {
    const { execFile } = await import('node:child_process')
    execFile('open', [url], () => {})
  }

  claude.version().then((v) => { store.meta.claudeVersion = v; store.emitMeta() })
  void checkDaemon()
  daemonTimer = setInterval(() => { if (store.clientCount > 0) void checkDaemon() }, 60_000)

  const t0 = Date.now()
  // opencode's history first: its live entries are dropped for sessions the reader hasn't seen. Never throws.
  await opencode.start()
  await poll()
  // Before `ready`, so the first load raises no alerts.
  await indexer.start()
  // Linked worktrees, for the worktree chip on session rows.
  const refreshWorktrees = () => worktrees.linked().then((l) => store.setWorktrees(l)).catch((e) => console.error('[worktrees]', e))
  void refreshWorktrees()
  setInterval(refreshWorktrees, 60_000).unref()
  store.flush()
  store.ready = true // only alert on changes from here on
  console.log(`Indexed in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
  schedulePoll()
  // Time moves sessions from recent to stale; re-derive periodically.
  setInterval(() => {
    store.meta.retentionDays = readRetentionDays(primaryRoot)
    store.meta.hooksInstalled = hooks.hooksInstalled(primaryRoot, PORT, hookToken)
    store.touchAll()
  }, 60_000)
})

function shutdown() {
  indexer.stop()
  opencode.stop()
  if (daemonTimer) clearInterval(daemonTimer)
  server.close()
  try { db.close() } catch {}
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
