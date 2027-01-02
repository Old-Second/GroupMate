export interface ReportMessage {
  readonly userId: string
  readonly speakerName: string
  readonly text: string
  readonly timestampMs: number
}

export interface ReportSpeakerStat {
  readonly userId: string
  readonly name: string
  readonly count: number
  readonly chars: number
  readonly sharePercent: number
}

export interface ReportKeywordStat {
  readonly word: string
  readonly count: number
}

export interface GroupReportStats {
  readonly day: string
  readonly totalMessages: number
  readonly totalChars: number
  readonly activeUsers: number
  readonly avgChars: number
  readonly hourlyCounts: readonly number[]
  readonly peakHour: number
  readonly peakHourCount: number
  readonly nightOwlCount: number
  readonly topSpeakers: readonly ReportSpeakerStat[]
  readonly topKeywords: readonly ReportKeywordStat[]
}

import {
  clipCodePoints,
  isPlaceholderSpeakerName,
  isQqClientFallbackText,
  looksLikeRawJsonCardPayload,
  normalizeQqClientFallbackText
} from '../common-text-helpers.js'

const BEIJING_OFFSET_MS = 8 * 3_600_000
const DAY_MS = 86_400_000
const SINGLE_CJK_STOP_CHARS = new Set([
  ...'的了是我你他她它在有就不也都很好这那和与或但而去吃打真还把被给让向从到对比跟用想要会能可说看听做来走大小多少没太最再又才刚已正只挺蛮嘛吧呢啊呀哦嗯哈啦咯哇吗么啥哪谁几个次下上里中外前后着过得地之并且虽因所如若则却倒偏竟更别连哇噢呃唉喂靠草操捏呗呐哩咧喔往叫使同非莫勿未否每各某本该此其怎一二三四五六七八九十百千万亿两半全整件条张支位名些点种样类群新老旧坏长短高低快慢寡买卖家玩聊配写读发收开关拿放找问答帮笑哭睡坐站跑喝穿带回出进起掉换改加减算变当住等送借贵'
])
const ZH_WORD_SEGMENTER: Intl.Segmenter | null = typeof Intl?.Segmenter === 'function'
  ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
  : null
const STOPWORDS = new Set([
  '的', '了', '是', '我', '你', '他', '她', '它', '们', '在', '有', '就', '不', '也', '都', '很', '这', '那',
  '和', '与', '或', '但', '而', '如果', '因为', '所以', '还是', '不是', '没有', '什么', '怎么', '为什么',
  '一个', '一下', '这个', '那个', '可以', '觉得', '感觉', '今天', '明天', '昨天', '现在', '已经', '真的',
  '确实', '哈哈', '哈哈哈', '哈哈哈哈', '呵呵', '嘿嘿', '哦哦', '嗯嗯', '啊啊', '好好', '好的', '行吧',
  '就是', '然后', '或者', '不过', '虽然', '但是', '应该', '可能', '大概', '其实', '反正', '直接', '出来',
  '进去', '起来', '下去', '上去', '这么', '那么', '有点', '一点', '一些', '一样', '一直', '一起', '不会',
  '不能', '不要', '不用', '知道', '看到', '时候', '问题', '东西', '事情', '地方', '大家', '我们', '你们',
  '他们', '自己', '这样', '那样', '还有', '还是', '是不是', '有没有',
  '群友', '图片', '表情', '语音', '转发', '视频', '文件', '链接', '合并转发', '卡片', '引用',
  '都是', '也是', '只是', '那是', '这是', '而且', '比较', '非常', '特别', '基本', '估计', '好像',
  '什么时候', '我也', '你也', '他也', '我都', '你都', '我就', '你就', '死了', '好了', '一起去', '一条',
  '啥不', '不来', '那时', '这边', '那边', '这里', '那里', '哪里', '以后', '以前', '之前', '之后',
  '刚才', '刚刚', '以为', '干嘛', '干啥', '咋样', '怎么说', '差不多', '不一定', '没办法', '无所谓',
  '说实话', '说白了', '卧槽', '我靠',
  'the', 'and', 'for', 'that', 'this',
  'with', 'from', 'have', 'http', 'https', 'com', 'cn', 'www', 'img', 'png', 'jpg', 'gif', 'webp'
])

