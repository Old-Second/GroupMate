export function parseDuration(duration) {
    const timeMap = {
        秒: 1,
        分: 60,
        小时: 60 * 60
    };
    let normalized = duration.trim().toLowerCase();
    if (normalized.endsWith('钟')) {
        normalized = normalized.slice(0, -1);
    }
    const match = normalized.match(/^(\d+)\s*([\u4e00-\u9fa5]+)$/);
    if (!match) {
        throw new Error('Invalid duration string: ' + normalized);
    }
    const num = Number.parseInt(match[1], 10);
    const unit = match[2];
    if (!(unit in timeMap)) {
        throw new Error('Unknown time unit: ' + unit);
    }
    return num * timeMap[unit];
}
export function formatDuration(durationInput) {
    let duration = durationInput;
    const timeMap = [
        ['小时', 60 * 60],
        ['分钟', 60],
        ['秒钟', 1]
    ];
    let result = '';
    for (const [unit, unitSeconds] of timeMap) {
        const value = Math.floor(duration / unitSeconds);
        if (value > 0) {
            result += value + unit;
            duration -= value * unitSeconds;
        }
    }
    return result || '0秒钟';
}
export function limitString(str, maxLength, addDots = true) {
    if (str.length <= maxLength)
        return str;
    return addDots ? str.slice(0, maxLength) + '...' : str.slice(0, maxLength);
}
export function wrapTextByLanguage(text) {
    const symbols = /([。！？，])/;
    const rawParts = text.split(symbols);
    const sentences = [];
    for (const cur of rawParts) {
        if (symbols.test(cur)) {
            if (sentences.length > 0) {
                sentences[sentences.length - 1] += cur;
            }
            else {
                sentences.push(cur);
            }
        }
        else {
            sentences.push(cur);
        }
    }
    const wrappedSentences = [];
    for (const rawSentence of sentences) {
        if (rawSentence === '。' || rawSentence === '！' || rawSentence === '？' || rawSentence === '，') {
            continue;
        }
        let sentence = rawSentence.replace(/[a-zA-Z]/g, '');
        let isChinese = true;
        let isJapanese = false;
        for (let j = 0; j < sentence.length; j++) {
            if (/[\u3040-\u309F\u30A0-\u30FF]/.test(sentence.charAt(j))) {
                isJapanese = true;
                isChinese = false;
                break;
            }
        }
        if (isChinese)
            sentence = `[ZH]${sentence}[ZH]`;
        else if (isJapanese)
            sentence = `[JA]${sentence}[JA]`;
        wrappedSentences.push(sentence);
    }
    const mergedSentences = [];
    for (const cur of wrappedSentences) {
        if (cur === '') {
            mergedSentences.push(cur);
            continue;
        }
        const prev = mergedSentences[mergedSentences.length - 1];
        const curPrefix = cur.slice(0, 4);
        if (prev && prev.startsWith(curPrefix)) {
            mergedSentences[mergedSentences.length - 1] = (prev + cur).replace(curPrefix + curPrefix, '');
        }
        else {
            mergedSentences.push(cur);
        }
    }
    return mergedSentences.join('');
}
export function maskQQ(qq) {
    if (!qq)
        return '未知';
    const text = String(qq);
    const len = text.length;
    if (len <= 7)
        return text;
    return text.slice(0, 3) + '*'.repeat(len - 7) + text.slice(len - 3);
}
function maskSegment(str) {
    if (str.length <= 2)
        return str;
    if (str.length <= 6)
        return str.slice(0, 1) + '*'.repeat(str.length - 2) + str.slice(-1);
    return str.substring(0, 3) + '*'.repeat(str.length - 6) + str.substring(str.length - 3);
}
export function maskEmail(email) {
    const match = /^([^@]+)@([^@]+)$/.exec(email);
    if (!match)
        throw new Error('Invalid email format');
    return `${maskSegment(match[1])}@${maskSegment(match[2])}`;
}
export function stripLoneSurrogates(text) {
    return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, '');
}
export function clipCodePoints(text, maxChars) {
    const points = [...text];
    return points.length <= maxChars ? text : points.slice(0, maxChars).join('');
}
export function safeClipCodePoints(text, maxChars) {
    if (maxChars <= 0)
        return '';
    return clipCodePoints(stripLoneSurrogates(text), maxChars);
}
export function firstNonEmptyText(...values) {
    for (const value of values) {
        if (typeof value !== 'string')
            continue;
        const cleaned = stripLoneSurrogates(value).trim();
        if (cleaned !== '')
            return cleaned;
    }
    return '';
}
export function isPlaceholderSpeakerName(name) {
    const trimmed = name.trim();
    return trimmed === '' || trimmed === '群友';
}
/**
 * Strips OneBot `[CQ:...]` tags while tracking bracket nesting depth and JSON
 * string quotes so `[CQ:json,data={...,"prompt":"[QQ小程序]..."}]` never leaks
 * trailing raw JSON keys into downstream text processing.
 */
