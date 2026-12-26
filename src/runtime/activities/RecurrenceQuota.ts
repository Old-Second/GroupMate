import { ACTIVE_PARTICIPATION_LIMITS } from '../../agent/participation/ActiveParticipationPolicy.js'

/** Cron and optional chat share an hourly allowance. The daily limit only applies to cron. */
export type RecurrenceSource = 'cron' | 'bym'

export type RecurrenceQuotaRejection =
  | 'identity'
  | 'daily_group'
  | 'hourly_group'
  | 'cooldown'
  | 'hourly_global'
  | 'scope_pressure'
  | 'store_unavailable'
  | 'conflict'

export interface RecurrenceQuotaUsage {
  readonly dailyUsed: number
  readonly dailyLimit: number
  readonly hourlyUsed: number
  readonly hourlyLimit: number
}

export type RecurrenceQuotaDecision =
  | Readonly<{ kind: 'allowed' } & RecurrenceQuotaUsage>
  | Readonly<{ kind: 'rejected'; reason: RecurrenceQuotaRejection } & RecurrenceQuotaUsage>

export interface RecurrenceQuotaRedisClient {
  get(key: string): Promise<string | null>
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>
}

// Existing V1 readers retain the cron and global counters when a release is rolled back.
export const RECURRENCE_QUOTA_KEY = 'GROUPMATE:GREETING:QUOTA:v1'
export const RECURRENCE_QUOTA_LIMITS = Object.freeze({
  scopes: 64,
  defaultDailyPerGroup: 2,
  maxDailyPerGroup: 8,
  defaultHourlyGlobal: ACTIVE_PARTICIPATION_LIMITS.globalPerHour,
  maxHourlyGlobal: ACTIVE_PARTICIPATION_LIMITS.globalPerHour,
  leaseMs: 300_000,
  cooldownMs: ACTIVE_PARTICIPATION_LIMITS.cooldownMs,
  dayMs: 86_400_000,
  hourMs: 3_600_000,
  bytes: 16 * 1_024,
  retentionSeconds: 2 * 86_400
})

const IDENTIFIER = /^[1-9][0-9]{0,19}$/
const SCOPE_KEY = /^[1-9][0-9]{0,19}:[1-9][0-9]{0,19}$/
const casScript = `-- GROUPMATE_GREETING_QUOTA_CAS_V1
local current = redis.call('GET', KEYS[1]) or ''
if current ~= ARGV[1] then return 0 end
if string.len(ARGV[2]) > ${RECURRENCE_QUOTA_LIMITS.bytes} then return -1 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1`

interface QuotaScope {
  key: string
  sentAt: number[]
  passiveAt?: number[]
  holdUntil?: number
}
interface QuotaDocument { schemaVersion: 1; scopes: QuotaScope[]; global: number[] }

export interface RecurrenceReservation {
  readonly decision: RecurrenceQuotaDecision
  current(): boolean
  release(): Promise<void>
}

// Redis can queue work across reconnects. A timeout never retries a write or treats it as a permit.
async function boundedRedis<T> (operation: Promise<T>): Promise<T> {
  operation.catch(() => undefined)
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('quota unavailable')), 1_500)
      timer.unref?.()
    })])
  } finally { clearTimeout(timer) }
}

function boundedLimit (value: unknown, fallback: number, maximum: number): number {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? Math.min(value as number, maximum)
    : fallback
}

