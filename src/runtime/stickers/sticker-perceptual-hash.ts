export const DHASH_WIDTH = 17
export const DHASH_HEIGHT = 16
export const DEFAULT_MAX_DHASH_DISTANCE = 10
export const MAX_ASPECT_RATIO_DRIFT = 1.08
export const MIN_USABLE_POPCOUNT = 12
export const MAX_USABLE_POPCOUNT = 244

export interface StickerImageFingerprint {
  readonly dhash: string // 64 lowercase hex chars (256-bit 16x16 horizontal dHash), or '' if skipped/animated
  readonly width: number
  readonly height: number
  readonly isAnimated: boolean
}

export type StickerFingerprintFn = (
  bytes: Uint8Array,
  mimeType: string,
  signal?: AbortSignal
) => Promise<StickerImageFingerprint | null>

const DHASH_HEX_PATTERN = /^[0-9a-f]{64}$/u
const NIBBLE_POPCOUNT = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4] as const

function readUInt32LE (bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! |
    (bytes[offset + 1]! << 8) |
    (bytes[offset + 2]! << 16) |
    (bytes[offset + 3]! << 24)
  ) >>> 0
}

function readUInt32BE (bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) >>> 0) +
    (bytes[offset + 1]! << 16) +
    (bytes[offset + 2]! << 8) +
    bytes[offset + 3]!
  )
}

function asciiAt (bytes: Uint8Array, offset: number, length: number): string {
  let out = ''
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(bytes[offset + i]!)
  }
  return out
}

function skipGifSubBlocks (bytes: Uint8Array, startPos: number): number {
  let pos = startPos
  while (pos < bytes.byteLength) {
    const blockSize = bytes[pos]!
    pos += 1
    if (blockSize === 0) return pos
    pos += blockSize
    if (pos > bytes.byteLength) return bytes.byteLength
  }
  return bytes.byteLength
}

function isAnimatedGif (bytes: Uint8Array): boolean {
  if (bytes.byteLength < 14) return false
  const header = asciiAt(bytes, 0, 6)
  if (header !== 'GIF87a' && header !== 'GIF89a') return false

  const packed = bytes[10]!
  const hasGct = (packed & 0x80) !== 0
  const gctSize = hasGct ? 3 * (1 << ((packed & 0x07) + 1)) : 0
  let pos = 13 + gctSize
  let frames = 0

  while (pos < bytes.byteLength) {
    const prevPos = pos
    const introducer = bytes[pos]!
    pos += 1
    if (introducer === 0x3b) {
      return false
    }
    if (introducer === 0x21) {
      // Extension block: label byte followed by sub-blocks
      if (pos >= bytes.byteLength) return false
      pos += 1
      pos = skipGifSubBlocks(bytes, pos)
    } else if (introducer === 0x2c) {
      frames += 1
      if (frames >= 2) return true
      if (pos + 9 > bytes.byteLength) return false
      const imgPacked = bytes[pos + 8]!
      pos += 9
      if ((imgPacked & 0x80) !== 0) {
        const lctSize = 3 * (1 << ((imgPacked & 0x07) + 1))
        pos += lctSize
      }
      if (pos >= bytes.byteLength) return false
      // LZW minimum code size byte followed by image data sub-blocks
      pos += 1
      pos = skipGifSubBlocks(bytes, pos)
    } else {
      return false
    }
    if (pos <= prevPos) return false
  }
  return false
}

function isAnimatedWebp (bytes: Uint8Array): boolean {
  if (bytes.byteLength < 21) return false
  if (asciiAt(bytes, 0, 4) !== 'RIFF' || asciiAt(bytes, 8, 4) !== 'WEBP') return false
  let pos = 12
  while (pos + 8 <= bytes.byteLength) {
    const chunkType = asciiAt(bytes, pos, 4)
    const chunkSize = readUInt32LE(bytes, pos + 4)
    const dataOffset = pos + 8
    if (chunkType === 'VP8X' && dataOffset < bytes.byteLength) {
      if ((bytes[dataOffset]! & 0x02) !== 0) return true
    } else if (chunkType === 'ANIM') {
      return true
    }
    const nextPos = dataOffset + chunkSize + (chunkSize & 1)
    if (nextPos <= pos || nextPos > bytes.byteLength) break
    pos = nextPos
  }
  return false
}

