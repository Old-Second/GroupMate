import { createHash } from 'node:crypto'
import {
  formatGroupWhitelistStatus,
  isGroupAllowedForAiFeature
} from '../ai-feature-whitelist.js'
import type { MemoryRetrievalCandidateV2 } from '../../agent/memory/memory-retrieval.js'
import type { ModelUsage } from '../../agent/model/model-adapter.js'
import {
  resolveCognitionRuntimeConfig,
  type CognitionRuntimeConfig
} from './cognition-config.js'
import {
  isSensitiveCognitionText,
  runCognitionDigest,
  runPrivateCognitionDigest,
  type CognitionDigestFailureDetail,
  type CognitionDigestModelPort
} from './cognition-digester.js'
import {
  CognitionStore,
  type BufferedGroupMessage,
  type ExplicitNoteScope,
  type GroupProfileRecord,
  type MemberProfileRecord
} from './cognition-store.js'

export interface CognitionServiceOptions {
  readonly store: CognitionStore
  readonly config: () => Readonly<Record<string, unknown>>
  readonly digestModel?: CognitionDigestModelPort
  readonly isGroupMemoryEnabled?: (accountId: string, groupId: string) => boolean
  readonly isGroupCultureEnabled?: (accountId: string, groupId: string) => boolean
  readonly isUserOptedOut?: (accountId: string, userId: string) => boolean
  readonly isUserAutoDigestDisabled?: (accountId: string, userId: string) => boolean
  readonly now?: () => number
  readonly enableNightlyTimer?: boolean
  readonly quietGapMs?: number
  readonly overlapMessages?: number
  readonly onDiagnostic?: (entry: Readonly<Record<string, unknown>>) => void
}

export interface SaveExplicitNoteResult {
  readonly ok: boolean
  readonly message: string
  readonly noteId?: number
  readonly deduplicated?: boolean
}

const BEIJING_OFFSET_MS = 8 * 3_600_000
const NIGHTLY_CHECK_INTERVAL_MS = 15 * 60_000
const DEFAULT_QUIET_GAP_MS = 10 * 60_000
const DEFAULT_OVERLAP_MESSAGES = 20
const HARD_OVERFLOW_EXTRA_MESSAGES = 150
const MAX_CHUNKS_PER_DIGEST = 8
const CONTENT_FILTER_MIN_SPLIT_SIZE = 20
const CANDIDATE_TTL_MS = 30 * 86_400_000
const MEMBER_PROFILE_STALE_MS = 30 * 86_400_000
const PRIVATE_PROFILE_GROUP_KEY = 'private'
const PRIVATE_MAX_BUFFER = 25
const PRIVATE_HARD_EXTRA = 15
const PRIVATE_MIN_NIGHTLY = 6
const PRIVATE_OVERLAP = 6

function privateBufferKey (userId: string): string {
  return `${PRIVATE_PROFILE_GROUP_KEY}:${userId}`
}

function sha256Hex (value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function beijingParts (ms: number): { readonly day: string; readonly hour: number; readonly minute: number } {
  const d = new Date(ms + BEIJING_OFFSET_MS)
  return Object.freeze({
    day: d.toISOString().slice(0, 10),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes()
  })
}

function normalizeId (value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^\d{1,20}$/.test(trimmed)) return trimmed
  }
  return ''
}

function extractPlainMessageText (event: Record<string, unknown>): string {
  if (typeof event.raw_message === 'string' && event.raw_message.trim() !== '') {
    const stripped = event.raw_message.replace(/\[CQ:[^\]]+\]/g, ' ').replace(/\s+/gu, ' ').trim()
    if (stripped !== '') return stripped
  }
  if (Array.isArray(event.message)) {
    const parts: string[] = []
    for (const seg of event.message) {
      if (seg !== null && typeof seg === 'object' && (seg as Record<string, unknown>).type === 'text') {
        const text = (seg as Record<string, unknown>).text ?? ((seg as Record<string, unknown>).data as Record<string, unknown> | undefined)?.text
        if (typeof text === 'string' && text.trim() !== '') parts.push(text.trim())
      }
    }
    const joined = parts.join(' ').replace(/\s+/gu, ' ').trim()
    if (joined !== '') return joined
  }
  if (typeof event.msg === 'string') return event.msg.replace(/\s+/gu, ' ').trim()
  return ''
}

function extractSpeakerName (event: Record<string, unknown>): string {
  const sender = event.sender !== null && typeof event.sender === 'object'
    ? event.sender as Record<string, unknown>
    : {}
  const candidate = [sender.card, sender.nickname, event.nickname]
    .find(v => typeof v === 'string' && v.trim() !== '') as string | undefined
  if (candidate === undefined) return ''
  return [...candidate.trim()].slice(0, 24).join('')
}

function estimateTokens (text: string): number {
  return Math.max(1, Math.min(2_400, Math.ceil(Buffer.byteLength(text, 'utf8') / 2.5)))
}

function normalizeHistoryCursor (value: unknown): string | number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed !== '' && !/^-\d+$/.test(trimmed)) return trimmed
  }
  return null
}

function historyMessageKey (raw: Record<string, unknown>, fallbackIndex: number): string {
  const mid = raw.message_id ?? raw.messageId
  if (mid !== undefined && mid !== null && String(mid).trim() !== '') return `id:${String(mid)}`
  const seq = raw.message_seq ?? raw.seq
  if (seq !== undefined && seq !== null && String(seq).trim() !== '') return `seq:${String(seq)}`
  const uid = normalizeId(raw.user_id ?? (raw.sender as Record<string, unknown> | undefined)?.user_id)
  const time = Number(raw.time) || 0
  return `fb:${time}:${uid}:${fallbackIndex}`
}

function historyMessageSortTime (raw: Record<string, unknown>): number {
  const t = Number(raw.time)
  if (Number.isFinite(t) && t > 0) return t < 1e12 ? t * 1000 : t
  const seq = Number(raw.message_seq ?? raw.seq)
  return Number.isFinite(seq) ? seq : 0
}

/**
 * Fetches up to `targetCount` recent group messages by walking backwards via
 * OneBot v11 `message_seq` pagination. Handles both inclusive and exclusive
 * cursor semantics without skipping messages or looping infinitely.
 */
