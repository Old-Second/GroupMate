import type {
  AnimatedStoryboardMeta,
  AnimatedStoryboardRenderFn
} from './animated-storyboard.js'
import { isAnimatedImageBytes } from './stickers/sticker-perceptual-hash.js'

export type SupportedImageFormat = 'png' | 'jpeg' | 'gif' | 'webp'

export interface ImageDimensions {
  readonly format: SupportedImageFormat
  readonly width: number
  readonly height: number
}

function readUInt24LE (bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)
}

function readUInt16BE (bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!
}

function readUInt16LE (bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8)
}

function readUInt32BE (bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 24) >>> 0) + (bytes[offset + 1]! << 16) + (bytes[offset + 2]! << 8) + bytes[offset + 3]!
}

/**
 * Zero-dependency binary image header parser for PNG, JPEG, GIF, and WebP.
 */
export function inspectImageDimensions (bytes: Uint8Array): ImageDimensions | null {
  if (bytes.byteLength >= 24 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    const width = readUInt32BE(bytes, 16)
    const height = readUInt32BE(bytes, 20)
    return width > 0 && height > 0 ? { format: 'png', width, height } : null
  }

  if (bytes.byteLength >= 10 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    const width = readUInt16LE(bytes, 6)
    const height = readUInt16LE(bytes, 8)
    return width > 0 && height > 0 ? { format: 'gif', width, height } : null
  }

  if (bytes.byteLength >= 25 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!)
    if (chunk === 'VP8X' && bytes.byteLength >= 30) {
      const width = readUInt24LE(bytes, 24) + 1
      const height = readUInt24LE(bytes, 27) + 1
      return width > 0 && height > 0 ? { format: 'webp', width, height } : null
    }
    if (chunk === 'VP8 ' && bytes.byteLength >= 30) {
      const width = readUInt16LE(bytes, 26) & 0x3fff
      const height = readUInt16LE(bytes, 28) & 0x3fff
      return width > 0 && height > 0 ? { format: 'webp', width, height } : null
    }
    if (chunk === 'VP8L' && bytes.byteLength >= 25 && bytes[20] === 0x2f) {
      const b1 = bytes[21]!
      const b2 = bytes[22]!
      const b3 = bytes[23]!
      const b4 = bytes[24]!
      const width = 1 + (((b2 & 0x3f) << 8) | b1)
      const height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6))
      return width > 0 && height > 0 ? { format: 'webp', width, height } : null
    }
    return null
  }

  if (bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < bytes.byteLength) {
      if (bytes[offset] !== 0xff) {
        offset += 1
        continue
      }
      while (offset + 1 < bytes.byteLength && bytes[offset + 1] === 0xff) {
        offset += 1
      }
      if (offset + 9 >= bytes.byteLength) break
      const marker = bytes[offset + 1]!
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2
        continue
      }
      if (marker === 0xd9 || marker === 0xda) break
      const length = readUInt16BE(bytes, offset + 2)
      if (length < 2 || offset + 2 + length > bytes.byteLength) break
      const isSof = (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      if (isSof && offset + 9 <= bytes.byteLength) {
        const height = readUInt16BE(bytes, offset + 5)
        const width = readUInt16BE(bytes, offset + 7)
        return width > 0 && height > 0 ? { format: 'jpeg', width, height } : null
      }
      offset += 2 + length
    }
  }

  return null
}

export interface BoundedImageDataUrlOptions {
  readonly maxDimension?: number
  readonly maxBytes?: number
  readonly resizeWithBrowser?: (bytes: Uint8Array, mimeType: string, maxDimension: number, maxBytes?: number) => Promise<{
    readonly bytes: Uint8Array
    readonly mimeType: string
  } | null>
  readonly renderAnimatedStoryboard?: AnimatedStoryboardRenderFn
}

export type BoundedImageDataUrlResult =
  | {
      readonly ok: true
      readonly dataUrl: string
      readonly bytes: number
      readonly resized: boolean
      readonly storyboard?: AnimatedStoryboardMeta
    }
  | { readonly ok: false; readonly reason: 'empty' | 'too_large' | 'too_wide_or_tall' }

export async function prepareBoundedImageDataUrl (
  inputBytes: Uint8Array,
  mimeType: string,
  options: BoundedImageDataUrlOptions = {}
): Promise<BoundedImageDataUrlResult> {
  const maxDimension = Math.min(Math.max(Math.trunc(options.maxDimension ?? 2_048), 512), 4_096)
  const maxBytes = options.maxBytes ?? 4 * 1_024 * 1_024
  if (inputBytes.byteLength === 0) return { ok: false, reason: 'empty' }

  // Prefer multi-frame high-information storyboard for ALL animated images so vision models
  // never misread a GIF/animated WebP from only its first frame (and oversized GIFs succeed).
  if (options.renderAnimatedStoryboard !== undefined && isAnimatedImageBytes(inputBytes, mimeType)) {
    const sb = await options.renderAnimatedStoryboard(inputBytes, mimeType, {
      maxDimension: Math.min(maxDimension, 1_280),
      maxBytes
    }).catch(() => null)
    if (sb !== null && sb.bytes.byteLength > 0 && sb.bytes.byteLength <= maxBytes) {
      return {
        ok: true,
        dataUrl: `data:${sb.mimeType};base64,${Buffer.from(sb.bytes).toString('base64')}`,
        bytes: sb.bytes.byteLength,
        resized: true,
        storyboard: sb.meta
      }
    }
  }

  const dims = inspectImageDimensions(inputBytes)
  const exceedsDim = dims !== null && (dims.width > maxDimension || dims.height > maxDimension)
  const exceedsBytes = inputBytes.byteLength > maxBytes

  if (!exceedsDim && !exceedsBytes) {
    return {
      ok: true,
      dataUrl: `data:${mimeType};base64,${Buffer.from(inputBytes).toString('base64')}`,
      bytes: inputBytes.byteLength,
      resized: false
    }
  }

  if (options.resizeWithBrowser !== undefined) {
    const resized = await options.resizeWithBrowser(inputBytes, mimeType, maxDimension, maxBytes)
    if (resized !== null && resized.bytes.byteLength > 0 && resized.bytes.byteLength <= maxBytes) {
      return {
        ok: true,
        dataUrl: `data:${resized.mimeType};base64,${Buffer.from(resized.bytes).toString('base64')}`,
        bytes: resized.bytes.byteLength,
        resized: true
      }
    }
  }

  if (exceedsBytes) return { ok: false, reason: 'too_large' }
  return { ok: false, reason: 'too_wide_or_tall' }
}
