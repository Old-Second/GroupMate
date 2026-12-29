import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
const MAX_EXTRACTED_PER_MESSAGE = 4;
const DOWNLOAD_TIMEOUT_MS = 15_000;
const ALLOWED_IMAGE_SUB_TYPES = new Set([1, 7, 11]);
export function detectImageMagic(header) {
    if (header.length < 12)
        return null;
    // GIF87a / GIF89a
    if (header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x38 &&
        (header[4] === 0x37 || header[4] === 0x39) && header[5] === 0x61) {
        return Object.freeze({ ext: 'gif', mimeType: 'image/gif' });
    }
    // PNG
    if (header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
        header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a) {
        return Object.freeze({ ext: 'png', mimeType: 'image/png' });
    }
    // JPEG
    if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
        return Object.freeze({ ext: 'jpg', mimeType: 'image/jpeg' });
    }
    // RIFF....WEBP
    if (header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46 &&
        header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50) {
        return Object.freeze({ ext: 'webp', mimeType: 'image/webp' });
    }
    return null;
}
function isHttpUrl(value) {
    try {
        const parsed = new URL(value);
        return (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
            parsed.username === '' && parsed.password === '' && parsed.hash === '';
    }
    catch {
        return false;
    }
}
/**
 * Extracts sticker segments from a Yunzai message array:
 * - images marked asface=true
 * - images with sub_type in {1 (animated sticker), 7 (QQ meme/hot image), 11 (sticker/animated)}
 * - images without sub_type whose summary is exactly '[动画表情]'
 * - QQ mall stickers (type === 'mface')
 * Ordinary group photos (sub_type=0) and miscellaneous formats (sub_type=13/14) are strictly ignored.
 */
export function extractAnimatedStickerCandidates(message) {
    if (!Array.isArray(message))
        return Object.freeze([]);
    const seen = new Set();
    const out = [];
    for (const raw of message) {
        if (raw === null || typeof raw !== 'object')
            continue;
        const item = raw;
        const data = item.data !== null && typeof item.data === 'object'
            ? item.data
            : undefined;
        const rawUrl = typeof item.url === 'string'
            ? item.url
            : (typeof data?.url === 'string' ? data.url : '');
        const url = rawUrl.trim();
        if (!url || !isHttpUrl(url) || seen.has(url))
            continue;
        let isSticker = false;
        if (item.asface === true || data?.asface === true) {
            isSticker = true;
        }
        else if (item.type === 'mface') {
            isSticker = true;
        }
        else if (item.type === 'image') {
            const subTypeRaw = item.sub_type ?? item.subType ?? data?.sub_type ?? data?.subType;
            const hasSubType = subTypeRaw !== undefined && subTypeRaw !== null && String(subTypeRaw).trim() !== '';
            if (hasSubType) {
                isSticker = ALLOWED_IMAGE_SUB_TYPES.has(Number(subTypeRaw));
            }
            else {
                const summary = String(item.summary ?? data?.summary ?? '').trim();
                if (summary === '[动画表情]')
                    isSticker = true;
            }
        }
        if (!isSticker)
            continue;
        seen.add(url);
        out.push(Object.freeze({ url }));
        if (out.length >= MAX_EXTRACTED_PER_MESSAGE)
            break;
    }
    return Object.freeze(out);
}
function safeUnlink(filePath) {
    try {
        if (existsSync(filePath))
            unlinkSync(filePath);
    }
    catch { /* best effort */ }
}
/**
 * Streams a sticker image to disk while incrementally hashing sha256 and enforcing
 * a strict byte cap. Never buffers the full image into the JS heap.
 */
export async function downloadStickerBlob(input) {
    if (!isHttpUrl(input.url)) {
        return Object.freeze({ ok: false, reason: 'invalid_url' });
    }
    mkdirSync(input.blobDir, { recursive: true });
    const fetchFn = input.fetchFn ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    if (typeof timer.unref === 'function')
        timer.unref();
    const tmpPath = path.join(input.blobDir, `.tmp-${Date.now()}-${randomBytes(6).toString('hex')}`);
    let ws = null;
    try {
        const resp = await fetchFn(input.url, {
            method: 'GET',
            redirect: 'follow',
            signal: controller.signal
        });
        if (!resp.ok || resp.body === null) {
            return Object.freeze({ ok: false, reason: 'network_error' });
        }
        const contentLengthHeader = resp.headers.get('content-length');
        if (contentLengthHeader !== null) {
            const declared = Number(contentLengthHeader);
            if (Number.isFinite(declared) && declared > input.maxBytes) {
                controller.abort();
                return Object.freeze({ ok: false, reason: 'too_large' });
            }
        }
        const hash = createHash('sha256');
        const headerBuf = Buffer.alloc(16);
        let headerFilled = 0;
        let totalBytes = 0;
        ws = createWriteStream(tmpPath, { mode: 0o600 });
        const reader = resp.body.getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            if (value === undefined || value.byteLength === 0)
                continue;
            totalBytes += value.byteLength;
            if (totalBytes > input.maxBytes) {
                controller.abort();
                await reader.cancel().catch(() => undefined);
                ws.destroy();
                ws = null;
                safeUnlink(tmpPath);
                return Object.freeze({ ok: false, reason: 'too_large' });
            }
            if (headerFilled < headerBuf.length) {
                const take = Math.min(headerBuf.length - headerFilled, value.byteLength);
                headerBuf.set(value.subarray(0, take), headerFilled);
                headerFilled += take;
            }
            hash.update(value);
            if (!ws.write(value)) {
                const stream = ws;
                await new Promise((resolve, reject) => {
                    const onDrain = () => {
                        stream.off('error', onError);
                        resolve();
                    };
                    const onError = (err) => {
                        stream.off('drain', onDrain);
                        reject(err);
                    };
                    stream.once('drain', onDrain);
                    stream.once('error', onError);
                });
            }
        }
        const closingStream = ws;
        await new Promise((resolve, reject) => {
            const onError = (err) => { reject(err); };
            closingStream.once('error', onError);
            closingStream.end(() => {
                closingStream.off('error', onError);
                resolve();
            });
        });
        ws = null;
        if (totalBytes === 0) {
            safeUnlink(tmpPath);
            return Object.freeze({ ok: false, reason: 'invalid_format' });
        }
        const detected = detectImageMagic(headerBuf.subarray(0, headerFilled));
        if (detected === null) {
            safeUnlink(tmpPath);
            return Object.freeze({ ok: false, reason: 'invalid_format' });
        }
        const sha256 = hash.digest('hex');
        const finalPath = path.join(input.blobDir, `${sha256}.${detected.ext}`);
        if (existsSync(finalPath)) {
            safeUnlink(tmpPath);
        }
        else {
            renameSync(tmpPath, finalPath);
        }
        return Object.freeze({
            ok: true,
            blob: Object.freeze({
                sha256,
                ext: detected.ext,
                mimeType: detected.mimeType,
                byteSize: totalBytes,
                filePath: finalPath
            })
        });
    }
    catch {
        if (ws !== null) {
            try {
                ws.destroy();
            }
            catch { /* ignore stream destroy failure on abort */ }
        }
        safeUnlink(tmpPath);
        return Object.freeze({ ok: false, reason: 'network_error' });
    }
    finally {
        clearTimeout(timer);
    }
}
