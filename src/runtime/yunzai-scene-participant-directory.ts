import type { MemoryDependency } from '../agent/context/ContextDependency.js'
import { currentGroupMember } from './CurrentGroupMember.js'
import type { YunzaiAgentRequestDraft, YunzaiRequestEvent } from './yunzai-request-adapter.js'
import type { PreparedYunzaiMessageEvidenceV1 } from './message-input.js'
import {
  createSceneParticipantV1
} from '../agent/memory/scene-participant.js'
import { MEMORY_RETRIEVAL_RESOURCE_LIMITS_V2 } from '../agent/memory/memory-retrieval.js'
import type {
  PersonalMemoryParticipantDirectoryV1,
  PersonalMemoryParticipantSnapshotV1,
  PersonalMemoryRecallSourceV1
} from '../agent/memory/personal-memory-recall.js'

type YunzaiRecord = Record<string, any>

export interface YunzaiSceneParticipantDirectoryInputV1 {
  readonly event: YunzaiRequestEvent
  readonly messageEvidence: PreparedYunzaiMessageEvidenceV1
  readonly accountId: string
  readonly observedAt: string
  readonly strictTargetUserIds?: readonly string[]
  /** Group governance must refresh the current role, never trust an event's cached role. */
  readonly refreshCurrentRole?: boolean
  /** Group memory authorizes the actor in a group lifecycle, without personal subjects. */
  readonly currentOnly?: boolean
  readonly freshAuthority?: boolean
}

export interface YunzaiPersonalMemoryRecallInputV1 {
  readonly dependencyCheck?: readonly MemoryDependency[]
  readonly request: YunzaiAgentRequestDraft
  readonly event: YunzaiRequestEvent
  readonly messageEvidence: PreparedYunzaiMessageEvidenceV1
  readonly queryText: string
  readonly freshAuthority?: boolean
  readonly strictTargetUserIds?: readonly string[]
}

export interface YunzaiPersonalMemoryRecallSourceV1 {
  recall(input: YunzaiPersonalMemoryRecallInputV1, signal?: AbortSignal): Promise<unknown>
}

function abortError (): DOMException {
  return new DOMException('operation was aborted', 'AbortError')
}

function throwIfAborted (signal: AbortSignal): void {
  if (signal.aborted) throw abortError()
}

function qqId (value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
    return null
  }
  const normalized = String(value).trim()
  return /^\d{1,32}$/.test(normalized) ? normalized : null
}

function hostIdentifier (value: string): string | number {
  const numeric = Number(value)
  return Number.isSafeInteger(numeric) ? numeric : value
}

function text (value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.normalize('NFC').trim()
  return normalized === '' ? null : [...normalized].slice(0, 256).join('')
}

function groupRole (value: unknown): 'owner' | 'admin' | 'member' | 'unknown' {
  return value === 'owner' || value === 'admin' || value === 'member' ? value : 'unknown'
}

function unwrapMemberInfo (value: unknown, expectedUserId: string): YunzaiRecord | null {
  let current = value
  for (let depth = 0; depth < 3; depth += 1) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return null
    const record = current as YunzaiRecord
    const userId = qqId(record.user_id ?? record.userId ?? record.qq)
    if (userId !== null) return userId === expectedUserId ? record : null
    current = record.data ?? record.result
  }
  return null
}

async function invokePickMember (
  group: YunzaiRecord,
  userId: string,
  signal: AbortSignal,
  noCache: boolean
): Promise<unknown> {
  if (typeof group.pickMember !== 'function') return null
  return await new Promise((resolve, reject) => {
    let settled = false
    const finish = (value: unknown): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(abortError())
    }
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      reject(error)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const returned = Reflect.apply(group.pickMember, group, [
        hostIdentifier(userId),
        noCache,
        finish
      ])
      if (returned !== undefined && returned !== null) {
        if (typeof returned === 'object' &&
          typeof (returned as { then?: unknown }).then === 'function') {
          void Promise.resolve(returned).then(finish, fail)
        } else {
          finish(returned)
        }
      }
    } catch (error) {
      fail(error)
    }
  })
}

