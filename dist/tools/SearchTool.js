import { readResourceKeys } from '../agent/tools/resource-key.js';
import { clipText, httpUrl, urlIdentity } from './search-result-support.js';
import { clampInteger, configurationFailure, fixedOriginPolicy, invalidArguments, isToolResult, parseJsonResponse, readOnlyDefinition, request, textResult, upstreamFailure } from './query-tool-support.js';
const ALLOWED_TOPICS = new Set(['general', 'news', 'finance']);
const ALLOWED_TIME_RANGES = new Set(['day', 'week', 'month', 'year']);
const ALLOWED_DEPTHS = new Set(['basic', 'advanced']);
const inputSchema = {
    type: 'object',
    properties: {
        q: { type: 'string' },
        num: { type: 'integer' },
        topic: { type: 'string', enum: ['', 'general', 'news', 'finance'] },
        timeRange: { type: 'string', enum: ['', 'day', 'week', 'month', 'year'] },
        searchDepth: { type: 'string', enum: ['', 'basic', 'advanced'] }
    },
    required: ['q', 'num', 'topic', 'timeRange', 'searchDepth'], additionalProperties: false
};
const OUTPUT_LIMIT_BYTES = 16 * 1024;
function normalizedResults(data, limit) {
    if (data === null || typeof data !== 'object')
        return { results: [], truncated: false };
    const record = data;
    const source = Array.isArray(record.results)
        ? record.results
        : Array.isArray(record.data)
            ? record.data
            : (record.webPages !== null && typeof record.webPages === 'object' &&
                Array.isArray(record.webPages.value))
                ? record.webPages.value
                : [];
    let truncated = source.length > limit;
    const clip = (value, size) => {
        const text = clipText(value, size);
        if (typeof value === 'string' && text !== value)
            truncated = true;
        return text;
    };
    const seen = new Set();
    const results = [];
    for (const item of source.slice(0, 64)) {
        if (results.length >= limit)
            break;
        if (item === null || typeof item !== 'object' || Array.isArray(item))
            continue;
        const value = item;
        // Keep citation URLs intact. A sliced URL is not a usable source.
        const url = httpUrl(value.url);
        if (url === null || seen.has(urlIdentity(url)))
            continue;
        seen.add(urlIdentity(url));
        results.push({
            title: clip(value.title ?? value.name, 200),
            url,
            content: clip(value.content ?? value.snippet ?? value.description, 1_000),
            publishedDate: clip(value.published_date ?? value.datePublished, 100)
        });
    }
    return { results, truncated };
}
function searchResult(data, limit) {
    const record = data !== null && typeof data === 'object' ? data : {};
    const normalized = normalizedResults(data, limit);
    const results = normalized.results;
    const answer = clipText(record.answer, 1000);
    let snippetLimit = 1000;
    let count = results.length;
    let truncated = normalized.truncated || (typeof record.answer === 'string' && answer !== record.answer);
    for (;;) {
        const result = textResult(JSON.stringify({
            answer: clipText(answer, snippetLimit),
            results: results.slice(0, count).map(item => ({ ...item, content: clipText(item.content, snippetLimit) })),
            truncated
        }));
        // The executor measures the whole JSON-encoded ToolResult, including the
        // escaped JSON text. Character counts understate Chinese/emoji output.
        if (Buffer.byteLength(JSON.stringify(result), 'utf8') <= OUTPUT_LIMIT_BYTES)
            return result;
        truncated = true;
        if (snippetLimit > 0)
            snippetLimit = Math.floor(snippetLimit / 2);
        else
            count--;
    }
}
export function createSearchTool(options) {
    const tavily = fixedOriginPolicy('https://api.tavily.com', ['/search']);
    const bing = fixedOriginPolicy('https://api.bing.microsoft.com', ['/v7.0/search']);
    const publicSearch = fixedOriginPolicy('https://serp.ikechan8370.com', [
        '/bing', '/google', '/baidu', '/duckduckgo'
    ]);
    return readOnlyDefinition({
        name: 'search',
        description: '搜索互联网公开信息；需要最新资料或不了解问题时直接使用，无需先问是否联网。num为1～8（通常3～5条）；topic可选空串/general/news/finance，timeRange可选空串/day/week/month/year，searchDepth可选空串/basic/advanced（默认传空串即可）。结果过长会缩短摘要并保留完整来源链接，truncated表示已压缩；先利用已有结果，不因压缩重复同一搜索。',
        inputSchema,
        network: 'fixed_hosts',
        maxOutputBytes: OUTPUT_LIMIT_BYTES,
        retrySafe: options.backend !== 'tavily' && options.backend !== 'deepseek',
        resourceKeys: input => readResourceKeys('search', input),
        execute: async (input, context) => {
            const q = String(input.q ?? '').trim();
            const num = clampInteger(input.num, 1, 8, 5);
            if (q === '')
                return invalidArguments('搜索关键词不能为空。');
            const deepseekReady = options.deepseekClient !== undefined && options.deepseekClient.isConfigured();
            const runDeepSeek = async () => {
                if (!deepseekReady || options.deepseekClient === undefined) {
                    return configurationFailure('搜索服务尚未配置。');
                }
                const ds = await options.deepseekClient.search({ query: q, count: num }, context.signal);
                if (!ds.ok)
                    return upstreamFailure(ds.message, ds.code === 'timeout' || ds.code === 'http_error');
                const mapped = {
                    results: ds.data.results.map(item => ({
                        title: item.title,
                        url: item.url,
                        content: item.summary || item.snippet || item.content
                    }))
                };
                return searchResult(mapped, num);
            };
            const runPrimaryNonDeepSeek = async (backend) => {
                let response;
                if (backend === 'tavily') {
                    if (options.tavilyApiKey === '')
                        return configurationFailure('搜索服务尚未配置。');
                    const rawTopic = typeof input.topic === 'string' ? input.topic.trim() : '';
                    const rawTimeRange = typeof input.timeRange === 'string' ? input.timeRange.trim() : '';
                    const rawDepth = typeof input.searchDepth === 'string' ? input.searchDepth.trim() : '';
                    const topic = ALLOWED_TOPICS.has(rawTopic) ? rawTopic : undefined;
                    const timeRange = ALLOWED_TIME_RANGES.has(rawTimeRange) ? rawTimeRange : undefined;
                    const searchDepth = ALLOWED_DEPTHS.has(rawDepth) ? rawDepth : 'basic';
                    const payload = {
                        query: q,
                        max_results: num,
                        search_depth: searchDepth,
                        include_answer: 'basic',
                        ...(topic === undefined ? {} : { topic }),
                        ...(timeRange === undefined ? {} : { time_range: timeRange })
                    };
                    response = await request(options.policyFetch, {
                        url: `${tavily.origin}/search`, policy: tavily.policy, timeoutMs: 10_000,
                        signal: context.signal, method: 'POST',
                        headers: { authorization: `Bearer ${options.tavilyApiKey}`, 'content-type': 'application/json' },
                        body: JSON.stringify(payload)
                    });
                }
                else if (backend === 'bing') {
                    if (options.bingApiKey === '')
                        return configurationFailure('搜索服务尚未配置。');
                    response = await request(options.policyFetch, {
                        url: `${bing.origin}/v7.0/search?q=${encodeURIComponent(q)}&mkt=zh-CN&count=${num}`,
                        policy: bing.policy, timeoutMs: 10_000, signal: context.signal,
                        headers: { 'ocp-apim-subscription-key': options.bingApiKey }
                    });
                }
                else {
                    response = await request(options.policyFetch, {
                        url: `${publicSearch.origin}/${options.publicSource}?q=${encodeURIComponent(q)}&lang=zh-CN&limit=${num}`,
                        policy: publicSearch.policy, timeoutMs: 10_000, signal: context.signal,
                        headers: { 'x-from-library': 'GroupMate' }
                    });
                }
                if (isToolResult(response))
                    return response;
                const parsed = parseJsonResponse(response);
                if (isToolResult(parsed))
                    return parsed;
                return searchResult(parsed, num);
            };
            if (options.backend === 'deepseek') {
                const primary = await runDeepSeek();
                if (primary.status === 'success' || context.signal.aborted)
                    return primary;
                const fallbackOrder = options.tavilyApiKey !== ''
                    ? ['tavily', 'public']
                    : options.bingApiKey !== '' ? ['bing', 'public'] : ['public'];
                for (const fb of fallbackOrder) {
                    if (context.signal.aborted)
                        return primary;
                    const attempted = await runPrimaryNonDeepSeek(fb);
                    if (attempted.status === 'success')
                        return attempted;
                }
                return primary;
            }
            const primary = await runPrimaryNonDeepSeek(options.backend);
            if (primary.status === 'success' || context.signal.aborted || !deepseekReady)
                return primary;
            const fallback = await runDeepSeek();
            return fallback.status === 'success' ? fallback : primary;
        }
    });
}
