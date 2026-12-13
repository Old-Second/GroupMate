import { CULTURE_LABELS, cultureKindV1, type CultureKindV1 } from '../agent/contracts/CultureRecord.js'
import { memoryCredentialRejectionReasonV1 } from '../agent/memory/memory-candidate-pipeline.js'
import type { MemoryKindV1 } from '../agent/memory/memory-domain.js'
import { admittedGroupText } from './group-memory-admission.js'

export const CANDIDATE_DEFAULTS = Object.freeze({ evidenceSources: 4, minimumConfidence: 0.6 })

export interface ObservedMessage {
  readonly messageId: string
  readonly userId: string
  readonly nickname: string | null
  readonly groupCard: string | null
  readonly groupTitle: string | null
  readonly role: 'owner' | 'admin' | 'member' | 'unknown'
  readonly text: string
  readonly observedAtMs: number
}

type Category = '规则' | '共同偏好' | '群体事实' | '主题偏好' | '语言约定' | '梗说明'
const CATEGORY_KINDS: Readonly<Record<Category, MemoryKindV1>> = Object.freeze({
  规则: 'group_rule', 共同偏好: 'group_culture', 群体事实: 'other',
  主题偏好: 'group_culture', 语言约定: 'group_culture', 梗说明: 'group_culture'
})
const CULTURE_CATEGORIES: Readonly<Partial<Record<Category, CultureKindV1>>> = Object.freeze({
  主题偏好: 'topic_preference', 语言约定: 'language_convention', 梗说明: 'meme_description'
})
const QQ_ID = /^[1-9][0-9]{4,19}$/u
const MESSAGE_ID = /^[\x21-\x7e]{1,128}$/u
// Temporary arrangements, questions and jokes are never stable group facts.
const TRANSIENT = /(?:今天|今晚|明天|明晚|昨天|刚才|刚刚|待会|一会儿|本周|这周|下周|这次|临时|暂时|开玩笑|哈哈|[?？])/u

export const factKey = (text: string): string => text.trim().replace(/[。.!！]+$/u, '')

function boundedIdentity (value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const text = [...String(value).normalize('NFC').replace(/[\r\n]+/gu, ' ').trim()].slice(0, 64).join('')
  return text === '' ? null : text
}

function groupRole (value: unknown): ObservedMessage['role'] {
  return value === 'owner' || value === 'admin' || value === 'member' ? value : 'unknown'
}

function plainText (event: Record<string, any>): string | null {
  if (event.source !== undefined && event.source !== null) return null
  const segments: unknown = event.message
  if (Array.isArray(segments)) {
    if (segments.length === 0 || segments.length > 16) return null
    let text = ''
    for (const segment of segments) {
      if (segment === null || typeof segment !== 'object' || segment.type !== 'text') return null
      const value = segment.text ?? segment.data?.text
      if (typeof value !== 'string') return null
      text += value
    }
    return text
  }
  return typeof event.msg === 'string' ? event.msg : null
}

/** The cheap synchronous admission keeps quoted, media, command and credential messages out of memory. */
export function eligibleMessage (event: unknown, limits: { messageCodePoints: number, messageUtf8Bytes: number },
  observedAtMs: number): (ObservedMessage & { accountId: string, groupId: string, groupName: string | null }) | 'identity' | null {
  if (event === null || typeof event !== 'object') return null
  const value = event as Record<string, any>
  if (value.isGroup !== true) return null
  const accountId = String(value.self_id ?? value.bot?.uin ?? '')
  const groupId = String(value.group_id ?? '')
  const userId = String(value.sender?.user_id ?? value.user_id ?? '')
  const messageId = String(value.message_id ?? '')
  if (!QQ_ID.test(accountId) || !QQ_ID.test(groupId) || !QQ_ID.test(userId) || !MESSAGE_ID.test(messageId)) return 'identity'
  if (userId === accountId) return null
  const raw = plainText(value)
  if (raw === null) return null
  const text = raw.normalize('NFC').replace(/\r\n?/gu, '\n').trim()
  if (text === '' || text.startsWith('#') || [...text].length < 2 ||
    [...text].length > limits.messageCodePoints || Buffer.byteLength(text) > limits.messageUtf8Bytes ||
    memoryCredentialRejectionReasonV1(text) !== null) return null
  const sender = value.sender !== null && typeof value.sender === 'object' ? value.sender : {}
  return Object.freeze({ accountId, groupId,
    groupName: boundedIdentity(value.group?.name ?? value.group_name),
    messageId, userId, nickname: boundedIdentity(sender.nickname), groupCard: boundedIdentity(sender.card),
    groupTitle: boundedIdentity(sender.title ?? sender.special_title), role: groupRole(sender.role),
    text, observedAtMs })
}

