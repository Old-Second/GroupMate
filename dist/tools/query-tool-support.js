import { NetworkPolicyError } from '../agent/tools/network-policy.js';
export const jsonContentTypes = ['application/json'];
export const webContentTypes = [
    'text/html', 'application/xhtml+xml', 'text/plain', 'application/json', 'application/xml', 'text/xml'
];
export function clampInteger(value, minimum, maximum, fallback) {
    return typeof value === 'number' && Number.isFinite(value)
        ? Math.min(Math.max(Math.trunc(value), minimum), maximum)
        : fallback;
}
export function textResult(text) {
    return Object.freeze({
        status: 'success', effect: 'none',
        content: Object.freeze([{ type: 'text', text }]), retryable: false
    });
}
export function configurationFailure(message) {
    return Object.freeze({
        status: 'failed', effect: 'none', errorCode: 'configuration_missing',
        userMessage: message, retryable: false
    });
}
export function upstreamFailure(message, retryable = true) {
    return Object.freeze({
        status: 'failed', effect: 'none', errorCode: 'upstream_unavailable',
        userMessage: message, retryable
    });
}
export function invalidArguments(message) {
    return Object.freeze({
        status: 'denied', effect: 'none', reasonCode: 'invalid_arguments',
        userMessage: message, retryable: false
    });
}
export function targetNotFound(message) {
    return Object.freeze({
        status: 'denied', effect: 'none', reasonCode: 'target_not_found',
        userMessage: message, retryable: false
    });
}
export function fixedOriginPolicy(input, pathPrefixes, allowedContentTypes = jsonContentTypes, maxBytes = 256 * 1024) {
    let url;
    try {
        url = new URL(input);
    }
    catch {
        throw new TypeError('fixed API origin is invalid');
    }
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' ||
        url.search !== '' || url.hash !== '' || (url.pathname !== '' && url.pathname !== '/')) {
        throw new TypeError('fixed API origin is invalid');
    }
    const port = url.port === '' ? 443 : Number(url.port);
    return Object.freeze({
        origin: url.origin,
        policy: Object.freeze({
            kind: 'fixed_hosts',
            hosts: Object.freeze([Object.freeze({ hostname: url.hostname, port, pathPrefixes: Object.freeze([...pathPrefixes]) })]),
            maxBytes,
            allowedContentTypes: Object.freeze([...allowedContentTypes])
        })
    });
}
export const openWebPolicy = Object.freeze({
    kind: 'open_http',
    maxBytes: 1024 * 1024,
    allowedContentTypes: Object.freeze([...webContentTypes])
});
export const openImagePolicy = Object.freeze({
    kind: 'open_http',
    maxBytes: 8 * 1024 * 1024,
    allowedContentTypes: Object.freeze(['image/*'])
});
export async function request(policyFetch, options) {
    try {
        return await policyFetch.request(options);
    }
    catch (error) {
        if (error instanceof NetworkPolicyError) {
            if (error.code === 'network_cancelled') {
                return Object.freeze({
                    status: 'failed', effect: 'none', errorCode: 'tool_cancelled',
                    userMessage: '工具请求已取消。', retryable: false
                });
            }
            if (error.code === 'network_timeout') {
                return Object.freeze({
                    status: 'failed', effect: 'none', errorCode: 'tool_timeout',
                    userMessage: '工具请求超时。', retryable: true
                });
            }
            if (error.code === 'invalid_url' ||
                error.code === 'private_address' ||
                error.code === 'scheme_denied' ||
                error.code === 'host_denied' ||
                error.code === 'content_type_denied' ||
                error.code === 'response_too_large' ||
                error.code === 'redirect_invalid' ||
                error.code === 'redirect_limit') {
                return Object.freeze({
                    status: 'failed', effect: 'none', errorCode: 'tool_execution_failed',
                    userMessage: error.userMessage, retryable: false
                });
            }
        }
        return upstreamFailure('上游服务暂时不可用。');
    }
}
export function isToolResult(value) {
    return value !== null && typeof value === 'object' && 'effect' in value && 'status' in value;
}
export function decodeText(response) {
    return Buffer.from(response.body).toString('utf8');
}
export function parseJsonResponse(response) {
    if (response.status < 200 || response.status >= 300)
        return upstreamFailure('上游服务暂时不可用。');
    try {
        return JSON.parse(decodeText(response));
    }
    catch {
        return upstreamFailure('上游服务返回了无法解析的数据。', false);
    }
}
export function boundedText(value, maxCharacters) {
    const text = typeof value === 'string' ? value : '';
    return text.length <= maxCharacters ? text : `${text.slice(0, maxCharacters)}…`;
}
export function clipToolTextByBytes(value, maxBytes = 14_000) {
    if (Buffer.byteLength(value, 'utf8') <= maxBytes)
        return value;
    let lo = 0;
    let hi = value.length;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (Buffer.byteLength(value.slice(0, mid), 'utf8') <= maxBytes)
            lo = mid;
        else
            hi = mid - 1;
    }
    let end = lo;
    if (end > 0) {
        const code = value.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff)
            end -= 1;
    }
    return `${value.slice(0, end)}…`;
}
export function boundedJson(value, maxBytes = 14_000) {
    let serialized;
    try {
        serialized = JSON.stringify(value);
    }
    catch {
        serialized = 'null';
    }
    return clipToolTextByBytes(serialized, maxBytes);
}
export function readOnlyDefinition(input) {
    return Object.freeze({
        name: input.name,
        version: 1,
        aliases: Object.freeze([...(input.aliases ?? [])]),
        description: input.description,
        inputSchema: input.inputSchema,
        effect: 'read_only',
        risk: 'low',
        readOnly: true,
        destructive: false,
        idempotency: 'none',
        openWorld: input.network === 'open_http',
        timeoutMs: input.timeoutMs ?? 10_000,
        maxOutputBytes: input.maxOutputBytes ?? 16 * 1024,
        network: input.network,
        permission: 'any_user',
        executionClass: 'read_only',
        retrySafe: input.retrySafe,
        resourceKeys: input.resourceKeys,
        resolveTarget: () => Object.freeze({ kind: 'none' }),
        execute: input.execute
    });
}
