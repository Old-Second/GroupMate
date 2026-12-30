import type { DeliveryErrorCode } from '../runtime/presentation/presentation-result.js'

export type Reading = boolean | null
export type RuntimeHealthStatus = 'healthy' | 'unhealthy' | 'unknown' | 'quiet'
export type RuntimeHealthSignal = 'probe' | 'process' | 'plugin' | 'login' | 'identity' | 'channel' | 'release' | 'delivery' | 'disk' | 'memory'
export type RuntimeHealthEvent = Readonly<{ at: number, signal: RuntimeHealthSignal, kind: 'alert' | 'recovered' }>
export interface RuntimeHealthReport {
  readonly at: number
  readonly readings: Readonly<Record<RuntimeHealthSignal, RuntimeHealthStatus>>
  readonly disk: ReturnType<typeof assessDisk>
  readonly lastDeliveryAt: number | null
  readonly events: readonly RuntimeHealthEvent[]
}
type Status = RuntimeHealthStatus
type Signal = RuntimeHealthSignal
type Event = RuntimeHealthEvent
export type Delivery = Readonly<{ at: number, sent: Reading }>
export interface RuntimeSample {
  process: Reading
  plugin?: Reading
  login: Reading
  identity: Reading
  channel: Reading
  release: Reading
  // null = unreadable, empty = no recent observations. The probe never initiates a delivery.
  delivery: Delivery | 'empty' | null
  freeBytes: number | null
  memory: Readonly<{
    availableBytes: number
    swapFreeBytes: number
    pagesIn: number
    pagesOut: number
    oomKills: number
  }> | null
}

export interface SpaceBudget {
  staging: number
  runtimeCopy: number
  rollback: number
}

const GiB = 2 ** 30
const MINUTE = 60_000
const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const status = (reading: Reading): Status => reading === true ? 'healthy' : reading === false ? 'unhealthy' : 'unknown'

export function assessDisk (free: number | null, yesterday: number | null, budget?: SpaceBudget) {
  if (!valid(free)) return { state: 'unknown', deployment: 'hold' } as const
  const cost = budget && [budget.staging, budget.runtimeCopy, budget.rollback].every(valid)
    ? budget.staging + budget.runtimeCopy + budget.rollback : null
  const stop = free < 3 * GiB || (valid(cost) && free < cost)
  const forecast = valid(yesterday) && yesterday > free && free - (yesterday - free) * 3 <= 3 * GiB
  return {
    state: stop ? 'stop' : free < 5 * GiB || forecast ? 'warn' : 'ok',
    deployment: stop || (budget && !valid(cost)) ? 'hold' : valid(cost) ? 'allow' : 'unassessed'
  } as const
}

const definiteCodes: ReadonlySet<DeliveryErrorCode> = new Set([
  'invalid_target', 'invalid_part', 'authorization_changed', 'aborted_before_dispatch', 'host_rejected'
])

/** Consume only a bounded, complete JSONL line on the host. No message content crosses this boundary. */
export function projectDelivery (line: string): Delivery | null {
  try {
    if (line.length > 1_050_000) return null
    const record = JSON.parse(line)
    if (record.schemaVersion !== 1 || record.event?.type !== 'qq.outbound.deliver') return null
    const { occurredAt, attempt, result, part } = record.event.payload
    const at = typeof occurredAt === 'string' ? Date.parse(occurredAt) : NaN
    if (!valid(at) || (attempt !== 1 && attempt !== 2) || result.attempt !== attempt ||
      typeof result.media !== 'string' || part?.media !== result.media) return null
    if (result.kind === 'sent') {
      return result.receipt?.schemaVersion === 1 && result.receipt.media === result.media ? { at, sent: true } : null
    }
    if (result.kind === 'outcome_unknown') return { at, sent: null }
    // deliverWithDefiniteRetry immediately retries this particular first rejection.
    if (result.kind !== 'failed_definite' || !definiteCodes.has(result.code) ||
      (attempt === 1 && result.code === 'host_rejected')) return null
    return { at, sent: false }
  } catch { return null }
}

