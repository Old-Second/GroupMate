import { NetworkPolicyError, type NetworkRequestPolicy } from '../../agent/tools/network-policy.js'
import type { PolicyFetch as PolicyFetchClass, PolicyResponse } from './policy-fetch.js'

export const DEFAULT_DEEPSEEK_TOOLS_ORIGIN = 'https://api.deepseek.com'
export const MAX_DEEPSEEK_AUDIO_BYTES = 8 * 1024 * 1024
export const MAX_DEEPSEEK_DOCUMENT_BYTES = 16 * 1024 * 1024
export const MAX_DEEPSEEK_TTS_TEXT_CHARS = 10_000
export const MAX_DEEPSEEK_TTS_BODY_BYTES = 64 * 1024
export const MAX_DEEPSEEK_FETCH_OUTPUT_BYTES = 64 * 1024
export const MAX_DEEPSEEK_OCR_OUTPUT_BYTES = 32 * 1024

export interface DeepSeekToolsAuth {
  readonly origin: string
  readonly apiKey: string
  readonly source: 'dedicated' | 'openai_compatible'
}

export interface DeepSeekSearchResultItem {
  readonly title: string
  readonly url: string
  readonly snippet: string
  readonly summary: string
  readonly content: string
  readonly rerankScore: number | null
}

export interface DeepSeekSearchOutput {
  readonly results: readonly DeepSeekSearchResultItem[]
}

export interface DeepSeekFetchOutput {
  readonly url: string
  readonly title: string
  readonly content: string
}

export interface DeepSeekAsrOutput {
  readonly text: string
  readonly durationMs: number | null
}

export interface DeepSeekOcrOutput {
  readonly text: string
  readonly pageCount: number | null
}

export type DeepSeekTtsVoice = 'stella' | 'tide'

export interface DeepSeekToolError {
  readonly ok: false
  readonly code: 'not_configured' | 'invalid_input' | 'timeout' | 'cancelled' | 'http_error' | 'invalid_response'
  readonly status?: number
  readonly message: string
}

export type DeepSeekToolCallResult<T> =
  | { readonly ok: true; readonly data: T }
  | DeepSeekToolError

export interface DeepSeekToolClient {
  isConfigured(): boolean
  search(
    input: Readonly<{
      readonly query: string
      readonly count?: number
      readonly oriQuestion?: string
      readonly needContent?: boolean
    }>,
    signal?: AbortSignal
  ): Promise<DeepSeekToolCallResult<DeepSeekSearchOutput>>
  fetchPage(
    input: Readonly<{ readonly url: string }>,
    signal?: AbortSignal
  ): Promise<DeepSeekToolCallResult<DeepSeekFetchOutput>>
  transcribeAudio(
    input: Readonly<{
      readonly bytes: Uint8Array
      readonly filename: string
      readonly mimeType?: string
    }>,
    signal?: AbortSignal
  ): Promise<DeepSeekToolCallResult<DeepSeekAsrOutput>>
  synthesizeSpeech(
    input: Readonly<{
      readonly text: string
      readonly voiceId?: DeepSeekTtsVoice
      readonly format?: 'wav' | 'pcm'
      readonly filterMarkdown?: boolean
    }>,
    signal?: AbortSignal
  ): Promise<DeepSeekToolCallResult<Uint8Array>>
  ocrDocument(
    input: Readonly<{
      readonly bytes: Uint8Array
      readonly filename: string
      readonly mimeType?: string
    }>,
    signal?: AbortSignal
  ): Promise<DeepSeekToolCallResult<DeepSeekOcrOutput>>
}

const JSON_OR_TEXT_TYPES = Object.freeze([
  'application/json',
  'text/plain',
  'text/markdown'
])

const AUDIO_RESPONSE_TYPES = Object.freeze([
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/pcm',
  'application/octet-stream'
])

function trimmedString (value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizedHttpsOrigin (raw: string): string | null {
  if (raw === '') return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
      return null
    }
    return parsed.origin
  } catch {
    return null
  }
}

