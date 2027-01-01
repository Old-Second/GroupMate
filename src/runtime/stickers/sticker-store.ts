import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { checkpointRuntimeSqlite, configureRuntimeSqlite } from '../sqlite-runtime-pragma.js'
import { safeClipCodePoints } from '../common-text-helpers.js'
import type { StickerPoolScope } from './sticker-config.js'
import {
  DEFAULT_MAX_DHASH_DISTANCE,
  arePerceptuallyDuplicate,
  hammingDistanceHex256,
  isUsableDHash256
} from './sticker-perceptual-hash.js'

export type StickerStatus = 'pending' | 'queued' | 'ready' | 'blocked' | 'tag_failed'

export interface StickerRecord {
  readonly id: number
  readonly sha256: string
  readonly ext: string
  readonly mimeType: string
  readonly byteSize: number
  readonly status: StickerStatus
  readonly sightingCount: number
  readonly useCount: number
  readonly summary: string
  readonly textInImage: string
  readonly emotions: readonly string[]
  readonly usageHint: string
  readonly safetyReason: string
  readonly lastSourceUrl: string
  readonly firstSeenAtMs: number
  readonly lastSeenAtMs: number
  readonly taggedAtMs: number | null
  readonly lastUsedAtMs: number | null
  readonly tagAttempts: number
  readonly dhash: string
  readonly imgWidth: number
  readonly imgHeight: number
}

export interface StickerSearchHit {
  readonly id: number
  readonly summary: string
  readonly textInImage: string
  readonly emotions: readonly string[]
  readonly usageHint: string
  readonly inCurrentGroup: boolean
  readonly sightingCount: number
  readonly useCount: number
  readonly score: number
}

export interface StickerSightingInput {
  readonly sha256: string
  readonly ext: string
  readonly mimeType: string
  readonly byteSize: number
  readonly groupId: string
  readonly sourceUrl: string
  readonly minSightings: number
  readonly nowMs: number
  readonly dhash?: string
  readonly imgWidth?: number
  readonly imgHeight?: number
}

export interface StickerSightingResult {
  readonly id: number
  readonly created: boolean
  readonly status: StickerStatus
  readonly sightingCount: number
  readonly newlyQueued: boolean
}

export interface StickerTagUpdate {
  readonly safe: boolean
  readonly summary: string
  readonly textInImage: string
  readonly emotions: readonly string[]
  readonly usageHint: string
  readonly safetyReason: string
}

export interface StickerStats {
  readonly groupEnabled: boolean
  readonly totalCount: number
  readonly readyCount: number
  readonly pendingCount: number
  readonly queuedCount: number
  readonly blockedCount: number
  readonly tagFailedCount: number
  readonly groupSightingCount: number
  readonly groupBlockedCount: number
  readonly totalBytes: number
  readonly taggedToday: number
  readonly sentTodayInGroup: number
}

export interface StickerSendQuotaStatus {
  readonly allowed: boolean
  readonly reason?: 'cooldown' | 'daily_limit'
  readonly retryAfterSeconds?: number
  readonly sentToday: number
}

export const STICKER_SQLITE_APPLICATION_ID = 0x474d5354
const SCHEMA_VERSION = 2

const SCHEMA_STATEMENTS = [
  `CREATE TABLE stickers(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sha256 TEXT NOT NULL UNIQUE CHECK(length(sha256) = 64),
    ext TEXT NOT NULL CHECK(length(ext) BETWEEN 1 AND 8),
    mime_type TEXT NOT NULL CHECK(length(mime_type) BETWEEN 1 AND 64),
    byte_size INTEGER NOT NULL CHECK(byte_size > 0),
    status TEXT NOT NULL CHECK(status IN ('pending', 'queued', 'ready', 'blocked', 'tag_failed')),
    sighting_count INTEGER NOT NULL CHECK(sighting_count >= 1),
    use_count INTEGER NOT NULL DEFAULT 0 CHECK(use_count >= 0),
    summary TEXT NOT NULL DEFAULT '',
    text_in_image TEXT NOT NULL DEFAULT '',
    emotions_json TEXT NOT NULL DEFAULT '[]',
    usage_hint TEXT NOT NULL DEFAULT '',
    safety_reason TEXT NOT NULL DEFAULT '',
    last_source_url TEXT NOT NULL DEFAULT '',
    first_seen_at_ms INTEGER NOT NULL CHECK(first_seen_at_ms >= 0),
    last_seen_at_ms INTEGER NOT NULL CHECK(last_seen_at_ms >= 0),
    tagged_at_ms INTEGER,
    last_used_at_ms INTEGER,
    tag_attempts INTEGER NOT NULL DEFAULT 0 CHECK(tag_attempts >= 0),
    dhash TEXT NOT NULL DEFAULT '',
    img_width INTEGER NOT NULL DEFAULT 0 CHECK(img_width >= 0),
    img_height INTEGER NOT NULL DEFAULT 0 CHECK(img_height >= 0)
  ) STRICT`,
  'CREATE INDEX idx_stickers_status_sighting ON stickers(status, sighting_count DESC, last_seen_at_ms DESC)',
  'CREATE INDEX idx_stickers_lru ON stickers(status, last_used_at_ms ASC, sighting_count ASC, last_seen_at_ms ASC)',
  "CREATE INDEX idx_stickers_dhash ON stickers(dhash) WHERE dhash != ''",
  `CREATE TABLE sticker_sha_aliases(
    sha256 TEXT PRIMARY KEY CHECK(length(sha256) = 64),
    sticker_id INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0)
  ) STRICT, WITHOUT ROWID`,
  'CREATE INDEX idx_sticker_sha_aliases_sticker ON sticker_sha_aliases(sticker_id)',
  `CREATE VIRTUAL TABLE stickers_fts USING fts5(
    summary,
    text_in_image,
    emotions,
    usage_hint,
    tokenize='trigram'
  )`,
  `CREATE TABLE sticker_group_sightings(
    sticker_id INTEGER NOT NULL,
    group_id TEXT NOT NULL CHECK(length(group_id) BETWEEN 1 AND 64),
    count INTEGER NOT NULL CHECK(count >= 1),
    last_seen_at_ms INTEGER NOT NULL CHECK(last_seen_at_ms >= 0),
    PRIMARY KEY(sticker_id, group_id)
  ) STRICT, WITHOUT ROWID`,
  'CREATE INDEX idx_sticker_group_sightings_group ON sticker_group_sightings(group_id, sticker_id)',
  `CREATE TABLE sticker_group_policies(
    group_id TEXT PRIMARY KEY CHECK(length(group_id) BETWEEN 1 AND 64),
    state TEXT NOT NULL CHECK(state IN ('enabled', 'disabled')),
    updated_by_hash TEXT NOT NULL CHECK(length(updated_by_hash) = 64),
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE sticker_group_blocks(
    group_id TEXT NOT NULL CHECK(length(group_id) BETWEEN 1 AND 64),
    sticker_id INTEGER NOT NULL,
    blocked_at_ms INTEGER NOT NULL CHECK(blocked_at_ms >= 0),
    PRIMARY KEY(group_id, sticker_id)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE sticker_send_events(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT NOT NULL CHECK(length(group_id) BETWEEN 1 AND 64),
    sticker_id INTEGER NOT NULL,
    sent_at_ms INTEGER NOT NULL CHECK(sent_at_ms >= 0)
  ) STRICT`,
  'CREATE INDEX idx_sticker_send_events_group_time ON sticker_send_events(group_id, sent_at_ms DESC)',
  `CREATE TABLE sticker_tag_usage(
    day_key TEXT PRIMARY KEY CHECK(length(day_key) = 10),
    tagged_count INTEGER NOT NULL CHECK(tagged_count >= 0)
  ) STRICT, WITHOUT ROWID`
] as const

