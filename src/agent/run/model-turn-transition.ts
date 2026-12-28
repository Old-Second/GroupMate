import { Buffer } from 'node:buffer'
import type { AgentError } from '../contracts/error.js'
import { modelProtocolError, type ModelMessage, type ModelTurn } from '../model/model-adapter.js'
import { hasInternalReplyBlock } from './FinalReplyPolicy.js'
import { parseProviderTurnState } from './provider-state.js'
import type { RunCheckpoint, RunCheckpointChanges } from './run-checkpoint.js'
import type { EventDraft } from './run-events.js'
import type { RunStatus } from './run-state.js'
import { createToolExecutionLedger, type ToolExecutionLedger } from './tool-ledger.js'

interface ModelTurnCommitPlan {
  readonly kind: 'commit'
  readonly status: RunStatus
  readonly changes: RunCheckpointChanges
  readonly drafts: readonly EventDraft[]
}

interface ModelTurnFailurePlan {
  readonly kind: 'fail'
  readonly error: AgentError
  readonly changes: RunCheckpointChanges
  readonly drafts: readonly EventDraft[]
  readonly detailOverride?: Readonly<Record<string, string | number | boolean | null>>
}

export type ModelTurnTransitionPlan = ModelTurnCommitPlan | ModelTurnFailurePlan

type ModelTurnDecision = ModelTurnTransitionPlan | Readonly<{
  kind: 'reply'
  text: string
  providerState: ModelTurn['providerState']
  completedEvent: EventDraft
}> | Readonly<{
  kind: 'reserve_correction'
  completedEvent: EventDraft
}>

export function estimateProtocolMessageTokens (value: ModelMessage): number {
  return Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(value), 'utf8') / 4))
}

/** Interpret one detached provider turn. Only the engine may reserve another
 * turn, allocate an output ID, persist a transition or execute a tool. */
export function planModelTurnTransition (
  checkpoint: Pick<RunCheckpoint, 'step' | 'profileId' | 'profileVersion' | 'toolLedgers' | 'contextRuntimeMode'>,
  attempted: Pick<RunCheckpoint, 'messages' | 'estimatedInputTokens'>,
  turn: ModelTurn,
  correction: boolean,
  common: RunCheckpointChanges,
  attemptedEvent: EventDraft
): ModelTurnDecision {
  const finishReason = turn.finishReason
  const toolCalls = turn.toolCalls
  const refusal = turn.refusal
  const text = turn.text
  const rawProviderState = turn.providerState
  const completedEvent: EventDraft = {
    type: 'model.completed',
    payload: {
      kind: correction ? 'correction' : 'normal',
      finishReason,
      toolCallCount: toolCalls.length
    }
  }
  function reject (reason: string): ModelTurnFailurePlan {
    return Object.freeze({
      kind: 'fail',
      error: modelProtocolError(reason),
      changes: common,
      drafts: Object.freeze([attemptedEvent, completedEvent]),
      ...(reason === 'provider_refusal' ? { detailOverride: Object.freeze({ reason }) } : {})
    })
  }
  if (refusal !== undefined && refusal.length > 0) return reject('provider_refusal')

  if (toolCalls.length > 0) {
    if (correction || finishReason !== 'tool_calls') {
      return reject(correction ? 'correction_contains_tool_calls' : 'tool_calls_finish_reason_missing')
    }
    const priorCallIds = new Set(checkpoint.toolLedgers.flatMap(ledger => (
      ledger.calls.map(call => call.callId)
    )))
    if (toolCalls.some(call => priorCallIds.has(call.callId))) return reject('invalid_tool_call_identity')
    let ledger: ToolExecutionLedger
    try {
      ledger = createToolExecutionLedger(checkpoint.step, toolCalls)
    } catch {
      return reject('invalid_tool_call_identity')
    }
    const providerState = rawProviderState === undefined
      ? undefined
      : parseProviderTurnState(rawProviderState)
    if (providerState !== undefined &&
      (providerState.profileId !== checkpoint.profileId ||
        providerState.profileVersion !== checkpoint.profileVersion)) {
      throw new TypeError('assistant provider state profile is invalid')
    }
    const assistant: ModelMessage = Object.freeze({
      role: 'assistant',
      content: text.length === 0 ? null : text,
      toolCalls: Object.freeze(ledger.calls.map(call => Object.freeze({
        callId: call.callId,
        name: call.toolName,
        argumentsText: call.argumentsText,
        arguments: call.arguments
      }))),
      ...(providerState === undefined ? {} : { providerState })
    })
    const usesPlanner = checkpoint.contextRuntimeMode === 'generation_planner'
    const messages = usesPlanner
      ? attempted.messages
      : Object.freeze([...attempted.messages, assistant])
    const estimatedInputTokens = usesPlanner
      ? attempted.estimatedInputTokens
      : attempted.estimatedInputTokens + estimateProtocolMessageTokens(assistant)
    return Object.freeze({
      kind: 'commit',
      status: 'evaluating_tools',
      changes: Object.freeze({
        ...common,
        messages,
        estimatedInputTokens,
        ...(usesPlanner
          ? { pendingContextMessages: Object.freeze([assistant]) }
          : {}),
        toolLedgers: Object.freeze([...checkpoint.toolLedgers, ledger]),
        preparedBatch: null,
        interruption: null
      }),
      drafts: Object.freeze([
        attemptedEvent,
        completedEvent,
        {
          type: 'tool.batch_planned' as const,
          payload: { step: checkpoint.step, callCount: ledger.calls.length }
        }
      ])
    })
  }

  const normalizedText = text.normalize('NFC').trim()
  if ((finishReason === 'stop' || finishReason === 'length') && normalizedText.length > 0 && !hasInternalReplyBlock(normalizedText)) {
    return Object.freeze({ kind: 'reply', text: normalizedText, providerState: rawProviderState, completedEvent })
  }
  if (finishReason === 'content_filter') {
    return reject('provider_content_filtered')
  }

  if (correction) return reject('invalid_correction_response')
  if (checkpoint.contextRuntimeMode === 'generation_planner') {
    return Object.freeze({
      kind: 'commit',
      status: 'calling_model',
      changes: Object.freeze({
        ...common,
        forceCorrection: true
      }),
      drafts: Object.freeze([attemptedEvent, completedEvent])
    })
  }
  return Object.freeze({ kind: 'reserve_correction', completedEvent })
}
