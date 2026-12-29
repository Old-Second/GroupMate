import { legacyParticipationAllowed } from '../agent/participation/ParticipationPolicy.js'
import type { ParticipationRun } from '../agent/participation/ParticipationRun.js'
import type { ParticipationCandidate } from '../agent/participation/ParticipationState.js'
import type { PresentationIntentV1, PresentationRouteV1 } from '../agent/contracts/interaction.js'
import type {
  ChatReplyEnvelope,
  FinalChatReplyEnvelope
} from './agent-service.js'
import type { YunzaiMessageEvent } from './agent-service-bridge.js'
import { decideBymTrigger } from './bym-trigger.js'
import type { PreparedYunzaiMessageEvidenceV1 } from './message-input.js'
import { proactiveProfile } from './presentation/presentation-profile.js'
import { shouldPreSkipBymGate, type BymGatekeeper } from './participation/BymGatekeeper.js'
import type { ProactiveLease } from './participation/ProactiveCoordination.js'
import type { ReplyPresenter } from './presentation/reply-presenter.js'
import type { PresentationSettingsPort } from './presentation/presentation-settings.js'
import type { PresentationCompletionCoordinator } from './request-observation-completion.js'
import type { RuntimePresentationHooks } from './runtime-presentation-hooks.js'
import {
  createChatErrorLog,
  createChatRequestLog,
  createChatResponseLog
} from './safe-chat-logging.js'
import { getChatErrorPresentation } from './chat-error-presentation.js'

export type ConfiguredThinkingMode = 'default' | 'enabled' | 'disabled'
export type ConfiguredReasoningEffort = 'default' | 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'

export interface BymPolicySnapshot {
  readonly enabled: boolean
  readonly assistantLabel: string
  readonly recognizeLeadingAlias: boolean
  readonly ratePercent: number
  readonly disabledGroupIds: readonly string[]
  readonly thinkingMode: ConfiguredThinkingMode
  readonly reasoningEffort: ConfiguredReasoningEffort
  readonly preset: string
  readonly retaliationWords: readonly string[]
  readonly retaliationBlacklistActorIds: readonly string[]
  readonly retaliationPrompt: string
  readonly retaliationRecallEnabled: boolean
  readonly retaliationRecallSeconds: number
  readonly smartGateEnabled?: boolean
  readonly cooldownSeconds?: number
  readonly gateSampleRate?: number
}

export interface BymPolicyPort {
  snapshot(): BymPolicySnapshot
}

export interface BymPromptScreeningPort {
  isBlocked(input: {
    readonly event: YunzaiMessageEvent
    readonly prompt: string
  }): Promise<boolean>
}

export interface PreparedBymRequest {
  readonly route: Extract<PresentationRouteV1, { readonly requestKind: 'proactive_chat' }>
  readonly evidence: PreparedYunzaiMessageEvidenceV1
}

export interface BymRequestPreparationPort {
  prepare(input: {
    readonly event: YunzaiMessageEvent
    readonly prompt: string
    readonly presentationIntent: Extract<
      PresentationIntentV1,
      { readonly kind: 'proactive' }
    >
  }): Promise<PreparedBymRequest>
}

export interface BymEphemeralAgentPort {
  handleEphemeral(input: {
    readonly event: YunzaiMessageEvent
    readonly prepared: PreparedBymRequest
    readonly systemInstructions: readonly string[]
    readonly enableGroupContext: true
    readonly thinkingMode: ConfiguredThinkingMode
    readonly reasoningEffort: ConfiguredReasoningEffort
    readonly participation?: ParticipationRun
    readonly reserveProactive?: () => Promise<boolean>
  }): Promise<ChatReplyEnvelope>
}

export interface RuntimePresentationHookFactory {
  forActiveEvent(event: YunzaiMessageEvent): RuntimePresentationHooks
}

export interface YunzaiBymController {
  bym(event: YunzaiMessageEvent): Promise<false>
}

export interface BymDiagnosticsPort {
  record(entry: Readonly<Record<string, unknown>>): void
}

export interface YunzaiBymControllerOptions {
  readonly activeParticipation?: (event: YunzaiMessageEvent, directlyAddressed: boolean, sampled: boolean) => ParticipationRun | null | undefined
  readonly coordinate?: (event: YunzaiMessageEvent, direct: boolean) => ProactiveLease | null | undefined
  readonly policy: BymPolicyPort
  readonly random: () => number
  readonly promptScreening: BymPromptScreeningPort
  readonly requests: BymRequestPreparationPort
  readonly agent: BymEphemeralAgentPort
  readonly presentationSettings: PresentationSettingsPort
  readonly hooks: RuntimePresentationHookFactory
  readonly presenter: Pick<ReplyPresenter, 'present'>
  readonly completionCoordinator: PresentationCompletionCoordinator
  readonly participation?: {
    observe(input: Readonly<{ event: YunzaiMessageEvent; explicitlyAddressed: boolean; eligible: boolean; legacyAllowed: boolean }>): ParticipationCandidate | null
    replied(candidate: ParticipationCandidate): void
  }
  readonly diagnostics?: BymDiagnosticsPort
  readonly gatekeeper?: BymGatekeeper
  readonly isGroupAllowed?: (event: YunzaiMessageEvent) => boolean | Promise<boolean>
  readonly isMuted?: (event: YunzaiMessageEvent) => Promise<boolean>
  readonly reactToMessage?: (event: YunzaiMessageEvent, emojiId: string) => Promise<boolean>
}

