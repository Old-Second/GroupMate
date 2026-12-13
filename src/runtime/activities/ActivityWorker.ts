import { randomBytes } from 'node:crypto'
import { ACTIVITY_LIMITS, activeActivity, ActivityStore, pruneActivities, type GroupActivity } from './ActivityStore.js'
import { activityNotification } from './GroupActivityService.js'

export interface ActivityDispatchLease {
  authorize(signal: AbortSignal): Promise<'allowed' | 'revoked' | 'unavailable'>
  deliver(text: string, signal: AbortSignal): Promise<'sent' | 'failed_definite' | 'outcome_unknown'>
  release(): Promise<void>
}
export interface ActivityWorkerOptions {
  store: ActivityStore
  now?: () => number
  acquire(record: Readonly<GroupActivity>, signal: AbortSignal): Promise<ActivityDispatchLease | null>
  onFailure?: () => void
  /** Test seam for the per-dispatch wall-clock budget. Production leaves it at `ACTIVITY_LIMITS.dispatchMs`. */
  dispatchTimeoutMs?: number
}

/** One dispatch's cancellation scope. `dispose` takes back everything the scope registered elsewhere. */
interface DispatchScope { signal: AbortSignal; dispose: () => void }

function firstDue (records: readonly GroupActivity[], now: number): string | undefined {
  let first: GroupActivity | undefined
  for (const r of records) {
    if (r.state === 'pending' && r.dueAt <= now && (first === undefined || first.dueAt > r.dueAt)) first = r
  }
  return first?.id
}

function needsMaintenance (r: GroupActivity, now: number): boolean {
  if (r.state === 'claimed' || r.state === 'dispatching') return r.leaseUntil <= now
  if (r.state === 'pending') return r.kind === 'reminder' && r.dueAt < now - 86400000
  return now - r.updatedAt >= ACTIVITY_LIMITS.retentionMs
}

/** Bounded durable dispatch. A persisted dispatch marker is never replayed after a crash. */
export class ActivityWorker {
  readonly #now: () => number
  readonly #abort = new AbortController()
  #timer: ReturnType<typeof setInterval> | null = null
  #active: Promise<number> | null = null
  #closed = false
  constructor (readonly options: ActivityWorkerOptions) { this.#now = options.now ?? Date.now }
  start (): void {
    if (this.#closed || this.#timer !== null) return
    this.#timer = setInterval(() => { void this.tick() }, 5000)
    this.#timer.unref()
    void this.tick()
  }
  async close (): Promise<void> {
    this.#closed = true
    this.#abort.abort()
    if (this.#timer !== null) clearInterval(this.#timer)
    this.#timer = null
    await this.#active
  }
  async tick (): Promise<number> {
    if (this.#closed) return 0
    if (this.#active !== null) return await this.#active
    this.#active = this.#run().catch(() => { try { this.options.onFailure?.() } catch {} return 0 })
    try { return await this.#active } finally { this.#active = null }
  }
  async #select (now: number): Promise<string | undefined> {
    const current = await this.options.store.read()
    if (!current.records.some(r => needsMaintenance(r, now))) return firstDue(current.records, now)
    return await this.options.store.update(data => {
      pruneActivities(data, now)
      for (const r of data.records) {
        if ((r.state === 'claimed' || r.state === 'dispatching') && r.leaseUntil <= now) {
          r.state = r.state === 'claimed' ? 'pending' : 'indeterminate'
          if (!activeActivity(r)) r.remaining = 0
          r.updatedAt = now
          r.token = ''
        }
        if (r.kind === 'reminder' && r.state === 'pending' && r.dueAt < now - 86400000) {
          // Do not surprise a group with notifications more than a day old.
          r.state = 'expired'
          r.remaining = 0
          r.updatedAt = now
        }
      }
      return firstDue(data.records, now)
    }, this.#abort.signal)
  }

  async #run (): Promise<number> {
    const id = await this.#select(this.#now())
    if (id === undefined || this.#closed) return 0
    const token = randomBytes(16).toString('hex')
    const claimed = await this.options.store.transition(id, r => {
      const now = this.#now()
      if (r.state !== 'pending' || r.dueAt > now || (r.kind === 'reminder' && r.dueAt < now - 86400000)) return null
      return { state: 'claimed', token, leaseUntil: now + ACTIVITY_LIMITS.leaseMs, updatedAt: now }
    }, this.#abort.signal)
    if (claimed === null) return 0
    let lease: ActivityDispatchLease | null = null
    let dispatched = false
    const scope = this.#dispatchScope()
    try {
      const signal = scope.signal
      lease = await this.options.acquire(structuredClone(claimed), signal)
      if (lease === null) { await this.#finish(id, token, 'pending'); return 0 }
      const authority = await lease.authorize(signal)
      if (authority !== 'allowed') { await this.#finish(id, token, authority === 'revoked' ? 'cancelled' : 'pending'); return 0 }
      signal.throwIfAborted()
      const marker = await this.options.store.transition(id, r => {
        const now = this.#now()
        if (r.state !== 'claimed' || r.token !== token || r.leaseUntil <= now) return null
        return { state: 'dispatching', updatedAt: now }
      }, signal)
      if (marker === null) return 0
      dispatched = true
      const outcome = await lease.deliver(activityNotification(claimed), signal)
      await this.#finish(id, token, outcome === 'sent' ? 'completed' : outcome === 'failed_definite' ? 'failed' : 'indeterminate')
      return outcome === 'sent' ? 1 : 0
    } catch {
      // The CAS itself may have committed before transport failure. Never reset a possible dispatch.
      await this.#finish(id, token, dispatched ? 'indeterminate' : 'pending').catch(() => undefined)
      return 0
    } finally {
      await lease?.release().catch(() => undefined)
      // A successful delivery must not see its signal aborted by cleanup.
      scope.dispose()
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
  #dispatchScope (): DispatchScope {
    const scope = new AbortController()
    const timer = setTimeout(() => scope.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
      this.options.dispatchTimeoutMs ?? ACTIVITY_LIMITS.dispatchMs)
    timer.unref()
    const onClose = (): void => scope.abort(this.#abort.signal.reason)
    this.#abort.signal.addEventListener('abort', onClose, { once: true })
    // A listener added after the fact never fires, so an already-closed worker has to be read directly.
    if (this.#abort.signal.aborted) scope.abort(this.#abort.signal.reason)
    return {
      signal: scope.signal,
      dispose: () => {
        clearTimeout(timer)
        this.#abort.signal.removeEventListener('abort', onClose)
      }
    }
  }
  async #finish (id: string, token: string, state: GroupActivity['state']): Promise<void> {
    await this.options.store.transition(id, r => {
      if (r.token !== token || (r.state !== 'claimed' && r.state !== 'dispatching')) return null
      let nextState = state
      let { remaining, dueAt } = r
      if (r.state === 'dispatching' && nextState === 'pending') nextState = 'indeterminate'
      const now = this.#now()
      if (nextState === 'completed' && r.kind === 'reminder' && r.intervalMs > 0 && remaining > 1) {
        const elapsed = Math.max(1, Math.floor((now - dueAt) / r.intervalMs) + 1)
        remaining = Math.max(0, remaining - elapsed)
        dueAt += r.intervalMs * elapsed
        nextState = remaining > 0 ? 'pending' : 'completed'
      } else if (nextState === 'completed' && remaining === 0) nextState = 'cancelled'
      return { state: nextState, remaining: nextState === 'pending' ? remaining : 0, dueAt, token: '', leaseUntil: 0, updatedAt: now }
    })
  }
}
