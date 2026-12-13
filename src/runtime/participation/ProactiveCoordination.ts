import {
  RECURRENCE_QUOTA_LIMITS, type RecurrenceQuota, type RecurrenceQuotaDecision,
  type RecurrenceReservation, type RecurrenceSource
} from '../activities/RecurrenceQuota.js'

export interface ProactiveLease {
  /** A one-shot reservation invoked after acquiring RunAdmission. Direct requests never have one. */
  readonly reserve?: () => Promise<boolean>
  current(): boolean
  finish(sent: boolean): Promise<void>
}

interface Scope { source: RecurrenceSource; sentAt: number; active?: object }

/** In-flight work is local. Both optional routes share one durable Redis reservation. */
export class ProactiveCoordination {
  readonly #scopes = new Map<string, Scope>()
  #closed = false
  constructor (
    readonly now: () => number = Date.now,
    readonly quota?: RecurrenceQuota,
    readonly observe?: (botId: string, groupId: string, source: RecurrenceSource, decision: RecurrenceQuotaDecision) => void
  ) {}

  close (): void { this.#closed = true; this.#scopes.clear() }

  begin (botId: string, groupId: string, source: RecurrenceSource, direct = false): ProactiveLease | null {
    if (this.#closed) return null
    const key = JSON.stringify([botId, groupId])
    const time = this.now()
    const limits = RECURRENCE_QUOTA_LIMITS
    let scope = this.#scopes.get(key)
    if (!direct && scope !== undefined && (scope.active !== undefined ||
      (scope.source !== source && time - scope.sentAt < limits.cooldownMs))) return null
    if (scope === undefined) {
      if (this.#scopes.size >= limits.scopes) {
        for (const [oldKey, value] of this.#scopes) {
          if (value.active === undefined && time - value.sentAt >= limits.cooldownMs) {
            this.#scopes.delete(oldKey)
            break
          }
        }
      }
      if (this.#scopes.size >= limits.scopes) {
        if (!direct) return null
        let done = false
        return Object.freeze({ current: () => !done && !this.#closed, finish: async () => { done = true } })
      }
      scope = { source, sentAt: -Infinity }
      this.#scopes.set(key, scope)
    }
    const token = {}
    scope.active = token
    const budget = direct ? undefined : this.quota
    let finished = false, tried = false
    let reservation: RecurrenceReservation | undefined
    const owns = () => !finished && this.#scopes.get(key) === scope && scope.active === token
    const current = () => owns() && (budget === undefined || reservation?.current() === true)
    return Object.freeze({
      current,
      ...(budget === undefined ? {} : {
        reserve: async () => {
          if (tried || !owns()) return false
          tried = true
          reservation = await budget.reserve(botId, groupId, source)
          try { this.observe?.(botId, groupId, source, reservation.decision) } catch { /* Diagnostics cannot change the reservation. */ }
          if (!owns()) await reservation.release()
          return current()
        }
      }),
      finish: async (sent: boolean) => {
        if (finished) return
        if (owns()) {
          delete scope.active
          if (sent) { scope.source = source; scope.sentAt = this.now() }
        }
        finished = true
        await reservation?.release()
      }
    })
  }
}
