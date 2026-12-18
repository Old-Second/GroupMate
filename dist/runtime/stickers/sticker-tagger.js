import { MAX_MODEL_IMAGE_URLS } from '../../agent/model/model-adapter.js';
const SYSTEM_PROMPT = [
    '你是群聊表情包语义标注与合规审核器。',
    '用户会按顺序提供 1 到 8 张聊天表情包（编号从 1 开始，对应提供的图片顺序）。',
    '请对每一张表情包输出简明准确的中文语义标签，并判断其是否适合在普通熟人 QQ 群聊中发送。',
    '合规标准：明显涉政敏感、色情低俗露骨、血腥暴力、人身侮辱/仇恨或含真实个人隐私证件/地址信息时，safe 设为 false，并在 safetyReason 中简述原因；普通搞笑梗图、二次元、动物、反讽吐槽表情包均设为 safe: true。',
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
async function runSingleVisionCall(batch, port) {
    const model = port.model().trim();
    if (model === '')
        return null;
    // Deduplicate URLs per adapter requirement (unique imageUrls)
    const deduped = [];
    const seenUrls = new Set();
    for (const item of batch) {
        const url = item.lastSourceUrl.trim();
        if (!url || seenUrls.has(url))
            continue;
        seenUrls.add(url);
        deduped.push(item);
        if (deduped.length >= MAX_MODEL_IMAGE_URLS)
            break;
    }
    if (deduped.length === 0)
        return null;
    const prompt = deduped.length === 1
        ? '请对这 1 张表情包（index=1）输出 JSON 数组。'
        : `请按图片顺序对这 ${deduped.length} 张表情包（index=1 到 ${deduped.length}）分别标注并输出 JSON 数组。`;
    const request = Object.freeze({
        model,
        messages: Object.freeze([
            Object.freeze({ role: 'system', content: SYSTEM_PROMPT }),
            Object.freeze({
                role: 'user',
                content: prompt,
                imageUrls: Object.freeze(deduped.map(item => item.lastSourceUrl.trim()))
            })
        ]),
        tools: Object.freeze([]),
        toolMode: 'disabled',
        streaming: false,
        maxOutputTokens: Math.min(2_048, Math.max(512, deduped.length * 256)),
        reasoning: Object.freeze({ enabled: false }),
        temperature: 0.2
    });
    const controller = new AbortController();
    const timeoutMs = port.timeoutMs ?? 60_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function')
        timer.unref();
    try {
        const turn = await port.adapter.complete(request, controller.signal);
        port.onUsage?.(turn.usage, deduped.length);
        if (typeof turn.text !== 'string' || turn.text.trim() === '') {
            return null;
        }
        const parsedArray = extractJsonArray(turn.text);
        if (parsedArray === null)
            return null;
        const byIndex = new Map();
        for (const raw of parsedArray) {
            const parsed = parseItem(raw);
            if (parsed !== null && parsed.index <= deduped.length) {
                byIndex.set(parsed.index, parsed.update);
            }
        }
        return Object.freeze(deduped.map((item, idx) => {
            const update = byIndex.get(idx + 1);
            return update !== undefined
                ? Object.freeze({ stickerId: item.id, ok: true, update })
                : Object.freeze({ stickerId: item.id, ok: false });
        }));
    }
    catch {
        return null;
    }
    finally {
        clearTimeout(timer);
    }
}
/**
 * Tags a batch of stickers in multimodal calls chunked at MAX_MODEL_IMAGE_URLS (8)
 * images per request. If a multi-image chunk fails (e.g., one expired URL or oversized
 * animated GIF rejected by the provider), isolates individual items in that chunk so
 * one bad image never drops its siblings.
 */
export async function tagStickerBatch(batch, port) {
    if (batch.length === 0)
        return Object.freeze([]);
    const allResults = [];
    for (let offset = 0; offset < batch.length; offset += MAX_MODEL_IMAGE_URLS) {
        const chunk = batch.slice(offset, offset + MAX_MODEL_IMAGE_URLS);
        const chunkResult = await runSingleVisionCall(chunk, port);
        if (chunkResult !== null) {
            allResults.push(...chunkResult);
            continue;
        }
        if (chunk.length === 1) {
            allResults.push(Object.freeze({ stickerId: chunk[0].id, ok: false }));
            continue;
        }
        // Fallback: isolate per-item so one expired URL does not fail sibling stickers
        for (const item of chunk) {
            const single = await runSingleVisionCall([item], port);
            if (single !== null && single.length === 1) {
                allResults.push(single[0]);
            }
            else {
                allResults.push(Object.freeze({ stickerId: item.id, ok: false }));
            }
        }
    }
    return Object.freeze(allResults);
}
