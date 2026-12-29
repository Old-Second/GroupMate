import { createBrowserReleaseLog, releaseBrowserAfterRender } from '../browser-release.js';
import { finiteInteger } from '../host/host-config-values.js';
import { inspectImageDimensions } from '../image-dimensions.js';
import { DHASH_HEIGHT, DHASH_WIDTH, computeDHash256FromRgba, isAnimatedImageBytes } from '../stickers/sticker-perceptual-hash.js';
import { detectBlockedWebPage, isSafeSubresourceUrl } from '../web-preview/web-preview-classifier.js';
const BROWSER_RELEASE_TIMEOUT_MS = 5_000;
const MAX_PICTURE_RASTER_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_RESIZE_INPUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_RESIZE_TIMEOUT_MS = 15_000;
const DEFAULT_RESIZE_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_CAPTURE_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
function createBrowserOperationBoundary(timeoutMs, signal) {
    const controller = new AbortController();
    const forward = () => controller.abort(signal?.reason);
    if (signal?.aborted)
        forward();
    else
        signal?.addEventListener('abort', forward, { once: true });
    const timer = setTimeout(() => controller.abort(new DOMException('browser operation timed out', 'TimeoutError')), timeoutMs);
    timer.unref?.();
    return {
        signal: controller.signal,
        dispose() {
            clearTimeout(timer);
            signal?.removeEventListener('abort', forward);
        }
    };
}
// Each operation hands its result either to the caller or to late cleanup.
// Abort rejects immediately even if a Puppeteer method never settles.
async function step(signal, run, late) {
    if (signal.aborted)
        throw signal.reason;
    return await new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        const detach = () => signal.removeEventListener('abort', abort);
        try {
            Promise.resolve(run()).then(value => {
                detach();
                if (signal.aborted) {
                    if (late)
                        void late(value).catch(() => undefined);
                }
                else
                    resolve(value);
            }, error => { detach(); reject(error); });
        }
        catch (error) {
            detach();
            reject(error);
        }
    });
}
async function bounded(operation, fallback) {
    let timer;
    try {
        return await Promise.race([operation, new Promise(resolve => {
                timer = setTimeout(() => resolve(fallback), BROWSER_RELEASE_TIMEOUT_MS);
                timer.unref?.();
            })]);
    }
    finally {
        clearTimeout(timer);
    }
}
async function closePageWithinBoundary(page) {
    let waiting = true;
    const close = async () => {
        if (page.isClosed?.())
            return true;
        try {
            await page.close();
        }
        catch {
            // A rejection may arrive after a successful close. Retry only a page
            // that is demonstrably still open, within the original cleanup budget.
            const closed = page.isClosed?.();
            if (!waiting || closed !== false)
                return closed === true;
            await page.close();
        }
        return true;
    };
    try {
        return await bounded(close(), false);
    }
    catch {
        return false;
    }
    finally {
        waiting = false;
    }
}
function boundedScreenshotDpr(width, height, requested) {
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(requested) ||
        !Number.isFinite(height) || height <= 0)
        return null;
    const maximum = Math.sqrt(MAX_PICTURE_RASTER_BYTES / (width * height * 4));
    const bounded = Math.min(Math.max(requested, 0.5), 4, maximum);
    return bounded < 0.5 ? null : Math.floor(bounded * 100) / 100;
}
export function createBrowserRenderPorts(host) {
    // Concurrent captures share the manager's cached handle, never the page.
    const usage = new WeakMap();
    async function acquire(manager) {
        const browser = await manager.getBrowser();
        if (!browser)
            return;
        const state = usage.get(browser) ?? { active: 0, release: false, closing: false };
        if (state.closing)
            return;
        usage.set(browser, state);
        state.active++;
        return {
            browser,
            async finish(release) {
                state.release ||= release;
                if (--state.active > 0 || !state.release)
                    return;
                state.closing = true;
                let waiting = true;
                const operation = releaseBrowserAfterRender({ browser, canRetry: () => waiting, reportFailure: () => undefined }).then(result => {
                    if (result === 'closed' || result === 'disconnected') {
                        if (manager.browser === browser)
                            manager.browser = null;
                    }
                    else {
                        state.closing = false;
                    }
                    return result;
                });
                const outcome = await bounded(operation, 'failed');
                waiting = false;
                if (outcome === 'failed') {
                    // Avoid permanent local_renderer_unavailable deadlock when browser close hangs past timeout.
                    if (manager.browser === browser)
                        manager.browser = null;
                    try {
                        browser.process?.()?.kill?.('SIGKILL');
                    }
                    catch { /* best-effort force termination */ }
                }
                try {
                    host.onRelease(createBrowserReleaseLog(outcome));
                }
                catch { /* best-effort telemetry */ }
            }
        };
    }
    async function capture(input, signal) {
        if (signal?.aborted)
            return Object.freeze({ kind: 'not_rendered', code: 'render_failed' });
        const local = 'html' in input;
        if (local && input.live2d !== null)
            return Object.freeze({ kind: 'not_rendered', code: 'live2d_unavailable' });
        const timeout = finiteInteger(host.timeout(), input.timeoutMs, 1_000, input.timeoutMs);
        const boundary = createBrowserOperationBoundary(timeout, signal);
        const active = boundary.signal;
        let lease;
        let page;
        try {
            const manager = await step(active, () => host.manager());
            lease = await step(active, () => acquire(manager), async (late) => await late?.finish(true));
            if (!lease)
                return Object.freeze({ kind: 'not_rendered', code: 'local_renderer_unavailable' });
            const { browser } = lease;
            const current = await step(active, () => browser.newPage(), async (late) => { await closePageWithinBoundary(late); });
            page = current;
            const { width, deviceScaleFactor } = local ? input.viewport : input;
            const viewport = (scale) => current.setViewport({ width, height: 720, deviceScaleFactor: scale });
            await step(active, () => viewport(Math.min(deviceScaleFactor, 1)));
            const options = { waitUntil: 'networkidle0', timeout };
            await step(active, () => local ? current.setContent(input.html, options) : current.goto(input.pageUrl, options));
            const height = await step(active, () => current.evaluate(() => Math.max(document.documentElement?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0)));
            const dpr = boundedScreenshotDpr(width, height, deviceScaleFactor);
            if (dpr === null || height > input.maxContentHeightCssPx) {
                return Object.freeze({ kind: 'not_rendered', code: 'height_limit' });
            }
            await step(active, () => viewport(dpr));
            const png = await step(active, () => current.screenshot({ type: 'png', fullPage: true }));
            if (active.aborted || !png.byteLength || png.byteLength > MAX_IMAGE_BYTES) {
                return Object.freeze({ kind: 'not_rendered', code: 'render_failed' });
            }
            return Object.freeze({
                kind: 'rendered',
                source: local ? 'local' : 'remote_page_local_browser',
                resource: Object.freeze({
                    kind: 'buffer', data: new Uint8Array(png), mimeType: 'image/png', byteLength: png.byteLength
                })
            });
        }
        catch {
            return Object.freeze({ kind: 'not_rendered', code: active.aborted ? 'render_timeout' : 'render_failed' });
        }
        finally {
            // Abort and normal completion converge here. Late results use the same cleanup functions.
            try {
                const pageClosed = !page || await closePageWithinBoundary(page);
                await lease?.finish(!pageClosed || active.aborted || (local ? input.closeBrowserAfterRender : host.closeRemoteBrowser()));
            }
            finally {
                boundary.dispose();
            }
        }
    }
    async function resizeImage(bytes, mimeType, maxDimension, maxBytes = DEFAULT_RESIZE_MAX_BYTES, signal) {
        if (signal?.aborted)
            return null;
        if (bytes.byteLength === 0 || bytes.byteLength > MAX_RESIZE_INPUT_BYTES)
            return null;
        if (mimeType === 'image/gif')
            return null;
        const safeMaxDim = Math.min(Math.max(Math.trunc(maxDimension || 2_048), 512), 4_096);
        const safeMaxBytes = Math.min(Math.max(Math.trunc(maxBytes || DEFAULT_RESIZE_MAX_BYTES), 64 * 1024), MAX_IMAGE_BYTES);
        const boundary = createBrowserOperationBoundary(DEFAULT_RESIZE_TIMEOUT_MS, signal);
        const active = boundary.signal;
        let lease;
        let page;
        try {
            const manager = await step(active, () => host.manager());
            lease = await step(active, () => acquire(manager), async (late) => await late?.finish(true));
            if (!lease)
                return null;
            const { browser } = lease;
            const current = await step(active, () => browser.newPage(), async (late) => { await closePageWithinBoundary(late); });
            page = current;
            const dataUrl = `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`;
            const encoded = await step(active, () => current.evaluate(async (payload) => {
                const img = new Image();
                const loaded = await new Promise(resolve => {
                    img.onload = () => resolve(true);
                    img.onerror = () => resolve(false);
                    img.src = payload.dataUrl;
                });
                if (!loaded || img.naturalWidth <= 0 || img.naturalHeight <= 0)
                    return null;
                const scale = Math.min(1, payload.maxDim / Math.max(img.naturalWidth, img.naturalHeight));
                const targetW = Math.max(1, Math.round(img.naturalWidth * scale));
                const targetH = Math.max(1, Math.round(img.naturalHeight * scale));
                const canvas = document.createElement('canvas');
                canvas.width = targetW;
                canvas.height = targetH;
                const ctx = canvas.getContext('2d');
                if (!ctx)
                    return null;
                const estimateBytes = (uri) => {
                    const comma = uri.indexOf(',');
                    if (comma < 0)
                        return Number.POSITIVE_INFINITY;
                    const b64 = uri.slice(comma + 1);
                    const pad = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
                    return Math.floor((b64.length * 3) / 4) - pad;
                };
                ctx.drawImage(img, 0, 0, targetW, targetH);
                if (payload.sourceMime === 'image/png') {
                    const pngUri = canvas.toDataURL('image/png');
                    if (estimateBytes(pngUri) <= payload.maxBytes) {
                        return { mimeType: 'image/png', base64: pngUri.slice(pngUri.indexOf(',') + 1) };
                    }
                }
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, targetW, targetH);
                ctx.drawImage(img, 0, 0, targetW, targetH);
                for (const q of [0.88, 0.78, 0.68, 0.58]) {
                    const jpgUri = canvas.toDataURL('image/jpeg', q);
                    if (estimateBytes(jpgUri) <= payload.maxBytes) {
                        return { mimeType: 'image/jpeg', base64: jpgUri.slice(jpgUri.indexOf(',') + 1) };
                    }
                }
                return null;
            }, { dataUrl, sourceMime: mimeType, maxDim: safeMaxDim, maxBytes: safeMaxBytes }));
            if (encoded === null || typeof encoded !== 'object')
                return null;
            const outBytes = new Uint8Array(Buffer.from(encoded.base64, 'base64'));
            if (outBytes.byteLength === 0 || outBytes.byteLength > safeMaxBytes)
                return null;
            return Object.freeze({ bytes: outBytes, mimeType: encoded.mimeType });
        }
        catch {
            return null;
        }
        finally {
            try {
                const pageClosed = !page || await closePageWithinBoundary(page);
                await lease?.finish(!pageClosed || active.aborted || host.closeRemoteBrowser());
            }
            finally {
                boundary.dispose();
            }
        }
    }
    async function sleepWithSignal(ms, signal) {
        if (ms <= 0 || signal.aborted)
            return;
        await new Promise(resolve => {
            const done = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', done);
                resolve();
            };
            const timer = setTimeout(done, ms);
            timer.unref?.();
            signal.addEventListener('abort', done, { once: true });
        });
    }
    async function captureWebPage(input, signal) {
        if (signal?.aborted)
            return Object.freeze({ kind: 'failed', code: 'timeout' });
        const timeout = finiteInteger(host.timeout(), input.timeoutMs ?? 20_000, 1_000, 30_000);
        const boundary = createBrowserOperationBoundary(timeout, signal);
        const active = boundary.signal;
        let lease;
        let page;
        let reqListener;
        try {
            const initialAllowed = await step(active, () => input.authorizeUrl(input.url, active));
            if (!initialAllowed)
                return Object.freeze({ kind: 'failed', code: 'ssrf_denied' });
            const manager = await step(active, () => host.manager());
            lease = await step(active, () => acquire(manager), async (late) => await late?.finish(true));
            if (!lease)
                return Object.freeze({ kind: 'failed', code: 'unavailable' });
            const current = await step(active, () => lease.browser.newPage(), async (late) => { await closePageWithinBoundary(late); });
            page = current;
            const viewportWidth = Math.min(Math.max(Math.trunc(input.viewportWidth ?? 1_280), 320), 1_920);
            const viewportHeight = Math.min(Math.max(Math.trunc(input.viewportHeight ?? 800), 320), 1_440);
            const maxCaptureHeightPx = Math.min(Math.max(Math.trunc(input.maxCaptureHeightPx ?? 2_400), viewportHeight), 4_096);
            const dpr = Math.min(Math.max(input.deviceScaleFactor ?? 1.25, 0.5), 2);
            await step(active, () => current.setViewport({ width: viewportWidth, height: viewportHeight, deviceScaleFactor: dpr }));
            if (typeof current.setUserAgent === 'function') {
                await step(active, () => current.setUserAgent(input.userAgent ?? DEFAULT_CAPTURE_USER_AGENT));
            }
            if (typeof current.setRequestInterception === 'function' && typeof current.on === 'function') {
                await step(active, () => current.setRequestInterception(true));
                const mainFrame = typeof current.mainFrame === 'function' ? current.mainFrame() : null;
                reqListener = (req) => {
                    void (async () => {
                        try {
                            if (active.aborted) {
                                await req.abort('aborted').catch(() => undefined);
                                return;
                            }
                            const reqUrl = req.url();
                            if (!isSafeSubresourceUrl(reqUrl)) {
                                await req.abort('blockedbyclient').catch(() => undefined);
                                return;
                            }
                            const isNav = req.isNavigationRequest?.() === true;
                            const isMain = mainFrame !== null && req.frame?.() === mainFrame;
                            if ((isNav || isMain) && (reqUrl.startsWith('http://') || reqUrl.startsWith('https://'))) {
                                const allowed = await input.authorizeUrl(reqUrl, active).catch(() => false);
                                if (!allowed) {
                                    await req.abort('blockedbyclient').catch(() => undefined);
                                    return;
                                }
                            }
                            await req.continue().catch(() => undefined);
                        }
                        catch {
                            await req.abort('failed').catch(() => undefined);
                        }
                    })();
                };
                current.on('request', reqListener);
            }
            const response = await step(active, () => current.goto(input.url, { waitUntil: 'domcontentloaded', timeout }));
            const settleMs = Math.min(Math.max(Math.trunc(input.settleMs ?? 1_200), 0), 3_000);
            await sleepWithSignal(settleMs, active);
            if (active.aborted)
                return Object.freeze({ kind: 'failed', code: 'timeout' });
            const meta = await step(active, () => current.evaluate(() => {
                const selectors = [
                    'iframe[src*="turnstile"]',
                    'iframe[src*="recaptcha"]',
                    'iframe[src*="hcaptcha"]',
                    'iframe[src*="captcha"]',
                    '#challenge-running',
                    '#challenge-stage',
                    '.cf-turnstile',
                    '.geetest_holder',
                    '.geetest_panel',
                    '#tcaptcha_transform',
                    '.passMod_dialog-wrapper',
                    '#sec-cpt-if',
                    '.nc-container',
                    '#baxia-dialog-content'
                ].join(',');
                return {
                    title: document.title || '',
                    finalUrl: location.href || '',
                    textSample: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 1_200),
                    scrollHeight: Math.max(document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0),
                    hasCaptchaDom: Boolean(document.querySelector(selectors))
                };
            }));
            const statusRaw = typeof response?.status === 'function' ? response.status() : null;
            const status = typeof statusRaw === 'number' && Number.isInteger(statusRaw) ? statusRaw : null;
            const respUrl = typeof response?.url === 'function' ? response.url() : '';
            const finalUrl = meta.finalUrl || respUrl || (typeof current.url === 'function' ? current.url() : '') || input.url;
            const blockCheck = detectBlockedWebPage({
                status,
                finalUrl,
                title: meta.title,
                textSample: meta.textSample,
                hasCaptchaDom: meta.hasCaptchaDom
            });
            if (blockCheck.blocked) {
                return Object.freeze({
                    kind: 'blocked_page',
                    finalUrl,
                    status,
                    title: meta.title,
                    textSample: meta.textSample,
                    hasCaptchaDom: meta.hasCaptchaDom
                });
            }
            const clipHeight = Math.min(Math.max(meta.scrollHeight || viewportHeight, viewportHeight), maxCaptureHeightPx);
            const png = await step(active, () => current.screenshot({
                type: 'png',
                clip: { x: 0, y: 0, width: viewportWidth, height: clipHeight }
            }));
            if (active.aborted || !png.byteLength || png.byteLength > MAX_IMAGE_BYTES) {
                return Object.freeze({ kind: 'failed', code: active.aborted ? 'timeout' : 'render_failed' });
            }
            return Object.freeze({
                kind: 'captured',
                finalUrl,
                status,
                title: meta.title,
                textSample: meta.textSample,
                hasCaptchaDom: meta.hasCaptchaDom,
                png: new Uint8Array(png)
            });
        }
        catch {
            return Object.freeze({ kind: 'failed', code: active.aborted ? 'timeout' : 'render_failed' });
        }
        finally {
            try {
                if (page !== undefined && reqListener !== undefined && typeof page.off === 'function') {
                    try {
                        page.off('request', reqListener);
                    }
                    catch { /* ignore listener detach errors */ }
                }
                const pageClosed = !page || await closePageWithinBoundary(page);
                await lease?.finish(!pageClosed || active.aborted || input.closeBrowserAfterRender);
            }
            finally {
                boundary.dispose();
            }
        }
    }
    async function computeImageFingerprint(bytes, mimeType, signal) {
        if (signal?.aborted)
            return null;
        if (bytes.byteLength === 0 || bytes.byteLength > MAX_RESIZE_INPUT_BYTES)
            return null;
        if (isAnimatedImageBytes(bytes, mimeType)) {
            const dims = inspectImageDimensions(bytes);
            return Object.freeze({
                dhash: '',
                width: dims?.width ?? 0,
                height: dims?.height ?? 0,
                isAnimated: true
            });
        }
        const boundary = createBrowserOperationBoundary(DEFAULT_RESIZE_TIMEOUT_MS, signal);
        const active = boundary.signal;
        let lease;
        let page;
        try {
            const manager = await step(active, () => host.manager());
            lease = await step(active, () => acquire(manager), async (late) => await late?.finish(true));
            if (!lease)
                return null;
            const { browser } = lease;
            const current = await step(active, () => browser.newPage(), async (late) => { await closePageWithinBoundary(late); });
            page = current;
            const dataUrl = `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`;
            const sampled = await step(active, () => current.evaluate(async (payload) => {
                const img = new Image();
                const loaded = await new Promise(resolve => {
                    img.onload = () => resolve(true);
                    img.onerror = () => resolve(false);
                    img.src = payload.dataUrl;
                });
                if (!loaded || img.naturalWidth <= 0 || img.naturalHeight <= 0)
                    return null;
                const canvas = document.createElement('canvas');
                canvas.width = payload.width;
                canvas.height = payload.height;
                const ctx = canvas.getContext('2d');
                if (!ctx)
                    return null;
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, payload.width, payload.height);
                ctx.drawImage(img, 0, 0, payload.width, payload.height);
                const rgba = ctx.getImageData(0, 0, payload.width, payload.height).data;
                return {
                    width: img.naturalWidth,
                    height: img.naturalHeight,
                    rgba: Array.from(rgba)
                };
            }, { dataUrl, width: DHASH_WIDTH, height: DHASH_HEIGHT }));
            if (sampled === null || typeof sampled !== 'object' || !Array.isArray(sampled.rgba))
                return null;
            const dhash = computeDHash256FromRgba(Uint8Array.from(sampled.rgba), DHASH_WIDTH, DHASH_HEIGHT);
            if (dhash === null)
                return null;
            return Object.freeze({
                dhash,
                width: sampled.width,
                height: sampled.height,
                isAnimated: false
            });
        }
        catch {
            return null;
        }
        finally {
            try {
                const pageClosed = !page || await closePageWithinBoundary(page);
                await lease?.finish(!pageClosed || active.aborted || host.closeRemoteBrowser());
            }
            finally {
                boundary.dispose();
            }
        }
    }
    return Object.freeze({
        local: Object.freeze({ render: capture }),
        remote: Object.freeze({ capture }),
        resizeImage,
        computeImageFingerprint,
        captureWebPage
    });
}
