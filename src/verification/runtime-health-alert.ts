import { createHmac } from 'node:crypto'
import type {
  RuntimeHealthEvent,
  RuntimeHealthReport,
  RuntimeHealthSignal,
  RuntimeHealthStatus
} from './runtime-health.js'

export type RuntimeAlertFormat = 'generic' | 'feishu' | 'bark' | 'telegram'

export interface RuntimeAlertPayloadV1 {
  readonly schemaVersion: 1
  readonly service: 'GroupMate'
  readonly hostLabel: string
  readonly kind: 'alert' | 'recovered'
  readonly signal: RuntimeHealthSignal
  readonly at: string
  readonly readings: Readonly<Record<RuntimeHealthSignal, RuntimeHealthStatus>>
  readonly diskState: 'ok' | 'warn' | 'stop' | 'unknown'
  readonly summary: string
}

export interface RuntimeAlertSinkConfig {
  readonly url: string
  readonly format?: RuntimeAlertFormat
  readonly hostLabel?: string
  /** Optional HMAC-SHA256 signing secret (sent via X-GroupMate-Signature for generic or Feishu sign). */
  readonly secret?: string
  /** Required only when format === 'telegram'. */
  readonly telegramChatId?: string
  readonly timeoutMs?: number
  /** Allow http://127.0.0.1 / localhost / [::1] exclusively for local loopback testing. */
  readonly allowLoopbackHttp?: boolean
}

export interface RuntimeAlertDeliveryResult {
  readonly ok: boolean
  readonly signal: RuntimeHealthSignal
  readonly kind: 'alert' | 'recovered'
  readonly status: number | null
  readonly errorCode:
    | 'none'
    | 'invalid_url'
    | 'invalid_config'
    | 'http_error'
    | 'timeout'
    | 'network_error'
}

export type RuntimeAlertFetch = (
  url: string,
  init: {
    readonly method: 'POST'
    readonly headers: Readonly<Record<string, string>>
    readonly body: string
    readonly redirect: 'error'
    readonly signal: AbortSignal
  }
) => Promise<{ readonly ok: boolean, readonly status: number }>

const ALL_SIGNALS: readonly RuntimeHealthSignal[] = Object.freeze([
  'probe',
  'process',
  'plugin',
  'login',
  'identity',
  'channel',
  'release',
  'delivery',
  'disk',
  'memory'
])

const SIGNAL_LABELS: Readonly<Record<RuntimeHealthSignal, string>> = Object.freeze({
  probe: '外部探针连通',
  process: '机器人进程',
  plugin: 'GroupMate 插件',
  login: 'QQ 登录态',
  identity: '账号身份核验',
  channel: 'OneBot 通道',
  release: '已加载版本核验',
  delivery: '消息投递健康',
  disk: '磁盘剩余空间',
  memory: '内存与换页压力'
})

const STATUS_LABELS: Readonly<Record<RuntimeHealthStatus, string>> = Object.freeze({
  healthy: '正常',
  unhealthy: '异常',
  unknown: '未知',
  quiet: '静默'
})

const VALID_STATUSES: ReadonlySet<RuntimeHealthStatus> = new Set([
  'healthy',
  'unhealthy',
  'unknown',
  'quiet'
])

const VALID_DISK_STATES = new Set(['ok', 'warn', 'stop', 'unknown'] as const)
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

function sanitizeHostLabel (raw?: string): string {
  if (typeof raw !== 'string') return 'production'
  const cleaned = raw.replace(/[\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return 'production'
  return [...cleaned].slice(0, 32).join('')
}

function clampTimeoutMs (raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 8_000
  return Math.max(500, Math.min(15_000, Math.trunc(raw)))
}

export function validateAlertWebhookUrl (
  rawUrl: string,
  options: { readonly allowLoopbackHttp?: boolean } = {}
): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > 2_048) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.username !== '' || parsed.password !== '') return null
  if (parsed.protocol === 'https:') return parsed.toString()
  if (
    parsed.protocol === 'http:' &&
    options.allowLoopbackHttp === true &&
    LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    return parsed.toString()
  }
  return null
}

/**
 * Strictly projects only allowlisted status enums and timestamps.
 * Never carries QQ IDs, group IDs, chat text, credentials, host paths or raw logs.
 */
export function projectRuntimeAlertPayload (
  report: RuntimeHealthReport,
  event: RuntimeHealthEvent,
  options: { readonly hostLabel?: string } = {}
): RuntimeAlertPayloadV1 {
  const hostLabel = sanitizeHostLabel(options.hostLabel)
  const readings = {} as Record<RuntimeHealthSignal, RuntimeHealthStatus>
  for (const signal of ALL_SIGNALS) {
    const candidate = report.readings[signal]
    readings[signal] = VALID_STATUSES.has(candidate) ? candidate : 'unknown'
  }
  const diskState = VALID_DISK_STATES.has(report.disk.state) ? report.disk.state : 'unknown'
  const atIso = new Date(event.at).toISOString()
  const actionLabel = event.kind === 'alert' ? '告警' : '恢复'
  const signalLabel = SIGNAL_LABELS[event.signal]
  const unhealthySignals = ALL_SIGNALS
    .filter(signal => readings[signal] === 'unhealthy')
    .map(signal => SIGNAL_LABELS[signal])
  const detail = unhealthySignals.length > 0
    ? `当前异常项：${unhealthySignals.join('、')}`
    : `当前各监控项状态：${SIGNAL_LABELS[event.signal]}=${STATUS_LABELS[readings[event.signal]]}`
  const summary = `[GroupMate][${hostLabel}] ${signalLabel}${actionLabel}（${atIso}）：${detail}；磁盘=${diskState}`

  return Object.freeze({
    schemaVersion: 1,
    service: 'GroupMate',
    hostLabel,
    kind: event.kind,
    signal: event.signal,
    at: atIso,
    readings: Object.freeze(readings),
    diskState,
    summary
  })
}

