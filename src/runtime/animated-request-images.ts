import type { ModelRequest } from '../agent/model/model-adapter.js'
import { RUN_RESOURCE_LIMITS } from '../agent/run/run-limits.js'
import { openImagePolicy } from '../tools/query-tool-support.js'
import {
  formatAnimatedStoryboardHint,
  type AnimatedStoryboardMeta,
  type AnimatedStoryboardRenderFn
} from './animated-storyboard.js'
import { detectImageMagic } from './stickers/sticker-ingestor.js'
import { isAnimatedImageBytes } from './stickers/sticker-perceptual-hash.js'
import type { PolicyFetch } from './tools/policy-fetch.js'

const MAX_CACHE_ENTRIES = 32
const CACHE_TTL_MS = 10 * 60 * 1_000
const FETCH_TIMEOUT_MS = 8_000
const MAX_FETCH_BYTES = 16 * 1_024 * 1_024
const DEFAULT_MAX_INLINE_BYTES = 4 * 1_024 * 1_024

type CachedEntry =
  | Readonly<{ kind: 'passthrough'; expiresAtMs: number }>
  | Readonly<{ kind: 'storyboard'; dataUrl: string; meta: AnimatedStoryboardMeta; expiresAtMs: number }>

export interface AnimatedRequestImageTransformerOptions {
  readonly policyFetch: Pick<PolicyFetch, 'request'>
  readonly renderAnimatedStoryboard: AnimatedStoryboardRenderFn
  readonly resizeImage?: (
    bytes: Uint8Array,
    mimeType: string,
    maxDimension: number,
    maxBytes?: number,
    signal?: AbortSignal
  ) => Promise<{ readonly bytes: Uint8Array; readonly mimeType: string } | null>
  readonly maxVisionImageDimension?: () => number
  readonly maxInlineBytes?: number
  readonly now?: () => number
}

function appendBoundedHint (content: string, hints: readonly string[]): string {
  if (hints.length === 0) return content
  const suffix = `\n\n[动图关键帧说明：${hints.join(' ')}]`
  const combined = `${content}${suffix}`
  return Buffer.byteLength(combined, 'utf8') <= RUN_RESOURCE_LIMITS.requestBytes ? combined : content
}

