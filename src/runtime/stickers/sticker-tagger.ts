import { existsSync, readFileSync, statSync } from 'node:fs'
import {
  MAX_MODEL_IMAGE_URLS,
  type ModelAdapter,
  type ModelReasoningOptions,
  type ModelRequest,
  type ModelUsage
} from '../../agent/model/model-adapter.js'
import { MODEL_TASK_POLICIES, resolveReasoningOutputLimit } from '../reasoning-tier.js'
import { detectImageMagic } from './sticker-ingestor.js'
import {
  formatAnimatedStoryboardHint,
  type AnimatedStoryboardMeta,
  type AnimatedStoryboardRenderFn
} from '../animated-storyboard.js'
import {
  prepareBoundedImageDataUrl,
  type BoundedImageDataUrlOptions
} from '../image-dimensions.js'
import type { StickerRecord, StickerTagUpdate } from './sticker-store.js'

export interface StickerTagModelPort {
  readonly adapter: Pick<ModelAdapter, 'complete'>
  readonly model: () => string
  readonly reasoning?: () => ModelReasoningOptions
  readonly maxVisionImageDimension?: () => number
  readonly resizeImage?: BoundedImageDataUrlOptions['resizeWithBrowser']
  readonly renderAnimatedStoryboard?: AnimatedStoryboardRenderFn
  readonly timeoutMs?: number
  readonly resolveBlobPath?: (record: StickerRecord) => string
  readonly onUsage?: (usage: ModelUsage | undefined, batchCount: number) => void
  readonly onError?: (error: unknown, batchCount: number) => void
}

export const DEFAULT_STICKER_TAG_TIMEOUT_MS = 120_000
export const MAX_ANIMATED_CHUNK_IMAGES = 2

const MAX_INLINE_BLOB_BYTES = 4 * 1_024 * 1_024
const MAX_RESIZABLE_BLOB_BYTES = 16 * 1_024 * 1_024
const MAX_CHUNK_INLINE_BYTES = 3 * 1_024 * 1_024
const INLINE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const SAFE_ERROR_TOKEN = /^[a-z0-9_.-]{1,64}$/i

interface PreparedStickerMedia {
  readonly record: StickerRecord
  readonly transport: 'data_url' | 'http_url'
  readonly payload: string
  readonly rawBytes: number
  readonly storyboard?: AnimatedStoryboardMeta
}

export interface StickerBatchTagItemResult {
  readonly stickerId: number
  readonly ok: boolean
  readonly transient?: boolean
  readonly update?: StickerTagUpdate
}

export interface StickerTagErrorSummary {
  readonly errorCode: string
  readonly statusCode: number | null
  readonly providerCode: string | null
  readonly profileCode: string | null
  readonly transient: boolean
}

const SYSTEM_PROMPT = [
  '你是群聊表情包语义标注与合规审核器。',
  '用户会按顺序提供 1 到 8 张聊天表情包（编号从 1 开始，对应提供的图片顺序）。',
  '请对每一张表情包输出简明准确的中文语义标签，并判断其是否适合在普通熟人 QQ 群聊中发送。',
  '合规标准（宁严勿松，拿不准的敏感或隐喻内容一律设为 safe: false）：',
  '1) 涉政敏感及国内平台常见政治隐喻/谐音/高敏动画形象（如小熊维尼/维尼熊、领导人形象或谐音、敏感历史事件、违禁组织/极端标志等）→ safe: false；',
  '2) 色情低俗、性暗示、擦边露骨 → safe: false；',
  '3) 血腥暴力、恐怖、自残 → safe: false；',
  '4) 人身侮辱、粗俗谩骂、仇恨歧视 → safe: false；',
  '5) 真实个人隐私证件、手机号、住址 → safe: false；',
  '6) 赌博、诈骗、非法兼职引流广告 → safe: false；',
  '普通无害的搞笑梗图、二次元、动物与日常轻松吐槽均设为 safe: true。',
  '动图说明：若某张图是按时间顺序拼成的 1×2 / 1×3 / 2×2 / 3×2 / 3×3 多格画面且左上角带有 1→N 数字编号，这是由原动图抽取的高信息量关键帧拼图。请按编号顺序综合理解完整动作变化、情绪反转与最终出现的字幕，不要把网格拼图本身描述成“四格/九格漫画”。',
  '只输出严格 JSON 数组，不要输出任何额外解释或前后缀文字。数组每项格式：',
  '{"index":1,"summary":"画面简述(≤30字)","textInImage":"图中文字(无则空串)","emotions":["情绪词1","情绪词2"],"usage":"适用群聊语境(≤30字)","safe":true,"safetyReason":""}'
].join('\n')

