import type {
  ModelAdapter,
  ModelMessage,
  ModelReasoningOptions,
  ModelRequest,
  ModelTurn
} from '../agent/model/model-adapter.js'
import {
  MODEL_TASK_POLICIES,
  resolveTaskOutputLimit
} from './reasoning-tier.js'

export type AuxiliaryCompletionPurpose = 'random_greeting' | 'suggestion' | 'poke_reply' | 'bym_gate'

export interface AuxiliaryCompletionInput {
  readonly purpose: AuxiliaryCompletionPurpose
  readonly messages: readonly ModelMessage[]
  readonly maxOutputTokens?: number
}

export interface AuxiliaryCompletionService {
  completeText(input: AuxiliaryCompletionInput): Promise<string>
}

export interface AuxiliaryCompletionServiceOptions {
  readonly model: string | (() => string)
  readonly adapter: Pick<ModelAdapter, 'complete'>
  readonly timeoutMs?: number | (() => number)
  readonly temperature?: number | (() => number)
  readonly reasoning?: ModelReasoningOptions | (() => ModelReasoningOptions)
}

const DEFAULT_OUTPUT_TOKENS: Readonly<Record<AuxiliaryCompletionPurpose, number>> =
  Object.freeze({ random_greeting: 128, suggestion: 512, poke_reply: 64, bym_gate: 256 })
/**
 * Input side of the per-call budget. This path has no RunBudget, so without a
 * cap here a caller could hand it an unbounded prompt. Both callers build their
 * messages from already-bounded parts and stay well inside these numbers; the
 * caps are a hard boundary for the service, not a routine truncation point.
 */
const MAX_INPUT_BYTES: Readonly<Record<AuxiliaryCompletionPurpose, number>> =
  Object.freeze({ random_greeting: 32 * 1_024, suggestion: 64 * 1_024, poke_reply: 8 * 1_024, bym_gate: 32 * 1_024 })
const PURPOSES: readonly AuxiliaryCompletionPurpose[] = Object.freeze([
  'random_greeting', 'suggestion', 'poke_reply', 'bym_gate'
])
const MAX_TIMEOUT_MS = 120_000
const MAX_OUTPUT_BYTES = 64 * 1_024

type DynamicNumber = number | (() => number) | undefined

function currentNumber (value: DynamicNumber): number | undefined {
  return typeof value === 'function' ? value() : value
}

function boundedTimeout (configured: DynamicNumber): number {
  const value = currentNumber(configured)
  return Number.isSafeInteger(value) && Number(value) > 0
    ? Math.min(Number(value), MAX_TIMEOUT_MS)
    : MAX_TIMEOUT_MS
}

function boundedTemperature (configured: DynamicNumber): number | undefined {
  const value = currentNumber(configured)
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 2
    ? value
    : undefined
}

function cloneMessage (message: ModelMessage): ModelMessage {
  if (message.role === 'tool') throw new TypeError('auxiliary tool messages are forbidden')
  if (message.role === 'assistant') {
    if (typeof message.content !== 'string' || message.content === '' ||
      message.toolCalls !== undefined || message.providerState !== undefined) {
      throw new TypeError('auxiliary assistant message is invalid')
    }
    return Object.freeze({ role: 'assistant', content: message.content })
  }
  if (message.content === '') throw new TypeError('auxiliary message is empty')
  return Object.freeze({ role: message.role, content: message.content })
}

function requestFor (
  input: AuxiliaryCompletionInput,
  options: AuxiliaryCompletionServiceOptions,
  model: string
): ModelRequest {
  if (!PURPOSES.includes(input.purpose) || !Array.isArray(input.messages) ||
    input.messages.length === 0 || input.messages.length > 64) {
    throw new TypeError('auxiliary completion input is invalid')
  }
  const baseLimit = input.maxOutputTokens ?? DEFAULT_OUTPUT_TOKENS[input.purpose]
  if (!Number.isSafeInteger(baseLimit) || baseLimit <= 0 ||
    baseLimit > 4_096) {
    throw new TypeError('auxiliary output token limit is invalid')
  }
  const reasoning = typeof options.reasoning === 'function'
    ? options.reasoning()
    : (options.reasoning ?? Object.freeze({ enabled: false }))
  const taskKind = input.purpose === 'random_greeting' ? 'greeting' : input.purpose
  const policy = MODEL_TASK_POLICIES[taskKind]
  const limit = resolveTaskOutputLimit(taskKind, reasoning, baseLimit)
  const temperature = boundedTemperature(options.temperature ?? policy.temperature)
  const messages = Object.freeze(input.messages.map(cloneMessage))
  const inputBytes = messages.reduce(
    (total, message) => total +
      Buffer.byteLength(typeof message.content === 'string' ? message.content : '', 'utf8'),
    0
  )
  if (inputBytes > MAX_INPUT_BYTES[input.purpose]) {
    throw new TypeError('auxiliary completion input exceeds limit')
  }
  return Object.freeze({
    model,
    messages,
    tools: Object.freeze([]),
    toolMode: 'disabled',
    streaming: false,
    maxOutputTokens: limit,
    reasoning,
    ...(temperature === undefined ? {} : { temperature })
  })
}

function currentModel (configured: AuxiliaryCompletionServiceOptions['model']): string {
  const model = typeof configured === 'function' ? configured() : configured
  if (typeof model !== 'string' || model.length > 256) {
    throw new TypeError('auxiliary completion model configuration is invalid')
  }
  return model
}

function completedText (turn: ModelTurn): string {
  const text = turn.text.normalize('NFC').trim()
  if (turn.refusal !== undefined || turn.toolCalls.length > 0 ||
    turn.finishReason !== 'stop' || text === '' ||
    Buffer.byteLength(text, 'utf8') > MAX_OUTPUT_BYTES) {
    throw new TypeError('auxiliary completion response is invalid')
  }
  return text
}

export function createAuxiliaryCompletionService (
  options: AuxiliaryCompletionServiceOptions
): AuxiliaryCompletionService {
  if ((typeof options.model !== 'string' && typeof options.model !== 'function') ||
    (typeof options.model === 'string' && options.model.length > 256) ||
    typeof options.adapter?.complete !== 'function') {
    throw new TypeError('auxiliary completion configuration is invalid')
  }
  return Object.freeze({
    async completeText (input: AuxiliaryCompletionInput): Promise<string> {
      const model = currentModel(options.model)
      if (model.trim() === '') {
        throw new Error('auxiliary completion model is not configured')
      }
      const controller = new AbortController()
      const timer = setTimeout(() => {
        controller.abort(new DOMException('auxiliary completion timed out', 'TimeoutError'))
      }, boundedTimeout(options.timeoutMs))
      timer.unref?.()
      try {
        return completedText(await options.adapter.complete(
          requestFor(input, options, model),
          controller.signal
        ))
      } finally {
        clearTimeout(timer)
      }
    }
  })
}

let activeService: AuxiliaryCompletionService | null = null

export function configureAuxiliaryCompletionService (
  options: AuxiliaryCompletionServiceOptions
): AuxiliaryCompletionService {
  if (activeService !== null) {
    throw new Error('auxiliary completion service is already configured')
  }
  activeService = createAuxiliaryCompletionService(options)
  return activeService
}

export async function completeAuxiliaryText (
  input: AuxiliaryCompletionInput
): Promise<string> {
  if (activeService === null) {
    throw new Error('auxiliary completion service is not configured')
  }
  return await activeService.completeText(input)
}
