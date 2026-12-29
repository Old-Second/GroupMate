import { existsSync, readFileSync, statSync } from 'node:fs';
import { MAX_MODEL_IMAGE_URLS } from '../../agent/model/model-adapter.js';
import { MODEL_TASK_POLICIES, resolveReasoningOutputLimit } from '../reasoning-tier.js';
import { detectImageMagic } from './sticker-ingestor.js';
import { formatAnimatedStoryboardHint } from '../animated-storyboard.js';
import { prepareBoundedImageDataUrl } from '../image-dimensions.js';
export const DEFAULT_STICKER_TAG_TIMEOUT_MS = 120_000;
export const MAX_ANIMATED_CHUNK_IMAGES = 2;
const MAX_INLINE_BLOB_BYTES = 4 * 1_024 * 1_024;
const MAX_RESIZABLE_BLOB_BYTES = 16 * 1_024 * 1_024;
const MAX_CHUNK_INLINE_BYTES = 3 * 1_024 * 1_024;
const INLINE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const SAFE_ERROR_TOKEN = /^[a-z0-9_.-]{1,64}$/i;
const SYSTEM_PROMPT = [
    '你是群聊表情包语义标注与合规审核器。',
    '用户会按顺序提供 1 到 8 张聊天表情包（编号从 1 开始，对应提供的图片顺序）。',
    '请对每一张表情包输出简明准确的中文语义标签，并判断其是否适合在普通熟人 QQ 群聊中发送。',
    '合规标准：明显涉政敏感、色情低俗露骨、血腥暴力、人身侮辱/仇恨或含真实个人隐私证件/地址信息时，safe 设为 false，并在 safetyReason 中简述原因；普通搞笑梗图、二次元、动物、反讽吐槽表情包均设为 safe: true。',
    '动图说明：若某张图是按时间顺序拼成的 1×2 / 1×3 / 2×2 / 3×2 / 3×3 多格画面且左上角带有 1→N 数字编号，这是由原动图抽取的高信息量关键帧拼图。请按编号顺序综合理解完整动作变化、情绪反转与最终出现的字幕，不要把网格拼图本身描述成“四格/九格漫画”。',
    '只输出严格 JSON 数组，不要输出任何额外解释或前后缀文字。数组每项格式：',
    '{"index":1,"summary":"画面简述(≤30字)","textInImage":"图中文字(无则空串)","emotions":["情绪词1","情绪词2"],"usage":"适用群聊语境(≤30字)","safe":true,"safetyReason":""}'
].join('\n');
function stripCodeFences(raw) {
    const trimmed = raw.trim();
    const fence = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
    return fence !== null ? fence[1].trim() : trimmed;
}
function extractJsonArray(raw) {
    const cleaned = stripCodeFences(raw);
    try {
        const parsed = JSON.parse(cleaned);
        if (Array.isArray(parsed))
            return parsed;
        if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.items)) {
            return parsed.items;
        }
    }
    catch {
        const start = cleaned.indexOf('[');
        const end = cleaned.lastIndexOf(']');
        if (start >= 0 && end > start) {
            try {
                const sliced = JSON.parse(cleaned.slice(start, end + 1));
                if (Array.isArray(sliced))
                    return sliced;
            }
            catch { /* fall through */ }
        }
    }
    return null;
}
function parseItem(raw) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
        return null;
    const rec = raw;
    const idx = Number(rec.index);
    if (!Number.isSafeInteger(idx) || idx < 1)
        return null;
    const summary = typeof rec.summary === 'string' ? rec.summary.trim() : '';
    const textInImage = typeof rec.textInImage === 'string'
        ? rec.textInImage.trim()
        : (typeof rec.text_in_image === 'string' ? rec.text_in_image.trim() : '');
    const emotionsRaw = Array.isArray(rec.emotions) ? rec.emotions : [];
    const emotions = emotionsRaw
        .filter((v) => typeof v === 'string' && v.trim() !== '')
        .map(v => v.trim());
    const usageHint = typeof rec.usage === 'string'
        ? rec.usage.trim()
        : (typeof rec.usageHint === 'string' ? rec.usageHint.trim() : '');
    const safe = typeof rec.safe === 'boolean' ? rec.safe : false;
    const safetyReason = typeof rec.safetyReason === 'string'
        ? rec.safetyReason.trim()
        : (typeof rec.safety_reason === 'string' ? rec.safety_reason.trim() : '');
    if (safe && summary === '' && textInImage === '' && emotions.length === 0)
        return null;
    return Object.freeze({
        index: idx,
        update: Object.freeze({
            safe,
            summary: summary || (safe ? textInImage : '已拦截表情'),
            textInImage,
            emotions: Object.freeze(emotions),
            usageHint,
            safetyReason: safe ? '' : (safetyReason || '模型判定不适宜发送')
        })
    });
}
async function prepareStickerMedia(record, port) {
    const blobPath = port.resolveBlobPath?.(record);
    if (typeof blobPath === 'string' && blobPath !== '' && existsSync(blobPath)) {
        try {
            const stat = statSync(blobPath);
            if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_RESIZABLE_BLOB_BYTES) {
                // Local blob is missing, empty, or exceeds resizable ceiling; do not fall back to likely-expired rkey URLs.
                return null;
            }
            const bytes = readFileSync(blobPath);
            const detected = detectImageMagic(bytes);
            const mime = detected?.mimeType ?? record.mimeType;
            if (!INLINE_MIME_TYPES.has(mime))
                return null;
            const rawMaxDim = port.maxVisionImageDimension?.();
            const maxDim = typeof rawMaxDim === 'number' && Number.isFinite(rawMaxDim)
                ? Math.min(4_096, Math.max(512, Math.floor(rawMaxDim)))
                : 2_048;
            const bounded = await prepareBoundedImageDataUrl(bytes, mime, {
                maxDimension: maxDim,
                maxBytes: MAX_INLINE_BLOB_BYTES,
                ...(port.resizeImage === undefined ? {} : { resizeWithBrowser: port.resizeImage }),
                ...(port.renderAnimatedStoryboard === undefined ? {} : { renderAnimatedStoryboard: port.renderAnimatedStoryboard })
            });
            if (!bounded.ok) {
                // Oversized image could not be bounded locally; do not fall back to expired URLs.
                return null;
            }
            return Object.freeze({
                record,
                transport: 'data_url',
                payload: bounded.dataUrl,
                rawBytes: bounded.bytes,
                ...(bounded.storyboard === undefined ? {} : { storyboard: bounded.storyboard })
            });
        }
        catch {
            return null;
        }
    }
    const url = record.lastSourceUrl.trim();
    if (url !== '') {
        return Object.freeze({
            record,
            transport: 'http_url',
            payload: url,
            rawBytes: 0
        });
    }
    return null;
}
function readDataProp(value, key) {
    if ((typeof value !== 'object' || value === null) && typeof value !== 'function')
        return undefined;
    let current = value;
    for (let depth = 0; current && depth < 4; depth += 1) {
        let descriptor;
        try {
            descriptor = Object.getOwnPropertyDescriptor(current, key);
        }
        catch {
            return undefined;
        }
        if (descriptor) {
            return Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
        }
        try {
            current = Object.getPrototypeOf(current);
        }
        catch {
            return undefined;
        }
    }
    return undefined;
}
function readSafeToken(value) {
    return typeof value === 'string' && SAFE_ERROR_TOKEN.test(value) ? value : null;
}
function readValidStatus(value) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
        ? value
        : null;
}
export function describeStickerTagError(error) {
    const details = readDataProp(error, 'details');
    const rawCode = readDataProp(error, 'code');
    const rawName = readDataProp(error, 'name');
    const statusCode = readValidStatus(readDataProp(error, 'statusCode')) ??
        readValidStatus(readDataProp(error, 'status')) ??
        readValidStatus(readDataProp(details, 'statusCode')) ??
        readValidStatus(readDataProp(details, 'status'));
    const providerCode = readSafeToken(readDataProp(details, 'providerCode')) ??
        readSafeToken(readDataProp(error, 'providerCode'));
    const profileCode = readSafeToken(readDataProp(details, 'profileCode')) ??
        readSafeToken(readDataProp(error, 'profileCode'));
    const errorCode = readSafeToken(rawCode) ?? readSafeToken(rawName) ?? 'unknown';
    const codeText = typeof rawCode === 'string' ? rawCode : '';
    const nameText = typeof rawName === 'string' ? rawName : '';
    const transient = statusCode === 402 ||
        statusCode === 429 ||
        (statusCode !== null && statusCode >= 500 && statusCode <= 599) ||
        profileCode === 'deepseek_balance_insufficient' ||
        providerCode === 'insufficient_balance_error' ||
        /rate_limit|timeout|network|unavailable|overloaded|balance_insufficient|insufficient_balance/i.test(`${codeText} ${nameText} ${providerCode ?? ''} ${profileCode ?? ''}`);
    return Object.freeze({ errorCode, statusCode, providerCode, profileCode, transient });
}
function isTransientTagError(error) {
    return describeStickerTagError(error).transient;
}
async function runSingleVisionCall(prepared, port) {
    const model = port.model().trim();
    if (model === '')
        return { kind: 'failed' };
    const deduped = [];
    const payloadToItems = new Map();
    for (const item of prepared) {
        const existingGroup = payloadToItems.get(item.payload);
        if (existingGroup !== undefined) {
            existingGroup.push(item);
            continue;
        }
        if (deduped.length >= MAX_MODEL_IMAGE_URLS)
            continue;
        payloadToItems.set(item.payload, [item]);
        deduped.push(item);
    }
    if (deduped.length === 0)
        return { kind: 'failed' };
    const transport = deduped[0].transport;
    const payloads = Object.freeze(deduped.map(item => item.payload));
    const storyboardNotes = deduped
        .map((item, idx) => item.storyboard === undefined
        ? ''
        : formatAnimatedStoryboardHint(item.storyboard, `其中第 ${idx + 1} 张`))
        .filter(Boolean);
    const basePrompt = deduped.length === 1
        ? '请对这 1 张表情包（index=1）输出 JSON 数组。'
        : `请按图片顺序对这 ${deduped.length} 张表情包（index=1 到 ${deduped.length}）分别标注并输出 JSON 数组。`;
    const prompt = storyboardNotes.length === 0
        ? basePrompt
        : `${basePrompt}\n${storyboardNotes.join('\n')}`;
    const userMessage = transport === 'data_url'
        ? Object.freeze({ role: 'user', content: prompt, imageDataUrls: payloads })
        : Object.freeze({ role: 'user', content: prompt, imageUrls: payloads });
    const reasoning = port.reasoning?.() ?? Object.freeze({ enabled: false });
    const hasStoryboard = storyboardNotes.length > 0;
    const perItemThinking = hasStoryboard ? 1_024 : 512;
    const baseLimit = Math.min(MODEL_TASK_POLICIES.sticker_tag.baseLimit, Math.max(512, deduped.length * 256));
    const thinkingLimit = Math.min(MODEL_TASK_POLICIES.sticker_tag.lowThinkingLimit, Math.max(1_024, deduped.length * perItemThinking));
    const outputLimit = resolveReasoningOutputLimit(reasoning, baseLimit, thinkingLimit, MODEL_TASK_POLICIES.sticker_tag.maxCeiling);
    const request = Object.freeze({
        model,
        messages: Object.freeze([
            Object.freeze({ role: 'system', content: SYSTEM_PROMPT }),
            userMessage
        ]),
        tools: Object.freeze([]),
        toolMode: 'disabled',
        streaming: false,
        maxOutputTokens: outputLimit,
        reasoning,
        imageDetail: 'auto',
        temperature: MODEL_TASK_POLICIES.sticker_tag.temperature
    });
    const controller = new AbortController();
    const timeoutMs = port.timeoutMs ?? DEFAULT_STICKER_TAG_TIMEOUT_MS;
    const timer = setTimeout(() => {
        controller.abort(new DOMException('sticker tagging timed out', 'TimeoutError'));
    }, timeoutMs);
    if (typeof timer.unref === 'function')
        timer.unref();
    try {
        const turn = await port.adapter.complete(request, controller.signal);
        port.onUsage?.(turn.usage, deduped.length);
        if (typeof turn.text !== 'string' || turn.text.trim() === '') {
            return { kind: 'failed' };
        }
        const parsedArray = extractJsonArray(turn.text);
        if (parsedArray === null)
            return { kind: 'failed' };
        const byIndex = new Map();
        for (const raw of parsedArray) {
            const parsed = parseItem(raw);
            if (parsed !== null && parsed.index <= deduped.length) {
                byIndex.set(parsed.index, parsed.update);
            }
        }
        const expanded = [];
        deduped.forEach((primary, idx) => {
            const update = byIndex.get(idx + 1);
            const group = payloadToItems.get(primary.payload) ?? [primary];
            for (const member of group) {
                expanded.push(update !== undefined
                    ? Object.freeze({ stickerId: member.record.id, ok: true, update })
                    : Object.freeze({ stickerId: member.record.id, ok: false }));
            }
        });
        return { kind: 'ok', results: Object.freeze(expanded) };
    }
    catch (error) {
        port.onError?.(error, deduped.length);
        return { kind: isTransientTagError(error) ? 'transient' : 'failed' };
    }
    finally {
        clearTimeout(timer);
    }
}
function packMediaChunks(items) {
    const chunks = [];
    let current = [];
    let currentBytes = 0;
    let currentHasStoryboard = false;
    for (const item of items) {
        const itemHasStoryboard = item.storyboard !== undefined;
        const nextHasStoryboard = currentHasStoryboard || itemHasStoryboard;
        const maxChunkCount = nextHasStoryboard ? MAX_ANIMATED_CHUNK_IMAGES : MAX_MODEL_IMAGE_URLS;
        const wouldOverflowCount = current.length >= maxChunkCount;
        const wouldOverflowBytes = current.length > 0 && (currentBytes + item.rawBytes > MAX_CHUNK_INLINE_BYTES);
        const transportMismatch = current.length > 0 && current[0].transport !== item.transport;
        if (wouldOverflowCount || wouldOverflowBytes || transportMismatch) {
            chunks.push(current);
            current = [];
            currentBytes = 0;
            currentHasStoryboard = false;
        }
        current.push(item);
        currentBytes += item.rawBytes;
        currentHasStoryboard = currentHasStoryboard || itemHasStoryboard;
    }
    if (current.length > 0)
        chunks.push(current);
    return chunks;
}
/**
 * Tags a batch of stickers using local downloaded blobs (base64 data URIs) when
 * available so expired QQ CDN rkeys never break delayed batch tagging, falling
 * back to source URLs only when a local blob is missing or oversized.
 * Chunks respect both MAX_MODEL_IMAGE_URLS (8) and an inline byte cap; if a
 * multi-image chunk fails, isolates individual items so one bad image never
 * drops its siblings.
 */
