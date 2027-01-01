import type { ContextDependencyProof } from '../agent/context/ContextDependency.js'
import { bindRunBoundaryGuard, bindRunFinalDelivery, transferRunBoundaryGuard, type RunBoundary } from '../agent/run/RunBoundary.js'
import { isParticipationRun, type ParticipationRun } from '../agent/participation/ParticipationRun.js'
import { createHash, randomUUID } from 'node:crypto'
import { createSemanticSummaryPort } from '../agent/context/SemanticSummaryPort.js'
import {
  AgentError,
  serializeAgentError
} from '../agent/contracts/error.js'
import type { AgentEvent } from '../agent/contracts/event.js'
import type { AgentContentPart, AgentMessage } from '../agent/contracts/content.js'
import {
  agentMessageText,
  resourceReferenceLabel
} from '../agent/contracts/content-projection.js'
import type { SessionPersistenceOutcome } from '../agent/contracts/completion.js'
import type { SessionAddress } from '../agent/contracts/identity.js'
import {
  parseRunAdvanceResult,
  type RunAdvanceResult
} from '../agent/contracts/result.js'
import type { AbortOptions, ListOptions, SaveOptions } from '../agent/contracts/storage.js'
import type { ContextBudget } from '../agent/context/context-budget.js'
import type { ContextArtifactStore } from '../agent/context/context-artifact-store.js'
import {
  ContextEngine,
  imageInputExpired,
  referenceInstantMs
} from '../agent/context/context-engine.js'
import type { ContextInput, ContextItem } from '../agent/context/context-item.js'
import type {
  HostImageLinkCandidate,
  HostImageLinkDecision,
  HostImageLinkResolveContext
} from './host-image-link-service.js'
import type {
  ModelMessage,
  ModelProviderError
} from '../agent/model/model-adapter.js'
import { MAX_MODEL_IMAGE_URLS, publicModelImageUrl } from '../agent/model/model-adapter.js'
import type { ModelCapabilityOverride } from '../agent/model/model-capability.js'
import type {
  PresentationRouteV1,
  RecoveredLegacyPresentationRoute
} from '../agent/contracts/interaction.js'
import { recoveredLegacyRoute } from '../agent/contracts/interaction.js'
import type {
  RunApprovalDecisionCommand,
  RunApprovalDisplayCommand,
  RunControlOptions,
  RunEngine,
  RunRuntimeBinding
} from '../agent/run/run-engine.js'
import type { RunCheckpoint } from '../agent/run/run-checkpoint.js'
import {
  RunAdmissionRejectionError,
  type RunAdmission,
  type RunLease
} from '../agent/run/run-admission.js'
import {
  RunReferenceConflictError,
  type RunStore
} from '../agent/run/run-store.js'
import {
  DEFAULT_SUCCESS_SAMPLE_RATE_PERCENT,
  MAXIMUM_SUCCESS_SAMPLE_RATE_PERCENT,
  createFrozenObservationPolicy,
  type FrozenObservationPolicyV1
} from '../agent/run/run-observation.js'
import { createRunRef } from '../agent/run/run-reference.js'
import { isTerminalRunStatus } from '../agent/run/run-state.js'
import type { ApprovalInterruption } from '../agent/run/interruption.js'
import {
  parseAgentSessionState,
  type AgentSessionState,
  type CanonicalConversationItem,
  type ProviderProtocolSpan
} from '../agent/session/agent-session-state.js'
import type { SessionRecord, SessionSummary } from '../agent/session/session-record.js'
import {
  compactSessionHistory,
  prefixCacheLikelyCold
} from '../agent/session/session-history-compaction.js'
import {
  historySummaryMessages
} from '../agent/session/session-history-summary.js'
import type { SessionStore } from '../agent/session/session-store.js'
import type { TerminalCommitReceiptV1 } from '../agent/run/run-store.js'
import type { RunTerminalSnapshotV2 } from '../agent/run/run-observation.js'
import {
  progressResumeStateFromEvents,
  RunProgressPresenter,
  type ProgressDelivery
} from './run-progress-presenter.js'
import type { RunPresentationLifecycle } from './run-presentation-lifecycle.js'
import type {
  OutboundPart,
  YunzaiOutboundPort
} from './presentation/yunzai-outbound-port.js'
import {
  activateRequestObservation,
  beginRequestObservation,
  createRequestObservationDraft,
  type ActiveRequestObservationContextV1,
  type AdmissionRejectionReason,
  type ApprovalRecoveryDeferred,
  type RequestObservationContextV1,
  type RequestObservationDraftV1,
  type RequestObservationOutcome
} from './request-observation.js'
import type { FinalPresentationProjection } from './request-observation-completion.js'
import type {
  YunzaiAgentRequest,
  YunzaiAgentRequestDraft
} from './yunzai-request-adapter.js'
import { createRunContextPlanner } from './run-context-planner.js'

export type PausedChatReplyEnvelope =
  Extract<RunAdvanceResult, { readonly kind: 'paused' }> & {
    readonly requestObservationContext: ActiveRequestObservationContextV1
  }

type WithFinalObservationMetadata<T> = T & {
  readonly requestObservationDraft: RequestObservationDraftV1
  readonly sessionPersistence: SessionPersistenceOutcome
}

export type FinalChatReplyEnvelope = WithFinalObservationMetadata<
Exclude<RunAdvanceResult, { readonly kind: 'paused' }>
>

export type ChatReplyEnvelope = PausedChatReplyEnvelope | FinalChatReplyEnvelope

export function projectRunAdvanceResult (
  envelope: ChatReplyEnvelope
): RunAdvanceResult {
  if (envelope.kind === 'completed') {
    return parseRunAdvanceResult(Object.freeze({
      kind: envelope.kind,
      runId: envelope.runId,
      runRef: envelope.runRef,
      completion: envelope.completion,
      output: envelope.output,
      presentationTrace: envelope.presentationTrace,
      terminal: envelope.terminal
    }))
  }
  if (envelope.kind === 'paused') {
    return parseRunAdvanceResult(Object.freeze({
      kind: envelope.kind,
      runId: envelope.runId,
      runRef: envelope.runRef,
      interruption: envelope.interruption
    }))
  }
  if (envelope.kind === 'failed') {
    return parseRunAdvanceResult(Object.freeze({
      kind: envelope.kind,
      runId: envelope.runId,
      runRef: envelope.runRef,
      error: envelope.error,
      terminal: envelope.terminal
    }))
  }
  return parseRunAdvanceResult(Object.freeze({
    kind: envelope.kind,
    runId: envelope.runId,
    runRef: envelope.runRef,
    reason: envelope.reason,
    terminal: envelope.terminal
  }))
}

export function projectFinalPresentation (
  envelope: FinalChatReplyEnvelope
): FinalPresentationProjection {
  const result = transferRunBoundaryGuard(envelope, projectRunAdvanceResult(envelope))
  if (result.kind === 'paused') {
    throw new TypeError('final presentation cannot project a paused run')
  }
  const draft = envelope.requestObservationDraft
  if (draft === null || typeof draft !== 'object') {
    throw new TypeError('final presentation request observation draft is invalid')
  }
  if (draft.runRef !== result.runRef) {
    throw new TypeError('final presentation run reference does not match')
  }
  const terminalObservationId = result.terminal?.snapshot.observationId
  if (terminalObservationId !== undefined &&
    draft.terminalObservationId !== terminalObservationId) {
    throw new TypeError('final presentation terminal observation does not match')
  }
  if (terminalObservationId === undefined &&
    draft.terminalObservationId !== 'unavailable' &&
    draft.terminalObservationId !== 'not_attempted') {
    throw new TypeError('final presentation terminal observation is unavailable')
  }

  const persistence = envelope.sessionPersistence
  const completedOrdinary = result.kind === 'completed' &&
    draft.requestKind === 'ordinary_chat'
  const validPersistence = persistence === 'saved'
    ? completedOrdinary && draft.outcome === 'completed' &&
      draft.sessionSaveDurationMs !== 'not_attempted'
    : persistence === 'failed'
      ? completedOrdinary && draft.outcome === 'failed_session_save'
      : persistence === 'not_attempted'
        ? draft.outcome !== 'failed_session_save' &&
          draft.sessionSaveDurationMs === 'not_attempted'
        : false
  if (!validPersistence) {
    throw new TypeError('final presentation session persistence is invalid')
  }
  return Object.freeze({ result, sessionPersistence: persistence })
}

export interface ActivePresentationContext {
  readonly runRef: string
  readonly requestRef: string
  readonly route: PresentationRouteV1 | RecoveredLegacyPresentationRoute
}

export interface AgentServiceRequestOptions extends RunControlOptions {
  /** Host-only callback. It is never part of a prompt, checkpoint, retry or resumed run. */
  readonly reserveProactive?: () => Promise<boolean>
  readonly participation?: ParticipationRun
  readonly requestObservationContext?: RequestObservationContextV1
  readonly presentationLifecycle?: RunPresentationLifecycle
}

const ownSummarySourceCommits = new WeakMap<RunRuntimeBinding,
  (record: SessionRecord<AgentSessionState>, options: Parameters<SessionStore<AgentSessionState>['save']>[1]) => Promise<void>>()

export interface AgentServiceRunRuntime {
  readonly discardSessionHistory?: boolean
  readonly binding: Readonly<Pick<
    RunRuntimeBinding,
    'snapshot' | 'semanticSummaryAllowed' | 'onContextDispatch' | 'providerRequestMetadata' | 'contextDependencies' | 'checkBoundary' | 'prepareToolContext' | 'contextFor' |
    'approvalControlContext'
  >>
  readonly progress?: ProgressDelivery
  readonly runtimeFacts?: readonly ContextItem[]
  readonly groupContext?: readonly ContextItem[]
  readonly memoryContext?: readonly ContextItem[]
  readonly onSessionImageRefs?: (refs: ReadonlyMap<string, string>) => void
}

