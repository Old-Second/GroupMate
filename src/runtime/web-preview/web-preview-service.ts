import { NetworkPolicy } from '../../agent/tools/network-policy.js'
import { openImagePolicy, openWebPolicy } from '../../tools/query-tool-support.js'
import { currentGroupMember } from '../CurrentGroupMember.js'
import { extractPlainChatText } from '../common-text-helpers.js'
import { detectImageMagic } from '../stickers/sticker-ingestor.js'
import type { DeepSeekToolClient } from '../tools/deepseek-tool-client.js'
import type { PolicyFetch } from '../tools/policy-fetch.js'
import type { WebPageCaptureInput, WebPageCaptureResult } from '../presentation/browser-render-ports.js'
import {
  detectBlockedWebPage,
  extractPublicHttpUrl,
  normalizePreviewUrlKey,
  parseHtmlMetadata
} from './web-preview-classifier.js'
import {
  buildWebPreviewCardHtml,
  formatWebPreviewText,
  type WebPreviewCardData
} from './web-preview-renderer.js'
import type { WebPreviewAutoInput, WebPreviewCommandInput } from './web-preview-ports.js'

const WEB_PREVIEW_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const MAX_COOLDOWN_ENTRIES = 512
const URL_DEDUP_COOLDOWN_MS = 10 * 60 * 1_000
const MAX_COVER_BYTES = 2 * 1_024 * 1_024
const FETCH_TIMEOUT_MS = 12_000
const COVER_TIMEOUT_MS = 5_000
const REDIS_DISABLED_PREFIX = 'CHATGPT:WEB_PREVIEW:DISABLED:'
const HELP_TEXT = [
  '安全网页预览命令：',
  '#预览 <http(s)链接> — 生成网页标题与正文摘要卡片',
  '#截图 <http(s)链接> — 截取网页画面（自动拦截人机验证页并降级摘要卡）',
  '#网页预览 开启/关闭 — 开关本群链接自动预览（仅群管理员/主人）',
  '#网页预览 状态 — 查看本群自动预览状态与冷却时间'
].join('\n')

export type WebPreviewMode = 'auto' | 'card' | 'screenshot'

export type WebPreviewOutcome =
  | Readonly<{ kind: 'image'; buffer: Buffer; mode: 'card' | 'screenshot'; notice?: string }>
  | Readonly<{ kind: 'text'; text: string }>
  | Readonly<{ kind: 'blocked'; message: string }>
  | Readonly<{ kind: 'skip'; reason: string }>
  | Readonly<{ kind: 'failed'; message: string }>

export interface WebPreviewRedisLike {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<unknown>
  del(key: string): Promise<unknown>
}

export interface WebPreviewServiceOptions {
  readonly config: () => Readonly<Record<string, unknown>>
  readonly redis: WebPreviewRedisLike
  readonly policyFetch: Pick<PolicyFetch, 'request'>
  readonly deepseekClient?: Pick<DeepSeekToolClient, 'isConfigured' | 'fetchPage'>
  readonly renderCard: (html: string, signal?: AbortSignal) => Promise<Buffer | null>
  readonly captureWebPage?: (input: WebPageCaptureInput, signal?: AbortSignal) => Promise<WebPageCaptureResult>
  readonly authorizeUrl?: (url: string, signal: AbortSignal) => Promise<boolean>
  readonly getMasterIds?: () => Promise<readonly string[]>
  readonly onDiagnostic?: (entry: Readonly<Record<string, unknown>>) => void
  readonly now?: () => number
}

function normalizeId (value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value.trim())) return value.trim()
  return ''
}

function clampCooldownSeconds (value: unknown): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return 30
  return Math.min(Math.max(Math.trunc(num), 0), 600)
}

function stringList (value: unknown): readonly string[] {
  if (!Array.isArray(value)) return Object.freeze([])
  return Object.freeze(value.map(item => String(item ?? '').trim()).filter(Boolean))
}