export function formatRuntimeAlertBody (
  payload: RuntimeAlertPayloadV1,
  format: RuntimeAlertFormat,
  options: {
    readonly secret?: string
    readonly telegramChatId?: string
    readonly nowSec?: number
  } = {}
): Readonly<Record<string, unknown>> | null {
  if (format === 'generic') {
    return payload as unknown as Readonly<Record<string, unknown>>
  }
  if (format === 'feishu') {
    const base: Record<string, unknown> = {
      msg_type: 'text',
      content: { text: payload.summary }
    }
    if (typeof options.secret === 'string' && options.secret.length > 0) {
      const timestamp = String(options.nowSec ?? Math.floor(Date.now() / 1_000))
      const stringToSign = `${timestamp}\n${options.secret}`
      const sign = createHmac('sha256', stringToSign).update('').digest('base64')
      base.timestamp = timestamp
      base.sign = sign
    }
    return Object.freeze(base)
  }
  if (format === 'bark') {
    const title = payload.kind === 'alert'
      ? `GroupMate ${SIGNAL_LABELS[payload.signal]}告警`
      : `GroupMate ${SIGNAL_LABELS[payload.signal]}已恢复`
    return Object.freeze({
      title,
      body: payload.summary,
      group: 'GroupMate',
      level: payload.kind === 'alert' ? 'timeSensitive' : 'active'
    })
  }
  if (format === 'telegram') {
    const chatId = typeof options.telegramChatId === 'string' ? options.telegramChatId.trim() : ''
    if (!chatId) return null
    return Object.freeze({
      chat_id: chatId,
      text: payload.summary,
      disable_web_page_preview: true
    })
  }
  return null
}

/**
 * Dispatches only emitted alert/recovery events from a RuntimeHealthReport to an external sink.
 * Never restarts QQ, never mutates host state, and never throws on delivery errors.
 */
export async function dispatchRuntimeHealthAlerts (
  report: RuntimeHealthReport | null,
  config: RuntimeAlertSinkConfig,
  fetchFn: RuntimeAlertFetch = globalThis.fetch as unknown as RuntimeAlertFetch
): Promise<readonly RuntimeAlertDeliveryResult[]> {
  if (report === null || report.events.length === 0) return Object.freeze([])

  const validUrl = validateAlertWebhookUrl(config.url, {
    allowLoopbackHttp: config.allowLoopbackHttp
  })
  const format: RuntimeAlertFormat = config.format ?? 'generic'
  const timeoutMs = clampTimeoutMs(config.timeoutMs)
  const results: RuntimeAlertDeliveryResult[] = []

  for (const event of report.events) {
    if (validUrl === null) {
      results.push(Object.freeze({
        ok: false,
        signal: event.signal,
        kind: event.kind,
        status: null,
        errorCode: 'invalid_url'
      }))
      continue
    }
    const payload = projectRuntimeAlertPayload(report, event, { hostLabel: config.hostLabel })
    const bodyObj = formatRuntimeAlertBody(payload, format, {
      secret: config.secret,
      telegramChatId: config.telegramChatId,
      nowSec: Math.floor(event.at / 1_000)
    })
    if (bodyObj === null) {
      results.push(Object.freeze({
        ok: false,
        signal: event.signal,
        kind: event.kind,
        status: null,
        errorCode: 'invalid_config'
      }))
      continue
    }

    const bodyText = JSON.stringify(bodyObj)
    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      'user-agent': 'GroupMate-RuntimeHealthAlert/1'
    }
    if (format === 'generic' && typeof config.secret === 'string' && config.secret.length > 0) {
      const digest = createHmac('sha256', config.secret).update(bodyText).digest('hex')
      headers['x-groupmate-signature'] = `sha256=${digest}`
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    try {
      const response = await fetchFn(validUrl, {
        method: 'POST',
        headers: Object.freeze(headers),
        body: bodyText,
        redirect: 'error',
        signal: controller.signal
      })
      try {
        await (response as { body?: { cancel?: () => Promise<unknown> } }).body?.cancel?.()
      } catch {
        // Ignore stream cancellation error after reading status.
      }
      results.push(Object.freeze({
        ok: response.ok,
        signal: event.signal,
        kind: event.kind,
        status: response.status,
        errorCode: response.ok ? 'none' : 'http_error'
      }))
    } catch {
      results.push(Object.freeze({
        ok: false,
        signal: event.signal,
        kind: event.kind,
        status: null,
        errorCode: controller.signal.aborted ? 'timeout' : 'network_error'
      }))
    } finally {
      clearTimeout(timer)
    }
  }

  return Object.freeze(results)
}
