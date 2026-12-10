// opencode database -> SessionAcc mapping, against temp databases with the
// minimal schema of each generation. Never touches the real opencode data.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import { DEFAULT_CONFIG } from './config.ts'
import { Pricing } from './pricing.ts'
import { localDay, type SessionAcc, type SubagentAcc } from './parse.ts'
import type { SubagentMeta } from './indexer.ts'
import { OpencodeReader } from './providers/opencode/reader.ts'
import { readSignatures, SIG_BROKEN } from './providers/opencode/schema.ts'
import { Store } from './store.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-opencode-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const V2 = `
  CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text, parent_id text, directory text NOT NULL, title text,
    version text, model text, agent text, cost real DEFAULT 0, tokens_input integer DEFAULT 0, tokens_output integer DEFAULT 0,
    tokens_reasoning integer DEFAULT 0, tokens_cache_read integer DEFAULT 0, tokens_cache_write integer DEFAULT 0,
    time_created integer NOT NULL, time_updated integer NOT NULL, time_archived integer);
  CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
    time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);`
const PARTS = `
  CREATE TABLE session_part (message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL,
    call_id text, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL, PRIMARY KEY (message_id, ordinal));`
const V1 = `
  CREATE TABLE session (id text PRIMARY KEY, project_id text, parent_id text, directory text NOT NULL, title text NOT NULL,
    version text, time_created integer NOT NULL, time_updated integer NOT NULL, time_archived integer);
  CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
  CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL,
    time_updated integer NOT NULL, data text NOT NULL);`

const T0 = Date.parse('2026-03-01T10:00:00Z')
const ID = (n: number) => `ses_test${String(n).padStart(8, '0')}AAAAAAAAAA`
const MODEL = JSON.stringify({ id: 'big-pickle', providerID: 'opencode', variant: 'default' })
const tok = (input: number, output: number, read = 0, write = 0, reasoning = 0) => ({ input, output, reasoning, cache: { read, write } })

let dbN = 0
function makeDb(schema: string): { dir: string; db: DatabaseSync } {
  const dir = path.join(tmp, `db${++dbN}`)
  fs.mkdirSync(dir)
  const db = new DatabaseSync(path.join(dir, 'opencode.db'))
  db.exec(schema)
  return { dir, db }
}

function addSessionV2(db: DatabaseSync, s: { id: string; parent?: string; title?: string; cost?: number; tokens?: number[]; archived?: number; updated?: number; agent?: string; model?: string }) {
  const [ti, to, tr, tcr, tcw] = s.tokens ?? [0, 0, 0, 0, 0]
  db.prepare(`INSERT INTO session_v2 (id, project_id, parent_id, directory, title, version, model, agent, cost, tokens_input, tokens_output,
    tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated, time_archived) VALUES (?, 'p', ?, '/tmp/proj', ?, '2.5.1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(s.id, s.parent ?? null, s.title ?? null, s.model ?? MODEL, s.agent ?? 'build', s.cost ?? 0, ti, to, tr, tcr, tcw, T0, s.updated ?? T0 + 60_000, s.archived ?? null)
}

