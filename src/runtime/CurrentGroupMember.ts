export type GroupMemberLookupResult =
  | Readonly<{ kind: 'found'; member: Readonly<{ userId: string; role: 'owner' | 'admin' | 'member'; joinedAt: number }> }>
  | Readonly<{ kind: 'not_found' }>
  | Readonly<{ kind: 'unavailable'; transient?: boolean }>

export interface GroupMemberLookupOptions {
  readonly timeoutMs?: number
  readonly retries?: number
  readonly maxAgeMs?: number
  readonly now?: () => number
}

type FoundGroupMember = Readonly<{ userId: string; role: 'owner' | 'admin' | 'member'; joinedAt: number }>

interface CachedMemberEntry {
  readonly member: FoundGroupMember
  readonly verifiedAtMs: number
  readonly seq: number
}

interface InFlightLookup {
  readonly startSeq: number
  readonly timeoutMs: number
  readonly retries: number
  readonly controller: AbortController
  waiters: number
  readonly promise: Promise<GroupMemberLookupResult>
}

interface BotMemberLookupState {
  readonly cache: Map<string, CachedMemberEntry>
  readonly inFlight: Map<string, InFlightLookup>
}

const DEFAULT_MEMBER_LOOKUP_TIMEOUT_MS = 2_500
const DEFAULT_MEMBER_LOOKUP_RETRIES = 1
const RETRY_DELAY_MS = 50
const MAX_MEMBER_CACHE_TTL_MS = 60_000
const MAX_CACHED_MEMBERS_PER_BOT = 512
const MAX_INVALIDATION_ENTRIES = 1_024
const NOT_FOUND_MESSAGE_PATTERN = /not\s*found|member.*not|不存在|不在.*群|未加入/iu

let invalidationSeq = 0
let globalInvalidatedSeq = 0
const groupInvalidatedSeq = new Map<string, number>()
const memberInvalidatedSeq = new Map<string, number>()
const botStates = new WeakMap<object, BotMemberLookupState>()

function recordInvalidationSeq (map: Map<string, number>, key: string, seq: number): void {
  if (map.has(key)) map.delete(key)
  map.set(key, seq)
  while (map.size > MAX_INVALIDATION_ENTRIES) {
    const oldest = map.entries().next()
    if (oldest.done) break
    const [oldestKey, oldestSeq] = oldest.value
    map.delete(oldestKey)
    globalInvalidatedSeq = Math.max(globalInvalidatedSeq, oldestSeq)
  }
}

function currentInvalidationSeq (groupId: string, userId: string): number {
  return Math.max(
    globalInvalidatedSeq,
    groupInvalidatedSeq.get(groupId) ?? 0,
    memberInvalidatedSeq.get(JSON.stringify([groupId, userId])) ?? 0
  )
}

export function invalidateGroupMemberCache (groupId: string, userId?: string): void {
  if (groupId === '') return
  invalidationSeq += 1
  if (userId === undefined || userId === '') {
    recordInvalidationSeq(groupInvalidatedSeq, groupId, invalidationSeq)
  } else {
    recordInvalidationSeq(memberInvalidatedSeq, JSON.stringify([groupId, userId]), invalidationSeq)
  }
}

function stateForBot (bot: object): BotMemberLookupState {
  let state = botStates.get(bot)
  if (state === undefined) {
    state = { cache: new Map(), inFlight: new Map() }
    botStates.set(bot, state)
  }
  return state
}

function storeCachedMember (
  cache: Map<string, CachedMemberEntry>,
  key: string,
  entry: CachedMemberEntry
): void {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, entry)
  while (cache.size > MAX_CACHED_MEMBERS_PER_BOT) {
    const oldestKey = cache.keys().next().value
    if (oldestKey === undefined) break
    cache.delete(oldestKey)
  }
}

function normalizeMaxAgeMs (value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(Math.trunc(value), MAX_MEMBER_CACHE_TTL_MS)
}

