const MAX_JSON_CARD_BYTES = 32 * 1024
const MAX_FIELD_LEN = 200
const MAX_URL_LEN = 512

function isRecord (value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanText (value: unknown, maxLen = MAX_FIELD_LEN): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

function safeHttpUrl (value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > MAX_URL_LEN) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    return parsed.href
  } catch {
    return ''
  }
}

export interface ParsedJsonCard {
  readonly title: string
  readonly desc: string
  readonly url: string
  readonly app: string
}

export function parseQqJsonCard (rawData: unknown): ParsedJsonCard | null {
  let obj: unknown = rawData
  if (typeof rawData === 'string') {
    if (rawData.trim() === '' || Buffer.byteLength(rawData, 'utf8') > MAX_JSON_CARD_BYTES) return null
    try {
      obj = JSON.parse(rawData)
    } catch {
      return null
    }
  }
  if (!isRecord(obj)) return null

  const meta = isRecord(obj.meta) ? obj.meta : undefined
  const detail = meta !== undefined && isRecord(meta.detail_1) ? meta.detail_1 : undefined
  const news = meta !== undefined && isRecord(meta.news) ? meta.news : undefined
  const music = meta !== undefined && isRecord(meta.music) ? meta.music : undefined
  const video = meta !== undefined && isRecord(meta.video) ? meta.video : undefined
  const firstMeta = meta !== undefined
    ? Object.values(meta).find(isRecord)
    : undefined

  const title = cleanText(
    detail?.desc ?? news?.title ?? music?.title ?? video?.title ?? firstMeta?.title ?? obj.prompt
  )
  const desc = cleanText(
    news?.desc ?? music?.desc ?? video?.desc ?? detail?.title ?? firstMeta?.desc ?? ''
  )
  const url = safeHttpUrl(
    detail?.qqdocurl ?? detail?.url ?? news?.jumpUrl ?? music?.jumpUrl ?? video?.jumpUrl ??
    firstMeta?.qqdocurl ?? firstMeta?.jumpUrl ?? firstMeta?.url
  )
  const app = cleanText(obj.app ?? '', 64)

  if (title === '' && desc === '' && url === '') return null
  return Object.freeze({
    title,
    desc: desc === title ? '' : desc,
    url,
    app
  })
}

export function formatJsonCardSummary (rawData: unknown): string | null {
  const parsed = parseQqJsonCard(rawData)
  if (parsed === null) return null
  const parts = [parsed.title, parsed.desc, parsed.url].filter(Boolean)
  if (parts.length === 0) return null
  return `[分享卡片: ${parts.join(' | ')}]`
}