let seqN = 0
function addMsgV2(db: DatabaseSync, sessionId: string, type: string, data: unknown, at: number) {
  db.prepare(`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(`msg_${++seqN}`, sessionId, type, seqN, at, at, typeof data === 'string' ? data : JSON.stringify(data))
}

const assistantV2 = (tokens: object, cost: number, content: unknown[] = [], extra: object = {}) => ({
  agent: 'build', model: { providerID: 'opencode', id: 'big-pickle' }, content, cost, tokens, finish: 'stop', ...extra,
})

/** Runs a reader's first read and collects what it hands the Store. */
async function collect(dir: string, limit: number | null = 200_000) {
  const sessions = new Map<string, SessionAcc>()
  const subs = new Map<string, { sessionId: string; acc: SubagentAcc; meta: SubagentMeta | null }>()
  const removed: { sessionId: string; agentId: string | null }[] = []
  const reader = new OpencodeReader(dir, {
    session: (i) => sessions.set(i.sessionId, i.acc),
    subagent: (i) => subs.set(i.agentId, i),
    removed: (i) => removed.push(i),
  }, { of: () => limit }, 60_000)
  await reader.sync()
  return { reader, sessions, subs, removed }
}

test('v2: tokens, model, context, labels and compactions come from session_message', async () => {
  const { dir, db } = makeDb(V2)
  const id = ID(1)
  addSessionV2(db, { id, title: 'New session - 2026-03-01T10:00:00.000Z', cost: 0.3, tokens: [110, 25, 5, 1000, 300] })
  addMsgV2(db, id, 'user', { text: 'fix the build', time: { created: T0 } }, T0)
  addMsgV2(db, id, 'assistant', assistantV2(tok(100, 10, 0, 300), 0.1, [
    { type: 'reasoning', text: 'thinking' },
    { type: 'tool', id: 't1', name: 'edit', state: { status: 'completed', input: { filePath: '/tmp/proj/a.ts' }, content: [{ type: 'text', text: 'huge output' }] } },
  ], { finish: 'tool-calls', time: { created: T0 + 1000, completed: T0 + 2000 } }), T0 + 1000)
  addMsgV2(db, id, 'compaction', { type: 'compaction', reason: 'auto', status: 'completed', summary: '…', time: { created: T0 + 3000 } }, T0 + 3000)
  addMsgV2(db, id, 'assistant', assistantV2(tok(10, 15, 1000, 0, 5), 0.1, [{ type: 'text', text: 'Done.' }], { time: { created: T0 + 4000, completed: T0 + 5000 } }), T0 + 4000)
  addMsgV2(db, id, 'system', { text: 'tools changed', time: { created: T0 + 4000 } }, T0 + 4000)

  const { sessions, reader } = await collect(dir)
  reader.stop()
  const acc = sessions.get(id)!
  assert.ok(acc)
  assert.equal(acc.aiTitle, null, 'the default title is no title')
  assert.equal(acc.firstPrompt, 'fix the build')
  assert.equal(acc.lastAssistant, 'Done.')
  assert.equal(acc.cwd, '/tmp/proj')
  assert.equal(acc.version, '2.5.1')
  assert.equal(acc.humanPrompts, 1)
  assert.equal(acc.assistantMessages, 2)
  assert.equal(acc.toolCalls, 1)
  assert.equal(acc.lastTool?.summary, '/tmp/proj/a.ts')
  assert.deepEqual(acc.filesTouched, ['/tmp/proj/a.ts'])
  assert.equal(acc.lastModel, 'opencode/big-pickle')
  const t = acc.tokensByModel['opencode/big-pickle']
  assert.deepEqual([t.input, t.output, t.cacheRead, t.cacheWrite5m, t.requests], [110, 30, 1000, 300, 2], 'reasoning counts as output')
  assert.equal(acc.lastContext, 1010, 'input + cache read + cache write of the latest request')
  assert.equal(acc.contextSeries.length, 2)
  assert.equal(acc.compactions.length, 1)
  assert.equal(acc.compactions[0].trigger, 'auto')
  assert.equal(acc.compactions[0].preTokens, 400)
  // Session cost (0.3) is authoritative; per-message costs (0.2) only split it.
  assert.equal(acc.provided?.costUSD, 0.3)
  assert.ok(Math.abs(acc.provided!.costByModel['opencode/big-pickle'] - 0.3) < 1e-9)
  assert.equal(acc.provided?.contextLimit, 200_000)
  assert.equal(acc.firstAt, new Date(T0).toISOString())
  assert.equal(acc.lastAt, new Date(T0 + 60_000).toISOString())
})

test('v2: child sessions (any depth) become subagents and their cost joins the parent', async () => {
  const { dir, db } = makeDb(V2)
  const [root, child, grandchild] = [ID(10), ID(11), ID(12)]
  addSessionV2(db, { id: root, title: 'Root', cost: 1 })
  addMsgV2(db, root, 'assistant', assistantV2(tok(10, 10), 1), T0)
  addSessionV2(db, { id: child, parent: root, title: 'Explore the repo', agent: 'explore', cost: 0.5, updated: T0 + 120_000 })
  addMsgV2(db, child, 'assistant', assistantV2(tok(20, 5), 0.5, [{ type: 'tool', id: 't', name: 'read', state: { status: 'completed', input: { filePath: '/x/y.ts' } } }], { time: { created: T0 + 1000, completed: T0 + 2000 } }), T0 + 1000)
  addSessionV2(db, { id: grandchild, parent: child, title: 'Child session - 2026-03-01T10:00:00.000Z', cost: 0.25,
    model: JSON.stringify({ id: 'gpt-5', providerID: 'openai' }) })
  addMsgV2(db, grandchild, 'assistant', { agent: 'general', model: { providerID: 'openai', id: 'gpt-5' }, content: [], cost: 0.25, tokens: tok(7, 3), finish: 'tool-calls', time: { created: T0 + 1500 } }, T0 + 1500)

  const { sessions, subs, reader } = await collect(dir)
  reader.stop()
  assert.deepEqual([...sessions.keys()], [root], 'only the top-level session is a row')
  assert.equal(sessions.get(root)!.provided?.costUSD, 1.75)
  assert.equal(sessions.get(root)!.provided?.costByModel['openai/gpt-5'], 0.25)
  const c = subs.get(child)!
  assert.equal(c.sessionId, root)
  assert.equal(c.meta?.agentType, 'explore')
  assert.equal(c.meta?.description, 'Explore the repo')
  assert.equal(c.meta?.finished, true)
  assert.equal(c.acc.lastTool, '/x/y.ts')
  assert.equal(c.acc.tokensByModel['opencode/big-pickle'].input, 20)
  const g = subs.get(grandchild)!
  assert.equal(g.sessionId, root)
  assert.equal(g.meta?.description, null)
  assert.equal(g.meta?.finished, null, 'its last request asked for more tool calls')
  assert.equal(g.acc.model, 'openai/gpt-5')
})

test('v1 only: sessions, messages and parts are read the older way', async () => {
  const { dir, db } = makeDb(V1)
  const id = ID(20)
  db.prepare(`INSERT INTO session VALUES (?, 'p', NULL, '/tmp/old', 'Old title', '1.0.0', ?, ?, ?)`).run(id, T0, T0 + 5000, T0 + 9000)
  const msg = (mid: string, data: object, at: number) => db.prepare(`INSERT INTO message VALUES (?, ?, ?, ?, ?)`).run(mid, id, at, at, JSON.stringify(data))
  const part = (pid: string, mid: string, data: object) => db.prepare(`INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)`).run(pid, mid, id, T0, T0, JSON.stringify(data))
  msg('m1', { role: 'user', time: { created: T0 }, model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-5' } }, T0)
  part('p1', 'm1', { type: 'text', text: 'hello there' })
  part('p2', 'm1', { type: 'text', text: 'injected', synthetic: true })
  msg('m2', { role: 'assistant', time: { created: T0 + 1000, completed: T0 + 2000 }, modelID: 'claude-sonnet-4-5', providerID: 'anthropic',
    cost: 0.02, tokens: tok(50, 20, 500, 100), finish: 'stop' }, T0 + 1000)
  part('p3', 'm2', { type: 'tool', tool: 'write', state: { status: 'completed', input: { filePath: '/tmp/old/b.ts' }, output: 'x' } })
  part('p4', 'm2', { type: 'text', text: 'Wrote it.' })
  part('p5', 'm2', { type: 'step-finish', cost: 0.02, tokens: tok(50, 20, 500, 100) })
  msg('m3', { role: 'user', time: { created: T0 + 3000 } }, T0 + 3000)
  part('p6', 'm3', { type: 'compaction', auto: false })

  const { sessions, reader } = await collect(dir, null)
  reader.stop()
  const acc = sessions.get(id)!
  assert.equal(acc.aiTitle, 'Old title')
  assert.equal(acc.firstPrompt, 'hello there', 'synthetic parts are not the prompt')
  assert.equal(acc.humanPrompts, 1, 'a compaction request is not a prompt')
  assert.equal(acc.lastAssistant, 'Wrote it.')
  assert.equal(acc.lastModel, 'anthropic/claude-sonnet-4-5')
  assert.equal(acc.tokensByModel['anthropic/claude-sonnet-4-5'].cacheRead, 500)
  assert.equal(acc.lastContext, 650)
  assert.equal(acc.compactions[0]?.trigger, 'manual')
  // No cost column in this old schema: the messages' own costs add up.
  assert.equal(acc.provided?.costUSD, 0.02)
  assert.equal(acc.provided?.contextLimit, null)
  assert.equal(acc.provided?.archivedAt, new Date(T0 + 9000).toISOString())
  assert.deepEqual(acc.filesTouched, ['/tmp/old/b.ts'])
})

test('both generations: v2 wins per session, and a v2 session with no v2 messages uses its v1 ones', async () => {
  const { dir, db } = makeDb(V2 + V1)
  const [a, b] = [ID(30), ID(31)]
  db.prepare(`INSERT INTO session VALUES (?, 'p', NULL, '/tmp/v1', 'v1 title', '1.0.0', ?, ?, NULL)`).run(a, T0, T0)
  db.prepare(`INSERT INTO session VALUES (?, 'p', NULL, '/tmp/v1only', 'only in v1', '1.0.0', ?, ?, NULL)`).run(b, T0, T0)
  addSessionV2(db, { id: a, title: 'v2 title' })
  db.prepare(`INSERT INTO message VALUES ('m1', ?, ?, ?, ?)`).run(a, T0, T0, JSON.stringify({ role: 'assistant', modelID: 'm', providerID: 'p', tokens: tok(1, 2), time: { created: T0 } }))
  const { sessions, reader } = await collect(dir)
  reader.stop()
  assert.equal(sessions.get(a)?.aiTitle, 'v2 title')
  assert.equal(sessions.get(a)?.tokensByModel['p/m']?.output, 2)
  assert.equal(sessions.get(b)?.aiTitle, 'only in v1')
})

test('malformed JSON and odd shapes are tolerated', async () => {
  const { dir, db } = makeDb(V2)
  const id = ID(40)
  addSessionV2(db, { id, title: 'Odd', model: '{not json', tokens: [5, 6, 0, 0, 0], cost: 0.01 })
  addMsgV2(db, id, 'user', '{oops', T0)
  addMsgV2(db, id, 'assistant', { content: 'not an array', tokens: 'nope', cost: 'free', model: 42 }, T0 + 1)
  addMsgV2(db, id, 'assistant', { content: [null, 7, 'x', { type: 'tool' }, { type: 'tool', name: 'bash', state: { input: '[1,2' } }] }, T0 + 2)
  addMsgV2(db, id, 'mystery', { whatever: true }, T0 + 3)
  const { sessions, reader } = await collect(dir)
  reader.stop()
  const acc = sessions.get(id)!
  assert.ok(acc)
  assert.equal(acc.toolCalls, 1)
  assert.equal(acc.lastTool?.name, 'bash')
  // No usable per-message tokens: the session row's totals stand in.
  assert.equal(acc.tokensByModel['unknown']?.input, 5)
  assert.equal(acc.lastModel, null)
  assert.equal(acc.provided?.costUSD, 0.01)
})

test('no database, or no session tables: nothing reported, nothing thrown', async () => {
  const empty = path.join(tmp, 'none')
  fs.mkdirSync(empty)
  const r1 = await collect(empty)
  r1.reader.stop()
  assert.equal(r1.sessions.size, 0)
  assert.equal(fs.existsSync(path.join(empty, 'opencode.db')), false, 'never created')
  const { dir } = makeDb('CREATE TABLE unrelated (x)')
  const r2 = await collect(dir)
  r2.reader.stop()
  assert.equal(r2.sessions.size, 0)
})

test('later reads pick up only changed sessions, and deletions', async () => {
  const { dir, db } = makeDb(V2)
  const [a, b, kid] = [ID(50), ID(51), ID(52)]
  addSessionV2(db, { id: a, title: 'A' })
  addSessionV2(db, { id: b, title: 'B' })
  addSessionV2(db, { id: kid, parent: a, title: 'kid' })
  const { reader, sessions, removed } = await collect(dir)
  assert.equal(sessions.size, 2)
  sessions.clear()
  await reader.sync()
  assert.equal(sessions.size, 0, 'nothing changed, nothing re-read')

  addMsgV2(db, b, 'user', { text: 'more', time: { created: T0 + 9 } }, T0 + 9)
  await reader.sync()
  assert.deepEqual([...sessions.keys()], [b])

  db.prepare('DELETE FROM session_v2 WHERE id = ?').run(kid)
  await reader.sync()
  assert.deepEqual(removed, [{ sessionId: a, agentId: kid }])
  db.prepare('DELETE FROM session_v2 WHERE id = ?').run(a)
  await reader.sync()
  assert.deepEqual(removed.at(-1), { sessionId: a, agentId: null })
  reader.stop()
})

test('store: opencode cost is used as given, context limit from the model list, archive as the default', () => {
  const store = new Store({ ...DEFAULT_CONFIG, staleDays: null }, new Pricing(), new Map())
  const id = ID(60)
  const day = new Date().toISOString()
  const t = { input: 100, output: 50, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, requests: 1, webSearches: 0 }
  const acc = {
    v: 9, sessionId: id, cwd: null, gitBranch: null, version: null, entrypoint: null, isBackground: false, customTitle: null, agentName: null,
    aiTitle: 'T', firstPrompt: null, lastPrompt: null, lastAssistant: null, summary: null, firstAt: day, lastAt: day, humanPrompts: 1,
    assistantMessages: 1, toolCalls: 0, tokensByModel: { 'opencode/x': t }, lastModel: 'opencode/x', lastContext: 50_000,
    lastContextModel: 'opencode/x', contextSeries: [], compactions: [], afterCompact: false, costState: null, pr: null, prs: [],
    continuedIn: null, permissionMode: null, lastTool: null, filesTouched: [], pendingAgentCalls: [], recentIds: [], requests: 1,
    daily: { [localDay(day)!]: { 'opencode/x': t } },
    provided: { costUSD: 2, costByModel: { 'opencode/x': 2 }, costDaily: { [localDay(day)!]: { 'opencode/x': 2 } }, contextLimit: 100_000, archivedAt: day },
  } satisfies SessionAcc
  store.setSession({ sessionId: id, root: '/oc', projectDir: '', path: '', size: 0, mtimeMs: Date.now(), acc })
  store.flush()
  const row = store.row(id)!
  assert.equal(row.provider, 'opencode')
  assert.deepEqual(row.cost, { usd: 2, source: 'provider' })
  assert.equal(row.context.limit, 100_000)
  assert.equal(row.context.limitSource, 'model')
  assert.equal(row.context.pct, 50)
  assert.equal(row.archived, true)
  const d = store.detail(id, null)!
  assert.deepEqual(d.recent, [])
  assert.equal(d.tokensByModel['opencode/x'].usd, 2)
  const u = store.usage(7)
  assert.equal(u.total.usd, 2)
  assert.equal(u.total.unpricedTokens, 0)
  assert.equal(u.byModel[0].model, 'opencode/x')
  assert.deepEqual(u.byProvider.map((p) => [p.provider, p.usd, p.sessions]), [['opencode', 2, 1]])
  // Pinning stores archived as unset (0): opencode's archive still applies.
  store.setUserMeta({ session_id: id, pinned: 1, archived: 0, label: null, notes: null })
  store.flush()
  assert.equal(store.row(id)!.archived, true)
  // The user's explicit unarchive (-1) overrides it.
  store.setUserMeta({ session_id: id, pinned: 1, archived: -1, label: null, notes: null })
  store.flush()
  assert.equal(store.row(id)!.archived, false)
})

function addPart(db: DatabaseSync, sessionId: string, messageId: string, ordinal: number, data: Record<string, unknown>, at = T0) {
  db.prepare(`INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(messageId, sessionId, ordinal, String(data.type), (data.id as string) ?? null, at, at, JSON.stringify(data))
}

