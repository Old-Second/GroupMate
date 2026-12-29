import { extractPlainChatText } from '../common-text-helpers.js'
import type { WebPreviewAutoInput } from '../web-preview/web-preview-ports.js'

export type GroupObserverChannel = 'sticker' | 'cognition' | 'at_me' | 'web_preview'

export interface GroupMessageObserverOptions {
  readonly hostBot: () => unknown
  readonly segment: () => unknown
  readonly onSticker?: (event: unknown) => void
  readonly onCognition?: (event: unknown) => void
  readonly onAtMe?: (event: unknown) => void
  readonly onWebPreview?: (input: WebPreviewAutoInput) => Promise<void> | void
  readonly onGroupNotice?: (event: unknown) => void
  readonly now?: () => number
  readonly logger?: Readonly<{ info(msg: unknown): void }>
}

export interface GroupMessageObserverHub {
  attach(): boolean
  detach(): void
  observeChannel(channel: Exclude<GroupObserverChannel, 'web_preview'>, event: unknown): void
  observeWebPreview(input: WebPreviewAutoInput): Promise<void>
}

interface HostEventEmitterLike {
  on?: (event: string, listener: (payload: unknown) => void) => unknown
  off?: (event: string, listener: (payload: unknown) => void) => unknown
  removeListener?: (event: string, listener: (payload: unknown) => void) => unknown
}

// Track active detach callbacks in a WeakMap keyed by host Bot instead of setting a Symbol
// property on Bot: TRSS-Yunzai wraps global.Bot in a Proxy whose `get` trap stringifies
// missing keys (`不存在 Bot.${prop}`), which throws TypeError on Symbol reads.
const DETACH_MAP_KEY = Symbol.for('groupmate.hostGroupMessageObserverDetachMap')
const MAX_DEDUP_ENTRIES = 2_048
const DEDUP_TTL_MS = 60_000

function getDetachMap (): WeakMap<object, () => void> {
  const host = globalThis as Record<PropertyKey, unknown>
  const existing = host[DETACH_MAP_KEY]
  if (existing instanceof WeakMap) return existing as WeakMap<object, () => void>
  const created = new WeakMap<object, () => void>()
  host[DETACH_MAP_KEY] = created
  return created
}

function normalizeId (value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[1-9][0-9]{0,31}$/u.test(trimmed)) return trimmed
  }
  return ''
}

function normalizeMessageId (value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value !== 0) return String(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed !== '' && trimmed.length <= 128) return trimmed
  }
  return ''
}

function extractWebPreviewCandidateText (event: Record<string, unknown>): string {
  const plain = extractPlainChatText(event)
  if (plain !== '') return plain
  if (typeof event.msg === 'string' && event.msg.trim() !== '') return event.msg
  if (typeof event.raw_message === 'string' && event.raw_message.trim() !== '') return event.raw_message
  return ''
}

async function sendQuotedGroupPayload (
  event: Record<string, unknown>,
  segmentObj: unknown,
  content: unknown
): Promise<void> {
  const seg = segmentObj !== null && typeof segmentObj === 'object'
    ? segmentObj as { reply?: (id: unknown) => unknown }
    : undefined
  const msgId = event.message_id
  const hasMsgId = msgId !== undefined && msgId !== null && String(msgId).trim() !== ''
  const payload = (hasMsgId && typeof seg?.reply === 'function')
    ? [seg.reply(msgId), content]
    : content

  const group = event.group !== null && typeof event.group === 'object'
    ? event.group as { sendMsg?: (msg: unknown) => Promise<unknown> }
    : undefined
  if (typeof group?.sendMsg === 'function') {
    await group.sendMsg(payload)
    return
  }
  if (typeof event.reply === 'function') {
    // Call single-arg reply so loader.reply (if it ran before async preview finished) does not double-prepend segment.reply.
    await (event.reply as (msg: unknown) => Promise<unknown>)(payload)
  }
}

function isEligibleGroupEvent (event: unknown): event is Record<string, unknown> {
  if (event === null || typeof event !== 'object') return false
  const ev = event as Record<string, unknown>
  if (ev.post_type === 'message_sent') return false
  if (ev.isGroup === false) return false
  if (ev.message_type === 'private') return false
  return true
}