export function isDeepSeekHostname (hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'api.deepseek.com' || lower.endsWith('.deepseek.com')
}

/**
 * Resolves credentials for DeepSeek standalone tool endpoints (/v1/tools/*).
 * Enforces strict host isolation: a non-DeepSeek OpenAI-compatible proxy key
 * is NEVER forwarded to api.deepseek.com.
 */
export function resolveDeepSeekToolsAuth (
  config: Readonly<Record<string, unknown>>
): DeepSeekToolsAuth | null {
  const explicitOriginRaw = trimmedString(config.deepseekToolsBaseUrl)
  const origin = explicitOriginRaw === ''
    ? DEFAULT_DEEPSEEK_TOOLS_ORIGIN
    : normalizedHttpsOrigin(explicitOriginRaw)
  if (origin === null) return null

  const dedicatedKey = trimmedString(config.deepseekToolsApiKey)
  if (dedicatedKey !== '') {
    return Object.freeze({ origin, apiKey: dedicatedKey, source: 'dedicated' as const })
  }

  const openAiBaseUrl = trimmedString(config.openAiBaseUrl)
  const openAiKey = trimmedString(config.apiKey)
  if (openAiBaseUrl === '' || openAiKey === '') return null

  try {
    const parsed = new URL(openAiBaseUrl)
    if (parsed.protocol !== 'https:' || !isDeepSeekHostname(parsed.hostname)) {
      return null
    }
    return Object.freeze({ origin, apiKey: openAiKey, source: 'openai_compatible' as const })
  } catch {
    return null
  }
}

function sanitizeFilename (raw: string, fallback: string): string {
  const base = raw.replace(/[\r\n\0"\\/:*?<>|]/g, '_').trim()
  return base === '' ? fallback : base.slice(0, 128)
}

function buildMultipartBody (
  fieldName: string,
  filename: string,
  mimeType: string,
  bytes: Uint8Array
): { readonly contentType: string; readonly body: Uint8Array } {
  const boundary = `----GroupMateDS${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
  const safeName = sanitizeFilename(filename, 'upload.bin')
  const safeMime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mimeType) ? mimeType : 'application/octet-stream'
  const header = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="${fieldName}"; filename="${safeName}"\r\n` +
    `Content-Type: ${safeMime}\r\n\r\n`,
    'utf8'
  )
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
  const payload = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([header, payload, footer])
  }
}

function clipUtf8 (text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return text
  return buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/, '')
}

function normalizeError (error: unknown): DeepSeekToolError {
  if (error instanceof NetworkPolicyError) {
    if (error.code === 'network_cancelled') {
      return Object.freeze({ ok: false, code: 'cancelled', message: '请求已取消。' })
    }
    if (error.code === 'network_timeout') {
      return Object.freeze({ ok: false, code: 'timeout', message: 'DeepSeek 工具接口超时。' })
    }
  }
  return Object.freeze({ ok: false, code: 'http_error', message: 'DeepSeek 工具接口暂时不可用。' })
}

function policyFor (
  origin: string,
  pathPrefix: string,
  allowedContentTypes: readonly string[],
  maxBytes: number
): NetworkRequestPolicy {
  const url = new URL(origin)
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
    throw new TypeError('DeepSeek tools origin must be HTTPS without credentials')
  }
  const port = url.port === '' ? 443 : Number(url.port)
  return Object.freeze({
    kind: 'fixed_hosts' as const,
    hosts: Object.freeze([Object.freeze({
      hostname: url.hostname,
      port,
      pathPrefixes: Object.freeze([pathPrefix])
    })]),
    maxBytes,
    allowedContentTypes: Object.freeze([...allowedContentTypes])
  })
}

function decodeUtf8 (response: PolicyResponse): string {
  return Buffer.from(response.body.buffer, response.body.byteOffset, response.body.byteLength).toString('utf8')
}

