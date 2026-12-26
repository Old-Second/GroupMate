import { createYunzaiTtsReplyPort, ttsTargetEncoding } from '../presentation/yunzai-tts-reply-port.js';
import { findAzureVoice } from './host-chat-policy.js';
export const TTS_OPERATION_TIMEOUT_MS = 120_000;
export const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
export async function boundedResponseBytes(response, maximumBytes) {
    const contentLength = response.headers?.get?.('content-length');
    if (contentLength !== null && contentLength !== undefined) {
        const normalized = String(contentLength).trim();
        if (!/^(?:0|[1-9][0-9]*)$/.test(normalized) ||
            Number(normalized) <= 0 || Number(normalized) > maximumBytes) {
            throw new Error('audio download size is invalid');
        }
    }
    if (response.body?.[Symbol.asyncIterator] === undefined) {
        throw new Error('audio download body is unavailable');
    }
    const chunks = [];
    let byteLength = 0;
    for await (const chunk of response.body) {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
        byteLength += bytes.byteLength;
        if (byteLength > maximumBytes) {
            response.body.destroy?.();
            throw new Error('audio download size is invalid');
        }
        chunks.push(bytes);
    }
    if (byteLength === 0)
        throw new Error('audio download size is invalid');
    return Buffer.concat(chunks, byteLength);
}
export function boundedAudioBytes(value) {
    if (!(value instanceof Uint8Array) || value.byteLength === 0 ||
        value.byteLength > MAX_AUDIO_BYTES)
        throw new Error('audio resource size is invalid');
    return new Uint8Array(value);
}
export function decodeBoundedAudioBase64(value) {
    if (typeof value !== 'string' || value === '' ||
        value.length > Math.ceil(MAX_AUDIO_BYTES * 4 / 3) + 4) {
        throw new Error('audio resource size is invalid');
    }
    return boundedAudioBytes(Buffer.from(value, 'base64'));
}
async function waitForQueueSlot(previous, signal) {
    if (signal?.aborted === true)
        throw signal.reason;
    if (signal === undefined)
        return await previous;
    await new Promise((resolve, reject) => {
        let settled = false;
        const finishResolve = () => {
            if (settled)
                return;
            settled = true;
            signal.removeEventListener('abort', abort);
            resolve();
        };
        const finishReject = (reason) => {
            if (settled)
                return;
            settled = true;
            signal.removeEventListener('abort', abort);
            reject(reason);
        };
        const abort = () => finishReject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        previous.then(() => finishResolve(), error => finishReject(error));
    });
}
function createTtsOperationBoundary(signal) {
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted === true)
        forwardAbort();
    else
        signal?.addEventListener('abort', forwardAbort, { once: true });
    const timer = setTimeout(() => {
        controller.abort(new DOMException('TTS operation timed out', 'TimeoutError'));
    }, TTS_OPERATION_TIMEOUT_MS);
    timer.unref?.();
    return Object.freeze({
        signal: controller.signal,
        dispose() {
            clearTimeout(timer);
            signal?.removeEventListener('abort', forwardAbort);
        }
    });
}
export function createHostTtsPort(dependencies) {
    let lowMemoryTtsTail = Promise.resolve();
    async function runLowMemoryTts(operation, signal) {
        const previous = lowMemoryTtsTail;
        let release;
        const own = new Promise(resolve => { release = resolve; });
        lowMemoryTtsTail = previous.then(() => own, () => own);
        try {
            await waitForQueueSlot(previous, signal);
            return await operation();
        }
        finally {
            release();
        }
    }
    async function audioResource(value, raw, signal) {
        const record = value !== null && typeof value === 'object'
            ? value
            : {};
        const nested = record.data !== null && typeof record.data === 'object'
            ? record.data
            : undefined;
        const file = record.file ?? nested?.file ?? value;
        if (file instanceof Uint8Array) {
            const data = boundedAudioBytes(file);
            return Object.freeze({
                kind: 'buffer', data,
                mimeType: 'audio/wav', byteLength: data.byteLength
            });
        }
        if (typeof file !== 'string' || file === '')
            throw new Error('audio resource is invalid');
        if (file.startsWith('base64://')) {
            const data = decodeBoundedAudioBase64(file.slice('base64://'.length));
            return Object.freeze({ kind: 'buffer', data, mimeType: 'audio/silk', byteLength: data.byteLength });
        }
        if (file.startsWith('protobuf://')) {
            const byteLength = decodeBoundedAudioBase64(file.slice('protobuf://'.length)).byteLength;
            return Object.freeze({ kind: 'local_path', path: file, mimeType: 'audio/silk', byteLength });
        }
        if (/^https?:\/\//i.test(file)) {
            const response = await dependencies.fetch(file, { signal });
            if (!response.ok)
                throw new Error('audio download failed');
            const data = await boundedResponseBytes(response, MAX_AUDIO_BYTES);
            return Object.freeze({ kind: 'buffer', data, mimeType: 'audio/wav', byteLength: data.byteLength });
        }
        try {
            const localPath = file.replace(/^file:\/\//, '');
            const stat = await dependencies.statFile(localPath);
            if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_AUDIO_BYTES) {
                throw new Error('audio file size is invalid');
            }
            const data = await dependencies.readFile(localPath);
            return Object.freeze({
                kind: 'buffer', data,
                mimeType: 'audio/wav', byteLength: data.byteLength
            });
        }
        catch {
            if (raw instanceof Uint8Array) {
                const data = boundedAudioBytes(raw);
                return Object.freeze({
                    kind: 'buffer', data,
                    mimeType: 'audio/wav', byteLength: data.byteLength
                });
            }
            throw new Error('audio path is unavailable');
        }
    }
    async function synthesizeTts(input, outerSignal) {
        const boundary = createTtsOperationBoundary(outerSignal);
        const signal = boundary.signal;
        try {
            if (signal.aborted) {
                return Object.freeze({ kind: 'failed_definite', code: 'aborted_before_dispatch' });
            }
            if (!dependencies.ttsConfigured(input.mode)) {
                return Object.freeze({ kind: 'failed_definite', code: 'synthesis_rejected' });
            }
            let raw;
            let temporaryFile;
            try {
                if (input.mode === 'vits-uma-genshin-honkai') {
                    raw = await dependencies.generateVitsAudio(input.text, input.voice, undefined, undefined, undefined, undefined, signal);
                }
                else if (input.mode === 'azure') {
                    const voice = findAzureVoice(dependencies.azureVoices, input.voice);
                    const languageDetail = typeof voice?.languageDetail === 'string' ? voice.languageDetail : '';
                    const languagePrefix = languageDetail.startsWith('E')
                        ? '英'
                        : languageDetail.charAt(0);
                    const text = languagePrefix && languagePrefix !== '中'
                        ? (await dependencies.translate(input.text, languagePrefix, 'auto', signal)).replaceAll('\n', '')
                        : input.text;
                    const ssml = await dependencies.azureTts.generateSsml(text, {
                        speaker: input.voice,
                        emotion: input.emotion,
                        emotionDegree: input.emotionDegree
                    });
                    raw = await dependencies.azureTts.generateAudio(text, { speaker: input.voice }, ssml, signal);
                    temporaryFile = typeof raw === 'string' ? raw : undefined;
                }
                else if (input.mode === 'deepseek') {
                    if (dependencies.deepseekTts === undefined) {
                        return Object.freeze({ kind: 'failed_definite', code: 'synthesis_rejected' });
                    }
                    const voice = input.voice === '随机'
                        ? (Math.random() < 0.5 ? 'stella' : 'tide')
                        : input.voice === 'tide' ? 'tide' : 'stella';
                    const wav = await dependencies.deepseekTts(input.text, voice, signal);
                    raw = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength);
                }
                else {
                    const text = (await dependencies.translate(input.text, '日', 'auto', signal)).replaceAll('\n', '');
                    raw = await dependencies.voiceVoxTts.generateAudio(text, { speaker: input.voice, signal });
                }
                if (signal.aborted) {
                    return Object.freeze({ kind: 'outcome_unknown', code: 'synthesis_abort_after_dispatch' });
                }
                const hostSegment = dependencies.segment();
                if (input.recordEncoding === 'adapter_native') {
                    if (typeof hostSegment?.record !== 'function') {
                        return Object.freeze({ kind: 'failed_definite', code: 'synthesis_rejected' });
                    }
                    return Object.freeze({
                        kind: 'ready',
                        audio: await audioResource(hostSegment.record(raw), raw, signal)
                    });
                }
                const uploadRecord = await dependencies.loadUploadRecord();
                let sendable = await uploadRecord(raw, input.mode, input.recordEncoding === 'shamrock_passthrough', signal);
                if (signal.aborted) {
                    return Object.freeze({ kind: 'outcome_unknown', code: 'synthesis_abort_after_dispatch' });
                }
                if (!sendable && typeof hostSegment?.record === 'function') {
                    sendable = hostSegment.record(raw);
                }
                if (!sendable)
                    return Object.freeze({ kind: 'failed_definite', code: 'synthesis_rejected' });
                return Object.freeze({ kind: 'ready', audio: await audioResource(sendable, raw, signal) });
            }
            catch {
                return Object.freeze({ kind: 'outcome_unknown', code: 'synthesis_exception' });
            }
            finally {
                if (typeof temporaryFile === 'string') {
                    await dependencies.unlinkFile(temporaryFile).catch(() => undefined);
                }
            }
        }
        finally {
            boundary.dispose();
        }
    }
    const ttsTargets = Object.freeze({
        async forTarget(target) {
            const bot = await dependencies.botPicker.pick(target.botId);
            if (bot === null)
                return 'unavailable';
            const record = bot;
            const adapterObj = record.adapter !== null && typeof record.adapter === 'object'
                ? record.adapter
                : undefined;
            const adapter = String(adapterObj?.name ?? record.adapter ?? '').toLowerCase();
            return ttsTargetEncoding(adapter);
        }
    });
    const ttsBackend = Object.freeze({
        async synthesize(input, signal) {
            try {
                return await runLowMemoryTts(async () => await synthesizeTts(input, signal), signal);
            }
            catch {
                return Object.freeze({ kind: 'failed_definite', code: 'aborted_before_dispatch' });
            }
        }
    });
    return createYunzaiTtsReplyPort({ targets: ttsTargets, backend: ttsBackend });
}
