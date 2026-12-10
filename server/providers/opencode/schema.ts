// Reads opencode's own SQLite database, read-only, into plain records.
//
// The schema is internal to opencode and changes between releases. Two
// generations coexist today: v1 (`session`, `message`, `part`, JSON `data`
// columns) and v2 (`session_v2`, `session_message` with the assistant content
// inline). Both are read and merged by id, v2 winning; a session whose v2
// messages are missing falls back to its v1 ones. Columns are selected only if
// they exist, JSON is validated in SQL (json_valid) before it is taken apart,
// and anything unexpected becomes a null or a zero rather than an error. Tool
// output, the bulk of the data, is never read.

import type { DatabaseSync } from 'node:sqlite'

export interface OcTokens { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }

export interface OcSession {
  id: string
  /** Which table it came from; decides where its messages are read first. */
  gen: 'v1' | 'v2'
  parentId: string | null
  directory: string | null
  title: string | null
  version: string | null
  /** `providerID/modelID`, or null. */
  model: string | null
  agent: string | null
  cost: number
  tokens: OcTokens
  /** Epoch ms. */
  created: number | null
  updated: number | null
  archived: number | null
}

export interface OcTool { name: string; input: Record<string, unknown> | null; status: string | null }

export interface OcMessage {
  kind: 'user' | 'assistant' | 'compaction' | 'other'
  at: number | null
  completedAt: number | null
  model: string | null
  cost: number
  tokens: OcTokens | null
  /** User prompt, or the assistant's text (joined text blocks). */
  text: string | null
  tools: OcTool[]
  finish: string | null
  /** Error name or type, when the request failed. */
  error: string | null
  /** For compactions: true auto, false manual, null unknown. */
  auto: boolean | null
}

type Row = Record<string, unknown>

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'bigint' ? Number(v) : 0)
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null)
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)
const obj = (v: unknown): Record<string, any> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null)

function parse(v: unknown): unknown {
  if (typeof v !== 'string') return null
  try { return JSON.parse(v) } catch { return null }
}

const emptyOcTokens = (): OcTokens => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 })

/** `{input, output, reasoning, cache: {read, write}}` as opencode records it per request. */
export function tokensOf(v: unknown): OcTokens | null {
  const t = obj(v)
  if (!t) return null
  const cache = obj(t.cache)
  return { input: num(t.input), output: num(t.output), reasoning: num(t.reasoning), cacheRead: num(cache?.read), cacheWrite: num(cache?.write) }
}

/** `{providerID, id}` (v2, session.model) or `{providerID, modelID}` (v1 user messages) as `provider/model`. */
export function modelOf(v: unknown, provider?: unknown): string | null {
  const m = obj(v)
  const id = str(m?.id) ?? str(m?.modelID) ?? (typeof v === 'string' ? str(v) : null)
  if (!id) return null
  const p = str(m?.providerID) ?? str(provider)
  return p ? `${p}/${id}` : id
}

// ---------------------------------------------------------------------------

export function tables(db: DatabaseSync): Set<string> {
  const rows = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Row[]
  return new Set(rows.map((r) => String(r.name)))
}

function columns(db: DatabaseSync, table: string): Set<string> {
  // Table names come from a fixed list below, never from data.
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as Row[]
  return new Set(rows.map((r) => String(r.name)))
}

const SESSION_COLS = [
  'id', 'parent_id', 'directory', 'title', 'version', 'model', 'agent', 'cost',
  'tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write',
  'time_created', 'time_updated', 'time_archived',
]

function readSessionTable(db: DatabaseSync, table: 'session' | 'session_v2', gen: 'v1' | 'v2'): OcSession[] {
  const have = columns(db, table)
  if (!have.has('id')) return []
  const cols = SESSION_COLS.filter((c) => have.has(c))
  const rows = db.prepare(`SELECT ${cols.map((c) => `"${c}"`).join(', ')} FROM "${table}"`).all() as Row[]
  const out: OcSession[] = []
  for (const r of rows) {
    const id = str(r.id)
    if (!id) continue
    // JSON `{id, providerID}` today; a bare id in older rows; anything else is no model.
    const raw = r.model
    const parsed = parse(raw)
    const model = parsed !== null ? modelOf(parsed) : typeof raw === 'string' && /^[\w.:/@-]+$/.test(raw) ? raw : null
    out.push({
      id,
      gen,
      parentId: str(r.parent_id),
      directory: str(r.directory),
      title: str(r.title),
      version: str(r.version),
      model,
      agent: str(r.agent),
      cost: num(r.cost),
      tokens: {
        input: num(r.tokens_input), output: num(r.tokens_output), reasoning: num(r.tokens_reasoning),
        cacheRead: num(r.tokens_cache_read), cacheWrite: num(r.tokens_cache_write),
      },
      created: numOrNull(r.time_created),
      updated: numOrNull(r.time_updated),
      archived: numOrNull(r.time_archived),
    })
  }
  return out
}

