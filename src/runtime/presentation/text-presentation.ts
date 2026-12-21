import type { CitationForward } from './reply-content.js'
import type {
  OutboundPart,
  SafeTextAtom,
  TrustedButtonRequest
} from './yunzai-outbound-port.js'

export function codePointLength (value: string): number {
  return [...value].length
}

export function repairCodeFences (value: string): string {
  const count = value.split('```').length - 1
  const appendClosing = count % 2 === 1 && !value.endsWith('```')
  if (appendClosing) return `${value}\n\`\`\``
  if (count > 0 && value.endsWith('```')) return value.replace(/```$/, '\n```')
  return value
}

function filterResponseChunk (value: string): string | null {
  if (value.trim() === '' || value.trim() === '```' || value.trim() === '<EMPTY>') return null
  return value.trim().replace(/^<EMPTY>|<EMPTY>$/g, '').trim() || null
}

const PAIRED_OPEN_TO_CLOSE: Readonly<Record<string, string>> = Object.freeze({
  '(': ')',
  '（': '）',
  '[': ']',
  '【': '】',
  '《': '》',
  '「': '」',
  '"': '"',
  '“': '”'
})
const PAIRED_CLOSE_SET = new Set(Object.values(PAIRED_OPEN_TO_CLOSE))

function splitOutsideDelimiters (
  value: string,
  maximum: number,
  delimiters: ReadonlySet<string>
): readonly { readonly text: string; readonly delimiter: string }[] {
  const stack: string[] = []
  const chunks: Array<{ readonly text: string; readonly delimiter: string }> = []
  let start = 0
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!
    const expectedClose = stack.at(-1)
    if (ch === expectedClose) {
      stack.pop()
      continue
    }
    if (Object.hasOwn(PAIRED_OPEN_TO_CLOSE, ch)) {
      stack.push(PAIRED_OPEN_TO_CLOSE[ch]!)
      continue
    }
    if (PAIRED_CLOSE_SET.has(ch) && expectedClose !== undefined) continue
    if (stack.length === 0 && delimiters.has(ch)) {
      if (ch === '?' && (value[i - 1] === '?' || value[i + 1] === '?')) continue
      chunks.push(Object.freeze({ text: value.slice(start, i), delimiter: ch }))
      start = i + 1
      if (chunks.length >= maximum - 1) break
    }
  }
  chunks.push(Object.freeze({ text: value.slice(start), delimiter: '' }))
  return chunks
}

export function splitNaturalBubbles (
  value: string,
  options: Readonly<{ readonly maxParts?: number; readonly maxTotalChars?: number }> = {}
): readonly string[] {
  const trimmed = value.trim()
  const maxParts = Math.min(Math.max(Math.trunc(options.maxParts ?? 3), 1), 5)
  const maxTotalChars = options.maxTotalChars ?? 240
  const length = codePointLength(trimmed)
  if (length < 24 || length > maxTotalChars || maxParts <= 1) return Object.freeze([trimmed])
  if (trimmed.includes('```') || /https?:\/\//i.test(trimmed)) return Object.freeze([trimmed])
  if (/^\s*(?:[-*+]|\d+[.)、]|\|)/m.test(trimmed)) return Object.freeze([trimmed])

  const delimiters = new Set(['。', '！', '？', '\n'])
  const raw = splitOutsideDelimiters(trimmed, maxParts, delimiters)
  const parts: string[] = []
  for (const item of raw) {
    const suffix = item.delimiter === '？' || item.delimiter === '！' ? item.delimiter : ''
    const filtered = filterResponseChunk(`${item.text}${suffix}`)
    if (filtered !== null) parts.push(filtered)
  }
  return parts.length >= 2 ? Object.freeze(parts.slice(0, maxParts)) : Object.freeze([trimmed])
}

export function splitProactiveText (
  value: string,
  maximum: number
): readonly string[] {
  const delimiters = new Set(['。', '？', '\n'])
  const raw = splitOutsideDelimiters(value, maximum, delimiters)
  const parts: string[] = []
  for (const item of raw.slice(0, maximum)) {
    const filtered = filterResponseChunk(
      item.delimiter === '？' ? `${item.text}？` : item.text
    )
    if (filtered !== null) parts.push(filtered)
  }
  return Object.freeze(parts)
}

export function textPart (
  atoms: readonly SafeTextAtom[],
  buttons?: TrustedButtonRequest
): Extract<OutboundPart, { media: 'text' }> {
  return Object.freeze({
    media: 'text',
    atoms: Object.freeze([...atoms]),
    ...(buttons === undefined ? {} : { buttons })
  })
}

export function plainTextPart (
  text: string
): Extract<OutboundPart, { media: 'text' }> {
  return textPart(Object.freeze([{ kind: 'text', text }]))
}

export function citationForwardPart (
  citations: readonly CitationForward[]
): Extract<OutboundPart, { media: 'forward' }> {
  return Object.freeze({
    media: 'forward',
    title: '参考资料',
    nodes: Object.freeze(citations.map(citation => Object.freeze({
      kind: 'text' as const,
      text: [citation.title, citation.text, citation.sourceUrl].filter(Boolean).join('\n')
    })))
  })
}

export function reasoningForwardPart (
  text: string
): Extract<OutboundPart, { media: 'forward' }> {
  return Object.freeze({
    media: 'forward',
    title: '思考过程',
    nodes: Object.freeze([{ kind: 'text' as const, text }])
  })
}