export interface ConversationSessionPort {
  get(address: SessionAddress, options?: AbortOptions): Promise<SessionRecord<AgentSessionState> | null>
  list(query: { readonly botId: string }, options?: ListOptions): AsyncIterable<SessionSummary>
  delete(address: SessionAddress, options?: AbortOptions): Promise<boolean>
  deleteAll(query: { readonly botId: string }, options?: AbortOptions): Promise<number>
  fork(
    source: SessionAddress,
    target: SessionAddress,
    startedBy: SessionRecord<AgentSessionState>['startedBy'],
    options?: SaveOptions
  ): Promise<SessionRecord<AgentSessionState>>
}

export interface AgentServiceOptions {
  readonly sessions: SessionStore<AgentSessionState>
  readonly runStore: RunStore
  readonly admission: Pick<RunAdmission, 'acquire' | 'recover'> & Partial<Pick<RunAdmission, 'tryAcquire'>>
  readonly contextEngine: ContextEngine
  readonly contextArtifactStore?: ContextArtifactStore
  readonly modelCapabilityOverride?: ModelCapabilityOverride
  readonly progressPresenter: RunProgressPresenter
  readonly createEngine: (observer: (event: AgentEvent) => void) => RunEngine
  readonly createRuntime: (
    request: YunzaiAgentRequest,
    signal: AbortSignal,
    inherited?: ContextDependencyProof,
    legacyHistory?: boolean
  ) => Promise<AgentServiceRunRuntime>
  readonly recoverRuntime?: (checkpoint: RunCheckpoint) => Promise<AgentServiceRunRuntime>
  readonly createPresentationLifecycle?: (
    route: PresentationRouteV1 | RecoveredLegacyPresentationRoute
  ) => RunPresentationLifecycle | Promise<RunPresentationLifecycle>
  readonly now?: () => Date
  readonly generateId?: () => string
  readonly createRunRef?: () => string
  readonly observationLevel?: () => unknown
  readonly observationSuccessSampleRate?: () => unknown
  readonly monotonicNow?: () => number | 'unavailable'
  readonly onTerminalSnapshot?: (snapshot: RunTerminalSnapshotV2) => void
  readonly onTerminalCommitReceipt?: (receipt: TerminalCommitReceiptV1) => void
  readonly onObserverFailure?: (entry: Readonly<{
    event: 'agent.observer_failed'
  }>) => void
  readonly defaultSessionTtlSeconds?: number
  /**
   * Keeps replayed host media links usable.
   *
   * Host image links are signed with a key that rotates, so a link stored in
   * conversation history has to be re-signed before it is replayed. Leaving the
   * port out keeps the previous behaviour: links replay exactly as captured.
   */
  readonly hostImageLinks?: HostImageLinkPort
}

export interface HostImageLinkPort {
  resolve (
    candidates: readonly HostImageLinkCandidate[],
    context: HostImageLinkResolveContext,
    signal?: AbortSignal
  ): Promise<ReadonlyMap<string, HostImageLinkDecision>>
}

interface PendingRun {
  readonly participation?: ParticipationRun
  readonly runId: string
  readonly request: YunzaiAgentRequest | null
  readonly session: SessionRecord<AgentSessionState> | null
  readonly binding: RunRuntimeBinding
  readonly lease: RunLease
  readonly ephemeral: boolean
  readonly requestObservationContext: ActiveRequestObservationContextV1
  readonly progress?: ProgressDelivery
}

interface RunOperationState {
  count: number
  readonly idle: Promise<void>
  readonly resolve: () => void
}

function isApprovalRecoveryDeferred (
  value: PendingRun | ApprovalRecoveryDeferred
): value is ApprovalRecoveryDeferred {
  return 'kind' in value && value.kind === 'approval_deferred'
}

const EMPTY_ITEMS: readonly ContextItem[] = Object.freeze([])
const EMPTY_HOST_IMAGE_LINKS: ReadonlyMap<string, HostImageLinkDecision> =
  Object.freeze(new Map<string, HostImageLinkDecision>())
/** Share of a context source discarded per trim, so cuts amortize over turns. */
const CONTEXT_TRIM_BATCH_PERCENT = 20

function imageResourceParts (
  message: AgentMessage
): readonly Extract<AgentContentPart, { type: 'resource_ref' }>[] {
  return message.parts.filter((
    part
  ): part is Extract<AgentContentPart, { type: 'resource_ref' }> => (
    part.type === 'resource_ref' && part.resourceType === 'image'
  ))
}

function hostImageLinkCandidates (
  items: readonly ContextItem[]
): readonly HostImageLinkCandidate[] {
  const candidates: HostImageLinkCandidate[] = []
  for (const item of items) {
    if (item.message.role !== 'user') continue
    const createdAtMs = Date.parse(item.message.createdAt)
    for (const part of imageResourceParts(item.message)) {
      candidates.push(Object.freeze({
        resourceId: part.resourceId,
        capturedAtMs: Number.isFinite(createdAtMs) ? createdAtMs : null
      }))
    }
  }
  return Object.freeze(candidates)
}

/**
 * Applies host link decisions to the replayed context.
 *
 * A re-signed link replaces the captured one, and a link the host no longer
 * serves keeps its text projection while its declared expiry leaves the image
 * reference out of the model request.
 */
function withHostImageLinks (
  items: readonly ContextItem[],
  decisions: ReadonlyMap<string, HostImageLinkDecision>
): readonly ContextItem[] {
  if (decisions.size === 0) return items
  return Object.freeze(items.map(item => {
    if (item.message.role !== 'user') return item
    if (!imageResourceParts(item.message).some(part => decisions.has(part.resourceId))) {
      return item
    }
    const parts = item.message.parts.map(part => {
      if (part.type !== 'resource_ref' || part.resourceType !== 'image') return part
      const decision = decisions.get(part.resourceId)
      if (decision === undefined) return part
      return Object.freeze({
        ...part,
        resourceId: decision.link,
        expiresAt: decision.expiresAt
      })
    })
    return Object.freeze({
      ...item,
      message: Object.freeze({ ...item.message, parts: Object.freeze(parts) })
    })
  }))
}

function callbackPresentationLifecycle (
  route: PresentationRouteV1 | RecoveredLegacyPresentationRoute,
  progress: RunProgressPresenter,
  delivery: ProgressDelivery | undefined
): RunPresentationLifecycle {
  let started = false
  let settled: Promise<void> | undefined
  const outbound: YunzaiOutboundPort = Object.freeze({
    target: route.sessionAddress,
    async deliver (part: OutboundPart, attempt: 1 | 2) {
      if (delivery === undefined || part.media !== 'text' ||
        part.atoms.some(atom => atom.kind !== 'text')) {
        return Object.freeze({
          kind: 'failed_definite', media: part.media, attempt, code: 'invalid_target'
        }) as never
      }
      await delivery(part.atoms.map(atom => atom.kind === 'text' ? atom.text : '').join(''))
      return Object.freeze({
        kind: 'sent', media: part.media, attempt,
        receipt: Object.freeze({ schemaVersion: 1, media: part.media })
      }) as never
    },
    async recall () {
      return Object.freeze({ kind: 'failed_definite', code: 'message_id_unavailable' })
    }
  })
  return Object.freeze({
    async onRunStarted (
      input: Parameters<RunPresentationLifecycle['onRunStarted']>[0]
    ): Promise<void> {
      if (started) return
      started = true
      progress.attach(Object.freeze({
        runId: input.runId,
        runRef: input.runRef,
        requestKind: route.requestKind === 'legacy_unknown'
          ? 'recovered_legacy_plain_text'
          : route.requestKind,
        observationPolicy: input.observationPolicy,
        resume: input.progressResume ?? Object.freeze({
          attempts: 0,
          seenStages: Object.freeze([])
        }),
        outbound,
        indicator: null
      }))
    },
    async onRunSettled (
      input: Parameters<RunPresentationLifecycle['onRunSettled']>[0]
    ): Promise<void> {
      if (!started) return
      if (settled === undefined) {
        settled = (async () => {
          try {
            await progress.drain(input.runId)
          } catch {
            // Compatibility progress cleanup remains best effort.
          } finally {
            try {
              progress.detach(input.runId)
            } catch {
              // Detach failure cannot escape or cause a second cleanup pass.
            }
          }
        })()
      }
      await settled
    }
  })
}

const SAFE_ERROR_NAME = /^[A-Za-z0-9_.-]{1,64}$/

function safeErrorName (value: unknown): string | undefined {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') {
    return undefined
  }
  let current: object | null = value as object
  for (let depth = 0; current !== null && depth < 4; depth += 1) {
    let descriptor: PropertyDescriptor | undefined
    try {
      descriptor = Object.getOwnPropertyDescriptor(current, 'name')
    } catch {
      return undefined
    }
    if (descriptor !== undefined) {
      if (!Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string') {
        return undefined
      }
      return SAFE_ERROR_NAME.test(descriptor.value) ? descriptor.value : undefined
    }
    try {
      current = Object.getPrototypeOf(current)
    } catch {
      return undefined
    }
  }
  return undefined
}

function internalError (cause: unknown, stage = 'agent.service'): AgentError {
  const causeName = safeErrorName(cause)
  return new AgentError({
    code: 'internal_error',
    stage,
    retryable: false,
    userMessage: '处理请求时出现异常，请稍后重试。',
    ...(causeName === undefined ? {} : { details: { causeName } }),
    cause
  })
}

function asAgentError (error: unknown, stage = 'agent.service'): AgentError {
  return error instanceof AgentError ? error : internalError(error, stage)
}