/** Every session in either generation, merged by id (v2 wins). */
export function readSessions(db: DatabaseSync, t = tables(db)): OcSession[] {
  const byId = new Map<string, OcSession>()
  if (t.has('session')) for (const s of readSessionTable(db, 'session', 'v1')) byId.set(s.id, s)
  if (t.has('session_v2')) for (const s of readSessionTable(db, 'session_v2', 'v2')) byId.set(s.id, s)
  return [...byId.values()]
}

export const isBusy = (e: any) => e?.errcode === 5 || e?.errcode === 6 || /\b(busy|locked)\b/i.test(String(e?.message))

/** Set in readSignatures' result when a change-key query failed: then every session counts as changed. */
export const SIG_BROKEN = '*'
let nonce = 0

/**
 * A change key per session: its own row's update time plus the count and
 * latest update of its messages and parts in each generation. Cheap: no JSON
 * is read, and every query is grouped on a session_id index. If a table has
 * lost a column this needs (or a query fails), the result carries SIG_BROKEN
 * with a fresh value, so updates keep flowing (as full re-reads) instead of
 * stopping.
 */
export function readSignatures(db: DatabaseSync, t = tables(db)): Map<string, string> {
  const out = new Map<string, string>()
  const q = (table: string, idCol: string, cols: string[], sql: string, tag: string) => {
    if (!t.has(table)) return
    try {
      const have = columns(db, table)
      if (![idCol, ...cols].every((c) => have.has(c))) throw new Error(`${table} lacks ${[idCol, ...cols].join('/')}`)
      for (const r of db.prepare(sql).all() as Row[]) {
        const id = str(r.id)
        if (id) out.set(id, (out.get(id) ?? '') + `${tag}:${num(r.a)},${num(r.b)};`)
      }
    } catch (e) {
      if (isBusy(e)) throw e
      out.set(SIG_BROKEN, `broken:${++nonce}`)
    }
  }
  const agg = (table: string, tag: string) =>
    q(table, 'session_id', ['time_updated'], `SELECT session_id AS id, count(*) AS a, max(time_updated) AS b FROM "${table}" GROUP BY session_id`, tag)
  q('session', 'id', ['time_updated'], `SELECT id, time_updated AS a, 0 AS b FROM session`, 's1')
  q('session_v2', 'id', ['time_updated'], `SELECT id, time_updated AS a, 0 AS b FROM session_v2`, 's2')
  agg('message', 'm1')
  agg('part', 'p1')
  agg('session_message', 'm2')
  agg('session_part', 'p2')
  return out
}

// ---------------------------------------------------------------------------
// Messages

const TEXT_MAX = 4000

function toolOf(name: unknown, input: unknown, status: unknown): OcTool | null {
  const n = str(name)
  if (!n) return null
  return { name: n, input: obj(parse(input)), status: str(status) }
}

function errorOf(v: unknown): string | null {
  const e = obj(v)
  if (!e) return null
  return str(e.name) ?? str(e.type) ?? 'error'
}

function groupBy(rows: Row[], key: string): Map<string, Row[]> {
  const out = new Map<string, Row[]>()
  for (const r of rows) {
    const k = String(r[key])
    let list = out.get(k)
    if (!list) out.set(k, (list = []))
    list.push(r)
  }
  return out
}

/** The fields of one content item (a `session_part.data`, or an element of the older inline `data.content[]`). */
const ITEM = (v: string) => `
      json_extract(${v}, '$.type') AS type,
      json_extract(${v}, '$.name') AS name,
      substr(json_extract(${v}, '$.text'), 1, ${TEXT_MAX}) AS text,
      json_extract(${v}, '$.state.input') AS input,
      json_extract(${v}, '$.state.status') AS status`

/**
 * v2: one `session_message` row per message. Assistant content lives in
 * `session_part` rows (opencode 2.5 writes it there and migrates older
 * messages); messages not migrated yet still carry it inline as
 * `data.content[]`. Parts win per message; inline content is the fallback.
 */