// Shapes copied from a real opencode 2.5.1 session (`opencode run`): assistant
// content [] with parts in session_part, an idle message, relative tool paths.
// The compaction message follows opencode's API schema (Session.Message.Compaction.Completed).
test('v2.5: assistant content is read from session_part, inline content is the fallback', async () => {
  const { dir, db } = makeDb(V2 + PARTS)
  const id = ID(70)
  addSessionV2(db, { id, title: 'README.md overview', tokens: [6965 + 50, 52, 0, 8960, 0] })
  addMsgV2(db, id, 'user', { time: { created: T0 }, text: 'read README.md and say one line about it', files: [] }, T0)
  const a1 = `msg_${seqN + 1}`
  addMsgV2(db, id, 'assistant', { time: { created: T0 + 1, firstToken: T0 + 2, streamed: T0 + 3, completed: T0 + 4 }, agent: 'build',
    model: { id: 'big-pickle', providerID: 'opencode', variant: 'default' }, content: [], finish: 'tool-calls', rawFinish: 'tool_calls',
    cost: 0, tokens: tok(6771, 39, 1152, 0) }, T0 + 1)
  addPart(db, id, a1, 0, { type: 'tool', id: 'call_8d63', name: 'read', executed: false,
    state: { status: 'completed', input: { path: 'README.md' }, content: [{ type: 'text', text: 'Read file README.md' }], metadata: { truncated: false } },
    time: { created: T0 + 2, ran: T0 + 3, completed: T0 + 4 } })
  const a2 = `msg_${seqN + 1}`
  addMsgV2(db, id, 'assistant', { time: { created: T0 + 5, completed: T0 + 6 }, agent: 'build', model: { id: 'big-pickle', providerID: 'opencode' },
    content: [], finish: 'stop', cost: 0, tokens: tok(194, 13, 7808, 0) }, T0 + 5)
  addPart(db, id, a2, 0, { type: 'reasoning', text: 'thinking' })
  addPart(db, id, a2, 1, { type: 'text', text: 'README.md describes a tiny test project that prints hello.' })
  addMsgV2(db, id, 'idle', { time: { created: T0 + 7 }, outcome: 'succeeded' }, T0 + 7)
  addMsgV2(db, id, 'compaction', { type: 'compaction', id: 'msg_c', time: { created: T0 + 8 }, status: 'completed', reason: 'auto',
    summary: 'Read the README.', model: { id: 'big-pickle', providerID: 'opencode' }, cost: 0, tokens: tok(9000, 50) }, T0 + 8)
  // Not migrated yet: content still inline, no parts.
  addMsgV2(db, id, 'assistant', assistantV2(tok(50, 0, 0, 0), 0, [{ type: 'text', text: 'Inline reply.' },
    { type: 'tool', id: 't9', name: 'edit', state: { status: 'completed', input: { filePath: '/abs/x.ts' } } }]), T0 + 9)

  const { sessions, reader } = await collect(dir)
  const acc = sessions.get(id)!
  assert.equal(acc.firstPrompt, 'read README.md and say one line about it')
  assert.equal(acc.assistantMessages, 3)
  assert.equal(acc.humanPrompts, 1, 'idle and compaction messages are not prompts')
  assert.equal(acc.toolCalls, 2)
  assert.deepEqual(acc.filesTouched, ['/tmp/proj/README.md', '/abs/x.ts'], 'relative paths resolve against the session directory')
  assert.equal(acc.lastAssistant, 'Inline reply.')
  assert.equal(acc.compactions.length, 1)
  assert.equal(acc.compactions[0].trigger, 'auto')
  assert.equal(acc.lastContext, 50)
  assert.equal(acc.tokensByModel['opencode/big-pickle'].requests, 3)

  // A part updating in place (tool status, streamed text) is a change.
  sessions.clear()
  db.prepare(`UPDATE session_part SET data = ?, time_updated = ? WHERE message_id = ? AND ordinal = 1`)
    .run(JSON.stringify({ type: 'text', text: 'Edited reply.' }), T0 + 100, a2)
  await reader.sync()
  assert.ok(sessions.has(id))
  reader.stop()
})

