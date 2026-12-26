import fs from 'node:fs'
import { pluginDirectoryName, resolvePluginPath } from './plugin-context.js'

export interface WordcloudMessageSegment {
  readonly type?: string
  readonly text?: string
}

export interface WordcloudHistoryItem {
  readonly seq?: number
  readonly time?: number
  readonly message?: readonly WordcloudMessageSegment[]
  readonly sender?: Readonly<{ user_id?: number | string }>
}

export interface WordcloudGroupPort {
  getChatHistory(seq?: number, count?: number, reverse?: boolean): Promise<readonly WordcloudHistoryItem[]>
}

export interface WordcloudEventPort {
  readonly bot: Readonly<{ pickGroup(groupId: number | string, strict?: boolean): WordcloudGroupPort }>
}

export interface WordcloudLogger {
  info?(message: string): void
  mark?(message: string): void
}

export interface JiebaPort {
  load(): void
  extract(text: string, topN: number): readonly { readonly keyword: string }[]
}

export type WordcloudRankItem = readonly [string, number]

export function isTimestampInDateRange (
  timestampSeconds: number | undefined,
  startMs: number,
  endMs: number
): boolean {
  if (!timestampSeconds) return false
  const ms = timestampSeconds * 1_000
  return ms >= startMs && ms < endMs
}

export function resolveWordcloudTimeWindow (now: Date, durationHours = 0): {
  readonly startMs: number
  readonly endMs: number
} {
  const endMs = now.getTime()
  if (durationHours > 0) {
    return {
      startMs: endMs - durationHours * 60 * 60 * 1_000,
      endMs
    }
  }
  const startOfDay = new Date(endMs)
  startOfDay.setHours(0, 0, 0, 0)
  return {
    startMs: startOfDay.getTime(),
    endMs
  }
}

export function rankWordcloudKeywords (
  chats: readonly WordcloudHistoryItem[],
  extractKeywords: (text: string, topN: number) => readonly { readonly keyword: string }[],
  stopWords: ReadonlySet<string>,
  topK = 100
): readonly WordcloudRankItem[] {
  const counts = new Map<string, number>()
  for (const chat of chats) {
    const text = (chat.message ?? [])
      .filter(segment => segment.type === 'text')
      .map(segment => `${segment.text ?? ''}`)
      .join('')
      .trim()
    if (!text) continue
    for (const entry of extractKeywords(text, 2)) {
      const keyword = entry.keyword
      if (stopWords.has(keyword)) continue
      counts.set(keyword, (counts.get(keyword) ?? 0) + 1)
    }
  }
  return [...counts.entries()]
    .filter(([, count]) => count > 2)
    .sort((left, right) => right[1] - left[1])
    .slice(0, topK)
}

const WORDCLOUD_MAX_PAGES = 150
const WORDCLOUD_MAX_MESSAGES = 5_000
const stopWordsCache = new Map<string, ReadonlySet<string>>()

async function loadStopWords (stopWordsPath: string): Promise<ReadonlySet<string>> {
  const cached = stopWordsCache.get(stopWordsPath)
  if (cached !== undefined) return cached
  const content = await fs.promises.readFile(stopWordsPath, 'utf8')
  const words = new Set(content.split(/\r?\n/).map(line => line.trim()).filter(Boolean))
  if (stopWordsCache.size >= 8) {
    const oldest = stopWordsCache.keys().next().value
    if (oldest !== undefined) stopWordsCache.delete(oldest)
  }
  stopWordsCache.set(stopWordsPath, words)
  return words
}

function wordcloudMessageKey (chat: WordcloudHistoryItem): string {
  if (chat.seq !== undefined && chat.seq !== null) return `seq:${String(chat.seq)}`
  const text = (chat.message ?? [])
    .filter(seg => seg.type === 'text')
    .map(seg => `${seg.text ?? ''}`)
    .join('')
  return `fb:${String(chat.time ?? 0)}:${String(chat.sender?.user_id ?? '')}:${text}`
}

