import type { RequestInit } from 'node-fetch'
import { createParser } from 'eventsource-parser'
import { deepSeekCompatibilityProfile } from './deepseek-compatibility-profile.js'
import {
  parseJsonValue,
  type JsonObject,
  type JsonValue
} from './json-value.js'
import {
  MAX_MODEL_IMAGE_URLS,
  ModelProviderError,
  inlineModelImageDataUrl,
  modelProtocolError,
  modelRequestError,
  normalizeModelReasoningTrace,
  parseProviderRequestMetadata,
  publicModelImageUrl,
  sanitizeProviderText,
  type ModelAdapter,
  type ModelFinishReason,
  type ModelInputCacheUsage,
  type ModelMessage,
  type ModelReasoningEffort,
  type ModelRequest,
  type ModelTurn,
  type ModelUsage,
  type NormalizedToolCall
} from './model-adapter.js'
import type { ModelErrorOverride } from './openai-compatible-profile.js'
import {
  asWireRecord,
  iterateResponseBytes,
  readBoundedResponseText,
  readBoundedWireError,
  type BoundedOpenAIWireError,
  type OpenAIFetch,
  type OpenAIFetchInit,
  type OpenAIResponseLike
} from './openai-wire.js'
import { parseExactToolArgumentsText } from './tool-arguments-text.js'
import { providerRequestWireIdentity } from '../run/provider-generation.js'
import { parseProviderTurnState, type ProviderTurnState } from '../run/provider-state.js'
import { RUN_RESOURCE_LIMITS } from '../run/run-limits.js'

export interface DeepSeekResponsesAdapterOptions {
  readonly endpoint: string
  readonly apiKey: string
  readonly fetch?: OpenAIFetch
  readonly organization?: string
}

const PROFILE_ID = 'deepseek'
const PROFILE_VERSION = 1
const TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/
const CALL_ID = /^[A-Za-z0-9_.:-]{1,128}$/
const RESPONSE_ID = /^[A-Za-z0-9_.:-]{1,128}$/
const SAFE_CODE = /^[a-z0-9_.:-]{1,128}$/i

const defaultFetch: OpenAIFetch = async (url, init) => {
  const { default: nodeFetch } = await import('node-fetch')
  return await nodeFetch(url, init as RequestInit) as unknown as OpenAIResponseLike
}

function safeErrorName (value: unknown): string | undefined {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return undefined
  if (typeof DOMException !== 'undefined' && value instanceof DOMException) {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')
      const name = descriptor?.get?.call(value)
      if (typeof name === 'string') return name
    } catch {
      return undefined
    }
  }
  let current: object | null = value as object
  for (let depth = 0; current && depth < 4; depth += 1) {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(current, 'name')
      if (descriptor) {
        return Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'string'
          ? descriptor.value
          : undefined
      }
      current = Object.getPrototypeOf(current) as object | null
    } catch {
      return undefined
    }
  }
  return undefined
}

export function normalizeResponsesEndpoint (value: string): string {
  let endpoint: URL
  try {
    endpoint = new URL(value)
  } catch {
    throw modelRequestError('invalid_provider_endpoint')
  }
  if (!['http:', 'https:'].includes(endpoint.protocol)) {
    throw modelRequestError('invalid_provider_endpoint')
  }
  endpoint.hash = ''
  endpoint.search = ''
  const path = endpoint.pathname.replace(/\/+$/, '')
  if (path.endsWith('/responses')) {
    endpoint.pathname = path
  } else if (path.endsWith('/chat/completions')) {
    endpoint.pathname = `${path.slice(0, -'/chat/completions'.length)}/responses`
  } else {
    endpoint.pathname = `${path}/responses`
  }
  return endpoint.toString()
}

function assertString (value: unknown, reason: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw modelRequestError(reason)
  }
  return value
}

function assertFiniteNumber (value: unknown, reason: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw modelRequestError(reason)
  return value
}

function cloneJsonObject (value: unknown, reason: string, maxBytes: number): JsonObject {
  let parsed: JsonValue
  try {
    parsed = parseJsonValue(value, { maxBytes })
  } catch {
    throw modelRequestError(reason)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw modelRequestError(reason)
  }
  return parsed as JsonObject
}

function mapReasoningEffort (
  reasoning: ModelRequest['reasoning']
): 'none' | 'low' | 'high' | 'max' {
  if (!reasoning.enabled) return 'none'
  const effort: ModelReasoningEffort | undefined = reasoning.effort
  switch (effort) {
    case 'low': return 'low'
    case 'max':
    case 'ultra': return 'max'
    case 'medium':
    case 'high':
    case 'xhigh':
    case undefined:
      return 'high'
  }
}

function validateAssistantToolCall (call: Readonly<{
  callId: string
  name: string
  argumentsText?: string
  arguments: JsonObject
}>): JsonObject {
  if (!CALL_ID.test(call.callId)) throw modelRequestError('invalid_tool_call_id')
  if (!TOOL_NAME.test(call.name)) throw modelRequestError('invalid_tool_name')
  const argumentsValue = cloneJsonObject(
    call.arguments,
    'invalid_tool_arguments',
    RUN_RESOURCE_LIMITS.toolArgumentsBytes
  )
  let argumentsText: string
  try {
    argumentsText = call.argumentsText === undefined
      ? JSON.stringify(argumentsValue)
      : parseExactToolArgumentsText(call.argumentsText, argumentsValue)
  } catch {
    throw modelRequestError('invalid_tool_arguments_text')
  }
  return Object.freeze({
    type: 'function_call',
    call_id: call.callId,
    name: call.name,
    arguments: argumentsText
  })
}

