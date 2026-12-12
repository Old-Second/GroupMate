import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activitySampleChecks, PHASE_11A_RESOURCE_LIMITS as limits } from '../../src/verification/phase-11a-activity-resources.js'

function sample (scenario: string, dispatches: number, records: number) {
  return {
    scenario, records, warmRecords: records, steadyRecords: records, bytes: limits.wireBytes,
    baselineBytes: limits.wireBytes, fixtureSha256: 'a'.repeat(64), baselineFixtureSha256: 'a'.repeat(64),
    baselineDispatches: 0, dispatches, warmDispatches: dispatches, steadyDispatches: dispatches,
    workMs: 150_000, baselineWorkMs: 150_000, idleMs: 10_000, baselineIdleMs: 10_000,
    settledWallMs: 160_000, baselineSettledWallMs: 160_000
  }
}

test('work cannot replace idle time and idle time cannot replace paced work in either arm', () => {
  const row = sample('future_only', 0, 128)
  assert.ok(Object.values(activitySampleChecks([row], true)).every(Boolean))
  for (const clock of ['workMs', 'baselineWorkMs']) {
    assert.equal(activitySampleChecks([{ ...row, [clock]: 149_999 }], true).pacedWallClock, false)
  }
  for (const paced of [true, false]) {
    for (const clock of ['idleMs', 'baselineIdleMs']) {
      for (const invalid of [0, 9_999, NaN, Infinity]) {
        assert.equal(activitySampleChecks([{ ...row, [clock]: invalid }], paced).settleObserved, false)
      }
    }
  }
})

test('every ordinary workload has its own dispatch and record check', () => {
  const rows = [sample('future_only', 0, 128), sample('active', 8, 128),
    sample('saturated', 30, 128), sample('terminal_churn', 8, 68)]
  assert.ok(Object.values(activitySampleChecks(rows, false)).every(Boolean))
  for (const key of ['dispatches', 'warmDispatches', 'steadyDispatches', 'baselineDispatches']) {
    assert.equal(activitySampleChecks([{ ...rows[0], [key]: 1 }], false).dispatchCounts, false)
  }
  for (const key of ['records', 'warmRecords', 'steadyRecords']) {
    assert.equal(activitySampleChecks([{ ...rows[3], [key]: 128 }], false).recordsAndWire, false)
  }
  const { warmRecords, warmDispatches, steadyRecords, steadyDispatches, ...only } = rows[1]
  assert.ok(Object.values(activitySampleChecks([only], true)).every(Boolean))
  assert.equal(activitySampleChecks([only], false).dispatchCounts, false)
  assert.equal(activitySampleChecks([only], false).recordsAndWire, false)
})

test('a stale future-only fixture, mismatched pair and oversized wire fail the measurement', () => {
  const row = sample('future_only', 0, 128)
  for (const paced of [false, true]) {
    assert.equal(activitySampleChecks([{ ...row, dispatches: 30 }], paced).dispatchCounts, false)
    assert.equal(activitySampleChecks([{ ...row, baselineFixtureSha256: 'b'.repeat(64) }], paced).sameFixture, false)
    assert.equal(activitySampleChecks([{ ...row, baselineBytes: row.bytes - 1 }], paced).sameFixture, false)
    assert.equal(activitySampleChecks([{ ...row, bytes: row.bytes + 1 }], paced).recordsAndWire, false)
  }
})