test('change keys survive a renamed column: every session counts as changed rather than none', async () => {
  const { dir, db } = makeDb(V2 + PARTS.replace('time_updated integer NOT NULL,', 'time_touched integer NOT NULL,'))
  const id = ID(80)
  addSessionV2(db, { id, title: 'X' })
  db.prepare(`INSERT INTO session_part (message_id, session_id, ordinal, type, time_created, time_touched, data) VALUES ('m', ?, 0, 'text', 0, 0, '{}')`).run(id)
  const s1 = readSignatures(db)
  const s2 = readSignatures(db)
  assert.ok(s1.get(SIG_BROKEN))
  assert.notEqual(s1.get(SIG_BROKEN), s2.get(SIG_BROKEN))
  const { reader, sessions } = await collect(dir)
  assert.ok(sessions.has(id))
  sessions.clear()
  addMsgV2(db, id, 'user', { text: 'next', time: { created: T0 + 1 } }, T0 + 1)
  await reader.sync()
  assert.ok(sessions.has(id), 'still updated')
  reader.stop()
})

test('cost and tokens are keyed by the same model when a message names none', async () => {
  const { dir, db } = makeDb(V2)
  const id = ID(90)
  addSessionV2(db, { id, title: 'K', cost: 0.5, model: JSON.stringify({ id: 'kimi', providerID: 'moonshot' }) })
  addMsgV2(db, id, 'assistant', { content: [], cost: 0.5, tokens: tok(10, 10), time: { created: T0 } }, T0)
  const { sessions, reader } = await collect(dir)
  reader.stop()
  const acc = sessions.get(id)!
  assert.deepEqual(Object.keys(acc.tokensByModel), ['moonshot/kimi'])
  assert.deepEqual(Object.keys(acc.provided!.costByModel), ['moonshot/kimi'])
})