async function refreshMember (
  event: YunzaiRecord,
  groupId: string,
  userId: string,
  signal: AbortSignal,
  noCache = true
): Promise<YunzaiRecord | null> {
  throwIfAborted(signal)
  const bot = event.bot as YunzaiRecord | undefined
  if (typeof bot?.sendApi === 'function') {
    try {
      const raw = await Reflect.apply(bot.sendApi, bot, [
        'get_group_member_info',
        Object.freeze({
          group_id: hostIdentifier(groupId),
          user_id: hostIdentifier(userId),
          no_cache: noCache
        })
      ])
      throwIfAborted(signal)
      const member = unwrapMemberInfo(raw, userId)
      if (member !== null) return member
    } catch (error) {
      if (signal.aborted) throw abortError()
    }
  }
  if (typeof bot?.getGroupMemberInfo === 'function') {
    try {
      const raw = await Reflect.apply(bot.getGroupMemberInfo, bot, [
        hostIdentifier(groupId),
        hostIdentifier(userId),
        noCache
      ])
      throwIfAborted(signal)
      const member = unwrapMemberInfo(raw, userId)
      if (member !== null) return member
    } catch (error) {
      if (signal.aborted) throw abortError()
    }
  }
  if (typeof bot?.pickMember === 'function') {
    try {
      let raw = await Reflect.apply(bot.pickMember, bot, [
        hostIdentifier(groupId),
        hostIdentifier(userId)
      ])
      if (raw !== null && typeof raw === 'object' &&
        typeof (raw as YunzaiRecord).getInfo === 'function') {
        raw = await Reflect.apply((raw as YunzaiRecord).getInfo, raw, [noCache])
      }
      throwIfAborted(signal)
      const member = unwrapMemberInfo(raw, userId)
      if (member !== null) return member
    } catch (error) {
      if (signal.aborted) throw abortError()
    }
  }
  try {
    const group = event.group !== undefined
      ? event.group
      : typeof bot?.pickGroup === 'function'
        ? await Reflect.apply(bot.pickGroup, bot, [hostIdentifier(groupId)])
        : null
    const raw = group === null || typeof group !== 'object'
      ? null
      : await invokePickMember(group, userId, signal, noCache)
    throwIfAborted(signal)
    return unwrapMemberInfo(raw, userId)
  } catch (error) {
    if (signal.aborted) throw abortError()
    return null
  }
}

/**
 * Resolves the bot's own group membership.
 *
 * Only the immutable `join_time` of this record derives the group lifecycle id,
 * so the host member cache is authoritative enough here and an uncached lookup
 * is merely the fallback. An uncached `get_group_member_info` costs the host
 * 120-190 ms against 13-20 ms cached, which alone exceeds the recall budget.
 */
async function refreshBotMember (
  event: YunzaiRecord,
  groupId: string,
  accountId: string,
  signal: AbortSignal
): Promise<YunzaiRecord | null> {
  const cached = await refreshMember(event, groupId, accountId, signal, false)
  if (cached !== null && groupLifecycleId(groupId, cached) !== null) return cached
  return await refreshMember(event, groupId, accountId, signal, true)
}

function mentionedUserIds (event: YunzaiRecord, accountId: string): readonly string[] {
  const result: string[] = []
  const seen = new Set<string>()
  const visited = new Set<object>()
  const queue: unknown[] = [event.message]
  let nodes = 0
  while (queue.length > 0 && nodes < 64 && result.length < 8) {
    const value = queue.shift()
    nodes += 1
    if (Array.isArray(value)) {
      queue.push(...value.slice(0, 32))
      continue
    }
    if (value === null || typeof value !== 'object' || visited.has(value)) continue
    visited.add(value)
    const record = value as YunzaiRecord
    const data = record.data !== null && typeof record.data === 'object'
      ? record.data as YunzaiRecord
      : {}
    if (record.type === 'at' || data.type === 'at') {
      const userId = qqId(data.qq ?? data.user_id ?? record.qq ?? record.user_id)
      if (userId !== null && userId !== accountId && !seen.has(userId)) {
        seen.add(userId)
        result.push(userId)
      }
    }
    if (record.message !== undefined) queue.push(record.message)
    if (record.data !== undefined && record.data !== data) queue.push(record.data)
  }
  return Object.freeze(result)
}

