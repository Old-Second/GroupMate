import type { ModelAdapter, ModelReasoningOptions, ModelRequest } from '../agent/model/model-adapter.js'
import type { ToolDefinition } from '../agent/tools/tool-definition.js'
import { PolicyFetch } from '../runtime/tools/policy-fetch.js'
import { readResourceKeys } from '../agent/tools/resource-key.js'
import { detectImageMagic } from '../runtime/stickers/sticker-ingestor.js'
import {
  formatAnimatedStoryboardHint,
  type AnimatedStoryboardRenderFn
} from '../runtime/animated-storyboard.js'
import {
  prepareBoundedImageDataUrl,
  type BoundedImageDataUrlOptions
} from '../runtime/image-dimensions.js'
import { MODEL_TASK_POLICIES, resolveTaskOutputLimit } from '../runtime/reasoning-tier.js'
import {
  clipToolTextByBytes, decodeText, fixedOriginPolicy, isToolResult, openImagePolicy, readOnlyDefinition,
  request, textResult, upstreamFailure
} from './query-tool-support.js'

export interface ImageCaptionVisionModelPort {
  readonly adapter: Pick<ModelAdapter, 'complete'>
  readonly model: () => string
  readonly reasoning?: () => ModelReasoningOptions
}

export interface ImageCaptionToolOptions {
  readonly policyFetch: PolicyFetch
  readonly apiBaseUrl: string
  readonly visionModel?: ImageCaptionVisionModelPort
  readonly resolveImageRef?: (ref: string) => string | null
  readonly maxVisionImageDimension?: number
  readonly resizeWithBrowser?: BoundedImageDataUrlOptions['resizeWithBrowser']
  readonly renderAnimatedStoryboard?: AnimatedStoryboardRenderFn
}

const MAX_VISION_INLINE_BYTES = 6 * 1_024 * 1_024
const MAX_VISION_RESIZABLE_BYTES = 16 * 1_024 * 1_024
const SUPPORTED_VISION_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

const inputSchema = {
  type: 'object',
  properties: {
    imageUrl: { type: 'string' }, userId: { type: 'string' }, question: { type: 'string' }
  },
  required: ['imageUrl', 'userId', 'question'], additionalProperties: false
} as const