function encodeMessageItems (
  message: ModelMessage,
  request: Pick<ModelRequest, 'reasoning' | 'imageDetail'>,
  toolsEnabled: boolean
): readonly JsonObject[] {
  if (message.role === 'system' || message.role === 'developer') {
    return [Object.freeze({
      type: 'message',
      role: 'system',
      content: assertString(message.content, 'invalid_model_message_content', RUN_RESOURCE_LIMITS.requestBytes)
    })]
  }
  if (message.role === 'user') {
    const content = assertString(
      message.content,
      'invalid_model_message_content',
      RUN_RESOURCE_LIMITS.requestBytes
    )
    const imageUrls = message.imageUrls ?? []
    const imageDataUrls = message.imageDataUrls ?? []
    if (!Array.isArray(imageUrls) || !Array.isArray(imageDataUrls) ||
        imageUrls.length + imageDataUrls.length > MAX_MODEL_IMAGE_URLS) {
      throw modelRequestError('invalid_model_image_urls')
    }
    const uniqueImageUrls = [...new Set(imageUrls.map(publicModelImageUrl))]
    const uniqueDataUrls = [...new Set(imageDataUrls.map(inlineModelImageDataUrl))]
    if (uniqueImageUrls.length !== imageUrls.length ||
        uniqueDataUrls.length !== imageDataUrls.length) {
      throw modelRequestError('invalid_model_image_urls')
    }
    const combinedImages = [...uniqueImageUrls, ...uniqueDataUrls]
    if (combinedImages.length === 0) {
      return [Object.freeze({
        type: 'message',
        role: 'user',
        content
      })]
    }
    return [Object.freeze({
      type: 'message',
      role: 'user',
      content: Object.freeze([
        Object.freeze({ type: 'input_text', text: content }),
        ...combinedImages.map(url => Object.freeze({
          type: 'input_image',
          image_url: url,
          detail: request.imageDetail ?? 'low'
        }))
      ])
    })]
  }
  if (message.role === 'tool') {
    if (!CALL_ID.test(message.toolCallId)) throw modelRequestError('invalid_tool_result_call_id')
    if (typeof message.content !== 'string' ||
        Buffer.byteLength(message.content, 'utf8') > RUN_RESOURCE_LIMITS.toolResultBytes) {
      throw modelRequestError('invalid_tool_result_content')
    }
    return [Object.freeze({
      type: 'function_call_output',
      call_id: message.toolCallId,
      output: message.content
    })]
  }
  if (message.role !== 'assistant') throw modelRequestError('invalid_model_message_role')

  const callItems = message.toolCalls?.map(validateAssistantToolCall) ?? []
  if (callItems.length > 0 && request.reasoning.enabled && toolsEnabled &&
      message.providerState === undefined) {
    throw modelRequestError('missing_provider_state')
  }
  const items: JsonObject[] = []
  if (message.providerState !== undefined && (callItems.length > 0 ||
      (message.providerState.profileId === PROFILE_ID && message.providerState.profileVersion === PROFILE_VERSION))) {
    let restored: Readonly<JsonObject>
    try {
      restored = deepSeekCompatibilityProfile.restoreAssistantExtensions(message.providerState)
    } catch {
      throw modelRequestError('invalid_provider_state')
    }
    const reasoningContent = restored.reasoning_content
    if (typeof reasoningContent === 'string' && reasoningContent.length > 0) {
      items.push(Object.freeze({
        type: 'reasoning',
        content: Object.freeze([
          Object.freeze({ type: 'reasoning_text', text: reasoningContent })
        ])
      }))
    }
  }
  if (message.content !== null && typeof message.content !== 'string') {
    throw modelRequestError('invalid_model_message_content')
  }
  if (typeof message.content === 'string' && message.content.length > 0) {
    items.push(Object.freeze({
      type: 'message',
      role: 'assistant',
      content: Object.freeze([
        Object.freeze({ type: 'output_text', text: message.content })
      ])
    }))
  }
  items.push(...callItems)
  if (items.length === 0) {
    if (message.content === null) {
      throw modelRequestError('invalid_model_message_content')
    }
    items.push(Object.freeze({
      type: 'message',
      role: 'assistant',
      content: ''
    }))
  }
  return items
}

function wireToolDefinition (value: ModelRequest['tools'][number]): JsonObject {
  if (!TOOL_NAME.test(value.name)) throw modelRequestError('invalid_tool_name')
  if (typeof value.description !== 'string' || value.description.length === 0 ||
      value.description.length > 4_096) {
    throw modelRequestError('invalid_tool_description')
  }
  const parameters = cloneJsonObject(
    value.parameters,
    'invalid_tool_schema',
    RUN_RESOURCE_LIMITS.requestBytes
  )
  return Object.freeze({
    type: 'function',
    name: value.name,
    description: value.description,
    parameters
  })
}