function groupLifecycleId (groupId: string, member: YunzaiRecord): string | null {
  const raw = member.join_time ?? member.joinTime
  const seconds = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw
  return typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0
    ? `qq-group-${groupId}-bot-joined-${seconds}`
    : null
}

function identityInput (member: YunzaiRecord, userId: string, evidence: 'current_event' | 'member_refresh') {
  return Object.freeze({
    userId,
    nickname: text(member.nickname),
    groupCard: text(member.card),
    groupTitle: text(member.title ?? member.special_title ?? member.group_title),
    groupRole: groupRole(member.role),
    roleEvidence: evidence
  })
}

type ReferenceReason = PersonalMemoryParticipantSnapshotV1['references'][number]['reason']

function referenceCandidates (
  input: YunzaiSceneParticipantDirectoryInputV1, accountId: string, currentUserId: string
): ReadonlyMap<string, ReferenceReason> {
  const candidates = new Map<string, ReferenceReason>()
  if (input.currentOnly === true) return candidates
  const add = (value: unknown, reason: ReferenceReason): void => {
    const id = qqId(value)
    if (id !== null && id !== currentUserId && !candidates.has(id)) candidates.set(id, reason)
  }
  add(input.messageEvidence.quotedMessage?.sender.userId, 'quoted_actor')
  for (const id of mentionedUserIds(input.event, accountId)) add(id, 'mentioned_actor')
  for (const id of input.strictTargetUserIds?.slice(0, MEMORY_RETRIEVAL_RESOURCE_LIMITS_V2.subjects) ?? []) {
    add(id, 'explicit_target')
  }
  return candidates
}