export function createGroupMessageObserverHub (
  options: GroupMessageObserverOptions
): GroupMessageObserverHub {
  const now = options.now ?? (() => Date.now())
  const seenObjects = new WeakMap<object, Set<GroupObserverChannel>>()
  const seenKeys = new Map<string, number>()
  let attachedBot: HostEventEmitterLike | null = null
  let noticeAttached = false

  const pruneSeenKeys = (nowMs: number): void => {
    for (const [key, ts] of seenKeys) {
      if (nowMs - ts > DEDUP_TTL_MS) seenKeys.delete(key)
    }
    while (seenKeys.size > MAX_DEDUP_ENTRIES) {
      const oldest = seenKeys.keys().next().value
      if (oldest === undefined) break
      seenKeys.delete(oldest)
    }
  }

  const claim = (channel: GroupObserverChannel, event: unknown): boolean => {
    if (event === null || typeof event !== 'object') return false
    const ev = event as Record<string, unknown>
    let objSet = seenObjects.get(ev)
    if (objSet?.has(channel)) return false

    const nowMs = now()
    const messageId = normalizeMessageId(ev.message_id)
    const groupId = normalizeId(ev.group_id)
    const selfId = normalizeId(ev.self_id ?? (ev.bot as Record<string, unknown> | undefined)?.uin)
    const key = messageId !== '' ? `${channel}:${selfId}:${groupId}:${messageId}` : ''
    if (key !== '') {
      const recordedAt = seenKeys.get(key)
      if (recordedAt !== undefined && nowMs - recordedAt <= DEDUP_TTL_MS) {
        if (objSet === undefined) {
          objSet = new Set<GroupObserverChannel>()
          seenObjects.set(ev, objSet)
        }
        objSet.add(channel)
        return false
      }
      if (seenKeys.size >= MAX_DEDUP_ENTRIES) pruneSeenKeys(nowMs)
      seenKeys.set(key, nowMs)
    }

    if (objSet === undefined) {
      objSet = new Set<GroupObserverChannel>()
      seenObjects.set(ev, objSet)
    }
    objSet.add(channel)
    return true
  }

  const observeChannel = (
    channel: Exclude<GroupObserverChannel, 'web_preview'>,
    event: unknown
  ): void => {
    if (!isEligibleGroupEvent(event)) return
    const handler = channel === 'sticker'
      ? options.onSticker
      : (channel === 'cognition' ? options.onCognition : options.onAtMe)
    if (handler === undefined) return
    if (!claim(channel, event)) return
    try {
      handler(event)
    } catch { /* passive side channel must never break host or sibling observers */ }
  }

  const observeWebPreview = async (input: WebPreviewAutoInput): Promise<void> => {
    if (options.onWebPreview === undefined) return
    if (!isEligibleGroupEvent(input.event)) return
    if (!claim('web_preview', input.event)) return
    try {
      await options.onWebPreview(input)
    } catch { /* passive side channel must never break host or sibling observers */ }
  }

  const handleRawGroupMessage = (event: unknown): void => {
    if (!isEligibleGroupEvent(event)) return
    observeChannel('sticker', event)
    observeChannel('cognition', event)
    observeChannel('at_me', event)

    if (options.onWebPreview === undefined) return
    const text = extractWebPreviewCandidateText(event)
    if (!/https?:\/\//i.test(text)) return
    const segObj = options.segment()
    const segImage = segObj !== null && typeof segObj === 'object'
      ? (segObj as { image?: (buf: Buffer) => unknown }).image
      : undefined
    const autoInput: WebPreviewAutoInput = Object.freeze<WebPreviewAutoInput>({
      event,
      text,
      replyText: async (reply: string) => {
        await sendQuotedGroupPayload(event, options.segment(), reply)
      },
      replyImage: async (buffer: Buffer) => {
        if (typeof segImage !== 'function') return
        await sendQuotedGroupPayload(event, options.segment(), segImage(buffer))
      }
    })
    void observeWebPreview(autoInput).catch(() => undefined)
  }

  const handleRawGroupNotice = (event: unknown): void => {
    if (options.onGroupNotice === undefined || event === null || typeof event !== 'object') return
    try {
      options.onGroupNotice(event)
    } catch { /* passive side channel must never break host or sibling observers */ }
  }

  const detach = (): void => {
    const bot = attachedBot
    if (bot === null) return
    attachedBot = null
    const detachNotice = noticeAttached
    noticeAttached = false
    try {
      if (typeof bot.off === 'function') {
        bot.off('message.group', handleRawGroupMessage)
        if (detachNotice) bot.off('notice.group', handleRawGroupNotice)
      } else if (typeof bot.removeListener === 'function') {
        bot.removeListener('message.group', handleRawGroupMessage)
        if (detachNotice) bot.removeListener('notice.group', handleRawGroupNotice)
      }
    } catch { /* best-effort listener detach during shutdown or reload */ }
    const detachMap = getDetachMap()
    if (detachMap.get(bot) === detach) {
      detachMap.delete(bot)
    }
  }

  const attach = (): boolean => {
    const rawBot = options.hostBot()
    if (rawBot === null || typeof rawBot !== 'object') return false
    const bot = rawBot as HostEventEmitterLike
    if (typeof bot.on !== 'function') return false
    const detachMap = getDetachMap()
    const priorDetach = detachMap.get(bot)
    if (priorDetach !== undefined) {
      try {
        priorDetach()
      } catch { /* ignore stale detach failure during hot reload */ }
    }
    if (attachedBot !== null) detach()
    bot.on('message.group', handleRawGroupMessage)
    if (options.onGroupNotice !== undefined) {
      bot.on('notice.group', handleRawGroupNotice)
      noticeAttached = true
    }
    detachMap.set(bot, detach)
    attachedBot = bot
    options.logger?.info(Object.freeze({ event: 'groupmate.host.group_observer', attached: true }))
    return true
  }

  return Object.freeze({
    attach,
    detach,
    observeChannel,
    observeWebPreview
  })
}