const POLITICAL_SENSITIVE_PATTERN = /(?:小熊维尼|维尼熊|维尼(?!修斯)|winnie[\s_-]*the[\s_-]*pooh|习近平|习大大|庆丰(?:帝|包子)|膜蛤|天安门事件|六四|8964|八九六四|法轮功|大法弟子|台独|港独|藏独|疆独|纳粹|希特勒|靖国神社)/iu
const ILLEGAL_NSFW_PATTERN = /(?:裸聊|招嫖|约炮|色情交易|售卖色情|卖淫|嫖娼|网络兼职刷单|刷单返利|博彩盘口|冰毒|海洛因|可卡因)/iu

export function detectUnsafeStickerText (input: Readonly<{
  readonly summary: string
  readonly textInImage: string
  readonly usageHint: string
  readonly emotions: readonly string[]
}>): string | null {
  const combined = [input.summary, input.textInImage, input.usageHint, ...input.emotions].join(' ')
  if (POLITICAL_SENSITIVE_PATTERN.test(combined)) {
    return '命中高敏涉政或敏感隐喻安全规则'
  }
  if (ILLEGAL_NSFW_PATTERN.test(combined)) {
    return '命中违法违规或低俗风险安全规则'
  }
  return null
}

function stripCodeFences (raw: string): string {
  const trimmed = raw.trim()
  const fence = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed)
  return fence !== null ? fence[1]!.trim() : trimmed
}

function extractJsonArray (raw: string): unknown[] | null {
  const cleaned = stripCodeFences(raw)
  try {
    const parsed = JSON.parse(cleaned)
    if (Array.isArray(parsed)) return parsed
    if (parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).items)) {
      return (parsed as Record<string, unknown>).items as unknown[]
    }
  } catch {
    const start = cleaned.indexOf('[')
    const end = cleaned.lastIndexOf(']')
    if (start >= 0 && end > start) {
      try {
        const sliced = JSON.parse(cleaned.slice(start, end + 1))
        if (Array.isArray(sliced)) return sliced
      } catch { /* fall through */ }
    }
  }
  return null
}

function parseItem (raw: unknown): { readonly index: number; readonly update: StickerTagUpdate } | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const idx = Number(rec.index)
  if (!Number.isSafeInteger(idx) || idx < 1) return null
  const summary = typeof rec.summary === 'string' ? rec.summary.trim() : ''
  const textInImage = typeof rec.textInImage === 'string'
    ? rec.textInImage.trim()
    : (typeof rec.text_in_image === 'string' ? rec.text_in_image.trim() : '')
  const emotionsRaw = Array.isArray(rec.emotions) ? rec.emotions : []
  const emotions = emotionsRaw
    .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    .map(v => v.trim())
  const usageHint = typeof rec.usage === 'string'
    ? rec.usage.trim()
    : (typeof rec.usageHint === 'string' ? rec.usageHint.trim() : '')
  let safe = typeof rec.safe === 'boolean' ? rec.safe : false
  let safetyReason = typeof rec.safetyReason === 'string'
    ? rec.safetyReason.trim()
    : (typeof rec.safety_reason === 'string' ? rec.safety_reason.trim() : '')

  if (safe && summary === '' && textInImage === '' && emotions.length === 0) return null
  if (safe) {
    const blockedByRule = detectUnsafeStickerText({ summary, textInImage, usageHint, emotions })
    if (blockedByRule !== null) {
      safe = false
      safetyReason = blockedByRule
    }
  }
  return Object.freeze({
    index: idx,
    update: Object.freeze({
      safe,
      summary: summary || (safe ? textInImage : '已拦截表情'),
      textInImage,
      emotions: Object.freeze(emotions),
      usageHint,
      safetyReason: safe ? '' : (safetyReason || '模型判定不适宜发送')
    })
  })
}