function failedRunResult (
  runId: string,
  error: unknown,
  runRef: string | 'unavailable' = 'unavailable',
  stage = 'agent.service'
): Extract<RunAdvanceResult, { readonly kind: 'failed' }> {
  return Object.freeze({
    kind: 'failed',
    runId,
    runRef,
    error: serializeAgentError(asAgentError(error, stage)),
    terminal: null
  })
}

function cancellationReason (value: unknown, fallback = 'user_cancelled'): string {
  if (typeof value !== 'string') return fallback
  const normalized = value.trim()
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(normalized)
    ? normalized
    : fallback
}

function safeObservationLevel (
  read: (() => unknown) | undefined
): FrozenObservationPolicyV1['levelAtStart'] {
  if (read === undefined) return 'basic'
  try {
    const value = read()
    return value === 'off' || value === 'diagnostic' || value === 'basic'
      ? value
      : 'basic'
  } catch {
    return 'basic'
  }
}

function safeSuccessSampleRate (read: (() => unknown) | undefined): number {
  if (read === undefined) return DEFAULT_SUCCESS_SAMPLE_RATE_PERCENT
  try {
    const value = read()
    return Number.isSafeInteger(value) && Number(value) >= 0 &&
      Number(value) <= MAXIMUM_SUCCESS_SAMPLE_RATE_PERCENT
      ? Number(value)
      : DEFAULT_SUCCESS_SAMPLE_RATE_PERCENT
  } catch {
    return DEFAULT_SUCCESS_SAMPLE_RATE_PERCENT
  }
}

function freezeRequest (
  draft: YunzaiAgentRequestDraft,
  runRef: string
): YunzaiAgentRequest {
  return Object.freeze({
    ...draft,
    schemaVersion: 2,
    runRef
  })
}

function cancelledRunResult (
  runId: string,
  reason: unknown = 'user_cancelled',
  runRef: string | 'unavailable' = 'unavailable'
): Extract<RunAdvanceResult, { readonly kind: 'cancelled' }> {
  return Object.freeze({
    kind: 'cancelled',
    runId,
    runRef,
    reason: cancellationReason(reason),
    terminal: null
  })
}

function readMonotonic (
  clock: () => number | 'unavailable'
): number | 'unavailable' {
  try {
    const value = clock()
    return value === 'unavailable' ||
      (Number.isSafeInteger(value) && Number(value) >= 0)
      ? value
      : 'unavailable'
  } catch {
    return 'unavailable'
  }
}

function elapsed (
  started: number | 'unavailable',
  finished: number | 'unavailable'
): number | 'unavailable' {
  return started === 'unavailable' || finished === 'unavailable' || finished < started
    ? 'unavailable'
    : finished - started
}

function linkedAbortSignal (
  callerSignal: AbortSignal | undefined,
  lifecycleSignal: AbortSignal
): Readonly<{ signal: AbortSignal; dispose(): void }> {
  const controller = new AbortController()
  const sources = callerSignal === undefined
    ? [lifecycleSignal]
    : [callerSignal, lifecycleSignal]
  const listeners = new Map<AbortSignal, () => void>()
  for (const source of sources) {
    const forward = (): void => {
      controller.abort(cancellationReason(source.reason))
    }
    if (source.aborted) {
      forward()
      break
    }
    listeners.set(source, forward)
    source.addEventListener('abort', forward, { once: true })
  }
  return Object.freeze({
    signal: controller.signal,
    dispose: (): void => {
      for (const [source, listener] of listeners) {
        source.removeEventListener('abort', listener)
      }
      listeners.clear()
    }
  })
}

function modelMessageFor (item: ContextItem, referenceAtMs: number): ModelMessage {
  if (item.modelMessage !== undefined) return item.modelMessage
  const content = agentMessageText(item.message)
  if (item.message.role === 'system') return Object.freeze({ role: 'system', content })
  if (item.message.role === 'user') {
    const imageUrls = Object.freeze(item.message.parts
      .filter((part): part is Extract<AgentContentPart, { type: 'resource_ref' }> => (
        part.type === 'resource_ref' && part.resourceType === 'image' &&
        !imageInputExpired(part, referenceAtMs)
      ))
      .map(part => {
        try {
          return publicModelImageUrl(part.resourceId)
        } catch {
          return null
        }
      })
      .filter((value): value is string => value !== null))
    return imageUrls.length === 0
      ? Object.freeze({ role: 'user', content })
      : Object.freeze({ role: 'user', content, imageUrls })
  }
  if (item.message.role === 'assistant') return Object.freeze({ role: 'assistant', content,
    ...(item.assistantState === undefined ? {} : { providerState: item.assistantState }) })
  throw new AgentError({
    code: 'invalid_session',
    stage: 'context.session',
    retryable: false,
    userMessage: '会话历史格式不兼容，请重新开始对话。'
  })
}

function mergeableTextRole (
  message: ModelMessage
): 'system' | 'developer' | 'user' | 'assistant' | null {
  if (message.role === 'tool') return null
  if (message.role !== 'assistant') return message.role
  return typeof message.content === 'string' && message.toolCalls === undefined &&
    message.providerState === undefined
    ? 'assistant'
    : null
}

function coalesceModelMessages (
  messages: readonly ModelMessage[]
): readonly ModelMessage[] {
  const result: ModelMessage[] = []
  for (const message of messages) {
    const role = mergeableTextRole(message)
    const previous = result.at(-1)
    if (role !== null && previous !== undefined &&
      mergeableTextRole(previous) === role) {
      const imageUrls = role === 'user'
        ? Object.freeze([...new Set([
            ...(previous.role === 'user' ? previous.imageUrls ?? [] : []),
            ...(message.role === 'user' ? message.imageUrls ?? [] : [])
          ])].slice(0, MAX_MODEL_IMAGE_URLS))
        : undefined
      result[result.length - 1] = Object.freeze({
        role,
        content: `${previous.content ?? ''}\n\n${message.content ?? ''}`,
        ...(imageUrls === undefined || imageUrls.length === 0 ? {} : { imageUrls })
      }) as ModelMessage
    } else {
      result.push(message)
    }
  }
  return Object.freeze(result)
}

function systemItem (
  runId: string,
  instruction: string,
  index: number,
  createdAt: string
): ContextItem {
  const id = `system:${runId}:${index}`
  return Object.freeze({
    id,
    source: 'system_instruction',
    message: Object.freeze({
      id,
      role: 'system',
      parts: Object.freeze([{ type: 'text' as const, text: instruction }]),
      createdAt,
      provenance: Object.freeze({
        source: 'system_instruction',
        trust: 'trusted',
        sensitivity: 'sensitive',
        sourceId: id,
        createdAt
      })
    })
  })
}

function protocolMessageItem (
  span: ProviderProtocolSpan,
  modelMessage: ModelMessage,
  index: number
): ContextItem {
  const id = `protocol:${span.id}:${index}`
  return Object.freeze({
    id,
    source: 'session_history',
    protocolSpanId: span.id,
    modelMessage,
    message: Object.freeze({
      id,
      role: modelMessage.role === 'tool'
        ? 'tool'
        : modelMessage.role === 'assistant'
          ? 'assistant'
          : modelMessage.role === 'system'
            ? 'system'
            : 'user',
      parts: Object.freeze([{ type: 'text' as const, text: '[provider protocol]' }]),
      createdAt: span.createdAt,
      provenance: Object.freeze({
        source: 'provider_protocol',
        trust: 'trusted',
        sensitivity: 'sensitive',
        sourceId: span.id,
        createdAt: span.createdAt
      })
    })
  })
}

function historySummaryItems (
  state: AgentSessionState
): readonly ContextItem[] {
  const summary = state.historySummary
  if (summary === undefined) return EMPTY_ITEMS
  const sourceId = `history-summary:${summary.coveredThrough}`
  return Object.freeze(historySummaryMessages(summary).map(entry => {
    const id = `history-summary:${entry.role}`
    return Object.freeze({
      id: `session:${id}`,
      source: 'session_history' as const,
      // A standalone acknowledgement can look like a reply to an unrelated turn.
      atomicGroupId: 'session:history-summary',
      message: Object.freeze({
        id,
        role: entry.role,
        parts: Object.freeze([Object.freeze({ type: 'text' as const, text: entry.text })]),
        createdAt: summary.updatedAt,
        provenance: Object.freeze({
          source: 'session_summary',
          trust: 'untrusted' as const,
          sensitivity: 'sensitive' as const,
          sourceId,
          createdAt: summary.updatedAt
        })
      })
    })
  }))
}

function sessionItems (
  state: AgentSessionState
): readonly ContextItem[] {
  const items = state.messages
  return Object.freeze([
    ...historySummaryItems(state),
    ...items.flatMap(item => {
      if (item.kind === 'message') {
        return [Object.freeze({
          id: `session:${item.message.id}`,
          source: 'session_history' as const,
          message: item.message,
          ...(item.providerState === undefined ? {} : { assistantState: item.providerState })
        })]
      }
      return item.messages.map((message, index) => protocolMessageItem(item, message, index))
    })
  ])
}

function atomicGroups (items: readonly ContextItem[]): readonly (readonly ContextItem[])[] {
  const groups: Array<readonly ContextItem[]> = []
  const positions = new Map<string, number>()
  for (const item of items) {
    const key = item.protocolSpanId !== undefined
      ? `protocol:${item.protocolSpanId}`
      : item.atomicGroupId !== undefined ? `group:${item.atomicGroupId}` : `item:${item.id}`
    const position = positions.get(key)
    if (position === undefined) {
      positions.set(key, groups.length)
      groups.push([item])
    } else {
      groups[position] = Object.freeze([...(groups[position] ?? []), item])
    }
  }
  return Object.freeze(groups)
}

