import { NetworkPolicy } from '../agent/tools/network-policy.js';
import { readResourceKeys } from '../agent/tools/resource-key.js';
import { httpUrl } from './search-result-support.js';
import { clipToolTextByBytes, decodeText, isToolResult, openWebPolicy, readOnlyDefinition, request, textResult, upstreamFailure } from './query-tool-support.js';
const WEBSITE_HTTP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const inputSchema = {
    type: 'object', properties: { url: { type: 'string' } },
    required: ['url'], additionalProperties: false
};
function decodeEntities(text) {
    return text
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, '\'');
}
function resolvePublicLink(rawHref, baseUrl) {
    const trimmed = decodeEntities(rawHref).trim();
    if (trimmed === '' || /^(?:(?:javascript|data|mailto|tel):|#)/i.test(trimmed))
        return null;
    try {
        const resolved = new URL(trimmed, baseUrl).href;
        return httpUrl(resolved);
    }
    catch {
        return null;
    }
}
const NOISE_BLOCK_TAGS = ['script', 'style', 'noscript', 'svg', 'head', 'figure'];
// Linear-time HTML block and comment stripping to prevent quadratic ReDoS on unclosed tags.
function stripHtmlCommentsAndNoiseBlocks(html) {
    const lower = html.toLowerCase();
    const parts = [];
    let pos = 0;
    const len = html.length;
    while (pos < len) {
        const lt = lower.indexOf('<', pos);
        if (lt < 0) {
            parts.push(html.slice(pos));
            break;
        }
        if (lt > pos)
            parts.push(html.slice(pos, lt));
        if (lower.startsWith('<!--', lt)) {
            const end = lower.indexOf('-->', lt + 4);
            parts.push(' ');
            pos = end < 0 ? len : end + 3;
            continue;
        }
        let matchedBlock = null;
        for (const tag of NOISE_BLOCK_TAGS) {
            if (lower.startsWith(`<${tag}`, lt)) {
                const after = lower.charCodeAt(lt + 1 + tag.length);
                if (after === 62 || after === 32 || after === 9 || after === 10 || after === 13 || after === 47) {
                    matchedBlock = tag;
                    break;
                }
            }
        }
        if (matchedBlock !== null) {
            const openEnd = lower.indexOf('>', lt);
            if (openEnd < 0) {
                parts.push(' ');
                break;
            }
            if (lower.charCodeAt(openEnd - 1) === 47) {
                parts.push(' ');
                pos = openEnd + 1;
                continue;
            }
            const closeTag = `</${matchedBlock}`;
            let searchFrom = openEnd + 1;
            let closedAt = -1;
            while (searchFrom < len) {
                const cand = lower.indexOf(closeTag, searchFrom);
                if (cand < 0)
                    break;
                const endGt = lower.indexOf('>', cand + closeTag.length);
                if (endGt < 0)
                    break;
                const after = lower.charCodeAt(cand + closeTag.length);
                if (after === 62 || after === 32 || after === 9 || after === 10 || after === 13) {
                    closedAt = endGt + 1;
                    break;
                }
                searchFrom = cand + closeTag.length;
            }
            parts.push(' ');
            pos = closedAt < 0 ? len : closedAt;
            continue;
        }
        parts.push('<');
        pos = lt + 1;
    }
    return parts.join('');
}
function replaceAnchorsLinear(html, baseUrl) {
    const lower = html.toLowerCase();
    const parts = [];
    let pos = 0;
    const len = html.length;
    while (pos < len) {
        const start = lower.indexOf('<a', pos);
        if (start < 0) {
            parts.push(html.slice(pos));
            break;
        }
        const nextChar = lower.charCodeAt(start + 2);
        if (nextChar !== 32 && nextChar !== 9 && nextChar !== 10 && nextChar !== 13 && nextChar !== 62) {
            parts.push(html.slice(pos, start + 2));
            pos = start + 2;
            continue;
        }
        const openEnd = lower.indexOf('>', start + 2);
        if (openEnd < 0) {
            parts.push(html.slice(pos));
            break;
        }
        const closeStart = lower.indexOf('</a>', openEnd + 1);
        if (closeStart < 0) {
            parts.push(html.slice(pos));
            break;
        }
        if (start > pos)
            parts.push(html.slice(pos, start));
        const attrs = html.slice(start + 2, openEnd);
        const inner = html.slice(openEnd + 1, closeStart);
        const label = decodeEntities(inner.replace(/<[^>]{0,2000}>/g, ' ').replace(/\s+/g, ' ').trim());
        const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
        const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '';
        const resolved = baseUrl !== '' ? resolvePublicLink(rawHref, baseUrl) : httpUrl(decodeEntities(rawHref).trim());
        if (resolved === null)
            parts.push(label === '' ? ' ' : ` ${label} `);
        else if (label === '' || label === resolved)
            parts.push(` ${resolved} `);
        else
            parts.push(` ${label} (${resolved}) `);
        pos = closeStart + 4;
    }
    return parts.join('');
}
export function cleanHtml(html, baseUrl = '') {
    const withoutBlocks = stripHtmlCommentsAndNoiseBlocks(html);
    const withLinks = replaceAnchorsLinear(withoutBlocks, baseUrl);
    const withoutNoise = withLinks
        // Preserve public image references (excluding data: URIs)
        .replace(/<img\b([^>]*)>/gi, (_full, attrs) => {
        const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
        const rawSrc = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? '';
        const resolved = baseUrl !== '' ? resolvePublicLink(rawSrc, baseUrl) : httpUrl(decodeEntities(rawSrc).trim());
        if (resolved === null)
            return ' ';
        const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
        const alt = decodeEntities((altMatch?.[1] ?? altMatch?.[2] ?? '').trim()).slice(0, 80);
        return alt !== '' ? ` [图: ${alt}](${resolved}) ` : ` [图](${resolved}) `;
    })
        .replace(/<\/?(?:h[1-6]|p|div|li|tr|br|article|section|blockquote)\b[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, ' ');
    return decodeEntities(withoutNoise)
        .replace(/[ \t\r\f\v]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
export function createWebsiteTool(options) {
    return readOnlyDefinition({
        name: 'website', description: '读取公开网页或文本 API 的正文内容（保留主要链接与图片地址）。',
        inputSchema, network: 'open_http', timeoutMs: 20_000, retrySafe: true,
        resourceKeys: input => readResourceKeys('website', input),
        execute: async (input, context) => {
            const targetUrl = String(input.url ?? '').trim();
            const deepseekReady = options.deepseekClient !== undefined && options.deepseekClient.isConfigured();
            const clip = (text) => clipToolTextByBytes(text, 14_000);
            const runDeepSeekFetch = async (authorizedByDirectFetch = false) => {
                if (!deepseekReady || options.deepseekClient === undefined)
                    return null;
                if (!authorizedByDirectFetch) {
                    try {
                        await new NetworkPolicy().authorize(targetUrl, openWebPolicy);
                    }
                    catch {
                        return null;
                    }
                }
                const fetched = await options.deepseekClient.fetchPage({ url: targetUrl }, context.signal);
                if (!fetched.ok)
                    return null;
                const header = fetched.data.title !== '' ? `# ${fetched.data.title}\n\n` : '';
                return textResult(clip(`${header}${fetched.data.content}`.trim()));
            };
            const runDirectFetch = async () => {
                const response = await request(options.policyFetch, {
                    url: targetUrl, policy: openWebPolicy, timeoutMs: 20_000,
                    signal: context.signal,
                    headers: {
                        'user-agent': WEBSITE_HTTP_UA,
                        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7'
                    }
                });
                if (isToolResult(response))
                    return { kind: 'error', result: response };
                if (response.status < 200 || response.status >= 300) {
                    return {
                        kind: 'http_error',
                        status: response.status,
                        result: upstreamFailure('网页服务暂时不可用。')
                    };
                }
                const raw = decodeText(response);
                const text = response.contentType === 'text/html' || response.contentType === 'application/xhtml+xml'
                    ? cleanHtml(raw, response.finalUrl || targetUrl)
                    : raw.trim();
                return { kind: 'ok', text, result: textResult(clip(text)) };
            };
            if (options.preferDeepSeekFetch === true && deepseekReady) {
                const dsResult = await runDeepSeekFetch();
                if (dsResult !== null)
                    return dsResult;
                if (context.signal.aborted)
                    return upstreamFailure('工具请求已取消。', false);
                return (await runDirectFetch()).result;
            }
            const direct = await runDirectFetch();
            if (context.signal.aborted)
                return direct.result;
            const shouldFallback = direct.kind === 'http_error'
                ? (direct.status === 403 || direct.status === 429 || direct.status >= 500)
                : direct.kind === 'ok' && direct.text.length < 80;
            if (shouldFallback && deepseekReady) {
                const dsResult = await runDeepSeekFetch(true);
                if (dsResult !== null)
                    return dsResult;
            }
            return direct.result;
        }
    });
}
