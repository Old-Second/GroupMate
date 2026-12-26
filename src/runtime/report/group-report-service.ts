import {
  clipCodePoints,
  firstNonEmptyText,
  isPlaceholderSpeakerName
} from '../common-text-helpers.js'
import type { CognitionStore } from '../cognition/cognition-store.js'
import { isSensitiveCognitionText } from '../cognition/cognition-digester.js'
import {
  analyzeGroupReport,
  type GroupReportAnalysis,
  type GroupReportAnalyzerOptions
} from './group-report-analyzer.js'
import {
  buildGroupReportHtml,
  formatGroupReportText
} from './group-report-renderer.js'
import { createGroupReportCache, type GroupReportCache } from './group-report-cache.js'
import {
  beijingDayString,
  beijingParts,
  computeGroupReportStats,
  dedupeReportMessages,
  filterMessagesForBeijingDay,
  type GroupReportStats,
  type ReportMessage
} from './group-report-stats.js'

export interface GroupReportRedisClient {
  get(key: string): Promise<string | null>
  set(key: string, value: string, options?: unknown): Promise<unknown>
  del(key: string): Promise<unknown>
}

export interface GroupReportScheduledTarget {
  readonly groupName: string
  readonly history: readonly unknown[]
  readonly sendImage: (buffer: Buffer) => Promise<void>
  readonly sendText: (text: string) => Promise<void>
}

export interface GroupReportServiceOptions {
  readonly redis: GroupReportRedisClient
  readonly config: () => Readonly<Record<string, unknown>>
  readonly cognitionStore?: Pick<CognitionStore, 'takeBufferedMessages' | 'listGroupsWithBuffer'> &
    Partial<Pick<CognitionStore, 'listMemberDisplayNames' | 'getGroupProfile'>>
  readonly loadHistory?: (event: unknown, targetDay: string) => Promise<readonly unknown[]>
  readonly loadScheduledTarget?: (
    groupId: string,
    targetDay: string,
    options?: { readonly skipHistory?: boolean }
  ) => Promise<GroupReportScheduledTarget | null>
  readonly analyzer?: GroupReportAnalyzerOptions
  readonly renderImage?: (html: string) => Promise<Buffer | null>
  readonly cacheDir?: string
  readonly cache?: GroupReportCache
  readonly now?: () => number
  readonly cooldownMs?: number
  readonly enableScheduler?: boolean
  readonly onDiagnostic?: (entry: Readonly<Record<string, unknown>>) => void
}

export interface GeneratedGroupReport {
  readonly stats: GroupReportStats
  readonly analysis: GroupReportAnalysis | null
  readonly html: string
  readonly text: string
  readonly image: Buffer | null
}

const REPORT_STATE_PREFIX = 'GROUPMATE:REPORT:GROUP:'
const REPORT_SENT_PREFIX = 'GROUPMATE:REPORT:SENT:'
const REPORT_GROUPS_KEY = 'GROUPMATE:REPORT:GROUPS'
const SENT_TTL_SECONDS = 48 * 3_600
const SCHEDULER_INTERVAL_MS = 5 * 60_000
const MIN_SCHEDULED_MESSAGES = 15
const MAX_BUFFERED_READ = 5_000
const MAX_TRACKED_GROUPS = 128
const MAX_MANUAL_REPORT_AGE_DAYS = 30
const DAY_MS = 86_400_000
const MAX_CACHE_REPLAY_COOLDOWN_MS = 5_000
const MIN_ANALYZER_MESSAGES = 8

function normalizeId (value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[1-9]\d{0,19}$/.test(trimmed)) return trimmed
  }
  return ''
}

function normalizeWhitelist (raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return Object.freeze([])
  const set = new Set<string>()
  for (const item of raw) {
    const id = normalizeId(item)
    if (id !== '') set.add(id)
    if (set.size >= 128) break
  }
  return Object.freeze([...set])
}

