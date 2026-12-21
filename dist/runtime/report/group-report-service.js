import { isSensitiveCognitionText } from '../cognition/cognition-digester.js';
import { analyzeGroupReport } from './group-report-analyzer.js';
import { buildGroupReportHtml, formatGroupReportText } from './group-report-renderer.js';
import { beijingParts, computeGroupReportStats, dedupeReportMessages, filterMessagesForBeijingDay } from './group-report-stats.js';
const REPORT_STATE_PREFIX = 'GROUPMATE:REPORT:GROUP:';
const REPORT_SENT_PREFIX = 'GROUPMATE:REPORT:SENT:';
const REPORT_GROUPS_KEY = 'GROUPMATE:REPORT:GROUPS';
const SENT_TTL_SECONDS = 48 * 3_600;
const SCHEDULER_INTERVAL_MS = 5 * 60_000;
const MIN_SCHEDULED_MESSAGES = 15;
const MAX_FETCH_MESSAGES = 800;
const MAX_TRACKED_GROUPS = 128;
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
    if (typeof item.raw_message === 'string' && item.raw_message.trim() !== '') {
        const stripped = item.raw_message.replace(/\[CQ:[^\]]+\]/g, ' ').replace(/\s+/gu, ' ').trim();
        if (stripped !== '')
            return stripped;
    }
    if (Array.isArray(item.message)) {
        const parts = [];
        for (const seg of item.message) {
            if (seg !== null && typeof seg === 'object') {
                const rec = seg;
                if (rec.type === 'text') {
                    const text = rec.text ?? rec.data?.text;
                    if (typeof text === 'string' && text.trim() !== '')
                        parts.push(text.trim());
                }
            }
        }
        const joined = parts.join(' ').replace(/\s+/gu, ' ').trim();
        if (joined !== '')
            return joined;
    }
    if (typeof item.msg === 'string')
        return item.msg.replace(/\s+/gu, ' ').trim();
    return '';
}
function normalizeOneBotHistory(history, fallbackNowMs) {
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
        const timestampMs = Number.isFinite(rawTime) && rawTime > 0
            ? (rawTime < 1e12 ? Math.floor(rawTime * 1_000) : Math.floor(rawTime))
            : fallbackNowMs;
        const speakerName = String(sender.card ?? sender.nickname ?? rec.nickname ?? '').trim().slice(0, 24) || '群友';
        out.push(Object.freeze({
            userId,
            speakerName,
            text: text.slice(0, 240),
            timestampMs
        }));
    }
    return Object.freeze(out);
}
export class GroupReportService {
    #redis;
    #config;
    #cognitionStore;
    #loadHistory;
    #loadScheduledTarget;
    #analyzer;
    #renderImage;
    #now;
    #cooldownMs;
    #lastManualMs = new Map();
    #inFlight = new Set();
    #schedulerTimer = null;
    #closed = false;
    constructor(options) {
        this.#redis = options.redis;
        this.#config = options.config;
        this.#cognitionStore = options.cognitionStore;
        this.#loadHistory = options.loadHistory;
        this.#loadScheduledTarget = options.loadScheduledTarget;
        this.#analyzer = options.analyzer;
        this.#renderImage = options.renderImage;
        this.#now = options.now ?? (() => Date.now());
        this.#cooldownMs = Math.max(0, options.cooldownMs ?? 60_000);
        if (options.enableScheduler !== false && options.loadScheduledTarget !== undefined) {
            this.#schedulerTimer = setInterval(() => {
                if (this.#closed)
                    return;
                void this.runScheduledIfDue().catch(() => undefined);
            }, SCHEDULER_INTERVAL_MS);
            this.#schedulerTimer.unref?.();
        }
    }
    nowMs() {
        return this.#now();
    }
    close() {
        if (this.#closed)
            return;
        this.#closed = true;
        if (this.#schedulerTimer !== null) {
            clearInterval(this.#schedulerTimer);
            this.#schedulerTimer = null;
        }
    }
    #globalDefaults() {
        const cfg = this.#config();
        const rawHour = Number(cfg.groupReportAutoHour);
        const autoHour = Number.isFinite(rawHour) ? Math.min(Math.max(Math.trunc(rawHour), 0), 23) : 23;
        return {
            enabled: cfg.groupReportEnabled !== false,
            autoHour,
            whitelist: normalizeWhitelist(cfg.groupReportWhitelistGroups)
        };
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
            `全局默认：${defaults.enabled ? '开启' : '关闭'}（每日约 ${hh}:50 自动推送；当日消息不足 ${MIN_SCHEDULED_MESSAGES} 条自动跳过）`,
            defaults.whitelist.length > 0 ? `白名单模式：已配置 ${defaults.whitelist.length} 个群` : '白名单模式：未限制',
            '用法：#群聊日报 [今天|昨天|前天|YYYY-MM-DD]、#群聊日报 开启/关闭/状态'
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
    async generateReport(input) {
        const g = normalizeId(input.groupId);
        if (g === '' || this.#inFlight.has(g))
            return null;
        this.#inFlight.add(g);
        try {
            if (input.markManualCooldown === true) {
                this.#lastManualMs.set(g, this.#now());
            }
            const nowMs = this.#now();
            const buffered = this.#cognitionStore?.takeBufferedMessages(g, MAX_FETCH_MESSAGES) ?? [];
            const bufferedNormalized = buffered
                .filter(m => !isSensitiveCognitionText(m.text))
                .map(m => Object.freeze({
                userId: m.userId,
                speakerName: m.speakerName || '群友',
                text: m.text,
                timestampMs: m.observedAtMs
            }));
            const historyNormalized = normalizeOneBotHistory(input.history, nowMs);
            const merged = dedupeReportMessages([...bufferedNormalized, ...historyNormalized]);
            const dayMessages = filterMessagesForBeijingDay(input.targetDay, merged);
            const stats = computeGroupReportStats(input.targetDay, dayMessages);
            const analysis = this.#analyzer !== undefined && dayMessages.length > 0
                ? await analyzeGroupReport(dayMessages, this.#analyzer)
                : null;
            const html = buildGroupReportHtml({ groupName: input.groupName, stats, analysis });
            const text = formatGroupReportText({ groupName: input.groupName, stats, analysis });
            const image = this.#renderImage !== undefined
                ? await this.#renderImage(html).catch(() => null)
                : null;
            return Object.freeze({ stats, analysis, html, text, image });
        }
        finally {
            this.#inFlight.delete(g);
        }
    }
    async runManual(input) {
        const g = normalizeId(input.groupId);
        const gate = this.canRunManual(g);
        if (!gate.ok)
            return { kind: 'cooldown', waitSeconds: gate.waitSeconds };
        await this.#trackGroup(g);
        const history = this.#loadHistory !== undefined
            ? await this.#loadHistory(input.event, MAX_FETCH_MESSAGES).catch(() => [])
            : [];
        const report = await this.generateReport({
            groupId: g,
            groupName: input.groupName,
            targetDay: input.targetDay,
            history,
            markManualCooldown: true
        });
        if (report === null)
            return { kind: 'busy' };
        return { kind: 'ok', report };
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
                const normalized = normalizeId(id);
                if (normalized !== '')
                    set.add(normalized);
            }
        }
        return Object.freeze([...set].slice(0, MAX_TRACKED_GROUPS));
    }
    async runScheduledIfDue() {
        if (this.#closed || this.#loadScheduledTarget === undefined)
            return 0;
        const nowMs = this.#now();
        const bj = beijingParts(nowMs);
        const defaults = this.#globalDefaults();
        if (bj.hour !== defaults.autoHour || bj.minute < 50)
            return 0;
        const groups = await this.#listCandidateGroups();
        let sentCount = 0;
        for (const groupId of groups) {
            if (this.#closed)
                break;
            if (!(await this.isGroupEnabled(groupId)))
                continue;
            const sentKey = `${REPORT_SENT_PREFIX}${groupId}:${bj.day}`;
            if (await this.#redis.get(sentKey) === '1')
                continue;
            const target = await this.#loadScheduledTarget(groupId, MAX_FETCH_MESSAGES).catch(() => null);
            if (target === null)
                continue;
            const report = await this.generateReport({
                groupId,
                groupName: target.groupName,
                targetDay: bj.day,
                history: target.history
            });
            if (report === null || report.stats.totalMessages < MIN_SCHEDULED_MESSAGES)
                continue;
            await this.#redis.set(sentKey, '1', { EX: SENT_TTL_SECONDS });
            if (report.image !== null) {
                await target.sendImage(report.image).catch(async () => {
                    await target.sendText(report.text).catch(() => undefined);
                });
            }
            else {
                await target.sendText(report.text).catch(() => undefined);
            }
            sentCount += 1;
        }
        return sentCount;
    }
}