// ---- live state (opencode api responses) and the resume command

test('live: service status, busy list and pending prompts parse; unknown shapes and bad ids are tolerated', async () => {
  const { buildEntries, parseActive, parsePending, parseServiceStatus } = await import('./providers/opencode/live.ts')
  const a = 'ses_d9fcb6309ffexC8ezRy2S2oAWj'
  const b = 'ses_2b67e6e11ffeMGAKLpygqkKo5t'

  assert.equal(parseServiceStatus('http://127.0.0.1:49374\n'), 'http://127.0.0.1:49374')
  for (const out of ['stopped\n', '', 'Error: something\nhttp://127.0.0.1:1', 'http://x y']) assert.equal(parseServiceStatus(out), null, out)

  assert.deepEqual(parseActive(JSON.stringify({ data: { [a]: { type: 'running' }, "ses_x';rm": {}, 'nope': {}, [b]: { type: 'other' } } })), [a, b])
  assert.deepEqual(parseActive('{"data":{}}'), [])
  for (const bad of ['[]', '{"data":[]}', '{}', 'null', 'not json']) assert.throws(() => parseActive(bad), bad)

  const perm = { id: 'per_1', sessionID: a, action: 'shell', resources: ['echo hello-from-bash'], save: ['echo *'] }
  assert.equal(parsePending(JSON.stringify({ data: [perm] }), a, 'permission'), 'shell permission (echo hello-from-bash)')
  assert.equal(parsePending(JSON.stringify({ data: [{ ...perm, message: 'Run\nrm -rf build?' }] }), a, 'permission'), 'Run rm -rf build?')
  assert.equal(parsePending(JSON.stringify({ data: [{ ...perm, sessionID: b }] }), a, 'permission'), null)
  assert.equal(parsePending(JSON.stringify({ data: [{ id: 'frm_1', sessionID: a, title: 'Which database?', fields: [] }] }), a, 'form'), 'question: Which database?')
  // As the question tool sends it (real response, trimmed).
  const q = { id: 'frm_2', sessionID: a, title: 'Questions', metadata: { kind: 'question' }, fields: [{ key: 'q0', title: 'Color choice', description: 'Do you prefer red or blue?', type: 'string', options: [] }] }
  assert.equal(parsePending(JSON.stringify({ data: [q] }), a, 'form'), 'question: Do you prefer red or blue?')
  assert.equal(parsePending(JSON.stringify({ data: [{ ...q, fields: [{ title: 'Color choice' }] }] }), a, 'form'), 'question: Color choice')
  assert.equal(parsePending(JSON.stringify({ data: [{ ...q, fields: 'x', title: 7 }] }), a, 'form'), 'question')
  assert.equal(parsePending(JSON.stringify({ data: [{ id: 'per_2', action: 42, resources: 'x' }] }), a, 'permission'), 'tool permission')
  assert.equal(parsePending(`{"data":[{"sessionID":"${a}","action":"${'x'.repeat(500)}"}]}`, a, 'permission')!.length, 140)
  for (const empty of ['{"data":[]}', '{"data":{}}', '{}', 'null', '[1]', 'oops', '{"data":[null,1,"x"]}']) {
    assert.equal(parsePending(empty, a, 'permission'), null, empty)
  }

  // Children fold into their top-level row; the session's own prompt wins over a subagent's.
  const child = 'ses_c0ffee00000000000000000001'
  const tree = (id: string) => (id === child ? a : id === a || id === b ? id : null)
  const entries = buildEntries([child, a, b, 'ses_unknown0000000000000', 'bad id'], new Map([[child, 'shell permission (ls)']]), tree)
  assert.deepEqual(entries.map((e) => [e.sessionId, e.provider, e.status, e.waitingFor, e.pid]), [
    [a, 'opencode', 'waiting', 'subagent: shell permission (ls)', null],
    [b, 'opencode', 'busy', null, null],
  ])
  const own = buildEntries([a, child], new Map([[child, 'x'], [a, 'question: y']]), tree)
  assert.deepEqual(own.map((e) => [e.status, e.waitingFor]), [['waiting', 'question: y']])
  // A tree that names an invalid id can't smuggle it in.
  assert.deepEqual(buildEntries([a], new Map(), () => "ses_x' && rm -rf ~"), [])
})

