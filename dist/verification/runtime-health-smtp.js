import net from 'node:net';
import tls from 'node:tls';
import { projectRuntimeAlertPayload } from './runtime-health-alert.js';
const ALL_SIGNALS = Object.freeze([
    'probe',
    'process',
    'plugin',
    'login',
    'identity',
    'channel',
    'release',
    'delivery',
    'disk',
    'memory'
]);
const SIGNAL_LABELS = Object.freeze({
    probe: '外部探针连通',
    process: '机器人进程',
    plugin: 'GroupMate 插件',
    login: 'QQ 登录态',
    identity: '账号身份核验',
    channel: 'OneBot 通道',
    release: '已加载版本核验',
    delivery: '消息投递健康',
    disk: '磁盘剩余空间',
    memory: '内存与换页压力'
});
const STATUS_LABELS = Object.freeze({
    healthy: '正常',
    unhealthy: '异常',
    unknown: '未知',
    quiet: '静默'
});
const HAS_CTL = /[\r\n\0]/;
const SIMPLE_EMAIL = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
function clampTimeoutMs(raw) {
    if (typeof raw !== 'number' || !Number.isFinite(raw))
        return 10_000;
    return Math.max(1_000, Math.min(20_000, Math.trunc(raw)));
}
function isValidHeaderText(value, maxLength) {
    return typeof value === 'string' &&
        value.trim().length > 0 &&
        value.length <= maxLength &&
        !HAS_CTL.test(value);
}
function isValidAddress(value) {
    if (!isValidHeaderText(value, 254))
        return false;
    return SIMPLE_EMAIL.test(value.trim());
}
function encodeMimeSubject(subject) {
    const clean = subject.replace(/[\r\n\0]+/g, ' ').trim();
    return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}