export function buildImmutableDeepSeekResponsesRequest (
  request: ModelRequest
): JsonObject {
  const model = assertString(request.model, 'invalid_model', 256)
  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    throw modelRequestError('invalid_model_messages')
  }
  if (!Array.isArray(request.tools)) throw modelRequestError('invalid_model_tools')
  if (!['auto', 'required', 'disabled'].includes(request.toolMode)) {
    throw modelRequestError('invalid_tool_mode')
  }
  if (typeof request.streaming !== 'boolean') throw modelRequestError('invalid_streaming_mode')
  if (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens <= 0) {
    throw modelRequestError('invalid_output_token_limit')
  }
  if (request.reasoning === null || typeof request.reasoning !== 'object' ||
      typeof request.reasoning.enabled !== 'boolean') {
    throw modelRequestError('invalid_reasoning_options')
  }
  if (request.temperature !== undefined) assertFiniteNumber(request.temperature, 'invalid_temperature')
  if (request.topP !== undefined) assertFiniteNumber(request.topP, 'invalid_top_p')
  deepSeekCompatibilityProfile.validateRequest?.(request)
  const metadata = request.metadata === undefined
    ? undefined
    : parseProviderRequestMetadata(request.metadata)

  const tools = Object.freeze(request.tools.map(wireToolDefinition))
  if (request.toolMode === 'required' && tools.length === 0) {
    throw modelRequestError('required_tools_missing')
  }
  const toolsEnabled = request.toolMode !== 'disabled' && tools.length > 0
  if (toolsEnabled && request.toolMode === 'required' && request.reasoning.enabled) {
    throw modelRequestError('deepseek_required_tools_with_thinking')
  }
  const sampling = deepSeekCompatibilityProfile.encodeSamplingOptions?.(
    request.reasoning,
    request.temperature,
    request.topP
  ) ?? {}
  if (Object.keys(sampling).some(key => key !== 'temperature' && key !== 'top_p')) {
    throw modelRequestError('invalid_sampling_extensions')
  }
  const input = Object.freeze(
    request.messages.flatMap(message => encodeMessageItems(message, request, toolsEnabled))
  )
  const outputLimit = request.maxOutputTokens
  const candidate = {
    model,
    input,
    stream: request.streaming,
    max_output_tokens: outputLimit,
    reasoning: Object.freeze({ effort: mapReasoningEffort(request.reasoning) }),
    ...sampling,
    ...(metadata === undefined ? {} : { user_id: metadata.cacheIsolationId }),
    ...(toolsEnabled
      ? { tools, tool_choice: request.toolMode }
      : tools.length > 0
        ? { tools, tool_choice: 'none' }
        : {})
  }
  try {
    const parsed = parseJsonValue(candidate, { maxBytes: RUN_RESOURCE_LIMITS.requestBytes, maxNodes: 1_048_576 })
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TypeError('request is not an object')
    }
    return parsed as JsonObject
  } catch (error) {
    if (error instanceof ModelProviderError) throw error
    throw modelRequestError('request_body_too_large_or_invalid')
  }
}

function parseJsonText (text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw modelProtocolError('invalid_json_response')
  }
}

function parseResponseId (value: unknown): string | undefined {
  return typeof value === 'string' && RESPONSE_ID.test(value) ? value : undefined
}

