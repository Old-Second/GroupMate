import { types as utilTypes } from 'node:util'
import {
  AgentError,
  type AgentErrorCode,
  type AgentErrorDetails
} from '../contracts/error.js'
import type { JsonObject } from './json-value.js'
import type { ProviderTurnState } from '../run/provider-state.js'
import type { ProviderRequestWireIdentityV1 } from '../run/provider-generation.js'

export type ModelToolMode = 'auto' | 'required' | 'disabled'

export type ModelReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'

export interface ModelReasoningOptions {
  readonly enabled: boolean
  readonly effort?: ModelReasoningEffort
}

export interface ModelToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: JsonObject
}

export interface ModelAssistantToolCall {
  readonly callId: string
  readonly name: string
  readonly argumentsText?: string
  readonly arguments: JsonObject
}

export interface ProviderRequestMetadata {
  readonly cacheIsolationId: string
}

const CACHE_ISOLATION_ID = /^gm_[gu]_[A-Za-z0-9_-]{43}$/
export const MAX_MODEL_IMAGE_URLS = 8
export const MAX_MODEL_IMAGE_URL_LENGTH = 8_192
export const MAX_MODEL_INLINE_IMAGE_DATA_URL_LENGTH = 8 * 1_024 * 1_024
const PUBLIC_IMAGE_URL = /^https?:$/i
const INLINE_IMAGE_DATA_PREFIX = /^data:image\/(?:png|jpeg|gif|webp);base64,/
const BASE64_PAYLOAD = /^[A-Za-z0-9+/]+={0,2}$/

export function publicModelImageUrl (value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 ||
    value.length > MAX_MODEL_IMAGE_URL_LENGTH) {
    throw modelRequestError('invalid_model_image_url')
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw modelRequestError('invalid_model_image_url')
  }
  if (!PUBLIC_IMAGE_URL.test(url.protocol) || url.username !== '' ||
    url.password !== '' || url.hash !== '') {
    throw modelRequestError('invalid_model_image_url')
  }
  return value
}

export function inlineModelImageDataUrl (value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 ||
    value.length > MAX_MODEL_INLINE_IMAGE_DATA_URL_LENGTH) {
    throw modelRequestError('invalid_model_image_url')
  }
  const prefixMatch = INLINE_IMAGE_DATA_PREFIX.exec(value)
  if (prefixMatch === null) {
    throw modelRequestError('invalid_model_image_url')
  }
  const payload = value.slice(prefixMatch[0].length)
  if (payload.length === 0 || !BASE64_PAYLOAD.test(payload)) {
    throw modelRequestError('invalid_model_image_url')
  }
  return value
}

export function parseProviderRequestMetadata (
  value: unknown
): ProviderRequestMetadata {
  if (value === null || typeof value !== 'object' || utilTypes.isProxy(value) ||
    Array.isArray(value)) {
    throw modelRequestError('invalid_provider_request_metadata')
  }
  let prototype: object | null
  let keys: readonly PropertyKey[]
  let descriptor: PropertyDescriptor | undefined
  try {
    prototype = Object.getPrototypeOf(value) as object | null
    keys = Reflect.ownKeys(value)
    descriptor = Object.getOwnPropertyDescriptor(value, 'cacheIsolationId')
  } catch {
    throw modelRequestError('invalid_provider_request_metadata')
  }
  if (prototype !== Object.prototype || keys.length !== 1 ||
    keys[0] !== 'cacheIsolationId' || descriptor === undefined ||
    !Object.hasOwn(descriptor, 'value') || descriptor.enumerable !== true ||
    typeof descriptor.value !== 'string' || !CACHE_ISOLATION_ID.test(descriptor.value)) {
    throw modelRequestError('invalid_provider_request_metadata')
  }
  return Object.freeze({ cacheIsolationId: descriptor.value })
}

export type ModelMessage =
  | Readonly<{ role: 'system' | 'developer'; content: string }>
  | Readonly<{ role: 'user'; content: string; imageUrls?: readonly string[]; imageDataUrls?: readonly string[] }>
  | Readonly<{
      role: 'assistant'
      content: string | null
      toolCalls?: readonly ModelAssistantToolCall[]
      providerState?: ProviderTurnState
    }>
  | Readonly<{ role: 'tool'; content: string; toolCallId: string }>

export interface ModelRequest {
  readonly model: string
  readonly messages: readonly ModelMessage[]
  readonly tools: readonly ModelToolDefinition[]
  readonly toolMode: ModelToolMode
  readonly streaming: boolean
  readonly maxOutputTokens: number
  readonly reasoning: ModelReasoningOptions
  readonly imageDetail?: 'low' | 'high' | 'auto'
  readonly metadata?: ProviderRequestMetadata
  readonly temperature?: number
  readonly topP?: number
}

export interface NormalizedToolCall {
  readonly index: number
  readonly callId: string
  readonly name: string
  readonly argumentsText: string
  readonly arguments: JsonObject
}