function decodeDocument (raw: string | null, time: number): QuotaDocument | null {
  if (raw === null) return { schemaVersion: 1, scopes: [], global: [] }
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > RECURRENCE_QUOTA_LIMITS.bytes) return null
  let value: QuotaDocument | null
  try { value = JSON.parse(raw) } catch { return null }
  const limits = RECURRENCE_QUOTA_LIMITS
  const stamps = (list: unknown, maximum: number, window: number): number[] | null =>
    Array.isArray(list) && list.length <= maximum && list.every(at => Number.isSafeInteger(at) && at >= 0)
      ? list.filter(at => time - at < window)
      : null
  if (value === null || value.schemaVersion !== 1 || !Array.isArray(value.scopes) ||
    value.scopes.length > limits.scopes) return null
  const global = stamps(value.global, limits.maxHourlyGlobal, limits.hourMs)
  if (global === null) return null
  const scopes: QuotaScope[] = []
  const keys = new Set<string>()
  const unmatched = [...global]
  for (const scope of value.scopes) {
    if (typeof scope?.key !== 'string' || !SCOPE_KEY.test(scope.key) || keys.has(scope.key)) return null
    keys.add(scope.key)
    const sentAt = stamps(scope.sentAt, limits.maxDailyPerGroup, limits.dayMs)
    const passiveAt = stamps(scope.passiveAt === undefined ? [] : scope.passiveAt,
      ACTIVE_PARTICIPATION_LIMITS.groupPerHour, limits.hourMs)
    const hold = scope.holdUntil
    if (sentAt === null || passiveAt === null ||
      (hold !== undefined && (!Number.isSafeInteger(hold) || hold < 0))) return null
    // Each live local charge needs a matching global timestamp, including equal timestamps in different groups.
    for (const at of [...sentAt, ...passiveAt]) {
      if (time - at >= limits.hourMs) continue
      const index = unmatched.indexOf(at)
      if (index < 0) return null
      unmatched.splice(index, 1)
    }
    if (sentAt.length === 0 && passiveAt.length === 0 && (hold ?? 0) <= time) continue
    scopes.push({ key: scope.key, sentAt, ...(passiveAt.length ? { passiveAt } : {}),
      ...(hold !== undefined && hold > time ? { holdUntil: hold } : {}) })
  }
  // An older writer can keep a charge in the global total but lose the group that owns it.
  // Refuse optional work until the data is restored or every unassigned charge has expired.
  return unmatched.length ? null : { schemaVersion: 1, scopes, global }
}

// A valid but older snapshot can be missing acknowledged charges even when the key still
// exists. V1 writers only remove expired entries and append new ones, in reservation order.
function retainsCharges (before: readonly QuotaScope[], after: readonly QuotaScope[], time: number): boolean {
  const retains = (prior: number[] | undefined, next: number[] | undefined, window: number) => {
    if (!prior?.length) return true
    let i = 0
    for (const at of prior) {
      if (time - at >= window) continue
      while (next && i < next.length && time - next[i] >= window) i++
      if (next?.[i++] !== at) return false
    }
    return true
  }
  for (const prior of before) {
    const next = after.find(entry => entry.key === prior.key)
    if (!retains(prior.sentAt, next?.sentAt, RECURRENCE_QUOTA_LIMITS.dayMs) ||
      !retains(prior.passiveAt, next?.passiveAt, RECURRENCE_QUOTA_LIMITS.hourMs)) return false
  }
  return true
}

export interface RecurrenceQuotaOptions {
  readonly client: RecurrenceQuotaRedisClient
  readonly now: () => number
  /** Read on every charge so a configuration reload applies without a restart. */
  readonly dailyPerGroup?: () => unknown
  readonly hourlyGlobal?: () => unknown
}

export class RecurrenceQuota {
  readonly #client: RecurrenceQuotaRedisClient
  readonly #now: () => number
  readonly #dailyPerGroup: () => unknown
  readonly #hourlyGlobal: () => unknown
  #lastNow = 0
  #observed: readonly QuotaScope[] = []

  constructor (options: RecurrenceQuotaOptions) {
    this.#client = options.client
    this.#now = options.now
    this.#dailyPerGroup = options.dailyPerGroup ?? (() => undefined)
    this.#hourlyGlobal = options.hourlyGlobal ?? (() => undefined)
  }

