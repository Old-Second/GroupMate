import { randomBytes } from 'node:crypto';
import { ACTIVITY_LIMITS, activeActivity, pruneActivities } from './ActivityStore.js';
import { activityNotification } from './GroupActivityService.js';
const MAX_DUE_BATCH_PER_TICK = 8;
const REMINDER_EXPIRY_MS = 86_400_000;
const POLL_EXPIRY_MS = 7 * 86_400_000;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;
const MAX_RETRY_ENTRIES = 256;
function isExpiredPending(r, now) {
    if (r.state !== 'pending')
        return false;
    return r.kind === 'poll'
        ? r.dueAt < now - POLL_EXPIRY_MS
        : r.dueAt < now - REMINDER_EXPIRY_MS;
}
function firstDue(records, now, retryAfter, retryAttempts, skipped) {
    let first;
    let firstDeferred = false;
    for (const r of records) {
        if (r.state !== 'pending' || r.dueAt > now || isExpiredPending(r, now))
            continue;
        if (skipped?.has(r.id) === true)
            continue;
        const deferred = (retryAfter.get(r.id) ?? 0) > now;
        const attempts = retryAttempts.get(r.id) ?? 0;
        // Hard backoff kicks in starting at the second consecutive failure so a
        // single transient timeout can retry cleanly while stuck items never spin.
        if (deferred && attempts >= 2)
            continue;
        if (first === undefined) {
            first = r;
            firstDeferred = deferred;
            continue;
        }
        if (firstDeferred && !deferred) {
            first = r;
            firstDeferred = false;
            continue;
        }
        if (firstDeferred === deferred && first.dueAt > r.dueAt) {
            first = r;
        }
    }
    return first?.id;
}
function needsMaintenance(r, now) {
    if (r.state === 'claimed' || r.state === 'dispatching')
        return r.leaseUntil <= now;
    if (r.state === 'pending')
        return isExpiredPending(r, now);
    return now - r.updatedAt >= ACTIVITY_LIMITS.retentionMs;
}
/** Bounded durable dispatch. A persisted dispatch marker is never replayed after a crash. */
export class ActivityWorker {
    options;
    #now;
    #abort = new AbortController();
    #retryAfter = new Map();
    #retryAttempts = new Map();
    #timer = null;
    #active = null;
    #closed = false;
    constructor(options) {
        this.options = options;
        this.#now = options.now ?? Date.now;
    }
    start() {
        if (this.#closed || this.#timer !== null)
            return;
        this.#timer = setInterval(() => { void this.tick(); }, 5000);
        this.#timer.unref();
        void this.tick();
    }
    async close() {
        this.#closed = true;
        this.#abort.abort();
        if (this.#timer !== null)
            clearInterval(this.#timer);
        this.#timer = null;
        await this.#active;
    }
    async tick() {
        if (this.#closed)
            return 0;
        if (this.#active !== null)
            return await this.#active;
        this.#active = this.#runBatch().catch(() => { try {
            this.options.onFailure?.();
        }
        catch { /* observer failure must not stall worker */ } return 0; });
        try {
            return await this.#active;
        }
        finally {
            this.#active = null;
        }
    }
    #recordBackoff(id, now) {
        const attempts = Math.min(8, (this.#retryAttempts.get(id) ?? 0) + 1);
        if (this.#retryAttempts.size >= MAX_RETRY_ENTRIES && !this.#retryAttempts.has(id)) {
            const oldest = this.#retryAttempts.keys().next().value;
            if (oldest !== undefined) {
                this.#retryAttempts.delete(oldest);
                this.#retryAfter.delete(oldest);
            }
        }
        this.#retryAttempts.set(id, attempts);
        const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * (2 ** Math.max(0, attempts - 2)));
        this.#retryAfter.set(id, now + delay);
    }
    #clearBackoff(id) {
        this.#retryAttempts.delete(id);
        this.#retryAfter.delete(id);
    }
    #pruneBackoff(records) {
        const live = new Set(records.filter(r => r.state === 'pending').map(r => r.id));
        for (const key of this.#retryAfter.keys()) {
            if (!live.has(key))
                this.#clearBackoff(key);
        }
    }
    async #select(now, skipped) {
        const current = await this.options.store.read();
        this.#pruneBackoff(current.records);
        if (!current.records.some(r => needsMaintenance(r, now))) {
            return firstDue(current.records, now, this.#retryAfter, this.#retryAttempts, skipped);
        }
        return await this.options.store.update(data => {
            pruneActivities(data, now);
            for (const r of data.records) {
                if ((r.state === 'claimed' || r.state === 'dispatching') && r.leaseUntil <= now) {
                    r.state = r.state === 'claimed' ? 'pending' : 'indeterminate';
                    if (!activeActivity(r))
                        r.remaining = 0;
                    r.updatedAt = now;
                    r.token = '';
                }
                if (isExpiredPending(r, now)) {
                    // Do not surprise a group with notifications that are long past due.
                    r.state = 'expired';
                    r.remaining = 0;
                    r.updatedAt = now;
                }
            }
            this.#pruneBackoff(data.records);
            return firstDue(data.records, now, this.#retryAfter, this.#retryAttempts, skipped);
        }, this.#abort.signal);
    }
    async #runBatch() {
        const skipped = new Set();
        for (let i = 0; i < MAX_DUE_BATCH_PER_TICK; i += 1) {
            if (this.#closed || this.#abort.signal.aborted)
                break;
            const outcome = await this.#runOne(skipped);
            if (outcome.kind === 'idle')
                break;
            // At most one terminal/dispatched activity per tick preserves Phase 11A rate bounds.
            if (outcome.terminal)
                return outcome.sent;
        }
        return 0;
    }
    async #runOne(skipped) {
        const id = await this.#select(this.#now(), skipped);
        if (id === undefined || this.#closed)
            return { kind: 'idle' };
        skipped.add(id);
        const token = randomBytes(16).toString('hex');
        const claimed = await this.options.store.transition(id, r => {
            const now = this.#now();
            if (r.state !== 'pending' || r.dueAt > now || isExpiredPending(r, now))
                return null;
            return { state: 'claimed', token, leaseUntil: now + ACTIVITY_LIMITS.leaseMs, updatedAt: now };
        }, this.#abort.signal);
        if (claimed === null)
            return { kind: 'processed', sent: 0, terminal: false };
        let lease = null;
        let dispatched = false;
        const scope = this.#dispatchScope();
        try {
            const signal = scope.signal;
            lease = await this.options.acquire(structuredClone(claimed), signal);
            if (lease === null) {
                this.#recordBackoff(id, this.#now());
                await this.#finish(id, token, 'pending');
                return { kind: 'processed', sent: 0, terminal: false };
            }
            const authority = await lease.authorize(signal);
            if (authority !== 'allowed') {
                if (authority === 'revoked')
                    this.#clearBackoff(id);
                else
                    this.#recordBackoff(id, this.#now());
                await this.#finish(id, token, authority === 'revoked' ? 'cancelled' : 'pending');
                return { kind: 'processed', sent: 0, terminal: authority === 'revoked' };
            }
            signal.throwIfAborted();
            const marker = await this.options.store.transition(id, r => {
                const now = this.#now();
                if (r.state !== 'claimed' || r.token !== token || r.leaseUntil <= now)
                    return null;
                return { state: 'dispatching', updatedAt: now };
            }, signal);
            if (marker === null)
                return { kind: 'processed', sent: 0, terminal: false };
            dispatched = true;
            const outcome = await lease.deliver(activityNotification(claimed), signal);
            this.#clearBackoff(id);
            await this.#finish(id, token, outcome === 'sent' ? 'completed' : outcome === 'failed_definite' ? 'failed' : 'indeterminate');
            return { kind: 'processed', sent: outcome === 'sent' ? 1 : 0, terminal: true };
        }
        catch {
            // The CAS itself may have committed before transport failure. Never reset a possible dispatch.
            if (!dispatched)
                this.#recordBackoff(id, this.#now());
            else
                this.#clearBackoff(id);
            await this.#finish(id, token, dispatched ? 'indeterminate' : 'pending').catch(() => undefined);
            return { kind: 'processed', sent: 0, terminal: dispatched };
        }
        finally {
            await lease?.release().catch(() => undefined);
            // A successful delivery must not see its signal aborted by cleanup.
            scope.dispose();
        }
    }
    /**
     * Cancellation for one dispatch: aborts when the worker closes, aborts after
     * the dispatch budget, and is released the moment the dispatch returns.
     *
     * `AbortSignal.any([this.#abort.signal, AbortSignal.timeout(...)])` carries the
     * same two sources, but it registers the composite against the worker-lifetime
     * signal and nothing ever unregisters it. Measured on Node 22 and 24, that
     * shape retains about 2.2 KiB of live heap per call for the life of the
     * process — a long-lived source plus a timeout source is roughly ten times
     * worse than either alone, and the retention does not come back when the
     * timeout fires. Owning the listener and the timer makes the scope releasable.
     */
    #dispatchScope() {
        const scope = new AbortController();
        const timer = setTimeout(() => scope.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), this.options.dispatchTimeoutMs ?? ACTIVITY_LIMITS.dispatchMs);
        timer.unref();
        const onClose = () => scope.abort(this.#abort.signal.reason);
        this.#abort.signal.addEventListener('abort', onClose, { once: true });
        // A listener added after the fact never fires, so an already-closed worker has to be read directly.
        if (this.#abort.signal.aborted)
            scope.abort(this.#abort.signal.reason);
        return {
            signal: scope.signal,
            dispose: () => {
                clearTimeout(timer);
                this.#abort.signal.removeEventListener('abort', onClose);
            }
        };
    }
    async #finish(id, token, state) {
        await this.options.store.transition(id, r => {
            if (r.token !== token || (r.state !== 'claimed' && r.state !== 'dispatching'))
                return null;
            let nextState = state;
            let { remaining, dueAt } = r;
            if (r.state === 'dispatching' && nextState === 'pending')
                nextState = 'indeterminate';
            const now = this.#now();
            if (nextState === 'completed' && r.kind === 'reminder' && r.intervalMs > 0 && remaining > 1) {
                const elapsed = Math.max(1, Math.floor((now - dueAt) / r.intervalMs) + 1);
                remaining = Math.max(0, remaining - elapsed);
                dueAt += r.intervalMs * elapsed;
                nextState = remaining > 0 ? 'pending' : 'completed';
            }
            else if (nextState === 'completed' && remaining === 0)
                nextState = 'cancelled';
            return { state: nextState, remaining: nextState === 'pending' ? remaining : 0, dueAt, token: '', leaseUntil: 0, updatedAt: now };
        });
    }
}