function recordDiagnostic (
  port: BymDiagnosticsPort | undefined,
  entry: Readonly<Record<string, unknown>>
): void {
  try {
    port?.record(entry)
  } catch {}
}

function eventGroupId (event: YunzaiMessageEvent): string | null {
  const value = event.group_id
  return typeof value === 'string' || typeof value === 'number'
    ? String(value)
    : null
}

function eventActorId (event: YunzaiMessageEvent): string {
  const value = event.sender?.user_id ?? event.user_id
  return typeof value === 'string' || typeof value === 'number'
    ? String(value)
    : ''
}

function recallAfterMs (
  policy: BymPolicySnapshot,
  retaliation: boolean
): number | null {
  if (!retaliation || !policy.retaliationRecallEnabled) return null
  const seconds = Math.min(
    Math.max(Math.trunc(Number(policy.retaliationRecallSeconds) || 100), 1),
    3_600
  )
  return seconds * 1_000
}

function proactiveSystemInstruction (
  policy: BymPolicySnapshot,
  retaliation: boolean
): string {
  const prefix = `你的名字是“${policy.assistantLabel}”，你是QQ群里的一名普通群友。` +
    '请结合用户发言和聊天记录作出回应，表现得随性自然，最好参与讨论、融入其中。' +
    '不要过分插科打诨，不知道说什么可以复读群友的话。' +
    '要求你做搜索、发图、发视频和音乐等操作时必须使用工具，不可以直接发[图片]蒙混过关。' +
    '优先使用中文；如果此时不需要自己说话，只回复<EMPTY>。'
  const suffix = '\n' +
    `你的回复应该尽可能简练，像人类一样随意，不要附加聊天记录格式（比如${policy.assistantLabel}：），禁止重复聊天记录。`
  const customBudget = Math.max(0, 16_384 - prefix.length - suffix.length)
  const preset = policy.preset.slice(0, customBudget)
  const retaliationPrompt = retaliation
    ? policy.retaliationPrompt.slice(0, customBudget - preset.length)
    : ''
  return `${prefix}${preset}${retaliationPrompt}${suffix}`
}

function assertPreparedIntent (
  prepared: PreparedBymRequest,
  expectedRecallAfterMs: number | null
): void {
  const route = prepared.route
  if (route.requestKind !== 'proactive_chat' || route.profile !== 'proactive' ||
    route.presentationIntent.kind !== 'proactive' ||
    route.presentationIntent.recallAfterMs !== expectedRecallAfterMs ||
    prepared.evidence.prompt.trim() === '') {
    throw new TypeError('prepared BYM request is invalid')
  }
}

async function completeProactive (
  options: YunzaiBymControllerOptions,
  event: YunzaiMessageEvent,
  prepared: PreparedBymRequest,
  envelope: FinalChatReplyEnvelope
): Promise<boolean> {
  const route = prepared.route
  const result = await options.completionCoordinator.complete({
    envelope,
    present: async projection => {
      const presentationSettings = await options.presentationSettings.load(route.actorId)
      const hooks = options.hooks.forActiveEvent(event)
      return await options.presenter.present(Object.freeze({
        route,
        profile: proactiveProfile({
          recallAfterMs: route.presentationIntent.recallAfterMs
        }),
        result: projection.result,
        sessionPersistence: projection.sessionPersistence,
        settings: presentationSettings,
        citationForwards: Object.freeze([]),
        suggestions: Object.freeze([]),
        hooks
      }))
    }
  })
  return result.deliveries.some(delivery => delivery.kind === 'sent')
}

const MAX_RECENT_GROUPS = 200
const MAX_RECENT_LINES_PER_GROUP = 6
const MAX_RECENT_LINE_CHARS = 100

