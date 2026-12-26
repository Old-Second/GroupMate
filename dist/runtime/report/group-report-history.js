import { beijingDayBoundsMs } from './group-report-stats.js';
const DEFAULT_MAX_MESSAGES = 5_000;
const DEFAULT_PAGE_TIMEOUT_MS = 10_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 45_000;
function timedCall(promise, timeoutMs) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new DOMException('group history page timed out', 'TimeoutError'));
        }, Math.max(100, timeoutMs));
        timer.unref?.();
        promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
    });
}
function normalizeCursor(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
        return value;
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed !== '' && !/^-\d+$/.test(trimmed))
            return trimmed;
    }
    return null;
}
function timestampMsOf(raw) {
    const t = Number(raw.time);
    if (!Number.isFinite(t) || t <= 0)
        return null;
    return t < 1e12 ? Math.floor(t * 1_000) : Math.floor(t);
}
function messageKeyOf(raw, fallbackIndex) {
    const mid = raw.message_id ?? raw.messageId;
    if (mid !== undefined && mid !== null && String(mid).trim() !== '')
        return `id:${String(mid)}`;
    const seq = raw.message_seq ?? raw.seq;
    if (seq !== undefined && seq !== null && String(seq).trim() !== '')
        return `seq:${String(seq)}`;
    const uid = raw.user_id ?? raw.sender?.user_id ?? '';
    const t = timestampMsOf(raw) ?? 0;
    return `fb:${t}:${String(uid)}:${fallbackIndex}`;
}
/**
 * Pulls every message needed to cover an entire Beijing calendar day without an
 * arbitrary 200/800-message truncation. Starts from cursor `0` (latest) and falls
 * back once to `undefined` for adapters that reject `0`. Stops immediately once
 * history crosses before `targetDay` 00:00 Beijing time (or the safety fuse
 * `maxPages` is reached on a broken adapter).
 */
export async function fetchFullDayGroupHistory(options) {
    const { startMs, endMs } = beijingDayBoundsMs(options.targetDay);
    const pageSize = Math.max(20, Math.min(100, options.pageSize ?? 100));
    const maxPages = Math.max(1, Math.min(500, options.maxPages ?? 200));
    const maxMessages = Math.max(100, Math.min(20_000, options.maxMessages ?? DEFAULT_MAX_MESSAGES));
    const pageTimeoutMs = Math.max(500, Math.min(30_000, options.pageTimeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS));
    const deadlineMs = Date.now() + Math.max(1_000, Math.min(120_000, options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS));
    const seen = new Set();
    const collected = [];
    let cursor = 0;
    for (let page = 0; page < maxPages; page += 1) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0 || collected.length >= maxMessages)
            break;
        const attemptTimeout = Math.min(pageTimeoutMs, remainingMs);
        let rawPage;
        try {
            rawPage = await timedCall(options.getChatHistory(cursor, page === 0 && cursor === undefined ? 20 : pageSize), attemptTimeout);
        }
        catch {
            if (page === 0 && cursor === 0) {
                cursor = undefined;
                try {
                    rawPage = await timedCall(options.getChatHistory(undefined, 20), attemptTimeout);
                }
                catch {
                    break;
                }
            }
            else {
                break;
            }
        }
        if ((!Array.isArray(rawPage) || rawPage.length === 0) && page === 0 && cursor === 0) {
            cursor = undefined;
            try {
                rawPage = await timedCall(options.getChatHistory(undefined, 20), attemptTimeout);
            }
            catch {
                break;
            }
        }
        if (!Array.isArray(rawPage) || rawPage.length === 0)
            break;
        let addedThisPage = 0;
        let oldestCursor = null;
        let oldestCursorTs = Number.POSITIVE_INFINITY;
        let oldestNumericSeq = Number.POSITIVE_INFINITY;
        let oldestTs = Number.POSITIVE_INFINITY;
        for (let i = 0; i < rawPage.length; i += 1) {
            const item = rawPage[i];
            if (item === null || typeof item !== 'object')
                continue;
            const rec = item;
            const key = messageKeyOf(rec, page * 1_000 + i);
            const ts = timestampMsOf(rec);
            if (!seen.has(key)) {
                seen.add(key);
                addedThisPage += 1;
                // Drop timeless messages so old records never pollute today's report.
                if (ts !== null && ts >= startMs && ts < endMs && collected.length < maxMessages) {
                    collected.push(rec);
                }
            }
            if (ts !== null && ts < oldestTs) {
                oldestTs = ts;
            }
            const seqNum = Number(rec.message_seq ?? rec.seq);
            if (Number.isSafeInteger(seqNum) && seqNum > 0) {
                if (seqNum < oldestNumericSeq) {
                    oldestNumericSeq = seqNum;
                    oldestCursor = seqNum;
                }
            }
            else if (oldestNumericSeq === Number.POSITIVE_INFINITY) {
                const candidateTs = ts ?? Number.POSITIVE_INFINITY;
                if (oldestCursor === null || candidateTs <= oldestCursorTs) {
                    const fallback = normalizeCursor(rec.message_seq ?? rec.seq ?? rec.message_id);
                    if (fallback !== null) {
                        oldestCursor = fallback;
                        oldestCursorTs = candidateTs;
                    }
                }
            }
        }
        if (oldestTs < startMs || collected.length >= maxMessages)
            break;
        if (oldestCursor === null)
            break;
        // Check cursor-decrement fallback BEFORE addedThisPage === 0 so repeated boundary pages can step back.
        if (cursor !== undefined && String(oldestCursor) === String(cursor)) {
            if (Number.isSafeInteger(oldestNumericSeq) && oldestNumericSeq > 1) {
                cursor = oldestNumericSeq - 1;
            }
            else {
                break;
            }
        }
        else if (addedThisPage === 0) {
            break;
        }
        else {
            cursor = oldestCursor;
        }
    }
    collected.sort((a, b) => (timestampMsOf(a) ?? 0) - (timestampMsOf(b) ?? 0));
    return Object.freeze(collected);
}
