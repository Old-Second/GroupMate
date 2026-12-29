const DEFAULT_MEMBER_LOOKUP_TIMEOUT_MS = 2_500;
const DEFAULT_MEMBER_LOOKUP_RETRIES = 1;
const RETRY_DELAY_MS = 50;
const NOT_FOUND_MESSAGE_PATTERN = /not\s*found|member.*not|不存在|不在.*群|未加入/iu;
function isDefiniteNotFound(raw) {
    const retcode = raw.retcode;
    if (retcode === 100 || retcode === 1200 || retcode === 1400)
        return true;
    const detail = `${String(raw.message ?? '')} ${String(raw.wording ?? '')}`;
    if (NOT_FOUND_MESSAGE_PATTERN.test(detail))
        return true;
    return (retcode === 0 || raw.status === 'ok') && raw.data === null;
}
async function waitRetryDelay(delayMs, signal) {
    if (signal.aborted)
        throw new DOMException('operation was aborted', 'AbortError');
    await new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException('operation was aborted', 'AbortError'));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, delayMs);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}
async function attemptCurrentGroupMemberResult(bot, groupId, userId, signal, timeoutMs) {
    if (signal.aborted)
        throw new DOMException('operation was aborted', 'AbortError');
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort('member_lookup_timeout'), timeoutMs);
    const id = (value) => Number.isSafeInteger(Number(value)) ? Number(value) : value;
    try {
        const pending = (async () => {
            if (typeof bot.sendApi === 'function') {
                return await bot.sendApi('get_group_member_info', { group_id: id(groupId), user_id: id(userId), no_cache: true });
            }
            if (typeof bot.getGroupMemberInfo === 'function')
                return await bot.getGroupMemberInfo(id(groupId), id(userId), true);
            const member = await bot.pickMember?.(id(groupId), id(userId));
            return typeof member?.getInfo === 'function' ? await member.getInfo(true) : null;
        })();
        pending.catch(() => undefined);
        const raw = await Promise.race([pending, new Promise(resolve => {
                controller.signal.addEventListener('abort', () => resolve(null), { once: true });
            })]);
        if (signal.aborted)
            throw new DOMException('operation was aborted', 'AbortError');
        if (controller.signal.aborted) {
            return Object.freeze({
                result: Object.freeze({ kind: 'unavailable', transient: true }),
                retryable: true
            });
        }
        if (raw === null || typeof raw !== 'object')
            return Object.freeze({ result: Object.freeze({ kind: 'unavailable' }), retryable: false });
        if ((raw.retcode !== undefined && raw.retcode !== 0) || (raw.status !== undefined && raw.status !== 'ok')) {
            return Object.freeze({
                result: Object.freeze({ kind: isDefiniteNotFound(raw) ? 'not_found' : 'unavailable' }),
                retryable: false
            });
        }
        const data = raw.data ?? raw;
        if (data === null || typeof data !== 'object') {
            return Object.freeze({
                result: Object.freeze({ kind: isDefiniteNotFound(raw) ? 'not_found' : 'unavailable' }),
                retryable: false
            });
        }
        if (String(data.user_id ?? data.userId ?? '') !== userId ||
            (data.group_id !== undefined && String(data.group_id) !== groupId) ||
            !['owner', 'admin', 'member'].includes(data.role)) {
            return Object.freeze({ result: Object.freeze({ kind: 'unavailable' }), retryable: false });
        }
        const joinedAt = Number(data.join_time ?? data.joinTime);
        return Object.freeze({
            result: Object.freeze({
                kind: 'found',
                member: Object.freeze({
                    userId,
                    role: data.role,
                    joinedAt: Number.isSafeInteger(joinedAt) && joinedAt > 0 ? joinedAt : 0
                })
            }),
            retryable: false
        });
    }
    catch (error) {
        if (signal.aborted)
            throw new DOMException('operation was aborted', 'AbortError');
        const message = error instanceof Error ? error.message : String(error ?? '');
        if (NOT_FOUND_MESSAGE_PATTERN.test(message)) {
            return Object.freeze({ result: Object.freeze({ kind: 'not_found' }), retryable: false });
        }
        return Object.freeze({
            result: Object.freeze({ kind: 'unavailable', transient: true }),
            retryable: true
        });
    }
    finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
    }
}
/** An execution boundary never falls back to the event or a member-list cache. */
export async function currentGroupMemberResult(bot, groupId, userId, signal, options) {
    const timeoutMs = Number.isFinite(options?.timeoutMs) && (options?.timeoutMs ?? 0) > 0
        ? Math.trunc(options.timeoutMs)
        : DEFAULT_MEMBER_LOOKUP_TIMEOUT_MS;
    const retries = Number.isSafeInteger(options?.retries) && (options?.retries ?? -1) >= 0
        ? options.retries
        : DEFAULT_MEMBER_LOOKUP_RETRIES;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        const { result, retryable } = await attemptCurrentGroupMemberResult(bot, groupId, userId, signal, timeoutMs);
        if (!retryable || attempt >= retries)
            return result;
        await waitRetryDelay(RETRY_DELAY_MS, signal);
    }
    return Object.freeze({ kind: 'unavailable' });
}
export async function currentGroupMember(bot, groupId, userId, signal, options) {
    const result = await currentGroupMemberResult(bot, groupId, userId, signal, options);
    return result.kind === 'found' ? result.member : null;
}
