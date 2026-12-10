// Full-text search over indexed transcript text (SQLite FTS5, BM25).
// Query syntax: plain words, "exact phrases", and filters dir: branch: model:
// status: after: role: (file: and cmd: are just words matched against tool rows).

import type { SearchHit, SessionRow } from '../shared/types.ts'
import type { Db } from './db.ts'

export interface ParsedQuery {
  fts: string
  filters: { dir?: string; branch?: string; model?: string; status?: string; after?: string; role?: string }
}

export function parseQuery(q: string): ParsedQuery {
  const filters: ParsedQuery['filters'] = {}
  const terms: string[] = []
  const re = /(\w+):("([^"]*)"|\S+)|"([^"]*)"|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(q))) {
    const [, key, , quotedVal, phrase, word] = m
    if (key) {
      const val = quotedVal ?? m[2]
      const k = key.toLowerCase()
      if (k === 'dir' || k === 'branch' || k === 'model' || k === 'status' || k === 'after' || k === 'role') filters[k] = val
      else if (k === 'file' || k === 'cmd') terms.push(quote(val))
      else terms.push(quote(`${key}:${val}`))
    } else if (phrase !== undefined) {
      if (phrase.trim()) terms.push(quote(phrase))
    } else if (word) {
      terms.push(quote(word))
    }
  }
  return { fts: terms.join(' '), filters }
}

/** Quote a term for FTS5 so user input can never be read as query syntax. */
function quote(s: string): string {
  return `"${s.replace(/"/g, '""')}"`
}

export function search(db: Db, rows: Map<string, SessionRow> | SessionRow[], q: string, limit = 50): { hits: SearchHit[]; error?: string } {
  const { fts, filters } = parseQuery(q)
  const byId = rows instanceof Map ? rows : new Map(rows.map((r) => [r.sessionId, r]))
  const matchesFilters = (r: SessionRow | undefined) => {
    if (!r) return false
    if (filters.dir && !(r.cwd ?? '').toLowerCase().includes(filters.dir.toLowerCase())) return false
    if (filters.branch && !(r.gitBranch ?? '').toLowerCase().includes(filters.branch.toLowerCase())) return false
    if (filters.model && ![r.model, ...r.models].some((m) => (m ?? '').toLowerCase().includes(filters.model!.toLowerCase()))) return false
    if (filters.status && r.status !== filters.status && !(filters.status === 'live' && r.liveStatus)) return false
    if (filters.after && (r.lastActivityAt ?? '') < filters.after) return false
    return true
  }

  // Filters only: list matching sessions without touching FTS.
  if (!fts) {
    const hits = [...byId.values()].filter(matchesFilters).slice(0, limit).map((r) => ({
      sessionId: r.sessionId, provider: r.provider, label: r.userLabel ?? r.label, cwd: r.cwd, hits: 0,
      best: { role: 'session', at: r.lastActivityAt, snippet: (r.summary ?? r.firstPrompt ?? '').replace(/<\/?mark>/gi, ''), uuid: null },
    }))
    return { hits }
  }

  try {
    const roleClause = filters.role ? 'AND role = ?' : ''
    const params: (string | number)[] = [fts]
    if (filters.role) params.push(filters.role)
    // Rank sessions by their best message; mild boost for recent messages.
    const stmt = db.db.prepare(`
      SELECT session_id, role, at, uuid,
             snippet(messages, 0, char(1), char(2), '…', 16) AS snip,
             bm25(messages) AS score
      FROM messages
      WHERE messages MATCH ? ${roleClause}
      ORDER BY score
      LIMIT 2000`)
    const raw = stmt.all(...params) as { session_id: string; role: string; at: string | null; uuid: string | null; snip: string; score: number }[]
    const grouped = new Map<string, { best: (typeof raw)[number]; hits: number; score: number }>()
    const now = Date.now()
    for (const r of raw) {
      const ageDays = r.at ? (now - Date.parse(r.at)) / 86_400_000 : 365
      const score = r.score - 1 / (1 + Math.max(0, ageDays) / 7) // bm25 is lower-is-better
      const g = grouped.get(r.session_id)
      if (!g) grouped.set(r.session_id, { best: r, hits: 1, score })
      else {
        g.hits++
        if (score < g.score) { g.best = r; g.score = score }
      }
    }
    const hits: SearchHit[] = []
    for (const [sid, g] of grouped) {
      const row = byId.get(sid)
      if (!matchesFilters(row)) continue
      const live = row!.liveStatus ? -5 : 0
      hits.push({
        sessionId: sid,
        provider: row!.provider,
        label: row!.userLabel ?? row!.label,
        cwd: row!.cwd,
        hits: g.hits,
        best: { role: g.best.role, at: g.best.at, snippet: markSnippet(g.best.snip), uuid: g.best.uuid },
        // @ts-expect-error internal sort key, stripped below
        _score: g.score + live,
      })
    }
    hits.sort((a: any, b: any) => a._score - b._score)
    for (const h of hits as any[]) delete h._score
    return { hits: hits.slice(0, limit) }
  } catch (e: any) {
    return { hits: [], error: `Search failed: ${String(e?.message ?? e).slice(0, 200)}` }
  }
}

/**
 * Raw text with only <mark>…</mark> inserted: the client renders those two
 * tags and treats everything else as text. Literal mark tags already in the
 * transcript are removed so they can't fake a highlight.
 */
function markSnippet(s: string): string {
  return s.replace(/\s+/g, ' ').replace(/<\/?mark>/gi, '').replace(/\u0001/g, '<mark>').replace(/\u0002/g, '</mark>')
}