export function readMessagesV2(db: DatabaseSync, sessionId: string, t = tables(db)): OcMessage[] {
  const heads = db.prepare(`
    SELECT id, seq, type, time_created,
      CASE WHEN json_valid(data) THEN json_remove(data, '$.content') END AS head
    FROM session_message WHERE session_id = ? ORDER BY seq`).all(sessionId) as Row[]
  const inline = groupBy(db.prepare(`
    SELECT m.id AS mid, ${ITEM('c.value')}
    FROM session_message m,
      json_each(CASE WHEN json_valid(m.data) AND json_type(m.data, '$.content') = 'array' THEN m.data ELSE '{"content":[]}' END, '$.content') c
    WHERE m.session_id = ? AND m.type = 'assistant' AND c.type = 'object'
    ORDER BY m.seq, c.key`).all(sessionId) as Row[], 'mid')
  const parts = t.has('session_part')
    ? groupBy(db.prepare(`
      SELECT message_id AS mid, ${ITEM('d')}
      FROM (SELECT message_id, ordinal, CASE WHEN json_valid(data) AND json_type(data) = 'object' THEN data END AS d
            FROM session_part WHERE session_id = ?)
      WHERE d IS NOT NULL ORDER BY message_id, ordinal`).all(sessionId) as Row[], 'mid')
    : new Map<string, Row[]>()

  const out: OcMessage[] = []
  for (const r of heads) {
    const d = obj(parse(r.head)) ?? {}
    const type = str(r.type) ?? str(d.type)
    const time = obj(d.time)
    const at = numOrNull(time?.created) ?? numOrNull(r.time_created)
    const m: OcMessage = {
      kind: type === 'user' ? 'user' : type === 'assistant' ? 'assistant' : type === 'compaction' ? 'compaction' : 'other',
      at, completedAt: numOrNull(time?.completed), model: modelOf(d.model), cost: num(d.cost), tokens: tokensOf(d.tokens),
      text: null, tools: [], finish: str(d.finish), error: errorOf(d.error), auto: null,
    }
    if (m.kind === 'user') m.text = str(d.text)?.slice(0, TEXT_MAX) ?? null
    else if (m.kind === 'compaction') m.auto = d.reason === 'auto' ? true : d.reason === 'manual' ? false : null
    else if (m.kind === 'assistant') {
      const id = String(r.id)
      const items = parts.get(id) ?? inline.get(id) ?? []
      const texts: string[] = []
      for (const c of items) {
        if (c.type === 'text' && str(c.text)) texts.push(String(c.text))
        else if (c.type === 'tool') {
          const tool = toolOf(c.name, c.input, c.status)
          if (tool) m.tools.push(tool)
        }
      }
      m.text = texts.join('\n') || null
    }
    out.push(m)
  }
  return out
}

/** v1: message metadata in `message.data`, content in `part` rows. */
export function readMessagesV1(db: DatabaseSync, sessionId: string): OcMessage[] {
  const rows = db.prepare(`
    SELECT id, time_created, CASE WHEN json_valid(data) THEN data END AS data
    FROM message WHERE session_id = ? ORDER BY time_created, id`).all(sessionId) as Row[]
  const parts = db.prepare(`
    SELECT message_id,
      json_extract(d, '$.type') AS type,
      json_extract(d, '$.synthetic') AS synthetic,
      substr(json_extract(d, '$.text'), 1, ${TEXT_MAX}) AS text,
      json_extract(d, '$.tool') AS tool,
      json_extract(d, '$.state.input') AS input,
      json_extract(d, '$.state.status') AS status,
      json_extract(d, '$.auto') AS auto
    FROM (SELECT message_id, id, CASE WHEN json_valid(data) THEN data END AS d FROM part WHERE session_id = ?)
    WHERE d IS NOT NULL ORDER BY message_id, id`).all(sessionId) as Row[]
  const byMsg = groupBy(parts, 'message_id')

  const out: OcMessage[] = []
  for (const r of rows) {
    const d = obj(parse(r.data)) ?? {}
    const time = obj(d.time)
    const role = str(d.role)
    const m: OcMessage = {
      kind: role === 'user' ? 'user' : role === 'assistant' ? 'assistant' : 'other',
      at: numOrNull(time?.created) ?? numOrNull(r.time_created), completedAt: numOrNull(time?.completed),
      model: role === 'assistant' ? modelOf(d.modelID, d.providerID) : modelOf(d.model),
      cost: num(d.cost), tokens: role === 'assistant' ? tokensOf(d.tokens) : null,
      text: null, tools: [], finish: str(d.finish), error: errorOf(d.error), auto: null,
    }
    const texts: string[] = []
    let compaction: boolean | null | undefined
    for (const p of byMsg.get(String(r.id)) ?? []) {
      if (p.type === 'text' && str(p.text) && !p.synthetic) texts.push(String(p.text))
      else if (p.type === 'tool') {
        const t = toolOf(p.tool, p.input, p.status)
        if (t) m.tools.push(t)
      } else if (p.type === 'compaction') compaction = p.auto === 1 || p.auto === true ? true : p.auto === 0 || p.auto === false ? false : null
    }
    m.text = texts.join('\n') || null
    // A compaction request is a user message carrying a compaction part.
    if (compaction !== undefined) out.push({ ...m, kind: 'compaction', text: null, auto: compaction })
    else out.push(m)
  }
  return out
}

/** A session's messages: its own generation first, the other one if that has none. */
export function readMessages(db: DatabaseSync, s: Pick<OcSession, 'id' | 'gen'>, t = tables(db)): OcMessage[] {
  const v2 = () => (t.has('session_message') ? readMessagesV2(db, s.id, t) : [])
  const v1 = () => (t.has('message') ? readMessagesV1(db, s.id) : [])
  const first = s.gen === 'v2' ? v2() : v1()
  return first.length ? first : s.gen === 'v2' ? v1() : v2()
}

export { emptyOcTokens }