function isAbortError (error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function isDefiniteNotFound (raw: Record<string, any>): boolean {
  const retcode = raw.retcode
  if (retcode === 100 || retcode === 1200 || retcode === 1400) return true
  const detail = `${String(raw.message ?? '')} ${String(raw.wording ?? '')}`
  if (NOT_FOUND_MESSAGE_PATTERN.test(detail)) return true
  return (retcode === 0 || raw.status === 'ok') && raw.data === null
}

async function waitRetryDelay (delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new DOMException('operation was aborted', 'AbortError')
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new DOMException('operation was aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function attemptCurrentGroupMemberResult (
  bot: Record<string, any>,
  groupId: string,
  userId: string,
  signal: AbortSignal,
  timeoutMs: number
): Promise<Readonly<{ result: GroupMemberLookupResult; retryable: boolean }>> {
  if (signal.aborted) throw new DOMException('operation was aborted', 'AbortError')
  const controller = new AbortController()
  const abort = (): void => controller.abort(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => controller.abort('member_lookup_timeout'), timeoutMs)
  const id = (value: string): string | number => Number.isSafeInteger(Number(value)) ? Number(value) : value
  try {
    const pending = (async (): Promise<unknown> => {
      if (typeof bot.sendApi === 'function') {
        return await bot.sendApi('get_group_member_info', { group_id: id(groupId), user_id: id(userId), no_cache: true })
      }
      if (typeof bot.getGroupMemberInfo === 'function') return await bot.getGroupMemberInfo(id(groupId), id(userId), true)
      const member = await bot.pickMember?.(id(groupId), id(userId))
      return typeof member?.getInfo === 'function' ? await member.getInfo(true) : null
    })()
    pending.catch(() => undefined)
    const raw = await Promise.race([pending, new Promise<null>(resolve => {
      controller.signal.addEventListener('abort', () => resolve(null), { once: true })
    })]) as Record<string, any> | null
    if (signal.aborted) throw new DOMException('operation was aborted', 'AbortError')
    if (controller.signal.aborted) {
      return Object.freeze({
        result: Object.freeze({ kind: 'unavailable' as const, transient: true }),
        retryable: true
      })
    }
    if (raw === null || typeof raw !== 'object') return Object.freeze({ result: Object.freeze({ kind: 'unavailable' as const }), retryable: false })
    if ((raw.retcode !== undefined && raw.retcode !== 0) || (raw.status !== undefined && raw.status !== 'ok')) {
      return Object.freeze({
        result: Object.freeze({ kind: isDefiniteNotFound(raw) ? 'not_found' as const : 'unavailable' as const }),
        retryable: false
      })
    }
    const data = raw.data ?? raw
    if (data === null || typeof data !== 'object') {
      return Object.freeze({
        result: Object.freeze({ kind: isDefiniteNotFound(raw) ? 'not_found' as const : 'unavailable' as const }),
        retryable: false
      })
    }
    if (String(data.user_id ?? data.userId ?? '') !== userId ||
      (data.group_id !== undefined && String(data.group_id) !== groupId) ||
      !['owner', 'admin', 'member'].includes(data.role)) {
      return Object.freeze({ result: Object.freeze({ kind: 'unavailable' as const }), retryable: false })
    }
    const joinedAt = Number(data.join_time ?? data.joinTime)
    return Object.freeze({
      result: Object.freeze({
        kind: 'found' as const,
        member: Object.freeze({
          userId,
          role: data.role,
          joinedAt: Number.isSafeInteger(joinedAt) && joinedAt > 0 ? joinedAt : 0
        })
      }),
      retryable: false
    })
  } catch (error) {
    if (signal.aborted) throw new DOMException('operation was aborted', 'AbortError')
    const message = error instanceof Error ? error.message : String(error ?? '')
    if (NOT_FOUND_MESSAGE_PATTERN.test(message)) {
      return Object.freeze({ result: Object.freeze({ kind: 'not_found' as const }), retryable: false })
    }
    return Object.freeze({
      result: Object.freeze({ kind: 'unavailable' as const, transient: true }),
      retryable: true
    })
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

async function awaitWithCallerSignal (
  entry: InFlightLookup,
  signal: AbortSignal
): Promise<GroupMemberLookupResult> {
  if (signal.aborted) throw new DOMException('operation was aborted', 'AbortError')
  entry.waiters += 1
  let aborted = false
  const onAbort = (): void => {
    aborted = true
  }
  try {
    const result = await Promise.race([
      entry.promise,
      new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          onAbort()
          reject(new DOMException('operation was aborted', 'AbortError'))
        }, { once: true })
      })
    ])
    if (signal.aborted || aborted) throw new DOMException('operation was aborted', 'AbortError')
    return result
  } finally {
    entry.waiters -= 1
    if (entry.waiters === 0) entry.controller.abort('all_waiters_aborted')
  }
}