function tryParseJson (text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function extractFetchContent (rawText: string, fallbackUrl: string): DeepSeekFetchOutput | null {
  const parsed = tryParseJson(rawText)
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>
    const data = rec.data !== null && typeof rec.data === 'object' && !Array.isArray(rec.data)
      ? rec.data as Record<string, unknown>
      : undefined
    const candidates = [
      rec.markdown, rec.content, rec.text,
      data?.markdown, data?.content, data?.text
    ]
    const contentRaw = candidates.find((v): v is string => typeof v === 'string' && v.trim() !== '') ?? ''
    if (contentRaw === '') return null
    const title = trimmedString(rec.title ?? data?.title).slice(0, 300)
    const url = trimmedString(rec.url ?? data?.url) || fallbackUrl
    return Object.freeze({
      url,
      title,
      content: clipUtf8(contentRaw.trim(), MAX_DEEPSEEK_FETCH_OUTPUT_BYTES)
    })
  }
  const plain = rawText.trim()
  if (plain === '') return null
  return Object.freeze({
    url: fallbackUrl,
    title: '',
    content: clipUtf8(plain, MAX_DEEPSEEK_FETCH_OUTPUT_BYTES)
  })
}

function extractOcrText (rawText: string): DeepSeekOcrOutput | null {
  const parsed = tryParseJson(rawText)
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>
    const data = rec.data !== null && typeof rec.data === 'object' && !Array.isArray(rec.data)
      ? rec.data as Record<string, unknown>
      : undefined
    const pages = Array.isArray(rec.pages)
      ? rec.pages
      : Array.isArray(data?.pages) ? data.pages : null
    if (pages !== null && pages.length > 0) {
      const parts: string[] = []
      for (const page of pages) {
        if (page === null || typeof page !== 'object') continue
        const p = page as Record<string, unknown>
        const t = trimmedString(p.markdown ?? p.text ?? p.content)
        if (t !== '') parts.push(t)
      }
      if (parts.length > 0) {
        return Object.freeze({
          text: clipUtf8(parts.join('\n\n'), MAX_DEEPSEEK_OCR_OUTPUT_BYTES),
          pageCount: pages.length
        })
      }
    }
    const directCandidates = [
      rec.markdown, rec.text, rec.content,
      data?.markdown, data?.text, data?.content
    ]
    const direct = directCandidates.find((v): v is string => typeof v === 'string' && v.trim() !== '')
    if (direct !== undefined) {
      return Object.freeze({
        text: clipUtf8(direct.trim(), MAX_DEEPSEEK_OCR_OUTPUT_BYTES),
        pageCount: typeof rec.page_count === 'number' ? rec.page_count : null
      })
    }
    return null
  }
  const plain = rawText.trim()
  if (plain === '') return null
  return Object.freeze({
    text: clipUtf8(plain, MAX_DEEPSEEK_OCR_OUTPUT_BYTES),
    pageCount: null
  })
}

