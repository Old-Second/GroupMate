import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { parseContextDependencyProof, type MemoryDependency } from '../../agent/context/ContextDependency.js'
import { parseMemoryRetrievalResultV2, type MemoryRetrievalCandidateV2 } from '../../agent/memory/memory-retrieval.js'
import { currentGroupMember } from '../CurrentGroupMember.js'
import { MemoryActivity, noteMemoryActivity } from '../observability/memory-activity.js'
import type { PersonalMemoryCommandPortV1 } from '../personal-memory-command.js'
import type { YunzaiChatControllerOptions } from '../yunzai-chat-controller.js'
import type { CognitionDigestModelPort } from './cognition-digester.js'
import type { CognitionGroupObservationPort } from './cognition-observation.js'
import { CognitionService, fetchPaginatedGroupHistory } from './cognition-service.js'
import { CognitionStore } from './cognition-store.js'
import {
  migrateLegacyPersonalMemoryToCognition,
  type LegacyPersonalMemoryMigrationResult
} from './personal-memory-migrator.js'
import { createUnifiedMemoryCommandPort } from './unified-memory-command.js'

const LEGACY_CANONICAL_FILE = 'personal-memory.sqlite'
const LEGACY_GROUP_POLICY_FILE = 'group-memory-policy.sqlite'
const LEGACY_EXTRA_FILES = Object.freeze([
  'personal-memory-lexical.sqlite',
  'personal-memory-extraction.sqlite'
])

const MAX_RECALL_ITEMS = 12
const MAX_RECALL_TOKENS = 2_400
const MAX_RECALL_BYTES = 32 * 1_024
const DEFAULT_RECALL_ITEMS = 6
const DEFAULT_RECALL_TOKENS = 1_200

export interface CognitionMemoryRuntimeOptions {
  readonly storageDirectory: string
  readonly cognitionConfig?: () => Readonly<Record<string, unknown>>
  readonly recallMaxItems?: () => number
  readonly recallMaxTokens?: () => number
  readonly digestModel?: CognitionDigestModelPort
  readonly getMasterIds?: () => Promise<readonly string[]>
  readonly cognitionDiagnostic?: (diagnostic: Readonly<Record<string, unknown>>) => void
  readonly enableNightlyTimer?: boolean
  readonly renameLegacyFiles?: boolean
  readonly now?: () => number
}

export interface CognitionMemoryRecallSource {
  readonly authority: (input: unknown, refs: readonly MemoryDependency[], signal: AbortSignal) => Promise<string | null>
  readonly recall: (input: unknown, signal?: AbortSignal) => Promise<unknown>
}

export interface CognitionMemoryRuntime {
  readonly memoryActivity: MemoryActivity
  readonly cognition: CognitionService
  readonly store: CognitionStore
  readonly recallSource: CognitionMemoryRecallSource
  readonly commands: PersonalMemoryCommandPortV1
  readonly postReplyCandidate: NonNullable<YunzaiChatControllerOptions['postReplyCandidate']>
  readonly waitForCandidateIdle: () => Promise<void>
  readonly groupObservation: CognitionGroupObservationPort
  readonly waitForGroupLearningIdle: () => Promise<void>
  readonly migrationResult: LegacyPersonalMemoryMigrationResult
  readonly close: () => Promise<void>
}

function boundedInteger (
  source: (() => number) | undefined,
  fallback: number,
  maximum: number
): number {
  if (source === undefined) return fallback
  try {
    const value = Reflect.apply(source, undefined, []) as unknown
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
      ? Math.min(value, maximum)
      : fallback
  } catch {
    return fallback
  }
}

function eventId (value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^\d{1,32}$/.test(trimmed)) return trimmed
  }
  return ''
}

function normalizeNonEmptyText (value: unknown): string | null {
  if (typeof value !== 'string') return null
  const cleaned = value
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, '')
    .normalize('NFC')
    .trim()
  return cleaned === '' ? null : cleaned
}

function resolveDisplayName (ev: Record<string, any>): string | null {
  return normalizeNonEmptyText(ev.sender?.card) ?? normalizeNonEmptyText(ev.sender?.nickname)
}

function isExplicitNoteCandidate (candidate: MemoryRetrievalCandidateV2): boolean {
  return candidate.sources[0]?.sourceKind === 'manual_user_input' && candidate.kind !== 'profile_fact'
}