interface Incident {
  bad: number
  good: number
  lastAlert: number | null
  severity?: string
}

/** Instantiate in a separate observer. No timers, network, QQ calls, command execution or sinks. */
export function createRuntimeMonitor () {
  const incidents = new Map<Signal, Incident>()
  const diskHistory = new Map<number, number>()
  let lastMinute = -1
  let lastDeliveryAt: number | null = null
  let previous: RuntimeSample['memory'] = null

  return (at: number, sample: RuntimeSample | null, budget?: SpaceBudget) => {
    const minute = Math.floor(at / MINUTE)
    if (!valid(at) || minute <= lastMinute) return null
    const continuous = minute === lastMinute + 1
    lastMinute = minute
    const events: Event[] = []
    const disk = assessDisk(sample?.freeBytes ?? null, diskHistory.get(minute - 1440) ?? null, budget)
    for (const key of diskHistory.keys()) {
      if (key > minute - 1440) break
      diskHistory.delete(key)
    }
    if (valid(sample?.freeBytes)) diskHistory.set(minute, sample.freeBytes)
    const memory = sample?.memory
    const current = memory && [memory.availableBytes, memory.swapFreeBytes, memory.pagesIn,
      memory.pagesOut, memory.oomKills].every(valid) ? memory : null
    let oom = false
    let pressure: Reading = null
    if (current && previous && current.oomKills >= previous.oomKills &&
        current.pagesIn >= previous.pagesIn && current.pagesOut >= previous.pagesOut) {
      oom = current.oomKills > previous.oomKills
      const paging = current.pagesIn > previous.pagesIn || current.pagesOut > previous.pagesOut
      pressure = !oom && !(current.availableBytes < 512 * 2 ** 20 && paging)
    }
    previous = current
    const last = sample?.delivery
    let delivery: Status = last === 'empty' ? 'quiet' : 'unknown'
    if (last && last !== 'empty' && valid(last.at) && last.at <= at) {
      const fresh = last.at > (lastDeliveryAt ?? -1) && at - last.at < MINUTE
      lastDeliveryAt = Math.max(lastDeliveryAt ?? -1, last.at)
      delivery = fresh ? status(last.sent) : 'quiet'
    }
    const readings: Record<Signal, Status> = {
      probe: sample ? 'healthy' : 'unhealthy',
      process: status(sample?.process ?? null), plugin: status(sample?.plugin ?? null),
      login: status(sample?.login ?? null),
      identity: status(sample?.identity ?? null), channel: status(sample?.channel ?? null),
      release: status(sample?.release ?? null), delivery,
      disk: disk.state === 'unknown' ? 'unknown' : status(disk.state === 'ok'),
      memory: status(pressure)
    }
    for (const signal of Object.keys(readings) as Signal[]) {
      const incident = incidents.get(signal) ?? { bad: 0, good: 0, lastAlert: null, severity: undefined as string | undefined }
      const value = readings[signal]
      incident.bad = value === 'unhealthy' ? (continuous ? incident.bad + 1 : 1) : 0
      if (signal === 'delivery' && value === 'quiet') {
        incident.good = continuous ? incident.good : 0
      } else {
        incident.good = value === 'healthy' ? (continuous ? incident.good + 1 : 1) : 0
      }
      const escalated = signal === 'disk' && disk.state === 'stop' && incident.severity === 'warn'
      const trigger = signal === 'memory' ? oom || incident.bad >= 3 : incident.bad >= 2
      if ((trigger && (incident.lastAlert === null || at - incident.lastAlert >= 30 * MINUTE)) || escalated) {
        events.push({ at, signal, kind: 'alert' })
        incident.lastAlert = at
        if (signal === 'disk') incident.severity = disk.state
      } else if (incident.lastAlert !== null && incident.good >= 2) {
        events.push({ at, signal, kind: 'recovered' })
        incident.lastAlert = null
        if (signal === 'disk') incident.severity = undefined
      }
      incidents.set(signal, incident)
    }
    return { at, readings, disk, lastDeliveryAt, events }
  }
}
