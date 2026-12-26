import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { checkpointRuntimeSqlite, configureRuntimeSqlite } from '../sqlite-runtime-pragma.js'

export interface BufferedGroupMessage {
  readonly id: number
  readonly groupId: string
  readonly userId: string
  readonly speakerName: string
  readonly text: string
  readonly observedAtMs: number
}

export interface GroupProfileRecord {
  readonly groupId: string
  readonly summary: string
  readonly culture: string
  readonly topics: string
  readonly styleNotes: string
  readonly updatedAtMs: number
  readonly digestedMessages: number
}

export interface MemberProfileRecord {
  readonly groupId: string
  readonly userId: string
  readonly displayName: string
  readonly summary: string
  readonly updatedAtMs: number
}

export type ExplicitNoteScope = 'group' | 'personal'
export type MemoryPreferenceScope = 'personal' | 'group' | 'group_culture'
export type MemoryPreferenceMode = 'auto' | 'manual_only' | 'off'

export interface MemoryPreferenceRecord {
  readonly scopeKind: MemoryPreferenceScope
  readonly scopeId: string
  readonly enabled: boolean
  readonly mode: MemoryPreferenceMode
  readonly updatedAtMs: number
}

export interface ExplicitNoteRecord {
  readonly id: number
  readonly scopeKind: ExplicitNoteScope
  readonly groupId: string
  readonly userId: string
  readonly content: string
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly category?: string
  readonly source?: string
  readonly expiresAtMs?: number | null
}

export interface DigestStateRecord {
  readonly groupId: string
  readonly lastDigestAtMs: number
  readonly lastDigestDay: string
  readonly lastDigestedMessageId: number
}

export interface CognitionGroupStats {
  readonly bufferedMessages: number
  readonly hasGroupProfile: boolean
  readonly memberProfileCount: number
  readonly groupNoteCount: number
  readonly lastDigestAtMs: number | null
  readonly lastDigestDay: string | null
}

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS cognition_buffer(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    speaker_name TEXT NOT NULL,
    text TEXT NOT NULL,
    observed_at_ms INTEGER NOT NULL
  ) STRICT`,
  'CREATE INDEX IF NOT EXISTS idx_cognition_buffer_group ON cognition_buffer(group_id, id)',
  'CREATE INDEX IF NOT EXISTS idx_cognition_buffer_user ON cognition_buffer(user_id)',
  `CREATE TABLE IF NOT EXISTS group_profiles(
    group_id TEXT PRIMARY KEY,
    summary TEXT NOT NULL DEFAULT '',
    culture TEXT NOT NULL DEFAULT '',
    topics TEXT NOT NULL DEFAULT '',
    style_notes TEXT NOT NULL DEFAULT '',
    updated_at_ms INTEGER NOT NULL,
    digested_messages INTEGER NOT NULL DEFAULT 0
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS member_profiles(
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY(group_id, user_id)
  ) STRICT`,
  'CREATE INDEX IF NOT EXISTS idx_member_profiles_user ON member_profiles(user_id)',
  `CREATE TABLE IF NOT EXISTS explicit_notes(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope_kind TEXT NOT NULL CHECK(scope_kind IN ('group', 'personal')),
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  ) STRICT`,
  'CREATE INDEX IF NOT EXISTS idx_explicit_notes_scope ON explicit_notes(scope_kind, group_id, user_id, updated_at_ms DESC)',
  `CREATE VIRTUAL TABLE IF NOT EXISTS explicit_notes_fts USING fts5(
    content,
    tokenize='trigram'
  )`,
  `CREATE TABLE IF NOT EXISTS cognition_digest_state(
    group_id TEXT PRIMARY KEY,
    last_digest_at_ms INTEGER NOT NULL,
    last_digest_day TEXT NOT NULL,
    last_digested_message_id INTEGER NOT NULL DEFAULT 0
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS memory_preferences(
    scope_kind TEXT NOT NULL CHECK(scope_kind IN ('personal', 'group', 'group_culture')),
    scope_id TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
    mode TEXT NOT NULL DEFAULT 'auto' CHECK(mode IN ('auto', 'manual_only', 'off')),
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY(scope_kind, scope_id)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS cognition_meta(
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
  ) STRICT`
] as const

function extractQueryTerms (raw: string): readonly string[] {
  const cleaned = raw.replace(/[^\p{L}\p{N}\s]+/gu, ' ').trim().toLowerCase()
  if (cleaned === '') return []
  const rawTokens = cleaned.split(/\s+/u).filter(t => t.length > 0)
  const terms = new Set<string>()
  for (const tok of rawTokens) {
    terms.add(tok)
    if (terms.size >= 32) break
    if (/[\u4e00-\u9fff]/u.test(tok) && tok.length >= 2) {
      // Sample 2-grams and 3-grams evenly across the token so tail keywords are not dropped.
      const step2 = tok.length > 14 ? Math.ceil(tok.length / 10) : 1
      for (let i = 0; i <= tok.length - 2 && terms.size < 24; i += step2) {
        terms.add(tok.slice(i, i + 2))
      }
      if (tok.length >= 3) {
        const step3 = tok.length > 14 ? Math.ceil(tok.length / 8) : 1
        for (let i = 0; i <= tok.length - 3 && terms.size < 32; i += step3) {
          terms.add(tok.slice(i, i + 3))
        }
      }
    }
  }
  return [...terms].slice(0, 32)
}

function buildFtsQuery (raw: string): string | null {
  const cleaned = raw.replace(/[^\p{L}\p{N}\s]+/gu, ' ').trim()
  if (cleaned === '') return null
  const tokens = cleaned.split(/\s+/u).filter(t => t.length > 0)
  const grams = new Set<string>()
  for (const tok of tokens) {
    if (tok.length >= 3 && (!/[\u4e00-\u9fff]/u.test(tok) || tok.length <= 6)) {
      grams.add(tok)
    }
    if (/[\u4e00-\u9fff]/u.test(tok) && tok.length >= 3) {
      const step = tok.length > 12 ? Math.ceil(tok.length / 6) : 1
      for (let i = 0; i <= tok.length - 3 && grams.size < 10; i += step) {
        grams.add(tok.slice(i, i + 3))
      }
    }
    if (grams.size >= 10) break
  }
  if (grams.size === 0) return null
  return [...grams].slice(0, 10).map(t => `"${t.replace(/"/g, '')}"`).join(' OR ')
}