export function createAnimatedRequestImageTransformer (
  options: AnimatedRequestImageTransformerOptions
): (request: ModelRequest, signal: AbortSignal) => Promise<ModelRequest> {
  const cache = new Map<string, CachedEntry>()
  const now = options.now ?? (() => Date.now())
  const maxInlineBytes = options.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES

  const getCached = (url: string, nowMs: number): CachedEntry | undefined => {
    const hit = cache.get(url)
    if (hit === undefined) return undefined
    if (hit.expiresAtMs <= nowMs) {
      cache.delete(url)
      return undefined
    }
    cache.delete(url)
    cache.set(url, hit)
    return hit
  }

  const setCached = (url: string, entry: CachedEntry): void => {
    if (cache.has(url)) cache.delete(url)
    while (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
    cache.set(url, entry)
  }

  return async (request: ModelRequest, signal: AbortSignal): Promise<ModelRequest> => {
    const hasImageUrls = request.messages.some(
      msg => msg.role === 'user' && msg.imageUrls !== undefined && msg.imageUrls.length > 0
    )
    if (!hasImageUrls) return request

    const maxDimRaw = options.maxVisionImageDimension?.()
    const maxDimension = typeof maxDimRaw === 'number' && Number.isFinite(maxDimRaw)
      ? Math.min(4_096, Math.max(512, Math.floor(maxDimRaw)))
      : 1_280

    let changed = false
    const nextMessages = []

    for (const msg of request.messages) {
      if (msg.role !== 'user' || msg.imageUrls === undefined || msg.imageUrls.length === 0) {
        nextMessages.push(msg)
        continue
      }

      const nextImageUrls: string[] = []
      const nextImageDataUrls: string[] = [...(msg.imageDataUrls ?? [])]
      const seenDataUrls = new Set<string>(nextImageDataUrls)
      const hints: string[] = []
      let messageChanged = false

      for (let i = 0; i < msg.imageUrls.length; i += 1) {
        const url = msg.imageUrls[i]!
        if (signal.aborted) {
          nextImageUrls.push(url)
          continue
        }

        const nowMs = now()
        const cached = getCached(url, nowMs)
        if (cached !== undefined) {
          if (cached.kind === 'passthrough') {
            nextImageUrls.push(url)
          } else {
            messageChanged = true
            if (!seenDataUrls.has(cached.dataUrl)) {
              seenDataUrls.add(cached.dataUrl)
              nextImageDataUrls.push(cached.dataUrl)
            }
            hints.push(formatAnimatedStoryboardHint(cached.meta, `第 ${i + 1} 张图`))
          }
          continue
        }

        let resp: Awaited<ReturnType<PolicyFetch['request']>>
        try {
          resp = await options.policyFetch.request({
            url,
            policy: { ...openImagePolicy, maxBytes: MAX_FETCH_BYTES },
            timeoutMs: FETCH_TIMEOUT_MS,
            signal
          })
        } catch {
          // Fail open on transient network or policy error without poisoning cache.
          nextImageUrls.push(url)
          continue
        }

        if (resp.status < 200 || resp.status >= 300 || resp.body.byteLength === 0) {
          nextImageUrls.push(url)
          continue
        }

        const detected = detectImageMagic(resp.body)
        const mime = detected?.mimeType ?? resp.contentType
        if (!isAnimatedImageBytes(resp.body, mime)) {
          setCached(url, Object.freeze({ kind: 'passthrough' as const, expiresAtMs: now() + CACHE_TTL_MS }))
          nextImageUrls.push(url)
          continue
        }

        const sb = await options.renderAnimatedStoryboard(
          resp.body,
          mime,
          { maxDimension, maxBytes: maxInlineBytes },
          signal
        ).catch(() => null)

        if (sb !== null && sb.bytes.byteLength > 0 && sb.bytes.byteLength <= maxInlineBytes) {
          const dataUrl = `data:image/jpeg;base64,${Buffer.from(sb.bytes).toString('base64')}`
          setCached(url, Object.freeze({
            kind: 'storyboard' as const,
            dataUrl,
            meta: sb.meta,
            expiresAtMs: now() + CACHE_TTL_MS
          }))
          messageChanged = true
          if (!seenDataUrls.has(dataUrl)) {
            seenDataUrls.add(dataUrl)
            nextImageDataUrls.push(dataUrl)
          }
          hints.push(formatAnimatedStoryboardHint(sb.meta, `第 ${i + 1} 张图`))
          continue
        }

        // Last-resort fallback for oversized animated images if ImageDecoder storyboard failed.
        if (resp.body.byteLength > maxInlineBytes && options.resizeImage !== undefined) {
          const resized = await options.resizeImage(resp.body, mime, maxDimension, maxInlineBytes, signal)
            .catch(() => null)
          if (resized !== null && resized.bytes.byteLength > 0 && resized.bytes.byteLength <= maxInlineBytes) {
            const dataUrl = `data:${resized.mimeType};base64,${Buffer.from(resized.bytes).toString('base64')}`
            messageChanged = true
            if (!seenDataUrls.has(dataUrl)) {
              seenDataUrls.add(dataUrl)
              nextImageDataUrls.push(dataUrl)
            }
            continue
          }
        }

        nextImageUrls.push(url)
      }

      if (!messageChanged) {
        nextMessages.push(msg)
        continue
      }
      changed = true
      nextMessages.push(Object.freeze({
        role: 'user' as const,
        content: appendBoundedHint(msg.content, hints),
        ...(nextImageUrls.length > 0 ? { imageUrls: Object.freeze(nextImageUrls) } : {}),
        ...(nextImageDataUrls.length > 0 ? { imageDataUrls: Object.freeze(nextImageDataUrls) } : {})
      }))
    }

    if (!changed) return request
    return Object.freeze({
      ...request,
      messages: Object.freeze(nextMessages)
    })
  }
}
