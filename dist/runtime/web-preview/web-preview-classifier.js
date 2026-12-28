import { isIP } from 'node:net';
import { isPublicNetworkAddress } from '../../agent/tools/network-policy.js';
import { cleanHtml } from '../../tools/WebsiteTool.js';
const DEFAULT_IGNORED_HOSTS = Object.freeze([
    'gchat.qpic.cn',
    'multimedia.nt.qq.com.cn',
    'q1.qlogo.cn',
    'q2.qlogo.cn',
    'p.qpic.cn',
    'c2cpicdw.qpic.cn',
    'wx.qlogo.cn',
    'imgcache.qq.com',
    'thirdqq.qlogo.cn'
]);
const BINARY_EXTENSION_PATTERN = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|mp4|mov|webm|mkv|avi|mp3|wav|flac|ogg|silk|m4a|zip|rar|7z|tar|gz|bz2|xz|apk|exe|dmg|pkg|deb|rpm|msi|pdf)$/i;
const TRACKING_QUERY_PARAMS = new Set([
    'spm',
    'vd_source',
    'share_source',
    'share_medium',
    'from',
    'isappinstalled'
]);
const URL_CANDIDATE_PATTERN = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&()*+,;=%]+/gi;
const TRAILING_PUNCTUATION = new Set([
    '.', ',', ';', ':', '!', '?', '\'', '"', ']', '}', '>',
    '，', '。', '；', '：', '！', '？', '、', '”', '’', '】', '》', '」', '』', '）'
]);
const BLOCKED_URL_HOST_PATTERNS = [
    /(?:^|\.)wappass\.baidu\.com$/i,
    /(?:^|\.)passport\./i,
    /(?:^|\.)captcha\./i
];
const BLOCKED_URL_PATH_PATTERNS = [
    /\/cdn-cgi\/challenge(?:-platform)?\b/i,
    /\/(?:captcha|recaptcha|hcaptcha|turnstile|human-verify|security-check|seccheck)\b/i,
    /\/verify(?:\/|\?|$)/i,
    /\/checkcaptcha\b/i
];
const CAPTCHA_SIGNATURE_PATTERN = /(?:百度安全验证|请完成安全验证|人机验证|安全验证|滑动验证|滑块验证|请输入验证码|行为验证|请拖动滑块|点击图中|just a moment|attention required|verify you are human|checking your browser|enable javascript and cookies to continue|access denied|ddos protection|cloudflare|阿里云盾|腾讯防水墙|geetest|waf_nc_h5)/i;
const LOGIN_WALL_SIGNATURE_PATTERN = /(?:请先登录|立即登录|扫码登录|账号登录|登录后查看|登录后继续|sign in to continue|log in to continue|please log in|create an account to continue)/i;
function decodeHtmlEntities(text) {
    return text
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, '\'')
        .replace(/&#x([0-9a-f]{1,6});/gi, (_m, hex) => {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) && cp >= 0x20 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
        .replace(/&#([0-9]{1,7});/g, (_m, dec) => {
        const cp = Number.parseInt(dec, 10);
        return Number.isFinite(cp) && cp >= 0x20 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
}
function stripTrailingPunctuation(raw) {
    let out = raw;
    while (out.length > 0) {
        const last = out.charAt(out.length - 1);
        if (TRAILING_PUNCTUATION.has(last)) {
            out = out.slice(0, -1);
            continue;
        }
        if (last === ')') {
            let openCount = 0;
            let closeCount = 0;
            for (const ch of out) {
                if (ch === '(')
                    openCount += 1;
                else if (ch === ')')
                    closeCount += 1;
            }
            if (closeCount > openCount) {
                out = out.slice(0, -1);
                continue;
            }
        }
        break;
    }
    return out;
}
function hostMatchesDomain(hostname, domain) {
    const cleanHost = hostname.toLowerCase().replace(/\.+$/, '');
    const cleanDomain = domain.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
    if (cleanDomain === '')
        return false;
    return cleanHost === cleanDomain || cleanHost.endsWith(`.${cleanDomain}`);
}
function unwrappedHost(url) {
    const host = url.hostname.toLowerCase();
    return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}
function isPublicHostnameOrIp(host) {
    if (host === '' || host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost')) {
        return false;
    }
    const ipFamily = isIP(host);
    if (ipFamily !== 0) {
        return isPublicNetworkAddress(host);
    }
    if (!host.includes('.'))
        return false;
    return true;
}
export function isSafeSubresourceUrl(rawUrl) {
    const trimmed = rawUrl.trim();
    if (trimmed === '' || trimmed.startsWith('data:') || trimmed === 'about:blank')
        return true;
    let parsed;
    try {
        parsed = new URL(trimmed);
    }
    catch {
        return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
        return false;
    if (parsed.username !== '' || parsed.password !== '')
        return false;
    return isPublicHostnameOrIp(unwrappedHost(parsed));
}
export function extractPublicHttpUrl(text, options) {
    if (typeof text !== 'string' || text.trim() === '')
        return null;
    const extraIgnored = options?.ignoreDomains ?? [];
    URL_CANDIDATE_PATTERN.lastIndex = 0;
    let match;
    while ((match = URL_CANDIDATE_PATTERN.exec(text)) !== null) {
        const cleaned = stripTrailingPunctuation(match[0]);
        if (cleaned === '')
            continue;
        let parsed;
        try {
            parsed = new URL(cleaned);
        }
        catch {
            continue;
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
            continue;
        if (parsed.username !== '' || parsed.password !== '')
            continue;
        const host = unwrappedHost(parsed);
        if (!isPublicHostnameOrIp(host))
            continue;
        if (DEFAULT_IGNORED_HOSTS.some(d => hostMatchesDomain(host, d)))
            continue;
        if (extraIgnored.some(d => hostMatchesDomain(host, d)))
            continue;
        if (BINARY_EXTENSION_PATTERN.test(parsed.pathname))
            continue;
        return parsed.href;
    }
    return null;
}
export function normalizePreviewUrlKey(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        parsed.hash = '';
        const keys = [...parsed.searchParams.keys()];
        for (const key of keys) {
            const lower = key.toLowerCase();
            if (lower.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lower)) {
                parsed.searchParams.delete(key);
            }
        }
        parsed.searchParams.sort();
        const normalizedPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : parsed.pathname;
        parsed.pathname = normalizedPath;
        return parsed.href;
    }
    catch {
        return rawUrl.trim();
    }
}
function parseAttributes(tagBody) {
    const attrs = new Map();
    const pattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let m;
    while ((m = pattern.exec(tagBody)) !== null) {
        const name = m[1].toLowerCase();
        const val = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '').trim();
        if (!attrs.has(name))
            attrs.set(name, val);
    }
    return attrs;
}
function resolveHttpImageUrl(raw, baseUrl) {
    const trimmed = raw.trim();
    if (trimmed === '' || /^(?:data|javascript|vbscript|file):/i.test(trimmed))
        return null;
    try {
        const parsed = new URL(trimmed, baseUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
            return null;
        if (parsed.username !== '' || parsed.password !== '')
            return null;
        if (!isPublicHostnameOrIp(unwrappedHost(parsed)))
            return null;
        return parsed.href;
    }
    catch {
        return null;
    }
}
export function parseHtmlMetadata(html, baseUrl) {
    const bounded = html.slice(0, 512 * 1024);
    let rawTitle = '';
    const titleMatch = /<title\b[^>]*>([\s\S]{0,1000}?)<\/title>/i.exec(bounded);
    if (titleMatch !== null) {
        rawTitle = decodeHtmlEntities(titleMatch[1].replace(/<[^>]{0,200}>/g, ' ').replace(/\s+/g, ' ').trim());
    }
    let ogTitle = '';
    let twitterTitle = '';
    let ogDesc = '';
    let metaDesc = '';
    let twitterDesc = '';
    let ogSiteName = '';
    let ogImage = '';
    let twitterImage = '';
    const metaPattern = /<meta\b([^>]{0,2000})>/gi;
    let m;
    let scanned = 0;
    while ((m = metaPattern.exec(bounded)) !== null && scanned < 200) {
        scanned += 1;
        const attrs = parseAttributes(m[1]);
        const content = attrs.get('content') ?? '';
        if (content === '')
            continue;
        const key = (attrs.get('property') ?? attrs.get('name') ?? '').toLowerCase();
        if (key === 'og:title' && ogTitle === '')
            ogTitle = content;
        else if (key === 'twitter:title' && twitterTitle === '')
            twitterTitle = content;
        else if (key === 'og:description' && ogDesc === '')
            ogDesc = content;
        else if (key === 'description' && metaDesc === '')
            metaDesc = content;
        else if (key === 'twitter:description' && twitterDesc === '')
            twitterDesc = content;
        else if (key === 'og:site_name' && ogSiteName === '')
            ogSiteName = content;
        else if (key === 'og:image' && ogImage === '')
            ogImage = content;
        else if (key === 'twitter:image' && twitterImage === '')
            twitterImage = content;
    }
    const title = (ogTitle || twitterTitle || rawTitle).replace(/\s+/g, ' ').trim().slice(0, 160);
    const description = (ogDesc || metaDesc || twitterDesc).replace(/\s+/g, ' ').trim().slice(0, 320);
    let siteName = ogSiteName.replace(/\s+/g, ' ').trim().slice(0, 60);
    if (siteName === '') {
        try {
            siteName = new URL(baseUrl).hostname.replace(/^www\./i, '');
        }
        catch {
            siteName = '';
        }
    }
    const imageUrl = resolveHttpImageUrl(ogImage || twitterImage, baseUrl);
    const cleanedBody = cleanHtml(bounded, baseUrl);
    const excerpt = (description !== '' ? description : cleanedBody)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 360);
    return Object.freeze({ title, description, siteName, imageUrl, excerpt });
}
export function detectBlockedWebPage(input) {
    if (input.hasCaptchaDom === true) {
        return Object.freeze({ blocked: true, reason: 'captcha_dom' });
    }
    const finalUrl = (input.finalUrl ?? '').trim();
    if (finalUrl !== '') {
        try {
            const parsed = new URL(finalUrl);
            const host = unwrappedHost(parsed);
            if (BLOCKED_URL_HOST_PATTERNS.some(re => re.test(host))) {
                return Object.freeze({ blocked: true, reason: 'challenge_host' });
            }
            if (BLOCKED_URL_PATH_PATTERNS.some(re => re.test(parsed.pathname))) {
                return Object.freeze({ blocked: true, reason: 'challenge_path' });
            }
        }
        catch { /* ignore unparseable URL in heuristic check */ }
    }
    const title = (input.title ?? '').trim();
    const textSample = (input.textSample ?? '').replace(/\s+/g, ' ').trim();
    const status = typeof input.status === 'number' && Number.isFinite(input.status) ? input.status : null;
    if (CAPTCHA_SIGNATURE_PATTERN.test(title)) {
        return Object.freeze({ blocked: true, reason: 'captcha_title' });
    }
    if (textSample.length < 600 && CAPTCHA_SIGNATURE_PATTERN.test(textSample)) {
        return Object.freeze({ blocked: true, reason: 'captcha_body' });
    }
    if (textSample.length < 160 && (LOGIN_WALL_SIGNATURE_PATTERN.test(title) || LOGIN_WALL_SIGNATURE_PATTERN.test(textSample))) {
        return Object.freeze({ blocked: true, reason: 'login_wall' });
    }
    if (status === 401 || status === 403 || status === 407 || status === 429 || status === 451 || (status !== null && status >= 500)) {
        if (textSample.length < 240 || CAPTCHA_SIGNATURE_PATTERN.test(textSample)) {
            return Object.freeze({ blocked: true, reason: `http_${status}` });
        }
    }
    return Object.freeze({ blocked: false, reason: 'ok' });
}
