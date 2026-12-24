import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assessDisk, createRuntimeMonitor, projectDelivery, type RuntimeSample } from '../../src/verification/runtime-health.js'

const GiB = 2 ** 30
const at = (minute: number) => Date.parse('2026-12-13T00:00:00Z') + 60_000 * minute
const sample: RuntimeSample = {
  process: true, login: true, identity: true, channel: true, release: true,
  delivery: 'empty', freeBytes: 10 * GiB,
  memory: { availableBytes: GiB, swapFreeBytes: 0, pagesIn: 0, pagesOut: 0, oomKills: 2 }
}
function fixture () {
  const observe = createRuntimeMonitor()
  const sink: object[] = []
  const tick = (minute: number, changes: Partial<RuntimeSample> | null = {}) => {
    const report = observe(at(minute), changes === null ? null : { ...sample, ...changes })
    assert.ok(report)
    sink.push(...report.events)
    return report
  }
  return { observe, tick, sink }
}

for (const signal of ['process', 'login', 'identity', 'channel', 'release', 'probe'] as const) {
  test('two confirmed bad samples, one incident and two confirmed healthy samples for ' + signal, () => {
    const { tick, sink, observe } = fixture()
    const failure = signal === 'probe' ? null : { [signal]: false }
    tick(0)
    const first = tick(1, failure)
    assert.equal(first.readings[signal], 'unhealthy')
    assert.equal(first.readings.process, signal === 'probe' ? 'unknown' : signal === 'process' ? 'unhealthy' : 'healthy')
    assert.equal(observe(at(1) + 1, sample), null)
    assert.equal(observe(at(0), sample), null)
    assert.deepEqual(sink, [])
    for (let n = 2; n < 32; n++) tick(n, failure)
    assert.deepEqual(sink, [{ signal, kind: 'alert', at: at(2) }])
    tick(32)
    tick(33, signal === 'probe' ? null : { [signal]: null })
    tick(34)
    assert.equal(sink.length, 1)
    tick(35)
    tick(36)
    assert.deepEqual(sink, [
      { signal, kind: 'alert', at: at(2) }, { signal, kind: 'recovered', at: at(35) }
    ])
  })
}

test('timeouts, unknown release, missed ticks and long silence never stand in for online or offline evidence', () => {
  const { tick, sink } = fixture()
  tick(0, { login: false, delivery: { at: at(0), sent: true } })
  tick(2, { login: false })
  for (let n = 3; n < 100; n++) {
    const report = tick(n, { login: null, channel: null, release: null })
    assert.equal(report.readings.login, 'unknown')
    assert.equal(report.readings.release, 'unknown')
    assert.equal(report.readings.channel, 'unknown')
    assert.equal(report.readings.delivery, 'quiet')
    assert.equal(report.lastDeliveryAt, at(0))
  }
  tick(100, { login: false })
  assert.deepEqual(sink, [])
})

test('persistent incidents can repeat at the half hour boundary, never before', () => {
  const { tick, sink } = fixture()
  for (let i = 0; i <= 31; i++) tick(i, { channel: false })
  assert.deepEqual(sink, [1, 31].map(minute => ({ signal: 'channel', kind: 'alert', at: at(minute) })))
})

test('only a distinct, current final outcome counts, including on recovery', () => {
  const { tick, sink } = fixture()
  const fail = (minute: number) => ({ delivery: { sent: false, at: at(minute) } })
  tick(1, fail(0))
  tick(2, fail(2))
  assert.equal(tick(3, fail(2)).readings.delivery, 'quiet')
  assert.equal(tick(4, fail(5)).readings.delivery, 'unknown')
  tick(5, fail(5))
  assert.deepEqual(sink, [])
  tick(6, fail(6))
  tick(7, { delivery: { at: at(7), sent: null } })
  tick(8, { delivery: { at: at(8), sent: true } })
  // Duplicate delivery at minute 9 is quiet: must neither count as a second recovery nor wipe good=1.
  tick(9, { delivery: { at: at(8), sent: true } })
  assert.equal(sink.length, 1)
  // A second distinct delivery at minute 10 completes recovery even after a quiet interval.
  tick(10, { delivery: { at: at(10), sent: true } })
  assert.deepEqual(sink, [
    { signal: 'delivery', kind: 'alert', at: at(6) },
    { signal: 'delivery', kind: 'recovered', at: at(10) }
  ])
})

