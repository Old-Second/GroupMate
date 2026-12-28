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
export function extractPlainChatText(event) {
    if (Array.isArray(event.message) && event.message.length > 0) {
        const parts = [];
        for (const seg of event.message) {
            if (seg !== null && typeof seg === 'object') {
                const rec = seg;
                if (rec.type === 'text') {
                    const text = rec.text ?? rec.data?.text;
                    if (typeof text === 'string' && text.trim() !== '')
                        parts.push(text.trim());
                }
            }
        }
        const joined = parts.join(' ').replace(/\s+/gu, ' ').trim();
        if (joined === '' || looksLikeRawJsonCardPayload(joined))
            return '';
        return joined;
    }
    if (typeof event.raw_message === 'string' && event.raw_message.trim() !== '') {
        const stripped = stripCqCodesBalanced(event.raw_message).replace(/\s+/gu, ' ').trim();
        if (stripped === '' || looksLikeRawJsonCardPayload(stripped))
            return '';
        return stripped;
    }
    if (typeof event.msg === 'string') {
        const stripped = stripCqCodesBalanced(event.msg).replace(/\s+/gu, ' ').trim();
        return looksLikeRawJsonCardPayload(stripped) ? '' : stripped;
    }
    return '';
}
