import { googleRequestUrl, type EmojiKitchenCombo } from './emoji-kitchen.js'

export interface GreetingSettingsState {
  initiativeChatGroups: string[]
  helloInterval: number
  helloProbability: number
}

export const GREETING_HELP_TEXT =
  '设置主动打招呼的群聊名单，群号之间以,隔开，参数之间空格隔开\n' +
  '#chatgpt打招呼+群号：立即在指定群聊发起打招呼' +
  '#chatgpt查看打招呼\n' +
  '#chatgpt删除打招呼：删除主动打招呼群聊，可指定若干个群号\n' +
  '#chatgpt设置打招呼：可指定1-3个参数，依次是更新打招呼列表、打招呼间隔时间和触发概率、更新打招呼所有配置项'

export function formatGreetingSummary (
  prefix: string,
  state: GreetingSettingsState,
  isGroup: boolean
): string {
  const groupLine = !isGroup ? '群号：' + state.initiativeChatGroups.join(', ') + '\n' : ''
  return `${prefix}\n${groupLine}间隔时间：${state.helloInterval}小时\n触发概率：${state.helloProbability}%`
}

export function applyGreetingSettingsCommand (
  msg: string,
  current: GreetingSettingsState,
  isGroup: boolean
): { readonly reply: string, readonly next?: GreetingSettingsState } {
  const groups = current.initiativeChatGroups.filter(group => group.trim() !== '')
  const state: GreetingSettingsState = {
    initiativeChatGroups: [...groups],
    helloInterval: current.helloInterval,
    helloProbability: current.helloProbability
  }
  const addReg = /^#chatgpt设置打招呼[:：]?\s?(\S+)(?:\s+(\d+))?(?:\s+(\d+))?$/
  const delReg = /^#chatgpt删除打招呼[:：\s]?(\S+)/
  const checkReg = /^#chatgpt查看打招呼$/

  if (checkReg.test(msg)) {
    if (state.initiativeChatGroups.length === 0) {
      return { reply: '当前没有需要打招呼的群聊', next: state }
    }
    return { reply: formatGreetingSummary('当前打招呼设置为：', state, isGroup), next: state }
  }

  const delMatch = msg.trim().match(delReg)
  if (delMatch) {
    const groupsToDelete = (delMatch[1] ?? '').split(/[,，]\s?/).filter(group => group.trim() !== '')
    const deletedGroups: string[] = []
    for (const element of groupsToDelete) {
      if (!/^[1-9]\d{8,9}$/.test(element)) {
        return { reply: `群号${element}不合法，请输入9-10位不以0开头的数字`, next: state }
      }
      const idx = state.initiativeChatGroups.indexOf(element)
      if (idx >= 0) {
        state.initiativeChatGroups.splice(idx, 1)
        deletedGroups.push(element)
      }
    }
    const header = deletedGroups.length === 0
      ? '没有可删除的群号，请输入正确的群号\n'
      : `已删除打招呼群号：${deletedGroups.join(', ')}\n`
    return {
      reply: header + formatGreetingSummary('当前打招呼设置为：', state, isGroup),
      next: state
    }
  }

  const addMatch = msg.match(addReg)
  if (addMatch) {
    if (addMatch[3] === undefined && addMatch[2] !== undefined) {
      if (!/^\d+$/.test(addMatch[1] ?? '') || !/^\d+$/.test(addMatch[2])) {
        return { reply: '无效的打招呼间隔或概率，请输入纯数字。' }
      }
      state.helloInterval = Math.min(Math.max(Number.parseInt(addMatch[1]!, 10), 1), 24)
      state.helloProbability = Math.min(Math.max(Number.parseInt(addMatch[2], 10), 0), 100)
      return { reply: formatGreetingSummary('已更新打招呼设置：', state, isGroup), next: state }
    }
    const rawGroups = (addMatch[1] ?? '').split(/[,，]\s?/)
    const validGroups: string[] = []
    for (const element of rawGroups) {
      if (!/^[1-9]\d{8,9}$/.test(element)) {
        return { reply: `群号${element}不合法，请输入9-10位不以0开头的数字`, next: state }
      }
      if (!state.initiativeChatGroups.includes(element)) {
        validGroups.push(element)
      }
    }
    if (validGroups.length === 0) {
      return { reply: '没有可添加的群号，请输入新的群号', next: state }
    }
    state.initiativeChatGroups = state.initiativeChatGroups.concat(validGroups)
    if (addMatch[2] !== undefined && addMatch[3] !== undefined) {
      state.helloInterval = Math.min(Math.max(Number.parseInt(addMatch[2], 10), 1), 24)
      state.helloProbability = Math.min(Math.max(Number.parseInt(addMatch[3], 10), 0), 100)
    }
    return { reply: formatGreetingSummary('已更新打招呼设置：', state, isGroup), next: state }
  }

  return {
    reply: '无效的打招呼设置，请输入正确的命令。\n可发送”#chatgpt打招呼帮助“获取打招呼指北。',
    next: state
  }
}