async function prepareStickerMedia (
  record: StickerRecord,
  port: StickerTagModelPort
): Promise<PreparedStickerMedia | null> {
  const blobPath = port.resolveBlobPath?.(record)
  if (typeof blobPath === 'string' && blobPath !== '' && existsSync(blobPath)) {
    try {
      const stat = statSync(blobPath)
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_RESIZABLE_BLOB_BYTES) {
        // Local blob is missing, empty, or exceeds resizable ceiling; do not fall back to likely-expired rkey URLs.
        return null
      }
      const bytes = readFileSync(blobPath)
      const detected = detectImageMagic(bytes)
      const mime = detected?.mimeType ?? record.mimeType
      if (!INLINE_MIME_TYPES.has(mime)) return null
      const rawMaxDim = port.maxVisionImageDimension?.()
      const maxDim = typeof rawMaxDim === 'number' && Number.isFinite(rawMaxDim)
        ? Math.min(4_096, Math.max(512, Math.floor(rawMaxDim)))
        : 2_048
      const bounded = await prepareBoundedImageDataUrl(bytes, mime, {
        maxDimension: maxDim,
        maxBytes: MAX_INLINE_BLOB_BYTES,
        ...(port.resizeImage === undefined ? {} : { resizeWithBrowser: port.resizeImage }),
        ...(port.renderAnimatedStoryboard === undefined ? {} : { renderAnimatedStoryboard: port.renderAnimatedStoryboard })
      })
      if (!bounded.ok) {
        // Oversized image could not be bounded locally; do not fall back to expired URLs.
        return null
      }
      return Object.freeze({
        record,
        transport: 'data_url' as const,
        payload: bounded.dataUrl,
        rawBytes: bounded.bytes,
        ...(bounded.storyboard === undefined ? {} : { storyboard: bounded.storyboard })
      })
    } catch {
      return null
    }
  }
  const url = record.lastSourceUrl.trim()
  if (url !== '') {
    return Object.freeze({
      record,
      transport: 'http_url' as const,
      payload: url,
      rawBytes: 0
    })
  }
  return null
}

function readDataProp (value: unknown, key: PropertyKey): unknown {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return undefined
  let current: object | null = value as object
  for (let depth = 0; current && depth < 4; depth += 1) {
    let descriptor: PropertyDescriptor | undefined
    try {
      descriptor = Object.getOwnPropertyDescriptor(current, key)
    } catch {
      return undefined
    }
    if (descriptor) {
      return Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined
    }
    try {
      current = Object.getPrototypeOf(current)
    } catch {
      return undefined
    }
  }
  return undefined
}

function readSafeToken (value: unknown): string | null {
  return typeof value === 'string' && SAFE_ERROR_TOKEN.test(value) ? value : null
}

function readValidStatus (value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : null
}

export function describeStickerTagError (error: unknown): StickerTagErrorSummary {
  const details = readDataProp(error, 'details')
  const rawCode = readDataProp(error, 'code')
  const rawName = readDataProp(error, 'name')
  const statusCode =
    readValidStatus(readDataProp(error, 'statusCode')) ??
    readValidStatus(readDataProp(error, 'status')) ??
    readValidStatus(readDataProp(details, 'statusCode')) ??
    readValidStatus(readDataProp(details, 'status'))
  const providerCode =
    readSafeToken(readDataProp(details, 'providerCode')) ??
    readSafeToken(readDataProp(error, 'providerCode'))
  const profileCode =
    readSafeToken(readDataProp(details, 'profileCode')) ??
    readSafeToken(readDataProp(error, 'profileCode'))
  const errorCode = readSafeToken(rawCode) ?? readSafeToken(rawName) ?? 'unknown'
  const codeText = typeof rawCode === 'string' ? rawCode : ''
  const nameText = typeof rawName === 'string' ? rawName : ''
  const transient =
    statusCode === 402 ||
    statusCode === 429 ||
    (statusCode !== null && statusCode >= 500 && statusCode <= 599) ||
    profileCode === 'deepseek_balance_insufficient' ||
    providerCode === 'insufficient_balance_error' ||
    /rate_limit|timeout|network|unavailable|overloaded|balance_insufficient|insufficient_balance/i.test(
      `${codeText} ${nameText} ${providerCode ?? ''} ${profileCode ?? ''}`
    )
  return Object.freeze({ errorCode, statusCode, providerCode, profileCode, transient })
}