export async function tagStickerBatch(batch, port) {
    if (batch.length === 0)
        return Object.freeze([]);
    const allResults = [];
    const prepared = [];
    for (const record of batch) {
        const media = await prepareStickerMedia(record, port);
        if (media === null) {
            allResults.push(Object.freeze({ stickerId: record.id, ok: false }));
        }
        else {
            prepared.push(media);
        }
    }
    for (const chunk of packMediaChunks(prepared)) {
        const chunkOutcome = await runSingleVisionCall(chunk, port);
        if (chunkOutcome.kind === 'ok') {
            allResults.push(...chunkOutcome.results);
            continue;
        }
        if (chunkOutcome.kind === 'transient') {
            // Stop early on balance/rate-limit/5xx/timeout outages to avoid a 9x single-item retry storm.
            for (const item of chunk) {
                allResults.push(Object.freeze({ stickerId: item.record.id, ok: false, transient: true }));
            }
            break;
        }
        if (chunk.length === 1) {
            allResults.push(Object.freeze({ stickerId: chunk[0].record.id, ok: false }));
            continue;
        }
        // Fallback: isolate per-item so one bad image does not fail sibling stickers
        for (const item of chunk) {
            const single = await runSingleVisionCall([item], port);
            if (single.kind === 'ok' && single.results.length === 1) {
                allResults.push(single.results[0]);
            }
            else {
                allResults.push(Object.freeze({
                    stickerId: item.record.id,
                    ok: false,
                    ...(single.kind === 'transient' ? { transient: true } : {})
                }));
                if (single.kind === 'transient')
                    break;
            }
        }
    }
    return Object.freeze(allResults);
}
