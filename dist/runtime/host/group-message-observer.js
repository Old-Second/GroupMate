import { extractPlainChatText } from '../common-text-helpers.js';
// Track active detach callbacks in a WeakMap keyed by host Bot instead of setting a Symbol
// property on Bot: TRSS-Yunzai wraps global.Bot in a Proxy whose `get` trap stringifies
// missing keys (`不存在 Bot.${prop}`), which throws TypeError on Symbol reads.
const DETACH_MAP_KEY = Symbol.for('groupmate.hostGroupMessageObserverDetachMap');
const MAX_DEDUP_ENTRIES = 2_048;
const DEDUP_TTL_MS = 60_000;
function getDetachMap() {
    const host = globalThis;
    const existing = host[DETACH_MAP_KEY];
    if (existing instanceof WeakMap)
        return existing;
    const created = new WeakMap();
    host[DETACH_MAP_KEY] = created;
    return created;
}
function normalizeId(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
        return String(value);
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (/^[1-9][0-9]{0,31}$/u.test(trimmed))
            return trimmed;
    }
    return '';
}
function normalizeMessageId(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value !== 0)
        return String(value);
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed !== '' && trimmed.length <= 128)
            return trimmed;
    }
    return '';
}
function extractWebPreviewCandidateText(event) {
    const plain = extractPlainChatText(event);
    if (plain !== '')
        return plain;
    if (typeof event.msg === 'string' && event.msg.trim() !== '')
        return event.msg;
    if (typeof event.raw_message === 'string' && event.raw_message.trim() !== '')
        return event.raw_message;
    return '';
}
async function sendQuotedGroupPayload(event, segmentObj, content) {
    const seg = segmentObj !== null && typeof segmentObj === 'object'
        ? segmentObj
        : undefined;
    const msgId = event.message_id;
    const hasMsgId = msgId !== undefined && msgId !== null && String(msgId).trim() !== '';
    const payload = (hasMsgId && typeof seg?.reply === 'function')
        ? [seg.reply(msgId), content]
        : content;
    const group = event.group !== null && typeof event.group === 'object'
        ? event.group
        : undefined;
    if (typeof group?.sendMsg === 'function') {
        await group.sendMsg(payload);
        return;
    }
    if (typeof event.reply === 'function') {
        // Call single-arg reply so loader.reply (if it ran before async preview finished) does not double-prepend segment.reply.
        await event.reply(payload);
    }
}
function isEligibleGroupEvent(event) {
    if (event === null || typeof event !== 'object')
        return false;
    const ev = event;
    if (ev.post_type === 'message_sent')
        return false;
    if (ev.isGroup === false)
        return false;
    if (ev.message_type === 'private')
        return false;
    return true;
}
export function createGroupMessageObserverHub(options) {
    const now = options.now ?? (() => Date.now());
    const seenObjects = new WeakMap();
    const seenKeys = new Map();
    let attachedBot = null;
    let noticeAttached = false;
    const pruneSeenKeys = (nowMs) => {
        for (const [key, ts] of seenKeys) {
            if (nowMs - ts > DEDUP_TTL_MS)
                seenKeys.delete(key);
        }
        while (seenKeys.size > MAX_DEDUP_ENTRIES) {
            const oldest = seenKeys.keys().next().value;
            if (oldest === undefined)
                break;
            seenKeys.delete(oldest);
        }
    };
    const claim = (channel, event) => {
        if (event === null || typeof event !== 'object')
            return false;
        const ev = event;
        let objSet = seenObjects.get(ev);
        if (objSet?.has(channel))
            return false;
        const nowMs = now();
        const messageId = normalizeMessageId(ev.message_id);
        const groupId = normalizeId(ev.group_id);
        const selfId = normalizeId(ev.self_id ?? ev.bot?.uin);
        const key = messageId !== '' ? `${channel}:${selfId}:${groupId}:${messageId}` : '';
        if (key !== '') {
            const recordedAt = seenKeys.get(key);
            if (recordedAt !== undefined && nowMs - recordedAt <= DEDUP_TTL_MS) {
                if (objSet === undefined) {
                    objSet = new Set();
                    seenObjects.set(ev, objSet);
                }
                objSet.add(channel);
                return false;
            }
            if (seenKeys.size >= MAX_DEDUP_ENTRIES)
                pruneSeenKeys(nowMs);
            seenKeys.set(key, nowMs);
        }
        if (objSet === undefined) {
            objSet = new Set();
            seenObjects.set(ev, objSet);
        }
        objSet.add(channel);
        return true;
    };
    const observeChannel = (channel, event) => {
        if (!isEligibleGroupEvent(event))
            return;
        const handler = channel === 'sticker'
            ? options.onSticker
            : (channel === 'cognition' ? options.onCognition : options.onAtMe);
        if (handler === undefined)
            return;
        if (!claim(channel, event))
            return;
        try {
            handler(event);
        }
        catch { /* passive side channel must never break host or sibling observers */ }
    };
    const observeWebPreview = async (input) => {
        if (options.onWebPreview === undefined)
            return;
        if (!isEligibleGroupEvent(input.event))
            return;
        if (!claim('web_preview', input.event))
            return;
        try {
            await options.onWebPreview(input);
        }
        catch { /* passive side channel must never break host or sibling observers */ }
    };
    const handleRawGroupMessage = (event) => {
        if (!isEligibleGroupEvent(event))
            return;
        observeChannel('sticker', event);
        observeChannel('cognition', event);
        observeChannel('at_me', event);
        if (options.onWebPreview === undefined)
            return;
        const text = extractWebPreviewCandidateText(event);
        if (!/https?:\/\//i.test(text))
            return;
        const segObj = options.segment();
        const segImage = segObj !== null && typeof segObj === 'object'
            ? segObj.image
            : undefined;
        const autoInput = Object.freeze({
            event,
            text,
            replyText: async (reply) => {
                await sendQuotedGroupPayload(event, options.segment(), reply);
            },
            replyImage: async (buffer) => {
                if (typeof segImage !== 'function')
                    return;
                await sendQuotedGroupPayload(event, options.segment(), segImage(buffer));
            }
        });
        void observeWebPreview(autoInput).catch(() => undefined);
    };
    const handleRawGroupNotice = (event) => {
        if (options.onGroupNotice === undefined || event === null || typeof event !== 'object')
            return;
        try {
            options.onGroupNotice(event);
        }
        catch { /* passive side channel must never break host or sibling observers */ }
    };
    const detach = () => {
        const bot = attachedBot;
        if (bot === null)
            return;
        attachedBot = null;
        const detachNotice = noticeAttached;
        noticeAttached = false;
        try {
            if (typeof bot.off === 'function') {
                bot.off('message.group', handleRawGroupMessage);
                if (detachNotice)
                    bot.off('notice.group', handleRawGroupNotice);
            }
            else if (typeof bot.removeListener === 'function') {
                bot.removeListener('message.group', handleRawGroupMessage);
                if (detachNotice)
                    bot.removeListener('notice.group', handleRawGroupNotice);
            }
        }
        catch { /* best-effort listener detach during shutdown or reload */ }
        const detachMap = getDetachMap();
        if (detachMap.get(bot) === detach) {
            detachMap.delete(bot);
        }
    };
    const attach = () => {
        const rawBot = options.hostBot();
        if (rawBot === null || typeof rawBot !== 'object')
            return false;
        const bot = rawBot;
        if (typeof bot.on !== 'function')
            return false;
        const detachMap = getDetachMap();
        const priorDetach = detachMap.get(bot);
        if (priorDetach !== undefined) {
            try {
                priorDetach();
            }
            catch { /* ignore stale detach failure during hot reload */ }
        }
        if (attachedBot !== null)
            detach();
        bot.on('message.group', handleRawGroupMessage);
        if (options.onGroupNotice !== undefined) {
            bot.on('notice.group', handleRawGroupNotice);
            noticeAttached = true;
        }
        detachMap.set(bot, detach);
        attachedBot = bot;
        options.logger?.info(Object.freeze({ event: 'groupmate.host.group_observer', attached: true }));
        return true;
    };
    return Object.freeze({
        attach,
        detach,
        observeChannel,
        observeWebPreview
    });
}
