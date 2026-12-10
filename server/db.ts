// The app's own SQLite database: parse state per transcript file (so restarts
// only read what changed), app-owned session metadata, and the full-text index.

import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { DB_PATH } from './config.ts'

const SCHEMA_VERSION = 3

export interface FileRow {
  path: string
  root: string
  session_id: string
  agent_id: string | null
  kind: 'main' | 'sub'
  mtime_ms: number
  size: number
  offset: number
  /** inode + hash of the bytes before offset: detects a replaced or rewritten file. */
  fp: string | null
  state: string
}

export interface UserMeta {
  session_id: string
  pinned: number
  /** 1 archived, -1 unarchived by the user, 0 never set (an opencode session then follows opencode's own archive). */
  archived: number
  label: string | null
  notes: string | null
}

export class Db {
  readonly db: DatabaseSync

  constructor(file = DB_PATH) {
    if (file !== ':memory:' && !fs.existsSync(file)) fs.writeFileSync(file, '', { mode: 0o600 })
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;')
    const v = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    if (v !== SCHEMA_VERSION) this.migrate(v)
  }

  private migrate(from: number) {
    if (from > SCHEMA_VERSION) throw new Error(`index.db is from a newer version (${from}); delete it to rebuild`)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS files (
        path TEXT PRIMARY KEY,
        root TEXT NOT NULL,
        session_id TEXT NOT NULL,
        agent_id TEXT,
        kind TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL,
        offset INTEGER NOT NULL,
        state TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS files_session ON files(session_id);
      CREATE TABLE IF NOT EXISTS user_meta (
        session_id TEXT PRIMARY KEY,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        label TEXT,
        notes TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS messages USING fts5(
        text, session_id UNINDEXED, role UNINDEXED, at UNINDEXED, uuid UNINDEXED,
        tokenize = 'porter unicode61'
      );
    `)
    // v2: file fingerprints (the CREATE above is the v1 shape).
    if (from < 2) this.db.exec('ALTER TABLE files ADD COLUMN fp TEXT')
    // v3: small key/value store for the app's own settings of the index.
    this.db.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)')
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
  }

  // ---- files

  getKv(k: string): string | null {
    return (this.db.prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string } | undefined)?.v ?? null
  }
  setKv(k: string, v: string) {
    this.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v)
  }

  /** Forget all indexed text and main-transcript state, so the next pass reparses from byte 0. */
  resetIndex() {
    this.db.exec("DELETE FROM messages; DELETE FROM files WHERE kind = 'main'")
  }

  allFiles(): FileRow[] {
    return this.db.prepare('SELECT * FROM files').all() as unknown as FileRow[]
  }

  putFile(r: FileRow) {
    this.db.prepare(`INSERT INTO files (path, root, session_id, agent_id, kind, mtime_ms, size, offset, fp, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET mtime_ms = excluded.mtime_ms, size = excluded.size,
        offset = excluded.offset, fp = excluded.fp, state = excluded.state`)
      .run(r.path, r.root, r.session_id, r.agent_id, r.kind, r.mtime_ms, r.size, r.offset, r.fp, r.state)
  }

  deleteFile(path: string) {
    this.db.prepare('DELETE FROM files WHERE path = ?').run(path)
  }

  // ---- app-owned metadata

  allMeta(): Map<string, UserMeta> {
    const rows = this.db.prepare('SELECT session_id, pinned, archived, label, notes FROM user_meta').all() as unknown as UserMeta[]
    return new Map(rows.map((r) => [r.session_id, r]))
  }

  putMeta(m: UserMeta) {
    this.db.prepare(`INSERT INTO user_meta (session_id, pinned, archived, label, notes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET pinned = excluded.pinned, archived = excluded.archived,
        label = excluded.label, notes = excluded.notes, updated_at = excluded.updated_at`)
      .run(m.session_id, m.pinned, m.archived, m.label, m.notes, new Date().toISOString())
  }

  // ---- full-text

  private insertText = () =>
    this.db.prepare('INSERT INTO messages (text, session_id, role, at, uuid) VALUES (?, ?, ?, ?, ?)')

  addTexts(sessionId: string, rows: { text: string; role: string; at: string | null; uuid: string | null }[]) {
    if (!rows.length) return
    const stmt = this.insertText()
    this.tx(() => {
      for (const r of rows) stmt.run(r.text, sessionId, r.role, r.at, r.uuid)
    })
  }

  clearTexts(sessionId: string) {
    this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId)
  }

  private depth = 0

  /** Run fn in a transaction; nested calls join the outer one. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) {
      this.depth++
      try { return fn() } finally { this.depth-- }
    }
    this.db.exec('BEGIN')
    this.depth = 1
    try {
      const r = fn()
      this.db.exec('COMMIT')
      return r
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    } finally {
      this.depth = 0
    }
  }

  close() { this.db.close() }
}