function dotStuffBody(text) {
    const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    return normalized
        .split('\n')
        .map(line => (line.startsWith('.') ? `.${line}` : line))
        .join('\r\n');
}
export function validateSmtpConfig(config) {
    if (config === null || typeof config !== 'object')
        return false;
    if (!isValidHeaderText(config.host, 253) || /\s/.test(config.host.trim()))
        return false;
    if (typeof config.port !== 'number' || !Number.isInteger(config.port) || config.port < 1 || config.port > 65_535) {
        return false;
    }
    if (!isValidHeaderText(config.username, 254))
        return false;
    if (typeof config.password !== 'string' || config.password.length === 0 || config.password.length > 512 || HAS_CTL.test(config.password)) {
        return false;
    }
    if (!isValidAddress(config.from) || !isValidAddress(config.to))
        return false;
    if (config.authMethod !== undefined && config.authMethod !== 'login' && config.authMethod !== 'plain') {
        return false;
    }
    if (config.allowPlaintextForTest === true && !LOOPBACK_HOSTS.has(config.host.trim().toLowerCase())) {
        return false;
    }
    return true;
}
export function formatRuntimeAlertEmail(payload) {
    const kindLabel = payload.kind === 'alert' ? '告警' : '恢复';
    const subject = `[GroupMate][${payload.hostLabel}] ${SIGNAL_LABELS[payload.signal]}${kindLabel}`;
    const readingLines = ALL_SIGNALS.map(signal => (`- ${SIGNAL_LABELS[signal]}：${STATUS_LABELS[payload.readings[signal]]}`));
    const text = [
        payload.summary,
        '',
        `时间：${payload.at}`,
        `主机标识：${payload.hostLabel}`,
        `事件类型：${kindLabel}`,
        `触发项：${SIGNAL_LABELS[payload.signal]}`,
        `磁盘状态：${payload.diskState}`,
        '',
        '各监控项当前状态：',
        ...readingLines,
        '',
        '说明：此邮件仅包含脱敏状态枚举与时间戳，不包含 QQ 号、群号、聊天内容或配置凭据。'
    ].join('\n');
    return Object.freeze({ subject, text });
}
const MAX_SMTP_BUFFER_BYTES = 64 * 1024;
const defaultTransportFactory = Object.freeze({
    connect({ host, port, secure, signal }) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(new SmtpProtocolError('timeout', 'smtp connect timeout'));
                return;
            }
            const cleanHost = host.replace(/^\[|\]$/g, '');
            const isIp = net.isIP(cleanHost) !== 0;
            const socket = secure
                ? tls.connect({
                    host: cleanHost,
                    port,
                    ...(isIp ? {} : { servername: cleanHost }),
                    rejectUnauthorized: true
                })
                : net.connect({ host: cleanHost, port });
            const readyEvent = secure ? 'secureConnect' : 'connect';
            const onAbort = () => {
                cleanup();
                socket.destroy();
                reject(new SmtpProtocolError('timeout', 'smtp connect timeout'));
            };
            const onReady = () => {
                cleanup();
                resolve(socket);
            };
            const onError = (error) => {
                cleanup();
                socket.destroy();
                reject(error);
            };
            const cleanup = () => {
                socket.off(readyEvent, onReady);
                socket.off('error', onError);
                signal?.removeEventListener('abort', onAbort);
            };
            socket.once(readyEvent, onReady);
            socket.once('error', onError);
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    },
    upgradeTls(socket, servername, signal) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                socket.destroy();
                reject(new SmtpProtocolError('timeout', 'smtp tls timeout'));
                return;
            }
            const cleanName = servername.replace(/^\[|\]$/g, '');
            const isIp = net.isIP(cleanName) !== 0;
            const tlsSocket = tls.connect({
                socket: socket,
                ...(isIp ? {} : { servername: cleanName }),
                rejectUnauthorized: true
            });
            const onAbort = () => {
                cleanup();
                tlsSocket.destroy();
                reject(new SmtpProtocolError('timeout', 'smtp tls timeout'));
            };
            const onReady = () => {
                cleanup();
                resolve(tlsSocket);
            };
            const onError = (error) => {
                cleanup();
                tlsSocket.destroy();
                reject(error);
            };
            const cleanup = () => {
                tlsSocket.off('secureConnect', onReady);
                tlsSocket.off('error', onError);
                signal?.removeEventListener('abort', onAbort);
            };
            tlsSocket.once('secureConnect', onReady);
            tlsSocket.once('error', onError);
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }
});
class SmtpProtocolError extends Error {
    errorCode;
    constructor(errorCode, message) {
        super(message);
        this.errorCode = errorCode;
    }
}
class SmtpLineReader {
    #socket;
    #buffer = '';
    #pendingLines = [];
    #completed = [];
    #waiting = null;
    #waitingReject = null;
    #closedError = null;
    #dataListener;
    #errorListener;
    #closeListener;
    constructor(socket) {
        this.#socket = socket;
        this.#dataListener = chunk => this.#onData(chunk);
        this.#errorListener = error => this.#fail(error);
        this.#closeListener = () => this.#fail(new Error('smtp socket closed'));
        socket.on('data', this.#dataListener);
        socket.on('error', this.#errorListener);
        socket.on('close', this.#closeListener);
    }
    detach() {
        this.#socket.off('data', this.#dataListener);
        this.#socket.off('error', this.#errorListener);
        this.#socket.off('close', this.#closeListener);
    }
    #onData(chunk) {
        this.#buffer += chunk.toString('utf8');
        if (Buffer.byteLength(this.#buffer, 'utf8') > MAX_SMTP_BUFFER_BYTES ||
            this.#pendingLines.length > 128 ||
            this.#completed.length > 64) {
            this.#fail(new SmtpProtocolError('connect_error', 'smtp response buffer exceeded'));
            this.#socket.destroy();
            return;
        }
        let newlineIndex = this.#buffer.indexOf('\n');
        while (newlineIndex >= 0) {
            const line = this.#buffer.slice(0, newlineIndex).replace(/\r$/, '');
            this.#buffer = this.#buffer.slice(newlineIndex + 1);
            if (line.length >= 3 && /^\d{3}/.test(line)) {
                this.#pendingLines.push(line);
                if (line.length === 3 || line[3] === ' ') {
                    const lines = this.#pendingLines;
                    this.#pendingLines = [];
                    const code = Number.parseInt(line.slice(0, 3), 10);
                    const response = Object.freeze({ code, lines: Object.freeze(lines) });
                    const resolve = this.#waiting;
                    if (resolve !== null) {
                        this.#waiting = null;
                        this.#waitingReject = null;
                        resolve(response);
                    }
                    else {
                        this.#completed.push(response);
                    }
                }
            }
            newlineIndex = this.#buffer.indexOf('\n');
        }
    }
    #fail(error) {
        if (this.#closedError === null)
            this.#closedError = error;
        const reject = this.#waitingReject;
        this.#waiting = null;
        this.#waitingReject = null;
        reject?.(error);
    }
    readResponse(signal) {
        if (this.#completed.length > 0) {
            return Promise.resolve(this.#completed.shift());
        }
        if (this.#closedError !== null)
            return Promise.reject(this.#closedError);
        if (signal.aborted)
            return Promise.reject(new SmtpProtocolError('timeout', 'smtp timeout'));
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                this.#waiting = null;
                this.#waitingReject = null;
                reject(new SmtpProtocolError('timeout', 'smtp timeout'));
            };
            signal.addEventListener('abort', onAbort, { once: true });
            this.#waiting = response => {
                signal.removeEventListener('abort', onAbort);
                resolve(response);
            };
            this.#waitingReject = error => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            };
        });
    }
}
async function sendCommand(socket, reader, command, expectedCodes, errorCode, signal) {
    socket.write(`${command}\r\n`);
    const response = await reader.readResponse(signal);
    if (!expectedCodes.includes(response.code)) {
        throw new SmtpProtocolError(errorCode, `unexpected smtp status ${response.code}`);
    }
    return response;
}
export async function sendSmtpTextEmail(config, message, transportFactory = defaultTransportFactory) {
    if (!validateSmtpConfig(config) || !isValidHeaderText(message.subject, 240) || typeof message.text !== 'string') {
        return Object.freeze({ ok: false, errorCode: 'invalid_config' });
    }
    const host = config.host.trim();
    const from = config.from.trim();
    const to = config.to.trim();
    const secure = config.secure ?? config.port === 465;
    const allowPlaintext = config.allowPlaintextForTest === true;
    const timeoutMs = clampTimeoutMs(config.timeoutMs);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    let socket = null;
    let reader = null;
    try {
        socket = await transportFactory.connect({
            host,
            port: config.port,
            secure,
            allowPlaintextForTest: allowPlaintext,
            signal: controller.signal
        });
        if (controller.signal.aborted)
            throw new SmtpProtocolError('timeout', 'smtp timeout');
        reader = new SmtpLineReader(socket);
        const greeting = await reader.readResponse(controller.signal);
        if (greeting.code !== 220)
            throw new SmtpProtocolError('connect_error', 'smtp greeting failed');
        let ehlo = await sendCommand(socket, reader, 'EHLO groupmate.local', [250], 'connect_error', controller.signal);
        if (!secure && !allowPlaintext) {
            if (typeof transportFactory.upgradeTls !== 'function') {
                throw new SmtpProtocolError('connect_error', 'starttls unavailable');
            }
            await sendCommand(socket, reader, 'STARTTLS', [220], 'connect_error', controller.signal);
            reader.detach();
            socket = await transportFactory.upgradeTls(socket, host, controller.signal);
            reader = new SmtpLineReader(socket);
            ehlo = await sendCommand(socket, reader, 'EHLO groupmate.local', [250], 'connect_error', controller.signal);
        }
        const advertisedPlainOnly = ehlo.lines.some(line => /\bAUTH\b.*\bPLAIN\b/i.test(line)) &&
            !ehlo.lines.some(line => /\bAUTH\b.*\bLOGIN\b/i.test(line));
        const authMethod = config.authMethod ?? (advertisedPlainOnly ? 'plain' : 'login');
        if (authMethod === 'plain') {
            const token = Buffer.from(`\0${config.username}\0${config.password}`, 'utf8').toString('base64');
            await sendCommand(socket, reader, `AUTH PLAIN ${token}`, [235], 'auth_error', controller.signal);
        }
        else {
            await sendCommand(socket, reader, 'AUTH LOGIN', [334], 'auth_error', controller.signal);
            await sendCommand(socket, reader, Buffer.from(config.username, 'utf8').toString('base64'), [334], 'auth_error', controller.signal);
            await sendCommand(socket, reader, Buffer.from(config.password, 'utf8').toString('base64'), [235], 'auth_error', controller.signal);
        }
        await sendCommand(socket, reader, `MAIL FROM:<${from}>`, [250], 'send_error', controller.signal);
        await sendCommand(socket, reader, `RCPT TO:<${to}>`, [250, 251], 'send_error', controller.signal);
        await sendCommand(socket, reader, 'DATA', [354], 'send_error', controller.signal);
        const payload = [
            `From: <${from}>`,
            `To: <${to}>`,
            `Subject: ${encodeMimeSubject(message.subject)}`,
            `Date: ${new Date().toUTCString()}`,
            'MIME-Version: 1.0',
            'Content-Type: text/plain; charset=utf-8',
            'Content-Transfer-Encoding: 8bit',
            'Auto-Submitted: auto-generated',
            '',
            dotStuffBody(message.text),
            '.'
        ].join('\r\n');
        await sendCommand(socket, reader, payload, [250], 'send_error', controller.signal);
        try {
            socket.write('QUIT\r\n');
            await reader.readResponse(controller.signal);
        }
        catch {
            // Server already accepted the message; ignore late close errors on QUIT.
        }
        return Object.freeze({ ok: true, errorCode: 'none' });
    }
    catch (error) {
        if (controller.signal.aborted)
            return Object.freeze({ ok: false, errorCode: 'timeout' });
        if (error instanceof SmtpProtocolError)
            return Object.freeze({ ok: false, errorCode: error.errorCode });
        return Object.freeze({ ok: false, errorCode: socket === null ? 'connect_error' : 'send_error' });
    }
    finally {
        clearTimeout(timer);
        reader?.detach();
        socket?.destroy();
    }
}
/**
 * Dispatches only emitted alert/recovery events via SMTP using strict allowlisted payload projection.
 * Never throws, never logs credentials, and never touches host state.
 */
export async function dispatchRuntimeHealthEmailAlerts(report, config, transportFactory = defaultTransportFactory) {
    if (report === null || report.events.length === 0)
        return Object.freeze([]);
    const results = [];
    for (const event of report.events) {
        const projected = projectRuntimeAlertPayload(report, event, {
            hostLabel: config.hostLabel
        });
        const email = formatRuntimeAlertEmail(projected);
        const outcome = await sendSmtpTextEmail(config, email, transportFactory);
        results.push(Object.freeze({
            ok: outcome.ok,
            signal: event.signal,
            kind: event.kind,
            errorCode: outcome.errorCode
        }));
    }
    return Object.freeze(results);
}
