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
import { inspectImageDimensions } from '../image-dimensions.js'
import type { StickerRecord, StickerTagUpdate } from './sticker-store.js'

export interface StickerTagModelPort {
  readonly adapter: Pick<ModelAdapter, 'complete'>
  readonly model: () => string
  readonly reasoning?: () => ModelReasoningOptions
  readonly maxVisionImageDimension?: () => number
  readonly timeoutMs?: number
  readonly resolveBlobPath?: (record: StickerRecord) => string
  readonly onUsage?: (usage: ModelUsage | undefined, batchCount: number) => void
  readonly onError?: (error: unknown, batchCount: number) => void
}

const MAX_INLINE_BLOB_BYTES = 4 * 1_024 * 1_024
const MAX_CHUNK_INLINE_BYTES = 3 * 1_024 * 1_024
const INLINE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

interface PreparedStickerMedia {
  readonly record: StickerRecord
  readonly transport: 'data_url' | 'http_url'
  readonly payload: string
  readonly rawBytes: number
}

export interface StickerBatchTagItemResult {
  readonly stickerId: number
  readonly ok: boolean
  readonly update?: StickerTagUpdate
}

const SYSTEM_PROMPT = [
  '你是群聊表情包语义标注与合规审核器。',
  '用户会按顺序提供 1 到 8 张聊天表情包（编号从 1 开始，对应提供的图片顺序）。',
  '请对每一张表情包输出简明准确的中文语义标签，并判断其是否适合在普通熟人 QQ 群聊中发送。',
  '合规标准：明显涉政敏感、色情低俗露骨、血腥暴力、人身侮辱/仇恨或含真实个人隐私证件/地址信息时，safe 设为 false，并在 safetyReason 中简述原因；普通搞笑梗图、二次元、动物、反讽吐槽表情包均设为 safe: true。',
  '只输出严格 JSON 数组，不要输出任何额外解释或前后缀文字。数组每项格式：',
  '{"index":1,"summary":"画面简述(≤30字)","textInImage":"图中文字(无则空串)","emotions":["情绪词1","情绪词2"],"usage":"适用群聊语境(≤30字)","safe":true,"safetyReason":""}'
].join('\n')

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
  const safe = typeof rec.safe === 'boolean' ? rec.safe : false
  const safetyReason = typeof rec.safetyReason === 'string'
    ? rec.safetyReason.trim()
    : (typeof rec.safety_reason === 'string' ? rec.safety_reason.trim() : '')

  if (safe && summary === '' && textInImage === '' && emotions.length === 0) return null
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

function prepareStickerMedia (
  record: StickerRecord,
  port: StickerTagModelPort
): PreparedStickerMedia | null {
  const blobPath = port.resolveBlobPath?.(record)
  if (typeof blobPath === 'string' && blobPath !== '' && existsSync(blobPath)) {
    try {
      const stat = statSync(blobPath)
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_INLINE_BLOB_BYTES) {
        // Local blob exists but exceeds inline vision cap; do not fall back to likely-expired rkey URLs.
        return null
      }
      const bytes = readFileSync(blobPath)
      const detected = detectImageMagic(bytes)
      const mime = detected?.mimeType ?? record.mimeType
      const dims = inspectImageDimensions(bytes)
      const rawMaxDim = port.maxVisionImageDimension?.()
      const maxDim = typeof rawMaxDim === 'number' && Number.isFinite(rawMaxDim)
        ? Math.min(4_096, Math.max(512, Math.floor(rawMaxDim)))
        : 2_048
      if (dims !== null && dims.format !== 'gif' && (dims.width > maxDim || dims.height > maxDim)) {
        // Oversized static image would fail or blow vision budgets; do not fall back to expired URLs.
        return null
      }
      if (INLINE_MIME_TYPES.has(mime)) {
        return Object.freeze({
          record,
          transport: 'data_url' as const,
          payload: `data:${mime};base64,${bytes.toString('base64')}`,
          rawBytes: bytes.byteLength
        })
      }
      return null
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

function isTransientTagError (error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const rec = error as Record<string, unknown>
  const status = Number(rec.statusCode ?? rec.status)
  if (status === 429 || (Number.isFinite(status) && status >= 500)) return true
  const code = String(rec.code ?? '')
  const name = String(rec.name ?? '')
  return /rate_limit|timeout|network|unavailable|overloaded/i.test(`${code} ${name}`)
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
  const prompt = deduped.length === 1
    ? '请对这 1 张表情包（index=1）输出 JSON 数组。'
    : `请按图片顺序对这 ${deduped.length} 张表情包（index=1 到 ${deduped.length}）分别标注并输出 JSON 数组。`

  const userMessage = transport === 'data_url'
    ? Object.freeze({ role: 'user' as const, content: prompt, imageDataUrls: payloads })
    : Object.freeze({ role: 'user' as const, content: prompt, imageUrls: payloads })

  const reasoning = port.reasoning?.() ?? Object.freeze({ enabled: false })
  const baseLimit = Math.min(MODEL_TASK_POLICIES.sticker_tag.baseLimit, Math.max(512, deduped.length * 256))
  const thinkingLimit = Math.min(MODEL_TASK_POLICIES.sticker_tag.lowThinkingLimit, Math.max(1_024, deduped.length * 512))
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
  const timeoutMs = port.timeoutMs ?? 60_000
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

  for (const item of items) {
    const wouldOverflowCount = current.length >= MAX_MODEL_IMAGE_URLS
    const wouldOverflowBytes = current.length > 0 && (currentBytes + item.rawBytes > MAX_CHUNK_INLINE_BYTES)
    const transportMismatch = current.length > 0 && current[0]!.transport !== item.transport
    if (wouldOverflowCount || wouldOverflowBytes || transportMismatch) {
      chunks.push(current)
      current = []
      currentBytes = 0
    }
    current.push(item)
    currentBytes += item.rawBytes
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
    const media = prepareStickerMedia(record, port)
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
      // Stop early on rate-limit/5xx/timeout outages to avoid a 9x single-item retry storm.
      for (const item of chunk) {
        allResults.push(Object.freeze({ stickerId: item.record.id, ok: false }))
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
        allResults.push(Object.freeze({ stickerId: item.record.id, ok: false }))
        if (single.kind === 'transient') break
      }
    }
  }
  return Object.freeze(allResults)
}
