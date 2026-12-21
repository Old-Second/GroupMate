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
async function fetchWordcloudHistory(event, groupId, now, durationHours, userId, options = {}) {
    if (!groupId)
        throw new Error('no valid group id');
    const group = event.bot.pickGroup(groupId, true);
    const latestChat = await group.getChatHistory(undefined, 1);
    if (!latestChat || latestChat.length === 0)
        return [];
    let seq = latestChat[0]?.seq;
    const chats = [...latestChat];
    const { startMs, endMs } = resolveWordcloudTimeWindow(now, durationHours);
    while (seq !== undefined &&
        isTimestampInDateRange(chats[0]?.time, startMs, endMs) &&
        isTimestampInDateRange(chats[chats.length - 1]?.time, startMs, endMs)) {
        const page = await group.getChatHistory(seq, 20);
        if (!page || page.length === 0)
            break;
        if (page.length === 1 && chats[0]?.seq === page[0]?.seq)
            break;
        chats.push(...page);
        chats.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
        seq = page[0]?.seq;
        if (!seq)
            break;
        if (options.debug) {
            options.logger?.info?.(`拉取到${page.length}条聊天记录，当前已累计获取${chats.length}条聊天记录，继续拉...`);
        }
    }
    let filtered = chats.filter(chat => isTimestampInDateRange(chat.time, startMs, endMs));
    if (userId !== undefined) {
        filtered = filtered.filter(chat => chat.sender?.user_id === userId);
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
    const stopWords = new Set(fs.readFileSync(stopWordsPath, 'utf8').split('\n'));
    const topK = rankWordcloudKeywords(chats, (text, topN) => jieba.extract(text, topN), stopWords, 100);
    deps.logger?.mark?.('分词统计完成，绘制词云中...');
    const list = JSON.stringify(topK);
    if (deps.debug)
        deps.logger?.info?.(list);
    return await deps.render(event, pluginDirectoryName, 'wordcloud/index', { list }, { retType: 'base64' });
}