function pushRecentLine (
  ringByGroup: Map<string, string[]>,
  groupId: string,
  event: YunzaiMessageEvent
): string {
  const sender = event.sender as { card?: unknown; nickname?: unknown } | undefined
  const nameRaw = typeof sender?.card === 'string' && sender.card.trim() !== ''
    ? sender.card
    : (typeof sender?.nickname === 'string' ? sender.nickname : '群友')
  const name = nameRaw.trim().slice(0, 16) || '群友'
  const text = typeof event.msg === 'string' ? event.msg.replace(/\s+/gu, ' ').trim().slice(0, MAX_RECENT_LINE_CHARS) : ''
  let list = ringByGroup.get(groupId)
  if (list === undefined) {
    if (ringByGroup.size >= MAX_RECENT_GROUPS) {
      const oldestKey = ringByGroup.keys().next().value
      if (oldestKey !== undefined) ringByGroup.delete(oldestKey)
    }
    list = []
    ringByGroup.set(groupId, list)
  }
  const previousContext = list.join('\n')
  if (text !== '') {
    list.push(`${name}: ${text}`)
    if (list.length > MAX_RECENT_LINES_PER_GROUP) list.shift()
  }
  return previousContext
}

async function runBym (
  options: YunzaiBymControllerOptions,
  event: YunzaiMessageEvent,
  recentLinesByGroup: Map<string, string[]>
): Promise<void> {
  const policy = options.policy.snapshot()
  if (!policy.enabled) return
  if (event.isGroup !== true) return
  const groupId = eventGroupId(event)
  if (groupId === null) return
  const selfId = String(event.self_id ?? event.bot?.uin ?? '').trim()
  const senderId = eventActorId(event)
  if (selfId !== '' && senderId === selfId) return
  if (policy.disabledGroupIds.includes(groupId)) return
  if (options.isGroupAllowed !== undefined && !await options.isGroupAllowed(event)) return
  if (options.isMuted !== undefined && await options.isMuted(event)) return
  const recentContext = pushRecentLine(recentLinesByGroup, groupId, event)

  const trigger = decideBymTrigger({
    message: event.msg,
    assistantLabel: policy.assistantLabel,
    hasLeadingAlias: (event as { readonly hasAlias?: unknown }).hasAlias === true,
    recognizeLeadingAlias: policy.recognizeLeadingAlias
  })
  if (trigger.prompt === null) return

  const legacyAllowed = legacyParticipationAllowed({
    explicitlyAddressed: trigger.explicitlyAddressed,
    ratePercent: policy.ratePercent,
    sample: trigger.explicitlyAddressed ? null : options.random()
  })
  let candidate: ParticipationCandidate | null = null
  try {
    candidate = options.participation?.observe({ event,
      explicitlyAddressed: trigger.explicitlyAddressed, eligible: true, legacyAllowed }) ?? null
  } catch {}
  const activeDirect = trigger.explicitlyAddressed && ((event as { hasAlias?: unknown }).hasAlias === true ||
    (typeof policy.assistantLabel === 'string' && policy.assistantLabel.trim() !== '' && trigger.prompt.trimStart().startsWith(policy.assistantLabel)))
  const activeRun = options.activeParticipation?.(event, activeDirect, legacyAllowed)
  if (activeRun === null) return

  if (activeRun === undefined) {
    const useSmartGate = !trigger.explicitlyAddressed &&
      options.gatekeeper !== undefined &&
      policy.smartGateEnabled === true
    if (useSmartGate) {
      if (policy.ratePercent <= 0) return
      const cooldownSeconds = policy.cooldownSeconds ?? 45
      if (groupId !== null && !options.gatekeeper!.canConsider(groupId, cooldownSeconds)) return
      const sampleRate = policy.gateSampleRate ?? 20
      if (sampleRate <= 0 || options.random() * 100 >= sampleRate) return
      const preSkipReason = shouldPreSkipBymGate(trigger.prompt, recentContext)
      if (preSkipReason !== null) {
        recordDiagnostic(options.diagnostics, Object.freeze({
          event: 'groupmate.bym.gate',
          action: 'skip',
          reason: preSkipReason,
          skippedLocal: true
        }))
        return
      }
      const sender = event.sender as { card?: unknown; nickname?: unknown } | undefined
      const senderName = (typeof sender?.card === 'string' && sender.card.trim() !== ''
        ? sender.card
        : (typeof sender?.nickname === 'string' ? sender.nickname : '群友')).trim()
      if (await options.promptScreening.isBlocked({
        event,
        prompt: trigger.prompt
      })) return
      const decision = await options.gatekeeper!.evaluate({
        groupId: groupId ?? '',
        senderName,
        message: trigger.prompt,
        recentContext,
        assistantLabel: policy.assistantLabel
      })
      recordDiagnostic(options.diagnostics, Object.freeze({
        event: 'groupmate.bym.gate',
        action: decision.action,
        reason: decision.reason,
        ...(decision.usage === undefined ? {} : {
          inputTokens: decision.usage.inputTokens, // secret-scan:allow
          outputTokens: decision.usage.outputTokens, // secret-scan:allow
          ...(decision.usage.inputCache === undefined ? {} : {
            cacheHitTokens: decision.usage.inputCache.hitTokens, // secret-scan:allow
            cacheMissTokens: decision.usage.inputCache.missTokens // secret-scan:allow
          })
        })
      }))
      if (decision.action === 'react' && decision.emojiId !== undefined) {
        const reacted = await options.reactToMessage?.(event, decision.emojiId).catch(() => false) ?? false
        if (reacted && groupId !== null) options.gatekeeper!.recordSpoke(groupId)
        return
      }
      if (decision.action !== 'reply' || !decision.shouldReply) {
        if (groupId !== null && decision.action === 'skip') {
          options.gatekeeper!.recordSpoke(groupId)
        }
        return
      }
    } else if (!legacyAllowed) {
      return
    }
  }

  let sent = false, paused = false
  try {

    const prompt = trigger.prompt
    const actorId = eventActorId(event)
    const retaliationHit = policy.retaliationWords.some(word => prompt.includes(word))
    const retaliation = retaliationHit &&
      !policy.retaliationBlacklistActorIds.includes(actorId)
    const recall = recallAfterMs(policy, retaliation)
    const presentationIntent = Object.freeze({
      schemaVersion: 1 as const,
      kind: 'proactive' as const,
      recallAfterMs: recall
    })
    const prepared = await options.requests.prepare({
      event,
      prompt,
      presentationIntent
    })
    assertPreparedIntent(prepared, recall)
    if (await options.promptScreening.isBlocked({
      event,
      prompt: prepared.evidence.prompt
    })) return

    const direct = activeRun === undefined ? trigger.explicitlyAddressed : activeRun.admission === 'queue'
    const lease = options.coordinate?.(event, direct)
    if (options.coordinate !== undefined && lease === null) return
    try {
      const envelope = await options.agent.handleEphemeral({
        event,
        prepared,
        systemInstructions: Object.freeze([
          proactiveSystemInstruction(policy, retaliation),
          ...(activeRun?.instructions ?? [])
        ]),
        enableGroupContext: true,
        thinkingMode: policy.thinkingMode,
        reasoningEffort: policy.reasoningEffort,
        ...(activeRun === undefined ? {} : { participation: activeRun }),
        ...(direct || !lease?.reserve ? {} : { reserveProactive: lease.reserve })
      })
      recordDiagnostic(options.diagnostics, createChatRequestLog({
        mode: 'api',
        stream: false,
        prompt: prepared.evidence.prompt,
        correlation: Object.freeze({
          runRef: envelope.runRef,
          terminalObservationId: 'not_attempted'
        })
      }))
      if (envelope.kind === 'paused') { paused = true; return }
      const responseCorrelation = Object.freeze({
        runRef: envelope.runRef,
        terminalObservationId: envelope.runRef === 'unavailable'
          ? 'not_attempted' as const
          : envelope.terminal?.snapshot.observationId ?? 'unavailable' as const
      })
      if (envelope.kind === 'failed') {
        recordDiagnostic(options.diagnostics, createChatErrorLog({
          mode: 'api',
          error: envelope.error,
          category: getChatErrorPresentation(envelope.error).code,
          correlation: responseCorrelation
        }))
      }
      if (((activeRun?.admission === 'immediate' || lease?.reserve) && envelope.kind !== 'completed') ||
        (!direct && lease && !lease.current())) {
        await options.completionCoordinator.complete({ envelope, present: async () => Object.freeze({
          schemaVersion: 1 as const, outcome: 'skipped' as const, deliveries: Object.freeze([])
        }) })
        return
      }
      recordDiagnostic(options.diagnostics, createChatResponseLog({
        mode: 'api',
        correlation: responseCorrelation,
        response: envelope.kind === 'completed' && envelope.completion.kind === 'reply_text'
          ? { text: envelope.completion.text }
          : envelope.kind === 'failed'
            ? { error: true }
            : {}
      }))
      const delivered = await completeProactive(options, event, prepared, envelope)
      sent = delivered && envelope.kind === 'completed' && envelope.completion.kind === 'reply_text'
      if (delivered && groupId !== null) {
        options.gatekeeper?.recordSpoke(groupId)
      }
      if (delivered && candidate !== null) {
        try { options.participation?.replied(candidate) } catch {}
      }
    } finally { await lease?.finish(sent) }
  } finally { if (!paused) activeRun?.finish(sent) }
}

export function createYunzaiBymController (
  options: YunzaiBymControllerOptions
): YunzaiBymController {
  const recentLinesByGroup = new Map<string, string[]>()
  return Object.freeze({
    async bym (event: YunzaiMessageEvent): Promise<false> {
      try {
        await runBym(options, event, recentLinesByGroup)
      } catch (error) {
        recordDiagnostic(options.diagnostics, Object.freeze({
          event: 'groupmate.bym.error',
          errorName: error instanceof Error ? error.name : 'UnknownError'
        }))
      }
      return false
    }
  })
}