async function fetchWordcloudHistory (
  event: WordcloudEventPort,
  groupId: number | string,
  now: Date,
  durationHours: number,
  userId?: number | string,
  options: { readonly debug?: boolean, readonly logger?: WordcloudLogger } = {}
): Promise<readonly WordcloudHistoryItem[]> {
  if (!groupId) throw new Error('no valid group id')
  const group = event.bot.pickGroup(groupId, true)
  const latestChat = await group.getChatHistory(undefined, 1)
  if (!latestChat || latestChat.length === 0) return []
  let seq = latestChat[0]?.seq
  const seen = new Set<string>()
  const chats: WordcloudHistoryItem[] = []
  for (const item of latestChat) {
    const k = wordcloudMessageKey(item)
    if (!seen.has(k)) { seen.add(k); chats.push(item) }
  }
  const { startMs, endMs } = resolveWordcloudTimeWindow(now, durationHours)
  let oldestTime = latestChat[0]?.time

  for (let pageIndex = 0; pageIndex < WORDCLOUD_MAX_PAGES && chats.length < WORDCLOUD_MAX_MESSAGES; pageIndex += 1) {
    if (seq === undefined || !isTimestampInDateRange(oldestTime, startMs, endMs)) break
    const page = await group.getChatHistory(seq, 20)
    if (!page || page.length === 0) break
    let added = 0
    for (const item of page) {
      const k = wordcloudMessageKey(item)
      if (!seen.has(k)) {
        seen.add(k)
        chats.push(item)
        added += 1
      }
      if (item.time !== undefined && (oldestTime === undefined || item.time < oldestTime)) {
        oldestTime = item.time
      }
    }
    const nextSeq = page[0]?.seq
    if (nextSeq === undefined || nextSeq === seq || (typeof nextSeq === 'number' && typeof seq === 'number' && nextSeq >= seq) || added === 0) {
      break
    }
    seq = nextSeq
    if (options.debug) {
      options.logger?.info?.(`拉取到${page.length}条聊天记录，当前已累计获取${chats.length}条聊天记录，继续拉...`)
    }
  }

  chats.sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
  let filtered = chats.filter(chat => isTimestampInDateRange(chat.time, startMs, endMs))
  if (userId !== undefined) {
    const targetUser = String(userId)
    filtered = filtered.filter(chat => String(chat.sender?.user_id ?? '') === targetUser)
  }
  return filtered
}

let jiebaLoaded = false

async function loadOptionalJieba (): Promise<JiebaPort | null> {
  try {
    const mod = await import('@node-rs/jieba')
    return (mod.default ?? mod) as unknown as JiebaPort
  } catch {
    return null
  }
}

export async function makeWordcloud (
  event: WordcloudEventPort,
  groupId: number | string,
  durationHours = 0,
  userId?: number | string,
  deps: {
    readonly render: (
      event: WordcloudEventPort,
      pluginDir: string,
      template: string,
      data: Readonly<{ list: string }>,
      options: Readonly<{ retType: 'base64' }>
    ) => Promise<unknown>
    readonly debug?: boolean
    readonly logger?: WordcloudLogger
    readonly jieba?: JiebaPort
    readonly stopWordsPath?: string
  } = { render: async () => '' }
): Promise<unknown> {
  const jieba = deps.jieba ?? await loadOptionalJieba()
  if (!jieba) {
    throw new Error('未安装node-rs/jieba，娱乐功能-词云统计不可用')
  }
  if (!jiebaLoaded) {
    jieba.load()
    jiebaLoaded = true
  }
  const chats = await fetchWordcloudHistory(event, groupId, new Date(), durationHours, userId, {
    debug: deps.debug,
    logger: deps.logger
  })
  const durationLabel = durationHours > 0 ? `${durationHours}小时` : '今日'
  deps.logger?.mark?.(`聊天记录拉取完成，获取到${durationLabel}内${chats.length}条聊天记录，准备分词中`)

  const stopWordsPath = deps.stopWordsPath ?? resolvePluginPath('utils', 'wordcloud', 'cn_stopwords.txt')
  const stopWords = await loadStopWords(stopWordsPath)
  const topK = rankWordcloudKeywords(chats, (text, topN) => jieba.extract(text, topN), stopWords, 100)
  deps.logger?.mark?.('分词统计完成，绘制词云中...')
  const list = JSON.stringify(topK)
  if (deps.debug) deps.logger?.info?.(list)
  return await deps.render(event, pluginDirectoryName, 'wordcloud/index', { list }, { retType: 'base64' })
}