function encodedContextBytes (items: readonly ContextItem[]): number {
  return Buffer.byteLength(JSON.stringify(items.map(item => ({
    id: item.id,
    source: item.source,
    atomicGroupId: item.atomicGroupId,
    protocolSpanId: item.protocolSpanId,
    role: item.message.role,
    parts: item.message.parts,
    modelMessage: item.modelMessage
  }))), 'utf8')
}

function boundedOptionalContext (
  mandatory: readonly ContextItem[],
  runtimeFacts: readonly ContextItem[],
  history: readonly ContextItem[],
  groupContext: readonly ContextItem[],
  memoryContext: readonly ContextItem[],
  budget: ContextBudget
): Readonly<{
  runtimeFacts: readonly ContextItem[]
  sessionHistory: readonly ContextItem[]
  groupContext: readonly ContextItem[]
  memoryContext: readonly ContextItem[]
}> {
  const historyGroups = [...atomicGroups(history)]
  const groupGroups = [...atomicGroups(groupContext)]
  const memoryGroups = [...atomicGroups(memoryContext)]
  const current = (): readonly ContextItem[] => Object.freeze([
    ...mandatory,
    ...runtimeFacts,
    ...historyGroups.flat(),
    ...groupGroups.flat(),
    ...memoryGroups.flat()
  ])
  while ((current().length > budget.maxItems || encodedContextBytes(current()) > budget.maxBytes) &&
    (memoryGroups.length > 0 || groupGroups.length > 0 || historyGroups.length > 0)) {
    // Apply the same retention order before projection as the Context Planner:
    // ambient group/history must not erase relevance-filtered memory first.
    // Drop a batch rather than the single oldest group: the group window is
    // re-read in full every turn, so dropping one entry per turn rewrites the
    // prompt at that position on every turn, while a larger cut keeps the
    // surviving window byte-identical across the turns until the next cut.
    const source = groupGroups.length > 0
      ? groupGroups
      : historyGroups.length > 0
        ? historyGroups
        : memoryGroups
    source.splice(0, Math.max(1, Math.ceil(source.length * CONTEXT_TRIM_BATCH_PERCENT / 100)))
  }
  return Object.freeze({
    runtimeFacts: Object.freeze([...runtimeFacts]),
    sessionHistory: Object.freeze(historyGroups.flat()),
    groupContext: Object.freeze(groupGroups.flat()),
    memoryContext: Object.freeze(memoryGroups.flat())
  })
}

function freshSession (
  request: YunzaiAgentRequestDraft,
  sessionId: string,
  timestamp: string
): SessionRecord<AgentSessionState> {
  return Object.freeze({
    schemaVersion: 1,
    sessionId,
    botId: request.sessionAddress.botId,
    scope: Object.freeze({ ...request.sessionAddress.scope }),
    startedBy: Object.freeze({
      userId: request.actor.userId,
      ...(request.actor.displayName === undefined
        ? {}
        : { displayName: request.actor.displayName })
    }),
    createdAt: timestamp,
    updatedAt: timestamp,
    turnCount: 0,
    state: Object.freeze({ schemaVersion: 1, messages: Object.freeze([]) })
  })
}

function finalEnvelope (
  result: Exclude<RunAdvanceResult, { readonly kind: 'paused' }>,
  requestObservationDraft: RequestObservationDraftV1,
  sessionPersistence: SessionPersistenceOutcome
): FinalChatReplyEnvelope {
  return Object.freeze({
    ...result,
    requestObservationDraft,
    sessionPersistence
  })
}

function preCreateEnvelope (
  result: Extract<RunAdvanceResult, { readonly kind: 'failed' | 'cancelled' }>,
  context: RequestObservationContextV1,
  outcome: Exclude<RequestObservationOutcome, 'completed' | 'failed_session_save'>,
  admissionRejectionReason: AdmissionRejectionReason,
  queueDurationMs: number | 'unavailable' | 'not_attempted',
  sessionLoadDurationMs: number | 'unavailable' | 'not_attempted'
): FinalChatReplyEnvelope {
  const normalized = result.kind === 'failed'
    ? Object.freeze({ ...result, runRef: 'unavailable' as const, terminal: null })
    : Object.freeze({ ...result, runRef: 'unavailable' as const, terminal: null })
  return finalEnvelope(normalized, createRequestObservationDraft({
    context,
    runRef: 'unavailable',
    outcome,
    admissionRejectionReason,
    queueDurationMs,
    sessionLoadDurationMs,
    sessionSaveDurationMs: 'not_attempted',
    terminalObservationId: 'not_attempted'
  }), 'not_attempted')
}

function activeFinalEnvelope (
  result: Exclude<RunAdvanceResult, { readonly kind: 'paused' }>,
  context: ActiveRequestObservationContextV1,
  sessionPersistence: SessionPersistenceOutcome,
  sessionSaveDurationMs: number | 'unavailable' | 'not_attempted'
): FinalChatReplyEnvelope {
  const terminalObservationId = result.terminal?.snapshot.observationId ?? 'unavailable'
  const failedSessionSave = sessionPersistence === 'failed'
  const requestObservationDraft = failedSessionSave
    ? createRequestObservationDraft({
        context,
        outcome: 'failed_session_save',
        admissionRejectionReason: 'not_applicable',
        sessionSaveDurationMs: sessionSaveDurationMs === 'not_attempted'
          ? 'unavailable'
          : sessionSaveDurationMs,
        terminalObservationId: terminalObservationId === 'unavailable'
          ? (() => { throw new TypeError('failed session save terminal fact is unavailable') })()
          : terminalObservationId
      })
    : createRequestObservationDraft({
        context,
        outcome: 'completed',
        admissionRejectionReason: 'not_applicable',
        sessionSaveDurationMs,
        terminalObservationId
      })
  return finalEnvelope(result, requestObservationDraft, sessionPersistence)
}

function appendTerminalTurn (
  record: SessionRecord<AgentSessionState>,
  request: YunzaiAgentRequest,
  result: Extract<RunAdvanceResult, { readonly kind: 'completed' }>,
  updatedAt: string,
  dependencies?: ContextDependencyProof,
  cacheCold = false
): SessionRecord<AgentSessionState> {
  const existing: CanonicalConversationItem[] = record.state.messages.map(item => (
    item.kind === 'message' && item.providerState !== undefined
      ? Object.freeze({ kind: 'message' as const, message: item.message })
      : item
  ))
  const appended: CanonicalConversationItem[] = []
  const ids = new Set(existing.map(item => (
    item.kind === 'message' ? item.message.id : item.id
  )))
  if (!ids.has(request.message.id)) {
    appended.push(Object.freeze({ kind: 'message', message: request.message }))
    ids.add(request.message.id)
  }
  if (result.output !== null && !ids.has(result.output.id)) {
    appended.push(Object.freeze({ kind: 'message', message: result.output }))
  }
  // Fold older turns into the persistent summary in one batch instead of
  // trimming to a fixed message count, so the session block that leads every
  // prompt stays byte-identical between folds. An already-cold provider prefix
  // makes the fold free, so it runs early after a long idle gap.
  const compacted = compactSessionHistory([...existing, ...appended], {
    budget: request.contextBudget,
    updatedAt,
    cacheCold,
    ...(request.historyCompaction === undefined
      ? {}
      : { policy: request.historyCompaction }),
    ...(record.state.historySummary === undefined
      ? {}
      : { summary: record.state.historySummary })
  })
  const messages = [...compacted.items]
  let state: AgentSessionState | undefined
  while (state === undefined) {
    try {
      state = parseAgentSessionState({
        schemaVersion: 3,
        ...(dependencies === undefined ? {} : { contextDependencies: dependencies }),
        messages,
        ...(compacted.summary === undefined ? {} : { historySummary: compacted.summary }),
        ...(record.state.migratedFrom === undefined
          ? {}
          : { migratedFrom: record.state.migratedFrom })
      })
    } catch (error) {
      // Structural safety net only. The parser bounds are larger than the
      // compaction target, so this path is not expected to run; when it does,
      // dropping the oldest item keeps the turn rather than losing the save.
      if (messages.length <= appended.length) throw error
      messages.shift()
    }
  }
  return Object.freeze({
    ...record,
    updatedAt,
    turnCount: record.turnCount + 1,
    state
  })
}

export class AgentService {
  readonly conversations: ConversationSessionPort
  readonly #sessions: SessionStore<AgentSessionState>
  readonly #admission: Pick<RunAdmission, 'acquire' | 'recover'> & Partial<Pick<RunAdmission, 'tryAcquire'>>
  readonly #contextEngine: ContextEngine
  readonly #contextArtifactStore?: ContextArtifactStore
  readonly #modelCapabilityOverride?: ModelCapabilityOverride
  readonly #progressPresenter: RunProgressPresenter
  readonly #createRuntime: AgentServiceOptions['createRuntime']
  readonly #recoverRuntime?: AgentServiceOptions['recoverRuntime']
  readonly #createPresentationLifecycle?: AgentServiceOptions['createPresentationLifecycle']
  readonly #now: () => Date
  readonly #generateId: () => string
  readonly #createRunRef: () => string
  readonly #observationLevel?: () => unknown
  readonly #observationSuccessSampleRate?: () => unknown
  readonly #monotonicNow: () => number | 'unavailable'
  readonly #onTerminalSnapshot?: AgentServiceOptions['onTerminalSnapshot']
  readonly #onTerminalCommitReceipt?: AgentServiceOptions['onTerminalCommitReceipt']
  readonly #onObserverFailure?: AgentServiceOptions['onObserverFailure']
  readonly #hostImageLinks?: HostImageLinkPort
  readonly #defaultSessionTtlSeconds?: number
  readonly #engine: RunEngine
  readonly #pending = new Map<string, PendingRun>()
  readonly #runOperations = new Map<string, RunOperationState>()
  readonly #lifecycleController = new AbortController()
  #acceptingRunOperations = true
  #shutdownReason = 'process_shutdown'
  #shutdownPromise: Promise<number> | undefined
  #observerFailureReported = false