function multipart (image: Uint8Array, contentType: string, boundary: string): Uint8Array {
  const prefix = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="image"\r\n` +
    `Content-Type: ${contentType}\r\n\r\n`
  )
  const suffix = Buffer.from(`\r\n--${boundary}--\r\n`)
  return Buffer.concat([prefix, Buffer.from(image), suffix])
}

export function createImageCaptionTool (options: ImageCaptionToolOptions): ToolDefinition {
  let api: ReturnType<typeof fixedOriginPolicy> | null = null
  try {
    if (options.apiBaseUrl !== '') api = fixedOriginPolicy(
      options.apiBaseUrl, ['/image-captioning', '/visual-qa'],
      ['text/plain', 'application/json'], 64 * 1024
    )
  } catch { /* An unavailable optional service must not break other tools. */ }
  return readOnlyDefinition({
    name: 'imageCaption', description: '识别公开图片内容或回答有关图片的问题（支持公开图片链接、历史图片编号如 #abc123 或用户头像）。',
    inputSchema, network: 'open_http', timeoutMs: 25_000, retrySafe: false,
    resourceKeys: input => readResourceKeys('imageCaption', input),
    execute: async (input, context) => {
      const visionModelName = options.visionModel?.model().trim() ?? ''
      const useBuiltinVision = api === null && options.visionModel !== undefined && visionModelName !== ''
      if (api === null && !useBuiltinVision) {
        return {
          status: 'failed', effect: 'none', errorCode: 'configuration_missing',
          userMessage: '图片识别服务尚未配置。', retryable: false
        }
      }
      const userId = String(input.userId ?? '').trim() || context.facts.actor.userId
      const rawImageInput = String(input.imageUrl ?? '').trim()
      const refMatch = /^(?:\[image:\s*)?#([A-Za-z0-9_-]{4,32})\]?$/i.exec(rawImageInput)
      let imageUrl: string
      if (refMatch !== null) {
        const resolved = options.resolveImageRef?.(refMatch[1]!) ?? null
        if (resolved === null || resolved.trim() === '') {
          return upstreamFailure('找不到该历史图片引用或链接已过期，请让用户重新发送图片。', false)
        }
        imageUrl = resolved.trim()
      } else {
        imageUrl = rawImageInput ||
          `https://q1.qlogo.cn/g?b=qq&s=160&nk=${encodeURIComponent(userId)}`
      }
      const question = String(input.question ?? '').trim()
      const image = await request(options.policyFetch, {
        url: imageUrl, policy: openImagePolicy, timeoutMs: 15_000, signal: context.signal
      })
      if (isToolResult(image)) return image
      if (image.status < 200 || image.status >= 300) return upstreamFailure('图片暂时无法读取。')

      if (useBuiltinVision) {
        if (image.body.byteLength === 0 || image.body.byteLength > MAX_VISION_RESIZABLE_BYTES) {
          return upstreamFailure('图片体积过大或为空，暂时无法识别。', false)
        }
        const detected = detectImageMagic(image.body)
        const mime = detected?.mimeType ?? image.contentType
        if (!SUPPORTED_VISION_MIME.has(mime)) {
          return upstreamFailure('暂不支持该图片格式的视觉识别。', false)
        }
        const bounded = await prepareBoundedImageDataUrl(image.body, mime, {
          maxDimension: options.maxVisionImageDimension ?? 2_048,
          maxBytes: MAX_VISION_INLINE_BYTES,
          ...(options.resizeWithBrowser === undefined
            ? {}
            : { resizeWithBrowser: options.resizeWithBrowser }),
          ...(options.renderAnimatedStoryboard === undefined
            ? {}
            : { renderAnimatedStoryboard: options.renderAnimatedStoryboard })
        })
        if (!bounded.ok) {
          return upstreamFailure(
            bounded.reason === 'too_wide_or_tall'
              ? '图片分辨率过高，暂时无法直接识别。'
              : '图片体积过大或为空，暂时无法识别。',
            false
          )
        }
        const dataUrl = bounded.dataUrl
        const basePrompt = question !== ''
          ? `请结合这张图片准确简洁地回答：${question}`
          : '请简明准确地描述这张图片的主要画面与图中文字。'
        const prompt = bounded.storyboard === undefined
          ? basePrompt
          : `${basePrompt}\n${formatAnimatedStoryboardHint(bounded.storyboard)}`
          const visionReasoning = options.visionModel?.reasoning?.() ?? Object.freeze({ enabled: false })
          const outputLimit = resolveTaskOutputLimit('image_caption', visionReasoning)
          const visionRequest: ModelRequest = Object.freeze({
            model: visionModelName,
            messages: Object.freeze([
              Object.freeze({
                role: 'system' as const,
                content: '你是图片内容识别助手，只客观描述图片里看得到的内容并回答问题，不要编造未出现的细节。'
              }),
              Object.freeze({
                role: 'user' as const,
                content: prompt,
                imageDataUrls: Object.freeze([dataUrl])
              })
            ]),
            tools: Object.freeze([]),
            toolMode: 'disabled',
            streaming: false,
            maxOutputTokens: outputLimit,
            reasoning: visionReasoning,
            imageDetail: 'auto',
            temperature: MODEL_TASK_POLICIES.image_caption.temperature
          })
        try {
          const turn = await options.visionModel!.adapter.complete(visionRequest, context.signal)
          const text = typeof turn.text === 'string' ? turn.text.trim() : ''
          return text === '' ? upstreamFailure('图片识别服务未返回结果。', false) : textResult(clipToolTextByBytes(text, 14_000))
        } catch {
          return upstreamFailure('图片识别服务暂时不可用。')
        }
      }

      const boundary = `groupmate-${context.callId.replace(/[^A-Za-z0-9]/g, '').slice(0, 40) || 'call'}`
      const endpoint = question === '' ? '/image-captioning' : `/visual-qa?q=${encodeURIComponent(question)}`
      const caption = await request(options.policyFetch, {
        url: `${api!.origin}${endpoint}`, policy: api!.policy, timeoutMs: 20_000,
        signal: context.signal, method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body: multipart(image.body, image.contentType || 'application/octet-stream', boundary)
      })
      if (isToolResult(caption)) return caption
      if (caption.status < 200 || caption.status >= 300) return upstreamFailure('图片识别服务暂时不可用。')
      const text = decodeText(caption).trim()
      return text === '' ? upstreamFailure('图片识别服务未返回结果。', false) : textResult(clipToolTextByBytes(text, 14_000))
    }
  })
}
