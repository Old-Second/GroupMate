import type { DatabaseSync } from 'node:sqlite'

export interface RuntimeSqlitePragmaOptions {
  readonly busyTimeoutMs?: number
  readonly journalSizeLimitBytes?: number
  readonly walAutocheckpointPages?: number
  readonly cacheSizeKiB?: number
  readonly secureDelete?: boolean
  readonly maxPageCount?: number
}

/**
 * Applies uniform WAL, bounds, and safety PRAGMAs across GroupMate's runtime
 * SQLite stores so WAL files stay bounded on disk-constrained hosts and brief
 * disk stalls do not cause spurious SQLITE_BUSY errors.
 */
export function configureRuntimeSqlite (
  database: DatabaseSync,
  options: RuntimeSqlitePragmaOptions = {}
): void {
  const busyTimeoutMs = Math.max(1_000, Math.trunc(options.busyTimeoutMs ?? 3_000))
  const journalSizeLimitBytes = Math.max(
    1024 * 1024,
    Math.trunc(options.journalSizeLimitBytes ?? 16 * 1024 * 1024)
  )
  const walAutocheckpointPages = Math.max(100, Math.trunc(options.walAutocheckpointPages ?? 1_000))
  const cacheSizeKiB = Math.max(64, Math.trunc(options.cacheSizeKiB ?? 64))

  database.exec(`PRAGMA journal_mode = WAL`)
  database.exec(`PRAGMA synchronous = NORMAL`)
  database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
  database.exec(`PRAGMA wal_autocheckpoint = ${walAutocheckpointPages}`)
  database.exec(`PRAGMA journal_size_limit = ${journalSizeLimitBytes}`)
  database.exec(`PRAGMA mmap_size = 0`)
  database.exec(`PRAGMA trusted_schema = OFF`)
  database.exec(`PRAGMA cache_size = -${cacheSizeKiB}`)
  if (options.secureDelete === true) {
    database.exec(`PRAGMA secure_delete = ON`)
  }
  if (options.maxPageCount !== undefined && Number.isSafeInteger(options.maxPageCount) && options.maxPageCount > 0) {
    database.exec(`PRAGMA max_page_count = ${options.maxPageCount}`)
  }
}

export function checkpointRuntimeSqlite (database: DatabaseSync): void {
  try {
    database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch {
    // Best-effort WAL truncation during close or maintenance.
  }
}