export function stripCqCodesBalanced(raw) {
    if (!raw.includes('[CQ:'))
        return raw;
    let out = '';
    let i = 0;
    const len = raw.length;
    while (i < len) {
        if (raw.startsWith('[CQ:', i)) {
            let depth = 1;
            let inQuotes = false;
            let escaped = false;
            i += 4;
            while (i < len && depth > 0) {
                const ch = raw[i];
                if (inQuotes) {
                    if (escaped) {
                        escaped = false;
                    }
                    else if (ch === '\\') {
                        escaped = true;
                    }
                    else if (ch === '"') {
                        inQuotes = false;
                    }
                }
                else if (ch === '"') {
                    inQuotes = true;
                }
                else if (ch === '[') {
                    depth += 1;
                }
                else if (ch === ']') {
                    depth -= 1;
                }
                i += 1;
            }
            out += ' ';
            continue;
        }
        out += raw[i];
        i += 1;
    }
    return out;
}
export function looksLikeRawJsonCardPayload(text) {
    if (/"(?:autosize|ctime|bizsrc|forward|token|config)"\s*:/i.test(text))
        return true;
    if (/^\s*[{,]/.test(text) && /"(?:app|ver|meta|prompt|desc)"\s*:/i.test(text))
        return true;
    return false;
}
function unescapeOneBotEntities(text) {
    return text.replace(/&#91;|&#93;|&#44;|&quot;|&amp;/g, match => {
        switch (match) {
            case '&#91;': return '[';
            case '&#93;': return ']';
            case '&#44;': return ',';
            case '&quot;': return '"';
            case '&amp;': return '&';
            default: return match;
        }
    });
}
function summarizeCardCqBody(body) {
    const unescaped = unescapeOneBotEntities(body);
    const promptMatch = /"prompt"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(unescaped);
    if (promptMatch !== null) {
        try {
            const decoded = JSON.parse(`"${promptMatch[1]}"`);
            if (typeof decoded === 'string') {
                const cleaned = decoded.replace(/\s+/gu, ' ').trim();
                const chars = [...cleaned];
                if (chars.length >= 1 && chars.length <= 60 && !looksLikeRawJsonCardPayload(cleaned)) {
                    return `[分享卡片:${cleaned}]`;
                }
            }
        }
        catch {
            // Fall back to generic card placeholder when prompt escapes are malformed.
        }
    }
    return '[分享卡片]';
}
/**
 * Normalizes heavy or volatile OneBot CQ tags (such as signed image links with
 * rotating `rkey` parameters and raw JSON/XML share cards) in group history
 * projections so prompt prefixes stay compact and cache-stable while preserving
 * plain text and lightweight tags like `[CQ:face,id=...]`.
 */