function isAnimatedPng (bytes: Uint8Array): boolean {
  if (bytes.byteLength < 24) return false
  if (
    bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d || bytes[5] !== 0x0a || bytes[6] !== 0x1a || bytes[7] !== 0x0a
  ) {
    return false
  }
  let pos = 8
  while (pos + 12 <= bytes.byteLength) {
    const length = readUInt32BE(bytes, pos)
    const chunkType = asciiAt(bytes, pos + 4, 4)
    if (chunkType === 'acTL') return true
    if (chunkType === 'IDAT' || chunkType === 'IEND') return false
    const nextPos = pos + 12 + length
    if (nextPos <= pos || nextPos > bytes.byteLength) break
    pos = nextPos
  }
  return false
}

/**
 * Pure-JS binary container inspection to detect multi-frame animated GIF, WebP,
 * and APNG payloads without launching Chromium.
 */
export function isAnimatedImageBytes (bytes: Uint8Array, mimeType: string): boolean {
  const mime = mimeType.toLowerCase()
  if (mime === 'image/jpeg' || mime === 'image/jpg') return false
  if (bytes.byteLength >= 6 && (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46)) {
    return isAnimatedGif(bytes)
  }
  if (bytes.byteLength >= 12 && asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 4) === 'WEBP') {
    return isAnimatedWebp(bytes)
  }
  if (bytes.byteLength >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return isAnimatedPng(bytes)
  }
  return false
}

/**
 * Computes a 256-bit (16x16 horizontal gradient) dHash from a 17x16 RGBA buffer.
 * Encoded as 64 lowercase hexadecimal characters (MSB-first per byte).
 */
export function computeDHash256FromRgba (
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number
): string | null {
  if (width !== DHASH_WIDTH || height !== DHASH_HEIGHT) return null
  if (rgba.length < DHASH_WIDTH * DHASH_HEIGHT * 4) return null

  const lum = new Uint8Array(DHASH_WIDTH * DHASH_HEIGHT)
  for (let i = 0; i < DHASH_WIDTH * DHASH_HEIGHT; i += 1) {
    const base = i * 4
    const r = rgba[base]!
    const g = rgba[base + 1]!
    const b = rgba[base + 2]!
    lum[i] = (r * 77 + g * 150 + b * 29) >> 8
  }

  let hex = ''
  let byteVal = 0
  let bitPos = 0
  for (let y = 0; y < DHASH_HEIGHT; y += 1) {
    const rowOffset = y * DHASH_WIDTH
    for (let x = 0; x < DHASH_WIDTH - 1; x += 1) {
      const bit = lum[rowOffset + x]! > lum[rowOffset + x + 1]! ? 1 : 0
      byteVal = (byteVal << 1) | bit
      bitPos += 1
      if (bitPos === 8) {
        hex += byteVal.toString(16).padStart(2, '0')
        byteVal = 0
        bitPos = 0
      }
    }
  }
  return hex
}

export function dhashPopcount256 (hash: string): number {
  if (!DHASH_HEX_PATTERN.test(hash)) return -1
  let total = 0
  for (let i = 0; i < 64; i += 1) {
    total += NIBBLE_POPCOUNT[Number.parseInt(hash[i]!, 16)]!
  }
  return total
}

export function isUsableDHash256 (hash: string): boolean {
  const count = dhashPopcount256(hash)
  return count >= MIN_USABLE_POPCOUNT && count <= MAX_USABLE_POPCOUNT
}

export function hammingDistanceHex256 (a: string, b: string): number {
  if (!DHASH_HEX_PATTERN.test(a) || !DHASH_HEX_PATTERN.test(b)) return 256
  let distance = 0
  for (let i = 0; i < 64; i += 1) {
    const x = Number.parseInt(a[i]!, 16) ^ Number.parseInt(b[i]!, 16)
    distance += NIBBLE_POPCOUNT[x]!
  }
  return distance
}

export function arePerceptuallyDuplicate (
  a: { readonly dhash: string; readonly width: number; readonly height: number; readonly isAnimated?: boolean },
  b: { readonly dhash: string; readonly width: number; readonly height: number; readonly isAnimated?: boolean },
  maxDistance = DEFAULT_MAX_DHASH_DISTANCE
): boolean {
  if (a.isAnimated === true || b.isAnimated === true) return false
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false
  if (!isUsableDHash256(a.dhash) || !isUsableDHash256(b.dhash)) return false
  const r1 = a.width / a.height
  const r2 = b.width / b.height
  const drift = Math.max(r1 / r2, r2 / r1)
  if (drift > MAX_ASPECT_RATIO_DRIFT) return false
  return hammingDistanceHex256(a.dhash, b.dhash) <= maxDistance
}