  constructor (options: AgentServiceOptions) {
    this.#sessions = options.sessions
    this.#admission = options.admission
    this.#contextEngine = options.contextEngine
    this.#contextArtifactStore = options.contextArtifactStore
    this.#modelCapabilityOverride = options.modelCapabilityOverride === undefined
      ? undefined
      : Object.freeze({
          ...options.modelCapabilityOverride,
          ...(options.modelCapabilityOverride.usageExtensions === undefined
            ? {}
            : { usageExtensions: Object.freeze([...options.modelCapabilityOverride.usageExtensions]) })
        })
    this.#progressPresenter = options.progressPresenter
    this.#createRuntime = options.createRuntime
    this.#recoverRuntime = options.recoverRuntime
    this.#createPresentationLifecycle = options.createPresentationLifecycle
    this.#now = options.now ?? (() => new Date())
    this.#generateId = options.generateId ?? randomUUID
    this.#createRunRef = options.createRunRef ?? createRunRef
    this.#observationLevel = options.observationLevel
    this.#observationSuccessSampleRate = options.observationSuccessSampleRate
    this.#monotonicNow = options.monotonicNow ?? (() => Math.trunc(performance.now()))
    this.#onTerminalSnapshot = options.onTerminalSnapshot
    this.#onTerminalCommitReceipt = options.onTerminalCommitReceipt
    this.#onObserverFailure = options.onObserverFailure
    this.#hostImageLinks = options.hostImageLinks
    this.#defaultSessionTtlSeconds = options.defaultSessionTtlSeconds
    this.#engine = options.createEngine(event => {
      try {
        this.#progressPresenter.handle(event)
      } catch {
        this.#reportObserverFailure()
      }
    })
    this.conversations = Object.freeze({
      get: (address: SessionAddress, storageOptions?: AbortOptions) => (
        this.#sessions.get(address, storageOptions)
      ),
      list: (query: { readonly botId: string }, storageOptions?: ListOptions) => (
        this.#sessions.list(query, storageOptions)
      ),
      delete: (address: SessionAddress, storageOptions?: AbortOptions) => (
        this.#sessions.delete(address, storageOptions)
      ),
      deleteAll: (query: { readonly botId: string }, storageOptions?: AbortOptions) => (
        this.#sessions.deleteAll(query, storageOptions)
      ),
      fork: (
        source: SessionAddress,
        target: SessionAddress,
        startedBy: SessionRecord<AgentSessionState>['startedBy'],
        storageOptions?: SaveOptions
      ) => this.#sessions.fork(source, target, startedBy, storageOptions)
    })
  }

  async handle (
    request: YunzaiAgentRequestDraft,
    options: AgentServiceRequestOptions = {}
  ): Promise<ChatReplyEnvelope> {
    return await this.#start(request, false, options)
  }

  async handleEphemeral (
    request: YunzaiAgentRequestDraft,
    options: AgentServiceRequestOptions = {}
  ): Promise<ChatReplyEnvelope> {
    return await this.#start(request, true, options)
  }

  async resume (
    runId: string,
    options: RunControlOptions = {}
  ): Promise<ChatReplyEnvelope | ApprovalRecoveryDeferred | null> {
    const finishOperation = this.#beginRunOperation(runId)
    if (finishOperation === null) return null
    const linked = linkedAbortSignal(options.signal, this.#lifecycleController.signal)
    let pending: PendingRun | ApprovalRecoveryDeferred | null | undefined = this.#pending.get(runId)
    let presentationLifecycle: RunPresentationLifecycle | undefined
    let presentationStatus: 'paused' | 'terminal' = 'terminal'
    try {
      if (pending === undefined) {
        pending = await this.#recoverPending(runId, linked.signal)
      }
      if (pending === null || isApprovalRecoveryDeferred(pending)) return pending
      if (linked.signal.aborted) {
        return await this.#cancelPending(runId, linked.signal.reason)
      }
      presentationLifecycle = await this.#beginResumedPresentation(pending)
      const result = await this.#engine.resume(runId, pending.binding, {
        ...options,
        signal: linked.signal
      })
      presentationStatus = result.kind === 'paused' ? 'paused' : 'terminal'
      return await this.#finish(pending, result)
    } catch (error) {
      if (linked.signal.aborted) {
        return await this.#cancelPending(runId, linked.signal.reason)
      }
      if (pending === undefined) throw error
      if (pending === null || isApprovalRecoveryDeferred(pending)) return pending
      return await this.#abortPending(pending, error)
    } finally {
      if (presentationLifecycle !== undefined) {
        await presentationLifecycle.onRunSettled({
          runId,
          status: presentationStatus
        }).catch(() => undefined)
      }
      linked.dispose()
      finishOperation()
    }
  }

  async cancel (
    runId: string,
    reason = 'user_cancelled'
  ): Promise<ChatReplyEnvelope | null> {
    const finishOperation = this.#beginRunOperation(runId)
    if (finishOperation === null) return null
    try {
      return await this.#cancelPending(runId, reason)
    } finally {
      finishOperation()
    }
  }

  async #cancelPending (
    runId: string,
    reason: unknown
  ): Promise<ChatReplyEnvelope | null> {
    const normalizedReason = cancellationReason(reason)
    const pending = this.#pending.get(runId)
    if (pending === undefined) return null
    try {
      const result = await this.#engine.cancel(runId, normalizedReason)
      return await this.#finish(pending, result)
    } catch (error) {
      this.#pending.delete(runId)
      await pending.lease.release().catch(() => undefined)
      pending.participation?.finish(false)
      return activeFinalEnvelope(
        failedRunResult(runId, error, pending.request?.runRef ?? pending.requestObservationContext.runRef),
        pending.requestObservationContext,
        'not_attempted',
        'not_attempted'
      )
    }
  }

  shutdown (reason = 'process_shutdown'): Promise<number> {
    if (this.#shutdownPromise !== undefined) return this.#shutdownPromise
    this.#shutdownReason = cancellationReason(reason, 'process_shutdown')
    this.#acceptingRunOperations = false
    this.#lifecycleController.abort(this.#shutdownReason)
    const runIds = Object.freeze([...new Set([
      ...this.#pending.keys(),
      ...this.#runOperations.keys()
    ])])
    this.#shutdownPromise = Promise.all(
      runIds.map(async runId => {
        await this.#runOperations.get(runId)?.idle
        const pending = this.#pending.get(runId)
        if (pending === undefined) return
        let preserved = false
        try {
          preserved = await this.#engine.detachResumableApprovalRuntime(
            runId,
            this.#shutdownReason
          )
        } catch {}
        if (!preserved) {
          await this.#cancelPending(runId, this.#shutdownReason)
          return
        }
        // The displayed approval and its reference are durable. Only the
        // process-local runtime and admission lease are released here.
        if (this.#pending.get(runId) !== pending) return
        this.#pending.delete(runId)
        await pending.lease.release().catch(() => undefined)
      })
    ).then(() => runIds.length)
    return this.#shutdownPromise
  }

  async pendingApproval (
    runId: string,
    approvalId: string
  ): Promise<ApprovalInterruption | null> {
    return await this.#engine.pendingApproval(runId, approvalId)
  }

  async displayApproval (
    input: RunApprovalDisplayCommand
  ): Promise<ApprovalInterruption | null> {
    const finishOperation = this.#beginRunOperation(input.runId)
    if (finishOperation === null) return null
    try {
      return await this.#engine.displayApproval(input)
    } finally {
      finishOperation()
    }
  }

  async presentationContext (runId: string): Promise<ActivePresentationContext | null> {
    const checkpoint = await this.#engine.loadCheckpoint(runId)
    if (checkpoint === null || isTerminalRunStatus(checkpoint.status)) return null
    const route = checkpoint.presentationRoute ?? recoveredLegacyRoute(checkpoint.sessionAddress)
    return Object.freeze({
      runRef: checkpoint.runRef,
      requestRef: checkpoint.requestRef,
      route
    })
  }

  async decideApproval (
    input: RunApprovalDecisionCommand,
    options: RunControlOptions = {}
  ): Promise<ChatReplyEnvelope | ApprovalRecoveryDeferred | null> {
    const finishOperation = this.#beginRunOperation(input.runId)
    if (finishOperation === null) return null
    const linked = linkedAbortSignal(options.signal, this.#lifecycleController.signal)
    let pending: PendingRun | ApprovalRecoveryDeferred | null | undefined = this.#pending.get(input.runId)
    let presentationLifecycle: RunPresentationLifecycle | undefined
    let presentationStatus: 'paused' | 'terminal' = 'paused'
    try {
      if (pending === undefined) {
        pending = await this.#recoverPending(input.runId, linked.signal)
      }
      if (pending === null || isApprovalRecoveryDeferred(pending)) return pending
      if (linked.signal.aborted) {
        return await this.#cancelPending(input.runId, linked.signal.reason)
      }
      presentationLifecycle = await this.#beginResumedPresentation(pending)
      const result = await this.#engine.decideApproval(
        input,
        pending.binding,
        { ...options, signal: linked.signal }
      )
      if (result === null) return null
      presentationStatus = result.kind === 'paused' ? 'paused' : 'terminal'
      return await this.#finish(pending, result)
    } finally {
      if (presentationLifecycle !== undefined) {
        await presentationLifecycle.onRunSettled({
          runId: input.runId,
          status: presentationStatus
        }).catch(() => undefined)
      }
      linked.dispose()
      finishOperation()
    }
  }

  async #start (
    draft: YunzaiAgentRequestDraft,
    ephemeral: boolean,
    options: AgentServiceRequestOptions
  ): Promise<ChatReplyEnvelope> {
    const runId = this.#generateId()
    const startedAtMonotonicMs = options.requestObservationContext?.startedAtMonotonicMs ??
      readMonotonic(this.#monotonicNow)
    const requestObservationContext = beginRequestObservation({
      requestRef: draft.requestRef,
      requestKind: draft.requestKind,
      startedAtMonotonicMs
    })
    if ((options.reserveProactive !== undefined && (!ephemeral || options.participation?.admission === 'queue')) ||
      (options.participation !== undefined && (!isParticipationRun(options.participation) ||
        (!ephemeral && options.participation.admission !== 'queue'))) ||
      draft.requestKind !== (ephemeral ? 'proactive_chat' : 'ordinary_chat') ||
      (options.requestObservationContext !== undefined &&
        (options.requestObservationContext.requestRef !== draft.requestRef ||
          options.requestObservationContext.requestKind !== draft.requestKind))) {
      if (isParticipationRun(options.participation)) options.participation.finish(false)
      return preCreateEnvelope(
        failedRunResult(runId, new AgentError({
          code: 'invalid_request',
          stage: 'agent.service.observation',
          retryable: false,
          userMessage: '请求格式不正确，请联系机器人主人。'
        })),
        requestObservationContext,
        'failed_request_validation',
        'not_applicable',
        'not_attempted',
        'not_attempted'
      )
    }
    const levelAtStart = safeObservationLevel(this.#observationLevel)
    const successSampleRatePercent = safeSuccessSampleRate(this.#observationSuccessSampleRate)
    let runRef = this.#createRunRef()
    let request = freezeRequest(draft, runRef)
    const linked = linkedAbortSignal(options.signal, this.#lifecycleController.signal)
    let lease: RunLease | undefined
    const queueStarted = readMonotonic(this.#monotonicNow)
    let queueDurationMs: number | 'unavailable' = 'unavailable'
    let sessionLoadDurationMs: number | 'unavailable' | 'not_attempted' = 'not_attempted'
    const finishOperation = this.#beginRunOperation(runId)
    if (finishOperation === null) {
      linked.dispose()
      options.participation?.finish(false)
      return preCreateEnvelope(
        cancelledRunResult(runId, this.#shutdownReason),
        requestObservationContext,
        'rejected_admission',
        'queue_aborted',
        'unavailable',
        'not_attempted'
      )
    }
    let activeStage = 'agent.service'
    try {
      try {
        if (options.reserveProactive !== undefined || options.participation?.admission === 'immediate') {
          lease = await this.#admission.tryAcquire?.(request.sessionAddress, linked.signal) ?? undefined
          if (lease === undefined) throw new RunAdmissionRejectionError('queue_full')
        } else {
          lease = await this.#admission.acquire(request.sessionAddress, linked.signal)
        }
        if (options.reserveProactive !== undefined) {
          linked.signal.throwIfAborted()
          if (await options.reserveProactive() !== true) throw new AgentError({
            code: 'run_budget_exceeded', stage: 'participation.admission', retryable: false,
            userMessage: '当前参与预算不可用。'
          })
        }
        options.participation?.admit(options.reserveProactive === undefined ? 'local' : 'shared')
        queueDurationMs = elapsed(
          queueStarted,
          readMonotonic(this.#monotonicNow)
        )
      } catch (error) {
        await lease?.release().catch(() => undefined)
        lease = undefined
        options.participation?.finish(false)
        queueDurationMs = elapsed(
          queueStarted,
          readMonotonic(this.#monotonicNow)
        )
        const reason: AdmissionRejectionReason = error instanceof RunAdmissionRejectionError
          ? error.rejectionReason
          : 'unavailable'
        const result = error instanceof RunAdmissionRejectionError &&
          error.rejectionReason === 'queue_aborted'
          ? cancelledRunResult(
              runId,
              linked.signal.reason ?? this.#shutdownReason,
              'unavailable'
            )
          : failedRunResult(runId, error)
        return preCreateEnvelope(
          result,
          requestObservationContext,
          'rejected_admission',
          reason,
          queueDurationMs,
          'not_attempted'
        )
      }
      const timestamp = this.#now().toISOString()
      let session: SessionRecord<AgentSessionState> | null
      if (ephemeral) {
        session = null
      } else {
        const sessionLoadStarted = readMonotonic(this.#monotonicNow)
        try {
          session = await this.#sessions.get(
            request.sessionAddress,
            { signal: linked.signal }
          ) ?? freshSession(request, this.#generateId(), timestamp)
          sessionLoadDurationMs = elapsed(
            sessionLoadStarted,
            readMonotonic(this.#monotonicNow)
          )
        } catch (error) {
          sessionLoadDurationMs = elapsed(
            sessionLoadStarted,
            readMonotonic(this.#monotonicNow)
          )
          await lease.release().catch(() => undefined)
          lease = undefined
          options.participation?.finish(false)
          const result = linked.signal.aborted
            ? cancelledRunResult(runId, linked.signal.reason ?? this.#shutdownReason)
            : failedRunResult(runId, error)
          return preCreateEnvelope(
            result,
            requestObservationContext,
            'failed_session_load',
            'not_applicable',
            queueDurationMs,
            sessionLoadDurationMs
          )
        }
      }
      if (linked.signal.aborted) throw new Error('run start was cancelled')
      activeStage = 'agent.service.create_runtime'
      const runtime = await this.#createRuntime(request, linked.signal, session?.state.contextDependencies,
        session?.state.schemaVersion === 1 && session.state.messages.some(item => item.kind === 'provider_protocol_span' || item.message.role === 'assistant'))
      if (runtime.discardSessionHistory && session !== null) session = Object.freeze({ ...session, state: Object.freeze({ schemaVersion: 1 as const, messages: Object.freeze([]) }) })
      if (linked.signal.aborted) throw new Error('run start was cancelled')
      const sessionId = session?.sessionId ?? this.#generateId()
      activeStage = 'agent.service.host_image_links'
      const hostImageLinks = await this.#resolveHostImageLinks(
        request,
        session,
        runtime,
        linked.signal
      )
      const createBinding = (): RunRuntimeBinding => {
        const base = this.#bindingFor(runId, request, session, runtime, hostImageLinks)
        const participation = options.participation
        if (participation === undefined) return base
        const qualified = Object.freeze<RunRuntimeBinding>({ ...base,
          contextDependencies: Object.freeze({
            schemaVersion: 1 as const, memories: Object.freeze([]), authorityStamp: null,
            ...base.contextDependencies, requiresLiveParticipation: true as const
          }),
          checkBoundary: async (boundary, signal) => {
            await base.checkBoundary?.(boundary, signal)
            await participation.checkBoundary(boundary, signal)
          }
        })
        const ownCommit = ownSummarySourceCommits.get(base)
        if (ownCommit !== undefined) ownSummarySourceCommits.set(qualified, ownCommit)
        return qualified
      }
      activeStage = 'agent.service.binding'
      let binding = createBinding()
      activeStage = 'agent.service.lifecycle'
      const presentationLifecycle = options.presentationLifecycle ??
        await this.#lifecycleFor(request.presentationRoute, runtime.progress)
      let presentationStarted = false
      let result: RunAdvanceResult | undefined
      activeStage = 'agent.service.engine_start'
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const observationPolicy = createFrozenObservationPolicy({
            levelAtStart,
            runRef,
            successSampleRatePercent
          })
          try {
            result = await this.#engine.start({
              runId,
              runRef,
              requestRef: request.requestRef,
              requestKind: request.requestKind,
              presentationRoute: request.presentationRoute,
              observationPolicy,
              sessionId,
              sessionAddress: request.sessionAddress,
              deadlineAt: request.deadlineAt,
              model: request.model,
              ...(this.#modelCapabilityOverride === undefined
                ? {}
                : { modelCapabilityOverride: this.#modelCapabilityOverride }),
              runtime: binding
            }, {
              signal: linked.signal,
              afterCheckpointCreated: async claimed => {
                presentationStarted = true
                await presentationLifecycle.onRunStarted(claimed)
              }
            })
            break
          } catch (error) {
            if (!(error instanceof RunReferenceConflictError) || attempt !== 0) throw error
            runRef = this.#createRunRef()
            request = freezeRequest(draft, runRef)
            binding = createBinding()
          }
        }
      } finally {
        if (presentationStarted) {
          await presentationLifecycle.onRunSettled({
            runId,
            status: result?.kind === 'paused' ? 'paused' : 'terminal'
          }).catch(() => undefined)
        }
      }
      if (result === undefined) throw new RunReferenceConflictError()
      if (result.runRef === 'unavailable') {
        options.participation?.finish(false)
        await lease.release().catch(() => undefined)
        lease = undefined
        if (result.kind === 'paused' || result.kind === 'completed') {
          throw new TypeError('run result lacks a claimed reference')
        }
        return preCreateEnvelope(
          result,
          requestObservationContext,
          'failed_run_create',
          'not_applicable',
          queueDurationMs,
          sessionLoadDurationMs
        )
      }
      const activeContext = activateRequestObservation({
        context: requestObservationContext,
        runRef: result.runRef,
        queueDurationMs,
        sessionLoadDurationMs
      })
      const pending: PendingRun = Object.freeze({
        ...(options.participation === undefined ? {} : { participation: options.participation }),
        runId,
        request,
        session,
        binding,
        lease,
        ephemeral,
        requestObservationContext: activeContext,
        ...(this.#createPresentationLifecycle !== undefined || runtime.progress === undefined
          ? {}
          : { progress: runtime.progress })
      })
      this.#pending.set(runId, pending)
      return await this.#finish(pending, result)
    } catch (error) {
      if (this.#pending.has(runId)) {
        await this.#engine.cancel(runId, 'service_failure').catch(() => undefined)
      }
      if (lease !== undefined) {
        await lease.release().catch(() => undefined)
      }
      this.#pending.delete(runId)
      options.participation?.finish(false)
      const result = linked.signal.aborted
        ? cancelledRunResult(runId, linked.signal.reason ?? this.#shutdownReason)
        : failedRunResult(runId, error, 'unavailable', activeStage)
      return preCreateEnvelope(
        result,
        requestObservationContext,
        'failed_run_create',
        'not_applicable',
        queueDurationMs,
        sessionLoadDurationMs
      )
    } finally {
      linked.dispose()
      finishOperation()
    }
  }

  async #lifecycleFor (
    route: PresentationRouteV1 | RecoveredLegacyPresentationRoute,
    progressDelivery?: ProgressDelivery
  ): Promise<RunPresentationLifecycle> {
    if (this.#createPresentationLifecycle !== undefined) {
      return await this.#createPresentationLifecycle(route)
    }
    return callbackPresentationLifecycle(route, this.#progressPresenter, progressDelivery)
  }

  async #beginResumedPresentation (
    pending: PendingRun
  ): Promise<RunPresentationLifecycle | undefined> {
    const checkpoint = await this.#engine.loadCheckpoint(pending.runId)
    if (checkpoint === null || isTerminalRunStatus(checkpoint.status)) return undefined
    let route: PresentationRouteV1 | RecoveredLegacyPresentationRoute
    try {
      route = checkpoint.presentationRoute ?? recoveredLegacyRoute(checkpoint.sessionAddress)
    } catch {
      return undefined
    }
    let lifecycle: RunPresentationLifecycle
    try {
      lifecycle = await this.#lifecycleFor(route, pending.progress)
    } catch {
      return undefined
    }
    try {
      await lifecycle.onRunStarted({
        runId: checkpoint.runId,
        runRef: checkpoint.runRef,
        observationPolicy: checkpoint.observationPolicy,
        progressResume: progressResumeStateFromEvents(checkpoint.events)
      })
    } catch {
      // Presentation remains best effort; settle still cleans partial state.
    }
    return lifecycle
  }

  async #resolveHostImageLinks (
    request: YunzaiAgentRequest,
    session: SessionRecord<AgentSessionState> | null,
    runtime: AgentServiceRunRuntime,
    signal: AbortSignal
  ): Promise<ReadonlyMap<string, HostImageLinkDecision>> {
    const port = this.#hostImageLinks
    if (port === undefined) return EMPTY_HOST_IMAGE_LINKS
    const replayed = Object.freeze([
      ...(session === null ? EMPTY_ITEMS : sessionItems(session.state)),
      ...(runtime.groupContext ?? EMPTY_ITEMS),
      ...(runtime.memoryContext ?? EMPTY_ITEMS)
    ])
    const candidates = hostImageLinkCandidates(replayed)
    if (candidates.length === 0) return EMPTY_HOST_IMAGE_LINKS
    const requestedAtMs = Date.parse(request.createdAt)
    try {
      return await port.resolve(candidates, Object.freeze({
        botId: request.sessionAddress.botId,
        referenceAtMs: Number.isFinite(requestedAtMs)
          ? requestedAtMs
          : this.#now().getTime()
      }), signal)
    } catch {
      // A replayed link that cannot be re-signed still reaches the provider as
      // captured, exactly as it did before this port existed.
      return EMPTY_HOST_IMAGE_LINKS
    }
  }

  #bindingFor (
    runId: string,
    request: YunzaiAgentRequest,
    session: SessionRecord<AgentSessionState> | null,
    runtime: AgentServiceRunRuntime,
    hostImageLinks: ReadonlyMap<string, HostImageLinkDecision> = EMPTY_HOST_IMAGE_LINKS
  ): RunRuntimeBinding {
    const sourceInput = (dropOptional: boolean): ContextInput => {
      const systemInstructions = Object.freeze(request.systemInstructions.map((value, index) => (
        systemItem(runId, value, index, request.createdAt)
      )))
      const currentRequest: ContextItem = Object.freeze({
        id: `current:${request.message.id}`,
        source: 'current_request',
        message: request.message
      })
      const runtimeFacts = Object.freeze([...(runtime.runtimeFacts ?? EMPTY_ITEMS)])
      const history = dropOptional || session === null
        ? EMPTY_ITEMS
        : withHostImageLinks(sessionItems(session.state), hostImageLinks)
      const groupContext = dropOptional
        ? EMPTY_ITEMS
        : withHostImageLinks(
          Object.freeze([...(runtime.groupContext ?? EMPTY_ITEMS)]),
          hostImageLinks
        )
      const memoryContext = dropOptional
        ? EMPTY_ITEMS
        : withHostImageLinks(
          Object.freeze([...(runtime.memoryContext ?? EMPTY_ITEMS)]),
          hostImageLinks
        )
      const bounded = boundedOptionalContext(
        Object.freeze([...systemInstructions, currentRequest]),
        runtimeFacts,
        history,
        groupContext,
        memoryContext,
        request.contextBudget
      )
      return Object.freeze({
        systemInstructions,
        runtimeFacts: bounded.runtimeFacts,
        sessionHistory: bounded.sessionHistory,
        groupContext: bounded.groupContext,
        memoryContext: bounded.memoryContext,
        currentRequest,
        toolMessages: EMPTY_ITEMS
      })
    }
    const initialInput = sourceInput(false)
    if (runtime.onSessionImageRefs !== undefined) {
      const refs = new Map<string, string>()
      const refNowMs = referenceInstantMs([initialInput.currentRequest])
      for (const item of [...initialInput.sessionHistory, ...initialInput.groupContext, initialInput.currentRequest]) {
        if (item.message.role !== 'user') continue
        for (const [partIndex, part] of item.message.parts.entries()) {
          if (part.type !== 'resource_ref' || part.resourceType !== 'image') continue
          if (imageInputExpired(part, refNowMs)) continue
          try {
            const url = publicModelImageUrl(part.resourceId)
            refs.set(resourceReferenceLabel(item.message.id, partIndex), url)
          } catch {
            // Skip invalid/non-public resource URLs
          }
        }
      }
      try { runtime.onSessionImageRefs(refs) } catch { /* passive ref projection cannot fail run */ }
    }
    const summaryAllowed = runtime.binding.semanticSummaryAllowed
    const summaryEnabled = session !== null && !runtime.discardSessionHistory &&
      this.#sessions.saveIfUnchanged !== undefined && summaryAllowed?.() === true
    const sessionHash = (record: SessionRecord<AgentSessionState>) => createHash('sha256')
      .update(JSON.stringify([record.sessionId, record.updatedAt, record.turnCount, record.state])).digest('hex')
    let expectedSessionHash = summaryEnabled ? sessionHash(session!) : null
    const summarySourcesFresh = async (signal: AbortSignal): Promise<boolean> => {
      if (signal.aborted || summaryAllowed?.() !== true || expectedSessionHash === null) return false
      const current = await this.#sessions.get(request.sessionAddress, { signal })
      return !signal.aborted && current !== null && sessionHash(current) === expectedSessionHash
    }
    const planner = createRunContextPlanner({
      namespaceRef: request.runRef,
      initialSpans: this.#contextEngine.projectSourceSpans(initialInput, request.runRef),
      ...(summaryEnabled ? { semanticSummary: { port: createSemanticSummaryPort(), isFresh: summarySourcesFresh } } : {}),
      ...(this.#contextArtifactStore === undefined
        ? {}
        : { artifactStore: this.#contextArtifactStore })
    })
    const prepare = async (dropOptional: boolean, signal: AbortSignal) => {
      const snapshot = await this.#contextEngine.prepare(
        dropOptional ? sourceInput(true) : initialInput,
        request.contextBudget,
        signal
      )
      // Prefix-stability order is the context engine's; do not reorder here.
      const referenceAtMs = referenceInstantMs(snapshot.items)
      return Object.freeze({
        messages: coalesceModelMessages(
          snapshot.items.map(item => modelMessageFor(item, referenceAtMs))
        ),
        estimatedInputTokens: snapshot.estimatedInputTokens
      })
    }
    const binding = Object.freeze<RunRuntimeBinding>({
      snapshot: runtime.binding.snapshot,
      ...(summaryAllowed === undefined ? {} : { semanticSummaryAllowed: summaryAllowed }),
      ...(runtime.binding.onContextDispatch === undefined ? {} : { onContextDispatch: runtime.binding.onContextDispatch }),
      ...(runtime.binding.providerRequestMetadata === undefined
        ? {}
        : { providerRequestMetadata: runtime.binding.providerRequestMetadata }),
      prepareContext: async (signal: AbortSignal) => await prepare(false, signal),
      planModelTurn: planner.planModelTurn,
      recoverContext: async (
        _checkpoint: RunCheckpoint,
        _error: ModelProviderError,
        signal: AbortSignal
      ) => await prepare(true, signal),
      ...(runtime.binding.contextDependencies === undefined ? {} : { contextDependencies: runtime.binding.contextDependencies }),
      ...(summaryEnabled ? { checkBoundary: async (boundary: RunBoundary, signal: AbortSignal) => {
        await runtime.binding.checkBoundary?.(boundary, signal)
        if (!await summarySourcesFresh(signal)) throw new AgentError({ code: 'authorization_changed',
          stage: 'context.summary.source', retryable: false, userMessage: '任务的历史来源已失效，请重新发起。' })
      } } : runtime.binding.checkBoundary === undefined ? {} : { checkBoundary: runtime.binding.checkBoundary }),
      prepareToolContext: runtime.binding.prepareToolContext,
      contextFor: runtime.binding.contextFor,
      ...(runtime.binding.approvalControlContext === undefined
        ? {}
        : { approvalControlContext: runtime.binding.approvalControlContext })
    })
    if (summaryEnabled) ownSummarySourceCommits.set(binding, async (record, options) => {
      // Advance only after this run's own successful append, never an external change.
      if (!await this.#sessions.saveIfUnchanged!(session!, record, options)) throw new AgentError({
        code: 'authorization_changed', stage: 'context.summary.source', retryable: false,
        userMessage: '任务的历史来源已失效，请重新发起。' })
      expectedSessionHash = sessionHash(record)
    })
    return binding
  }

  async #recoverPending (
    runId: string,
    signal?: AbortSignal
  ): Promise<PendingRun | ApprovalRecoveryDeferred | null> {
    const checkpoint = await this.#engine.loadCheckpoint(runId)
    if (checkpoint === null) return null
    if (isTerminalRunStatus(checkpoint.status)) return null
    if (checkpoint.schemaVersion === 7 && checkpoint.contextDependencies.requiresLiveParticipation) {
      throw new AgentError({ code: 'authorization_changed', stage: 'participation.recovery', retryable: false,
        userMessage: '参与任务的现场已失效，请重新发起。' })
    }
    if (this.#recoverRuntime === undefined) {
      throw new AgentError({
        code: 'checkpoint_invalid',
        stage: 'agent.service.recovery',
        retryable: false,
        userMessage: '任务运行环境已失效，请重新发起。'
      })
    }
    let lease: RunLease
    try {
      lease = await this.#admission.recover(checkpoint, signal)
    } catch (error) {
      const reason = error instanceof RunAdmissionRejectionError
        ? error.rejectionReason
        : 'unavailable'
      return Object.freeze({
        kind: 'approval_deferred',
        reason,
        retryable: true,
        runRef: checkpoint.runRef,
        requestRef: checkpoint.requestRef
      })
    }
    try {
      const runtime = await this.#recoverRuntime(checkpoint)
      const planner = createRunContextPlanner({
        namespaceRef: checkpoint.runRef,
        initialSpans: null,
        ...(this.#contextArtifactStore === undefined
          ? {}
          : { artifactStore: this.#contextArtifactStore })
      })
      const binding: RunRuntimeBinding = Object.freeze({
        snapshot: runtime.binding.snapshot,
        ...(runtime.binding.providerRequestMetadata === undefined
          ? {}
          : { providerRequestMetadata: runtime.binding.providerRequestMetadata }),
        prepareContext: async () => Object.freeze({
          messages: checkpoint.messages,
          estimatedInputTokens: checkpoint.estimatedInputTokens
        }),
        planModelTurn: planner.planModelTurn,
        recoverContext: async () => undefined,
        ...(runtime.binding.contextDependencies === undefined ? {} : { contextDependencies: runtime.binding.contextDependencies }),
        ...(runtime.binding.checkBoundary === undefined ? {} : { checkBoundary: runtime.binding.checkBoundary }),
        prepareToolContext: runtime.binding.prepareToolContext,
        contextFor: runtime.binding.contextFor,
        ...(runtime.binding.approvalControlContext === undefined
          ? {}
          : { approvalControlContext: runtime.binding.approvalControlContext })
      })
      const pending: PendingRun = Object.freeze({
        runId,
        request: null,
        session: null,
        binding,
        lease,
        // A restarted process cannot recreate the canonical QQ message without
        // inventing provenance, so recovery must not mutate chat history.
        ephemeral: true,
        requestObservationContext: activateRequestObservation({
          context: beginRequestObservation({
            requestRef: checkpoint.requestRef,
            requestKind: checkpoint.requestKind,
            startedAtMonotonicMs: 'unavailable'
          }),
          runRef: checkpoint.runRef,
          queueDurationMs: 'unavailable',
          sessionLoadDurationMs: checkpoint.requestKind === 'proactive_chat'
            ? 'not_attempted'
            : 'unavailable'
        }),
        ...(this.#createPresentationLifecycle !== undefined || runtime.progress === undefined
          ? {}
          : { progress: runtime.progress })
      })
      this.#pending.set(runId, pending)
      return pending
    } catch (error) {
      await lease.release().catch(() => undefined)
      throw error
    }
  }

  async #finish (
    pending: PendingRun,
    result: RunAdvanceResult
  ): Promise<ChatReplyEnvelope> {
    if (result.kind === 'paused') {
      return Object.freeze({
        ...result,
        requestObservationContext: pending.requestObservationContext
      })
    }
    if (result.terminal !== null) {
      try {
        this.#onTerminalSnapshot?.(result.terminal.snapshot)
      } catch {
        this.#reportObserverFailure()
      }
      try {
        this.#onTerminalCommitReceipt?.(result.terminal.receipt)
      } catch {
        this.#reportObserverFailure()
      }
    }
    let contextCurrent = true
    let sessionPersistence: SessionPersistenceOutcome = 'not_attempted'
    let sessionSaveDurationMs: number | 'unavailable' | 'not_attempted' = 'not_attempted'
    try {
      if (result.kind === 'completed') {
        try { await pending.binding.checkBoundary?.('final', new AbortController().signal) } catch { contextCurrent = false }
      }
      if (!pending.ephemeral && pending.session !== null && pending.request !== null &&
        result.kind === 'completed' && contextCurrent) {
        const sessionSaveStarted = readMonotonic(this.#monotonicNow)
        try {
          const savedAt = this.#now().toISOString()
          // A prefix the provider has already evicted can be rewritten for
          // free, so the batch trim runs early after a long idle gap.
          const cacheCold = prefixCacheLikelyCold(
            pending.session.updatedAt,
            savedAt,
            pending.request.historyCompaction?.cacheIdleExpiryMs
          )
          const next = appendTerminalTurn(
            pending.session,
            pending.request,
            result,
            savedAt,
            pending.participation === undefined || pending.binding.contextDependencies === undefined
              ? pending.binding.contextDependencies
              : Object.freeze({ schemaVersion: 1 as const, memories: pending.binding.contextDependencies.memories,
                  authorityStamp: pending.binding.contextDependencies.authorityStamp,
                  ...(pending.binding.contextDependencies.scene === undefined ? {} : { scene: pending.binding.contextDependencies.scene }) }),
            cacheCold
          )
          const effectiveSessionTtl = pending.request.sessionTtlSeconds ?? this.#defaultSessionTtlSeconds
          const saveOptions = {
            signal: undefined,
            ...(effectiveSessionTtl === undefined
              ? {}
              : { ttlSeconds: effectiveSessionTtl })
          }
          const ownCommit = ownSummarySourceCommits.get(pending.binding)
          if (ownCommit === undefined) await this.#sessions.save(next, saveOptions)
          else await ownCommit(next, saveOptions)
          sessionPersistence = 'saved'
        } catch {
          sessionPersistence = 'failed'
          this.#reportObserverFailure()
        } finally {
          sessionSaveDurationMs = elapsed(
            sessionSaveStarted,
            readMonotonic(this.#monotonicNow)
          )
        }
      }
    } finally {
      this.#pending.delete(pending.runId)
      await pending.lease.release().catch(() => undefined)
    }
    return bindRunFinalDelivery(bindRunBoundaryGuard(activeFinalEnvelope(
      result,
      pending.requestObservationContext,
      sessionPersistence,
      sessionSaveDurationMs
    ), pending.binding.checkBoundary), pending.participation === undefined ? undefined : delivered =>
      pending.participation!.finish(delivered && result.kind === 'completed' && result.completion.kind === 'reply_text'))
  }

  async #abortPending (
    pending: PendingRun,
    error: unknown
  ): Promise<ChatReplyEnvelope> {
    let cancelled: RunAdvanceResult | null = null
    try {
      cancelled = await this.#engine.cancel(pending.runId, 'service_failure')
    } catch {
      // A terminal-null safe failure below is the only valid fallback.
    }
    if (cancelled !== null && cancelled.kind !== 'paused' && cancelled.terminal !== null) {
      return await this.#finish(pending, cancelled)
    }
    this.#pending.delete(pending.runId)
    await pending.lease.release().catch(() => undefined)
    pending.participation?.finish(false)
    return activeFinalEnvelope(
      failedRunResult(
        pending.runId,
        error,
        pending.request?.runRef ?? pending.requestObservationContext.runRef
      ),
      pending.requestObservationContext,
      'not_attempted',
      'not_attempted'
    )
  }

  #reportObserverFailure (): void {
    if (this.#observerFailureReported) return
    this.#observerFailureReported = true
    try {
      this.#onObserverFailure?.(Object.freeze({ event: 'agent.observer_failed' }))
    } catch {
      // Observability remains outside the run control plane.
    }
  }

  #beginRunOperation (runId: string): (() => void) | null {
    if (!this.#acceptingRunOperations) return null
    let state = this.#runOperations.get(runId)
    if (state === undefined) {
      let resolve = (): void => undefined
      const idle = new Promise<void>(complete => { resolve = complete })
      state = { count: 0, idle, resolve }
      this.#runOperations.set(runId, state)
    }
    state.count += 1
    let active = true
    return (): void => {
      if (!active) return
      active = false
      const current = this.#runOperations.get(runId)
      if (current !== state) return
      current.count -= 1
      if (current.count > 0) return
      this.#runOperations.delete(runId)
      current.resolve()
    }
  }
}