test('live: opencode is found on PATH, else at its default install path', async () => {
  const { findBinary } = await import('./providers/opencode/live.ts')
  const has = (...paths: string[]) => (p: string) => paths.includes(p)
  assert.deepEqual(findBinary('/usr/bin:/opt/oc/bin', '/Users/me', has('/opt/oc/bin/opencode', '/Users/me/.opencode/bin/opencode')), { path: '/opt/oc/bin/opencode', onPath: true })
  assert.deepEqual(findBinary('relative:/usr/bin', '/Users/me', has('/Users/me/.opencode/bin/opencode', 'relative/opencode')), { path: '/Users/me/.opencode/bin/opencode', onPath: false })
  assert.equal(findBinary('', '/Users/me', has()), null)
})

test('resume command: quoted directory, validated id, unsafe paths refused; opencode offers resume only', async () => {
  const { opencode, resumeCommand } = await import('./providers/opencode/provider.ts')
  const id = 'ses_d9fcb6309ffexC8ezRy2S2oAWj'
  assert.equal(resumeCommand({ sessionId: id, cwd: "/Users/me/it's here" }, 'opencode'), `cd '/Users/me/it'\\''s here' && opencode -s ${id}`)
  assert.equal(resumeCommand({ sessionId: id, cwd: '/a b' }, "'/Users/me/.opencode/bin/opencode'"), `cd '/a b' && '/Users/me/.opencode/bin/opencode' -s ${id}`)
  assert.equal(resumeCommand({ sessionId: id, cwd: '/tmp/x\u0015rm -rf ~' }, 'opencode'), null)
  assert.equal(resumeCommand({ sessionId: id, cwd: 'relative' }, 'opencode'), null)
  assert.equal(resumeCommand({ sessionId: id, cwd: null }, 'opencode'), null)
  for (const bad of [`${id}; rm -rf ~`, '0f8b3c2a-1d4e-4f6a-9b7c-2e1d0a9f8b7c', `${id}\n`]) {
    assert.equal(resumeCommand({ sessionId: bad, cwd: '/tmp' }, 'opencode'), null, bad)
  }
  assert.deepEqual([...opencode.actions], ['resume'])
  assert.equal(opencode.multiClient, true)
})