function bigrams (text: string): readonly string[] {
  const letters = [...text.replace(/^(?:本群|我们群|群内|全群)/u, '')].filter(point => /[\p{L}\p{N}]/u.test(point))
  const result = new Set<string>()
  for (let index = 0; index + 1 < letters.length; index += 1) result.add(`${letters[index]}${letters[index + 1]}`)
  return [...result]
}

/** Cited messages that share wording with the candidate; a model cannot cite unrelated evidence. */
function supporting (text: string, evidence: readonly ObservedMessage[]): readonly ObservedMessage[] {
  const pairs = bigrams(text.replace(/^本群(?:主题偏好|语言约定|梗说明)：/u, ''))
  if (pairs.length === 0) return []
  return evidence.filter(message => pairs.filter(pair => message.text.includes(pair)).length >= Math.min(2, pairs.length))
}

function similarity (left: string, right: string): number {
  const a = new Set(bigrams(left))
  const b = new Set(bigrams(right))
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const pair of a) if (b.has(pair)) shared += 1
  return shared / Math.min(a.size, b.size)
}

export interface ParsedCandidate {
  readonly kind: MemoryKindV1
  readonly text: string
  readonly confidence: number
  readonly evidence: readonly ObservedMessage[]
}

/**
 * Validates one model suggestion with the same text rules as administrator
 * commands. The model only proposes. A separate approval is required for recall.
 */
export function parseGroupMemoryLearningCandidateV1 (value: unknown,
  messages: readonly ObservedMessage[], limits: { evidenceSources: number, minimumConfidence: number } = CANDIDATE_DEFAULTS): ParsedCandidate | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  const category = input.category as Category
  if (typeof category !== 'string' || !Object.hasOwn(CATEGORY_KINDS, category) ||
    typeof input.text !== 'string' || typeof input.confidence !== 'number' ||
    !Number.isFinite(input.confidence) || input.confidence < limits.minimumConfidence ||
    input.confidence > 1 || !Array.isArray(input.evidence) || input.evidence.length === 0 ||
    input.evidence.length > limits.evidenceSources) return null
  const ids = new Set<string>()
  for (const item of input.evidence) {
    if (typeof item !== 'string' || !/^m[1-9][0-9]{0,2}$/u.test(item)) return null
    ids.add(item)
  }
  const evidence = [...ids].map(id => messages[Number(id.slice(1)) - 1])
  if (evidence.some(message => message === undefined)) return null
  const cited = evidence as ObservedMessage[]
  let text: string
  try {
    const body = admittedGroupText(input.text)
    if (body === null || TRANSIENT.test(body) || cultureKindV1(body) !== null) return null
    const culture = CULTURE_CATEGORIES[category]
    if (culture !== undefined) {
      // Same shape as `#群文化 提议`; group rules are never filed as culture.
      if (/^(?:本群|我们群|群内|全群)(?:禁止|不允许|要求)/u.test(body)) return null
      const wrapped = admittedGroupText(`本群${CULTURE_LABELS[culture]}：${body}`)
      if (wrapped === null) return null
      text = wrapped
    } else text = body
  } catch { return null }
  const support = supporting(text, cited)
  // A single member's opinion is not a group fact unless an administrator announces it for the group.
  if (new Set(support.map(message => message.userId)).size < 2 &&
    !support.some(message => message.role === 'owner' || message.role === 'admin')) return null
  return Object.freeze({ kind: CATEGORY_KINDS[category], text, confidence: input.confidence,
    evidence: Object.freeze([...support].sort((left, right) => left.observedAtMs - right.observedAtMs)) })
}

export function relatedGroupFacts<T extends { kind: string, text: string }> (
  heads: readonly T[], candidate: Pick<ParsedCandidate, 'kind' | 'text'>
): readonly T[] {
  const subtype = cultureKindV1(candidate.text)
  return heads.filter(row => row.kind === candidate.kind && (subtype !== null
    ? cultureKindV1(row.text) === subtype : similarity(row.text, candidate.text) >= 0.5)).slice(0, 4)
}
