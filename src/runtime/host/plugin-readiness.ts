import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname } from 'node:path'
import { processGeneration } from './loaded-release.js'

export type PluginReadinessState = 'loading' | 'ready' | 'failed'

export interface PluginReadinessRecordV1 {
  readonly schemaVersion: 1
  readonly pid: number
  readonly processGeneration: string | null
  readonly state: PluginReadinessState
  readonly updatedAt: number
  readonly appCount: number | null
  readonly errorCode: string | null
}

const MAX_STATUS_BYTES = 2_048
const VALID_STATES = new Set<PluginReadinessState>(['loading', 'ready', 'failed'])
const VALID_GENERATION = /^[a-f0-9]{64}$/
const VALID_ERROR_CODE = /^[A-Za-z0-9_:-]{1,40}$/

export function sanitizeReadinessErrorCode (error: unknown): string {
  const raw = error instanceof Error ? error.name : 'bootstrap_failed'
  const cleaned = raw.replace(/[^A-Za-z0-9_:-]/g, '').slice(0, 40)
  return cleaned.length > 0 ? cleaned : 'bootstrap_failed'
}

function currentProcessGeneration (pid = process.pid): string | null {
  try {
    return processGeneration(pid)
  } catch {
    return null
  }
}

export function writePluginReadinessStatus (
  statusPath: string,
  input: Readonly<{
    readonly state: PluginReadinessState
    readonly appCount?: number | null
    readonly errorCode?: string | null
    readonly pid?: number
    readonly now?: number
  }>
): boolean {
  const pid = input.pid ?? process.pid
  const updatedAt = input.now ?? Date.now()
  if (!Number.isSafeInteger(pid) || pid < 1 || !Number.isSafeInteger(updatedAt) || updatedAt < 0) {
    return false
  }
  const record: PluginReadinessRecordV1 = Object.freeze({
    schemaVersion: 1,
    pid,
    processGeneration: currentProcessGeneration(pid),
    state: input.state,
    updatedAt,
    appCount: typeof input.appCount === 'number' && Number.isSafeInteger(input.appCount) && input.appCount >= 0
      ? input.appCount
      : null,
    errorCode: typeof input.errorCode === 'string' && VALID_ERROR_CODE.test(input.errorCode)
      ? input.errorCode
      : null
  })
  const tmpPath = `${statusPath}.tmp-${process.pid}`
  try {
    mkdirSync(dirname(statusPath), { recursive: true })
    writeFileSync(tmpPath, JSON.stringify(record) + '\n', { mode: 0o600 })
    renameSync(tmpPath, statusPath)
    return true
  } catch {
    try { unlinkSync(tmpPath) } catch { /* best-effort temp cleanup */ }
    return false
  }
}

export function readPluginReadinessStatus (statusPath: string): PluginReadinessRecordV1 | null {
  let fd: number | undefined
  try {
    fd = openSync(statusPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0 || stat.size > MAX_STATUS_BYTES) {
      return null
    }
    const buf = Buffer.alloc(stat.size)
    if (readSync(fd, buf, 0, stat.size, 0) !== stat.size) return null
    const parsed = JSON.parse(buf.toString('utf8')) as Record<string, unknown>
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== 1 ||
      typeof parsed.pid !== 'number' ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid < 1 ||
      (parsed.processGeneration !== null && (typeof parsed.processGeneration !== 'string' || !VALID_GENERATION.test(parsed.processGeneration))) ||
      typeof parsed.state !== 'string' ||
      !VALID_STATES.has(parsed.state as PluginReadinessState) ||
      typeof parsed.updatedAt !== 'number' ||
      !Number.isSafeInteger(parsed.updatedAt) ||
      parsed.updatedAt < 0 ||
      (parsed.appCount !== null && (typeof parsed.appCount !== 'number' || !Number.isSafeInteger(parsed.appCount) || parsed.appCount < 0)) ||
      (parsed.errorCode !== null && (typeof parsed.errorCode !== 'string' || !VALID_ERROR_CODE.test(parsed.errorCode)))
    ) {
      return null
    }
    return Object.freeze({
      schemaVersion: 1,
      pid: parsed.pid,
      processGeneration: parsed.processGeneration,
      state: parsed.state as PluginReadinessState,
      updatedAt: parsed.updatedAt,
      appCount: parsed.appCount,
      errorCode: parsed.errorCode
    })
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore close error */ }
    }
  }
}
