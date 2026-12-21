import { bilibiliHeaders, createBuvidCookieCache } from '../runtime/tools/bilibili-http.js';
import { readResourceKeys } from '../agent/tools/resource-key.js';
import { boundedJson, boundedText, fixedOriginPolicy, invalidArguments, isToolResult, parseJsonResponse, readOnlyDefinition, request, textResult, upstreamFailure } from './query-tool-support.js';
const inputSchema = {
    type: 'object',
    properties: { urlOrBvid: { type: 'string' } },
    required: ['urlOrBvid'],
    additionalProperties: false
};
function extractVideoId(raw) {
    const trimmed = raw.trim();
    const bv = /\b(BV[A-Za-z0-9]{10})\b/.exec(trimmed);
    if (bv !== null)
        return { bvid: bv[1] };
    const av = /^(?:av|https?:\/\/(?:www\.|m\.)?bilibili\.com\/video\/av)(\d{1,15})/i.exec(trimmed);
    if (av !== null)
        return { aid: av[1] };
    return null;
}
function formatDuration(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0)
        return '';
    const s = Math.floor(seconds);
    const mins = Math.floor(s / 60);
    const rem = s % 60;
    return `${mins}:${String(rem).padStart(2, '0')}`;
}
export function createBilibiliVideoTool(options) {
    const api = fixedOriginPolicy('https://api.bilibili.com', [
        '/x/web-interface/view',
        '/x/v2/reply/main',
        '/x/player/v2',
        '/x/frontend/finger/spi'
    ], ['application/json'], 512 * 1024);
    const shortLink = fixedOriginPolicy('https://b23.tv', ['/'], ['text/html', 'text/plain', 'application/octet-stream'], 64 * 1024);
    const cookies = createBuvidCookieCache(options.policyFetch, api.origin, api.policy);
    const resolveB23 = async (raw, signal) => {
        try {
            const parsed = new URL(raw);
            if (parsed.protocol !== 'https:' || parsed.hostname !== 'b23.tv')
                return raw;
            const response = await request(options.policyFetch, {
                url: parsed.href,
                policy: shortLink.policy,
                timeoutMs: 5_000,
                signal,
                headers: bilibiliHeaders()
            });
            if (!isToolResult(response) && response.finalUrl)
                return response.finalUrl;
        }
        catch {
            // Keep raw input if short-link expansion fails.
        }
        return raw;
    };
    return readOnlyDefinition({
        name: 'readBilibiliVideo',
        description: '只读读取 B 站视频（支持 BV 号、av 号、bilibili.com 或 b23.tv 链接）的标题、简介、播放互动数据、公开热评与可用字幕信息。',
        inputSchema,
        network: 'fixed_hosts',
        retrySafe: true,
        timeoutMs: 15_000,
        resourceKeys: input => readResourceKeys('readBilibiliVideo', input),
        execute: async (input, context) => {
            const raw = String(input.urlOrBvid ?? '').trim();
            if (raw === '')
                return invalidArguments('请提供 B 站视频 BV 号或链接。');
            const resolvedInput = raw.includes('b23.tv/') ? await resolveB23(raw, context.signal) : raw;
            const id = extractVideoId(resolvedInput);
            if (id === null)
                return invalidArguments('未能识别有效的 BV 号或 av 号。');
            const queryParam = id.bvid !== undefined
                ? `bvid=${encodeURIComponent(id.bvid)}`
                : `aid=${encodeURIComponent(id.aid)}`;
            let cookie = await cookies.get(context.signal);
            let viewRes = await request(options.policyFetch, {
                url: `${api.origin}/x/web-interface/view?${queryParam}`,
                policy: api.policy,
                timeoutMs: 6_000,
                signal: context.signal,
                headers: bilibiliHeaders(cookie)
            });
            let parsed = isToolResult(viewRes) ? viewRes : parseJsonResponse(viewRes);
            if (!context.signal.aborted && ((!isToolResult(viewRes) && viewRes.status === 412) ||
                (!isToolResult(parsed) && parsed?.code === -412))) {
                cookie = await cookies.refresh(context.signal);
                if (cookie !== '') {
                    viewRes = await request(options.policyFetch, {
                        url: `${api.origin}/x/web-interface/view?${queryParam}`,
                        policy: api.policy,
                        timeoutMs: 6_000,
                        signal: context.signal,
                        headers: bilibiliHeaders(cookie)
                    });
                    parsed = isToolResult(viewRes) ? viewRes : parseJsonResponse(viewRes);
                }
            }
            if (isToolResult(parsed))
                return parsed;
            const envelope = parsed;
            if (envelope.code !== 0 || envelope.data === null || typeof envelope.data !== 'object') {
                return upstreamFailure('暂时无法读取该 B 站视频信息。', false);
            }
            const data = envelope.data;
            const owner = data.owner !== null && typeof data.owner === 'object' ? data.owner : {};
            const stat = data.stat !== null && typeof data.stat === 'object' ? data.stat : {};
            const bvid = boundedText(data.bvid ?? id.bvid, 32);
            const aid = typeof data.aid === 'number' && Number.isSafeInteger(data.aid) ? data.aid : null;
            const cid = typeof data.cid === 'number' && Number.isSafeInteger(data.cid) ? data.cid : null;
            const hotComments = [];
            if (aid !== null && !context.signal.aborted) {
                const replyRes = await request(options.policyFetch, {
                    url: `${api.origin}/x/v2/reply/main?type=1&oid=${aid}&mode=3&ps=5`,
                    policy: api.policy,
                    timeoutMs: 5_000,
                    signal: context.signal,
                    headers: bilibiliHeaders(cookie)
                });
                const replyParsed = isToolResult(replyRes) ? null : parseJsonResponse(replyRes);
                if (replyParsed !== null && !isToolResult(replyParsed)) {
                    const rData = replyParsed.data;
                    const replies = rData !== null && typeof rData === 'object' && Array.isArray(rData.replies)
                        ? rData.replies
                        : [];
                    for (const item of replies.slice(0, 5)) {
                        if (item === null || typeof item !== 'object')
                            continue;
                        const r = item;
                        const member = r.member !== null && typeof r.member === 'object' ? r.member : {};
                        const content = r.content !== null && typeof r.content === 'object' ? r.content : {};
                        const text = boundedText(content.message, 200);
                        if (text === '')
                            continue;
                        hotComments.push({
                            author: boundedText(member.uname, 40) || '观众',
                            text,
                            likes: typeof r.like === 'number' && Number.isFinite(r.like) ? r.like : 0
                        });
                    }
                }
            }
            let subtitleLanguages = [];
            if (bvid !== '' && cid !== null && !context.signal.aborted) {
                const subRes = await request(options.policyFetch, {
                    url: `${api.origin}/x/player/v2?bvid=${encodeURIComponent(bvid)}&cid=${cid}`,
                    policy: api.policy,
                    timeoutMs: 4_000,
                    signal: context.signal,
                    headers: bilibiliHeaders(cookie)
                });
                const subParsed = isToolResult(subRes) ? null : parseJsonResponse(subRes);
                if (subParsed !== null && !isToolResult(subParsed)) {
                    const pData = subParsed.data;
                    const subObj = pData !== null && typeof pData === 'object' ? pData.subtitle : null;
                    const list = subObj !== null && typeof subObj === 'object' && Array.isArray(subObj.subtitles)
                        ? subObj.subtitles
                        : [];
                    subtitleLanguages = list
                        .map(item => (item !== null && typeof item === 'object' ? boundedText(item.lan_doc, 24) : ''))
                        .filter(Boolean)
                        .slice(0, 5);
                }
            }
            return textResult(boundedJson({
                bvid,
                url: bvid !== '' ? `https://www.bilibili.com/video/${bvid}` : '',
                title: boundedText(data.title, 200),
                author: boundedText(owner.name, 64),
                duration: formatDuration(data.duration),
                description: boundedText(data.desc, 600),
                stats: {
                    view: typeof stat.view === 'number' ? stat.view : 0,
                    like: typeof stat.like === 'number' ? stat.like : 0,
                    coin: typeof stat.coin === 'number' ? stat.coin : 0,
                    favorite: typeof stat.favorite === 'number' ? stat.favorite : 0,
                    reply: typeof stat.reply === 'number' ? stat.reply : 0
                },
                ...(subtitleLanguages.length > 0 ? { subtitles: subtitleLanguages } : {}),
                ...(hotComments.length > 0 ? { hotComments } : {})
            }));
        }
    });
}
