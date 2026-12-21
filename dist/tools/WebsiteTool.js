import { readResourceKeys } from '../agent/tools/resource-key.js';
import { httpUrl } from './search-result-support.js';
import { decodeText, isToolResult, openWebPolicy, readOnlyDefinition, request, textResult, upstreamFailure } from './query-tool-support.js';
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
    if (trimmed === '' || /^(?:javascript|data|mailto|tel|#):?/i.test(trimmed))
        return null;
    try {
        const resolved = new URL(trimmed, baseUrl).href;
        return httpUrl(resolved);
    }
    catch {
        return null;
    }
}
export function cleanHtml(html, baseUrl = '') {
    const withoutNoise = html
        .replace(/<(script|style|noscript|svg|head|figure)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        // Preserve semantic links with resolved public URLs
        .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_full, attrs, inner) => {
        const label = decodeEntities(inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
        const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
        const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '';
        const resolved = baseUrl !== '' ? resolvePublicLink(rawHref, baseUrl) : httpUrl(decodeEntities(rawHref).trim());
        if (resolved === null)
            return label === '' ? ' ' : ` ${label} `;
        if (label === '' || label === resolved)
            return ` ${resolved} `;
        return ` ${label} (${resolved}) `;
    })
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
            const clip = (text) => text.length <= 12_000 ? text : `${text.slice(0, 12_000)}…`;
            const runDeepSeekFetch = async () => {
                if (!deepseekReady || options.deepseekClient === undefined)
                    return null;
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
                const text = response.contentType === 'text/html'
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
                const dsResult = await runDeepSeekFetch();
                if (dsResult !== null)
                    return dsResult;
            }
            return direct.result;
        }
    });
}