export function dayKeyForMs (nowMs: number): string {
  // Use UTC+8 (Asia/Shanghai) natural day boundary to match GroupMate's billing/quota convention.
  const shanghaiMs = nowMs + 8 * 60 * 60 * 1000
  const d = new Date(shanghaiMs)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function dayStartMs (nowMs: number): number {
  const offset = 8 * 60 * 60 * 1000
  const localDay = Math.floor((nowMs + offset) / 86_400_000)
  return localDay * 86_400_000 - offset
}

function pragmaInt (db: DatabaseSync, name: string): number {
  const row = db.prepare(`PRAGMA ${name}`).get()
  const val = row === undefined ? undefined : Object.values(row)[0]
  if (typeof val !== 'number' || !Number.isSafeInteger(val)) {
    throw new TypeError(`sticker store pragma ${name} is invalid`)
  }
  return val
}

function parseEmotions (raw: unknown): readonly string[] {
  if (typeof raw !== 'string') return Object.freeze([])
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return Object.freeze([])
    return Object.freeze(parsed.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map(v => v.trim()))
  } catch {
    return Object.freeze([])
  }
}

function rowToRecord (row: Record<string, unknown>): StickerRecord {
  return Object.freeze({
    id: Number(row.id),
    sha256: String(row.sha256),
    ext: String(row.ext),
    mimeType: String(row.mime_type),
    byteSize: Number(row.byte_size),
    status: String(row.status) as StickerStatus,
    sightingCount: Number(row.sighting_count),
    useCount: Number(row.use_count),
    summary: String(row.summary ?? ''),
    textInImage: String(row.text_in_image ?? ''),
    emotions: parseEmotions(row.emotions_json),
    usageHint: String(row.usage_hint ?? ''),
    safetyReason: String(row.safety_reason ?? ''),
    lastSourceUrl: String(row.last_source_url ?? ''),
    firstSeenAtMs: Number(row.first_seen_at_ms),
    lastSeenAtMs: Number(row.last_seen_at_ms),
    taggedAtMs: row.tagged_at_ms === null || row.tagged_at_ms === undefined ? null : Number(row.tagged_at_ms),
    lastUsedAtMs: row.last_used_at_ms === null || row.last_used_at_ms === undefined ? null : Number(row.last_used_at_ms),
    tagAttempts: Number(row.tag_attempts ?? 0),
    dhash: String(row.dhash ?? ''),
    imgWidth: Number(row.img_width ?? 0),
    imgHeight: Number(row.img_height ?? 0)
  })
}

function escapeLikePattern (term: string): string {
  return term.replace(/[\\%_]/gu, ch => `\\${ch}`)
}