function extractRawHistoryText (item: Record<string, unknown>): string {
  if (typeof item.raw_message === 'string' && item.raw_message.trim() !== '') {
    const stripped = item.raw_message.replace(/\[CQ:[^\]]+\]/g, ' ').replace(/\s+/gu, ' ').trim()
    if (stripped !== '') return stripped
  }
  if (Array.isArray(item.message)) {
    const parts: string[] = []
    for (const seg of item.message) {
      if (seg !== null && typeof seg === 'object') {
        const rec = seg as Record<string, unknown>
        if (rec.type === 'text') {
          const text = rec.text ?? (rec.data as Record<string, unknown> | undefined)?.text
          if (typeof text === 'string' && text.trim() !== '') parts.push(text.trim())
        }
      }
    }
    const joined = parts.join(' ').replace(/\s+/gu, ' ').trim()
    if (joined !== '') return joined
  }
  if (typeof item.msg === 'string') return item.msg.replace(/\s+/gu, ' ').trim()
  return ''
}

function normalizeOneBotHistory (history: readonly unknown[]): readonly ReportMessage[] {
  const out: ReportMessage[] = []
  for (const raw of history) {
    if (raw === null || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    const sender = rec.sender !== null && typeof rec.sender === 'object'
      ? rec.sender as Record<string, unknown>
      : {}
    const userId = normalizeId(rec.user_id ?? sender.user_id)
    if (userId === '') continue
    const text = extractRawHistoryText(rec)
    if (text === '' || text.startsWith('#') || isSensitiveCognitionText(text)) continue
    const rawTime = Number(rec.time)
    if (!Number.isFinite(rawTime) || rawTime <= 0) continue
    const timestampMs = rawTime < 1e12 ? Math.floor(rawTime * 1_000) : Math.floor(rawTime)
    const speakerName = clipCodePoints(
      firstNonEmptyText(sender.card, sender.nickname, rec.nickname),
      24
    ) || '群友'
    out.push(Object.freeze({
      userId,
      speakerName,
      text: text.slice(0, 240),
      timestampMs
    }))
  }
  return Object.freeze(out)
}

const MAX_REPORT_MAP_ENTRIES = 512

function setBoundedTimestamp (map: Map<string, number>, key: string, value: number): void {
  if (map.has(key)) map.delete(key)
  else if (map.size >= MAX_REPORT_MAP_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

export class GroupReportService {
  readonly #redis: GroupReportRedisClient
  readonly #config: () => Readonly<Record<string, unknown>>
  readonly #cognitionStore: GroupReportServiceOptions['cognitionStore']
  readonly #loadHistory: ((event: unknown, targetDay: string) => Promise<readonly unknown[]>) | undefined
  readonly #loadScheduledTarget: ((
    groupId: string,
    targetDay: string,
    options?: { readonly skipHistory?: boolean }
  ) => Promise<GroupReportScheduledTarget | null>) | undefined
  readonly #analyzer: GroupReportAnalyzerOptions | undefined
  readonly #renderImage: ((html: string) => Promise<Buffer | null>) | undefined
  readonly #cache: GroupReportCache | undefined
  readonly #now: () => number
  readonly #cooldownMs: number
  readonly #onDiagnostic: ((entry: Readonly<Record<string, unknown>>) => void) | undefined
  readonly #lastManualMs = new Map<string, number>()
  readonly #lastCacheReplayMs = new Map<string, number>()
  readonly #inFlight = new Set<string>()
  #schedulerTimer: ReturnType<typeof setInterval> | null = null
  #closed = false

  constructor (options: GroupReportServiceOptions) {
    this.#redis = options.redis
    this.#config = options.config
    this.#cognitionStore = options.cognitionStore
    this.#loadHistory = options.loadHistory
    this.#loadScheduledTarget = options.loadScheduledTarget
    this.#analyzer = options.analyzer
    this.#renderImage = options.renderImage
    this.#cache = options.cache ?? (
      typeof options.cacheDir === 'string' && options.cacheDir.trim() !== ''
        ? createGroupReportCache(options.cacheDir)
        : undefined
    )
    this.#now = options.now ?? (() => Date.now())
    this.#cooldownMs = Math.max(0, options.cooldownMs ?? 60_000)
    this.#onDiagnostic = options.onDiagnostic

    if (options.enableScheduler !== false && options.loadScheduledTarget !== undefined) {
      this.#schedulerTimer = setInterval(() => {
        if (this.#closed) return
        void this.runScheduledIfDue().catch(() => undefined)
      }, SCHEDULER_INTERVAL_MS)
      this.#schedulerTimer.unref?.()
    }
  }

  nowMs (): number {
    return this.#now()
  }

  close (): void {
    if (this.#closed) return
    this.#closed = true
    if (this.#schedulerTimer !== null) {
      clearInterval(this.#schedulerTimer)
      this.#schedulerTimer = null
    }
  }

  #globalDefaults (): { readonly enabled: boolean; readonly autoHour: number; readonly whitelist: readonly string[] } {
    const cfg = this.#config()
    const rawHour = Number(cfg.groupReportAutoHour)
    const autoHour = cfg.groupReportAutoHour !== undefined && cfg.groupReportAutoHour !== null &&
      cfg.groupReportAutoHour !== '' && Number.isFinite(rawHour)
      ? Math.min(Math.max(Math.trunc(rawHour), 0), 23)
      : 0
    return {
      enabled: cfg.groupReportEnabled !== false,
      autoHour,
      whitelist: normalizeWhitelist(cfg.groupReportWhitelistGroups)
    }
  }

  #isCacheableFinalReport (targetDay: string, report: GeneratedGroupReport): boolean {
    const today = beijingDayString(this.#now())
    if (targetDay >= today) return false
    if (report.stats.totalMessages <= 0) return false
    if (report.image === null) return false
    if (this.#analyzer !== undefined && report.stats.totalMessages >= MIN_ANALYZER_MESSAGES &&
      report.analysis === null) {
      return false
    }
    return true
  }

  async isGroupEnabled (groupId: string): Promise<boolean> {
    const g = normalizeId(groupId)
    if (g === '') return false
    const override = await this.#redis.get(`${REPORT_STATE_PREFIX}${g}`)
    if (override === 'on') return true
    if (override === 'off') return false
    const defaults = this.#globalDefaults()
    if (!defaults.enabled) return false
    return defaults.whitelist.length === 0 || defaults.whitelist.includes(g)
  }

  async setGroupEnabled (groupId: string, enabled: boolean): Promise<void> {
    const g = normalizeId(groupId)
    if (g === '') return
    await this.#redis.set(`${REPORT_STATE_PREFIX}${g}`, enabled ? 'on' : 'off')
    if (enabled) await this.#trackGroup(g)
  }

  async #trackGroup (groupId: string): Promise<void> {
    const raw = await this.#redis.get(REPORT_GROUPS_KEY)
    let list: string[] = []
    if (typeof raw === 'string' && raw !== '') {
      try {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) list = parsed.filter((v): v is string => typeof v === 'string')
      } catch {
        list = []
      }
    }
    const next = [groupId, ...list.filter(id => id !== groupId)].slice(0, MAX_TRACKED_GROUPS)
    await this.#redis.set(REPORT_GROUPS_KEY, JSON.stringify(next))
  }

  async getGroupStatusText (groupId: string): Promise<string> {
    const enabled = await this.isGroupEnabled(groupId)
    const defaults = this.#globalDefaults()
    const hh = String(defaults.autoHour).padStart(2, '0')
    return [
      `本群群聊日报：${enabled ? '已开启' : '已关闭'}`,
      `全局默认：${defaults.enabled ? '开启' : '关闭'}（每日约 ${hh}:05 自动推送前一日完整统计与总结；前一日消息不足 ${MIN_SCHEDULED_MESSAGES} 条自动跳过）`,
      defaults.whitelist.length > 0 ? `白名单模式：已配置 ${defaults.whitelist.length} 个群` : '白名单模式：未限制',
      '用法：#群聊日报 [昨天|前天|YYYY-MM-DD]、#群聊日报 开启/关闭/状态（已结束日期自动缓存复用，当天日报仅限机器人主人触发）'
    ].join('\n')
  }

  canRunManual (groupId: string): { readonly ok: boolean; readonly waitSeconds: number } {
    const g = normalizeId(groupId)
    if (g === '') return { ok: false, waitSeconds: 0 }
    if (this.#cooldownMs <= 0) return { ok: true, waitSeconds: 0 }
    const prev = this.#lastManualMs.get(g) ?? 0
    const elapsed = this.#now() - prev
    if (elapsed < this.#cooldownMs) {
      return { ok: false, waitSeconds: Math.max(1, Math.ceil((this.#cooldownMs - elapsed) / 1_000)) }
    }
    return { ok: true, waitSeconds: 0 }
  }

  async #generateReportUnlocked (input: Readonly<{
    readonly groupId: string
    readonly groupName: string
    readonly targetDay: string
    readonly history: readonly unknown[]
    readonly markManualCooldown?: boolean
    readonly persistFinalCache?: boolean
    readonly minMessages?: number
  }>): Promise<GeneratedGroupReport> {
    const g = normalizeId(input.groupId)
    if (input.markManualCooldown === true) {
      setBoundedTimestamp(this.#lastManualMs, g, this.#now())
    }
    const nowMs = this.#now()
    const buffered = this.#cognitionStore?.takeBufferedMessages(g, MAX_BUFFERED_READ) ?? []
    const bufferedNormalized: ReportMessage[] = buffered
      .filter(m => !isSensitiveCognitionText(m.text))
      .map(m => Object.freeze({
        userId: m.userId,
        speakerName: clipCodePoints(firstNonEmptyText(m.speakerName), 24) || '群友',
        text: m.text,
        timestampMs: m.observedAtMs
      }))
    const historyNormalized = normalizeOneBotHistory(input.history)
    const merged = dedupeReportMessages([...bufferedNormalized, ...historyNormalized])
    const rawDayMessages = filterMessagesForBeijingDay(input.targetDay, merged)
    // Prefer any real speaker name seen across the day, then backfill remaining placeholders from cognition profiles.
    const bestNameByUser = new Map<string, string>()
    for (const msg of rawDayMessages) {
      if (!isPlaceholderSpeakerName(msg.speakerName)) {
        bestNameByUser.set(msg.userId, msg.speakerName)
      }
    }
    const hasMissing = rawDayMessages.some(m => !bestNameByUser.has(m.userId))
    if (hasMissing && typeof this.#cognitionStore?.listMemberDisplayNames === 'function') {
      const profileNames = this.#cognitionStore.listMemberDisplayNames(g)
      for (const [uid, displayName] of profileNames.entries()) {
        if (!bestNameByUser.has(uid) && !isPlaceholderSpeakerName(displayName)) {
          bestNameByUser.set(uid, clipCodePoints(displayName, 24))
        }
      }
    }
    const dayMessages = Object.freeze(rawDayMessages.map(msg => {
      const resolved = bestNameByUser.get(msg.userId)
      return resolved !== undefined && resolved !== msg.speakerName
        ? Object.freeze({ ...msg, speakerName: resolved })
        : msg
    }))
    const stats = computeGroupReportStats(input.targetDay, dayMessages)
    if (input.minMessages !== undefined && stats.totalMessages < input.minMessages) {
      return Object.freeze({ stats, analysis: null, html: '', text: '', image: null })
    }
    const analysis = this.#analyzer !== undefined && dayMessages.length > 0
      ? await analyzeGroupReport(dayMessages, this.#analyzer)
      : null
    const html = buildGroupReportHtml({ groupName: input.groupName, stats, analysis })
    const text = formatGroupReportText({ groupName: input.groupName, stats, analysis })
    const image = this.#renderImage !== undefined
      ? await this.#renderImage(html).catch(() => null)
      : null
    const report = Object.freeze({ stats, analysis, html, text, image })
    if (input.persistFinalCache === true && dayMessages.length > 0 && this.#cache !== undefined &&
      this.#isCacheableFinalReport(input.targetDay, report)) {
      this.#cache.write(g, input.targetDay, input.groupName, report, nowMs)
    }
    return report
  }

  async generateReport (input: Readonly<{
    readonly groupId: string
    readonly groupName: string
    readonly targetDay: string
    readonly history: readonly unknown[]
    readonly markManualCooldown?: boolean
    readonly persistFinalCache?: boolean
    readonly minMessages?: number
  }>): Promise<GeneratedGroupReport | null> {
    const g = normalizeId(input.groupId)
    if (g === '' || this.#inFlight.has(g)) return null
    this.#inFlight.add(g)
    try {
      return await this.#generateReportUnlocked(input)
    } finally {
      this.#inFlight.delete(g)
    }
  }

  async runManual (input: Readonly<{
    readonly event: unknown
    readonly groupId: string
    readonly groupName: string
    readonly targetDay: string
    readonly forceRefresh?: boolean
  }>): Promise<{ readonly kind: 'ok'; readonly report: GeneratedGroupReport; readonly fromCache?: boolean } | { readonly kind: 'cooldown'; readonly waitSeconds: number } | { readonly kind: 'busy' } | { readonly kind: 'too_old' }> {
    const g = normalizeId(input.groupId)
    if (g === '') return { kind: 'cooldown', waitSeconds: 0 }
    const today = beijingDayString(this.#now())
    const isFinalizedDay = input.targetDay < today
    if (input.forceRefresh !== true && isFinalizedDay && this.#cache !== undefined) {
      const cached = this.#cache.read(g, input.targetDay)
      if (cached !== null) {
        const replayCooldown = Math.min(this.#cooldownMs, MAX_CACHE_REPLAY_COOLDOWN_MS)
        if (replayCooldown > 0) {
          const prevReplay = this.#lastCacheReplayMs.get(g) ?? 0
          const elapsed = this.#now() - prevReplay
          if (elapsed < replayCooldown) {
            return { kind: 'cooldown', waitSeconds: Math.max(1, Math.ceil((replayCooldown - elapsed) / 1_000)) }
          }
        }
        setBoundedTimestamp(this.#lastCacheReplayMs, g, this.#now())
        return { kind: 'ok', report: cached, fromCache: true }
      }
    }
    const oldestAllowedDay = beijingDayString(this.#now() - MAX_MANUAL_REPORT_AGE_DAYS * DAY_MS)
    if (input.targetDay < oldestAllowedDay) {
      return { kind: 'too_old' }
    }
    const gate = this.canRunManual(g)
    if (!gate.ok) return { kind: 'cooldown', waitSeconds: gate.waitSeconds }
    // Lock BEFORE loadHistory to prevent concurrent RPC/RAM stampedes.
    if (this.#inFlight.has(g)) return { kind: 'busy' }
    this.#inFlight.add(g)
    try {
      await this.#trackGroup(g)
      const history = this.#loadHistory !== undefined
        ? await this.#loadHistory(input.event, input.targetDay).catch(() => [])
        : []
      const report = await this.#generateReportUnlocked({
        groupId: g,
        groupName: input.groupName,
        targetDay: input.targetDay,
        history,
        markManualCooldown: true,
        persistFinalCache: isFinalizedDay && history.length > 0
      })
      return { kind: 'ok', report, fromCache: false }
    } finally {
      this.#inFlight.delete(g)
    }
  }

  async #listCandidateGroups (): Promise<readonly string[]> {
    const defaults = this.#globalDefaults()
    const set = new Set<string>(defaults.whitelist)
    const rawTracked = await this.#redis.get(REPORT_GROUPS_KEY)
    if (typeof rawTracked === 'string' && rawTracked !== '') {
      try {
        const parsed = JSON.parse(rawTracked)
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const id = normalizeId(item)
            if (id !== '') set.add(id)
          }
        }
      } catch { /* ignore corrupted tracking key */ }
    }
    if (this.#cognitionStore !== undefined) {
      for (const id of this.#cognitionStore.listGroupsWithBuffer(MIN_SCHEDULED_MESSAGES)) {
        if (id.startsWith('private:')) continue
        const normalized = normalizeId(id)
        if (normalized !== '') set.add(normalized)
      }
    }
    return Object.freeze([...set].slice(0, MAX_TRACKED_GROUPS))
  }

  #schedulingInFlight = false

  async runScheduledIfDue (): Promise<number> {
    if (this.#closed || this.#schedulingInFlight || this.#loadScheduledTarget === undefined) return 0
    const nowMs = this.#now()
    const bj = beijingParts(nowMs)
    const defaults = this.#globalDefaults()
    const inPrimarySlot = bj.hour === defaults.autoHour && bj.minute >= 5
    const inCatchupSlot = defaults.autoHour < 23 && bj.hour === defaults.autoHour + 1
    if (!inPrimarySlot && !inCatchupSlot) return 0
    const targetDay = beijingDayString(nowMs - DAY_MS)

    this.#schedulingInFlight = true
    try {
      const groups = await this.#listCandidateGroups()
      let sentCount = 0
      for (const groupId of groups) {
        if (this.#closed) break
        if (this.#inFlight.has(groupId)) continue
        if (!(await this.isGroupEnabled(groupId))) continue
        const sentKey = `${REPORT_SENT_PREFIX}${groupId}:${targetDay}`
        if (await this.#redis.get(sentKey) === '1') continue

        this.#inFlight.add(groupId)
        try {
          const cached = this.#cache?.read(groupId, targetDay) ?? null
          const target = await this.#loadScheduledTarget(
            groupId,
            targetDay,
            cached !== null ? { skipHistory: true } : undefined
          ).catch(() => null)
          if (target === null) {
            this.#onDiagnostic?.(Object.freeze({
              action: 'scheduled_no_target',
              targetDay,
              fromCache: cached !== null
            }))
            continue
          }
          const report = cached ?? await this.#generateReportUnlocked({
            groupId,
            groupName: target.groupName,
            targetDay,
            history: target.history,
            persistFinalCache: true,
            minMessages: MIN_SCHEDULED_MESSAGES
          })
          if (report.stats.totalMessages < MIN_SCHEDULED_MESSAGES) {
            this.#onDiagnostic?.(Object.freeze({
              action: 'scheduled_below_min',
              targetDay,
              fromCache: cached !== null,
              totalMessages: report.stats.totalMessages
            }))
            continue
          }

          let delivered = false
          if (report.image !== null) {
            delivered = await target.sendImage(report.image).then(() => true).catch(async () => {
              return await target.sendText(report.text).then(() => true).catch(() => false)
            })
          } else {
            delivered = await target.sendText(report.text).then(() => true).catch(() => false)
          }
          if (delivered) {
            await this.#redis.set(sentKey, '1', { EX: SENT_TTL_SECONDS })
            sentCount += 1
          }
          this.#onDiagnostic?.(Object.freeze({
            action: delivered ? 'scheduled_sent' : 'scheduled_send_failed',
            targetDay,
            fromCache: cached !== null,
            totalMessages: report.stats.totalMessages,
            hasImage: report.image !== null,
            hasAnalysis: report.analysis !== null
          }))
        } finally {
          this.#inFlight.delete(groupId)
        }
      }
      return sentCount
    } finally {
      this.#schedulingInFlight = false
    }
  }
}