async function runLookupRetries (
  bot: Record<string, any>,
  groupId: string,
  userId: string,
  signal: AbortSignal,
  timeoutMs: number,
  retries: number
): Promise<GroupMemberLookupResult> {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const { result, retryable } = await attemptCurrentGroupMemberResult(bot, groupId, userId, signal, timeoutMs)
    if (!retryable || attempt >= retries) return result
    await waitRetryDelay(RETRY_DELAY_MS, signal)
  }
  return Object.freeze({ kind: 'unavailable' })
}

/**
 * By default (`maxAgeMs = 0`) every non-coalesced call performs a live uncached host RPC
 * (`no_cache: true`) and never falls back to member-list caches. Callers that opt into a
 * bounded `maxAgeMs` still fail closed on notice invalidation or clock rewind.
 */
export async function currentGroupMemberResult (
  bot: Record<string, any>,
  groupId: string,
  userId: string,
  signal: AbortSignal,
  options?: GroupMemberLookupOptions
): Promise<GroupMemberLookupResult> {
  if (signal.aborted) throw new DOMException('operation was aborted', 'AbortError')
  const timeoutMs = Number.isFinite(options?.timeoutMs) && (options?.timeoutMs ?? 0) > 0
    ? Math.trunc(options!.timeoutMs!)
    : DEFAULT_MEMBER_LOOKUP_TIMEOUT_MS
  const retries = Number.isSafeInteger(options?.retries) && (options?.retries ?? -1) >= 0
    ? options!.retries!
    : DEFAULT_MEMBER_LOOKUP_RETRIES
  const maxAgeMs = normalizeMaxAgeMs(options?.maxAgeMs)
  const now = options?.now ?? Date.now
  const minValidSeq = currentInvalidationSeq(groupId, userId)
  const hasBotObject = bot !== null && typeof bot === 'object'
  if (!hasBotObject) {
    return await runLookupRetries(bot, groupId, userId, signal, timeoutMs, retries)
  }
  const state = stateForBot(bot)
  const key = JSON.stringify([groupId, userId])
  if (maxAgeMs > 0) {
    const cached = state.cache.get(key)
    if (cached !== undefined) {
      const elapsed = now() - cached.verifiedAtMs
      if (cached.seq >= minValidSeq && elapsed >= 0 && elapsed <= maxAgeMs) {
        state.cache.delete(key)
        state.cache.set(key, cached)
        return Object.freeze({ kind: 'found' as const, member: cached.member })
      }
      state.cache.delete(key)
    }
  }
  const existing = state.inFlight.get(key)
  if (existing !== undefined &&
    existing.startSeq >= minValidSeq &&
    existing.timeoutMs === timeoutMs &&
    existing.retries === retries &&
    !existing.controller.signal.aborted) {
    try {
      return await awaitWithCallerSignal(existing, signal)
    } catch (error) {
      if (signal.aborted || !isAbortError(error)) throw error
    }
  }
  const startSeq = invalidationSeq
  const sharedController = new AbortController()
  const entry: InFlightLookup = {
    startSeq,
    timeoutMs,
    retries,
    controller: sharedController,
    waiters: 0,
    promise: undefined as unknown as Promise<GroupMemberLookupResult>
  }
  const promise = runLookupRetries(bot, groupId, userId, sharedController.signal, timeoutMs, retries)
    .then(result => {
      if (result.kind === 'found' && currentInvalidationSeq(groupId, userId) <= startSeq) {
        storeCachedMember(state.cache, key, {
          member: result.member,
          verifiedAtMs: now(),
          seq: startSeq
        })
      }
      return result
    })
    .finally(() => {
      if (state.inFlight.get(key) === entry) state.inFlight.delete(key)
    })
  promise.catch(() => undefined)
  Object.assign(entry, { promise })
  state.inFlight.set(key, entry)
  return await awaitWithCallerSignal(entry, signal)
}

export async function currentGroupMember (
  bot: Record<string, any>,
  groupId: string,
  userId: string,
  signal: AbortSignal,
  options?: GroupMemberLookupOptions
): Promise<Readonly<{ userId: string; role: 'owner' | 'admin' | 'member'; joinedAt: number }> | null> {
  const result = await currentGroupMemberResult(bot, groupId, userId, signal, options)
  return result.kind === 'found' ? result.member : null
}