function pushTermsFromText (target: Set<string>, text: string, cap: number): void {
  const normalized = text.trim().toLowerCase()
  if (!normalized) return
  const rawTerms = normalized.split(/[\s,，、/|;；]+/u).map(s => s.trim()).filter(Boolean)
  for (const tok of rawTerms) {
    const clean = tok.replace(/["'()*:^~]/gu, '')
    if (!clean) continue
    target.add(clean)
    if (target.size >= cap) return
    // Add CJK 2-grams so Chinese phrases match reliably even without spaces
    if (/[\u4e00-\u9fff]/u.test(clean) && clean.length >= 2) {
      for (let i = 0; i <= clean.length - 2; i++) {
        target.add(clean.slice(i, i + 2))
        if (target.size >= cap) return
      }
    }
  }
}

function extractSearchTerms (query: string, emotion: string): readonly string[] {
  const emotionTerms = new Set<string>()
  const queryTerms = new Set<string>()
  // Always extract emotion tokens first so a long query cannot crowd out emotion matching.
  pushTermsFromText(emotionTerms, emotion, 6)
  pushTermsFromText(queryTerms, query, 10)
  const merged: string[] = []
  for (const term of emotionTerms) {
    if (!merged.includes(term)) merged.push(term)
  }
  for (const term of queryTerms) {
    if (!merged.includes(term)) merged.push(term)
    if (merged.length >= 16) break
  }
  return merged
}

function buildFtsQuery (terms: readonly string[]): string {
  const safe = terms
    .map(t => t.replace(/"/g, '').trim())
    .filter(t => t.length >= 3)
  if (safe.length === 0) return ''
  return safe.map(t => `"${t}"`).join(' OR ')
}

function removeBlobIfExists (blobDir: string, sha256: string, ext: string): void {
  const filePath = path.join(blobDir, `${sha256}.${ext}`)
  try {
    if (existsSync(filePath)) unlinkSync(filePath)
  } catch { /* best-effort cleanup */ }
}

export class StickerStore {
  readonly #db: DatabaseSync
  readonly #blobDir: string

  constructor (dbPath: string, blobDir: string) {
    this.#blobDir = blobDir
    mkdirSync(path.dirname(dbPath), { recursive: true })
    mkdirSync(blobDir, { recursive: true })
    this.#db = new DatabaseSync(dbPath)
    try {
      chmodSync(dbPath, 0o600)
      configureRuntimeSqlite(this.#db)
      const appId = pragmaInt(this.#db, 'application_id')
      const userVer = pragmaInt(this.#db, 'user_version')
      const objRow = this.#db.prepare(
        "SELECT count(*) AS n FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'"
      ).get()
      const objects = Number(objRow?.n ?? 0)
      if (appId === 0 && userVer === 0 && objects === 0) {
        this.#db.exec('BEGIN IMMEDIATE')
        try {
          for (const stmt of SCHEMA_STATEMENTS) {
            this.#db.exec(stmt)
          }
          this.#db.exec(`PRAGMA application_id = ${STICKER_SQLITE_APPLICATION_ID}`)
          this.#db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
          this.#db.exec('COMMIT')
        } catch (err) {
          try { this.#db.exec('ROLLBACK') } catch { /* ignore rollback error when transaction is already closed */ }
          throw err
        }
      } else if (appId === STICKER_SQLITE_APPLICATION_ID && userVer === 1) {
        this.#migrateV1ToV2()
        this.#ensureTrigramFts()
      } else if (appId !== STICKER_SQLITE_APPLICATION_ID || userVer !== SCHEMA_VERSION) {
        throw new TypeError('sticker sqlite store schema mismatch')
      } else {
        this.#ensureTrigramFts()
      }
    } catch (err) {
      this.#db.close()
      throw err
    }
  }

  #migrateV1ToV2 (): void {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const cols = this.#db.prepare('PRAGMA table_info(stickers)').all() as Array<{ name?: string }>
      const colNames = new Set(cols.map(c => String(c.name ?? '')))
      if (!colNames.has('dhash')) {
        this.#db.exec("ALTER TABLE stickers ADD COLUMN dhash TEXT NOT NULL DEFAULT ''")
      }
      if (!colNames.has('img_width')) {
        this.#db.exec('ALTER TABLE stickers ADD COLUMN img_width INTEGER NOT NULL DEFAULT 0 CHECK(img_width >= 0)')
      }
      if (!colNames.has('img_height')) {
        this.#db.exec('ALTER TABLE stickers ADD COLUMN img_height INTEGER NOT NULL DEFAULT 0 CHECK(img_height >= 0)')
      }
      this.#db.exec("CREATE INDEX IF NOT EXISTS idx_stickers_dhash ON stickers(dhash) WHERE dhash != ''")
      this.#db.exec(`CREATE TABLE IF NOT EXISTS sticker_sha_aliases(
        sha256 TEXT PRIMARY KEY CHECK(length(sha256) = 64),
        sticker_id INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0)
      ) STRICT, WITHOUT ROWID`)
      this.#db.exec('CREATE INDEX IF NOT EXISTS idx_sticker_sha_aliases_sticker ON sticker_sha_aliases(sticker_id)')
      this.#db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      this.#db.exec('COMMIT')
    } catch (err) {
      try { this.#db.exec('ROLLBACK') } catch { /* ignore rollback error when transaction is already closed */ }
      throw err
    }
  }

  #ensureTrigramFts (): void {
    const ftsRow = this.#db.prepare(
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'stickers_fts'"
    ).get() as { sql?: string } | undefined
    if (typeof ftsRow?.sql === 'string' && ftsRow.sql.includes('trigram')) return
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      this.#db.exec('DROP TABLE IF EXISTS stickers_fts')
      this.#db.exec(
        `CREATE VIRTUAL TABLE stickers_fts USING fts5(
          summary,
          text_in_image,
          emotions,
          usage_hint,
          tokenize='trigram'
        )`
      )
      const readyRows = this.#db.prepare(
        "SELECT id, summary, text_in_image, emotions_json, usage_hint FROM stickers WHERE status = 'ready'"
      ).all() as Array<{ id: number; summary: string; text_in_image: string; emotions_json: string; usage_hint: string }>
      const insert = this.#db.prepare(
        'INSERT INTO stickers_fts(rowid, summary, text_in_image, emotions, usage_hint) VALUES (?, ?, ?, ?, ?)'
      )
      for (const row of readyRows) {
        insert.run(row.id, row.summary, row.text_in_image, parseEmotions(row.emotions_json).join(' '), row.usage_hint)
      }
      this.#db.exec('COMMIT')
    } catch (err) {
      try { this.#db.exec('ROLLBACK') } catch { /* ignore rollback failure */ }
      throw err
    }
  }

  get blobDir (): string {
    return this.#blobDir
  }

  blobPathFor (record: Pick<StickerRecord, 'sha256' | 'ext'>): string {
    return path.join(this.#blobDir, `${record.sha256}.${record.ext}`)
  }

  close (): void {
    checkpointRuntimeSqlite(this.#db)
    this.#db.close()
  }

  isGroupEnabled (groupId: string): boolean {
    const row = this.#db.prepare(
      'SELECT state FROM sticker_group_policies WHERE group_id = ?'
    ).get(groupId)
    return row?.state !== 'disabled'
  }

  setGroupEnabled (groupId: string, enabled: boolean, actorRef: string, nowMs: number): boolean {
    const actorHash = createHash('sha256').update(actorRef).digest('hex')
    const state = enabled ? 'enabled' : 'disabled'
    const prev = this.isGroupEnabled(groupId)
    this.#db.prepare(
      `INSERT INTO sticker_group_policies(group_id, state, updated_by_hash, updated_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(group_id) DO UPDATE SET
         state = excluded.state,
         updated_by_hash = excluded.updated_by_hash,
         updated_at_ms = excluded.updated_at_ms`
    ).run(groupId, state, actorHash, nowMs)
    return prev !== enabled
  }

  getBySha256 (sha256: string): StickerRecord | null {
    const row = this.#db.prepare('SELECT * FROM stickers WHERE sha256 = ?').get(sha256)
    return row === undefined ? null : rowToRecord(row as Record<string, unknown>)
  }

  resolveBySha256OrAlias (sha256: string): StickerRecord | null {
    const direct = this.getBySha256(sha256)
    if (direct !== null) return direct
    const alias = this.#db.prepare(
      'SELECT sticker_id FROM sticker_sha_aliases WHERE sha256 = ?'
    ).get(sha256) as { sticker_id?: number } | undefined
    if (alias?.sticker_id === undefined) return null
    return this.getById(Number(alias.sticker_id))
  }

  recordAlias (aliasSha256: string, stickerId: number, nowMs: number): void {
    if (!/^[0-9a-f]{64}$/u.test(aliasSha256) || !Number.isSafeInteger(stickerId) || stickerId <= 0) return
    this.#db.prepare(
      `INSERT INTO sticker_sha_aliases(sha256, sticker_id, created_at_ms)
       VALUES (?, ?, ?)
       ON CONFLICT(sha256) DO NOTHING`
    ).run(aliasSha256, stickerId, nowMs)
  }

  setPerceptualHash (stickerId: number, dhash: string, width: number, height: number): void {
    if (!Number.isSafeInteger(stickerId) || stickerId <= 0) return
    if (!/^[0-9a-f]{64}$/u.test(dhash) || !Number.isSafeInteger(width) || width <= 0 ||
      !Number.isSafeInteger(height) || height <= 0) {
      return
    }
    this.#db.prepare(
      'UPDATE stickers SET dhash = ?, img_width = ?, img_height = ? WHERE id = ?'
    ).run(dhash, width, height, stickerId)
  }

  findPerceptualMatch (input: {
    readonly dhash: string
    readonly width: number
    readonly height: number
    readonly maxDistance?: number
  }): { readonly record: StickerRecord; readonly distance: number } | null {
    if (!isUsableDHash256(input.dhash) || input.width <= 0 || input.height <= 0) return null
    const maxDistance = input.maxDistance ?? DEFAULT_MAX_DHASH_DISTANCE
    const rows = this.#db.prepare(
      "SELECT * FROM stickers WHERE dhash != '' AND img_width > 0 AND img_height > 0"
    ).all() as Array<Record<string, unknown>>

    const statusPriority = (status: StickerStatus): number => {
      if (status === 'ready') return 0
      if (status === 'blocked') return 1
      if (status === 'queued') return 2
      if (status === 'pending') return 3
      return 4
    }

    let best: { record: StickerRecord; distance: number; priority: number } | null = null
    for (const row of rows) {
      const record = rowToRecord(row)
      if (!arePerceptuallyDuplicate(
        { dhash: input.dhash, width: input.width, height: input.height },
        { dhash: record.dhash, width: record.imgWidth, height: record.imgHeight },
        maxDistance
      )) {
        continue
      }
      if (record.status !== 'blocked' && !existsSync(this.blobPathFor(record))) {
        continue
      }
      const distance = hammingDistanceHex256(input.dhash, record.dhash)
      const priority = statusPriority(record.status)
      if (
        best === null ||
        distance < best.distance ||
        (distance === best.distance && priority < best.priority) ||
        (distance === best.distance && priority === best.priority && record.id < best.record.id)
      ) {
        best = { record, distance, priority }
      }
    }
    return best === null ? null : Object.freeze({ record: best.record, distance: best.distance })
  }

  getById (id: number): StickerRecord | null {
    if (!Number.isSafeInteger(id) || id <= 0) return null
    const row = this.#db.prepare('SELECT * FROM stickers WHERE id = ?').get(id)
    return row === undefined ? null : rowToRecord(row as Record<string, unknown>)
  }

  recordSighting (input: StickerSightingInput): StickerSightingResult {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.#db.prepare(
        'SELECT id, status, sighting_count FROM stickers WHERE sha256 = ?'
      ).get(input.sha256) as { id: number; status: StickerStatus; sighting_count: number } | undefined

      let id: number
      let created = false
      let status: StickerStatus
      let sightingCount: number
      let newlyQueued = false

      const dhash = input.dhash !== undefined && /^[0-9a-f]{64}$/u.test(input.dhash) ? input.dhash : ''
      const imgWidth = input.imgWidth !== undefined && Number.isSafeInteger(input.imgWidth) && input.imgWidth > 0 ? input.imgWidth : 0
      const imgHeight = input.imgHeight !== undefined && Number.isSafeInteger(input.imgHeight) && input.imgHeight > 0 ? input.imgHeight : 0

      if (existing === undefined) {
        created = true
        sightingCount = 1
        status = input.minSightings <= 1 ? 'queued' : 'pending'
        newlyQueued = status === 'queued'
        const res = this.#db.prepare(
          `INSERT INTO stickers(
            sha256, ext, mime_type, byte_size, status, sighting_count,
            last_source_url, first_seen_at_ms, last_seen_at_ms,
            dhash, img_width, img_height
          ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`
        ).run(
          input.sha256, input.ext, input.mimeType, input.byteSize,
          status, input.sourceUrl, input.nowMs, input.nowMs,
          dhash, imgWidth, imgHeight
        )
        id = Number(res.lastInsertRowid)
      } else {
        id = existing.id
        sightingCount = existing.sighting_count + 1
        status = existing.status
        if (status === 'pending' && sightingCount >= input.minSightings) {
          status = 'queued'
          newlyQueued = true
        }
        // Blocked stickers stay blocked forever (unless owner explicitly unblocks); never re-queue!
        this.#db.prepare(
          `UPDATE stickers
           SET sighting_count = ?, status = ?, last_seen_at_ms = ?,
               last_source_url = CASE WHEN ? != '' THEN ? ELSE last_source_url END,
               dhash = CASE WHEN dhash = '' AND ? != '' THEN ? ELSE dhash END,
               img_width = CASE WHEN img_width = 0 AND ? > 0 THEN ? ELSE img_width END,
               img_height = CASE WHEN img_height = 0 AND ? > 0 THEN ? ELSE img_height END
           WHERE id = ?`
        ).run(
          sightingCount, status, input.nowMs, input.sourceUrl, input.sourceUrl,
          dhash, dhash, imgWidth, imgWidth, imgHeight, imgHeight, id
        )
      }

      this.#db.prepare(
        `INSERT INTO sticker_group_sightings(sticker_id, group_id, count, last_seen_at_ms)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(sticker_id, group_id) DO UPDATE SET
           count = count + 1,
           last_seen_at_ms = excluded.last_seen_at_ms`
      ).run(id, input.groupId, input.nowMs)

      this.#db.exec('COMMIT')
      return Object.freeze({ id, created, status, sightingCount, newlyQueued })
    } catch (err) {
      try { this.#db.exec('ROLLBACK') } catch { /* ignore rollback error when transaction is already closed */ }
      throw err
    }
  }

  countQueued (): number {
    const row = this.#db.prepare(
      "SELECT count(*) AS n FROM stickers WHERE status = 'queued'"
    ).get()
    return Number(row?.n ?? 0)
  }

  listQueuedForTagging (limit: number): readonly StickerRecord[] {
    const rows = this.#db.prepare(
      `SELECT * FROM stickers
       WHERE status = 'queued'
       ORDER BY sighting_count DESC, last_seen_at_ms DESC
       LIMIT ?`
    ).all(limit)
    return Object.freeze(rows.map(r => rowToRecord(r as Record<string, unknown>)))
  }

  requeueTagFailed (): number {
    const rows = this.#db.prepare(
      "SELECT id, sha256, ext, last_source_url FROM stickers WHERE status = 'tag_failed'"
    ).all() as { id: number; sha256: string; ext: string; last_source_url: string }[]
    if (rows.length === 0) return 0
    const stmt = this.#db.prepare(
      "UPDATE stickers SET status = 'queued', tag_attempts = 0 WHERE id = ? AND status = 'tag_failed'"
    )
    let requeued = 0
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) {
        const blobExists = existsSync(this.blobPathFor({ sha256: row.sha256, ext: row.ext }))
        if (!blobExists && row.last_source_url.trim() === '') continue
        const res = stmt.run(row.id)
        if (Number(res.changes) > 0) requeued += 1
      }
      this.#db.exec('COMMIT')
    } catch (err) {
      try { this.#db.exec('ROLLBACK') } catch { /* ignore rollback error when transaction is already closed */ }
      throw err
    }
    return requeued
  }

  getTaggedCountForDay (nowMs: number): number {
    const key = dayKeyForMs(nowMs)
    const row = this.#db.prepare(
      'SELECT tagged_count FROM sticker_tag_usage WHERE day_key = ?'
    ).get(key)
    return Number(row?.tagged_count ?? 0)
  }

  incrementTaggedCountForDay (nowMs: number, delta: number): number {
    if (delta <= 0) return this.getTaggedCountForDay(nowMs)
    const key = dayKeyForMs(nowMs)
    this.#db.prepare(
      `INSERT INTO sticker_tag_usage(day_key, tagged_count) VALUES (?, ?)
       ON CONFLICT(day_key) DO UPDATE SET tagged_count = tagged_count + excluded.tagged_count`
    ).run(key, delta)
    return this.getTaggedCountForDay(nowMs)
  }

  applyTagResult (stickerId: number, update: StickerTagUpdate, nowMs: number): StickerRecord | null {
    const summary = safeClipCodePoints(update.summary.trim(), 200)
    const textInImage = safeClipCodePoints(update.textInImage.trim(), 200)
    const emotions = [...new Set(update.emotions.map(e => safeClipCodePoints(e.trim(), 64)).filter(Boolean))].slice(0, 8)
    const usageHint = safeClipCodePoints(update.usageHint.trim(), 200)
    const safetyReason = safeClipCodePoints(update.safetyReason.trim(), 200)
    const nextStatus: StickerStatus = update.safe ? 'ready' : 'blocked'

    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const exists = this.#db.prepare('SELECT id FROM stickers WHERE id = ?').get(stickerId)
      if (exists === undefined) {
        this.#db.exec('ROLLBACK')
        return null
      }
      this.#db.prepare(
        `UPDATE stickers
         SET status = ?, summary = ?, text_in_image = ?, emotions_json = ?,
             usage_hint = ?, safety_reason = ?, tagged_at_ms = ?, tag_attempts = tag_attempts + 1,
             last_source_url = CASE WHEN ? = 'ready' THEN '' ELSE last_source_url END
         WHERE id = ?`
      ).run(
        nextStatus, summary, textInImage, JSON.stringify(emotions),
        usageHint, safetyReason, nowMs, nextStatus, stickerId
      )
      this.#db.prepare('DELETE FROM stickers_fts WHERE rowid = ?').run(stickerId)
      if (nextStatus === 'ready') {
        this.#db.prepare(
          'INSERT INTO stickers_fts(rowid, summary, text_in_image, emotions, usage_hint) VALUES (?, ?, ?, ?, ?)'
        ).run(stickerId, summary, textInImage, emotions.join(' '), usageHint)
      }
      this.#db.exec('COMMIT')
      return this.getById(stickerId)
    } catch (err) {
      try { this.#db.exec('ROLLBACK') } catch { /* ignore rollback error when transaction is already closed */ }
      throw err
    }
  }

  recordTagFailure (stickerId: number, maxAttempts = 3): void {
    this.#db.prepare(
      `UPDATE stickers
       SET tag_attempts = tag_attempts + 1,
           status = CASE WHEN tag_attempts + 1 >= ? THEN 'tag_failed' ELSE status END
       WHERE id = ? AND status = 'queued'`
    ).run(maxAttempts, stickerId)
  }

  search (input: {
    readonly groupId: string
    readonly query?: string
    readonly emotion?: string
    readonly poolScope: StickerPoolScope
    readonly limit: number
  }): readonly StickerSearchHit[] {
    const query = (input.query ?? '').trim()
    const emotion = (input.emotion ?? '').trim()
    const terms = extractSearchTerms(query, emotion)
    const limit = Math.max(1, Math.min(20, input.limit))
    const candidateLimit = Math.max(limit * 6, 30)

    const scopeJoin = input.poolScope === 'group'
      ? 'INNER JOIN sticker_group_sightings gs ON gs.sticker_id = s.id AND gs.group_id = ?'
      : 'LEFT JOIN sticker_group_sightings gs ON gs.sticker_id = s.id AND gs.group_id = ?'

    type CandidateRow = {
      id: number
      summary: string
      text_in_image: string
      emotions_json: string
      usage_hint: string
      sighting_count: number
      use_count: number
      group_count: number | null
      fts_rank?: number
    }

    const byId = new Map<number, { row: CandidateRow; baseScore: number }>()

    const ftsQuery = buildFtsQuery(terms)
    if (ftsQuery !== '') {
      try {
        const ftsRows = this.#db.prepare(
          `SELECT s.id, s.summary, s.text_in_image, s.emotions_json, s.usage_hint,
                  s.sighting_count, s.use_count, gs.count AS group_count,
                  bm25(stickers_fts) AS fts_rank
           FROM stickers_fts
           INNER JOIN stickers s ON s.id = stickers_fts.rowid
           ${scopeJoin}
           LEFT JOIN sticker_group_blocks gb ON gb.sticker_id = s.id AND gb.group_id = ?
           WHERE stickers_fts MATCH ?
             AND s.status = 'ready'
             AND gb.sticker_id IS NULL
           ORDER BY fts_rank ASC
           LIMIT ?`
        ).all(input.groupId, input.groupId, ftsQuery, candidateLimit) as CandidateRow[]
        for (const row of ftsRows) {
          // bm25 is negative in SQLite (more negative = better match)
          const rankScore = 2.0 + Math.min(4.0, Math.abs(Number(row.fts_rank ?? 0)))
          byId.set(row.id, { row, baseScore: rankScore })
        }
      } catch {
        // FTS match syntax fallback handled by LIKE below
      }
    }

    // Substring fallback (essential for Chinese characters / short 1-2 char emotions without spaces)
    if (terms.length > 0 && byId.size < limit) {
      const likeTerms = terms.slice(0, 10)
      const likeClauses = likeTerms.map(() =>
        "(s.summary LIKE ? ESCAPE '\\' OR s.text_in_image LIKE ? ESCAPE '\\' OR s.emotions_json LIKE ? ESCAPE '\\' OR s.usage_hint LIKE ? ESCAPE '\\')"
      ).join(' OR ')
      const likeParams: (string | number)[] = [input.groupId, input.groupId]
      for (const term of likeTerms) {
        const pattern = `%${escapeLikePattern(term)}%`
        likeParams.push(pattern, pattern, pattern, pattern)
      }
      likeParams.push(candidateLimit)
      const likeRows = this.#db.prepare(
        `SELECT s.id, s.summary, s.text_in_image, s.emotions_json, s.usage_hint,
                s.sighting_count, s.use_count, gs.count AS group_count
         FROM stickers s
         ${scopeJoin}
         LEFT JOIN sticker_group_blocks gb ON gb.sticker_id = s.id AND gb.group_id = ?
         WHERE s.status = 'ready'
           AND gb.sticker_id IS NULL
           AND (${likeClauses})
         ORDER BY COALESCE(gs.count, 0) DESC, s.sighting_count DESC, s.use_count DESC
         LIMIT ?`
      ).all(...likeParams) as CandidateRow[]
      for (const row of likeRows) {
        if (byId.has(row.id)) continue
        const haystack = `${row.summary} ${row.text_in_image} ${row.emotions_json} ${row.usage_hint}`.toLowerCase()
        let hits = 0
        for (const term of terms) {
          if (haystack.includes(term)) hits += 1
        }
        byId.set(row.id, { row, baseScore: 1.0 + hits })
      }
    }

    // Empty query/emotion: return popular ready stickers (current group prioritized)
    if (terms.length === 0) {
      const topRows = this.#db.prepare(
        `SELECT s.id, s.summary, s.text_in_image, s.emotions_json, s.usage_hint,
                s.sighting_count, s.use_count, gs.count AS group_count
         FROM stickers s
         ${scopeJoin}
         LEFT JOIN sticker_group_blocks gb ON gb.sticker_id = s.id AND gb.group_id = ?
         WHERE s.status = 'ready'
           AND gb.sticker_id IS NULL
         ORDER BY (CASE WHEN gs.count IS NOT NULL THEN 1 ELSE 0 END) DESC,
                  COALESCE(gs.count, 0) DESC, s.sighting_count DESC, s.use_count DESC
         LIMIT ?`
      ).all(input.groupId, input.groupId, candidateLimit) as CandidateRow[]
      for (const row of topRows) {
        byId.set(row.id, { row, baseScore: 1.0 })
      }
    }

    const scored: StickerSearchHit[] = []
    for (const { row, baseScore } of byId.values()) {
      const inCurrentGroup = row.group_count !== null && Number(row.group_count) > 0
      const groupBoost = inCurrentGroup ? 1.5 : 1.0
      const popularityBoost = 1 + Math.min(0.6, Math.log1p(row.sighting_count + row.use_count) * 0.15)
      const score = Number((baseScore * groupBoost * popularityBoost).toFixed(4))
      scored.push(Object.freeze({
        id: row.id,
        summary: row.summary,
        textInImage: row.text_in_image,
        emotions: parseEmotions(row.emotions_json),
        usageHint: row.usage_hint,
        inCurrentGroup,
        sightingCount: row.sighting_count,
        useCount: row.use_count,
        score
      }))
    }
    scored.sort((a, b) => b.score - a.score || b.sightingCount - a.sightingCount || a.id - b.id)
    return Object.freeze(scored.slice(0, limit))
  }

  getSendableSticker (
    stickerId: number,
    groupId: string,
    poolScope: StickerPoolScope
  ): { readonly ok: true; readonly record: StickerRecord; readonly filePath: string } | { readonly ok: false; readonly code: 'not_found' | 'blocked' | 'not_ready' | 'file_missing' } {
    const record = this.getById(stickerId)
    if (record === null) return Object.freeze({ ok: false as const, code: 'not_found' as const })
    if (record.status === 'blocked') return Object.freeze({ ok: false as const, code: 'blocked' as const })
    if (record.status !== 'ready') return Object.freeze({ ok: false as const, code: 'not_ready' as const })

    const blockedInGroup = this.#db.prepare(
      'SELECT 1 FROM sticker_group_blocks WHERE group_id = ? AND sticker_id = ?'
    ).get(groupId, stickerId)
    if (blockedInGroup !== undefined) return Object.freeze({ ok: false as const, code: 'blocked' as const })

    if (poolScope === 'group') {
      const sightedInGroup = this.#db.prepare(
        'SELECT 1 FROM sticker_group_sightings WHERE group_id = ? AND sticker_id = ?'
      ).get(groupId, stickerId)
      if (sightedInGroup === undefined) return Object.freeze({ ok: false as const, code: 'not_found' as const })
    }

    const filePath = this.blobPathFor(record)
    if (!existsSync(filePath)) return Object.freeze({ ok: false as const, code: 'file_missing' as const })
    return Object.freeze({ ok: true as const, record, filePath })
  }

  checkSendQuota (
    groupId: string,
    cooldownSeconds: number,
    dailyLimit: number,
    nowMs: number
  ): StickerSendQuotaStatus {
    const startMs = dayStartMs(nowMs)
    const countRow = this.#db.prepare(
      'SELECT count(*) AS n FROM sticker_send_events WHERE group_id = ? AND sent_at_ms >= ?'
    ).get(groupId, startMs)
    const sentToday = Number(countRow?.n ?? 0)
    if (sentToday >= dailyLimit) {
      return Object.freeze({ allowed: false, reason: 'daily_limit', sentToday })
    }
    if (cooldownSeconds > 0) {
      const latest = this.#db.prepare(
        'SELECT sent_at_ms FROM sticker_send_events WHERE group_id = ? ORDER BY sent_at_ms DESC LIMIT 1'
      ).get(groupId) as { sent_at_ms: number } | undefined
      if (latest !== undefined) {
        const elapsedMs = nowMs - latest.sent_at_ms
        const cooldownMs = cooldownSeconds * 1000
        if (elapsedMs >= 0 && elapsedMs < cooldownMs) {
          return Object.freeze({
            allowed: false,
            reason: 'cooldown',
            retryAfterSeconds: Math.ceil((cooldownMs - elapsedMs) / 1000),
            sentToday
          })
        }
      }
    }
    return Object.freeze({ allowed: true, sentToday })
  }

  recordSend (groupId: string, stickerId: number, nowMs: number): void {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      this.#db.prepare(
        'INSERT INTO sticker_send_events(group_id, sticker_id, sent_at_ms) VALUES (?, ?, ?)'
      ).run(groupId, stickerId, nowMs)
      this.#db.prepare(
        'UPDATE stickers SET use_count = use_count + 1, last_used_at_ms = ? WHERE id = ?'
      ).run(nowMs, stickerId)
      // Prune old send events older than 7 days to keep DB compact
      this.#db.prepare('DELETE FROM sticker_send_events WHERE sent_at_ms < ?').run(nowMs - 7 * 86_400_000)
      this.#db.exec('COMMIT')
    } catch (err) {
      try { this.#db.exec('ROLLBACK') } catch { /* ignore rollback error when transaction is already closed */ }
      throw err
    }
  }

  enforceCapacity (maxCount: number, maxDiskBytes: number): { readonly evictedCount: number; readonly freedBytes: number } {
    const totals = this.#db.prepare(
      'SELECT count(*) AS cnt, COALESCE(sum(byte_size), 0) AS bytes FROM stickers'
    ).get() as { cnt: number; bytes: number }
    let count = Number(totals.cnt)
    let bytes = Number(totals.bytes)
    if (count <= maxCount && bytes <= maxDiskBytes) {
      return Object.freeze({ evictedCount: 0, freedBytes: 0 })
    }

    // Evict least-useful non-blocked entries first: tag_failed -> pending -> ready (oldest unused, lowest sighting)
    // Never delete blocked DB rows so unsafe sha256s stay blacklisted and never get re-tagged.
    const candidates = this.#db.prepare(
      `SELECT id, sha256, ext, byte_size
       FROM stickers
       WHERE status != 'blocked'
       ORDER BY
         CASE status
           WHEN 'tag_failed' THEN 0
           WHEN 'pending' THEN 1
           WHEN 'queued' THEN 2
           ELSE 3
         END ASC,
         COALESCE(last_used_at_ms, 0) ASC,
         sighting_count ASC,
         last_seen_at_ms ASC`
    ).all() as Array<{ id: number; sha256: string; ext: string; byte_size: number }>

    let evictedCount = 0
    let freedBytes = 0
    const toRemove: Array<{ id: number; sha256: string; ext: string; byte_size: number }> = []
    for (const c of candidates) {
      if (count <= maxCount && bytes <= maxDiskBytes) break
      toRemove.push(c)
      count -= 1
      bytes -= c.byte_size
    }

    if (toRemove.length > 0) {
      this.#db.exec('BEGIN IMMEDIATE')
      try {
        const delSticker = this.#db.prepare('DELETE FROM stickers WHERE id = ?')
        const delFts = this.#db.prepare('DELETE FROM stickers_fts WHERE rowid = ?')
        const delSightings = this.#db.prepare('DELETE FROM sticker_group_sightings WHERE sticker_id = ?')
        const delBlocks = this.#db.prepare('DELETE FROM sticker_group_blocks WHERE sticker_id = ?')
        const delAliases = this.#db.prepare('DELETE FROM sticker_sha_aliases WHERE sticker_id = ?')
        for (const item of toRemove) {
          delFts.run(item.id)
          delSightings.run(item.id)
          delBlocks.run(item.id)
          delAliases.run(item.id)
          delSticker.run(item.id)
          evictedCount += 1
          freedBytes += item.byte_size
        }
        this.#db.exec('COMMIT')
      } catch (err) {
        try { this.#db.exec('ROLLBACK') } catch { /* ignore rollback error when transaction is already closed */ }
        throw err
      }
      for (const item of toRemove) {
        removeBlobIfExists(this.#blobDir, item.sha256, item.ext)
      }
      checkpointRuntimeSqlite(this.#db)
    }

    return Object.freeze({ evictedCount, freedBytes })
  }

  promotePendingAtThreshold (minSightings: number): number {
    const threshold = Math.max(1, Math.trunc(minSightings))
    const rows = this.#db.prepare(
      "SELECT id, sha256, ext FROM stickers WHERE status = 'pending' AND sighting_count >= ?"
    ).all(threshold) as Array<{ id: number; sha256: string; ext: string }>
    if (rows.length === 0) return 0
    const stmt = this.#db.prepare("UPDATE stickers SET status = 'queued' WHERE id = ? AND status = 'pending'")
    let promoted = 0
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) {
        if (!existsSync(this.blobPathFor({ sha256: row.sha256, ext: row.ext }))) continue
        const res = stmt.run(row.id)
        if (Number(res.changes) > 0) promoted += 1
      }
      this.#db.exec('COMMIT')
    } catch (err) {
      try { this.#db.exec('ROLLBACK') } catch { /* ignore rollback error when transaction is already closed */ }
      throw err
    }
    return promoted
  }

  reconcileBlobFiles (nowMs: number): { readonly removedTemp: number; readonly removedOrphan: number } {
    let removedTemp = 0
    let removedOrphan = 0
    try {
      const known = new Set<string>()
      const rows = this.#db.prepare('SELECT sha256, ext FROM stickers').all() as Array<{ sha256: string; ext: string }>
      for (const row of rows) {
        known.add(`${row.sha256}.${row.ext}`)
      }
      const entries = readdirSync(this.#blobDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isFile()) continue
        const fullPath = path.join(this.#blobDir, entry.name)
        if (entry.name.startsWith('.tmp-')) {
          try {
            const st = statSync(fullPath)
            if (nowMs - st.mtimeMs >= 5 * 60_000) {
              unlinkSync(fullPath)
              removedTemp += 1
            }
          } catch { /* ignore cleanup error */ }
          continue
        }
        if (/^[0-9a-f]{64}\.[a-z0-9]{1,8}$/u.test(entry.name) && !known.has(entry.name)) {
          try {
            unlinkSync(fullPath)
            removedOrphan += 1
          } catch { /* ignore cleanup error */ }
        }
      }
    } catch { /* best-effort blob reconciliation */ }
    return Object.freeze({ removedTemp, removedOrphan })
  }

  pruneExpiredPending (
    ttlMs: number,
    nowMs: number
  ): { readonly evictedCount: number; readonly freedBytes: number } {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      return Object.freeze({ evictedCount: 0, freedBytes: 0 })
    }
    const cutoff = nowMs - ttlMs
    const expired = this.#db.prepare(
      `SELECT id, sha256, ext, byte_size
       FROM stickers
       WHERE status IN ('pending', 'tag_failed') AND last_seen_at_ms < ?`
    ).all(cutoff) as Array<{ id: number; sha256: string; ext: string; byte_size: number }>
    if (expired.length === 0) {
      return Object.freeze({ evictedCount: 0, freedBytes: 0 })
    }

    let evictedCount = 0
    let freedBytes = 0
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const delSticker = this.#db.prepare("DELETE FROM stickers WHERE id = ? AND status IN ('pending', 'tag_failed')")
      const delSightings = this.#db.prepare('DELETE FROM sticker_group_sightings WHERE sticker_id = ?')
      const delBlocks = this.#db.prepare('DELETE FROM sticker_group_blocks WHERE sticker_id = ?')
      const delAliases = this.#db.prepare('DELETE FROM sticker_sha_aliases WHERE sticker_id = ?')
      for (const item of expired) {
        const res = delSticker.run(item.id)
        if (Number(res.changes) > 0) {
          delSightings.run(item.id)
          delBlocks.run(item.id)
          delAliases.run(item.id)
          evictedCount += 1
          freedBytes += item.byte_size
        }
      }
      this.#db.exec('COMMIT')
    } catch (err) {
      try { this.#db.exec('ROLLBACK') } catch { /* ignore rollback error when transaction is already closed */ }
      throw err
    }
    for (const item of expired) {
      removeBlobIfExists(this.#blobDir, item.sha256, item.ext)
    }
    if (evictedCount > 0) checkpointRuntimeSqlite(this.#db)
    return Object.freeze({ evictedCount, freedBytes })
  }

  blockInGroup (groupId: string, stickerId: number, nowMs: number): boolean {
    if (this.getById(stickerId) === null) return false
    const res = this.#db.prepare(
      `INSERT INTO sticker_group_blocks(group_id, sticker_id, blocked_at_ms)
       VALUES (?, ?, ?)
       ON CONFLICT(group_id, sticker_id) DO NOTHING`
    ).run(groupId, stickerId, nowMs)
    return Number(res.changes) > 0
  }

  clearGroup (groupId: string): { readonly clearedSightings: number; readonly clearedBlocks: number } {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const r1 = this.#db.prepare('DELETE FROM sticker_group_sightings WHERE group_id = ?').run(groupId)
      const r2 = this.#db.prepare('DELETE FROM sticker_group_blocks WHERE group_id = ?').run(groupId)
      this.#db.exec('COMMIT')
      return Object.freeze({
        clearedSightings: Number(r1.changes),
        clearedBlocks: Number(r2.changes)
      })
    } catch (err) {
      try { this.#db.exec('ROLLBACK') } catch { /* ignore rollback error when transaction is already closed */ }
      throw err
    }
  }

  deleteGlobal (stickerId: number): boolean {
    const rec = this.getById(stickerId)
    if (rec === null) return false
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      this.#db.prepare('DELETE FROM stickers_fts WHERE rowid = ?').run(stickerId)
      this.#db.prepare('DELETE FROM sticker_group_sightings WHERE sticker_id = ?').run(stickerId)
      this.#db.prepare('DELETE FROM sticker_group_blocks WHERE sticker_id = ?').run(stickerId)
      this.#db.prepare('DELETE FROM sticker_sha_aliases WHERE sticker_id = ?').run(stickerId)
      this.#db.prepare('DELETE FROM stickers WHERE id = ?').run(stickerId)
      this.#db.exec('COMMIT')
    } catch (err) {
      try { this.#db.exec('ROLLBACK') } catch { /* ignore rollback error when transaction is already closed */ }
      throw err
    }
    removeBlobIfExists(this.#blobDir, rec.sha256, rec.ext)
    return true
  }

  clearGlobal (): number {
    const all = this.#db.prepare('SELECT sha256, ext FROM stickers').all() as Array<{ sha256: string; ext: string }>
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      this.#db.exec('DELETE FROM stickers_fts')
      this.#db.exec('DELETE FROM sticker_group_sightings')
      this.#db.exec('DELETE FROM sticker_group_blocks')
      this.#db.exec('DELETE FROM sticker_sha_aliases')
      this.#db.exec('DELETE FROM sticker_send_events')
      this.#db.exec('DELETE FROM stickers')
      this.#db.exec('COMMIT')
    } catch (err) {
      try { this.#db.exec('ROLLBACK') } catch { /* ignore rollback error when transaction is already closed */ }
      throw err
    }
    for (const item of all) {
      removeBlobIfExists(this.#blobDir, item.sha256, item.ext)
    }
    return all.length
  }

  unblockGlobal (stickerId: number): StickerRecord | null {
    const rec = this.getById(stickerId)
    if (rec === null || rec.status !== 'blocked') return null
    const nextStatus: StickerStatus = rec.summary !== '' ? 'ready' : 'queued'
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      this.#db.prepare(
        "UPDATE stickers SET status = ?, safety_reason = '' WHERE id = ?"
      ).run(nextStatus, stickerId)
      this.#db.prepare('DELETE FROM stickers_fts WHERE rowid = ?').run(stickerId)
      if (nextStatus === 'ready') {
        this.#db.prepare(
          'INSERT INTO stickers_fts(rowid, summary, text_in_image, emotions, usage_hint) VALUES (?, ?, ?, ?, ?)'
        ).run(stickerId, rec.summary, rec.textInImage, rec.emotions.join(' '), rec.usageHint)
      }
      this.#db.exec('COMMIT')
      return this.getById(stickerId)
    } catch (err) {
      try { this.#db.exec('ROLLBACK') } catch { /* ignore rollback error when transaction is already closed */ }
      throw err
    }
  }

  getStats (groupId: string, nowMs: number): StickerStats {
    const counts = this.#db.prepare(
      'SELECT status, count(*) AS cnt, COALESCE(sum(byte_size), 0) AS bytes FROM stickers GROUP BY status'
    ).all() as Array<{ status: StickerStatus; cnt: number; bytes: number }>
    let totalCount = 0
    let readyCount = 0
    let pendingCount = 0
    let queuedCount = 0
    let blockedCount = 0
    let tagFailedCount = 0
    let totalBytes = 0
    for (const row of counts) {
      const c = Number(row.cnt)
      totalCount += c
      totalBytes += Number(row.bytes)
      if (row.status === 'ready') readyCount = c
      else if (row.status === 'pending') pendingCount = c
      else if (row.status === 'queued') queuedCount = c
      else if (row.status === 'blocked') blockedCount = c
      else if (row.status === 'tag_failed') tagFailedCount = c
    }
    const gsRow = this.#db.prepare(
      'SELECT count(*) AS n FROM sticker_group_sightings WHERE group_id = ?'
    ).get(groupId)
    const gbRow = this.#db.prepare(
      'SELECT count(*) AS n FROM sticker_group_blocks WHERE group_id = ?'
    ).get(groupId)
    const sentRow = this.#db.prepare(
      'SELECT count(*) AS n FROM sticker_send_events WHERE group_id = ? AND sent_at_ms >= ?'
    ).get(groupId, dayStartMs(nowMs))

    return Object.freeze({
      groupEnabled: this.isGroupEnabled(groupId),
      totalCount,
      readyCount,
      pendingCount,
      queuedCount,
      blockedCount,
      tagFailedCount,
      groupSightingCount: Number(gsRow?.n ?? 0),
      groupBlockedCount: Number(gbRow?.n ?? 0),
      totalBytes,
      taggedToday: this.getTaggedCountForDay(nowMs),
      sentTodayInGroup: Number(sentRow?.n ?? 0)
    })
  }
}

// Helper typo fix: ensure useCountSafe isn't referenced on CandidateRow