export function beijingParts (ms: number): { readonly day: string; readonly hour: number; readonly minute: number } {
  const d = new Date(ms + BEIJING_OFFSET_MS)
  return Object.freeze({
    day: d.toISOString().slice(0, 10),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes()
  })
}

export function beijingDayString (ms: number): string {
  return beijingParts(ms).day
}

export function beijingDayBoundsMs (day: string): { readonly startMs: number; readonly endMs: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (match === null) {
    throw new RangeError(`invalid Beijing calendar day: ${day}`)
  }
  const startMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) - BEIJING_OFFSET_MS
  return Object.freeze({ startMs, endMs: startMs + DAY_MS })
}

function isValidCalendarDay (day: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (match === null) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const date = Number(match[3])
  if (year < 2020 || year > 2100 || month < 1 || month > 12 || date < 1 || date > 31) return false
  const probe = new Date(Date.UTC(year, month - 1, date))
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === date
}

export function parseReportTargetDay (rawArg: string, nowMs = Date.now()): string | null {
  const arg = rawArg.trim()
  if (arg === '' || arg === '今天' || arg === '今日') {
    return beijingDayString(nowMs)
  }
  if (arg === '昨天' || arg === '昨日') {
    return beijingDayString(nowMs - DAY_MS)
  }
  if (arg === '前天') {
    return beijingDayString(nowMs - 2 * DAY_MS)
  }
  if (isValidCalendarDay(arg)) {
    return arg
  }
  return null
}

export function filterMessagesForBeijingDay (
  day: string,
  messages: readonly ReportMessage[]
): readonly ReportMessage[] {
  return Object.freeze(messages.filter(m => beijingDayString(m.timestampMs) === day))
}

export function dedupeReportMessages (messages: readonly ReportMessage[]): readonly ReportMessage[] {
  const seenIndex = new Map<string, number>()
  const out: Array<{ userId: string; speakerName: string; text: string; timestampMs: number }> = []
  const sorted = [...messages].sort((a, b) => a.timestampMs - b.timestampMs)
  for (const msg of sorted) {
    const cleanedRaw = msg.text.replace(/\s+/gu, ' ').trim()
    if (cleanedRaw === '' || cleanedRaw.startsWith('#')) continue
    const fallbackNormalized = normalizeQqClientFallbackText(cleanedRaw)
    const cleaned = fallbackNormalized !== null ? fallbackNormalized : cleanedRaw
    if (cleaned === '') continue
    const candidateName = clipCodePoints(msg.speakerName.trim(), 24)
    // Bucket timestamp to 10s so cognition buffer vs OneBot history overlap deduplicates reliably.
    const bucket = Math.floor(msg.timestampMs / 10_000)
    const key = `${msg.userId}\u0000${bucket}\u0000${cleaned.slice(0, 64)}`
    const existingIdx = seenIndex.get(key)
    if (existingIdx !== undefined) {
      const existing = out[existingIdx]!
      if (isPlaceholderSpeakerName(existing.speakerName) && !isPlaceholderSpeakerName(candidateName)) {
        existing.speakerName = candidateName
      }
      continue
    }
    seenIndex.set(key, out.length)
    out.push({
      userId: msg.userId,
      speakerName: isPlaceholderSpeakerName(candidateName) ? '群友' : candidateName,
      text: cleaned.slice(0, 240),
      timestampMs: msg.timestampMs
    })
  }
  return Object.freeze(out.map(item => Object.freeze(item)))
}

