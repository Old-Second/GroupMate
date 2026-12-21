export function codePointLength(value) {
    return [...value].length;
}
export function repairCodeFences(value) {
    const count = value.split('```').length - 1;
    const appendClosing = count % 2 === 1 && !value.endsWith('```');
    if (appendClosing)
        return `${value}\n\`\`\``;
    if (count > 0 && value.endsWith('```'))
        return value.replace(/```$/, '\n```');
    return value;
}
function filterResponseChunk(value) {
    if (value.trim() === '' || value.trim() === '```' || value.trim() === '<EMPTY>')
        return null;
    return value.trim().replace(/^<EMPTY>|<EMPTY>$/g, '').trim() || null;
}
const PAIRED_OPEN_TO_CLOSE = Object.freeze({
    '(': ')',
    '（': '）',
    '[': ']',
    '【': '】',
    '《': '》',
    '「': '」',
    '"': '"',
    '“': '”'
});
const PAIRED_CLOSE_SET = new Set(Object.values(PAIRED_OPEN_TO_CLOSE));
function splitOutsideDelimiters(value, maximum, delimiters) {
    const stack = [];
    const chunks = [];
    let start = 0;
    for (let i = 0; i < value.length; i += 1) {
        const ch = value[i];
        const expectedClose = stack.at(-1);
        if (ch === expectedClose) {
            stack.pop();
            continue;
        }
        if (Object.hasOwn(PAIRED_OPEN_TO_CLOSE, ch)) {
            stack.push(PAIRED_OPEN_TO_CLOSE[ch]);
            continue;
        }
        if (PAIRED_CLOSE_SET.has(ch) && expectedClose !== undefined)
            continue;
        if (stack.length === 0 && delimiters.has(ch)) {
            if (ch === '?' && (value[i - 1] === '?' || value[i + 1] === '?'))
                continue;
            chunks.push(Object.freeze({ text: value.slice(start, i), delimiter: ch }));
            start = i + 1;
            if (chunks.length >= maximum - 1)
                break;
        }
    }
    chunks.push(Object.freeze({ text: value.slice(start), delimiter: '' }));
    return chunks;
}
export function splitNaturalBubbles(value, options = {}) {
    const trimmed = value.trim();
    const maxParts = Math.min(Math.max(Math.trunc(options.maxParts ?? 3), 1), 5);
    const maxTotalChars = options.maxTotalChars ?? 240;
    const length = codePointLength(trimmed);
    if (length < 24 || length > maxTotalChars || maxParts <= 1)
        return Object.freeze([trimmed]);
    if (trimmed.includes('```') || /https?:\/\//i.test(trimmed))
        return Object.freeze([trimmed]);
    if (/^\s*(?:[-*+]|\d+[.)、]|\|)/m.test(trimmed))
        return Object.freeze([trimmed]);
    const delimiters = new Set(['。', '！', '？', '\n']);
    const raw = splitOutsideDelimiters(trimmed, maxParts, delimiters);
    const parts = [];
    for (const item of raw) {
        const suffix = item.delimiter === '？' || item.delimiter === '！' ? item.delimiter : '';
        const filtered = filterResponseChunk(`${item.text}${suffix}`);
        if (filtered !== null)
            parts.push(filtered);
    }
    return parts.length >= 2 ? Object.freeze(parts.slice(0, maxParts)) : Object.freeze([trimmed]);
}
export function splitProactiveText(value, maximum) {
    const delimiters = new Set(['。', '？', '\n']);
    const raw = splitOutsideDelimiters(value, maximum, delimiters);
    const parts = [];
    for (const item of raw.slice(0, maximum)) {
        const filtered = filterResponseChunk(item.delimiter === '？' ? `${item.text}？` : item.text);
        if (filtered !== null)
            parts.push(filtered);
    }
    return Object.freeze(parts);
}
export function textPart(atoms, buttons) {
    return Object.freeze({
        media: 'text',
        atoms: Object.freeze([...atoms]),
        ...(buttons === undefined ? {} : { buttons })
    });
}
export function plainTextPart(text) {
    return textPart(Object.freeze([{ kind: 'text', text }]));
}
export function citationForwardPart(citations) {
    return Object.freeze({
        media: 'forward',
        title: '参考资料',
        nodes: Object.freeze(citations.map(citation => Object.freeze({
            kind: 'text',
            text: [citation.title, citation.text, citation.sourceUrl].filter(Boolean).join('\n')
        })))
    });
}
export function reasoningForwardPart(text) {
    return Object.freeze({
        media: 'forward',
        title: '思考过程',
        nodes: Object.freeze([{ kind: 'text', text }])
    });
}