function decodeBodyText (bytes: Uint8Array, contentType: string): string {
  const ct = contentType.toLowerCase()
  const charsetMatch = /charset\s*=\s*["']?([a-z0-9_-]+)/i.exec(ct)
  let charset = charsetMatch?.[1] ?? 'utf-8'
  if (charset === 'utf8') charset = 'utf-8'
  if (charset === 'gb2312') charset = 'gbk'
  try {
    return new TextDecoder(charset).decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

function pruneMap (map: Map<string, number>, maxEntries: number, nowMs: number, maxAgeMs: number): void {
  for (const [k, ts] of map) {
    if (nowMs - ts > maxAgeMs) map.delete(k)
  }
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function hostnameOf (rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '')
  } catch {
    return ''
  }
}

function isBotMentioned (event: Record<string, any>, botId: string): boolean {
  if (event.atme === true || event.atBot === true) return true
  if (!Array.isArray(event.message) || botId === '') return false
  return event.message.some(seg =>
    seg !== null && typeof seg === 'object' && seg.type === 'at' && String(seg.qq ?? seg.data?.qq ?? '') === botId
  )
}

function extractCommandMessageText (event: Record<string, any>, fallback: string): string {
  const extracted = extractPlainChatText(event)
  return extracted !== '' ? extracted : fallback.trim()
}

export class WebPreviewService {
  readonly #config: () => Readonly<Record<string, unknown>>
  readonly #redis: WebPreviewRedisLike
  readonly #policyFetch: Pick<PolicyFetch, 'request'>
  readonly #deepseekClient: Pick<DeepSeekToolClient, 'isConfigured' | 'fetchPage'> | undefined
  readonly #renderCard: (html: string, signal?: AbortSignal) => Promise<Buffer | null>
  readonly #captureWebPage: ((input: WebPageCaptureInput, signal?: AbortSignal) => Promise<WebPageCaptureResult>) | undefined
  readonly #authorizeUrl: (url: string, signal: AbortSignal) => Promise<boolean>
  readonly #getMasterIds: (() => Promise<readonly string[]>) | undefined
  readonly #onDiagnostic: ((entry: Readonly<Record<string, unknown>>) => void) | undefined
  readonly #now: () => number
  readonly #urlCooldowns = new Map<string, number>()
  readonly #groupCooldowns = new Map<string, number>()
  #autoInFlight = 0
  #explicitInFlight = 0

  constructor (options: WebPreviewServiceOptions) {
    this.#config = options.config
    this.#redis = options.redis
    this.#policyFetch = options.policyFetch
    this.#deepseekClient = options.deepseekClient
    this.#renderCard = options.renderCard
    this.#captureWebPage = options.captureWebPage
    this.#authorizeUrl = options.authorizeUrl ?? (async (url, signal) => {
      try {
        await new NetworkPolicy().authorize(url, openWebPolicy, signal)
        return true
      } catch {
        return false
      }
    })
    this.#getMasterIds = options.getMasterIds
    this.#onDiagnostic = options.onDiagnostic
    this.#now = options.now ?? (() => Date.now())
  }

  #diag (entry: Readonly<Record<string, unknown>>): void {
    try {
      this.#onDiagnostic?.(Object.freeze(entry))
    } catch { /* diagnostics must never break preview behavior */ }
  }

  async #isGroupRedisDisabled (groupId: string): Promise<boolean> {
    if (groupId === '') return false
    try {
      return (await this.#redis.get(`${REDIS_DISABLED_PREFIX}${groupId}`)) === '1'
    } catch {
      return false
    }
  }

  async #isAdminOrMaster (event: Record<string, any>, groupId: string, userId: string): Promise<boolean> {
    if (event.isMaster === true) return true
    if (userId !== '' && this.#getMasterIds !== undefined) {
      const masters = await this.#getMasterIds().catch((): readonly string[] => [])
      if (masters.includes(userId)) return true
    }
    if (groupId === '' || userId === '') return false
    const bot = event.bot
    if (bot !== null && typeof bot === 'object') {
      const live = await currentGroupMember(bot as Record<string, any>, groupId, userId, AbortSignal.timeout(3_000))
      if (live !== null) return live.role === 'owner' || live.role === 'admin'
    }
    const fallbackRole = String(event.sender?.role ?? '')
    return fallbackRole === 'owner' || fallbackRole === 'admin'
  }

  async #fetchCoverDataUrl (imageUrl: string | null, signal?: AbortSignal): Promise<string | null> {
    if (imageUrl === null) return null
    try {
      const resp = await this.#policyFetch.request({
        url: imageUrl,
        policy: { ...openImagePolicy, maxBytes: MAX_COVER_BYTES },
        timeoutMs: COVER_TIMEOUT_MS,
        signal,
        headers: { 'user-agent': WEB_PREVIEW_USER_AGENT }
      })
      if (resp.status < 200 || resp.status >= 300 || resp.body.byteLength === 0 || resp.body.byteLength > MAX_COVER_BYTES) {
        return null
      }
      const detected = detectImageMagic(resp.body)
      const mime = detected?.mimeType ?? resp.contentType
      if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)) return null
      return `data:${mime};base64,${Buffer.from(resp.body).toString('base64')}`
    } catch {
      return null
    }
  }

  async #fetchCardMetadata (
    url: string,
    signal?: AbortSignal
  ): Promise<{ readonly card: WebPreviewCardData | null; readonly blockedReason: string | null }> {
    let directCard: WebPreviewCardData | null = null
    let directBlockedReason: string | null = null
    let needsFallback = false

    try {
      const resp = await this.#policyFetch.request({
        url,
        policy: openWebPolicy,
        timeoutMs: FETCH_TIMEOUT_MS,
        signal,
        headers: {
          'user-agent': WEB_PREVIEW_USER_AGENT,
          accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5'
        }
      })
      const finalUrl = resp.finalUrl || url
      const rawText = decodeBodyText(resp.body, resp.contentType)
      const isHtml = resp.contentType.includes('html') || /^\s*<!doctype|^\s*<html/i.test(rawText)
      const meta = isHtml
        ? parseHtmlMetadata(rawText, finalUrl)
        : {
            title: hostnameOf(finalUrl),
            description: '',
            siteName: hostnameOf(finalUrl),
            imageUrl: null,
            excerpt: rawText.replace(/\s+/g, ' ').trim().slice(0, 320)
          }
      const check = detectBlockedWebPage({
        status: resp.status,
        finalUrl,
        title: meta.title,
        textSample: meta.excerpt || rawText.slice(0, 800)
      })
      if (check.blocked) {
        directBlockedReason = check.reason
        needsFallback = true
      } else if (meta.title === '' && meta.excerpt.length < 60) {
        needsFallback = true
      } else if (resp.status >= 200 && resp.status < 300) {
        directCard = Object.freeze({
          url: finalUrl,
          hostname: hostnameOf(finalUrl),
          siteName: meta.siteName,
          title: meta.title,
          excerpt: meta.excerpt,
          coverDataUrl: await this.#fetchCoverDataUrl(meta.imageUrl, signal)
        })
      } else {
        needsFallback = true
      }
    } catch {
      needsFallback = true
    }

    if (directCard !== null) {
      return { card: directCard, blockedReason: null }
    }

    if (needsFallback && this.#deepseekClient?.isConfigured() === true) {
      try {
        const fetched = await this.#deepseekClient.fetchPage({ url }, signal)
        if (fetched.ok) {
          const dsTitle = fetched.data.title.trim().slice(0, 160)
          const dsContent = fetched.data.content.replace(/\s+/g, ' ').trim().slice(0, 360)
          const check = detectBlockedWebPage({ finalUrl: url, title: dsTitle, textSample: dsContent })
          if (!check.blocked && (dsTitle !== '' || dsContent.length >= 30)) {
            return {
              card: Object.freeze({
                url,
                hostname: hostnameOf(url),
                siteName: hostnameOf(url),
                title: dsTitle || hostnameOf(url),
                excerpt: dsContent,
                coverDataUrl: null
              }),
              blockedReason: null
            }
          }
          directBlockedReason = check.blocked ? check.reason : directBlockedReason
        }
      } catch { /* fallback failed gracefully */ }
    }

    return { card: null, blockedReason: directBlockedReason }
  }

  async #renderOrText (card: WebPreviewCardData, mode: 'card' | 'auto', signal?: AbortSignal): Promise<WebPreviewOutcome> {
    const html = buildWebPreviewCardHtml(card)
    const buffer = await this.#renderCard(html, signal).catch(() => null)
    if (buffer !== null && buffer.byteLength > 0) {
      return Object.freeze({
        kind: 'image',
        buffer,
        mode: 'card',
        ...(card.notice ? { notice: card.notice } : {})
      })
    }
    if (mode === 'auto') {
      return Object.freeze({ kind: 'text', text: formatWebPreviewText(card) })
    }
    return Object.freeze({ kind: 'text', text: formatWebPreviewText(card) })
  }

  async previewUrl (rawUrl: string, mode: WebPreviewMode, signal?: AbortSignal): Promise<WebPreviewOutcome> {
    const extracted = extractPublicHttpUrl(rawUrl)
    if (extracted === null) {
      return mode === 'auto'
        ? Object.freeze({ kind: 'skip', reason: 'invalid_url' })
        : Object.freeze({ kind: 'failed', message: '请提供有效的公网 http:// 或 https:// 网页链接。' })
    }
    const checkSignal = signal ?? AbortSignal.timeout(25_000)
    const allowed = await this.#authorizeUrl(extracted, checkSignal)
    if (!allowed) {
      return mode === 'auto'
        ? Object.freeze({ kind: 'skip', reason: 'ssrf_denied' })
        : Object.freeze({ kind: 'blocked', message: '不允许访问该非公网或受限地址。' })
    }

    const metaResult = await this.#fetchCardMetadata(extracted, checkSignal)

    if (mode === 'screenshot' && this.#captureWebPage !== undefined) {
      const cfg = this.#config()
      const captured = await this.#captureWebPage({
        url: extracted,
        viewportWidth: 1_280,
        viewportHeight: 800,
        maxCaptureHeightPx: 2_400,
        deviceScaleFactor: 1.25,
        timeoutMs: 20_000,
        settleMs: 1_200,
        authorizeUrl: this.#authorizeUrl,
        closeBrowserAfterRender: cfg.closeBrowserAfterRender !== false
      }, checkSignal)
      if (captured.kind === 'captured') {
        this.#diag({ action: 'screenshot_ok', mode })
        return Object.freeze({
          kind: 'image',
          buffer: Buffer.from(captured.png),
          mode: 'screenshot'
        })
      }
      if (captured.kind === 'blocked_page') {
        this.#diag({ action: 'screenshot_blocked', mode })
        if (metaResult.card !== null) {
          return await this.#renderOrText({
            ...metaResult.card,
            notice: '原页面触发人机验证，已自动改用摘要卡片'
          }, 'card', checkSignal)
        }
        return Object.freeze({
          kind: 'blocked',
          message: '该网页触发了人机验证或访问限制，已拦截验证码截图。'
        })
      }
      this.#diag({ action: 'screenshot_failed', mode, code: captured.code })
      if (metaResult.card !== null) {
        return await this.#renderOrText({
          ...metaResult.card,
          notice: '动态截图暂不可用，已改用摘要卡片'
        }, 'card', checkSignal)
      }
      return Object.freeze({ kind: 'failed', message: '网页截图失败或超时，请稍后再试。' })
    }

    if (metaResult.card === null) {
      if (mode === 'auto') {
        this.#diag({ action: 'auto_skip', reason: metaResult.blockedReason ?? 'no_content' })
        return Object.freeze({ kind: 'skip', reason: metaResult.blockedReason ?? 'no_content' })
      }
      return metaResult.blockedReason !== null
        ? Object.freeze({ kind: 'blocked', message: '该网页触发了人机验证或访问限制，已拦截预览。' })
        : Object.freeze({ kind: 'failed', message: '暂无法读取该网页的正文内容。' })
    }

    this.#diag({ action: 'card_ready', mode })
    return await this.#renderOrText(metaResult.card, mode === 'auto' ? 'auto' : 'card', checkSignal)
  }

  async observeGroupMessage (input: WebPreviewAutoInput): Promise<void> {
    const event = (input.event !== null && typeof input.event === 'object' ? input.event : {}) as Record<string, any>
    const isGroup = event.isGroup === true ||
      (event.isGroup !== false && event.message_type === 'group')
    if (!isGroup) return
    const group = event.group !== null && typeof event.group === 'object' ? event.group : null
    if (group !== null && (Number(group.mute_left) > 0 ||
      (group.all_muted === true && group.is_admin !== true && group.is_owner !== true))) {
      return
    }
    const cfg = this.#config()
    if (cfg.webPreviewEnabled === false || cfg.webPreviewAutoInGroup === false) return
    const groupId = normalizeId(event.group_id)
    const userId = normalizeId(event.user_id ?? event.sender?.user_id)
    const botId = normalizeId(event.self_id ?? event.bot?.uin)
    if (groupId === '' || (botId !== '' && userId === botId)) return
    const disableGroups = stringList(cfg.webPreviewDisableGroups)
    if (disableGroups.includes(groupId)) return
    if (isBotMentioned(event, botId)) return

    const text = extractCommandMessageText(event, input.text)
    if (text === '' || text.startsWith('#')) return
    const ignoreDomains = stringList(cfg.webPreviewIgnoreDomains)
    const url = extractPublicHttpUrl(text, { ignoreDomains })
    if (url === null) return

    if (await this.#isGroupRedisDisabled(groupId)) return
    if (this.#autoInFlight >= 1) return

    const nowMs = this.#now()
    const urlKey = `${groupId}:${normalizePreviewUrlKey(url)}`
    const lastUrlMs = this.#urlCooldowns.get(urlKey)
    if (lastUrlMs !== undefined && nowMs - lastUrlMs < URL_DEDUP_COOLDOWN_MS) return

    const groupCooldownMs = clampCooldownSeconds(cfg.webPreviewCooldownSeconds) * 1_000
    const lastGroupMs = this.#groupCooldowns.get(groupId)
    if (groupCooldownMs > 0 && lastGroupMs !== undefined && nowMs - lastGroupMs < groupCooldownMs) return

    this.#autoInFlight += 1
    pruneMap(this.#urlCooldowns, MAX_COOLDOWN_ENTRIES, nowMs, URL_DEDUP_COOLDOWN_MS)
    pruneMap(this.#groupCooldowns, MAX_COOLDOWN_ENTRIES, nowMs, 60 * 60 * 1_000)
    this.#urlCooldowns.set(urlKey, nowMs)
    this.#groupCooldowns.set(groupId, nowMs)

    try {
      const outcome = await this.previewUrl(url, 'auto')
      if (outcome.kind === 'image') {
        await input.replyImage(outcome.buffer)
      } else if (outcome.kind === 'text') {
        await input.replyText(outcome.text)
      }
    } catch {
      this.#diag({ action: 'auto_error' })
    } finally {
      this.#autoInFlight = Math.max(0, this.#autoInFlight - 1)
    }
  }

  async handleCommand (input: WebPreviewCommandInput): Promise<boolean> {
    const raw = input.text.normalize('NFC').trim()
    const match = /^#(网页预览|预览|网页截图|截图)(?:\s+([\s\S]*))?$/.exec(raw)
    if (match === null) return false

    const cmd = match[1]!
    const arg = (match[2] ?? '').trim()
    const event = (input.event !== null && typeof input.event === 'object' ? input.event : {}) as Record<string, any>
    const groupId = event.isGroup === true ? normalizeId(event.group_id) : ''
    const userId = normalizeId(event.user_id ?? event.sender?.user_id)

    if (cmd === '网页预览' && (arg === '' || arg === '帮助')) {
      await input.replyText(HELP_TEXT)
      return true
    }
    if (cmd === '网页预览' && arg === '状态') {
      const cfg = this.#config()
      if (groupId === '') {
        await input.replyText(`安全网页预览全局${cfg.webPreviewEnabled === false ? '已关闭' : '已开启'}；群内自动预览${cfg.webPreviewAutoInGroup === false ? '已关闭' : '已开启'}（冷却 ${clampCooldownSeconds(cfg.webPreviewCooldownSeconds)} 秒）。`)
        return true
      }
      const redisDisabled = await this.#isGroupRedisDisabled(groupId)
      const listDisabled = stringList(cfg.webPreviewDisableGroups).includes(groupId)
      const active = cfg.webPreviewEnabled !== false && cfg.webPreviewAutoInGroup !== false && !redisDisabled && !listDisabled
      await input.replyText(`本群链接自动预览：${active ? '已开启' : '已关闭'}（冷却 ${clampCooldownSeconds(cfg.webPreviewCooldownSeconds)} 秒）。`)
      return true
    }
    if (cmd === '网页预览' && (arg === '开启' || arg === '关闭')) {
      if (groupId === '') {
        await input.replyText('请在群聊中使用 #网页预览 开启/关闭。')
        return true
      }
      if (!await this.#isAdminOrMaster(event, groupId, userId)) {
        await input.replyText('只有当前群管理员、群主或机器人主人可以开关本群网页自动预览。')
        return true
      }
      if (arg === '关闭') {
        await this.#redis.set(`${REDIS_DISABLED_PREFIX}${groupId}`, '1')
        await input.replyText('已关闭本群链接自动预览（仍可手动使用 #预览 / #截图）。')
      } else {
        await this.#redis.del(`${REDIS_DISABLED_PREFIX}${groupId}`)
        await input.replyText('已开启本群链接自动预览。')
      }
      return true
    }

    const mode: WebPreviewMode = (cmd === '截图' || cmd === '网页截图') ? 'screenshot' : 'card'
    if (arg === '') {
      await input.replyText(`用法：#${cmd} <http(s)://网页链接>`)
      return true
    }
    if (this.#explicitInFlight >= 2) {
      await input.replyText('当前网页预览请求较多，请稍后再试。')
      return true
    }
    this.#explicitInFlight += 1
    try {
      const outcome = await this.previewUrl(arg, mode)
      if (outcome.kind === 'image') {
        await input.replyImage(outcome.buffer)
      } else if (outcome.kind === 'text') {
        await input.replyText(outcome.text)
      } else if (outcome.kind === 'blocked') {
        await input.replyText(outcome.message)
      } else if (outcome.kind === 'failed') {
        await input.replyText(outcome.message)
      }
      return true
    } finally {
      this.#explicitInFlight = Math.max(0, this.#explicitInFlight - 1)
    }
  }
}
