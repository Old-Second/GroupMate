import fs from 'node:fs';
import { pluginDirectoryName, resolvePluginPath } from './plugin-context.js';
export function isTimestampInDateRange(timestampSeconds, startMs, endMs) {
    if (!timestampSeconds)
        return false;
    const ms = timestampSeconds * 1_000;
    return ms >= startMs && ms < endMs;
}
export function resolveWordcloudTimeWindow(now, durationHours = 0) {
    const endMs = now.getTime();
    if (durationHours > 0) {
        return {
            startMs: endMs - durationHours * 60 * 60 * 1_000,
            endMs
        };
    }
    const startOfDay = new Date(endMs);
    startOfDay.setHours(0, 0, 0, 0);
    return {
        startMs: startOfDay.getTime(),
        endMs
    };
}
export function rankWordcloudKeywords(chats, extractKeywords, stopWords, topK = 100) {
    const counts = new Map();
    for (const chat of chats) {
        const text = (chat.message ?? [])
            .filter(segment => segment.type === 'text')
            .map(segment => `${segment.text ?? ''}`)
            .join('')
            .trim();
        if (!text)
            continue;
        for (const entry of extractKeywords(text, 2)) {
            const keyword = entry.keyword;
            if (stopWords.has(keyword))
                continue;
            counts.set(keyword, (counts.get(keyword) ?? 0) + 1);
        }
    }
    return [...counts.entries()]
        .filter(([, count]) => count > 2)
        .sort((left, right) => right[1] - left[1])
        .slice(0, topK);
}
const WORDCLOUD_MAX_PAGES = 150;
const WORDCLOUD_MAX_MESSAGES = 5_000;
const stopWordsCache = new Map();
async function loadStopWords(stopWordsPath) {
    const cached = stopWordsCache.get(stopWordsPath);
    if (cached !== undefined)
        return cached;
    const content = await fs.promises.readFile(stopWordsPath, 'utf8');
    const words = new Set(content.split(/\r?\n/).map(line => line.trim()).filter(Boolean));
    if (stopWordsCache.size >= 8) {
        const oldest = stopWordsCache.keys().next().value;
        if (oldest !== undefined)
            stopWordsCache.delete(oldest);
    }
    stopWordsCache.set(stopWordsPath, words);
    return words;
}
function wordcloudMessageKey(chat) {
    if (chat.seq !== undefined && chat.seq !== null)
        return `seq:${String(chat.seq)}`;
    const text = (chat.message ?? [])
        .filter(seg => seg.type === 'text')
        .map(seg => `${seg.text ?? ''}`)
        .join('');
    return `fb:${String(chat.time ?? 0)}:${String(chat.sender?.user_id ?? '')}:${text}`;
}
async function fetchWordcloudHistory(event, groupId, now, durationHours, userId, options = {}) {
    if (!groupId)
        throw new Error('no valid group id');
    const group = event.bot.pickGroup(groupId, true);
    const latestChat = await group.getChatHistory(undefined, 1);
    if (!latestChat || latestChat.length === 0)
        return [];
    let seq = latestChat[0]?.seq;
    const seen = new Set();
    const chats = [];
    for (const item of latestChat) {
        const k = wordcloudMessageKey(item);
        if (!seen.has(k)) {
            seen.add(k);
            chats.push(item);
        }
    }
    const { startMs, endMs } = resolveWordcloudTimeWindow(now, durationHours);
    let oldestTime = latestChat[0]?.time;
    for (let pageIndex = 0; pageIndex < WORDCLOUD_MAX_PAGES && chats.length < WORDCLOUD_MAX_MESSAGES; pageIndex += 1) {
        if (seq === undefined || !isTimestampInDateRange(oldestTime, startMs, endMs))
            break;
        const page = await group.getChatHistory(seq, 20);
        if (!page || page.length === 0)
            break;
        let added = 0;
        for (const item of page) {
            const k = wordcloudMessageKey(item);
            if (!seen.has(k)) {
                seen.add(k);
                chats.push(item);
                added += 1;
            }
            if (item.time !== undefined && (oldestTime === undefined || item.time < oldestTime)) {
                oldestTime = item.time;
            }
        }
        const nextSeq = page[0]?.seq;
        if (nextSeq === undefined || nextSeq === seq || (typeof nextSeq === 'number' && typeof seq === 'number' && nextSeq >= seq) || added === 0) {
            break;
        }
        seq = nextSeq;
        if (options.debug) {
            options.logger?.info?.(`拉取到${page.length}条聊天记录，当前已累计获取${chats.length}条聊天记录，继续拉...`);
        }
    }
    chats.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
    let filtered = chats.filter(chat => isTimestampInDateRange(chat.time, startMs, endMs));
    if (userId !== undefined) {
        const targetUser = String(userId);
        filtered = filtered.filter(chat => String(chat.sender?.user_id ?? '') === targetUser);
    }
    return filtered;
}
let jiebaLoaded = false;
async function loadOptionalJieba() {
    try {
        const mod = await import('@node-rs/jieba');
        return (mod.default ?? mod);
    }
    catch {
        return null;
    }
}
export async function makeWordcloud(event, groupId, durationHours = 0, userId, deps = { render: async () => '' }) {
    const jieba = deps.jieba ?? await loadOptionalJieba();
    if (!jieba) {
        throw new Error('未安装node-rs/jieba，娱乐功能-词云统计不可用');
    }
    if (!jiebaLoaded) {
        jieba.load();
        jiebaLoaded = true;
    }
    const chats = await fetchWordcloudHistory(event, groupId, new Date(), durationHours, userId, {
        debug: deps.debug,
        logger: deps.logger
    });
    const durationLabel = durationHours > 0 ? `${durationHours}小时` : '今日';
    deps.logger?.mark?.(`聊天记录拉取完成，获取到${durationLabel}内${chats.length}条聊天记录，准备分词中`);
    const stopWordsPath = deps.stopWordsPath ?? resolvePluginPath('utils', 'wordcloud', 'cn_stopwords.txt');
    const stopWords = await loadStopWords(stopWordsPath);
    const topK = rankWordcloudKeywords(chats, (text, topN) => jieba.extract(text, topN), stopWords, 100);
    deps.logger?.mark?.('分词统计完成，绘制词云中...');
    const list = JSON.stringify(topK);
    if (deps.debug)
        deps.logger?.info?.(list);
    return await deps.render(event, pluginDirectoryName, 'wordcloud/index', { list }, { retType: 'base64' });
}
