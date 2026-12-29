import { plainTextPart } from './text-presentation.js';
export const PENDING_INDICATOR_TEXT = '我正在思考如何回复你，请稍等';
export const DEFAULT_PENDING_COOLDOWN_MS = 90_000;
export const DEFAULT_PENDING_FAILURE_BACKOFF_MS = 300_000;
const MAX_SUPPRESSION_MS = 3_600_000;
const MAX_SUPPRESSION_TARGETS = 256;
function suppressionKey(target) {
    if (target.scope.kind === 'private') {
        return `private:${target.botId}:${target.scope.userId}`;
    }
    return `group:${target.botId}:${target.scope.groupId}`;
}
export class PendingIndicatorPresenter {
    #autoDismissMs;
    #cooldownMs;
    #failureBackoffMs;
    #now;
    #setTimer;
    #clearTimer;
    #onDeliveryFailure;
    #suppressUntil = new Map();
    constructor(options = {}) {
        const autoDismissMs = options.autoDismissMs ?? 8_000;
        if (!Number.isSafeInteger(autoDismissMs) || autoDismissMs < 1 || autoDismissMs > 8_000) {
            throw new TypeError('pending indicator timeout is invalid');
        }
        const cooldownMs = options.cooldownMs ?? DEFAULT_PENDING_COOLDOWN_MS;
        if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > MAX_SUPPRESSION_MS) {
            throw new TypeError('pending indicator cooldown is invalid');
        }
        const failureBackoffMs = options.failureBackoffMs ?? DEFAULT_PENDING_FAILURE_BACKOFF_MS;
        if (!Number.isSafeInteger(failureBackoffMs) || failureBackoffMs < 0 || failureBackoffMs > MAX_SUPPRESSION_MS) {
            throw new TypeError('pending indicator failure backoff is invalid');
        }
        this.#autoDismissMs = autoDismissMs;
        this.#cooldownMs = cooldownMs;
        this.#failureBackoffMs = failureBackoffMs;
        this.#now = options.now ?? Date.now;
        this.#setTimer = options.setTimer ?? setTimeout;
        this.#clearTimer = options.clearTimer ?? clearTimeout;
        this.#onDeliveryFailure = options.onDeliveryFailure;
    }
    #recordSuppression(key, untilMs, nowMs) {
        if (this.#suppressUntil.has(key)) {
            this.#suppressUntil.delete(key);
        }
        else if (this.#suppressUntil.size >= MAX_SUPPRESSION_TARGETS) {
            for (const [entryKey, entryUntil] of this.#suppressUntil) {
                if (entryUntil <= nowMs)
                    this.#suppressUntil.delete(entryKey);
            }
            while (this.#suppressUntil.size >= MAX_SUPPRESSION_TARGETS) {
                const oldest = this.#suppressUntil.keys().next().value;
                if (oldest === undefined)
                    break;
                this.#suppressUntil.delete(oldest);
            }
        }
        this.#suppressUntil.set(key, untilMs);
    }
    async show(input) {
        if (input.profile.kind !== 'ordinary' || input.enabled !== true)
            return null;
        const nowMs = this.#now();
        const key = suppressionKey(input.outbound.target);
        const suppressedUntil = this.#suppressUntil.get(key);
        if (suppressedUntil !== undefined && nowMs < suppressedUntil && suppressedUntil - nowMs <= MAX_SUPPRESSION_MS) {
            return null;
        }
        if (this.#cooldownMs > 0) {
            this.#recordSuppression(key, nowMs + this.#cooldownMs, nowMs);
        }
        let result;
        let resultCode = 'no_result';
        try {
            result = await input.outbound.deliver(plainTextPart(PENDING_INDICATOR_TEXT), 1, input.signal === undefined ? undefined : { signal: input.signal });
            resultCode = result?.kind ?? 'no_result';
        }
        catch {
            resultCode = 'delivery_error';
        }
        if (result?.kind !== 'sent') {
            if (this.#failureBackoffMs > 0) {
                const failedAtMs = this.#now();
                const existingUntil = this.#suppressUntil.get(key) ?? 0;
                this.#recordSuppression(key, Math.max(existingUntil, failedAtMs + this.#failureBackoffMs), failedAtMs);
            }
            try {
                this.#onDeliveryFailure?.(Object.freeze({
                    event: 'run.pending.delivery_failed',
                    runRef: input.runRef,
                    resultCode
                }));
            }
            catch { }
            return null;
        }
        const outbound = input.outbound;
        const receipt = result.receipt;
        const runRef = input.runRef;
        const clearTimer = this.#clearTimer;
        const setTimer = this.#setTimer;
        const autoDismissMs = this.#autoDismissMs;
        let terminal = false;
        let timer;
        let dismissing;
        const handle = Object.freeze({
            runRef,
            dismiss: async (_reason) => {
                if (dismissing !== undefined)
                    return await dismissing;
                if (terminal)
                    return;
                terminal = true;
                if (timer !== undefined) {
                    clearTimer(timer);
                    timer = undefined;
                }
                dismissing = Promise.resolve().then(async () => await outbound.recall(receipt)).then(() => undefined, () => undefined);
                await dismissing;
            }
        });
        timer = setTimer(() => {
            if (!terminal && handle.runRef === runRef) {
                void handle.dismiss('timeout').catch(() => undefined);
            }
        }, autoDismissMs);
        timer.unref?.();
        return handle;
    }
}