export function resolveLatestWordcloudHours (msg: string): {
  readonly ok: boolean
  readonly hours: number
} {
  const match = msg.trim().match(/词云(\d{0,2})(|h)/)
  const duration = !match?.[1] ? 12 : Number.parseInt(match[1], 10)
  return { ok: duration <= 24, hours: duration }
}

export function resolveNamedWordcloudDurationHours (msg: string, now: Date = new Date()): number {
  if (msg.includes('本周')) {
    const day = now.getDay()
    const diff = now.getDate() - day + (day === 0 ? -6 : 1)
    const startOfWeek = new Date(now.getTime())
    startOfWeek.setDate(diff)
    startOfWeek.setHours(0, 0, 0, 0)
    return (now.getTime() - startOfWeek.getTime()) / 3_600_000
  }
  if (msg.includes('本月')) {
    const startOfMonth = new Date(now.getTime())
    startOfMonth.setDate(1)
    startOfMonth.setHours(0, 0, 0, 0)
    return (now.getTime() - startOfMonth.getTime()) / 3_600_000
  }
  const startOfToday = new Date(now.getTime())
  startOfToday.setHours(0, 0, 0, 0)
  return (now.getTime() - startOfToday.getTime()) / 3_600_000
}

export interface CompactEmojiData {
  readonly format: 'compact-v1'
  readonly dates: readonly string[]
  readonly keys: readonly string[]
  readonly rows: readonly (readonly number[])[]
}

export type EmojiKitchenDataset =
  | Readonly<Record<string, readonly EmojiKitchenCombo[]>>
  | CompactEmojiData

function lookupCompactDate (
  data: CompactEmojiData,
  rightEmoji: string,
  leftEmoji: string
): string | null {
  const rightIdx = data.keys.indexOf(rightEmoji)
  const leftIdx = data.keys.indexOf(leftEmoji)
  if (rightIdx < 0 || leftIdx < 0) return null
  const row = data.rows[rightIdx]
  if (row === undefined) return null
  for (let i = 0; i + 1 < row.length; i += 2) {
    if (row[i] === leftIdx) {
      return data.dates[row[i + 1]!] ?? null
    }
  }
  return null
}

function isCompactEmojiData (value: EmojiKitchenDataset): value is CompactEmojiData {
  return (value as CompactEmojiData).format === 'compact-v1' &&
    Array.isArray((value as CompactEmojiData).dates) &&
    Array.isArray((value as CompactEmojiData).keys) &&
    Array.isArray((value as CompactEmojiData).rows)
}

export function resolveEmojiComboUrl (
  msg: string,
  emojiData: EmojiKitchenDataset,
  emojiBaseUrl: string
): { readonly left: string, readonly right: string, readonly url: string | null } | null {
  const chars = [...msg.replace(/\uFE0F/g, '')].filter(ch => ch.trim() !== '')
  const leftCp = chars[0]?.codePointAt(0)
  const rightCp = chars[1]?.codePointAt(0)
  if (leftCp === undefined || rightCp === undefined) return null
  const left = leftCp.toString(16).toLowerCase()
  const right = rightCp.toString(16).toLowerCase()
  if (left === right) return null
  let url: string | null = null
  if (isCompactEmojiData(emojiData)) {
    const rightDate = lookupCompactDate(emojiData, right, left)
    if (rightDate !== null) {
      url = googleRequestUrl({ date: rightDate, leftEmoji: left, rightEmoji: right }, emojiBaseUrl)
    } else {
      const leftDate = lookupCompactDate(emojiData, left, right)
      if (leftDate !== null) {
        url = googleRequestUrl({ date: leftDate, leftEmoji: right, rightEmoji: left }, emojiBaseUrl)
      }
    }
    return { left, right, url }
  }
  const rightHit = emojiData[right]?.find(item => item.leftEmoji === left)
  if (rightHit) url = googleRequestUrl(rightHit, emojiBaseUrl)
  if (!url) {
    const leftHit = emojiData[left]?.find(item => item.leftEmoji === right)
    if (leftHit) url = googleRequestUrl(leftHit, emojiBaseUrl)
  }
  return { left, right, url }
}

export function formatTranslateHelp (langLabels: string): string {
  return `支持以下语种的翻译：\n${langLabels}\n在使用本工具时，请采用简写的方式描述目标语言。此外，可以引用消息或图片来进行翻译。\n示例：\n1. #gpt翻英 你好\n2. #gpt翻中 你好\n3. #gpt翻译 hello`
}