export type ModelFinishReason =
  | 'stop'
  | 'length'
  | 'tool_calls'
  | 'content_filter'
  | 'unknown'

export interface ModelInputCacheUsage {
  readonly hitTokens: number
  readonly missTokens: number
}

export interface ModelUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly inputCache?: ModelInputCacheUsage
}

export const MAX_MODEL_REASONING_CODE_POINTS = 2_000

export interface ModelReasoningTrace {
  readonly text: string
  readonly truncated: boolean
}

export function normalizeModelReasoningTrace (
  value: string
): ModelReasoningTrace | undefined {
  const normalized = value.trim().normalize('NFC')
  if (normalized === '') return undefined
  const points = [...normalized]
  const truncated = points.length > MAX_MODEL_REASONING_CODE_POINTS
  return Object.freeze({
    text: truncated
      ? points.slice(0, MAX_MODEL_REASONING_CODE_POINTS).join('')
      : normalized,
    truncated
  })
}

export interface ModelTurn {
  readonly text: string
  readonly refusal?: string
  readonly toolCalls: readonly NormalizedToolCall[]
  readonly finishReason: ModelFinishReason
  readonly usage?: ModelUsage
  readonly reasoning?: ModelReasoningTrace
  readonly providerState?: ProviderTurnState
  readonly responseId?: string
}

export interface ModelAdapter {
  requestIdentity?(request: ModelRequest): ProviderRequestWireIdentityV1
  complete(request: ModelRequest, signal: AbortSignal): Promise<ModelTurn>
}

export interface ModelProviderErrorOptions {
  readonly code: AgentErrorCode
  readonly stage: string
  readonly retryable: boolean
  readonly userMessage: string
  readonly details?: AgentErrorDetails
  readonly statusCode?: number | null
  readonly providerCode?: string
  readonly profileCode?: string
  readonly providerBody?: string
  readonly requestImageInputs?: boolean
}

const SAFE_CODE = /^[a-z0-9_.:-]{1,128}$/i

// The provider body is diagnostic content, not a scalar error field: it stays off
// `details` so it never reaches the run checkpoint or the redacted trace, and only
// the content journal may persist it.
export const PROVIDER_BODY_MAX_LENGTH = 4_096

export function sanitizeProviderText (value: string, maxLength: number): string {
  return value
    .slice(0, maxLength)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/sk-[A-Za-z0-9_-]+/g, 'sk-[redacted]')
    .replace(/https?:\/\/[^\s"']+/gi, '[url]')
}

// The journal projection rejects an over-long body, so the byte bound has to hold
// here as well: a multi-byte body must lose characters, not the whole record.
export function boundedProviderBody (value: string): string {
  const sanitized = sanitizeProviderText(value, PROVIDER_BODY_MAX_LENGTH).trim()
  const kept: string[] = []
  let bytes = 0
  for (const character of sanitized) {
    const size = Buffer.byteLength(character, 'utf8')
    if (bytes + size > PROVIDER_BODY_MAX_LENGTH) break
    kept.push(character)
    bytes += size
  }
  return kept.join('')
}

export class ModelProviderError extends AgentError {
  readonly statusCode: number | null
  readonly providerCode?: string
  readonly profileCode?: string
  readonly providerBody?: string
  /**
   * Whether the rejected request carried image inputs.
   *
   * Host image links are signed and expire, so a replayed image is the most
   * common reason a provider refuses an otherwise well-formed request. The flag
   * stays off `details` because it is a recovery signal, not an error field.
   */
  readonly requestImageInputs: boolean

  constructor (options: ModelProviderErrorOptions) {
    super({
      code: options.code,
      stage: options.stage,
      retryable: options.retryable,
      userMessage: options.userMessage,
      details: options.details
    })
    this.name = 'ModelProviderError'
    this.statusCode = options.statusCode ?? null
    this.requestImageInputs = options.requestImageInputs === true
    this.providerCode = options.providerCode && SAFE_CODE.test(options.providerCode)
      ? options.providerCode
      : undefined
    this.profileCode = options.profileCode && SAFE_CODE.test(options.profileCode)
      ? options.profileCode
      : undefined
    const providerBody = options.providerBody === undefined
      ? ''
      : boundedProviderBody(options.providerBody)
    this.providerBody = providerBody === '' ? undefined : providerBody
  }
}

export function modelProtocolError (reason: string): ModelProviderError {
  return new ModelProviderError({
    code: 'provider_protocol_error',
    stage: 'model.decode',
    retryable: false,
    userMessage: 'AI 服务响应格式异常，请稍后重试。',
    details: { reason }
  })
}

export function modelRequestError (reason: string): ModelProviderError {
  return new ModelProviderError({
    code: 'provider_invalid_request',
    stage: 'model.request',
    retryable: false,
    userMessage: '请求格式不正确，请联系机器人主人。',
    details: { reason }
  })
}
