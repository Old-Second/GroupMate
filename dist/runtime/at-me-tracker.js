import { types as utilTypes } from 'node:util';
import { isSensitiveCognitionText } from './cognition/cognition-digester.js';
import { beijingParts } from './report/group-report-stats.js';
const MAX_RECORDS_PER_USER = 20;
const MAX_TRACKED_USERS_PER_GROUP = 500;
const TTL_SECONDS = 7 * 86_400;
const MAX_PREVIEW_CHARS = 120;
function recordKey(groupId, userId) {
    return `GROUPMATE:AT_ME:${groupId}:${userId}`;
}
function groupUsersKey(groupId) {
    return `GROUPMATE:AT_ME_USERS:${groupId}`;
}
function normalizeNumericId(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
        return String(value);
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (/^[1-9]\d{0,19}$/.test(trimmed))
            return trimmed;
    }
    return '';
}
function stripControlChars(text) {
    let out = '';
    for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0;
        if ((code >= 0 && code <= 0x1f) || code === 0x7f) {
            out += ' ';
        }
        else {
            out += ch;
        }
    }
    return out;
}
function sanitizePreview(raw) {
    const cleaned = stripControlChars(raw.replace(/\[CQ:[^\]]+\]/g, ' '))
        .replace(/\s+/gu, ' ')
        .trim();
    const points = [...cleaned];
    return points.length <= MAX_PREVIEW_CHARS ? cleaned : `${points.slice(0, MAX_PREVIEW_CHARS).join('')}…`;
}
function extractEventPreview(ev) {
    if (Array.isArray(ev.message)) {
        const parts = [];
        for (const seg of ev.message) {
            if (seg === null || typeof seg !== 'object')
                continue;
            const rec = seg;
            if (rec.type === 'text') {
                const text = rec.text ?? rec.data?.text;
                if (typeof text === 'string' && text.trim() !== '')
                    parts.push(text.trim());
            }
            else if (rec.type === 'image') {
                parts.push('[图片]');
            }
            else if (rec.type === 'at') {
                const qq = String(rec.qq ?? rec.data?.qq ?? '');
                if (qq === 'all')
                    parts.push('@全体成员');
            }
        }
        const joined = sanitizePreview(parts.join(' '));
        if (joined !== '')
            return joined;
    }
    if (typeof ev.raw_message === 'string') {
        const cleaned = sanitizePreview(ev.raw_message);
        if (cleaned !== '')
            return cleaned;
    }
    if (typeof ev.msg === 'string') {
        const cleaned = sanitizePreview(ev.msg);
        if (cleaned !== '')
            return cleaned;
    }
    return '（无文字内容）';
}
export function extractAtTargetIds(event) {
    if (event === null || typeof event !== 'object')
        return Object.freeze([]);
    const ev = event;
    const ids = new Set();
    if (Array.isArray(ev.message)) {
        for (const seg of ev.message) {
            if (seg === null || typeof seg !== 'object')
                continue;
            const rec = seg;
            if (rec.type !== 'at')
                continue;
            const rawQq = rec.qq ?? rec.data?.qq;
            if (rawQq === 'all')
                continue;
            const id = normalizeNumericId(rawQq);
            if (id !== '')
                ids.add(id);
        }
    }
    return Object.freeze([...ids]);
}
function parseJsonArray(raw) {
    if (typeof raw !== 'string' || raw === '')
        return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    }
    catch {
        return [];
    }
}
export function formatAtMeList(targetLabel, records) {
    if (records.length === 0) {
        return `最近 7 天暂无艾特${targetLabel}的记录。`;
    }
    const lines = [`最近艾特${targetLabel}的记录（共 ${records.length} 条，保留 7 天）：`];
    records.forEach((rec, idx) => {
        const p = beijingParts(rec.timestampMs);
        const mmdd = p.day.slice(5);
        const hh = String(p.hour).padStart(2, '0');
        const mi = String(p.minute).padStart(2, '0');
        lines.push(`${idx + 1}. [${mmdd} ${hh}:${mi}] ${rec.senderName}：${rec.preview}`);
    });
    return lines.join('\n');
}
export function createAtMeTracker(options) {
    const now = options.now ?? (() => Date.now());
    const trackGroupUser = async (groupId, userId) => {
        const key = groupUsersKey(groupId);
        const users = parseJsonArray(await options.redis.get(key));
        const next = [userId, ...users.filter(id => id !== userId)].slice(0, MAX_TRACKED_USERS_PER_GROUP);
        await options.redis.set(key, JSON.stringify(next), { EX: TTL_SECONDS });
    };
    const groupQueues = new Map();
    const enqueueGroupUpdate = (groupId, fn) => {
        const prev = groupQueues.get(groupId) ?? Promise.resolve();
        const next = prev.catch(() => undefined).then(fn).finally(() => {
            if (groupQueues.get(groupId) === next)
                groupQueues.delete(groupId);
        });
        groupQueues.set(groupId, next);
        return next;
    };
    return Object.freeze({
        async observeGroupEvent(event) {
            if (!options.enabled() || event === null || typeof event !== 'object')
                return;
            const ev = event;
            const groupId = normalizeNumericId(ev.group_id);
            const senderId = normalizeNumericId(ev.user_id ?? ev.sender?.user_id);
            if (groupId === '' || senderId === '')
                return;
            const targets = extractAtTargetIds(ev).filter(id => id !== senderId);
            if (targets.length === 0)
                return;
            const preview = extractEventPreview(ev);
            if (isSensitiveCognitionText(preview))
                return;
            const sender = ev.sender !== null && typeof ev.sender === 'object'
                ? ev.sender
                : {};
            const rawSenderName = [sender.card, sender.nickname]
                .find((v) => typeof v === 'string' && v.trim() !== '') ?? '群友';
            const senderName = sanitizePreview(rawSenderName).slice(0, 24) || '群友';
            const timestampMs = now();
            const entry = Object.freeze({
                senderId,
                senderName,
                preview,
                timestampMs
            });
            await enqueueGroupUpdate(groupId, async () => {
                for (const targetId of targets.slice(0, 10)) {
                    const key = recordKey(groupId, targetId);
                    const existing = parseJsonArray(await options.redis.get(key));
                    const updated = [entry, ...existing].slice(0, MAX_RECORDS_PER_USER);
                    await options.redis.set(key, JSON.stringify(updated), { EX: TTL_SECONDS });
                    await trackGroupUser(groupId, targetId);
                }
            });
        },
        async list(groupId, userId) {
            const g = normalizeNumericId(groupId);
            const u = normalizeNumericId(userId);
            if (g === '' || u === '')
                return Object.freeze([]);
            const rows = parseJsonArray(await options.redis.get(recordKey(g, u)));
            const cutoff = now() - TTL_SECONDS * 1_000;
            return Object.freeze(rows.filter(r => r !== null && typeof r === 'object' && typeof r.timestampMs === 'number' && r.timestampMs >= cutoff)
                .slice(0, MAX_RECORDS_PER_USER));
        },
        async clearUser(groupId, userId) {
            const g = normalizeNumericId(groupId);
            const u = normalizeNumericId(userId);
            if (g === '' || u === '')
                return 0;
            const existing = await this.list(g, u);
            await options.redis.del(recordKey(g, u));
            return existing.length;
        },
        async clearGroup(groupId) {
            const g = normalizeNumericId(groupId);
            if (g === '')
                return 0;
            const usersKey = groupUsersKey(g);
            const users = parseJsonArray(await options.redis.get(usersKey));
            let cleared = 0;
            for (const uid of users) {
                const normalized = normalizeNumericId(uid);
                if (normalized === '')
                    continue;
                await options.redis.del(recordKey(g, normalized));
                cleared += 1;
            }
            await options.redis.del(usersKey);
            return cleared;
        }
    });
}
let configuredAtMePort = null;
function hasFunctionProp(value, key) {
    if (value === null || typeof value !== 'object' || utilTypes.isProxy(value))
        return false;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    return desc !== undefined && Object.hasOwn(desc, 'value') &&
        typeof desc.value === 'function' && !utilTypes.isProxy(desc.value);
}
export function configureProductionAtMePortV1(port) {
    if (configuredAtMePort !== null ||
        !hasFunctionProp(port, 'observe') ||
        !hasFunctionProp(port, 'handleQuery') ||
        !hasFunctionProp(port, 'handleClearSelf') ||
        !hasFunctionProp(port, 'handleClearAll')) {
        throw new Error('艾特记录端口已配置或无效。');
    }
    configuredAtMePort = port;
}
export function createYunzaiAtMePort(tracker) {
    const isAdminOrOwnerOrMaster = async (event, groupId, userId) => {
        if (event.isMaster === true)
            return true;
        const bot = event.bot !== null && typeof event.bot === 'object' ? event.bot : undefined;
        if (typeof bot?.getGroupMemberInfo === 'function') {
            try {
                const info = await bot.getGroupMemberInfo
                    .call(bot, Number(groupId) || groupId, Number(userId) || userId, true);
                const role = typeof info?.role === 'string' ? info.role : '';
                if (role === 'admin' || role === 'owner')
                    return true;
                if (role !== '')
                    return false;
            }
            catch { /* fall through to sender role */ }
        }
        const sender = event.sender !== null && typeof event.sender === 'object'
            ? event.sender
            : {};
        return sender.role === 'admin' || sender.role === 'owner';
    };
    return Object.freeze({
        observe(event) {
            void tracker.observeGroupEvent(event).catch(() => undefined);
        },
        async handleQuery(input) {
            const ev = input.event !== null && typeof input.event === 'object' ? input.event : null;
            if (ev === null || ev.isGroup !== true) {
                await input.replyText('请在群聊中查询艾特记录。');
                return true;
            }
            const groupId = normalizeNumericId(ev.group_id);
            const selfId = normalizeNumericId(ev.user_id ?? ev.sender?.user_id);
            if (groupId === '' || selfId === '') {
                await input.replyText('无法识别当前群或成员身份。');
                return true;
            }
            const asksOther = /(?:他|她|它)/.test(input.text);
            const botSelfId = normalizeNumericId(ev.self_id ?? ev.bot?.uin);
            const mentioned = extractAtTargetIds(ev).filter(id => id !== botSelfId);
            const targetId = asksOther && mentioned.length > 0 ? mentioned[0] : selfId;
            const label = targetId === selfId ? '你' : 'Ta';
            const records = await tracker.list(groupId, targetId);
            await input.replyText(formatAtMeList(label, records));
            return true;
        },
        async handleClearSelf(input) {
            const ev = input.event !== null && typeof input.event === 'object' ? input.event : null;
            if (ev === null || ev.isGroup !== true) {
                await input.replyText('请在群聊中清除艾特记录。');
                return true;
            }
            const groupId = normalizeNumericId(ev.group_id);
            const selfId = normalizeNumericId(ev.user_id ?? ev.sender?.user_id);
            if (groupId === '' || selfId === '') {
                await input.replyText('无法识别当前群或成员身份。');
                return true;
            }
            const count = await tracker.clearUser(groupId, selfId);
            await input.replyText(count > 0 ? `已清除你在本群的 ${count} 条艾特记录。` : '你在本群暂无可清除的艾特记录。');
            return true;
        },
        async handleClearAll(input) {
            const ev = input.event !== null && typeof input.event === 'object' ? input.event : null;
            if (ev === null || ev.isGroup !== true) {
                await input.replyText('请在群聊中清除艾特记录。');
                return true;
            }
            const groupId = normalizeNumericId(ev.group_id);
            const selfId = normalizeNumericId(ev.user_id ?? ev.sender?.user_id);
            if (groupId === '' || selfId === '') {
                await input.replyText('无法识别当前群或成员身份。');
                return true;
            }
            const allowed = await isAdminOrOwnerOrMaster(ev, groupId, selfId);
            if (!allowed) {
                await input.replyText('仅群管理员、群主或机器人主人可以清除全群艾特记录。');
                return true;
            }
            const usersCleared = await tracker.clearGroup(groupId);
            await input.replyText(usersCleared > 0 ? `已清除本群 ${usersCleared} 位成员的艾特记录。` : '本群暂无艾特记录。');
            return true;
        }
    });
}
export function productionAtMeGatewayV1() {
    return Object.freeze({
        observe(event) {
            try {
                configuredAtMePort?.observe(event);
            }
            catch { /* passive side channel must never throw to host */ }
        },
        async handleQuery(input) {
            if (configuredAtMePort === null) {
                await input.replyText('艾特记录服务尚未初始化。');
                return true;
            }
            return await configuredAtMePort.handleQuery(input);
        },
        async handleClearSelf(input) {
            if (configuredAtMePort === null) {
                await input.replyText('艾特记录服务尚未初始化。');
                return true;
            }
            return await configuredAtMePort.handleClearSelf(input);
        },
        async handleClearAll(input) {
            if (configuredAtMePort === null) {
                await input.replyText('艾特记录服务尚未初始化。');
                return true;
            }
            return await configuredAtMePort.handleClearAll(input);
        }
    });
}