export function sanitizeGroupHistoryRawText(raw) {
    if (isQqRedPacketFallbackText(raw))
        return QQ_RED_PACKET_PLACEHOLDER;
    if (!raw.includes('[CQ:'))
        return raw;
    let out = '';
    let i = 0;
    const len = raw.length;
    while (i < len) {
        if (raw.startsWith('[CQ:', i)) {
            const start = i;
            let depth = 1;
            let inQuotes = false;
            let escaped = false;
            i += 4;
            while (i < len && depth > 0) {
                const ch = raw[i];
                if (inQuotes) {
                    if (escaped) {
                        escaped = false;
                    }
                    else if (ch === '\\') {
                        escaped = true;
                    }
                    else if (ch === '"') {
                        inQuotes = false;
                    }
                }
                else if (ch === '"') {
                    inQuotes = true;
                }
                else if (ch === '[') {
                    depth += 1;
                }
                else if (ch === ']') {
                    depth -= 1;
                }
                i += 1;
            }
            const bodyEnd = depth === 0 ? i - 1 : i;
            const body = raw.slice(start + 4, bodyEnd);
            const typeMatch = /^([a-zA-Z0-9_-]+)(?:,([\s\S]*))?$/.exec(body);
            const cqType = typeMatch?.[1]?.toLowerCase();
            const cqData = typeMatch?.[2] ?? '';
            switch (cqType) {
                case 'image':
                    out += '[图片]';
                    break;
                case 'mface':
                    out += '[表情]';
                    break;
                case 'video':
                    out += '[视频]';
                    break;
                case 'record':
                    out += '[语音]';
                    break;
                case 'file':
                    out += '[文件]';
                    break;
                case 'wallet':
                case 'redbag':
                    out += QQ_RED_PACKET_PLACEHOLDER;
                    break;
                case 'json':
                case 'xml':
                    out += summarizeCardCqBody(cqData);
                    break;
                default:
                    out += raw.slice(start, i);
                    break;
            }
            continue;
        }
        out += raw[i];
        i += 1;
    }
    return out;
}
export const QQ_RED_PACKET_PLACEHOLDER = '[QQ红包]';
export function isQqRedPacketFallbackText(raw) {
    const normalized = unescapeOneBotEntities(raw).replace(/\s+/gu, ' ').trim();
    if (normalized === '')
        return false;
    return normalized === QQ_RED_PACKET_PLACEHOLDER ||
        /^\[QQ红包\]\s*(?:[^。！!\n]{0,36}[，,]\s*)?请(?:使用|在|升级)(?:最)?新版(?:手机)?QQ(?:查收红包|查收|查看)[^。！!\n]*[。！!]?$/u.test(normalized) ||
        /^\[QQ红包\]\s*(?:你的QQ|当前(?:QQ)?版本)暂不支持查看[^\n]*$/u.test(normalized) ||
        /^请(?:使用|在|升级)(?:最)?新版(?:手机)?QQ查收红包[^。！!\n]*[。！!]?$/u.test(normalized) ||
        /^(?:你的QQ|当前(?:QQ)?版本)暂不支持查看\s*\[(?:QQ)?红包\][^\n]*$/u.test(normalized);
}
export function isQqClientFallbackText(raw) {
    const normalized = unescapeOneBotEntities(raw).replace(/\s+/gu, ' ').trim();
    if (normalized === '')
        return false;
    return isQqRedPacketFallbackText(normalized) ||
        /^请(?:使用|在|升级)(?:最)?新版(?:手机)?QQ(?:查收红包|查看[^。！!\n]*)[。！!]?$/u.test(normalized) ||
        /^(?:你的QQ|当前(?:QQ)?版本)暂不支持查看/u.test(normalized) ||
        /^\[?(?:当前版本|该消息类型)暂不支持(?:查看|该消息类型)[^\]]*\]?$/u.test(normalized) ||
        /^(?:\[[^\]]{1,20}\])?\s*请(?:升级|使用|在)(?:最)?新版(?:手机)?QQ查看/u.test(normalized);
}
export function normalizeQqClientFallbackText(raw) {
    if (isQqRedPacketFallbackText(raw))
        return QQ_RED_PACKET_PLACEHOLDER;
    if (isQqClientFallbackText(raw))
        return '';
    return null;
}
export function extractPlainChatText(event) {
    if (Array.isArray(event.message) && event.message.length > 0) {
        const parts = [];
        let hasRedPacketSegment = false;
        for (const seg of event.message) {
            if (seg !== null && typeof seg === 'object') {
                const rec = seg;
                if (rec.type === 'wallet' || rec.type === 'redbag') {
                    hasRedPacketSegment = true;
                }
                else if (rec.type === 'text') {
                    const text = rec.text ?? rec.data?.text;
                    if (typeof text === 'string' && text.trim() !== '')
                        parts.push(text.trim());
                }
            }
        }
        const joined = parts.join(' ').replace(/\s+/gu, ' ').trim();
        if (joined === '')
            return hasRedPacketSegment ? QQ_RED_PACKET_PLACEHOLDER : '';
        if (looksLikeRawJsonCardPayload(joined))
            return '';
        const fallbackNormalized = normalizeQqClientFallbackText(joined);
        if (fallbackNormalized !== null)
            return fallbackNormalized;
        return joined;
    }
    if (typeof event.raw_message === 'string' && event.raw_message.trim() !== '') {
        const stripped = stripCqCodesBalanced(event.raw_message).replace(/\s+/gu, ' ').trim();
        if (stripped === '') {
            return /\[CQ:(?:redbag|wallet)(?:[,\]])/i.test(event.raw_message) ? QQ_RED_PACKET_PLACEHOLDER : '';
        }
        if (looksLikeRawJsonCardPayload(stripped))
            return '';
        const fallbackNormalized = normalizeQqClientFallbackText(stripped);
        if (fallbackNormalized !== null)
            return fallbackNormalized;
        return stripped;
    }
    if (typeof event.msg === 'string') {
        const stripped = stripCqCodesBalanced(event.msg).replace(/\s+/gu, ' ').trim();
        if (looksLikeRawJsonCardPayload(stripped))
            return '';
        const fallbackNormalized = normalizeQqClientFallbackText(stripped);
        if (fallbackNormalized !== null)
            return fallbackNormalized;
        return stripped;
    }
    return '';
}