  #time (): number {
    const time = this.#now()
    if (!Number.isSafeInteger(time) || time < 0 || time > Number.MAX_SAFE_INTEGER - RECURRENCE_QUOTA_LIMITS.dayMs) {
      throw new TypeError('invalid quota clock')
    }
    this.#lastNow = Math.max(this.#lastNow, time)
    return this.#lastNow
  }

  async #load () {
    const raw = await boundedRedis(this.#client.get(RECURRENCE_QUOTA_KEY))
    const time = this.#time()
    const document = decodeDocument(raw, time)
    if (!document || !retainsCharges(this.#observed, document.scopes, time)) return null
    this.#observed = document.scopes
    return { raw, document, time }
  }

  async #save (raw: string | null, document: QuotaDocument): Promise<'saved' | 'conflict' | 'store_unavailable'> {
    const next = JSON.stringify(document)
    if (Buffer.byteLength(next) > RECURRENCE_QUOTA_LIMITS.bytes) return 'store_unavailable'
    const result = await boundedRedis(this.#client.eval(casScript, { keys: [RECURRENCE_QUOTA_KEY],
      arguments: [raw ?? '', next, String(RECURRENCE_QUOTA_LIMITS.retentionSeconds)] }))
    if (result === 1 || result === '1') return 'saved'
    return result === 0 || result === '0' ? 'conflict' : 'store_unavailable'
  }

  /** A failed or unknown CAS never confers permission. A late write can only consume an unused slot. */
  async reserve (botId: string, groupId: string, source: RecurrenceSource): Promise<RecurrenceReservation> {
    const limits = RECURRENCE_QUOTA_LIMITS
    const dailyLimit = boundedLimit(this.#dailyPerGroup(), limits.defaultDailyPerGroup, limits.maxDailyPerGroup)
    const hourlyLimit = boundedLimit(this.#hourlyGlobal(), limits.defaultHourlyGlobal, limits.maxHourlyGlobal)
    let dailyUsed = 0, hourlyUsed = 0
    const reject = (reason: RecurrenceQuotaRejection): RecurrenceReservation => Object.freeze({
      decision: Object.freeze({ kind: 'rejected' as const, reason, dailyUsed, dailyLimit, hourlyUsed, hourlyLimit }),
      current: () => false, release: async () => {}
    })
    if (typeof botId !== 'string' || typeof groupId !== 'string' ||
      !IDENTIFIER.test(botId) || !IDENTIFIER.test(groupId) || (source !== 'cron' && source !== 'bym')) {
      return reject('identity')
    }
    const key = `${botId}:${groupId}`
    try {
      const state = await this.#load()
      if (state === null) return reject('store_unavailable')
      const { raw, document, time } = state
      const index = document.scopes.findIndex(entry => entry.key === key)
      const existing = document.scopes[index]
      dailyUsed = existing?.sentAt.length ?? 0
      hourlyUsed = document.global.length
      if (source === 'cron' && dailyUsed >= dailyLimit) return reject('daily_group')
      if (hourlyUsed >= hourlyLimit) return reject('hourly_global')
      if (source === 'bym' && (existing?.passiveAt?.length ?? 0) >= ACTIVE_PARTICIPATION_LIMITS.groupPerHour) {
        return reject('hourly_group')
      }
      if (!existing && document.scopes.length >= limits.scopes) return reject('scope_pressure')
      const scope: QuotaScope = existing ? { ...existing } : { key, sentAt: [] }
      if ((scope.holdUntil ?? 0) > time ||
        scope.sentAt.some(at => time - at < limits.cooldownMs) ||
        scope.passiveAt?.some(at => time - at < limits.cooldownMs)) return reject('cooldown')
      // Keep the previously observed arrays unchanged until the store acknowledges this write.
      if (source === 'cron') scope.sentAt = [...scope.sentAt, time]
      else scope.passiveAt = [...(scope.passiveAt ?? []), time]
      document.scopes = document.scopes.slice()
      document.scopes[index < 0 ? document.scopes.length : index] = scope
      document.global.push(time)
      const expires = time + limits.leaseMs
      const holdUntil = expires + limits.cooldownMs
      scope.holdUntil = holdUntil
      const result = await this.#save(raw, document)
      if (result !== 'saved') return reject(result)
      // A second read may already have seen this charge plus a subsequent one before its acknowledgement.
      if (retainsCharges(this.#observed, document.scopes, this.#lastNow)) this.#observed = document.scopes
      else if (!retainsCharges(document.scopes, this.#observed, this.#lastNow)) return reject('conflict')
      let released = false
      return Object.freeze({
        decision: Object.freeze({ kind: 'allowed' as const,
          dailyUsed: scope.sentAt.length, dailyLimit, hourlyUsed: hourlyUsed + 1, hourlyLimit }),
        current: () => {
          try { return !released && this.#time() < expires } catch { return false }
        },
        release: async () => {
          if (released) return
          released = true
          try {
            const latest = await this.#load()
            const own = latest?.document.scopes.find(entry => entry.key === key)
            if (!latest || !own || own.holdUntil !== holdUntil || latest.time >= expires) return
            // Never refund a call. Conflict or process loss leaves the longer crash hold intact.
            own.holdUntil = latest.time + limits.cooldownMs
            await this.#save(latest.raw, latest.document)
          } catch { /* Keep the durable crash hold until its normal expiry. */ }
        }
      })
    } catch { return reject('store_unavailable') }
  }
}