test('live poller: a failed prompt check keeps "waiting"; a failing API backs off, then clears after 3 failures', async () => {
  const { OpencodePoller, checkOrder, MAX_FAILURES } = await import('./providers/opencode/live.ts')
  const a = 'ses_d9fcb6309ffexC8ezRy2S2oAWj'
  let clock = 0
  let api: 'ok' | 'down' = 'ok'
  let perm: 'pending' | 'fail' | 'none' = 'pending'
  const calls: string[] = []
  const run = async (_bin: string, args: string[]) => {
    const key = args.join(' ')
    calls.push(key)
    if (key === 'service status') return { ok: true, stdout: 'http://127.0.0.1:1\n', err: '' }
    if (key.endsWith('/session/active')) return api === 'ok' ? { ok: true, stdout: JSON.stringify({ data: { [a]: { type: 'running' } } }), err: '' } : { ok: false, stdout: '', err: 'boom' }
    if (key.endsWith('/permission')) {
      if (perm === 'fail') return { ok: false, stdout: '', err: 'timeout' }
      return { ok: true, stdout: JSON.stringify({ data: perm === 'pending' ? [{ sessionID: a, action: 'shell', resources: ['ls'] }] : [] }), err: '' }
    }
    return { ok: true, stdout: '{"data":[]}', err: '' }
  }
  const p = new OpencodePoller({ bin: () => ({ path: '/x/opencode', onPath: true }), rootOf: (id) => id, run, now: () => clock })
  const status = async () => (await p.poll()).map((e) => [e.status, e.waitingFor])

  assert.deepEqual(await status(), [['waiting', 'shell permission (ls)']])
  perm = 'fail'
  assert.deepEqual(await status(), [['waiting', 'shell permission (ls)']], 'a failed check keeps the prompt')
  perm = 'none'
  assert.deepEqual(await status(), [['busy', null]], 'an answered check clears it')

  api = 'down'
  for (let i = 1; i < MAX_FAILURES; i++) {
    await assert.rejects(p.poll(), /boom/)
    const n = calls.length
    assert.deepEqual(await status(), [['busy', null]], 'backing off: last entries, no calls')
    assert.equal(calls.length, n)
    clock += 60_000
  }
  assert.deepEqual(await p.poll(), [], 'cleared after repeated failures')
  clock += 60_000
  api = 'ok'
  assert.deepEqual(await status(), [['busy', null]], 'recovers')

  // Service stopped, or no binary: nothing live, and nothing beyond the status call.
  const stopped = new OpencodePoller({ bin: () => ({ path: '/x/opencode', onPath: true }), rootOf: (id) => id, now: () => 0,
    run: async (_b, args) => { assert.deepEqual(args, ['service', 'status']); return { ok: true, stdout: 'stopped\n', err: '' } } })
  assert.deepEqual(await stopped.poll(), [])
  assert.deepEqual(await new OpencodePoller({ bin: () => null, rootOf: (id) => id, run: async () => assert.fail('no calls') }).poll(), [])

  // Check order: previously waiting first, then top-level before subagents, then by id; capped.
  const ids = ['ses_c0000000000000000000000003', 'ses_b0000000000000000000000002', 'ses_a0000000000000000000000001', 'ses_d0000000000000000000000004']
  const tree = (id: string) => (id.startsWith('ses_b') ? 'ses_a0000000000000000000000001' : id)
  assert.deepEqual(checkOrder(ids, new Set(['ses_d0000000000000000000000004']), tree, 3), [
    'ses_d0000000000000000000000004', 'ses_a0000000000000000000000001', 'ses_c0000000000000000000000003',
  ])
})

test('live: CLAUDE_MANAGER_OPENCODE_BIN overrides the lookup; empty turns opencode live status off', async () => {
  const { findBinary } = await import('./providers/opencode/live.ts')
  const has = (...paths: string[]) => (p: string) => paths.includes(p)
  const all = has('/usr/bin/opencode', '/opt/oc', '/Users/me/.opencode/bin/opencode')
  assert.equal(findBinary('/usr/bin', '/Users/me', all, ''), null)
  assert.deepEqual(findBinary('/usr/bin', '/Users/me', all, '/opt/oc'), { path: '/opt/oc', onPath: false })
  assert.equal(findBinary('/usr/bin', '/Users/me', all, '/missing'), null)
  assert.equal(findBinary('/usr/bin', '/Users/me', all, 'relative'), null)
})