function parseNonNegativeSafeInt (value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

function parseResponsesUsage (value: unknown): ModelUsage | undefined {
  if (value === undefined || value === null) return undefined
  const usage = asWireRecord(value, 'invalid_usage')
  const inputCount = parseNonNegativeSafeInt(usage.input_tokens)
  const outputCount = parseNonNegativeSafeInt(usage.output_tokens)
  if (inputCount === undefined || outputCount === undefined) {
    throw modelProtocolError('invalid_usage')
  }
  const totalRaw = usage.total_tokens === undefined || usage.total_tokens === null
    ? inputCount + outputCount
    : parseNonNegativeSafeInt(usage.total_tokens)
  if (totalRaw === undefined) {
    throw modelProtocolError('invalid_usage')
  }
  const normalizedTotal = totalRaw < inputCount + outputCount ? inputCount + outputCount : totalRaw
  let inputCache: ModelInputCacheUsage | undefined
  if (usage.input_tokens_details !== undefined && usage.input_tokens_details !== null) {
    const details = asWireRecord(usage.input_tokens_details, 'invalid_usage')
    if (details.cached_tokens !== undefined && details.cached_tokens !== null) {
      const cachedCount = parseNonNegativeSafeInt(details.cached_tokens)
      if (cachedCount === undefined || cachedCount > inputCount) {
        throw modelProtocolError('invalid_usage')
      }
      inputCache = Object.freeze({
        hitTokens: cachedCount,
        missTokens: inputCount - cachedCount
      })
    }
  } else if (usage.prompt_cache_hit_tokens !== undefined || usage.prompt_cache_miss_tokens !== undefined) {
    const hitCount = parseNonNegativeSafeInt(usage.prompt_cache_hit_tokens)
    const missCount = parseNonNegativeSafeInt(usage.prompt_cache_miss_tokens)
    if (hitCount === undefined || missCount === undefined || hitCount + missCount !== inputCount) {
      throw modelProtocolError('invalid_usage')
    }
    inputCache = Object.freeze({ hitTokens: hitCount, missTokens: missCount })
  }
  return Object.freeze({
    inputTokens: inputCount,
    outputTokens: outputCount,
    totalTokens: normalizedTotal,
    ...(inputCache === undefined ? {} : { inputCache })
  })
}

function buildBoundedPayloadErrorBody (errorValue: unknown): string | undefined {
  let raw: string | undefined
  if (typeof errorValue === 'string') {
    raw = errorValue
  } else if (errorValue !== null && errorValue !== undefined) {
    try {
      raw = JSON.stringify(errorValue)
    } catch {
      raw = undefined
    }
  }
  if (raw === undefined || raw.trim() === '') return undefined
  const sanitized = sanitizeProviderText(raw, RUN_RESOURCE_LIMITS.sanitizedErrorBodyBytes)
  return sanitized === '' ? undefined : sanitized
}

function classifyResponsesPayloadError (
  errorValue: unknown,
  requestImageInputs?: boolean
): ModelProviderError {
  let rawCode: string | undefined
  if (errorValue !== null && typeof errorValue === 'object' && !Array.isArray(errorValue)) {
    const rec = errorValue as Record<string, unknown>
    if (typeof rec.code === 'string' && SAFE_CODE.test(rec.code)) {
      rawCode = rec.code
    } else if (typeof rec.type === 'string' && SAFE_CODE.test(rec.type)) {
      rawCode = rec.type
    }
  }
  const providerBody = buildBoundedPayloadErrorBody(errorValue)
  const extra = {
    ...(rawCode === undefined ? {} : { providerCode: rawCode }),
    ...(providerBody === undefined ? {} : { providerBody }),
    ...(requestImageInputs === undefined ? {} : { requestImageInputs })
  }
  if (rawCode === 'server_error') {
    return new ModelProviderError({
      code: 'provider_unavailable',
      stage: 'model.response',
      retryable: true,
      userMessage: 'AI 服务暂时异常，请稍后重试。',
      profileCode: 'deepseek_server_error',
      ...extra
    })
  }
  if (rawCode === 'overloaded') {
    return new ModelProviderError({
      code: 'provider_unavailable',
      stage: 'model.response',
      retryable: true,
      userMessage: 'AI 服务繁忙，请稍后重试。',
      profileCode: 'deepseek_overloaded',
      ...extra
    })
  }
  if (rawCode === 'rate_limit_exceeded') {
    return new ModelProviderError({
      code: 'provider_rate_limited',
      stage: 'model.response',
      retryable: true,
      userMessage: 'AI 服务请求过多，请稍后重试。',
      ...extra
    })
  }
  if (rawCode === 'authentication_error' || rawCode === 'invalid_api_key') {
    return new ModelProviderError({
      code: 'provider_authentication',
      stage: 'model.response',
      retryable: false,
      userMessage: 'AI 服务鉴权失败，请联系机器人主人。',
      ...extra
    })
  }
  if (rawCode === 'insufficient_balance_error') {
    return new ModelProviderError({
      code: 'provider_invalid_request',
      stage: 'model.response',
      retryable: false,
      userMessage: 'AI 服务余额不足，请联系机器人主人。',
      profileCode: 'deepseek_balance_insufficient',
      ...extra
    })
  }
  if (rawCode === 'invalid_parameters') {
    return new ModelProviderError({
      code: 'provider_invalid_request',
      stage: 'model.response',
      retryable: false,
      userMessage: '请求参数不受支持，请联系机器人主人。',
      profileCode: 'deepseek_invalid_parameters',
      ...extra
    })
  }
  if (rawCode === 'context_length_exceeded') {
    return new ModelProviderError({
      code: 'context_budget_exceeded',
      stage: 'model.response',
      retryable: false,
      userMessage: '当前请求超出可用上下文范围，请缩短内容后重试。',
      profileCode: 'deepseek_context_length_exceeded',
      ...extra
    })
  }
  if (rawCode === 'content_filter' || rawCode === 'data_inspection_failed') {
    return new ModelProviderError({
      code: 'provider_protocol_error',
      stage: 'model.response',
      retryable: false,
      userMessage: '内容触发服务商安全审核，请调整表述后重试。',
      profileCode: 'deepseek_content_filtered',
      details: Object.freeze({
        reason: 'provider_content_filtered',
        providerCode: rawCode,
        profileCode: 'deepseek_content_filtered'
      }),
      ...extra
    })
  }
  return new ModelProviderError({
    code: 'provider_invalid_request',
    stage: 'model.response',
    retryable: false,
    userMessage: '请求格式不正确，请联系机器人主人。',
    ...extra
  })
}

function parseFunctionCallItem (item: Record<string, unknown>, index: number): NormalizedToolCall {
  const callId = item.call_id
  const name = item.name
  const argsText = item.arguments
  if (typeof callId !== 'string' || !CALL_ID.test(callId)) {
    throw modelProtocolError('invalid_tool_call_id')
  }
  if (typeof name !== 'string' || !TOOL_NAME.test(name)) {
    throw modelProtocolError('invalid_tool_name')
  }
  if (typeof argsText !== 'string' ||
      Buffer.byteLength(argsText, 'utf8') > RUN_RESOURCE_LIMITS.toolArgumentsBytes) {
    throw modelProtocolError('invalid_tool_arguments')
  }
  let parsedArgs: JsonValue
  try {
    parsedArgs = parseJsonValue(parseJsonText(argsText), {
      maxBytes: RUN_RESOURCE_LIMITS.toolArgumentsBytes,
      maxDepth: 8,
      maxNodes: 512
    })
  } catch {
    throw modelProtocolError('invalid_tool_arguments')
  }
  if (parsedArgs === null || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
    throw modelProtocolError('invalid_tool_arguments')
  }
  return Object.freeze({
    index,
    callId,
    name,
    argumentsText: argsText,
    arguments: parsedArgs as JsonObject
  })
}

function extractReasoningItemText (item: Record<string, unknown>): string {
  const parts: string[] = []
  if (Array.isArray(item.content)) {
    for (const rawPart of item.content) {
      if (rawPart === null || typeof rawPart !== 'object' || Array.isArray(rawPart)) continue
      const part = rawPart as Record<string, unknown>
      if (part.type === 'reasoning_text' && typeof part.text === 'string') {
        parts.push(part.text)
      }
    }
  }
  if (parts.length === 0 && Array.isArray(item.summary)) {
    for (const rawPart of item.summary) {
      if (rawPart === null || typeof rawPart !== 'object' || Array.isArray(rawPart)) continue
      const part = rawPart as Record<string, unknown>
      if (part.type === 'summary_text' && typeof part.text === 'string') {
        parts.push(part.text)
      }
    }
  }
  if (parts.length > 0) return parts.join('')
  return typeof item.text === 'string' ? item.text : ''
}

function extractMessageItemParts (
  item: Record<string, unknown>
): Readonly<{ text: string; refusal: string }> {
  if (item.role !== undefined && item.role !== 'assistant') {
    throw modelProtocolError('invalid_assistant_role')
  }
  if (typeof item.content === 'string') {
    return Object.freeze({ text: item.content, refusal: '' })
  }
  if (!Array.isArray(item.content)) {
    throw modelProtocolError('invalid_assistant_content')
  }
  let text = ''
  let refusal = ''
  for (const rawPart of item.content) {
    const part = asWireRecord(rawPart, 'invalid_assistant_content')
    if (part.type === 'output_text') {
      if (typeof part.text !== 'string') throw modelProtocolError('invalid_assistant_content')
      text += part.text
    } else if (part.type === 'refusal') {
      if (typeof part.refusal !== 'string') throw modelProtocolError('invalid_assistant_refusal')
      refusal += part.refusal
    }
  }
  return Object.freeze({ text, refusal })
}

function truncateUtf8Bytes (value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let lo = 0
  let hi = value.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (Buffer.byteLength(value.slice(0, mid), 'utf8') <= maxBytes) lo = mid
    else hi = mid - 1
  }
  let end = lo
  if (end > 0) {
    const code = value.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return value.slice(0, end)
}

function captureDeepSeekState (
  reasoningText: string,
  toolCalls: readonly NormalizedToolCall[]
): ProviderTurnState | undefined {
  // Only tool-calling turns need reasoning replayed on the next turn of the same tool loop.
  // Never fail a completed final answer when a long reasoning trace exceeds providerStateBytes.
  if (toolCalls.length === 0) return undefined
  const bounded = truncateUtf8Bytes(
    reasoningText,
    Math.max(0, RUN_RESOURCE_LIMITS.providerStateBytes - 512)
  )
  return parseProviderTurnState({
    profileId: PROFILE_ID,
    profileVersion: PROFILE_VERSION,
    payload: { reasoningContent: bounded }
  })
}

function mapIncompleteReason (root: Record<string, unknown>): ModelFinishReason {
  const details = root.incomplete_details
  if (details !== null && typeof details === 'object' && !Array.isArray(details)) {
    const reason = (details as Record<string, unknown>).reason
    if (reason === 'max_output_tokens') return 'length'
    if (reason === 'content_filter') return 'content_filter'
  }
  return 'unknown'
}

interface StreamFallbackAccumulator {
  text: string
  refusal: string
  reasoningText: string
  toolCalls: readonly NormalizedToolCall[]
}

export function decodeResponsesPayload (
  root: Record<string, unknown>,
  fallback?: StreamFallbackAccumulator,
  requestImageInputs?: boolean
): ModelTurn {
  if (root.error !== undefined && root.error !== null) {
    throw classifyResponsesPayloadError(root.error, requestImageInputs)
  }
  if (root.detail !== undefined && root.detail !== null) {
    throw classifyResponsesPayloadError(root.detail, requestImageInputs)
  }
  if (root.status === 'failed') {
    throw classifyResponsesPayloadError(root.error, requestImageInputs)
  }
  if (root.status === 'cancelled') {
    throw new ModelProviderError({
      code: 'provider_unavailable',
      stage: 'model.response',
      retryable: true,
      userMessage: 'AI 服务响应已取消，请稍后重试。',
      providerCode: 'response_cancelled'
    })
  }
  if (root.status !== undefined && root.status !== 'completed' && root.status !== 'incomplete') {
    throw modelProtocolError('unexpected_response_status')
  }
  const isIncomplete = root.status === 'incomplete'
  let text = ''
  let refusal = ''
  let reasoningText = ''
  const toolCalls: NormalizedToolCall[] = []
  let sawOutput = false

  if (Array.isArray(root.output) && root.output.length > 0) {
    sawOutput = true
    for (const rawItem of root.output) {
      const item = asWireRecord(rawItem, 'invalid_output_item')
      if (item.type === 'reasoning') {
        reasoningText += extractReasoningItemText(item)
      } else if (item.type === 'message') {
        const extracted = extractMessageItemParts(item)
        text += extracted.text
        refusal += extracted.refusal
      } else if (item.type === 'function_call') {
        if (isIncomplete) {
          try {
            toolCalls.push(parseFunctionCallItem(item, toolCalls.length))
          } catch {
            // Incomplete responses may truncate tool arguments mid-JSON; drop partial calls so finishReason propagates.
          }
        } else {
          toolCalls.push(parseFunctionCallItem(item, toolCalls.length))
        }
      }
    }
    if (fallback !== undefined) {
      if (text === '' && fallback.text !== '') text = fallback.text
      if (refusal === '' && fallback.refusal !== '') refusal = fallback.refusal
      if (reasoningText === '' && fallback.reasoningText !== '') reasoningText = fallback.reasoningText
      if (!isIncomplete && toolCalls.length === 0 && fallback.toolCalls.length > 0) {
        toolCalls.push(...fallback.toolCalls)
      }
    }
  } else if (fallback !== undefined) {
    sawOutput = true
    text = fallback.text
    refusal = fallback.refusal
    reasoningText = fallback.reasoningText
    if (!isIncomplete) toolCalls.push(...fallback.toolCalls)
  }

  if (isIncomplete) {
    // Do not return tool calls from an incomplete response; otherwise planModelTurnTransition rejects them.
    toolCalls.length = 0
  } else {
    const seenIds = new Set<string>()
    for (const call of toolCalls) {
      if (seenIds.has(call.callId)) throw modelProtocolError('duplicate_tool_call_id')
      seenIds.add(call.callId)
    }
  }

  if (text === '' && typeof root.output_text === 'string') {
    text = root.output_text
    sawOutput = true
  }
  if (!sawOutput && root.output !== undefined && !Array.isArray(root.output)) {
    throw modelProtocolError('invalid_output')
  }

  const finishReason: ModelFinishReason = isIncomplete
    ? mapIncompleteReason(root)
    : (toolCalls.length > 0 ? 'tool_calls' : 'stop')
  const frozenToolCalls = Object.freeze(toolCalls)
  const usage = parseResponsesUsage(root.usage)
  const reasoning = reasoningText.length > 0
    ? normalizeModelReasoningTrace(reasoningText)
    : undefined
  const providerState = captureDeepSeekState(reasoningText, frozenToolCalls)
  const responseId = parseResponseId(root.id)
  return Object.freeze({
    text,
    ...(refusal.length > 0 ? { refusal } : {}),
    toolCalls: frozenToolCalls,
    finishReason,
    ...(usage === undefined ? {} : { usage }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(providerState === undefined ? {} : { providerState }),
    ...(responseId === undefined ? {} : { responseId })
  })
}

async function readBoundedResponsesJsonTurn (
  response: OpenAIResponseLike,
  signal: AbortSignal,
  requestImageInputs?: boolean
): Promise<ModelTurn> {
  const bounded = await readBoundedResponseText(
    response,
    signal,
    RUN_RESOURCE_LIMITS.providerResponseBytes,
    { overflowReason: 'provider_response_too_large' }
  )
  const root = asWireRecord(parseJsonText(bounded.text), 'invalid_json_response')
  return decodeResponsesPayload(root, undefined, requestImageInputs)
}

class SseLineGuard {
  #lineBytes = 0

  add (chunk: Uint8Array): void {
    for (const byte of chunk) {
      if (byte === 0x0a || byte === 0x0d) {
        this.#lineBytes = 0
        continue
      }
      this.#lineBytes += 1
      if (this.#lineBytes > RUN_RESOURCE_LIMITS.sseLineBytes) {
        throw modelProtocolError('sse_line_too_large')
      }
    }
  }
}

interface StreamOutputSlot {
  type: string
  callId?: string
  name?: string
  argumentsText: string
  argumentsDone: boolean
  reasoningText: string
  reasoningDone: boolean
  text: string
  textDone: boolean
  refusal: string
  refusalDone: boolean
  doneItem?: Record<string, unknown>
}

function getOrCreateSlot (
  slots: Map<number, StreamOutputSlot>,
  index: number,
  initialType = ''
): StreamOutputSlot {
  let slot = slots.get(index)
  if (slot === undefined) {
    slot = {
      type: initialType,
      argumentsText: '',
      argumentsDone: false,
      reasoningText: '',
      reasoningDone: false,
      text: '',
      textDone: false,
      refusal: '',
      refusalDone: false
    }
    slots.set(index, slot)
  } else if (initialType !== '' && slot.type === '') {
    slot.type = initialType
  }
  return slot
}

function readOutputIndex (root: Record<string, unknown>): number {
  const raw = root.output_index
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw
  return 0
}

function buildFallbackFromSlots (slots: Map<number, StreamOutputSlot>): StreamFallbackAccumulator {
  const ordered = [...slots.entries()].sort(([a], [b]) => a - b)
  let text = ''
  let refusal = ''
  let reasoningText = ''
  const toolCalls: NormalizedToolCall[] = []
  for (const [, slot] of ordered) {
    if (slot.doneItem !== undefined) {
      if (slot.doneItem.type === 'reasoning') {
        reasoningText += extractReasoningItemText(slot.doneItem)
        continue
      }
      if (slot.doneItem.type === 'message') {
        const extracted = extractMessageItemParts(slot.doneItem)
        text += extracted.text
        refusal += extracted.refusal
        continue
      }
      if (slot.doneItem.type === 'function_call') {
        try {
          toolCalls.push(parseFunctionCallItem(slot.doneItem, toolCalls.length))
        } catch {
          // Incomplete streamed tool calls are validated in decodeResponsesPayload.
        }
        continue
      }
    }
    if (slot.type === 'reasoning') {
      reasoningText += slot.reasoningText
    } else if (slot.type === 'message') {
      text += slot.text
      refusal += slot.refusal
    } else if (slot.type === 'function_call') {
      try {
        toolCalls.push(parseFunctionCallItem({
          call_id: slot.callId,
          name: slot.name,
          arguments: slot.argumentsText
        }, toolCalls.length))
      } catch {
        // Incomplete streamed tool calls are ignored when status === 'incomplete'.
      }
    }
  }
  return { text, refusal, reasoningText, toolCalls }
}

async function readBoundedResponsesEventStream (
  response: OpenAIResponseLike,
  signal: AbortSignal,
  requestImageInputs?: boolean
): Promise<ModelTurn> {
  const slots = new Map<number, StreamOutputSlot>()
  const lineGuard = new SseLineGuard()
  const decoder = new TextDecoder()
  let responseBytes = 0
  let responseId: string | undefined
  let terminalResponse: Record<string, unknown> | undefined
  let terminated = false

  const parser = createParser(event => {
    if (event.type !== 'event') return
    if (event.data === '[DONE]') {
      if (terminated) return
      throw modelProtocolError('stream_missing_terminal_event')
    }
    if (terminated) throw modelProtocolError('stream_data_after_terminal')
    const root = asWireRecord(parseJsonText(event.data), 'invalid_stream_event')
    const eventType = typeof root.type === 'string' ? root.type : event.event
    if (eventType === 'error') {
      throw classifyResponsesPayloadError(root.error ?? root, requestImageInputs)
    }
    if (eventType === 'response.failed') {
      const resp = root.response !== undefined && root.response !== null
        ? asWireRecord(root.response, 'invalid_stream_event')
        : root
      throw classifyResponsesPayloadError(resp.error ?? root.error, requestImageInputs)
    }
    if (eventType === 'response.cancelled') {
      throw new ModelProviderError({
        code: 'provider_unavailable',
        stage: 'model.response',
        retryable: true,
        userMessage: 'AI 服务响应已取消，请稍后重试。',
        providerCode: 'response_cancelled'
      })
    }
    if (eventType === 'response.completed' || eventType === 'response.incomplete') {
      const resp = asWireRecord(root.response, 'invalid_stream_event')
      const nextId = parseResponseId(resp.id)
      if (nextId !== undefined) {
        if (responseId !== undefined && responseId !== nextId) {
          throw modelProtocolError('inconsistent_response_id')
        }
        responseId = nextId
      }
      terminalResponse = resp
      terminated = true
      return
    }
    if (eventType === 'response.created' || eventType === 'response.in_progress') {
      if (root.response !== undefined && root.response !== null) {
        const resp = asWireRecord(root.response, 'invalid_stream_event')
        const nextId = parseResponseId(resp.id)
        if (nextId !== undefined) {
          if (responseId !== undefined && responseId !== nextId) {
            throw modelProtocolError('inconsistent_response_id')
          }
          responseId = nextId
        }
      }
      return
    }
    if (eventType === 'response.output_item.added') {
      const item = asWireRecord(root.item, 'invalid_output_item')
      const slot = getOrCreateSlot(
        slots,
        readOutputIndex(root),
        typeof item.type === 'string' ? item.type : ''
      )
      if (typeof item.call_id === 'string') slot.callId = item.call_id
      if (typeof item.name === 'string') slot.name = item.name
      if (typeof item.arguments === 'string' && slot.argumentsText === '') {
        slot.argumentsText = item.arguments
      }
      return
    }
    if (eventType === 'response.reasoning_text.delta') {
      if (typeof root.delta !== 'string') throw modelProtocolError('invalid_reasoning_content')
      const slot = getOrCreateSlot(slots, readOutputIndex(root), 'reasoning')
      if (!slot.reasoningDone) slot.reasoningText += root.delta
      return
    }
    if (eventType === 'response.reasoning_text.done') {
      if (typeof root.text !== 'string') throw modelProtocolError('invalid_reasoning_content')
      const slot = getOrCreateSlot(slots, readOutputIndex(root), 'reasoning')
      slot.reasoningText = root.text
      slot.reasoningDone = true
      return
    }
    if (eventType === 'response.output_text.delta') {
      if (typeof root.delta !== 'string') throw modelProtocolError('invalid_assistant_content')
      const slot = getOrCreateSlot(slots, readOutputIndex(root), 'message')
      if (!slot.textDone) slot.text += root.delta
      return
    }
    if (eventType === 'response.output_text.done') {
      if (typeof root.text !== 'string') throw modelProtocolError('invalid_assistant_content')
      const slot = getOrCreateSlot(slots, readOutputIndex(root), 'message')
      slot.text = root.text
      slot.textDone = true
      return
    }
    if (eventType === 'response.refusal.delta') {
      if (typeof root.delta !== 'string') throw modelProtocolError('invalid_assistant_refusal')
      const slot = getOrCreateSlot(slots, readOutputIndex(root), 'message')
      if (!slot.refusalDone) slot.refusal += root.delta
      return
    }
    if (eventType === 'response.refusal.done') {
      if (typeof root.refusal !== 'string') throw modelProtocolError('invalid_assistant_refusal')
      const slot = getOrCreateSlot(slots, readOutputIndex(root), 'message')
      slot.refusal = root.refusal
      slot.refusalDone = true
      return
    }
    if (eventType === 'response.function_call_arguments.delta') {
      if (typeof root.delta !== 'string') throw modelProtocolError('invalid_tool_arguments')
      const slot = getOrCreateSlot(slots, readOutputIndex(root), 'function_call')
      if (!slot.argumentsDone) slot.argumentsText += root.delta
      return
    }
    if (eventType === 'response.function_call_arguments.done') {
      if (typeof root.arguments !== 'string') throw modelProtocolError('invalid_tool_arguments')
      const slot = getOrCreateSlot(slots, readOutputIndex(root), 'function_call')
      slot.argumentsText = root.arguments
      slot.argumentsDone = true
      if (typeof root.call_id === 'string') slot.callId = root.call_id
      if (typeof root.name === 'string') slot.name = root.name
      return
    }
    if (eventType === 'response.output_item.done') {
      const item = asWireRecord(root.item, 'invalid_output_item')
      const slot = getOrCreateSlot(
        slots,
        readOutputIndex(root),
        typeof item.type === 'string' ? item.type : ''
      )
      slot.doneItem = item
    }
  })

  for await (const chunk of iterateResponseBytes(response, signal)) {
    responseBytes += chunk.byteLength
    if (responseBytes > RUN_RESOURCE_LIMITS.providerResponseBytes) {
      throw modelProtocolError('provider_response_too_large')
    }
    lineGuard.add(chunk)
    parser.feed(decoder.decode(chunk, { stream: true }))
  }
  const tail = decoder.decode()
  if (tail.length > 0) parser.feed(tail)
  parser.feed('\n\n')
  if (!terminated || terminalResponse === undefined) {
    throw modelProtocolError('stream_missing_terminal_event')
  }
  const fallback = buildFallbackFromSlots(slots)
  const decoded = decodeResponsesPayload(terminalResponse, fallback, requestImageInputs)
  if (decoded.responseId === undefined && responseId !== undefined) {
    return Object.freeze({ ...decoded, responseId })
  }
  return decoded
}

function baseWireErrorClassification (error: BoundedOpenAIWireError): ModelErrorOverride {
  if (error.status === 401 || error.status === 403) {
    return {
      code: 'provider_authentication',
      retryable: false,
      userMessage: 'AI 服务鉴权失败，请联系机器人主人。'
    }
  }
  if (error.status === 408) {
    return {
      code: 'provider_timeout',
      retryable: true,
      userMessage: 'AI 服务响应超时，请稍后重试。'
    }
  }
  if (error.status === 429) {
    return {
      code: 'provider_rate_limited',
      retryable: true,
      userMessage: 'AI 服务请求过多，请稍后重试。'
    }
  }
  if (error.status === 500) {
    return {
      code: 'provider_unavailable',
      retryable: true,
      userMessage: 'AI 服务暂时异常，请稍后重试。'
    }
  }
  if (error.status >= 500) {
    return {
      code: 'provider_unavailable',
      retryable: true,
      userMessage: 'AI 服务繁忙，请稍后重试。'
    }
  }
  return {
    code: 'provider_invalid_request',
    retryable: false,
    userMessage: '请求格式不正确，请联系机器人主人。'
  }
}

function requestCarriesImageInputs (request: ModelRequest): boolean {
  return request.messages.some(message => (
    message.role === 'user' &&
    ((message.imageUrls?.length ?? 0) + (message.imageDataUrls?.length ?? 0)) > 0
  ))
}

async function classifyBoundedResponse (
  response: OpenAIResponseLike,
  signal: AbortSignal,
  requestImageInputs: boolean
): Promise<ModelProviderError> {
  const wireError = await readBoundedWireError(
    response,
    signal,
    RUN_RESOURCE_LIMITS.sanitizedErrorBodyBytes
  )
  const classification = deepSeekCompatibilityProfile.classifyError(wireError) ??
    baseWireErrorClassification(wireError)
  return new ModelProviderError({
    code: classification.code,
    stage: 'model.response',
    retryable: classification.retryable,
    userMessage: classification.userMessage,
    details: Object.freeze({
      status: wireError.status,
      ...(wireError.providerCode === undefined
        ? {}
        : { providerCode: wireError.providerCode }),
      ...(classification.profileCode === undefined
        ? {}
        : { profileCode: classification.profileCode })
    }),
    statusCode: wireError.status,
    providerCode: wireError.providerCode,
    profileCode: classification.profileCode,
    providerBody: wireError.body,
    requestImageInputs
  })
}

function classifyTransportFailure (error: unknown, signal: AbortSignal): ModelProviderError {
  if (signal.aborted) {
    const reasonName = safeErrorName(signal.reason)
    if (reasonName === 'TimeoutError') {
      return new ModelProviderError({
        code: 'provider_timeout',
        stage: 'model.transport',
        retryable: true,
        userMessage: 'AI 服务响应超时，请稍后重试。'
      })
    }
    return new ModelProviderError({
      code: 'cancelled',
      stage: 'model.transport',
      retryable: false,
      userMessage: '任务已取消。'
    })
  }
  const name = safeErrorName(error)
  if (name === 'TimeoutError') {
    return new ModelProviderError({
      code: 'provider_timeout',
      stage: 'model.transport',
      retryable: true,
      userMessage: 'AI 服务响应超时，请稍后重试。'
    })
  }
  return new ModelProviderError({
    code: 'provider_unavailable',
    stage: 'model.transport',
    retryable: true,
    userMessage: '无法连接 AI 服务，请稍后重试。'
  })
}

export class DeepSeekResponsesAdapter implements ModelAdapter {
  readonly #endpoint: string
  readonly #headers: Readonly<Record<string, string>>
  readonly #fetch: OpenAIFetch

  constructor (options: DeepSeekResponsesAdapterOptions) {
    this.#endpoint = normalizeResponsesEndpoint(options.endpoint)
    if (typeof options.apiKey !== 'string' || options.apiKey.length === 0) {
      throw modelRequestError('missing_provider_api_key')
    }
    this.#fetch = options.fetch ?? defaultFetch
    this.#headers = Object.freeze({
      'Content-Type': 'application/json',
      Authorization: `Bearer ${options.apiKey}`,
      ...(options.organization === undefined
        ? {}
        : { 'OpenAI-Organization': assertString(options.organization, 'invalid_organization', 256) })
    })
  }

  requestIdentity (request: ModelRequest) {
    return providerRequestWireIdentity(buildImmutableDeepSeekResponsesRequest(request))
  }

  async complete (request: ModelRequest, signal: AbortSignal): Promise<ModelTurn> {
    if (signal.aborted) throw classifyTransportFailure(signal.reason, signal)
    const bodyObject = buildImmutableDeepSeekResponsesRequest(request)
    const body = JSON.stringify(bodyObject)
    if (Buffer.byteLength(body, 'utf8') > RUN_RESOURCE_LIMITS.requestBytes) {
      throw modelRequestError('request_body_too_large')
    }
    const init: OpenAIFetchInit = {
      method: 'POST',
      headers: this.#headers,
      body,
      signal
    }
    let response: OpenAIResponseLike
    try {
      response = await this.#fetch(this.#endpoint, init)
    } catch (error) {
      if (error instanceof ModelProviderError) throw error
      throw classifyTransportFailure(error, signal)
    }
    const hasImageInputs = requestCarriesImageInputs(request)
    if (!response.ok) {
      throw await classifyBoundedResponse(
        response,
        signal,
        hasImageInputs
      )
    }
    try {
      return request.streaming
        ? await readBoundedResponsesEventStream(response, signal, hasImageInputs)
        : await readBoundedResponsesJsonTurn(response, signal, hasImageInputs)
    } catch (error) {
      if (error instanceof ModelProviderError) throw error
      if (signal.aborted) throw classifyTransportFailure(error, signal)
      throw modelProtocolError('unreadable_provider_response')
    }
  }
}