export function createYunzaiSceneParticipantDirectoryV1 (): PersonalMemoryParticipantDirectoryV1<
YunzaiSceneParticipantDirectoryInputV1
> {
  return Object.freeze({
    async resolve (
      input: YunzaiSceneParticipantDirectoryInputV1,
      signal: AbortSignal
    ) {
      throwIfAborted(signal)
      const event = input.event as YunzaiRecord
      const accountId = qqId(input.accountId)
      const currentUserId = qqId(event.sender?.user_id ?? event.user_id)
      if (accountId === null || currentUserId === null) return null
      const hasGroupIdentity = event.group_id !== undefined && event.group_id !== null &&
        String(event.group_id).trim() !== ''
      if (event.isGroup !== true && event.isGroup !== false && hasGroupIdentity) return null
      if (event.isGroup !== true) {
        const current = createSceneParticipantV1(Object.freeze({
          identity: Object.freeze({
            userId: currentUserId,
            nickname: text(event.sender?.nickname),
            groupCard: null,
            groupTitle: null,
            groupRole: 'unknown',
            roleEvidence: 'unknown'
          }),
          scene: Object.freeze({ kind: 'private' as const }),
          membership: Object.freeze({
            state: 'verified_present' as const,
            source: 'current_event' as const,
            observedAt: input.observedAt
          })
        }))
        return Object.freeze({
          scene: current.scene,
          current,
          references: Object.freeze([])
        })
      }

      const groupId = qqId(event.group_id)
      if (groupId === null) return null
      const candidates = referenceCandidates(input, accountId, currentUserId)
      const limit = MEMORY_RETRIEVAL_RESOURCE_LIMITS_V2.subjects - 1
      // Share the existing deadline across independent uncached checks. Only resolve extra
      // references when a missing member leaves an open slot. Never reuse a prior wave.
      const first = input.freshAuthority === true
        ? new Set([accountId, currentUserId, ...[...candidates.keys()].slice(0, limit)]) : new Set<string>()
      const fresh = new Map(await Promise.all([...first].map(async id =>
        [id, await currentGroupMember(event.bot, groupId, id, signal)] as const)))
      throwIfAborted(signal)
      const authoritativeBot = fresh.get(accountId) ?? null
      const authoritativeCurrent = fresh.get(currentUserId) ?? null
      const botMember = input.freshAuthority
        ? authoritativeBot === null ? null : { user_id: authoritativeBot.userId, role: authoritativeBot.role, join_time: authoritativeBot.joinedAt }
        : await refreshBotMember(event, groupId, accountId, signal)
      if (botMember === null) return null
      const lifecycle = groupLifecycleId(groupId, botMember)
      if (lifecycle === null) return null
      const scene = Object.freeze({
        kind: 'group' as const,
        groupId,
        groupLifecycleId: lifecycle,
        groupName: text(event.group?.name ?? event.group_name)
      })
      const refreshed = input.freshAuthority === true
        ? authoritativeCurrent === null ? null : { user_id: authoritativeCurrent.userId, role: authoritativeCurrent.role }
        : input.refreshCurrentRole === true ? await refreshMember(event, groupId, currentUserId, signal) : null
      if ((input.refreshCurrentRole === true || input.freshAuthority === true) && refreshed === null) return null
      const current = createSceneParticipantV1(Object.freeze({
        identity: identityInput(refreshed ?? event.sender ?? {}, currentUserId,
          refreshed === null ? 'current_event' : 'member_refresh'),
        scene,
        membership: Object.freeze({
          state: 'verified_present' as const,
          source: refreshed === null ? 'current_event' as const : 'member_refresh' as const,
          observedAt: input.observedAt
        })
      }))

      const references: PersonalMemoryParticipantSnapshotV1['references'][number][] = []
      for (const [userId, reason] of candidates) {
        if (references.length >= limit) break
        const member = input.freshAuthority === true
          ? fresh.has(userId) ? fresh.get(userId) ?? null : await currentGroupMember(event.bot, groupId, userId, signal)
          : await refreshMember(event, groupId, userId, signal)
        throwIfAborted(signal)
        if (member === null) continue
        const participant = createSceneParticipantV1(Object.freeze({
          identity: identityInput(member, userId, 'member_refresh'),
          scene,
          membership: Object.freeze({
            state: 'verified_present' as const,
            source: 'member_refresh' as const,
            observedAt: input.observedAt
          })
        }))
        references.push(Object.freeze({ reason, participant }))
      }
      return Object.freeze({ scene, current, references: Object.freeze(references) })
    }
  })
}

export function bindYunzaiPersonalMemoryRecallSourceV1 (input: {
  readonly botInstanceId: string
  readonly source: PersonalMemoryRecallSourceV1<YunzaiSceneParticipantDirectoryInputV1>
}): YunzaiPersonalMemoryRecallSourceV1 {
  return Object.freeze({
    async recall (value: YunzaiPersonalMemoryRecallInputV1, signal?: AbortSignal) {
      return await input.source.recall(Object.freeze({
        ...(value.dependencyCheck === undefined ? {} : { dependencyCheck: value.dependencyCheck }),
        botInstanceId: input.botInstanceId,
        accountId: value.request.sessionAddress.botId,
        participantInput: Object.freeze({
          event: value.event,
          messageEvidence: value.messageEvidence,
          accountId: value.request.sessionAddress.botId,
          observedAt: value.freshAuthority ? new Date().toISOString() : value.request.createdAt,
          ...(value.freshAuthority ? { freshAuthority: true } : {}),
          ...(value.strictTargetUserIds === undefined
            ? {}
            : { strictTargetUserIds: value.strictTargetUserIds })
        }),
        query: Object.freeze({ text: value.queryText, languageHint: null })
      }), signal)
    }
  })
}
