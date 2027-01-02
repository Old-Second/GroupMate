import { existsSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { clipCodePoints, extractPlainChatText, firstNonEmptyText, isPlaceholderSpeakerName } from '../common-text-helpers.js';
import { isSensitiveCognitionText } from '../cognition/cognition-digester.js';
import { analyzeGroupReport } from './group-report-analyzer.js';
import { buildGroupReportHtml, formatGroupReportText } from './group-report-renderer.js';
import { createGroupReportCache } from './group-report-cache.js';
import { beijingDayString, beijingParts, computeGroupReportStats, dedupeReportMessages, filterMessagesForBeijingDay } from './group-report-stats.js';
const REPORT_STATE_PREFIX = 'GROUPMATE:REPORT:GROUP:';
const REPORT_SENT_PREFIX = 'GROUPMATE:REPORT:SENT:';
const REPORT_GROUPS_KEY = 'GROUPMATE:REPORT:GROUPS';
const SENT_TTL_SECONDS = 48 * 3_600;
const SCHEDULER_INTERVAL_MS = 5 * 60_000;
const MIN_SCHEDULED_MESSAGES = 15;
const MAX_BUFFERED_READ = 5_000;
const MAX_TRACKED_GROUPS = 128;
const MAX_MANUAL_REPORT_AGE_DAYS = 30;
const DAY_MS = 86_400_000;
const MAX_CACHE_REPLAY_COOLDOWN_MS = 5_000;
const MIN_ANALYZER_MESSAGES = 8;
function normalizeId(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
        return String(value);
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (/^[1-9]\d{0,19}$/.test(trimmed))
            return trimmed;
    }
    return '';
}
function normalizeWhitelist(raw) {
    if (!Array.isArray(raw))
        return Object.freeze([]);
    const set = new Set();
    for (const item of raw) {
        const id = normalizeId(item);
        if (id !== '')
            set.add(id);
        if (set.size >= 128)
            break;
    }
    return Object.freeze([...set]);
}
function extractRawHistoryText(item) {
    return extractPlainChatText(item);
}
function normalizeOneBotHistory(history) {
    const out = [];
    for (const raw of history) {
        if (raw === null || typeof raw !== 'object')
            continue;
        const rec = raw;
        const sender = rec.sender !== null && typeof rec.sender === 'object'
            ? rec.sender
            : {};
        const userId = normalizeId(rec.user_id ?? sender.user_id);
        if (userId === '')
            continue;
        const text = extractRawHistoryText(rec);
        if (text === '' || text.startsWith('#') || isSensitiveCognitionText(text))
            continue;
        const rawTime = Number(rec.time);
        if (!Number.isFinite(rawTime) || rawTime <= 0)
            continue;
        const timestampMs = rawTime < 1e12 ? Math.floor(rawTime * 1_000) : Math.floor(rawTime);
        const speakerName = clipCodePoints(firstNonEmptyText(sender.card, sender.nickname, rec.nickname), 24) || '群友';
        out.push(Object.freeze({
            userId,
            speakerName,
            text: text.slice(0, 240),
            timestampMs
        }));
    }
    return Object.freeze(out);
}
const MAX_REPORT_MAP_ENTRIES = 512;
const REGEN_QUEUE_FILENAME = '.regen-queue.json';
const REGEN_QUEUE_MAX_BYTES = 8_192;
const REGEN_QUEUE_MAX_AGE_MS = 30 * 60_000;
const REGEN_QUEUE_MAX_ITEMS = 8;
const REGEN_QUEUE_MAX_ATTEMPTS = 3;
const REGEN_STARTUP_INITIAL_DELAY_MS = 15_000;
const REGEN_STARTUP_RETRY_DELAY_MS = 20_000;
const REGEN_STARTUP_MAX_FOLLOWUPS = 2;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
function safeUnlinkFile(filePath) {
    try {
        if (existsSync(filePath))
            unlinkSync(filePath);
    }
    catch { /* ignore cleanup error */ }
}
function setBoundedTimestamp(map, key, value) {
    if (map.has(key))
        map.delete(key);
    else if (map.size >= MAX_REPORT_MAP_ENTRIES) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined)
            map.delete(oldest);
    }
    map.set(key, value);
}
export class GroupReportService {
    #redis;
    #config;
    #cognitionStore;
    #loadHistory;
    #loadScheduledTarget;
    #analyzer;
    #renderImage;
    #cache;
    #regenQueuePath;
    #now;
    #cooldownMs;
    #onDiagnostic;
    #lastManualMs = new Map();
    #lastCacheReplayMs = new Map();
    #inFlight = new Set();
    #schedulerTimer = null;
    #startupRegenTimer = null;
    #regenInFlight = false;
    #closed = false;
    constructor(options) {
        this.#redis = options.redis;
        this.#config = options.config;
        this.#cognitionStore = options.cognitionStore;
        this.#loadHistory = options.loadHistory;
        this.#loadScheduledTarget = options.loadScheduledTarget;
        this.#analyzer = options.analyzer;
        this.#renderImage = options.renderImage;
        this.#cache = options.cache ?? (typeof options.cacheDir === 'string' && options.cacheDir.trim() !== ''
            ? createGroupReportCache(options.cacheDir)
            : undefined);
        this.#regenQueuePath = typeof options.cacheDir === 'string' && options.cacheDir.trim() !== ''
            ? path.join(path.resolve(options.cacheDir), REGEN_QUEUE_FILENAME)
            : undefined;
        this.#now = options.now ?? (() => Date.now());
        this.#cooldownMs = Math.max(0, options.cooldownMs ?? 60_000);
        this.#onDiagnostic = options.onDiagnostic;
        if (options.enableScheduler !== false && options.loadScheduledTarget !== undefined) {
            this.#schedulerTimer = setInterval(() => {
                if (this.#closed)
                    return;
                void this.runPendingRegenerations().catch(() => undefined);
                void this.runScheduledIfDue().catch(() => undefined);
            }, SCHEDULER_INTERVAL_MS);
            this.#schedulerTimer.unref?.();
            if (this.#regenQueuePath !== undefined && existsSync(this.#regenQueuePath)) {
                this.#scheduleStartupRegen(REGEN_STARTUP_INITIAL_DELAY_MS, 0);
            }
        }
    }
    #scheduleStartupRegen(delayMs, followupCount) {
        if (this.#closed || this.#regenQueuePath === undefined)
            return;
        if (this.#startupRegenTimer !== null) {
            clearTimeout(this.#startupRegenTimer);
            this.#startupRegenTimer = null;
        }
        this.#startupRegenTimer = setTimeout(() => {
            this.#startupRegenTimer = null;
            if (this.#closed)
                return;
            void this.runPendingRegenerations().then(() => {
                if (!this.#closed && followupCount < REGEN_STARTUP_MAX_FOLLOWUPS &&
                    this.#regenQueuePath !== undefined && existsSync(this.#regenQueuePath)) {
                    this.#scheduleStartupRegen(REGEN_STARTUP_RETRY_DELAY_MS, followupCount + 1);
                }
            }).catch(() => undefined);
        }, delayMs);
        this.#startupRegenTimer.unref?.();
    }
    nowMs() {
        return this.#now();
    }
    close() {
        if (this.#closed)
            return;
        this.#closed = true;
        if (this.#startupRegenTimer !== null) {
            clearTimeout(this.#startupRegenTimer);
            this.#startupRegenTimer = null;
        }
        if (this.#schedulerTimer !== null) {
            clearInterval(this.#schedulerTimer);
            this.#schedulerTimer = null;
        }
    }
    #globalDefaults() {
        const cfg = this.#config();
        const rawHour = Number(cfg.groupReportAutoHour);
        const autoHour = cfg.groupReportAutoHour !== undefined && cfg.groupReportAutoHour !== null &&
            cfg.groupReportAutoHour !== '' && Number.isFinite(rawHour)
            ? Math.min(Math.max(Math.trunc(rawHour), 0), 23)
            : 0;
        return {
            enabled: cfg.groupReportEnabled !== false,
            autoHour,
            whitelist: normalizeWhitelist(cfg.groupReportWhitelistGroups)
        };
    }
    #isCacheableFinalReport(targetDay, report) {
        const today = beijingDayString(this.#now());
        if (targetDay >= today)
            return false;
        if (report.stats.totalMessages <= 0)
            return false;
        if (report.image === null)
            return false;
        if (this.#analyzer !== undefined && report.stats.totalMessages >= MIN_ANALYZER_MESSAGES &&
            report.analysis === null) {
            return false;
        }
        return true;
    }
    async isGroupEnabled(groupId) {
        const g = normalizeId(groupId);
        if (g === '')
            return false;
        const override = await this.#redis.get(`${REPORT_STATE_PREFIX}${g}`);
        if (override === 'on')
            return true;
        if (override === 'off')
            return false;
        const defaults = this.#globalDefaults();
        if (!defaults.enabled)
            return false;
        return defaults.whitelist.length === 0 || defaults.whitelist.includes(g);
    }
    async setGroupEnabled(groupId, enabled) {
        const g = normalizeId(groupId);
        if (g === '')
            return;
        await this.#redis.set(`${REPORT_STATE_PREFIX}${g}`, enabled ? 'on' : 'off');
        if (enabled)
            await this.#trackGroup(g);
    }
    async #trackGroup(groupId) {
        const raw = await this.#redis.get(REPORT_GROUPS_KEY);
        let list = [];
        if (typeof raw === 'string' && raw !== '') {
            try {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed))
                    list = parsed.filter((v) => typeof v === 'string');
            }
            catch {
                list = [];
            }
        }
        const next = [groupId, ...list.filter(id => id !== groupId)].slice(0, MAX_TRACKED_GROUPS);
        await this.#redis.set(REPORT_GROUPS_KEY, JSON.stringify(next));
    }
    async getGroupStatusText(groupId) {
        const enabled = await this.isGroupEnabled(groupId);
        const defaults = this.#globalDefaults();
        const hh = String(defaults.autoHour).padStart(2, '0');
        return [
            `本群群聊日报：${enabled ? '已开启' : '已关闭'}`,
            `全局默认：${defaults.enabled ? '开启' : '关闭'}（每日约 ${hh}:05 自动推送前一日完整统计与总结；前一日消息不足 ${MIN_SCHEDULED_MESSAGES} 条自动跳过）`,
            defaults.whitelist.length > 0 ? `白名单模式：已配置 ${defaults.whitelist.length} 个群` : '白名单模式：未限制',
            '用法：#群聊日报 [昨天|前天|YYYY-MM-DD]、#群聊日报 开启/关闭/状态（已结束日期自动缓存复用，当天日报仅限机器人主人触发）'
        ].join('\n');
    }
    canRunManual(groupId) {
        const g = normalizeId(groupId);
        if (g === '')
            return { ok: false, waitSeconds: 0 };
        if (this.#cooldownMs <= 0)
            return { ok: true, waitSeconds: 0 };
        const prev = this.#lastManualMs.get(g) ?? 0;
        const elapsed = this.#now() - prev;
        if (elapsed < this.#cooldownMs) {
            return { ok: false, waitSeconds: Math.max(1, Math.ceil((this.#cooldownMs - elapsed) / 1_000)) };
        }
        return { ok: true, waitSeconds: 0 };
    }
    async #generateReportUnlocked(input) {
        const g = normalizeId(input.groupId);
        if (input.markManualCooldown === true) {
            setBoundedTimestamp(this.#lastManualMs, g, this.#now());
        }
        const nowMs = this.#now();
        const buffered = this.#cognitionStore?.takeBufferedMessages(g, MAX_BUFFERED_READ) ?? [];
        const bufferedNormalized = buffered
            .filter(m => !isSensitiveCognitionText(m.text))
            .map(m => Object.freeze({
            userId: m.userId,
            speakerName: clipCodePoints(firstNonEmptyText(m.speakerName), 24) || '群友',
            text: m.text,
            timestampMs: m.observedAtMs
        }));
        const historyNormalized = normalizeOneBotHistory(input.history);
        const merged = dedupeReportMessages([...bufferedNormalized, ...historyNormalized]);
        const rawDayMessages = filterMessagesForBeijingDay(input.targetDay, merged);
        // Prefer any real speaker name seen across the day, then backfill remaining placeholders from cognition profiles.
        const bestNameByUser = new Map();
        for (const msg of rawDayMessages) {
            if (!isPlaceholderSpeakerName(msg.speakerName)) {
                bestNameByUser.set(msg.userId, msg.speakerName);
            }
        }
        const hasMissing = rawDayMessages.some(m => !bestNameByUser.has(m.userId));
        if (hasMissing && typeof this.#cognitionStore?.listMemberDisplayNames === 'function') {
            const profileNames = this.#cognitionStore.listMemberDisplayNames(g);
            for (const [uid, displayName] of profileNames.entries()) {
                if (!bestNameByUser.has(uid) && !isPlaceholderSpeakerName(displayName)) {
                    bestNameByUser.set(uid, clipCodePoints(displayName, 24));
                }
            }
        }
        const dayMessages = Object.freeze(rawDayMessages.map(msg => {
            const resolved = bestNameByUser.get(msg.userId);
            return resolved !== undefined && resolved !== msg.speakerName
                ? Object.freeze({ ...msg, speakerName: resolved })
                : msg;
        }));
        const stats = computeGroupReportStats(input.targetDay, dayMessages);
        if (input.minMessages !== undefined && stats.totalMessages < input.minMessages) {
            return Object.freeze({ stats, analysis: null, html: '', text: '', image: null });
        }
        const analysis = this.#analyzer !== undefined && dayMessages.length > 0
            ? await analyzeGroupReport(dayMessages, this.#analyzer)
            : null;
        const html = buildGroupReportHtml({ groupName: input.groupName, stats, analysis });
        const text = formatGroupReportText({ groupName: input.groupName, stats, analysis });
        const image = this.#renderImage !== undefined
            ? await this.#renderImage(html).catch(() => null)
            : null;
        const report = Object.freeze({ stats, analysis, html, text, image });
        if (input.persistFinalCache === true && dayMessages.length > 0 && this.#cache !== undefined &&
            this.#isCacheableFinalReport(input.targetDay, report)) {
            this.#cache.write(g, input.targetDay, input.groupName, report, nowMs);
        }
        return report;
    }
    async generateReport(input) {
        const g = normalizeId(input.groupId);
        if (g === '' || this.#inFlight.has(g))
            return null;
        this.#inFlight.add(g);
        try {
            return await this.#generateReportUnlocked(input);
        }
        finally {
            this.#inFlight.delete(g);
        }
    }
    async runManual(input) {
        const g = normalizeId(input.groupId);
        if (g === '')
            return { kind: 'cooldown', waitSeconds: 0 };
        const today = beijingDayString(this.#now());
        const isFinalizedDay = input.targetDay < today;
        if (input.forceRefresh !== true && isFinalizedDay && this.#cache !== undefined) {
            const cached = this.#cache.read(g, input.targetDay);
            if (cached !== null) {
                const replayCooldown = Math.min(this.#cooldownMs, MAX_CACHE_REPLAY_COOLDOWN_MS);
                if (replayCooldown > 0) {
                    const prevReplay = this.#lastCacheReplayMs.get(g) ?? 0;
                    const elapsed = this.#now() - prevReplay;
                    if (elapsed < replayCooldown) {
                        return { kind: 'cooldown', waitSeconds: Math.max(1, Math.ceil((replayCooldown - elapsed) / 1_000)) };
                    }
                }
                setBoundedTimestamp(this.#lastCacheReplayMs, g, this.#now());
                return { kind: 'ok', report: cached, fromCache: true };
            }
        }
        const oldestAllowedDay = beijingDayString(this.#now() - MAX_MANUAL_REPORT_AGE_DAYS * DAY_MS);
        if (input.targetDay < oldestAllowedDay) {
            return { kind: 'too_old' };
        }
        const gate = this.canRunManual(g);
        if (!gate.ok)
            return { kind: 'cooldown', waitSeconds: gate.waitSeconds };
        // Lock BEFORE loadHistory to prevent concurrent RPC/RAM stampedes.
        if (this.#inFlight.has(g))
            return { kind: 'busy' };
        this.#inFlight.add(g);
        try {
            await this.#trackGroup(g);
            const history = this.#loadHistory !== undefined
                ? await this.#loadHistory(input.event, input.targetDay).catch(() => [])
                : [];
            const report = await this.#generateReportUnlocked({
                groupId: g,
                groupName: input.groupName,
                targetDay: input.targetDay,
                history,
                markManualCooldown: true,
                persistFinalCache: isFinalizedDay && history.length > 0
            });
            return { kind: 'ok', report, fromCache: false };
        }
        finally {
            this.#inFlight.delete(g);
        }
    }
    async #listCandidateGroups() {
        const defaults = this.#globalDefaults();
        const set = new Set(defaults.whitelist);
        const rawTracked = await this.#redis.get(REPORT_GROUPS_KEY);
        if (typeof rawTracked === 'string' && rawTracked !== '') {
            try {
                const parsed = JSON.parse(rawTracked);
                if (Array.isArray(parsed)) {
                    for (const item of parsed) {
                        const id = normalizeId(item);
                        if (id !== '')
                            set.add(id);
                    }
                }
            }
            catch { /* ignore corrupted tracking key */ }
        }
        if (this.#cognitionStore !== undefined) {
            for (const id of this.#cognitionStore.listGroupsWithBuffer(MIN_SCHEDULED_MESSAGES)) {
                if (id.startsWith('private:'))
                    continue;
                const normalized = normalizeId(id);
                if (normalized !== '')
                    set.add(normalized);
            }
        }
        return Object.freeze([...set].slice(0, MAX_TRACKED_GROUPS));
    }
    async runPendingRegenerations() {
        if (this.#closed || this.#regenInFlight || this.#loadScheduledTarget === undefined || this.#regenQueuePath === undefined) {
            return 0;
        }
        const queuePath = this.#regenQueuePath;
        if (!existsSync(queuePath))
            return 0;
        let stat;
        try {
            stat = lstatSync(queuePath);
        }
        catch {
            return 0;
        }
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size > REGEN_QUEUE_MAX_BYTES) {
            return 0;
        }
        const nowMs = this.#now();
        let parsed;
        try {
            parsed = JSON.parse(readFileSync(queuePath, 'utf8'));
        }
        catch {
            safeUnlinkFile(queuePath);
            return 0;
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            safeUnlinkFile(queuePath);
            return 0;
        }
        const doc = parsed;
        const createdAtMs = typeof doc.createdAtMs === 'number' ? doc.createdAtMs : Number.NaN;
        if (!Number.isFinite(createdAtMs) || createdAtMs < nowMs - REGEN_QUEUE_MAX_AGE_MS || createdAtMs > nowMs + 60_000) {
            safeUnlinkFile(queuePath);
            return 0;
        }
        const rawItems = Array.isArray(doc.items) ? doc.items : [];
        const today = beijingDayString(nowMs);
        const oldestAllowedDay = beijingDayString(nowMs - MAX_MANUAL_REPORT_AGE_DAYS * DAY_MS);
        const items = [];
        for (const raw of rawItems) {
            if (items.length >= REGEN_QUEUE_MAX_ITEMS)
                break;
            if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
                continue;
            const rec = raw;
            const groupId = normalizeId(rec.groupId);
            const targetDay = typeof rec.targetDay === 'string' ? rec.targetDay.trim() : '';
            const attempts = typeof rec.attempts === 'number' && Number.isFinite(rec.attempts) && rec.attempts >= 0
                ? Math.trunc(rec.attempts)
                : 0;
            if (groupId === '' || !DAY_PATTERN.test(targetDay) || targetDay >= today || targetDay < oldestAllowedDay) {
                continue;
            }
            if (attempts >= REGEN_QUEUE_MAX_ATTEMPTS)
                continue;
            items.push(Object.freeze({
                groupId,
                targetDay,
                deliver: rec.deliver === true,
                attempts
            }));
        }
        // Unlink before running so a crash during regeneration cannot loop forever.
        safeUnlinkFile(queuePath);
        if (items.length === 0)
            return 0;
        this.#regenInFlight = true;
        const deferred = [];
        let completed = 0;
        try {
            for (const item of items) {
                if (this.#closed) {
                    deferred.push(item);
                    continue;
                }
                if (this.#inFlight.has(item.groupId)) {
                    if (item.attempts + 1 < REGEN_QUEUE_MAX_ATTEMPTS) {
                        deferred.push(Object.freeze({ ...item, attempts: item.attempts + 1 }));
                    }
                    continue;
                }
                this.#inFlight.add(item.groupId);
                try {
                    const target = await this.#loadScheduledTarget(item.groupId, item.targetDay).catch(() => null);
                    if (target === null) {
                        const nextAttempt = item.attempts + 1;
                        this.#onDiagnostic?.(Object.freeze({
                            action: 'regen_no_target',
                            targetDay: item.targetDay,
                            attempt: nextAttempt
                        }));
                        if (nextAttempt < REGEN_QUEUE_MAX_ATTEMPTS) {
                            deferred.push(Object.freeze({ ...item, attempts: nextAttempt }));
                        }
                        continue;
                    }
                    const report = await this.#generateReportUnlocked({
                        groupId: item.groupId,
                        groupName: target.groupName,
                        targetDay: item.targetDay,
                        history: target.history,
                        persistFinalCache: true
                    });
                    const cached = report.stats.totalMessages > 0 && this.#cache !== undefined &&
                        this.#isCacheableFinalReport(item.targetDay, report);
                    let delivered = false;
                    if (item.deliver) {
                        if (report.image !== null) {
                            delivered = await target.sendImage(report.image).then(() => true).catch(async () => {
                                return await target.sendText(report.text).then(() => true).catch(() => false);
                            });
                        }
                        else {
                            delivered = await target.sendText(report.text).then(() => true).catch(() => false);
                        }
                        if (delivered) {
                            await this.#redis.set(`${REPORT_SENT_PREFIX}${item.groupId}:${item.targetDay}`, '1', { EX: SENT_TTL_SECONDS });
                        }
                    }
                    completed += 1;
                    this.#onDiagnostic?.(Object.freeze({
                        action: 'regen_completed',
                        targetDay: item.targetDay,
                        totalMessages: report.stats.totalMessages,
                        hasImage: report.image !== null,
                        hasAnalysis: report.analysis !== null,
                        cached,
                        delivered
                    }));
                }
                finally {
                    this.#inFlight.delete(item.groupId);
                }
            }
            if (deferred.length > 0 && !this.#closed) {
                try {
                    writeFileSync(queuePath, JSON.stringify({ createdAtMs, items: deferred }), { mode: 0o600 });
                }
                catch { /* ignore queue write-back failure */ }
            }
            return completed;
        }
        finally {
            this.#regenInFlight = false;
        }
    }
    #schedulingInFlight = false;
    async runScheduledIfDue() {
        if (this.#closed || this.#schedulingInFlight || this.#loadScheduledTarget === undefined)
            return 0;
        const nowMs = this.#now();
        const bj = beijingParts(nowMs);
        const defaults = this.#globalDefaults();
        const inPrimarySlot = bj.hour === defaults.autoHour && bj.minute >= 5;
        const inCatchupSlot = defaults.autoHour < 23 && bj.hour === defaults.autoHour + 1;
        if (!inPrimarySlot && !inCatchupSlot)
            return 0;
        const targetDay = beijingDayString(nowMs - DAY_MS);
        this.#schedulingInFlight = true;
        try {
            const groups = await this.#listCandidateGroups();
            let sentCount = 0;
            for (const groupId of groups) {
                if (this.#closed)
                    break;
                if (this.#inFlight.has(groupId))
                    continue;
                if (!(await this.isGroupEnabled(groupId)))
                    continue;
                const sentKey = `${REPORT_SENT_PREFIX}${groupId}:${targetDay}`;
                const sentState = await this.#redis.get(sentKey);
                if (sentState === '1' || sentState === 'below_min')
                    continue;
                this.#inFlight.add(groupId);
                try {
                    const cached = this.#cache?.read(groupId, targetDay) ?? null;
                    const target = await this.#loadScheduledTarget(groupId, targetDay, cached !== null ? { skipHistory: true } : undefined).catch(() => null);
                    if (target === null) {
                        this.#onDiagnostic?.(Object.freeze({
                            action: 'scheduled_no_target',
                            targetDay,
                            fromCache: cached !== null
                        }));
                        continue;
                    }
                    const report = cached ?? await this.#generateReportUnlocked({
                        groupId,
                        groupName: target.groupName,
                        targetDay,
                        history: target.history,
                        persistFinalCache: true,
                        minMessages: MIN_SCHEDULED_MESSAGES
                    });
                    if (report.stats.totalMessages < MIN_SCHEDULED_MESSAGES) {
                        await this.#redis.set(sentKey, 'below_min', { EX: SENT_TTL_SECONDS });
                        this.#onDiagnostic?.(Object.freeze({
                            action: 'scheduled_below_min',
                            targetDay,
                            fromCache: cached !== null,
                            totalMessages: report.stats.totalMessages
                        }));
                        continue;
                    }
                    let delivered = false;
                    if (report.image !== null) {
                        delivered = await target.sendImage(report.image).then(() => true).catch(async () => {
                            return await target.sendText(report.text).then(() => true).catch(() => false);
                        });
                    }
                    else {
                        delivered = await target.sendText(report.text).then(() => true).catch(() => false);
                    }
                    if (delivered) {
                        await this.#redis.set(sentKey, '1', { EX: SENT_TTL_SECONDS });
                        sentCount += 1;
                    }
                    this.#onDiagnostic?.(Object.freeze({
                        action: delivered ? 'scheduled_sent' : 'scheduled_send_failed',
                        targetDay,
                        fromCache: cached !== null,
                        totalMessages: report.stats.totalMessages,
                        hasImage: report.image !== null,
                        hasAnalysis: report.analysis !== null
                    }));
                }
                finally {
                    this.#inFlight.delete(groupId);
                }
            }
            return sentCount;
        }
        finally {
            this.#schedulingInFlight = false;
        }
    }
}