test('JSONL projections exclude content, targets, identifiers, retries, partial records and raw errors', () => {
  const line = (kind: string, attempt: number, code = 'host_rejected') => JSON.stringify({
    schemaVersion: 1, sequence: 2, recordedAt: new Date(at(1)).toISOString(),
    event: { type: 'qq.outbound.deliver', payload: {
      occurredAt: new Date(at(1)).toISOString(), part: { media: 'text', text: 'private content' }, target: 'private identity',
      attempt, result: { kind, attempt, media: 'text', code,
        receipt: { schemaVersion: 1, media: 'text', messageId: 'private receipt' } }
    } }
  })
  for (const input of ['{', '{}', 'null', line('failed_definite', 1), line('sent', 3),
    line('failed_definite', 2, 'private error'), line('other', 2), line('sent', 2).replace('deliver', 'recall'),
    line('sent', 2).replace('"receipt"', '"missing"')]) {
    assert.equal(projectDelivery(input), null)
  }
  assert.deepEqual(projectDelivery(line('sent', 2)), { at: at(1), sent: true })
  assert.deepEqual(projectDelivery(line('failed_definite', 2)), { at: at(1), sent: false })
  assert.deepEqual(projectDelivery(line('failed_definite', 1, 'invalid_target')), { at: at(1), sent: false })
  assert.deepEqual(projectDelivery(line('outcome_unknown', 1)), { at: at(1), sent: null })
  const { tick } = fixture()
  const report = tick(1, { delivery: projectDelivery(line('sent', 2)), ...{ ignored: 'private' } })
  assert.doesNotMatch(JSON.stringify(report), /private|target|receipt|messageId/)
})

test('disk thresholds, three-day forecast and deployment reserve use exact byte boundaries', () => {
  const cost = { staging: GiB, runtimeCopy: 2 * GiB, rollback: 4 * GiB }
  for (const d of [-1, 0, 1]) {
    assert.equal(assessDisk(6 * GiB + d, null).state, d < 0 ? 'warn' : 'ok')
    assert.equal(assessDisk(3 * GiB + d, null).state, d < 0 ? 'stop' : 'warn')
    assert.equal(assessDisk(7 * GiB + d, null, cost).deployment, d < 0 ? 'hold' : 'allow')
    assert.equal(assessDisk(9 * GiB + d, 11 * GiB + d).state, d <= 0 ? 'warn' : 'ok')
  }
  assert.equal(assessDisk(null, 9 * GiB, cost).deployment, 'hold')
  assert.equal(assessDisk(10 * GiB, null, { ...cost, rollback: -1 }).deployment, 'hold')
  assert.equal(assessDisk(10 * GiB, null).deployment, 'unassessed')
  const { tick, sink } = fixture()
  tick(0, { freeBytes: 11 * GiB })
  tick(1, { freeBytes: 11 * GiB })
  assert.equal(tick(1439, { freeBytes: 9 * GiB }).disk.state, 'ok')
  tick(1440, { freeBytes: 9 * GiB })
  tick(1441, { freeBytes: 9 * GiB })
  assert.deepEqual(sink, [{ signal: 'disk', kind: 'alert', at: at(1441) }])
})

test('swap occupancy is advisory, low available memory needs three consecutive paging intervals', () => {
  for (const d of [-1, 0, 1]) {
    const { tick, sink } = fixture()
    const memory = { ...sample.memory!, availableBytes: 512 * 2 ** 20 + d }
    for (let i = 0; i < 6; i++) tick(i, { memory })
    tick(6, { memory: { ...memory, pagesIn: 1 } })
    tick(7, { memory: { ...memory, pagesIn: 2 } })
    assert.deepEqual(sink, [])
    tick(8, { memory: { ...memory, pagesIn: 2, pagesOut: 1 } })
    assert.deepEqual(sink, d < 0 ? [{ signal: 'memory', kind: 'alert', at: at(8) }] : [])
  }
})

test('a new OOM immediately requests attention, a cumulative count or counter reset does not', () => {
  const { tick, sink } = fixture()
  tick(0)
  tick(1)
  tick(2, { memory: { ...sample.memory!, oomKills: 3 } })
  assert.deepEqual(sink, [{ signal: 'memory', kind: 'alert', at: at(2) }])
  assert.equal(tick(3).readings.memory, 'unknown')
  tick(4)
  tick(5)
  assert.deepEqual(sink[1], { signal: 'memory', kind: 'recovered', at: at(5) })
})