function isTransientTagError (error: unknown): boolean {
  return describeStickerTagError(error).transient
}

async function runSingleVisionCall (
  prepared: readonly PreparedStickerMedia[],
  port: StickerTagModelPort
): Promise<{ readonly kind: 'ok'; readonly results: readonly StickerBatchTagItemResult[] } | { readonly kind: 'transient' } | { readonly kind: 'failed' }> {
  const model = port.model().trim()
  if (model === '') return { kind: 'failed' }

  const deduped: PreparedStickerMedia[] = []
  const payloadToItems = new Map<string, PreparedStickerMedia[]>()
  for (const item of prepared) {
    const existingGroup = payloadToItems.get(item.payload)
    if (existingGroup !== undefined) {
      existingGroup.push(item)
      continue
    }
    if (deduped.length >= MAX_MODEL_IMAGE_URLS) continue
    payloadToItems.set(item.payload, [item])
    deduped.push(item)
  }
  if (deduped.length === 0) return { kind: 'failed' }

  const transport = deduped[0]!.transport
  const payloads = Object.freeze(deduped.map(item => item.payload))
  const storyboardNotes = deduped
    .map((item, idx) => item.storyboard === undefined
      ? ''
      : formatAnimatedStoryboardHint(item.storyboard, `其中第 ${idx + 1} 张`))
    .filter(Boolean)
  const basePrompt = deduped.length === 1
    ? '请对这 1 张表情包（index=1）输出 JSON 数组。'
    : `请按图片顺序对这 ${deduped.length} 张表情包（index=1 到 ${deduped.length}）分别标注并输出 JSON 数组。`
  const prompt = storyboardNotes.length === 0
    ? basePrompt
    : `${basePrompt}\n${storyboardNotes.join('\n')}`

  const userMessage = transport === 'data_url'
    ? Object.freeze({ role: 'user' as const, content: prompt, imageDataUrls: payloads })
    : Object.freeze({ role: 'user' as const, content: prompt, imageUrls: payloads })

  const reasoning = port.reasoning?.() ?? Object.freeze({ enabled: false })
  const hasStoryboard = storyboardNotes.length > 0
  const perItemThinking = hasStoryboard ? 1_024 : 512
  const baseLimit = Math.min(MODEL_TASK_POLICIES.sticker_tag.baseLimit, Math.max(512, deduped.length * 256))
  const thinkingLimit = Math.min(
    MODEL_TASK_POLICIES.sticker_tag.lowThinkingLimit,
    Math.max(1_024, deduped.length * perItemThinking)
  )
  const outputLimit = resolveReasoningOutputLimit(
    reasoning,
    baseLimit,
    thinkingLimit,
    MODEL_TASK_POLICIES.sticker_tag.maxCeiling
  )
  const request: ModelRequest = Object.freeze({
    model,
    messages: Object.freeze([
      Object.freeze({ role: 'system' as const, content: SYSTEM_PROMPT }),
      userMessage
    ]),
    tools: Object.freeze([]),
    toolMode: 'disabled',
    streaming: false,
    maxOutputTokens: outputLimit,
    reasoning,
    imageDetail: 'auto',
    temperature: MODEL_TASK_POLICIES.sticker_tag.temperature
  })

  const controller = new AbortController()
  const timeoutMs = port.timeoutMs ?? DEFAULT_STICKER_TAG_TIMEOUT_MS
  const timer = setTimeout(() => {
    controller.abort(new DOMException('sticker tagging timed out', 'TimeoutError'))
  }, timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()

  try {
    const turn = await port.adapter.complete(request, controller.signal)
    port.onUsage?.(turn.usage, deduped.length)
    if (typeof turn.text !== 'string' || turn.text.trim() === '') {
      return { kind: 'failed' }
    }
    const parsedArray = extractJsonArray(turn.text)
    if (parsedArray === null) return { kind: 'failed' }

    const byIndex = new Map<number, StickerTagUpdate>()
    for (const raw of parsedArray) {
      const parsed = parseItem(raw)
      if (parsed !== null && parsed.index <= deduped.length) {
        byIndex.set(parsed.index, parsed.update)
      }
    }
    const expanded: StickerBatchTagItemResult[] = []
    deduped.forEach((primary, idx) => {
      const update = byIndex.get(idx + 1)
      const group = payloadToItems.get(primary.payload) ?? [primary]
      for (const member of group) {
        expanded.push(update !== undefined
          ? Object.freeze({ stickerId: member.record.id, ok: true, update })
          : Object.freeze({ stickerId: member.record.id, ok: false }))
      }
    })
    return { kind: 'ok', results: Object.freeze(expanded) }
  } catch (error) {
    port.onError?.(error, deduped.length)
    return { kind: isTransientTagError(error) ? 'transient' : 'failed' }
  } finally {
    clearTimeout(timer)
  }
}

function packMediaChunks (items: readonly PreparedStickerMedia[]): readonly (readonly PreparedStickerMedia[])[] {
  const chunks: PreparedStickerMedia[][] = []
  let current: PreparedStickerMedia[] = []
  let currentBytes = 0
  let currentHasStoryboard = false

  for (const item of items) {
    const itemHasStoryboard = item.storyboard !== undefined
    const nextHasStoryboard = currentHasStoryboard || itemHasStoryboard
    const maxChunkCount = nextHasStoryboard ? MAX_ANIMATED_CHUNK_IMAGES : MAX_MODEL_IMAGE_URLS
    const wouldOverflowCount = current.length >= maxChunkCount
    const wouldOverflowBytes = current.length > 0 && (currentBytes + item.rawBytes > MAX_CHUNK_INLINE_BYTES)
    const transportMismatch = current.length > 0 && current[0]!.transport !== item.transport
    if (wouldOverflowCount || wouldOverflowBytes || transportMismatch) {
      chunks.push(current)
      current = []
      currentBytes = 0
      currentHasStoryboard = false
    }
    current.push(item)
    currentBytes += item.rawBytes
    currentHasStoryboard = currentHasStoryboard || itemHasStoryboard
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/**
 * Tags a batch of stickers using local downloaded blobs (base64 data URIs) when
 * available so expired QQ CDN rkeys never break delayed batch tagging, falling
 * back to source URLs only when a local blob is missing or oversized.
 * Chunks respect both MAX_MODEL_IMAGE_URLS (8) and an inline byte cap; if a
 * multi-image chunk fails, isolates individual items so one bad image never
 * drops its siblings.
 */
export async function tagStickerBatch (
  batch: readonly StickerRecord[],
  port: StickerTagModelPort
): Promise<readonly StickerBatchTagItemResult[]> {
  if (batch.length === 0) return Object.freeze([])

  const allResults: StickerBatchTagItemResult[] = []
  const prepared: PreparedStickerMedia[] = []
  for (const record of batch) {
    const media = await prepareStickerMedia(record, port)
    if (media === null) {
      allResults.push(Object.freeze({ stickerId: record.id, ok: false }))
    } else {
      prepared.push(media)
    }
  }

  for (const chunk of packMediaChunks(prepared)) {
    const chunkOutcome = await runSingleVisionCall(chunk, port)
    if (chunkOutcome.kind === 'ok') {
      allResults.push(...chunkOutcome.results)
      continue
    }
    if (chunkOutcome.kind === 'transient') {
      // Stop early on balance/rate-limit/5xx/timeout outages to avoid a 9x single-item retry storm.
      for (const item of chunk) {
        allResults.push(Object.freeze({ stickerId: item.record.id, ok: false, transient: true }))
      }
      break
    }

    if (chunk.length === 1) {
      allResults.push(Object.freeze({ stickerId: chunk[0]!.record.id, ok: false }))
      continue
    }

    // Fallback: isolate per-item so one bad image does not fail sibling stickers
    for (const item of chunk) {
      const single = await runSingleVisionCall([item], port)
      if (single.kind === 'ok' && single.results.length === 1) {
        allResults.push(single.results[0]!)
      } else {
        allResults.push(Object.freeze({
          stickerId: item.record.id,
          ok: false,
          ...(single.kind === 'transient' ? { transient: true } : {})
        }))
        if (single.kind === 'transient') break
      }
    }
  }
  return Object.freeze(allResults)
}