export function createCognitionMemoryRuntime (
  options: CognitionMemoryRuntimeOptions
): CognitionMemoryRuntime {
  mkdirSync(options.storageDirectory, { recursive: true, mode: 0o700 })
  const memoryActivity = new MemoryActivity()
  const now = options.now ?? (() => Date.now())
  const store = new CognitionStore(path.join(options.storageDirectory, 'cognition.sqlite'))

  const migrationResult = migrateLegacyPersonalMemoryToCognition({
    legacyDbPath: path.join(options.storageDirectory, LEGACY_CANONICAL_FILE),
    groupPolicyDbPath: path.join(options.storageDirectory, LEGACY_GROUP_POLICY_FILE),
    extraLegacyPaths: LEGACY_EXTRA_FILES.map(file => path.join(options.storageDirectory, file)),
    store,
    nowMs: now(),
    renameLegacyFiles: options.renameLegacyFiles ?? true
  })
  options.cognitionDiagnostic?.(Object.freeze({
    action: 'legacy_migration',
    skippedAlreadyMigrated: migrationResult.skippedAlreadyMigrated,
    legacyDbMissing: migrationResult.legacyDbMissing,
    migratedNotes: migrationResult.migratedNotes,
    skippedTombstoned: migrationResult.skippedTombstoned,
    skippedExpired: migrationResult.skippedExpired,
    skippedInvalid: migrationResult.skippedInvalid,
    migratedPolicies: migrationResult.migratedPolicies,
    backedUp: migrationResult.renamedBackupPath !== null
  }))

  const isGroupMemoryEnabled = (groupId: string): boolean => {
    if (groupId === '') return false
    const pref = store.getMemoryPreference('group', groupId)
    return pref === null || pref.enabled
  }
  const isGroupCultureEnabled = (groupId: string): boolean => {
    if (!isGroupMemoryEnabled(groupId)) return false
    const pref = store.getMemoryPreference('group_culture', groupId)
    return pref === null || pref.enabled
  }
  const isUserOptedOut = (userId: string): boolean => {
    if (userId === '') return true
    const pref = store.getMemoryPreference('personal', userId)
    return pref !== null && !pref.enabled
  }
  const isUserManualOnly = (userId: string): boolean => {
    if (userId === '') return false
    const pref = store.getMemoryPreference('personal', userId)
    return pref !== null && pref.enabled && pref.mode === 'manual_only'
  }

  const cognition = new CognitionService({
    store,
    config: options.cognitionConfig ?? (() => ({})),
    ...(options.digestModel === undefined ? {} : { digestModel: options.digestModel }),
    isGroupMemoryEnabled: (_acc, gid) => isGroupMemoryEnabled(gid),
    isGroupCultureEnabled: (_acc, gid) => isGroupCultureEnabled(gid),
    isUserOptedOut: (_acc, uid) => isUserOptedOut(uid),
    isUserAutoDigestDisabled: (_acc, uid) => isUserManualOnly(uid),
    now,
    enableNightlyTimer: options.enableNightlyTimer ?? (options.cognitionConfig !== undefined),
    ...(options.cognitionDiagnostic === undefined ? {} : { onDiagnostic: options.cognitionDiagnostic })
  })

  const commands = createUnifiedMemoryCommandPort({
    store,
    now,
    ...(options.getMasterIds === undefined ? {} : { getMasterIds: options.getMasterIds }),
    resolveGroupRole: async (rawEvent, groupId, userId) => {
      const ev = (rawEvent !== null && typeof rawEvent === 'object' ? rawEvent : {}) as Record<string, any>
      const bot = ev.bot
      const hasLiveLookup = bot !== null && typeof bot === 'object' && (
        typeof bot.sendApi === 'function' ||
        typeof bot.getGroupMemberInfo === 'function' ||
        typeof bot.pickMember === 'function'
      )
      if (!hasLiveLookup) {
        const fallback = ev.sender?.role
        return fallback === 'owner' || fallback === 'admin' || fallback === 'member' ? fallback : null
      }
      const member = await currentGroupMember(bot, groupId, userId, AbortSignal.timeout(5_000))
      if (member === null) return null
      return member.role === 'owner' || member.role === 'admin' ? member.role : 'member'
    },
    onManualDigest: async ({ event: rawEvent, groupId, userId, accountId, requestedCount, replyText }) => {
      const ev = (rawEvent !== null && typeof rawEvent === 'object' ? rawEvent : {}) as Record<string, any>
      const masters = options.getMasterIds !== undefined ? await options.getMasterIds() : []
      const isMaster = ev.isMaster === true || (userId !== '' && masters.includes(userId))
      if (!isMaster) {
        await replyText('仅机器人主人可手动触发群认知归纳，日常将由系统自动归纳。')
        return
      }
      if (!cognition.isGroupAllowedByWhitelist(groupId)) {
        await replyText('本群未在群认知白名单内（可在锅巴面板配置「AI 高消耗功能通用白名单群」或「群认知档案白名单群」）。')
        return
      }
      const cfg = cognition.currentConfig()
      const bufferedBefore = store.countNewBuffered(groupId)
      const hasExistingProfile = store.getGroupProfile(groupId) !== null
      let historyFetched = 0
      let bootstrapped = 0
      const shouldPullHistory = requestedCount !== null ||
        !hasExistingProfile ||
        bufferedBefore < Math.max(cfg.minMessages, 50)
      if (shouldPullHistory && typeof ev.group?.getChatHistory === 'function') {
        try {
          const targetCount = requestedCount ?? Math.min(cfg.maxMessages, 2_000)
          // OneBot v11 treats message_seq = 0 as "start from latest". Never pass ev.message_id hash.
          let history = await fetchPaginatedGroupHistory({
            getChatHistory: async (c, n) => await ev.group.getChatHistory(c, n),
            initialCursor: 0,
            targetCount
          })
          if (history.length === 0) {
            const explicitSeq = Number(ev.message_seq ?? ev.seq)
            const msgIdNum = Number(ev.message_id)
            if (Number.isSafeInteger(explicitSeq) && explicitSeq > 0 && explicitSeq !== msgIdNum) {
              history = await fetchPaginatedGroupHistory({
                getChatHistory: async (c, n) => await ev.group.getChatHistory(c, n),
                initialCursor: explicitSeq,
                targetCount
              })
            }
          }
          historyFetched = history.length
          if (history.length > 0) {
            bootstrapped = cognition.seedHistoryMessages(groupId, accountId, history)
          }
        } catch {
          // History bootstrap is best-effort; fall through to digest buffered messages or report failure.
        }
      }
      const ok = await cognition.digestGroup(groupId, accountId)
      options.cognitionDiagnostic?.(Object.freeze({
        action: 'manual_digest',
        requestedCount,
        bufferedBefore,
        historyFetched,
        bootstrapped,
        ok
      }))
      if (ok) {
        const sourceNote = bootstrapped > 0 ? `（翻页拉取最近 ${bootstrapped} 条有效群聊记录）` : ''
        await replyText(`已完成本群认知归纳${sourceNote}。\n${cognition.formatGroupProfileSummary(groupId, userId)}`)
      } else if (bufferedBefore === 0 && historyFetched === 0) {
        await replyText('当前缓冲消息为空，且未能从协议端拉取到近期群聊记录，请确认适配器支持群历史查询或稍后再试。')
      } else if (bufferedBefore === 0 && bootstrapped === 0) {
        await replyText(`已拉取 ${historyFetched} 条历史记录，但均不含可归纳的有效群聊文本（如纯图片、指令或机器人发言）。`)
      } else {
        await replyText('已获取群聊消息，但认知归纳模型调用失败或超时，请稍后再试。')
      }
    },
    formatGroupProfile: (groupId, viewerUserId) => cognition.formatGroupProfileSummary(groupId, viewerUserId),
    formatPersonalProfile: (groupId, userId) => cognition.formatPersonalProfileSummary(groupId, userId),
    clearUser: userId => cognition.clearUser(userId),
    clearGroup: groupId => cognition.clearGroup(groupId),
    maxNotesPerScope: () => cognition.currentConfig().maxNotesPerScope
  })

  let closed = false

  const recallSource: CognitionMemoryRecallSource = Object.freeze({
    authority: async (input: unknown, refs: readonly MemoryDependency[], signal: AbortSignal) => {
      try {
        if (closed || signal.aborted || refs.length > MAX_RECALL_ITEMS) return null
        parseContextDependencyProof({ schemaVersion: 1, memories: refs, authorityStamp: null })
        if (!cognition.currentConfig().enabled) return null
        const typed = (input !== null && typeof input === 'object' ? input : {}) as Record<string, any>
        const ev = (typed.event !== null && typeof typed.event === 'object' ? typed.event : {}) as Record<string, any>
        const isGroup = ev.isGroup === true
        const accountId = eventId(ev.self_id ?? ev.bot?.uin)
        const groupId = isGroup ? eventId(ev.group_id) : ''
        const userId = eventId(ev.user_id ?? ev.sender?.user_id)
        const groupEnabled = isGroup ? isGroupMemoryEnabled(groupId) : false
        const groupCultureEnabled = isGroup ? isGroupCultureEnabled(groupId) : false
        const personalOptedOut = isUserOptedOut(userId)

        const liveCandidates = cognition.buildRetrievalCandidates({
          accountId,
          isGroup,
          groupId,
          groupName: normalizeNonEmptyText(ev.group_name),
          userId,
          displayName: resolveDisplayName(ev),
          queryText: typeof typed.queryText === 'string' ? typed.queryText : '',
          groupEnabled,
          groupCultureEnabled,
          personalOptedOut,
          maxExplicitNotesPerScope: 200
        })
        const liveById = new Map(liveCandidates.map(c => [`${c.namespaceRef}:${c.memoryId}`, c]))
        const matchedRefs: string[] = []
        let referencesPersonal = false
        let referencesGroup = false
        let referencesGroupCulture = false
        for (const ref of refs) {
          const live = liveById.get(`${ref.namespaceRef}:${ref.memoryId}`)
          if (live === undefined || live.revisionHash !== ref.revisionHash) return null
          if (live.sensitivity === 'personal') referencesPersonal = true
          if (live.sensitivity === 'group') referencesGroup = true
          if (live.kind === 'group_culture') referencesGroupCulture = true
          matchedRefs.push(`${ref.namespaceRef}:${ref.memoryId}:${ref.revisionHash}`)
        }
        matchedRefs.sort()
        return createHash('sha256')
          .update('groupmate.cognition.authority.v2\0')
          .update(JSON.stringify({
            refs: matchedRefs,
            prefs: {
              personal: referencesPersonal ? (store.getMemoryPreference('personal', userId)?.updatedAtMs ?? 0) : 0,
              group: isGroup && referencesGroup ? (store.getMemoryPreference('group', groupId)?.updatedAtMs ?? 0) : 0,
              groupCulture: isGroup && referencesGroupCulture ? (store.getMemoryPreference('group_culture', groupId)?.updatedAtMs ?? 0) : 0
            }
          }))
          .digest('hex')
      } catch {
        return null
      }
    },

    recall: async (input: unknown, signal?: AbortSignal) => {
      if (signal?.aborted === true) throw new DOMException('operation was aborted', 'AbortError')
      const typed = (input !== null && typeof input === 'object' ? input : {}) as Record<string, any>
      const ev = (typed.event !== null && typeof typed.event === 'object' ? typed.event : {}) as Record<string, any>
      const isGroup = ev.isGroup === true
      const sink = typed.freshAuthority || typed.dependencyCheck ? undefined : memoryActivity.capture()

      if (closed || !cognition.currentConfig().enabled) {
        noteMemoryActivity(sink, 'personal', 'recallOff')
        if (isGroup) noteMemoryActivity(sink, 'group', 'recallOff')
        return parseMemoryRetrievalResultV2({
          schemaVersion: 2,
          status: 'completed',
          mode: 'none',
          candidates: [],
          index: { lexical: 'disabled', vector: 'disabled', watermark: null }
        })
      }

      const accountId = eventId(ev.self_id ?? ev.bot?.uin)
      const groupId = isGroup ? eventId(ev.group_id) : ''
      const userId = eventId(ev.user_id ?? ev.sender?.user_id)
      const personalOptedOut = isUserOptedOut(userId)
      const groupEnabled = isGroup ? isGroupMemoryEnabled(groupId) : false
      const groupCultureEnabled = isGroup ? isGroupCultureEnabled(groupId) : false
      const displayName = resolveDisplayName(ev)

      const maxItems = boundedInteger(options.recallMaxItems, DEFAULT_RECALL_ITEMS, MAX_RECALL_ITEMS)
      const maxTokens = boundedInteger(options.recallMaxTokens, DEFAULT_RECALL_TOKENS, MAX_RECALL_TOKENS)

      const rawCandidates = cognition.buildRetrievalCandidates({
        accountId,
        isGroup,
        groupId,
        groupName: normalizeNonEmptyText(ev.group_name),
        userId,
        displayName,
        queryText: typeof typed.queryText === 'string' ? typed.queryText : '',
        groupEnabled,
        groupCultureEnabled,
        personalOptedOut,
        maxExplicitNotesPerScope: maxItems
      })

      const candidates: MemoryRetrievalCandidateV2[] = []
      const seenTexts = new Set<string>()
      let tokens = 0
      let profileTokens = 0
      let bytes = 0
      const tryAdd = (candidate: MemoryRetrievalCandidateV2, isProfile: boolean, profileCap: number): boolean => {
        const normalizedText = candidate.text.replace(/\s+/gu, ' ').trim()
        if (normalizedText === '' || seenTexts.has(normalizedText)) return false
        const size = Buffer.byteLength(JSON.stringify(candidate))
        if (candidates.length >= maxItems ||
          tokens + candidate.estimatedTokens > maxTokens ||
          (isProfile && profileTokens + candidate.estimatedTokens > profileCap) ||
          bytes + size > MAX_RECALL_BYTES) {
          return false
        }
        seenTexts.add(normalizedText)
        const renumbered: MemoryRetrievalCandidateV2 = Object.freeze({
          ...candidate,
          ranking: Object.freeze({
            ...candidate.ranking,
            fusedRank: candidates.length + 1
          })
        })
        candidates.push(renumbered)
        tokens += candidate.estimatedTokens
        if (isProfile) profileTokens += candidate.estimatedTokens
        bytes += size
        return true
      }

      const explicitNotes = rawCandidates.filter(isExplicitNoteCandidate)
      const profiles = rawCandidates.filter(c => !isExplicitNoteCandidate(c))
      const hasNotes = explicitNotes.length > 0
      const profileTokenCap = hasNotes ? Math.floor(maxTokens * 0.6) : maxTokens
      for (const note of explicitNotes) tryAdd(note, false, maxTokens)
      for (const profile of profiles) tryAdd(profile, true, profileTokenCap)

      if (sink !== undefined) {
        const hadPersonal = rawCandidates.some(c => c.sensitivity === 'personal')
        const keptPersonal = candidates.some(c => c.sensitivity === 'personal')
        const hadGroup = rawCandidates.some(c => c.sensitivity === 'group')
        const keptGroup = candidates.some(c => c.sensitivity === 'group')
        noteMemoryActivity(sink, 'personal', personalOptedOut ? 'recallOff' : keptPersonal ? 'recallHit' : 'recallEmpty')
        if (hadPersonal && !keptPersonal) noteMemoryActivity(sink, 'personal', 'omitted')
        if (isGroup) {
          noteMemoryActivity(sink, 'group', !groupEnabled ? 'recallOff' : keptGroup ? 'recallHit' : 'recallEmpty')
          if (hadGroup && !keptGroup) noteMemoryActivity(sink, 'group', 'omitted')
        }
      }

      if (personalOptedOut && candidates.length === 0) {
        return parseMemoryRetrievalResultV2({
          schemaVersion: 2,
          status: 'unavailable',
          reason: 'not_opted_in'
        })
      }

      return parseMemoryRetrievalResultV2({
        schemaVersion: 2,
        status: 'completed',
        mode: 'lexical',
        candidates,
        index: { lexical: 'fresh', vector: 'disabled', watermark: null }
      })
    }
  })

  return Object.freeze({
    memoryActivity,
    cognition,
    store,
    recallSource,
    commands,
    postReplyCandidate: Object.freeze({
      enqueue: async (input: Parameters<NonNullable<YunzaiChatControllerOptions['postReplyCandidate']>['enqueue']>[0]) => {
        if (closed || input.event?.isGroup !== false) return
        try {
          const ev = input.event as Record<string, any>
          const evidence = input.prepared?.evidence
          const text = typeof evidence?.speakerText === 'string' && evidence.speakerText.trim() !== ''
            ? evidence.speakerText
            : (typeof evidence?.currentRequestText === 'string' && evidence.currentRequestText.trim() !== ''
                ? evidence.currentRequestText
                : (typeof ev.msg === 'string' ? ev.msg : ''))
          const displayName = typeof ev.sender?.card === 'string' && ev.sender.card.trim() !== ''
            ? ev.sender.card.trim()
            : (typeof ev.sender?.nickname === 'string' ? ev.sender.nickname.trim() : '')
          cognition.observePrivateTurn({
            accountId: String(ev.self_id ?? ev.bot?.uin ?? ''),
            userId: String(ev.user_id ?? ''),
            displayName,
            text
          })
        } catch {
          // Private auto-cognition observation is best-effort and must never interrupt replies.
        }
      }
    }),
    waitForCandidateIdle: async () => { await cognition.waitForIdle() },
    groupObservation: Object.freeze({
      observe: (event: unknown) => { cognition.observeGroupEvent(event) }
    }),
    waitForGroupLearningIdle: async () => { await cognition.waitForIdle() },
    migrationResult,
    close: async () => {
      if (closed) return
      closed = true
      memoryActivity.setEnabled(false)
      cognition.close()
    }
  })
}