export async function fetchPaginatedGroupHistory (input: Readonly<{
  readonly getChatHistory: (cursor: string | number, count: number) => Promise<unknown>
  readonly initialCursor: string | number
  readonly targetCount: number
  readonly pageSize?: number
  readonly maxPages?: number
}>): Promise<readonly unknown[]> {
  const target = Math.max(1, Math.min(2_000, Math.floor(input.targetCount)))
  const pageSize = Math.max(10, Math.min(100, input.pageSize ?? 100))
  const maxPages = Math.max(1, Math.min(30, input.maxPages ?? Math.min(30, Math.ceil(target / 20) + 2)))

  const seen = new Set<string>()
  const collected: Record<string, unknown>[] = []
  let cursor: string | number = input.initialCursor

  for (let page = 0; page < maxPages && collected.length < target; page += 1) {
    const remaining = target - collected.length
    const requestCount = Math.min(pageSize, remaining + 1)
    let rawPage: unknown
    try {
      rawPage = await input.getChatHistory(cursor, requestCount)
    } catch {
      break
    }
    if (!Array.isArray(rawPage) || rawPage.length === 0) break

    let addedThisPage = 0
    let oldestCursor: string | number | null = null
    let oldestTime = Number.POSITIVE_INFINITY
    let oldestNumericSeq = Number.POSITIVE_INFINITY

    for (let i = 0; i < rawPage.length; i += 1) {
      const item = rawPage[i]
      if (item === null || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const key = historyMessageKey(rec, page * 1000 + i)
      if (!seen.has(key)) {
        seen.add(key)
        collected.push(rec)
        addedThisPage += 1
      }
      const itemCursor = normalizeHistoryCursor(rec.message_seq ?? rec.seq ?? rec.message_id)
      const seqNum = Number(rec.message_seq ?? rec.seq)
      const t = historyMessageSortTime(rec)
      if (Number.isSafeInteger(seqNum) && seqNum > 0) {
        if (seqNum < oldestNumericSeq) {
          oldestNumericSeq = seqNum
          oldestCursor = seqNum
        }
      } else if (itemCursor !== null && t < oldestTime) {
        oldestTime = t
        oldestCursor = itemCursor
      }
    }

    if (addedThisPage === 0 || oldestCursor === null) break
    if (String(oldestCursor) === String(cursor)) {
      if (Number.isSafeInteger(oldestNumericSeq) && oldestNumericSeq > 1) {
        cursor = oldestNumericSeq - 1
      } else {
        break
      }
    } else {
      cursor = oldestCursor
    }
  }

  collected.sort((a, b) => {
    const dt = historyMessageSortTime(a) - historyMessageSortTime(b)
    if (dt !== 0) return dt
    const sa = Number(a.message_seq ?? a.seq) || 0
    const sb = Number(b.message_seq ?? b.seq) || 0
    return sa - sb
  })
  return Object.freeze(collected.slice(-target))
}

export class CognitionService {
  readonly #store: CognitionStore
  readonly #config: () => Readonly<Record<string, unknown>>
  readonly #digestModel: CognitionDigestModelPort | undefined
  readonly #isGroupMemoryEnabled: ((accountId: string, groupId: string) => boolean) | undefined
  readonly #isGroupCultureEnabled: ((accountId: string, groupId: string) => boolean) | undefined
  readonly #isUserOptedOut: ((accountId: string, userId: string) => boolean) | undefined
  readonly #isUserAutoDigestDisabled: ((accountId: string, userId: string) => boolean) | undefined
  readonly #now: () => number
  readonly #quietGapMs: number
  readonly #overlapMessages: number
  readonly #onDiagnostic: ((entry: Readonly<Record<string, unknown>>) => void) | undefined
  #nightlyTimer: ReturnType<typeof setInterval> | null = null
  #quietTimers = new Map<string, ReturnType<typeof setTimeout>>()
  #inFlightGroups = new Set<string>()
  #scopeEpoch = new Map<string, number>()
  #activeTasks = new Set<Promise<void>>()
  #lastAccountId = ''
  #nightlyRunning = false
  #closed = false

  #epochOf (scopeKey: string): number {
    return this.#scopeEpoch.get(scopeKey) ?? 0
  }

  #bumpEpoch (scopeKey: string): void {
    this.#scopeEpoch.set(scopeKey, this.#epochOf(scopeKey) + 1)
  }

  constructor (options: CognitionServiceOptions) {
    this.#store = options.store
    this.#config = options.config
    this.#digestModel = options.digestModel
    this.#isGroupMemoryEnabled = options.isGroupMemoryEnabled
    this.#isGroupCultureEnabled = options.isGroupCultureEnabled
    this.#isUserOptedOut = options.isUserOptedOut
    this.#isUserAutoDigestDisabled = options.isUserAutoDigestDisabled
    this.#now = options.now ?? (() => Date.now())
    this.#quietGapMs = options.quietGapMs ?? DEFAULT_QUIET_GAP_MS
    this.#overlapMessages = options.overlapMessages ?? DEFAULT_OVERLAP_MESSAGES
    this.#onDiagnostic = options.onDiagnostic

    if (options.enableNightlyTimer !== false && options.digestModel !== undefined) {
      this.#nightlyTimer = setInterval(() => {
        if (this.#closed) return
        void this.runNightlyDigestIfDue().catch(() => undefined)
      }, NIGHTLY_CHECK_INTERVAL_MS)
      if (typeof this.#nightlyTimer.unref === 'function') {
        this.#nightlyTimer.unref()
      }
    }
  }

  get store (): CognitionStore {
    return this.#store
  }

  currentConfig (): CognitionRuntimeConfig {
    return resolveCognitionRuntimeConfig(this.#config())
  }

  close (): void {
    if (this.#closed) return
    this.#closed = true
    if (this.#nightlyTimer !== null) {
      clearInterval(this.#nightlyTimer)
      this.#nightlyTimer = null
    }
    for (const timer of this.#quietTimers.values()) clearTimeout(timer)
    this.#quietTimers.clear()
    this.#store.close()
  }

  #clearQuietTimer (groupId: string): void {
    const existing = this.#quietTimers.get(groupId)
    if (existing !== undefined) {
      clearTimeout(existing)
      this.#quietTimers.delete(groupId)
    }
  }

  #scheduleQuietDigest (groupId: string, accountId: string): void {
    if (this.#closed || this.#digestModel === undefined) return
    this.#clearQuietTimer(groupId)
    const timer = setTimeout(() => {
      this.#quietTimers.delete(groupId)
      if (this.#closed || this.#inFlightGroups.has(groupId)) return
      this.#trackTask(this.digestGroup(groupId, accountId).then(() => undefined))
    }, this.#quietGapMs)
    if (typeof timer.unref === 'function') timer.unref()
    this.#quietTimers.set(groupId, timer)
  }

  #schedulePrivateQuietDigest (userId: string, accountId: string): void {
    const scopeKey = privateBufferKey(userId)
    if (this.#closed || this.#digestModel === undefined) return
    this.#clearQuietTimer(scopeKey)
    const timer = setTimeout(() => {
      this.#quietTimers.delete(scopeKey)
      if (this.#closed || this.#inFlightGroups.has(scopeKey)) return
      this.#trackTask(this.digestPrivateUser(userId, accountId).then(() => undefined))
    }, this.#quietGapMs)
    if (typeof timer.unref === 'function') timer.unref()
    this.#quietTimers.set(scopeKey, timer)
  }

  async waitForIdle (): Promise<void> {
    if (this.#activeTasks.size === 0) return
    await Promise.allSettled([...this.#activeTasks])
  }

  isGroupAllowedByWhitelist (groupId: string): boolean {
    return isGroupAllowedForAiFeature(this.#config(), 'cognition', groupId)
  }

  observeGroupEvent (event: unknown): void {
    if (this.#closed || event === null || typeof event !== 'object') return
    const cfg = this.currentConfig()
    if (!cfg.enabled) return
    const ev = event as Record<string, unknown>
    const groupId = normalizeId(ev.group_id)
    const userId = normalizeId(ev.user_id)
    const accountId = normalizeId(ev.self_id ?? (ev.bot as Record<string, unknown> | undefined)?.uin)
    if (accountId !== '') this.#lastAccountId = accountId
    if (groupId === '' || userId === '') return
    if (accountId !== '' && userId === accountId) return
    if (!this.isGroupAllowedByWhitelist(groupId)) return
    if (this.#isGroupMemoryEnabled !== undefined && !this.#isGroupMemoryEnabled(accountId, groupId)) return

    const text = extractPlainMessageText(ev)
    if (text === '' || text.startsWith('#') || text.length < 2) return
    const clipped = [...text].slice(0, 180).join('')
    if (isSensitiveCognitionText(clipped)) return

    const newCount = this.#store.appendMessage({
      groupId,
      userId,
      speakerName: extractSpeakerName(ev),
      text: clipped,
      observedAtMs: this.#now(),
      maxBufferPerGroup: cfg.maxMessages
    })

    if (this.#digestModel !== undefined && !this.#inFlightGroups.has(groupId)) {
      if (newCount >= cfg.maxMessages + HARD_OVERFLOW_EXTRA_MESSAGES) {
        // Hard cap reached during nonstop chat: flush immediately (tail overlap keeps continuity)
        this.#clearQuietTimer(groupId)
        this.#trackTask(this.digestGroup(groupId, accountId).then(() => undefined))
      } else if (newCount >= cfg.maxMessages) {
        // Wait for a brief quiet gap so active conversations finish cleanly before cutting
        this.#scheduleQuietDigest(groupId, accountId)
      }
    }
  }

  #trackTask (promise: Promise<void>): void {
    const tracked = promise.catch(() => undefined).finally(() => {
      this.#activeTasks.delete(tracked)
    })
    this.#activeTasks.add(tracked)
  }

  #isUserExcludedFromAutoDigest (accountId: string, userId: string): boolean {
    if (this.#isUserOptedOut !== undefined && this.#isUserOptedOut(accountId, userId)) return true
    if (this.#isUserAutoDigestDisabled !== undefined && this.#isUserAutoDigestDisabled(accountId, userId)) return true
    return false
  }

  observePrivateTurn (input: Readonly<{
    readonly accountId: string
    readonly userId: string
    readonly displayName?: string
    readonly text: string
  }>): void {
    if (this.#closed) return
    const cfg = this.currentConfig()
    if (!cfg.enabled) return
    const userId = normalizeId(input.userId)
    const accountId = normalizeId(input.accountId)
    if (accountId !== '') this.#lastAccountId = accountId
    if (userId === '') return
    if (accountId !== '' && userId === accountId) return
    if (this.#isUserExcludedFromAutoDigest(accountId, userId)) return

    const cleaned = input.text.replace(/\s+/gu, ' ').trim()
    if (cleaned === '' || cleaned.startsWith('#') || cleaned.length < 2) return
    const clipped = [...cleaned].slice(0, 180).join('')
    if (isSensitiveCognitionText(clipped)) return

    const scopeKey = privateBufferKey(userId)
    const triggerAt = Math.min(cfg.maxMessages, PRIVATE_MAX_BUFFER)
    const speakerName = typeof input.displayName === 'string'
      ? [...input.displayName.trim()].slice(0, 24).join('')
      : ''
    const newCount = this.#store.appendMessage({
      groupId: scopeKey,
      userId,
      speakerName,
      text: clipped,
      observedAtMs: this.#now(),
      maxBufferPerGroup: triggerAt
    })

    if (this.#digestModel !== undefined && !this.#inFlightGroups.has(scopeKey)) {
      if (newCount >= triggerAt + PRIVATE_HARD_EXTRA) {
        this.#clearQuietTimer(scopeKey)
        this.#trackTask(this.digestPrivateUser(userId, accountId).then(() => undefined))
      } else if (newCount >= triggerAt) {
        this.#schedulePrivateQuietDigest(userId, accountId)
      }
    }
  }

  async digestPrivateUser (userIdRaw: string, accountId = ''): Promise<boolean> {
    const userId = normalizeId(userIdRaw)
    if (this.#closed || this.#digestModel === undefined || userId === '') return false
    const scopeKey = privateBufferKey(userId)
    if (this.#inFlightGroups.has(scopeKey)) return false
    const cfg = this.currentConfig()
    if (!cfg.enabled) return false
    if (this.#isUserExcludedFromAutoDigest(accountId, userId)) return false

    this.#clearQuietTimer(scopeKey)
    this.#inFlightGroups.add(scopeKey)
    const startEpoch = this.#epochOf(scopeKey)
    const userEpoch = this.#epochOf(`user:${userId}`)
    try {
      const overlap = Math.min(this.#overlapMessages, PRIVATE_OVERLAP)
      const chunkLimit = Math.min(cfg.maxMessages, PRIVATE_MAX_BUFFER) + PRIVATE_HARD_EXTRA
      const lastDigestedId = this.#store.getDigestState(scopeKey)?.lastDigestedMessageId ?? 0
      const window = typeof this.#store.takeDigestWindow === 'function'
        ? this.#store.takeDigestWindow(scopeKey, lastDigestedId, overlap, chunkLimit)
        : (() => {
            const allBuffered = this.#store.takeBufferedMessages(scopeKey, chunkLimit + overlap)
            return {
              contextMessages: allBuffered.filter(m => m.id <= lastDigestedId).slice(-overlap),
              pendingMessages: allBuffered.filter(m => m.id > lastDigestedId)
            }
          })()
      const contextMessages = window.contextMessages
      const messages = window.pendingMessages
      if (messages.length === 0) return false

      const existing = this.#store.getMemberProfile(PRIVATE_PROFILE_GROUP_KEY, userId)
      const latestSpeakerName = [...messages].reverse().find(m => m.speakerName !== '')?.speakerName ??
        existing?.displayName ?? ''

      let failureReason: string | null = null
      let failureDetail: CognitionDigestFailureDetail | undefined
      let lastFinishReason: string | undefined
      let lastIn: number | null = null
      let lastOut: number | null = null
      const result = await runPrivateCognitionDigest({
        contextMessages,
        messages,
        existingSummary: existing?.summary ?? '',
        displayName: latestSpeakerName,
        maxChars: cfg.memberProfileMaxChars,
        port: Object.freeze({
          ...this.#digestModel,
          onUsage: (usage: ModelUsage | undefined, messageCount: number, finishReason?: string) => {
            lastFinishReason = finishReason
            lastIn = usage?.inputTokens ?? null
            lastOut = usage?.outputTokens ?? null
            this.#digestModel?.onUsage?.(usage, messageCount, finishReason)
          },
          onFailure: (reason: string, detail?: CognitionDigestFailureDetail) => {
            failureReason = reason
            failureDetail = detail
            this.#digestModel?.onFailure?.(reason, detail)
          }
        })
      })
      if (result === null || this.#closed ||
        this.#epochOf(scopeKey) !== startEpoch || this.#epochOf(`user:${userId}`) !== userEpoch) {
        this.#onDiagnostic?.(Object.freeze({
          action: 'private_digest_failed',
          messageCount: messages.length,
          failureReason: failureReason ?? (this.#closed ? 'closed' : (this.#epochOf(scopeKey) !== startEpoch || this.#epochOf(`user:${userId}`) !== userEpoch ? 'scope_cleared' : 'unknown')),
          ...(failureDetail ?? {})
        }))
        if (!this.#closed && failureDetail?.finishReason === 'content_filter' &&
          this.#epochOf(scopeKey) === startEpoch && this.#epochOf(`user:${userId}`) === userEpoch) {
          const nowMs = this.#now()
          const lastId = messages.at(-1)!.id
          this.#store.markDigested(scopeKey, beijingParts(nowMs).day, nowMs, lastId)
          this.#store.pruneKeepingOverlap(scopeKey, lastId, 0)
          this.#onDiagnostic?.(Object.freeze({
            action: 'private_digest_content_filter_skipped',
            messageCount: messages.length,
            finishReason: 'content_filter'
          }))
        }
        return false
      }

      const nowMs = this.#now()
      this.#store.upsertMemberProfile({
        groupId: PRIVATE_PROFILE_GROUP_KEY,
        userId,
        displayName: latestSpeakerName || '本人',
        summary: result.summary,
        updatedAtMs: nowMs
      })
      const lastId = messages.at(-1)!.id
      this.#store.markDigested(scopeKey, beijingParts(nowMs).day, nowMs, lastId)
      this.#store.pruneKeepingOverlap(scopeKey, lastId, overlap)
      this.#onDiagnostic?.(Object.freeze({
        action: 'private_digest_completed',
        messageCount: messages.length,
        contextOverlapCount: contextMessages.length,
        ...(lastFinishReason === undefined ? {} : { finishReason: lastFinishReason }),
        inputTokens: lastIn,
        outputTokens: lastOut
      }))
      return true
    } finally {
      this.#inFlightGroups.delete(scopeKey)
    }
  }

  async runNightlyDigestIfDue (accountId = ''): Promise<number> {
    if (this.#closed || this.#digestModel === undefined || this.#nightlyRunning) return 0
    this.#nightlyRunning = true
    try {
      const resolvedAccountId = normalizeId(accountId) || this.#lastAccountId
      if (resolvedAccountId !== '') this.#lastAccountId = resolvedAccountId
      if (resolvedAccountId === '') return 0
      const cfg = this.currentConfig()
      if (!cfg.enabled) return 0
      const nowMs = this.#now()
      const bj = beijingParts(nowMs)
      if (bj.hour !== cfg.nightlyHour || bj.minute < 25) return 0

      const privateThreshold = Math.min(cfg.minMessages, PRIVATE_MIN_NIGHTLY)
      const scopes = this.#store.listGroupsWithBuffer(privateThreshold)
      let digested = 0
      for (const scopeKey of scopes) {
        if (this.#closed) break
        const state = this.#store.getDigestState(scopeKey)
        if (state?.lastDigestDay === bj.day) continue
        const latestMs = this.#store.latestMessageObservedAtMs(scopeKey)
        if (latestMs !== null && nowMs - latestMs < this.#quietGapMs && bj.minute < 50) continue

        if (scopeKey.startsWith(`${PRIVATE_PROFILE_GROUP_KEY}:`)) {
          const userId = normalizeId(scopeKey.slice(PRIVATE_PROFILE_GROUP_KEY.length + 1))
          if (userId === '') continue
          if (this.#store.countNewBuffered(scopeKey) < privateThreshold) continue
          if (this.#isUserExcludedFromAutoDigest(resolvedAccountId, userId)) continue
          const ok = await this.digestPrivateUser(userId, resolvedAccountId)
          if (ok) digested += 1
          continue
        }

        if (this.#store.countNewBuffered(scopeKey) < cfg.minMessages) continue
        if (!this.isGroupAllowedByWhitelist(scopeKey)) continue
        if (this.#isGroupMemoryEnabled !== undefined &&
          !this.#isGroupMemoryEnabled(resolvedAccountId, scopeKey)) continue
        const ok = await this.digestGroup(scopeKey, resolvedAccountId, { markNightlyDay: true })
        if (ok) digested += 1
      }
      return digested
    } finally {
      this.#nightlyRunning = false
    }
  }

  async #runSingleGroupSlice (input: Readonly<{
    readonly groupId: string
    readonly accountId: string
    readonly cfg: CognitionRuntimeConfig
    readonly contextMessages: readonly BufferedGroupMessage[]
    readonly messages: readonly BufferedGroupMessage[]
    readonly chunkIndex: number
    readonly hasMorePending: boolean
    readonly markNightlyDay: boolean
    readonly prevDigestDay: string
    readonly startEpoch: number
    readonly userEpochs: ReadonlyMap<string, number>
  }>): Promise<'completed' | 'content_filter' | 'failed'> {
    const excludedUserIds = new Set<string>()
    if (this.#isUserOptedOut !== undefined || this.#isUserAutoDigestDisabled !== undefined) {
      for (const msg of [...input.contextMessages, ...input.messages]) {
        if (this.#isUserExcludedFromAutoDigest(input.accountId, msg.userId)) {
          excludedUserIds.add(msg.userId)
        }
      }
    }

    const existingGroupProfile = this.#store.getGroupProfile(input.groupId)
    const existingMemberProfiles = this.#store.listMemberProfiles(input.groupId, 40)

    let failureReason: string | null = null
    let failureDetail: CognitionDigestFailureDetail | undefined
    let lastFinishReason: string | undefined
    let lastIn: number | null = null
    let lastOut: number | null = null
    const result = await runCognitionDigest({
      contextMessages: input.contextMessages,
      messages: input.messages,
      existingGroupProfile,
      existingMemberProfiles,
      excludedUserIds,
      groupProfileMaxChars: input.cfg.groupProfileMaxChars,
      memberProfileMaxChars: input.cfg.memberProfileMaxChars,
      port: Object.freeze({
        ...this.#digestModel!,
        onUsage: (usage: ModelUsage | undefined, messageCount: number, finishReason?: string) => {
          lastFinishReason = finishReason
          lastIn = usage?.inputTokens ?? null
          lastOut = usage?.outputTokens ?? null
          this.#digestModel?.onUsage?.(usage, messageCount, finishReason)
        },
        onFailure: (reason: string, detail?: CognitionDigestFailureDetail) => {
          failureReason = reason
          failureDetail = detail
          this.#digestModel?.onFailure?.(reason, detail)
        }
      })
    })
    if (result === null || this.#closed || this.#epochOf(input.groupId) !== input.startEpoch) {
      this.#onDiagnostic?.(Object.freeze({
        action: 'digest_failed',
        chunkIndex: input.chunkIndex,
        hasMorePending: input.hasMorePending,
        messageCount: input.messages.length,
        failureReason: failureReason ?? (this.#closed ? 'closed' : (this.#epochOf(input.groupId) !== input.startEpoch ? 'scope_cleared' : 'unknown')),
        ...(failureDetail ?? {})
      }))
      return !this.#closed && this.#epochOf(input.groupId) === input.startEpoch &&
        failureDetail?.finishReason === 'content_filter'
        ? 'content_filter'
        : 'failed'
    }

    const nowMs = this.#now()
    if (result.groupProfile !== null) {
      this.#store.upsertGroupProfile({
        groupId: input.groupId,
        summary: result.groupProfile.summary,
        culture: result.groupProfile.culture,
        topics: result.groupProfile.topics,
        styleNotes: result.groupProfile.styleNotes,
        updatedAtMs: nowMs,
        addedMessages: input.messages.length
      })
    }
    for (const mp of result.memberProfiles) {
      if (excludedUserIds.has(mp.userId)) continue
      if (this.#epochOf(`user:${mp.userId}`) !== (input.userEpochs.get(mp.userId) ?? 0)) continue
      this.#store.upsertMemberProfile({
        groupId: input.groupId,
        userId: mp.userId,
        displayName: mp.displayName,
        summary: mp.summary,
        updatedAtMs: nowMs
      })
    }

    const lastId = input.messages.at(-1)!.id
    const digestDay = input.markNightlyDay && !input.hasMorePending
      ? beijingParts(nowMs).day
      : input.prevDigestDay
    this.#store.markDigested(input.groupId, digestDay, nowMs, lastId)
    this.#store.pruneKeepingOverlap(input.groupId, lastId, this.#overlapMessages)
    this.#onDiagnostic?.(Object.freeze({
      action: 'digest_completed',
      chunkIndex: input.chunkIndex,
      hasMorePending: input.hasMorePending,
      messageCount: input.messages.length,
      contextOverlapCount: input.contextMessages.length,
      updatedGroupProfile: result.groupProfile !== null,
      updatedMembers: result.memberProfiles.length,
      ...(lastFinishReason === undefined ? {} : { finishReason: lastFinishReason }),
      inputTokens: lastIn,
      outputTokens: lastOut
    }))
    return 'completed'
  }

  async digestGroup (
    groupId: string,
    accountId = '',
    options?: Readonly<{ readonly markNightlyDay?: boolean }>
  ): Promise<boolean> {
    if (this.#closed || this.#digestModel === undefined || groupId === '') return false
    if (this.#inFlightGroups.has(groupId)) return false
    const cfg = this.currentConfig()
    if (!cfg.enabled) return false
    if (!this.isGroupAllowedByWhitelist(groupId)) return false
    if (this.#isGroupMemoryEnabled !== undefined && accountId !== '' &&
      !this.#isGroupMemoryEnabled(accountId, groupId)) return false

    const markNightlyDay = options?.markNightlyDay === true
    const chunkSize = Math.max(20, cfg.maxMessages)

    this.#clearQuietTimer(groupId)
    this.#inFlightGroups.add(groupId)
    const startEpoch = this.#epochOf(groupId)
    try {
      let anyDigested = false
      for (let chunkIndex = 0; chunkIndex < MAX_CHUNKS_PER_DIGEST; chunkIndex += 1) {
        if (this.#closed) break
        const prevState = this.#store.getDigestState(groupId)
        const lastDigestedId = prevState?.lastDigestedMessageId ?? 0
        const prevDigestDay = prevState?.lastDigestDay ?? ''
        const { contextMessages, pendingMessages } = this.#store.takeDigestWindow(
          groupId,
          lastDigestedId,
          this.#overlapMessages,
          chunkSize + 1
        )
        if (pendingMessages.length === 0) {
          if (chunkIndex === 0) return false
          break
        }
        const hasMorePending = pendingMessages.length > chunkSize
        const messages = hasMorePending ? pendingMessages.slice(0, chunkSize) : pendingMessages

        const skipFilteredSlice = (slice: readonly BufferedGroupMessage[], isFinalSlice: boolean): void => {
          const nowMs = this.#now()
          const lastId = slice.at(-1)!.id
          const currentDigestDay = this.#store.getDigestState(groupId)?.lastDigestDay ?? prevDigestDay
          const digestDay = markNightlyDay && isFinalSlice && !hasMorePending
            ? beijingParts(nowMs).day
            : currentDigestDay
          this.#store.markDigested(groupId, digestDay, nowMs, lastId)
          this.#store.pruneKeepingOverlap(groupId, lastId, 0)
          this.#onDiagnostic?.(Object.freeze({
            action: 'digest_content_filter_skipped',
            chunkIndex,
            hasMorePending: hasMorePending || !isFinalSlice,
            messageCount: slice.length,
            finishReason: 'content_filter'
          }))
        }

        const userEpochs = new Map<string, number>()
        for (const msg of [...contextMessages, ...messages]) {
          userEpochs.set(msg.userId, this.#epochOf(`user:${msg.userId}`))
        }
        const outcome = await this.#runSingleGroupSlice({
          groupId,
          accountId,
          cfg,
          contextMessages,
          messages,
          chunkIndex,
          hasMorePending,
          markNightlyDay,
          prevDigestDay,
          startEpoch,
          userEpochs
        })
        if (outcome === 'failed') return false
        if (outcome === 'completed') {
          anyDigested = true
        } else if (messages.length >= CONTENT_FILTER_MIN_SPLIT_SIZE * 2) {
          const mid = Math.floor(messages.length / 2)
          const halves: readonly (readonly BufferedGroupMessage[])[] = [
            messages.slice(0, mid),
            messages.slice(mid)
          ]
          for (let h = 0; h < halves.length; h += 1) {
            const half = halves[h]!
            const isFinalSlice = h === halves.length - 1
            const currentDigestDay = this.#store.getDigestState(groupId)?.lastDigestDay ?? prevDigestDay
            const halfOutcome = await this.#runSingleGroupSlice({
              groupId,
              accountId,
              cfg,
              contextMessages: Object.freeze([]),
              messages: half,
              chunkIndex,
              hasMorePending: hasMorePending || !isFinalSlice,
              markNightlyDay,
              prevDigestDay: currentDigestDay,
              startEpoch,
              userEpochs
            })
            if (halfOutcome === 'failed') return false
            if (halfOutcome === 'completed') {
              anyDigested = true
            } else {
              skipFilteredSlice(half, isFinalSlice)
            }
          }
        } else {
          skipFilteredSlice(messages, true)
        }
        if (!hasMorePending) break
      }
      return anyDigested
    } finally {
      this.#inFlightGroups.delete(groupId)
    }
  }

  seedHistoryMessages (
    groupId: string,
    accountId: string,
    history: readonly unknown[]
  ): number {
    if (this.#closed || groupId === '' || history.length === 0) return 0
    const cfg = this.currentConfig()
    if (!cfg.enabled) return 0
    if (!this.isGroupAllowedByWhitelist(groupId)) return 0
    if (this.#isGroupMemoryEnabled !== undefined && accountId !== '' &&
      !this.#isGroupMemoryEnabled(accountId, groupId)) return 0

    let added = 0
    const fallbackNow = this.#now()
    const existingKeys = new Set(
      this.#store.takeBufferedMessages(groupId, cfg.maxMessages + HARD_OVERFLOW_EXTRA_MESSAGES)
        .map(m => `${m.userId}\u0000${m.text}`)
    )
    for (const raw of history) {
      if (raw === null || typeof raw !== 'object') continue
      const item = raw as Record<string, unknown>
      const userId = normalizeId(item.user_id ?? (item.sender as Record<string, unknown> | undefined)?.user_id)
      if (userId === '' || (accountId !== '' && userId === accountId)) continue
      const text = extractPlainMessageText(item)
      if (text === '' || text.startsWith('#') || text.length < 2) continue
      const clipped = [...text].slice(0, 180).join('')
      if (isSensitiveCognitionText(clipped)) continue
      const dedupeKey = `${userId}\u0000${clipped}`
      if (existingKeys.has(dedupeKey)) continue
      existingKeys.add(dedupeKey)
      const rawTime = Number(item.time)
      const observedAtMs = Number.isFinite(rawTime) && rawTime > 0
        ? (rawTime < 1e12 ? Math.floor(rawTime * 1000) : Math.floor(rawTime))
        : fallbackNow
      this.#store.appendMessage({
        groupId,
        userId,
        speakerName: extractSpeakerName(item),
        text: clipped,
        observedAtMs,
        maxBufferPerGroup: Math.max(cfg.maxMessages, history.length)
      })
      added += 1
    }
    return added
  }

  deleteNote (input: Readonly<{
    readonly scope: ExplicitNoteScope
    readonly groupId: string
    readonly userId: string
    readonly noteId: number
  }>): { readonly ok: boolean; readonly message: string } {
    if (this.#closed) return Object.freeze({ ok: false, message: '笔记服务未运行。' })
    if (!Number.isSafeInteger(input.noteId) || input.noteId <= 0) {
      return Object.freeze({ ok: false, message: '请提供有效的笔记编号（正整数）。' })
    }
    const deleted = this.#store.deleteExplicitNote(input.noteId, input.scope, input.groupId, input.userId)
    return deleted
      ? Object.freeze({ ok: true, message: `已删除${input.scope === 'group' ? '群' : '个人'}笔记 #${input.noteId}。` })
      : Object.freeze({ ok: false, message: `未找到编号 #${input.noteId} 的${input.scope === 'group' ? '群' : '个人'}笔记。` })
  }

  saveNote (input: Readonly<{
    readonly scope: ExplicitNoteScope
    readonly accountId: string
    readonly groupId: string
    readonly userId: string
    readonly content: string
  }>): SaveExplicitNoteResult {
    if (this.#closed) return Object.freeze({ ok: false, message: '笔记服务未运行。' })
    const cfg = this.currentConfig()
    if (!cfg.enabled) return Object.freeze({ ok: false, message: '认知与笔记功能当前已关闭。' })
    const cleaned = input.content.replace(/\s+/gu, ' ').trim()
    if (cleaned === '') return Object.freeze({ ok: false, message: '要记住的内容不能为空。' })
    if ([...cleaned].length > 200 || Buffer.byteLength(cleaned, 'utf8') > 800) {
      return Object.freeze({ ok: false, message: '单条笔记不能超过 200 字（或 800 字节），请精简后再保存。' })
    }
    if (isSensitiveCognitionText(cleaned)) {
      return Object.freeze({ ok: false, message: '包含密钥、密码或验证码等敏感凭据，已拒绝保存。' })
    }
    if (input.scope === 'group') {
      if (input.groupId === '') return Object.freeze({ ok: false, message: '群笔记仅支持在群聊中保存。' })
      if (!this.isGroupAllowedByWhitelist(input.groupId)) {
        return Object.freeze({ ok: false, message: '本群未在群认知白名单内，当前无法保存群笔记。' })
      }
      if (this.#isGroupMemoryEnabled !== undefined && !this.#isGroupMemoryEnabled(input.accountId, input.groupId)) {
        return Object.freeze({ ok: false, message: '本群已关闭群记忆，无法保存群笔记。' })
      }
    } else {
      if (input.userId === '') return Object.freeze({ ok: false, message: '无法识别当前发言人身份。' })
      if (this.#isUserOptedOut !== undefined && this.#isUserOptedOut(input.accountId, input.userId)) {
        return Object.freeze({ ok: false, message: '你已关闭个人长期记忆，如需保存请先发送「#长期记忆 开启」。' })
      }
    }
    const saved = this.#store.saveExplicitNote({
      scopeKind: input.scope,
      groupId: input.groupId,
      userId: input.userId,
      content: cleaned,
      source: 'tool',
      maxNotes: cfg.maxNotesPerScope,
      nowMs: this.#now()
    })
    return Object.freeze({
      ok: true,
      noteId: saved.record.id,
      deduplicated: saved.deduplicated,
      message: saved.deduplicated
        ? `已更新已有${input.scope === 'group' ? '群' : '个人'}笔记 #${saved.record.id}。`
        : `已记下${input.scope === 'group' ? '群' : '个人'}笔记 #${saved.record.id}。`
    })
  }

  /**
   * Projects Core Memory (group cognition profile + active speaker profile) and
   * matched/recent explicit notes into standard `MemoryRetrievalCandidateV2` items
   * so they flow through the existing untrusted memory projection seam.
   */
  buildRetrievalCandidates (input: Readonly<{
    readonly accountId: string
    readonly isGroup: boolean
    readonly groupId: string
    readonly groupName: string | null
    readonly userId: string
    readonly displayName: string | null
    readonly queryText: string
    readonly groupEnabled: boolean
    readonly groupCultureEnabled?: boolean
    readonly personalOptedOut: boolean
    readonly maxExplicitNotesPerScope?: number
  }>): readonly MemoryRetrievalCandidateV2[] {
    if (this.#closed) return Object.freeze([])
    const cfg = this.currentConfig()
    if (!cfg.enabled) return Object.freeze([])
    const nowMs = this.#now()
    const cultureEnabled = input.groupCultureEnabled ?? (
      this.#isGroupCultureEnabled !== undefined && input.isGroup && input.groupId !== ''
        ? this.#isGroupCultureEnabled(input.accountId, input.groupId)
        : true
    )
    const explicitNoteLimit = Math.max(1, Math.min(200, input.maxExplicitNotesPerScope ?? 4))
    const actorUserId = normalizeId(input.userId) || normalizeId(input.accountId) || '10000'
    const validGroupId = normalizeId(input.groupId)
    const scene = input.isGroup && validGroupId !== ''
      ? Object.freeze({
          kind: 'group' as const,
          groupId: validGroupId,
          groupLifecycleId: `cognition-group-${validGroupId}`,
          groupName: input.groupName
        })
      : Object.freeze({ kind: 'private' as const })

    const candidates: MemoryRetrievalCandidateV2[] = []
    let rank = 1

    const sanitizeCandidateText = (value: string): string => {
      const normalized = value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, '')
        .normalize('NFC')
        .trim()
      if (Buffer.byteLength(normalized, 'utf8') <= 4_000) return normalized
      let out = ''
      let bytes = 0
      for (const ch of normalized) {
        const b = Buffer.byteLength(ch, 'utf8')
        if (bytes + b > 4_000) break
        out += ch
        bytes += b
      }
      return out.trim()
    }

    const pushCandidate = (spec: Readonly<{
      readonly idSeed: string
      readonly namespaceSeed: string
      readonly kind: MemoryRetrievalCandidateV2['kind']
      readonly sensitivity: 'group' | 'personal'
      readonly consent: 'group_policy' | 'owner_policy' | 'explicit'
      readonly text: string
      readonly revisionSeed?: string
      readonly updatedAtMs: number
      readonly sourceKind: 'group_history' | 'manual_user_input'
      readonly confidence?: number
    }>): void => {
      const cleaned = sanitizeCandidateText(spec.text)
      if (cleaned === '') return
      // Anchor timestamps solely to spec.updatedAtMs (never per-turn nowMs) so the
      // rendered memory JSON stays byte-identical across turns and preserves prompt prefix cache.
      const tsMs = Math.max(1, spec.updatedAtMs)
      const tsIso = new Date(tsMs).toISOString()
      const baseValidUntilMs = tsMs + CANDIDATE_TTL_MS
      const stableValidUntilMs = baseValidUntilMs > nowMs
        ? baseValidUntilMs
        : Math.ceil((nowMs + 1) / CANDIDATE_TTL_MS) * CANDIDATE_TTL_MS
      const validUntilIso = new Date(stableValidUntilMs).toISOString()
      const revisionHash = sha256Hex(`${spec.idSeed}\0${spec.revisionSeed ?? cleaned}\0${tsMs}`)
      const cleanDisplayName = input.displayName === null
        ? null
        : (input.displayName.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, '').normalize('NFC').trim() || null)
      const candidateActor = spec.sensitivity === 'group' && validGroupId !== ''
        ? Object.freeze({ userId: validGroupId, displayName: null })
        : Object.freeze({ userId: actorUserId, displayName: cleanDisplayName })
      candidates.push(Object.freeze({
        schemaVersion: 2 as const,
        memoryId: `memory:${sha256Hex(spec.idSeed)}`,
        revision: 1,
        revisionHash,
        namespaceRef: sha256Hex(spec.namespaceSeed) as MemoryRetrievalCandidateV2['namespaceRef'],
        kind: spec.kind,
        text: cleaned,
        createdAt: tsIso,
        observedAt: tsIso,
        updatedAt: tsIso,
        validUntil: validUntilIso,
        confidence: spec.confidence ?? 0.85,
        sensitivity: spec.sensitivity,
        conflict: 'none' as const,
        consent: spec.consent,
        estimatedTokens: estimateTokens(cleaned),
        sources: Object.freeze([Object.freeze({
          schemaVersion: 1 as const,
          sourceId: `cognition:${revisionHash.slice(0, 24)}`,
          sourceKind: spec.sourceKind,
          messageId: null,
          actor: candidateActor,
          scene,
          observedAt: tsIso
        })]),
        ranking: Object.freeze({
          exactMatch: spec.sourceKind === 'manual_user_input',
          lexicalRank: null,
          vectorRank: null,
          rerankRank: null,
          fusedRank: rank++
        })
      }))
    }

    const groupWhitelisted = validGroupId !== '' && this.isGroupAllowedByWhitelist(validGroupId)
    // 1. Core Group Cognition Profile (always available in enabled groups)
    if (input.isGroup && validGroupId !== '' && groupWhitelisted && input.groupEnabled) {
      const gp = this.#store.getGroupProfile(validGroupId)
      if (gp !== null) {
        const parts: string[] = []
        if (gp.summary !== '') parts.push(`群概况：${gp.summary}`)
        if (cultureEnabled && gp.culture !== '') parts.push(`群文化与梗：${gp.culture}`)
        if (gp.topics !== '') parts.push(`近期高频话题：${gp.topics}`)
        if (gp.styleNotes !== '') parts.push(`近期风格与热词：${gp.styleNotes}`)
        if (parts.length > 0) {
          pushCandidate({
            idSeed: `cognition:group_profile:${validGroupId}`,
            namespaceSeed: `cognition:group:${validGroupId}`,
            kind: 'group_culture',
            sensitivity: 'group',
            consent: 'group_policy',
            text: `【本群认知档案】${parts.join('；')}`,
            updatedAtMs: gp.updatedAtMs,
            sourceKind: 'group_history'
          })
        }
      }
    }

    // 2a. Personal profile auto-summarized from private chats (kept private-only to avoid DM leaks into groups)
    if (!input.isGroup && !input.personalOptedOut && actorUserId !== '') {
      const pp = this.#store.getMemberProfile(PRIVATE_PROFILE_GROUP_KEY, actorUserId)
      if (pp !== null && pp.summary !== '') {
        pushCandidate({
          idSeed: `cognition:personal_profile:${actorUserId}`,
          namespaceSeed: `cognition:personal:${actorUserId}`,
          kind: 'profile_fact',
          sensitivity: 'personal',
          consent: 'owner_policy',
          text: `【本人长期个人画像】${pp.summary}`,
          updatedAtMs: pp.updatedAtMs,
          sourceKind: 'manual_user_input'
        })
      }
    }

    // 2b. Core Member Profile (strictly bound to current group + speaker QQ userId; resilient to group card changes)
    let staleMemberProfile: { readonly text: string; readonly revisionSeed: string; readonly updatedAtMs: number } | null = null
    if (input.isGroup && validGroupId !== '' && groupWhitelisted && input.groupEnabled && !input.personalOptedOut && actorUserId !== '') {
      const mp = this.#store.getMemberProfile(validGroupId, actorUserId)
      if (mp !== null && mp.summary !== '') {
        const liveName = typeof input.displayName === 'string' ? input.displayName.trim() : ''
        const storedName = mp.displayName.trim()
        const identityLabel = liveName !== '' && storedName !== '' && liveName !== storedName
          ? `当前名片：${liveName}，曾用名片：${storedName}`
          : (liveName || storedName || '该成员')
        const isStale = nowMs - mp.updatedAtMs > MEMBER_PROFILE_STALE_MS
        const text = `【当前发言成员画像（${identityLabel}）】${mp.summary}`
        // Bind revisionHash to the canonical persisted record so volatile request-time
        // group card changes do not break authority verification or recovery.
        const revisionSeed = `${storedName}\0${mp.summary}`
        if (isStale) {
          staleMemberProfile = { text, revisionSeed, updatedAtMs: mp.updatedAtMs }
        } else {
          pushCandidate({
            idSeed: `cognition:member_profile:${validGroupId}:${actorUserId}`,
            namespaceSeed: `cognition:member:${validGroupId}:${actorUserId}`,
            kind: 'profile_fact',
            sensitivity: 'personal',
            consent: 'owner_policy',
            text,
            revisionSeed,
            updatedAtMs: mp.updatedAtMs,
            sourceKind: 'group_history'
          })
        }
      }
    }

    // 3. Explicit Notes (personal + current group)
    if (!input.personalOptedOut && actorUserId !== '') {
      const pNotes = this.#store.searchExplicitNotes({
        scopeKind: 'personal',
        groupId: '',
        userId: actorUserId,
        query: input.queryText,
        limit: explicitNoteLimit,
        nowMs
      })
      for (const note of pNotes) {
        const rawNote = note.source === 'explicit_command' || note.source === 'legacy_pmv1'
        pushCandidate({
          idSeed: `cognition:personal_note:${actorUserId}:${note.id}`,
          namespaceSeed: `cognition:personal:${actorUserId}`,
          kind: 'preference',
          sensitivity: 'personal',
          consent: 'explicit',
          text: rawNote ? note.content : `【用户明确交代】${note.content}`,
          updatedAtMs: note.updatedAtMs,
          sourceKind: 'manual_user_input'
        })
      }
    }

    if (input.isGroup && validGroupId !== '' && groupWhitelisted && input.groupEnabled) {
      const gNotes = this.#store.searchExplicitNotes({
        scopeKind: 'group',
        groupId: validGroupId,
        userId: '',
        query: input.queryText,
        limit: explicitNoteLimit,
        nowMs
      })
      for (const note of gNotes) {
        if (!cultureEnabled && note.category === 'group_culture') continue
        const rawNote = note.source === 'explicit_command' || note.source === 'legacy_pmv1'
        pushCandidate({
          idSeed: `cognition:group_note:${validGroupId}:${note.id}`,
          namespaceSeed: `cognition:group:${validGroupId}`,
          kind: note.category === 'group_culture' ? 'group_culture' : 'group_rule',
          sensitivity: 'group',
          consent: 'group_policy',
          text: rawNote ? note.content : `【本群明确记事】${note.content}`,
          updatedAtMs: note.updatedAtMs,
          sourceKind: 'manual_user_input'
        })
      }
    }

    if (staleMemberProfile !== null) {
      pushCandidate({
        idSeed: `cognition:member_profile:${validGroupId}:${actorUserId}`,
        namespaceSeed: `cognition:member:${validGroupId}:${actorUserId}`,
        kind: 'profile_fact',
        sensitivity: 'personal',
        consent: 'owner_policy',
        text: staleMemberProfile.text,
        revisionSeed: staleMemberProfile.revisionSeed,
        updatedAtMs: staleMemberProfile.updatedAtMs,
        sourceKind: 'group_history',
        confidence: 0.55
      })
    }

    return Object.freeze(candidates)
  }

  formatGroupProfileSummary (groupId: string, viewerUserId = ''): string {
    const cfg = this.currentConfig()
    const stats = this.#store.getGroupStats(groupId)
    const gp: GroupProfileRecord | null = this.#store.getGroupProfile(groupId)
    const normalizedViewer = normalizeId(viewerUserId)
    const listedMembers = this.#store.listMemberProfiles(groupId, 32)
      .filter(m => this.#isUserOptedOut === undefined || !this.#isUserOptedOut('', m.userId))
    let members: MemberProfileRecord[] = listedMembers.slice(0, 16)
    if (normalizedViewer !== '' && (this.#isUserOptedOut === undefined || !this.#isUserOptedOut('', normalizedViewer))) {
      const existingIdx = members.findIndex(m => m.userId === normalizedViewer)
      if (existingIdx > 0) {
        const [viewerRec] = members.splice(existingIdx, 1)
        members.unshift(viewerRec!)
      } else if (existingIdx === -1) {
        const viewerRec = this.#store.getMemberProfile(groupId, normalizedViewer)
        if (viewerRec !== null) {
          members = [viewerRec, ...members.slice(0, 15)]
        }
      }
    }
    const notes = this.#store.listExplicitNotes({
      scopeKind: 'group',
      groupId,
      userId: '',
      limit: 10,
      nowMs: this.#now()
    })
    const wlStatus = formatGroupWhitelistStatus(this.#config(), 'cognition', groupId)
    const lines = [
      `本群认知档案（白名单：${wlStatus}；缓冲消息 ${stats.bufferedMessages}/${cfg.maxMessages} 条；夜间 ${String(cfg.nightlyHour).padStart(2, '0')}:30 自动归纳；已沉淀成员画像 ${stats.memberProfileCount} 人）`
    ]
    if (gp !== null && (gp.summary !== '' || gp.culture !== '' || gp.topics !== '' || gp.styleNotes !== '')) {
      if (gp.summary !== '') lines.push(`- 群概况：${gp.summary}`)
      if (gp.culture !== '') lines.push(`- 群文化/梗：${gp.culture}`)
      if (gp.topics !== '') lines.push(`- 近期话题：${gp.topics}`)
      if (gp.styleNotes !== '') lines.push(`- 说话风格/热词：${gp.styleNotes}`)
    } else {
      lines.push('- 群档案尚未生成（日常将自动归纳，或由机器人主人发送「#群记忆 立即归纳」）。')
    }
    if (members.length > 0) {
      lines.push(`- 活跃成员画像（显示 ${members.length}/${stats.memberProfileCount} 人，按 QQ 号绑定身份）：`)
      for (const m of members) {
        const selfTag = normalizedViewer !== '' && m.userId === normalizedViewer ? '（你）' : ''
        const label = `${m.displayName || '群友'}${selfTag}`
        const brief = [...m.summary].length > 90 ? `${[...m.summary].slice(0, 90).join('')}…` : m.summary
        lines.push(`  · ${label}：${brief}`)
      }
    }
    if (notes.length > 0) {
      lines.push('群记事：')
      for (const n of notes) lines.push(`  #${n.id} ${n.content}`)
    }
    lines.push('（发送「#长期记忆 档案」可查看你本人的完整画像与个人笔记）')
    return lines.join('\n')
  }

  formatPersonalProfileSummary (groupId: string, userId: string): string {
    const privateProfile: MemberProfileRecord | null = groupId === ''
      ? this.#store.getMemberProfile(PRIVATE_PROFILE_GROUP_KEY, userId)
      : null
    const mp: MemberProfileRecord | null = groupId !== '' ? this.#store.getMemberProfile(groupId, userId) : null
    const notes = this.#store.listExplicitNotes({
      scopeKind: 'personal',
      groupId: '',
      userId,
      limit: 10,
      nowMs: this.#now()
    })
    const lines = ['你的个人认知画像与笔记（均由对话自动归纳，无需手动添加）：']
    if (groupId !== '') {
      lines.push('- 跨群个人画像：（为保护隐私，请私聊发送「#长期记忆 档案」查看）')
    } else if (privateProfile !== null && privateProfile.summary !== '') {
      lines.push(`- 跨群个人画像：${privateProfile.summary}`)
    } else {
      lines.push('- 跨群个人画像：暂无（私聊积累后自动生成）')
    }
    if (mp !== null && mp.summary !== '') {
      lines.push(`- 本群画像：${mp.summary}`)
    } else {
      lines.push('- 本群画像：暂无')
    }
    if (notes.length > 0 && groupId === '') {
      lines.push('- 明确记事：')
      for (const n of notes) lines.push(`  #${n.id} ${n.content}`)
    } else if (groupId !== '') {
      lines.push('- 明确记事：（为保护隐私，请私聊发送「#长期记忆 档案」或「#长期记忆 列表」查看）')
    } else {
      lines.push('- 明确记事：暂无')
    }
    return lines.join('\n')
  }

  clearGroup (groupId: string): void {
    if (groupId !== '') {
      this.#bumpEpoch(groupId)
      this.#clearQuietTimer(groupId)
      this.#store.deleteGroupData(groupId)
    }
  }

  clearUser (userId: string): void {
    if (userId !== '') {
      this.#bumpEpoch(`user:${userId}`)
      this.#bumpEpoch(privateBufferKey(userId))
      this.#clearQuietTimer(privateBufferKey(userId))
      this.#store.deleteAllUserData(userId)
    }
  }
}
