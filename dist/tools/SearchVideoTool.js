import { readResourceKeys } from '../agent/tools/resource-key.js';
import { httpUrl } from './search-result-support.js';
import { boundedJson, boundedText, clampInteger, fixedOriginPolicy, invalidArguments, isToolResult, parseJsonResponse, readOnlyDefinition, request, textResult, upstreamFailure } from './query-tool-support.js';
const BILIBILI_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BUVID_TTL_MS = 6 * 60 * 60 * 1_000;
export function bilibiliVideoId(value) {
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || !['www.bilibili.com', 'bilibili.com', 'm.bilibili.com'].includes(url.hostname) ||
            url.username !== '' || url.password !== '' || url.port !== '')
            return null;
        return /^\/video\/(BV[A-Za-z0-9]{10})(?:\/|$)/.exec(url.pathname)?.[1] ?? null;
    }
    catch {
        return null;
    }
}
function normalizeCoverUrl(raw) {
    if (typeof raw !== 'string')
        return undefined;
    const trimmed = raw.trim();
    if (trimmed === '')
        return undefined;
    const candidate = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
    return httpUrl(candidate) ?? undefined;
}
const inputSchema = {
    type: 'object', properties: { keyword: { type: 'string' }, limit: { type: 'integer' } },
    required: ['keyword', 'limit'], additionalProperties: false
};
export function createSearchVideoTool(options) {
    const api = fixedOriginPolicy('https://api.bilibili.com', [
        '/x/web-interface/search/type',
        '/x/frontend/finger/spi'
    ]);
    let cachedCookie = '';
    let cachedCookieExpiresAt = 0;
    const fetchBuvidCookie = async (signal) => {
        const spi = await request(options.policyFetch, {
            url: `${api.origin}/x/frontend/finger/spi`,
            policy: api.policy, timeoutMs: 4_000, signal,
            headers: {
                referer: 'https://www.bilibili.com',
                'user-agent': BILIBILI_BROWSER_UA,
                accept: 'application/json, text/plain, */*'
            }
        });
        if (isToolResult(spi))
            return '';
        const spiJson = parseJsonResponse(spi);
        if (isToolResult(spiJson) || spiJson === null || typeof spiJson !== 'object')
            return '';
        const data = spiJson.data;
        if (data === null || typeof data !== 'object')
            return '';
        const b3 = typeof data.b_3 === 'string' ? data.b_3 : '';
        const b4 = typeof data.b_4 === 'string' ? data.b_4 : '';
        const parts = [];
        if (b3 !== '' && /^[\w.~=-]{8,256}$/.test(b3))
            parts.push(`buvid3=${b3}`);
        if (b4 !== '' && /^[\w.~=-]{8,256}$/.test(b4))
            parts.push(`buvid4=${b4}`);
        const cookie = parts.join('; ');
        if (cookie !== '') {
            cachedCookie = cookie;
            cachedCookieExpiresAt = Date.now() + BUVID_TTL_MS;
        }
        return cookie;
    };
    const queryBilibiliSearch = async (keyword, signal, cookie) => {
        return await request(options.policyFetch, {
            url: `${api.origin}/x/web-interface/search/type?keyword=${encodeURIComponent(keyword)}&search_type=video`,
            policy: api.policy, timeoutMs: 5_000, signal,
            headers: {
                referer: 'https://www.bilibili.com',
                'user-agent': BILIBILI_BROWSER_UA,
                accept: 'application/json, text/plain, */*',
                ...(cookie !== '' ? { cookie } : {})
            }
        });
    };
    return readOnlyDefinition({
        name: 'searchVideo', description: '按关键词搜索哔哩哔哩公开视频；接口不可用时使用网页检索，返回可分享的 BV 标识。',
        inputSchema, network: 'fixed_hosts', retrySafe: false, timeoutMs: 20_000,
        resourceKeys: input => readResourceKeys('searchVideo', input),
        execute: async (input, context) => {
            const keyword = String(input.keyword ?? '').trim();
            const limit = clampInteger(input.limit, 1, 5, 5);
            if (keyword === '')
                return invalidArguments('视频搜索关键词不能为空。');
            const activeCookie = Date.now() < cachedCookieExpiresAt ? cachedCookie : '';
            let response = await queryBilibiliSearch(keyword, context.signal, activeCookie);
            let parsed = isToolResult(response) ? response : parseJsonResponse(response);
            const needsBuvidRetry = !context.signal.aborted && ((!isToolResult(response) && response.status === 412) ||
                (!isToolResult(parsed) && parsed !== null && typeof parsed === 'object' &&
                    parsed.code === -412));
            if (needsBuvidRetry) {
                const freshCookie = await fetchBuvidCookie(context.signal);
                if (freshCookie !== '' && !context.signal.aborted) {
                    response = await queryBilibiliSearch(keyword, context.signal, freshCookie);
                    parsed = isToolResult(response) ? response : parseJsonResponse(response);
                }
            }
            const data = parsed !== null && typeof parsed === 'object'
                ? parsed.data : undefined;
            const rows = data !== null && typeof data === 'object' && Array.isArray(data.result)
                ? data.result : [];
            const videos = rows.flatMap(item => {
                const value = item !== null && typeof item === 'object' ? item : {};
                const id = boundedText(value.bvid, 100);
                if (!/^BV[A-Za-z0-9]{10}$/.test(id))
                    return [];
                const cover = normalizeCoverUrl(value.pic);
                const duration = typeof value.duration === 'string' && value.duration.trim() !== ''
                    ? boundedText(value.duration, 32)
                    : undefined;
                const like = typeof value.like === 'number' && Number.isFinite(value.like) ? value.like : undefined;
                return [{
                        id, title: boundedText(value.title, 300).replace(/<[^>]*>/g, ''),
                        author: boundedText(value.author, 200), play: value.play,
                        ...(like === undefined ? {} : { like }),
                        ...(duration === undefined ? {} : { duration }),
                        ...(cover === undefined ? {} : { cover }),
                        publishedAt: value.pubdate, source: 'bilibili'
                    }];
            }).slice(0, limit);
            if (!isToolResult(parsed) && parsed?.code !== undefined &&
                parsed.code !== 0)
                videos.length = 0;
            if (videos.length > 0)
                return textResult(boundedJson(videos));
            if (context.signal.aborted)
                return isToolResult(parsed) ? parsed : upstreamFailure('视频搜索已取消。', false);
            if (options.fallbackSearch === undefined) {
                return isToolResult(parsed) ? parsed : upstreamFailure('视频搜索暂时没有结果。', false);
            }
            const fallback = await options.fallbackSearch.execute({
                q: `site:bilibili.com/video/ ${keyword}`, num: 8
            }, context);
            if (fallback.status !== 'success')
                return fallback;
            try {
                const text = fallback.content.find(item => item.type === 'text');
                const results = text?.type === 'text' ? JSON.parse(text.text).results : [];
                const seen = new Set();
                const matches = (Array.isArray(results) ? results : []).flatMap((row) => {
                    const id = bilibiliVideoId(typeof row?.url === 'string' ? row.url : '');
                    if (id === null || seen.has(id))
                        return [];
                    seen.add(id);
                    return [{ id, title: boundedText(row.title, 300).replace(/<[^>]*>/g, ''),
                            url: `https://www.bilibili.com/video/${id}`, source: 'web_search' }];
                }).slice(0, limit);
                return matches.length > 0 ? textResult(boundedJson(matches)) : upstreamFailure('未找到可分享的公开视频，请换一个关键词。', false);
            }
            catch {
                return upstreamFailure('视频搜索暂时不可用。', false);
            }
        }
    });
}