export function createDeepSeekToolClient (options: Readonly<{
  readonly policyFetch: Pick<PolicyFetchClass, 'request'>
  readonly config: () => Readonly<Record<string, unknown>>
}>): DeepSeekToolClient {
  const currentAuth = (): DeepSeekToolsAuth | null => resolveDeepSeekToolsAuth(options.config())

  const callEndpoint = async (
    auth: DeepSeekToolsAuth,
    path: string,
    body: string | Uint8Array,
    contentType: string,
    allowedContentTypes: readonly string[],
    maxBytes: number,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<PolicyResponse | DeepSeekToolError> => {
    try {
      const response = await options.policyFetch.request({
        url: `${auth.origin}${path}`,
        method: 'POST',
        policy: policyFor(auth.origin, path, allowedContentTypes, maxBytes),
        timeoutMs: Math.min(Math.max(Math.trunc(timeoutMs), 100), 30_000),
        ...(signal === undefined ? {} : { signal }),
        redirect: 'error',
        headers: {
          authorization: `Bearer ${auth.apiKey}`,
          'content-type': contentType
        },
        body
      })
      if (response.status < 200 || response.status >= 300) {
        return Object.freeze({
          ok: false,
          code: 'http_error',
          status: response.status,
          message: `DeepSeek 工具接口返回异常状态 (${response.status})。`
        })
      }
      return response
    } catch (error) {
      return normalizeError(error)
    }
  }

  return Object.freeze<DeepSeekToolClient>({
    isConfigured: () => currentAuth() !== null,

    async search (input, signal) {
      const auth = currentAuth()
      if (auth === null) return Object.freeze({ ok: false, code: 'not_configured', message: 'DeepSeek 工具接口未配置。' })
      const query = input.query.trim()
      if (query === '' || query.length > 10_000) {
        return Object.freeze({ ok: false, code: 'invalid_input', message: '搜索词无效。' })
      }
      const count = Math.min(Math.max(Math.trunc(input.count ?? 5), 1), 50)
      const oriQuestion = input.oriQuestion?.trim()
      const payload = JSON.stringify({
        query,
        count,
        ...(oriQuestion ? { ori_question: oriQuestion.slice(0, 10_000) } : {}),
        need_content: Boolean(input.needContent)
      })
      const response = await callEndpoint(
        auth, '/v1/tools/search', payload, 'application/json',
        JSON_OR_TEXT_TYPES, 512 * 1024, 15_000, signal
      )
      if ('ok' in response) return response
      const parsed = tryParseJson(decodeUtf8(response))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return Object.freeze({ ok: false, code: 'invalid_response', message: 'DeepSeek 搜索响应格式无效。' })
      }
      const rawResults = (parsed as Record<string, unknown>).results
      if (!Array.isArray(rawResults)) {
        return Object.freeze({ ok: false, code: 'invalid_response', message: 'DeepSeek 搜索响应缺少结果列表。' })
      }
      const results: DeepSeekSearchResultItem[] = []
      for (const item of rawResults) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
        const rec = item as Record<string, unknown>
        const url = trimmedString(rec.url)
        if (url === '') continue
        results.push(Object.freeze({
          title: trimmedString(rec.title),
          url,
          snippet: trimmedString(rec.snippet),
          summary: trimmedString(rec.summary),
          content: trimmedString(rec.content),
          rerankScore: typeof rec.rerank_score === 'number' && Number.isFinite(rec.rerank_score)
            ? rec.rerank_score
            : null
        }))
      }
      return Object.freeze({ ok: true, data: Object.freeze({ results: Object.freeze(results) }) })
    },

    async fetchPage (input, signal) {
      const auth = currentAuth()
      if (auth === null) return Object.freeze({ ok: false, code: 'not_configured', message: 'DeepSeek 工具接口未配置。' })
      const url = input.url.trim()
      try {
        const parsedUrl = new URL(url)
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') throw new TypeError()
      } catch {
        return Object.freeze({ ok: false, code: 'invalid_input', message: '网页地址无效。' })
      }
      const response = await callEndpoint(
        auth, '/v1/tools/fetch', JSON.stringify({ url }), 'application/json',
        JSON_OR_TEXT_TYPES, 512 * 1024, 20_000, signal
      )
      if ('ok' in response) return response
      const extracted = extractFetchContent(decodeUtf8(response), url)
      if (extracted === null) {
        return Object.freeze({ ok: false, code: 'invalid_response', message: 'DeepSeek 网页抓取未返回正文。' })
      }
      return Object.freeze({ ok: true, data: extracted })
    },

    async transcribeAudio (input, signal) {
      const auth = currentAuth()
      if (auth === null) return Object.freeze({ ok: false, code: 'not_configured', message: 'DeepSeek 工具接口未配置。' })
      if (input.bytes.byteLength === 0 || input.bytes.byteLength > MAX_DEEPSEEK_AUDIO_BYTES) {
        return Object.freeze({ ok: false, code: 'invalid_input', message: '音频大小超出限制（最大 8 MiB）。' })
      }
      const mimeType = input.mimeType ?? 'audio/wav'
      const multipart = buildMultipartBody('file', input.filename, mimeType, input.bytes)
      const response = await callEndpoint(
        auth, '/v1/tools/asr', multipart.body, multipart.contentType,
        JSON_OR_TEXT_TYPES, 256 * 1024, 25_000, signal
      )
      if ('ok' in response) return response
      const parsed = tryParseJson(decodeUtf8(response))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return Object.freeze({ ok: false, code: 'invalid_response', message: 'DeepSeek 语音识别响应格式无效。' })
      }
      const rec = parsed as Record<string, unknown>
      if (typeof rec.text !== 'string') {
        return Object.freeze({ ok: false, code: 'invalid_response', message: 'DeepSeek 语音识别响应缺少文本。' })
      }
      return Object.freeze({
        ok: true,
        data: Object.freeze({
          text: rec.text.trim(),
          durationMs: typeof rec.duration_ms === 'number' && Number.isFinite(rec.duration_ms)
            ? rec.duration_ms
            : null
        })
      })
    },

    async synthesizeSpeech (input, signal) {
      const auth = currentAuth()
      if (auth === null) return Object.freeze({ ok: false, code: 'not_configured', message: 'DeepSeek 工具接口未配置。' })
      const text = input.text.trim()
      if (text === '' || [...text].length > MAX_DEEPSEEK_TTS_TEXT_CHARS) {
        return Object.freeze({ ok: false, code: 'invalid_input', message: '合成文本为空或超出长度限制。' })
      }
      const voiceId: DeepSeekTtsVoice = input.voiceId === 'tide' ? 'tide' : 'stella'
      const format = input.format === 'pcm' ? 'pcm' : 'wav'
      const body = JSON.stringify({
        text,
        voice_id: voiceId,
        format,
        filter_markdown: input.filterMarkdown ?? true
      })
      if (Buffer.byteLength(body, 'utf8') > MAX_DEEPSEEK_TTS_BODY_BYTES) {
        return Object.freeze({ ok: false, code: 'invalid_input', message: '合成请求体积超出 64 KiB 限制。' })
      }
      const response = await callEndpoint(
        auth, '/v1/tools/tts', body, 'application/json',
        AUDIO_RESPONSE_TYPES, MAX_DEEPSEEK_AUDIO_BYTES, 30_000, signal
      )
      if ('ok' in response) return response
      if (response.body.byteLength === 0 || response.body.byteLength > MAX_DEEPSEEK_AUDIO_BYTES) {
        return Object.freeze({ ok: false, code: 'invalid_response', message: 'DeepSeek 语音合成返回音频无效。' })
      }
      return Object.freeze({ ok: true, data: new Uint8Array(response.body) })
    },

    async ocrDocument (input, signal) {
      const auth = currentAuth()
      if (auth === null) return Object.freeze({ ok: false, code: 'not_configured', message: 'DeepSeek 工具接口未配置。' })
      if (input.bytes.byteLength === 0 || input.bytes.byteLength > MAX_DEEPSEEK_DOCUMENT_BYTES) {
        return Object.freeze({ ok: false, code: 'invalid_input', message: '文件大小超出限制（最大 16 MiB）。' })
      }
      const mimeType = input.mimeType ?? 'application/octet-stream'
      const multipart = buildMultipartBody('file', input.filename, mimeType, input.bytes)
      const response = await callEndpoint(
        auth, '/v1/tools/ocr', multipart.body, multipart.contentType,
        JSON_OR_TEXT_TYPES, 512 * 1024, 30_000, signal
      )
      if ('ok' in response) return response
      const extracted = extractOcrText(decodeUtf8(response))
      if (extracted === null) {
        return Object.freeze({ ok: false, code: 'invalid_response', message: 'DeepSeek 文档识别未返回文本。' })
      }
      return Object.freeze({ ok: true, data: extracted })
    }
  })
}