function normalizeNoteKey (value: string): string {
  return value.trim().replace(/\s+/gu, ' ').replace(/[。.!！]+$/u, '').toLowerCase()
}

export class CognitionStore {
  readonly #db: DatabaseSync
  #closed = false

  constructor (dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true })
    this.#db = new DatabaseSync(dbPath)
    configureRuntimeSqlite(this.#db)
    for (const stmt of SCHEMA_STATEMENTS) {
      this.#db.exec(stmt)
    }
    const digestCols = (this.#db.prepare('PRAGMA table_info(cognition_digest_state)').all() as Array<{ name: string }>)
      .map(c => c.name)
    if (!digestCols.includes('last_digested_message_id')) {
      this.#db.exec('ALTER TABLE cognition_digest_state ADD COLUMN last_digested_message_id INTEGER NOT NULL DEFAULT 0')
    }
    const groupCols = (this.#db.prepare('PRAGMA table_info(group_profiles)').all() as Array<{ name: string }>)
      .map(c => c.name)
    if (!groupCols.includes('style_notes')) {
      this.#db.exec("ALTER TABLE group_profiles ADD COLUMN style_notes TEXT NOT NULL DEFAULT ''")
    }
    const noteCols = (this.#db.prepare('PRAGMA table_info(explicit_notes)').all() as Array<{ name: string }>)
      .map(c => c.name)
    if (!noteCols.includes('category')) {
      this.#db.exec("ALTER TABLE explicit_notes ADD COLUMN category TEXT NOT NULL DEFAULT ''")
    }
    if (!noteCols.includes('source')) {
      this.#db.exec("ALTER TABLE explicit_notes ADD COLUMN source TEXT NOT NULL DEFAULT 'explicit'")
    }
    if (!noteCols.includes('expires_at_ms')) {
      this.#db.exec('ALTER TABLE explicit_notes ADD COLUMN expires_at_ms INTEGER')
    }
    if (!noteCols.includes('legacy_key')) {
      this.#db.exec('ALTER TABLE explicit_notes ADD COLUMN legacy_key TEXT')
    }
    this.#db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_explicit_notes_legacy_key ON explicit_notes(legacy_key) WHERE legacy_key IS NOT NULL'
    )
    this.#ensureTrigramNotesFts()
    if (existsSync(dbPath)) {
      try { chmodSync(dbPath, 0o600) } catch { /* ignore chmod failure on unsupported filesystems */ }
    }
  }

  #ensureTrigramNotesFts (): void {
    const ftsRow = this.#db.prepare(
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'explicit_notes_fts'"
    ).get() as { sql?: string } | undefined
    if (typeof ftsRow?.sql === 'string' && ftsRow.sql.includes('trigram')) return
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      this.#db.exec('DROP TABLE IF EXISTS explicit_notes_fts')
      this.#db.exec(
        `CREATE VIRTUAL TABLE explicit_notes_fts USING fts5(
          content,
          tokenize='trigram'
        )`
      )
      const notes = this.#db.prepare('SELECT id, content FROM explicit_notes').all() as Array<{ id: number; content: string }>
      const insert = this.#db.prepare('INSERT INTO explicit_notes_fts(rowid, content) VALUES (?, ?)')
      for (const note of notes) {
        insert.run(note.id, note.content)
      }
      this.#db.exec('COMMIT')
    } catch (err) {
      try { this.#db.exec('ROLLBACK') } catch { /* ignore rollback failure */ }
      throw err
    }
  }

  close (): void {
    if (this.#closed) return
    this.#closed = true
    checkpointRuntimeSqlite(this.#db)
    try { this.#db.close() } catch { /* ignore database close failure during shutdown */ }
  }

  appendMessage (input: Readonly<{
    readonly groupId: string
    readonly userId: string
    readonly speakerName: string
    readonly text: string
    readonly observedAtMs: number
    readonly maxBufferPerGroup: number
  }>): number {
    if (this.#closed) return 0
    this.#db.prepare(
      'INSERT INTO cognition_buffer(group_id, user_id, speaker_name, text, observed_at_ms) VALUES (?, ?, ?, ?, ?)'
    ).run(input.groupId, input.userId, input.speakerName, input.text, input.observedAtMs)

    const countRow = this.#db.prepare(
      'SELECT COUNT(*) AS cnt FROM cognition_buffer WHERE group_id = ?'
    ).get(input.groupId) as { cnt: number }
    const cap = Math.max(input.maxBufferPerGroup * 4, 4_000)
    const trimTo = Math.max(input.maxBufferPerGroup * 3, 3_000)
    if (countRow.cnt > cap) {
      const drop = countRow.cnt - trimTo
      this.#db.prepare(
        'DELETE FROM cognition_buffer WHERE id IN (SELECT id FROM cognition_buffer WHERE group_id = ? ORDER BY id ASC LIMIT ?)'
      ).run(input.groupId, drop)
    }
    return this.countNewBuffered(input.groupId)
  }

  countBuffered (groupId: string): number {
    if (this.#closed) return 0
    const row = this.#db.prepare(
      'SELECT COUNT(*) AS cnt FROM cognition_buffer WHERE group_id = ?'
    ).get(groupId) as { cnt: number }
    return row.cnt
  }

  countNewBuffered (groupId: string): number {
    if (this.#closed) return 0
    const lastId = this.getDigestState(groupId)?.lastDigestedMessageId ?? 0
    const row = this.#db.prepare(
      'SELECT COUNT(*) AS cnt FROM cognition_buffer WHERE group_id = ? AND id > ?'
    ).get(groupId, lastId) as { cnt: number }
    return row.cnt
  }

  latestMessageObservedAtMs (groupId: string): number | null {
    if (this.#closed) return null
    const row = this.#db.prepare(
      'SELECT MAX(observed_at_ms) AS max_ts FROM cognition_buffer WHERE group_id = ?'
    ).get(groupId) as { max_ts: number | null }
    return typeof row.max_ts === 'number' ? row.max_ts : null
  }

  listGroupsWithBuffer (minNewMessages: number): readonly string[] {
    if (this.#closed) return Object.freeze([])
    const rows = this.#db.prepare(`
      SELECT b.group_id
      FROM cognition_buffer b
      LEFT JOIN cognition_digest_state s ON s.group_id = b.group_id
      WHERE b.id > COALESCE(s.last_digested_message_id, 0)
      GROUP BY b.group_id
      HAVING COUNT(*) >= ?
      ORDER BY COUNT(*) DESC
      LIMIT 64
    `).all(minNewMessages) as Array<{ group_id: string }>
    return Object.freeze(rows.map(r => r.group_id))
  }

  takeBufferedMessages (groupId: string, limit: number): readonly BufferedGroupMessage[] {
    if (this.#closed) return Object.freeze([])
    const rows = this.#db.prepare(
      'SELECT id, group_id, user_id, speaker_name, text, observed_at_ms FROM cognition_buffer WHERE group_id = ? ORDER BY id ASC LIMIT ?'
    ).all(groupId, limit) as Array<{
      id: number
      group_id: string
      user_id: string
      speaker_name: string
      text: string
      observed_at_ms: number
    }>
    return Object.freeze(rows.map(r => Object.freeze({
      id: r.id,
      groupId: r.group_id,
      userId: r.user_id,
      speakerName: r.speaker_name,
      text: r.text,
      observedAtMs: r.observed_at_ms
    })))
  }

  takeDigestWindow (
    groupId: string,
    lastDigestedId: number,
    overlapCount: number,
    pendingLimit: number
  ): Readonly<{
    readonly contextMessages: readonly BufferedGroupMessage[]
    readonly pendingMessages: readonly BufferedGroupMessage[]
  }> {
    if (this.#closed) {
      return Object.freeze({
        contextMessages: Object.freeze([]),
        pendingMessages: Object.freeze([])
      })
    }
    type BufferRow = {
      id: number
      group_id: string
      user_id: string
      speaker_name: string
      text: string
      observed_at_ms: number
    }
    const mapRow = (r: BufferRow): BufferedGroupMessage => Object.freeze({
      id: r.id,
      groupId: r.group_id,
      userId: r.user_id,
      speakerName: r.speaker_name,
      text: r.text,
      observedAtMs: r.observed_at_ms
    })
    const contextRows = overlapCount > 0 && lastDigestedId > 0
      ? (this.#db.prepare(
          'SELECT id, group_id, user_id, speaker_name, text, observed_at_ms FROM cognition_buffer WHERE group_id = ? AND id <= ? ORDER BY id DESC LIMIT ?'
        ).all(groupId, lastDigestedId, overlapCount) as BufferRow[]).reverse()
      : []
    const pendingRows = pendingLimit > 0
      ? this.#db.prepare(
          'SELECT id, group_id, user_id, speaker_name, text, observed_at_ms FROM cognition_buffer WHERE group_id = ? AND id > ? ORDER BY id ASC LIMIT ?'
        ).all(groupId, lastDigestedId, pendingLimit) as BufferRow[]
      : []
    return Object.freeze({
      contextMessages: Object.freeze(contextRows.map(mapRow)),
      pendingMessages: Object.freeze(pendingRows.map(mapRow))
    })
  }

  pruneKeepingOverlap (groupId: string, maxDigestedId: number, overlapCount: number): void {
    if (this.#closed) return
    if (overlapCount <= 0) {
      this.#db.prepare('DELETE FROM cognition_buffer WHERE group_id = ? AND id <= ?').run(groupId, maxDigestedId)
      return
    }
    const keepRows = this.#db.prepare(
      'SELECT id FROM cognition_buffer WHERE group_id = ? AND id <= ? ORDER BY id DESC LIMIT ?'
    ).all(groupId, maxDigestedId, overlapCount) as Array<{ id: number }>
    if (keepRows.length === 0) return
    const minKeepId = keepRows.at(-1)!.id
    this.#db.prepare('DELETE FROM cognition_buffer WHERE group_id = ? AND id < ?').run(groupId, minKeepId)
  }

  getGroupProfile (groupId: string): GroupProfileRecord | null {
    if (this.#closed) return null
    const row = this.#db.prepare(
      'SELECT group_id, summary, culture, topics, style_notes, updated_at_ms, digested_messages FROM group_profiles WHERE group_id = ?'
    ).get(groupId) as {
      group_id: string
      summary: string
      culture: string
      topics: string
      style_notes: string
      updated_at_ms: number
      digested_messages: number
    } | undefined
    if (row === undefined) return null
    return Object.freeze({
      groupId: row.group_id,
      summary: row.summary,
      culture: row.culture,
      topics: row.topics,
      styleNotes: row.style_notes ?? '',
      updatedAtMs: row.updated_at_ms,
      digestedMessages: row.digested_messages
    })
  }

  upsertGroupProfile (input: Readonly<{
    readonly groupId: string
    readonly summary: string
    readonly culture: string
    readonly topics: string
    readonly styleNotes?: string
    readonly updatedAtMs: number
    readonly addedMessages: number
  }>): GroupProfileRecord {
    const existing = this.getGroupProfile(input.groupId)
    const styleNotes = input.styleNotes ?? existing?.styleNotes ?? ''
    const digestedMessages = (existing?.digestedMessages ?? 0) + Math.max(0, input.addedMessages)
    this.#db.prepare(`
      INSERT INTO group_profiles(group_id, summary, culture, topics, style_notes, updated_at_ms, digested_messages)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(group_id) DO UPDATE SET
        summary = excluded.summary,
        culture = excluded.culture,
        topics = excluded.topics,
        style_notes = excluded.style_notes,
        updated_at_ms = excluded.updated_at_ms,
        digested_messages = excluded.digested_messages
    `).run(input.groupId, input.summary, input.culture, input.topics, styleNotes, input.updatedAtMs, digestedMessages)
    return Object.freeze({
      groupId: input.groupId,
      summary: input.summary,
      culture: input.culture,
      topics: input.topics,
      styleNotes,
      updatedAtMs: input.updatedAtMs,
      digestedMessages
    })
  }

  getMemberProfile (groupId: string, userId: string): MemberProfileRecord | null {
    if (this.#closed) return null
    const row = this.#db.prepare(
      'SELECT group_id, user_id, display_name, summary, updated_at_ms FROM member_profiles WHERE group_id = ? AND user_id = ?'
    ).get(groupId, userId) as {
      group_id: string
      user_id: string
      display_name: string
      summary: string
      updated_at_ms: number
    } | undefined
    if (row === undefined) return null
    return Object.freeze({
      groupId: row.group_id,
      userId: row.user_id,
      displayName: row.display_name,
      summary: row.summary,
      updatedAtMs: row.updated_at_ms
    })
  }

  listMemberProfiles (groupId: string, limit = 30): readonly MemberProfileRecord[] {
    if (this.#closed) return Object.freeze([])
    const rows = this.#db.prepare(
      'SELECT group_id, user_id, display_name, summary, updated_at_ms FROM member_profiles WHERE group_id = ? ORDER BY updated_at_ms DESC, LENGTH(summary) DESC LIMIT ?'
    ).all(groupId, limit) as Array<{
      group_id: string
      user_id: string
      display_name: string
      summary: string
      updated_at_ms: number
    }>
    return Object.freeze(rows.map(r => Object.freeze({
      groupId: r.group_id,
      userId: r.user_id,
      displayName: r.display_name,
      summary: r.summary,
      updatedAtMs: r.updated_at_ms
    })))
  }

  listMemberDisplayNames (groupId: string): ReadonlyMap<string, string> {
    const map = new Map<string, string>()
    if (this.#closed) return map
    const rows = this.#db.prepare(
      'SELECT user_id, display_name FROM member_profiles WHERE group_id = ?'
    ).all(groupId) as Array<{ user_id: string; display_name: string }>
    for (const r of rows) {
      const name = typeof r.display_name === 'string' ? r.display_name.trim() : ''
      if (name !== '' && name !== '群友') map.set(r.user_id, name)
    }
    return map
  }

  upsertMemberProfile (input: Readonly<{
    readonly groupId: string
    readonly userId: string
    readonly displayName: string
    readonly summary: string
    readonly updatedAtMs: number
  }>): MemberProfileRecord {
    this.#db.prepare(`
      INSERT INTO member_profiles(group_id, user_id, display_name, summary, updated_at_ms)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(group_id, user_id) DO UPDATE SET
        display_name = excluded.display_name,
        summary = excluded.summary,
        updated_at_ms = excluded.updated_at_ms
    `).run(input.groupId, input.userId, input.displayName, input.summary, input.updatedAtMs)
    return Object.freeze({
      groupId: input.groupId,
      userId: input.userId,
      displayName: input.displayName,
      summary: input.summary,
      updatedAtMs: input.updatedAtMs
    })
  }

  saveExplicitNote (input: Readonly<{
    readonly scopeKind: ExplicitNoteScope
    readonly groupId: string
    readonly userId: string
    readonly content: string
    readonly maxNotes: number
    readonly nowMs: number
    readonly category?: string
    readonly source?: string
    readonly expiresAtMs?: number | null
  }>): { readonly record: ExplicitNoteRecord; readonly deduplicated: boolean } {
    const scopeGroupId = input.scopeKind === 'group' ? input.groupId : ''
    const scopeUserId = input.scopeKind === 'personal' ? input.userId : ''
    const category = input.category ?? ''
    const source = input.source ?? 'explicit'
    const expiresAtMs = input.expiresAtMs ?? null
    const existing = this.listExplicitNotes({
      scopeKind: input.scopeKind,
      groupId: scopeGroupId,
      userId: scopeUserId,
      limit: input.maxNotes + 10
    })
    const key = normalizeNoteKey(input.content)
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const expiredRows = this.#db.prepare(
        'SELECT id FROM explicit_notes WHERE scope_kind = ? AND group_id = ? AND user_id = ? AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?'
      ).all(input.scopeKind, scopeGroupId, scopeUserId, input.nowMs) as Array<{ id: number }>
      for (const row of expiredRows) {
        this.#db.prepare('DELETE FROM explicit_notes WHERE id = ?').run(row.id)
        this.#db.prepare('DELETE FROM explicit_notes_fts WHERE rowid = ?').run(row.id)
      }
      const match = existing.find(item => normalizeNoteKey(item.content) === key &&
        (item.expiresAtMs === null || item.expiresAtMs === undefined || item.expiresAtMs > input.nowMs))
      if (match !== undefined) {
        this.#db.prepare(
          'UPDATE explicit_notes SET content = ?, category = ?, source = ?, expires_at_ms = ?, updated_at_ms = ? WHERE id = ?'
        ).run(input.content, category, source, expiresAtMs, input.nowMs, match.id)
        this.#db.prepare('DELETE FROM explicit_notes_fts WHERE rowid = ?').run(match.id)
        this.#db.prepare('INSERT INTO explicit_notes_fts(rowid, content) VALUES (?, ?)').run(match.id, input.content)
        this.#db.exec('COMMIT')
        return Object.freeze({
          record: Object.freeze({
            ...match,
            content: input.content,
            category,
            source,
            expiresAtMs,
            updatedAtMs: input.nowMs
          }),
          deduplicated: true
        })
      }

      const res = this.#db.prepare(
        `INSERT INTO explicit_notes(
          scope_kind, group_id, user_id, content, created_at_ms, updated_at_ms,
          category, source, expires_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(input.scopeKind, scopeGroupId, scopeUserId, input.content, input.nowMs, input.nowMs, category, source, expiresAtMs)
      const id = Number(res.lastInsertRowid)
      this.#db.prepare('INSERT INTO explicit_notes_fts(rowid, content) VALUES (?, ?)').run(id, input.content)

      if (existing.length + 1 > input.maxNotes) {
        const excess = existing.length + 1 - input.maxNotes
        const toRemove = this.#db.prepare(
          'SELECT id FROM explicit_notes WHERE scope_kind = ? AND group_id = ? AND user_id = ? ORDER BY updated_at_ms ASC LIMIT ?'
        ).all(input.scopeKind, scopeGroupId, scopeUserId, excess) as Array<{ id: number }>
        for (const row of toRemove) {
          this.#db.prepare('DELETE FROM explicit_notes WHERE id = ?').run(row.id)
          this.#db.prepare('DELETE FROM explicit_notes_fts WHERE rowid = ?').run(row.id)
        }
      }
      this.#db.exec('COMMIT')

      return Object.freeze({
        record: Object.freeze({
          id,
          scopeKind: input.scopeKind,
          groupId: scopeGroupId,
          userId: scopeUserId,
          content: input.content,
          createdAtMs: input.nowMs,
          updatedAtMs: input.nowMs,
          category,
          source,
          expiresAtMs
        }),
        deduplicated: false
      })
    } catch (error) {
      try { this.#db.exec('ROLLBACK') } catch { /* rollback best effort */ }
      throw error
    }
  }

  runInTransaction<T> (fn: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.#db.exec('COMMIT')
      return value
    } catch (error) {
      try { this.#db.exec('ROLLBACK') } catch { /* rollback best effort */ }
      throw error
    }
  }

  getMeta (key: string): string | null {
    if (this.#closed) return null
    const row = this.#db.prepare('SELECT value FROM cognition_meta WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value ?? null
  }

  setMeta (key: string, value: string, nowMs: number): void {
    if (this.#closed) return
    this.#db.prepare(`
      INSERT INTO cognition_meta(key, value, updated_at_ms)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms
    `).run(key, value, nowMs)
  }

  getMemoryPreference (scopeKind: MemoryPreferenceScope, scopeId: string): MemoryPreferenceRecord | null {
    if (this.#closed) return null
    const row = this.#db.prepare(
      'SELECT scope_kind, scope_id, enabled, mode, updated_at_ms FROM memory_preferences WHERE scope_kind = ? AND scope_id = ?'
    ).get(scopeKind, scopeId) as {
      scope_kind: MemoryPreferenceScope
      scope_id: string
      enabled: number
      mode: MemoryPreferenceMode
      updated_at_ms: number
    } | undefined
    if (row === undefined) return null
    return Object.freeze({
      scopeKind: row.scope_kind,
      scopeId: row.scope_id,
      enabled: row.enabled === 1,
      mode: row.mode,
      updatedAtMs: row.updated_at_ms
    })
  }

  setMemoryPreference (input: Readonly<{
    readonly scopeKind: MemoryPreferenceScope
    readonly scopeId: string
    readonly enabled: boolean
    readonly mode: MemoryPreferenceMode
    readonly updatedAtMs: number
  }>): MemoryPreferenceRecord {
    if (this.#closed) {
      return Object.freeze({ ...input })
    }
    this.#db.prepare(`
      INSERT INTO memory_preferences(scope_kind, scope_id, enabled, mode, updated_at_ms)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(scope_kind, scope_id) DO UPDATE SET
        enabled = excluded.enabled,
        mode = excluded.mode,
        updated_at_ms = excluded.updated_at_ms
    `).run(input.scopeKind, input.scopeId, input.enabled ? 1 : 0, input.mode, input.updatedAtMs)
    return Object.freeze({
      scopeKind: input.scopeKind,
      scopeId: input.scopeId,
      enabled: input.enabled,
      mode: input.mode,
      updatedAtMs: input.updatedAtMs
    })
  }

  listMemoryPreferences (scopeKind?: MemoryPreferenceScope): readonly MemoryPreferenceRecord[] {
    if (this.#closed) return Object.freeze([])
    const rows = (scopeKind === undefined
      ? this.#db.prepare(
          'SELECT scope_kind, scope_id, enabled, mode, updated_at_ms FROM memory_preferences ORDER BY scope_kind, scope_id'
        ).all()
      : this.#db.prepare(
          'SELECT scope_kind, scope_id, enabled, mode, updated_at_ms FROM memory_preferences WHERE scope_kind = ? ORDER BY scope_id'
        ).all(scopeKind)) as Array<{
      scope_kind: MemoryPreferenceScope
      scope_id: string
      enabled: number
      mode: MemoryPreferenceMode
      updated_at_ms: number
    }>
    return Object.freeze(rows.map(row => Object.freeze({
      scopeKind: row.scope_kind,
      scopeId: row.scope_id,
      enabled: row.enabled === 1,
      mode: row.mode,
      updatedAtMs: row.updated_at_ms
    })))
  }

  importLegacyNote (input: Readonly<{
    readonly scopeKind: ExplicitNoteScope
    readonly groupId: string
    readonly userId: string
    readonly content: string
    readonly category: string
    readonly source: string
    readonly createdAtMs: number
    readonly updatedAtMs: number
    readonly expiresAtMs: number | null
    readonly legacyKey: string
  }>): boolean {
    if (this.#closed) return false
    const scopeGroupId = input.scopeKind === 'group' ? input.groupId : ''
    const scopeUserId = input.scopeKind === 'personal' ? input.userId : ''
    const res = this.#db.prepare(`
      INSERT OR IGNORE INTO explicit_notes(
        scope_kind, group_id, user_id, content, created_at_ms, updated_at_ms,
        category, source, expires_at_ms, legacy_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.scopeKind,
      scopeGroupId,
      scopeUserId,
      input.content,
      input.createdAtMs,
      input.updatedAtMs,
      input.category,
      input.source,
      input.expiresAtMs,
      input.legacyKey
    )
    if (res.changes > 0) {
      const id = Number(res.lastInsertRowid)
      this.#db.prepare('INSERT INTO explicit_notes_fts(rowid, content) VALUES (?, ?)').run(id, input.content)
      return true
    }
    return false
  }

  listExplicitNotes (input: Readonly<{
    readonly scopeKind: ExplicitNoteScope
    readonly groupId: string
    readonly userId: string
    readonly limit?: number
    readonly offset?: number
    readonly nowMs?: number
    readonly category?: string
  }>): readonly ExplicitNoteRecord[] {
    if (this.#closed) return Object.freeze([])
    const scopeGroupId = input.scopeKind === 'group' ? input.groupId : ''
    const scopeUserId = input.scopeKind === 'personal' ? input.userId : ''
    const limit = input.limit ?? 20
    const offset = Math.max(0, input.offset ?? 0)
    const clauses = ['scope_kind = ?', 'group_id = ?', 'user_id = ?']
    const params: Array<string | number> = [input.scopeKind, scopeGroupId, scopeUserId]
    if (input.nowMs !== undefined) {
      clauses.push('(expires_at_ms IS NULL OR expires_at_ms > ?)')
      params.push(input.nowMs)
    }
    if (input.category !== undefined) {
      clauses.push('category = ?')
      params.push(input.category)
    }
    params.push(limit, offset)
    const rows = this.#db.prepare(
      `SELECT id, scope_kind, group_id, user_id, content, created_at_ms, updated_at_ms, category, source, expires_at_ms
       FROM explicit_notes
       WHERE ${clauses.join(' AND ')}
       ORDER BY updated_at_ms DESC, id DESC
       LIMIT ? OFFSET ?`
    ).all(...params) as Array<{
      id: number
      scope_kind: ExplicitNoteScope
      group_id: string
      user_id: string
      content: string
      created_at_ms: number
      updated_at_ms: number
      category: string
      source: string
      expires_at_ms: number | null
    }>
    return Object.freeze(rows.map(r => Object.freeze({
      id: r.id,
      scopeKind: r.scope_kind,
      groupId: r.group_id,
      userId: r.user_id,
      content: r.content,
      createdAtMs: r.created_at_ms,
      updatedAtMs: r.updated_at_ms,
      category: r.category,
      source: r.source,
      expiresAtMs: r.expires_at_ms
    })))
  }

  getExplicitNote (
    id: number,
    scopeKind: ExplicitNoteScope,
    groupId: string,
    userId: string
  ): ExplicitNoteRecord | null {
    if (this.#closed) return null
    const scopeGroupId = scopeKind === 'group' ? groupId : ''
    const scopeUserId = scopeKind === 'personal' ? userId : ''
    const r = this.#db.prepare(
      `SELECT id, scope_kind, group_id, user_id, content, created_at_ms, updated_at_ms, category, source, expires_at_ms
       FROM explicit_notes
       WHERE id = ? AND scope_kind = ? AND group_id = ? AND user_id = ?`
    ).get(id, scopeKind, scopeGroupId, scopeUserId) as {
      id: number
      scope_kind: ExplicitNoteScope
      group_id: string
      user_id: string
      content: string
      created_at_ms: number
      updated_at_ms: number
      category: string
      source: string
      expires_at_ms: number | null
    } | undefined
    if (r === undefined) return null
    return Object.freeze({
      id: r.id,
      scopeKind: r.scope_kind,
      groupId: r.group_id,
      userId: r.user_id,
      content: r.content,
      createdAtMs: r.created_at_ms,
      updatedAtMs: r.updated_at_ms,
      category: r.category,
      source: r.source,
      expiresAtMs: r.expires_at_ms
    })
  }

  updateExplicitNoteContent (input: Readonly<{
    readonly id: number
    readonly scopeKind: ExplicitNoteScope
    readonly groupId: string
    readonly userId: string
    readonly content: string
    readonly nowMs: number
  }>): ExplicitNoteRecord | null {
    if (this.#closed) return null
    const scopeGroupId = input.scopeKind === 'group' ? input.groupId : ''
    const scopeUserId = input.scopeKind === 'personal' ? input.userId : ''
    return this.runInTransaction(() => {
      const res = this.#db.prepare(
        'UPDATE explicit_notes SET content = ?, updated_at_ms = ? WHERE id = ? AND scope_kind = ? AND group_id = ? AND user_id = ?'
      ).run(input.content, input.nowMs, input.id, input.scopeKind, scopeGroupId, scopeUserId)
      if (res.changes === 0) return null
      this.#db.prepare('DELETE FROM explicit_notes_fts WHERE rowid = ?').run(input.id)
      this.#db.prepare('INSERT INTO explicit_notes_fts(rowid, content) VALUES (?, ?)').run(input.id, input.content)
      return this.getExplicitNote(input.id, input.scopeKind, scopeGroupId, scopeUserId)
    })
  }

  renewExplicitNote (input: Readonly<{
    readonly id: number
    readonly scopeKind: ExplicitNoteScope
    readonly groupId: string
    readonly userId: string
    readonly expiresAtMs: number
    readonly nowMs: number
  }>): ExplicitNoteRecord | null {
    if (this.#closed) return null
    const scopeGroupId = input.scopeKind === 'group' ? input.groupId : ''
    const scopeUserId = input.scopeKind === 'personal' ? input.userId : ''
    const res = this.#db.prepare(
      'UPDATE explicit_notes SET expires_at_ms = ?, updated_at_ms = ? WHERE id = ? AND scope_kind = ? AND group_id = ? AND user_id = ?'
    ).run(input.expiresAtMs, input.nowMs, input.id, input.scopeKind, scopeGroupId, scopeUserId)
    if (res.changes === 0) return null
    return this.getExplicitNote(input.id, input.scopeKind, scopeGroupId, scopeUserId)
  }

  clearExplicitNotesByScope (scopeKind: ExplicitNoteScope, groupId: string, userId: string): number {
    if (this.#closed) return 0
    const scopeGroupId = scopeKind === 'group' ? groupId : ''
    const scopeUserId = scopeKind === 'personal' ? userId : ''
    return this.runInTransaction(() => {
      const noteIds = this.#db.prepare(
        'SELECT id FROM explicit_notes WHERE scope_kind = ? AND group_id = ? AND user_id = ?'
      ).all(scopeKind, scopeGroupId, scopeUserId) as Array<{ id: number }>
      for (const row of noteIds) {
        this.#db.prepare('DELETE FROM explicit_notes_fts WHERE rowid = ?').run(row.id)
      }
      this.#db.prepare(
        'DELETE FROM explicit_notes WHERE scope_kind = ? AND group_id = ? AND user_id = ?'
      ).run(scopeKind, scopeGroupId, scopeUserId)
      return noteIds.length
    })
  }

  searchExplicitNotes (input: Readonly<{
    readonly scopeKind: ExplicitNoteScope
    readonly groupId: string
    readonly userId: string
    readonly query: string
    readonly limit: number
    readonly nowMs?: number
  }>): readonly ExplicitNoteRecord[] {
    if (this.#closed || input.limit <= 0) return Object.freeze([])
    const scopeGroupId = input.scopeKind === 'group' ? input.groupId : ''
    const scopeUserId = input.scopeKind === 'personal' ? input.userId : ''
    const results: ExplicitNoteRecord[] = []
    const seen = new Set<number>()
    const expirySql = input.nowMs !== undefined ? ' AND (n.expires_at_ms IS NULL OR n.expires_at_ms > ?)' : ''

    const ftsQuery = buildFtsQuery(input.query)
    if (ftsQuery !== null) {
      try {
        const params: Array<string | number> = [ftsQuery, input.scopeKind, scopeGroupId, scopeUserId]
        if (input.nowMs !== undefined) params.push(input.nowMs)
        params.push(input.limit)
        const rows = this.#db.prepare(`
          SELECT n.id, n.scope_kind, n.group_id, n.user_id, n.content, n.created_at_ms, n.updated_at_ms,
                 n.category, n.source, n.expires_at_ms
          FROM explicit_notes_fts f
          JOIN explicit_notes n ON n.id = f.rowid
          WHERE explicit_notes_fts MATCH ?
            AND n.scope_kind = ? AND n.group_id = ? AND n.user_id = ?${expirySql}
          ORDER BY bm25(explicit_notes_fts) ASC, n.updated_at_ms DESC
          LIMIT ?
        `).all(...params) as Array<{
          id: number
          scope_kind: ExplicitNoteScope
          group_id: string
          user_id: string
          content: string
          created_at_ms: number
          updated_at_ms: number
          category: string
          source: string
          expires_at_ms: number | null
        }>
        for (const r of rows) {
          if (seen.has(r.id)) continue
          seen.add(r.id)
          results.push(Object.freeze({
            id: r.id,
            scopeKind: r.scope_kind,
            groupId: r.group_id,
            userId: r.user_id,
            content: r.content,
            createdAtMs: r.created_at_ms,
            updatedAtMs: r.updated_at_ms,
            category: r.category,
            source: r.source,
            expiresAtMs: r.expires_at_ms
          }))
        }
      } catch { /* fall back to substring/recent scan */ }
    }

    // CJK substring fallback + recent explicit notes (explicit notes are high-signal, user-requested)
    if (results.length < input.limit) {
      const all = this.listExplicitNotes({
        scopeKind: input.scopeKind,
        groupId: scopeGroupId,
        userId: scopeUserId,
        limit: 200,
        ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs })
      })
      const queryTerms = extractQueryTerms(input.query).filter(term => term.length >= 1)
      const scoredMatches = queryTerms.length > 0
        ? all
            .filter(item => !seen.has(item.id))
            .map(item => {
              const lower = item.content.toLowerCase()
              let hits = 0
              for (const term of queryTerms) {
                if (lower.includes(term)) hits += term.length >= 3 ? 2 : 1
              }
              return { item, hits }
            })
            .filter(entry => entry.hits > 0)
            .sort((a, b) => b.hits - a.hits || b.item.updatedAtMs - a.item.updatedAtMs)
            .map(entry => entry.item)
        : []
      for (const item of scoredMatches) {
        if (results.length >= input.limit) break
        seen.add(item.id)
        results.push(item)
      }
      // Include most recent explicit notes so user instructions like "以后叫我老王" are always remembered
      for (const item of all) {
        if (results.length >= input.limit) break
        if (seen.has(item.id)) continue
        seen.add(item.id)
        results.push(item)
      }
    }

    return Object.freeze(results)
  }

  deleteExplicitNote (id: number, scopeKind: ExplicitNoteScope, groupId: string, userId: string): boolean {
    if (this.#closed) return false
    const scopeGroupId = scopeKind === 'group' ? groupId : ''
    const scopeUserId = scopeKind === 'personal' ? userId : ''
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const res = this.#db.prepare(
        'DELETE FROM explicit_notes WHERE id = ? AND scope_kind = ? AND group_id = ? AND user_id = ?'
      ).run(id, scopeKind, scopeGroupId, scopeUserId)
      if (res.changes > 0) {
        this.#db.prepare('DELETE FROM explicit_notes_fts WHERE rowid = ?').run(id)
        this.#db.exec('COMMIT')
        return true
      }
      this.#db.exec('COMMIT')
      return false
    } catch (error) {
      try { this.#db.exec('ROLLBACK') } catch { /* rollback best effort */ }
      throw error
    }
  }

  deleteGroupData (groupId: string): void {
    if (this.#closed) return
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      this.#db.prepare('DELETE FROM cognition_buffer WHERE group_id = ?').run(groupId)
      this.#db.prepare('DELETE FROM group_profiles WHERE group_id = ?').run(groupId)
      this.#db.prepare('DELETE FROM member_profiles WHERE group_id = ?').run(groupId)
      this.#db.prepare('DELETE FROM cognition_digest_state WHERE group_id = ?').run(groupId)
      const noteIds = this.#db.prepare(
        "SELECT id FROM explicit_notes WHERE scope_kind = 'group' AND group_id = ?"
      ).all(groupId) as Array<{ id: number }>
      for (const row of noteIds) {
        this.#db.prepare('DELETE FROM explicit_notes_fts WHERE rowid = ?').run(row.id)
      }
      this.#db.prepare("DELETE FROM explicit_notes WHERE scope_kind = 'group' AND group_id = ?").run(groupId)
      this.#db.exec('COMMIT')
    } catch (error) {
      try { this.#db.exec('ROLLBACK') } catch { /* rollback best effort */ }
      throw error
    }
  }

  deleteAllUserData (userId: string): void {
    if (this.#closed) return
    const privateKey = `private:${userId}`
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      this.#db.prepare('DELETE FROM cognition_buffer WHERE user_id = ? OR group_id = ?').run(userId, privateKey)
      this.#db.prepare('DELETE FROM cognition_digest_state WHERE group_id = ?').run(privateKey)
      this.#db.prepare('DELETE FROM member_profiles WHERE user_id = ?').run(userId)
      const noteIds = this.#db.prepare(
        "SELECT id FROM explicit_notes WHERE scope_kind = 'personal' AND user_id = ?"
      ).all(userId) as Array<{ id: number }>
      for (const row of noteIds) {
        this.#db.prepare('DELETE FROM explicit_notes_fts WHERE rowid = ?').run(row.id)
      }
      this.#db.prepare("DELETE FROM explicit_notes WHERE scope_kind = 'personal' AND user_id = ?").run(userId)
      this.#db.exec('COMMIT')
    } catch (error) {
      try { this.#db.exec('ROLLBACK') } catch { /* rollback best effort */ }
      throw error
    }
  }

  getDigestState (groupId: string): DigestStateRecord | null {
    if (this.#closed) return null
    const row = this.#db.prepare(
      'SELECT group_id, last_digest_at_ms, last_digest_day, last_digested_message_id FROM cognition_digest_state WHERE group_id = ?'
    ).get(groupId) as {
      group_id: string
      last_digest_at_ms: number
      last_digest_day: string
      last_digested_message_id: number
    } | undefined
    if (row === undefined) return null
    return Object.freeze({
      groupId: row.group_id,
      lastDigestAtMs: row.last_digest_at_ms,
      lastDigestDay: row.last_digest_day,
      lastDigestedMessageId: row.last_digested_message_id
    })
  }

  markDigested (groupId: string, day: string, nowMs: number, lastDigestedMessageId: number): void {
    if (this.#closed) return
    this.#db.prepare(`
      INSERT INTO cognition_digest_state(group_id, last_digest_at_ms, last_digest_day, last_digested_message_id)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(group_id) DO UPDATE SET
        last_digest_at_ms = excluded.last_digest_at_ms,
        last_digest_day = excluded.last_digest_day,
        last_digested_message_id = excluded.last_digested_message_id
    `).run(groupId, nowMs, day, lastDigestedMessageId)
  }

  getGroupStats (groupId: string): CognitionGroupStats {
    if (this.#closed) {
      return Object.freeze({
        bufferedMessages: 0,
        hasGroupProfile: false,
        memberProfileCount: 0,
        groupNoteCount: 0,
        lastDigestAtMs: null,
        lastDigestDay: null
      })
    }
    const buffered = this.countNewBuffered(groupId)
    const gp = this.getGroupProfile(groupId)
    const mp = (this.#db.prepare('SELECT COUNT(*) AS cnt FROM member_profiles WHERE group_id = ?').get(groupId) as { cnt: number }).cnt
    const gn = (this.#db.prepare("SELECT COUNT(*) AS cnt FROM explicit_notes WHERE scope_kind = 'group' AND group_id = ?").get(groupId) as { cnt: number }).cnt
    const st = this.getDigestState(groupId)
    return Object.freeze({
      bufferedMessages: buffered,
      hasGroupProfile: gp !== null && (gp.summary !== '' || gp.culture !== '' || gp.topics !== '' || gp.styleNotes !== ''),
      memberProfileCount: mp,
      groupNoteCount: gn,
      lastDigestAtMs: st?.lastDigestAtMs ?? null,
      lastDigestDay: st?.lastDigestDay ?? null
    })
  }

  getGlobalStats (): Readonly<{
    readonly groupProfileCount: number
    readonly memberProfileCount: number
    readonly explicitNoteCount: number
    readonly preferenceCount: number
    readonly bufferedMessageCount: number
  }> {
    if (this.#closed) {
      return Object.freeze({
        groupProfileCount: 0,
        memberProfileCount: 0,
        explicitNoteCount: 0,
        preferenceCount: 0,
        bufferedMessageCount: 0
      })
    }
    const count = (table: string): number => (
      this.#db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt: number }
    ).cnt
    return Object.freeze({
      groupProfileCount: count('group_profiles'),
      memberProfileCount: count('member_profiles'),
      explicitNoteCount: count('explicit_notes'),
      preferenceCount: count('memory_preferences'),
      bufferedMessageCount: count('cognition_buffer')
    })
  }
}