export function extractReportKeywords (
  messages: readonly ReportMessage[],
  limit = 12
): readonly ReportKeywordStat[] {
  const freq = new Map<string, number>()
  const addTerm = (term: string): void => {
    const normalized = term.toLowerCase()
    if (STOPWORDS.has(normalized)) return
    if (/^\d+$/.test(normalized)) return
    freq.set(normalized, (freq.get(normalized) ?? 0) + 1)
  }

  for (const msg of messages) {
    if (looksLikeRawJsonCardPayload(msg.text) || isQqClientFallbackText(msg.text)) continue
    const text = msg.text.replace(/https?:\/\/\S+/gi, ' ').replace(/\[[^\]]{1,24}\]/g, ' ')
    const seenInMsg = new Set<string>()
    const recordCandidate = (term: string): void => {
      const normalized = term.toLowerCase()
      if (!seenInMsg.has(normalized)) {
        seenInMsg.add(normalized)
        addTerm(normalized)
      }
    }
    const asciiTokens = text.match(/[A-Za-z][A-Za-z0-9_+#.-]{1,20}/g) ?? []
    for (const tok of asciiTokens) {
      recordCandidate(tok)
    }
    if (ZH_WORD_SEGMENTER !== null) {
      let oovRun = ''
      const flushOov = (): void => {
        const len = [...oovRun].length
        if (len >= 2 && len <= 4) {
          recordCandidate(oovRun)
        }
        oovRun = ''
      }
      for (const seg of ZH_WORD_SEGMENTER.segment(text)) {
        if (!seg.isWordLike) {
          flushOov()
          continue
        }
        const word = seg.segment
        if (/^[\u4e00-\u9fff]$/u.test(word)) {
          if (SINGLE_CJK_STOP_CHARS.has(word)) {
            flushOov()
          } else {
            oovRun += word
          }
          continue
        }
        flushOov()
        if (/^[\u4e00-\u9fff]{2,}$/u.test(word)) {
          recordCandidate(word)
        }
      }
      flushOov()
    } else {
      const cjkRuns = text.match(/[\u4e00-\u9fff]{2,4}/gu) ?? []
      for (const run of cjkRuns) {
        recordCandidate(run)
      }
    }
  }

  const ranked = [...freq.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]))
  const kept: Array<readonly [string, number]> = []
  for (const [word, count] of ranked) {
    // Suppress redundant 2-char sub-bigrams wholly covered by a longer keyword with >= count.
    if (word.length === 2 && kept.some(([other, otherCount]) => other.length > 2 && otherCount >= count && other.includes(word))) {
      continue
    }
    kept.push([word, count])
    if (kept.length >= limit) break
  }
  return Object.freeze(
    kept.map(([word, count]) => Object.freeze({ word, count }))
  )
}

export function computeGroupReportStats (
  day: string,
  messages: readonly ReportMessage[]
): GroupReportStats {
  const dayMessages = filterMessagesForBeijingDay(day, messages)
  const hourly = new Array<number>(24).fill(0)
  const speakers = new Map<string, { name: string; count: number; chars: number }>()
  let totalChars = 0
  let textMessageCount = 0
  let nightOwlCount = 0

  for (const msg of dayMessages) {
    const isFallbackMarker = isQqClientFallbackText(msg.text)
    const chars = isFallbackMarker ? 0 : [...msg.text].length
    totalChars += chars
    if (!isFallbackMarker) textMessageCount += 1
    const { hour } = beijingParts(msg.timestampMs)
    hourly[hour] = (hourly[hour] ?? 0) + 1
    if (hour >= 0 && hour < 6) nightOwlCount += 1

    const candidateName = clipCodePoints(msg.speakerName.trim(), 24)
    const existing = speakers.get(msg.userId)
    if (existing !== undefined) {
      existing.count += 1
      existing.chars += chars
      if (!isPlaceholderSpeakerName(candidateName)) existing.name = candidateName
    } else {
      speakers.set(msg.userId, {
        name: isPlaceholderSpeakerName(candidateName) ? '群友' : candidateName,
        count: 1,
        chars
      })
    }
  }

  let peakHour = 0
  let peakHourCount = 0
  for (let h = 0; h < 24; h += 1) {
    if (hourly[h]! > peakHourCount) {
      peakHourCount = hourly[h]!
      peakHour = h
    }
  }

  const totalMessages = dayMessages.length
  const topSpeakers = Object.freeze(
    [...speakers.entries()]
      .sort((a, b) => b[1].count - a[1].count || b[1].chars - a[1].chars)
      .slice(0, 8)
      .map(([userId, stat]) => Object.freeze({
        userId,
        name: stat.name,
        count: stat.count,
        chars: stat.chars,
        sharePercent: totalMessages > 0 ? Math.round((stat.count / totalMessages) * 1000) / 10 : 0
      }))
  )

  return Object.freeze({
    day,
    totalMessages,
    totalChars,
    activeUsers: speakers.size,
    avgChars: textMessageCount > 0 ? Math.round((totalChars / textMessageCount) * 10) / 10 : 0,
    hourlyCounts: Object.freeze(hourly),
    peakHour,
    peakHourCount,
    nightOwlCount,
    topSpeakers,
    topKeywords: extractReportKeywords(dayMessages, 12)
  })
}
