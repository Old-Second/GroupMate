import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  readPluginReadinessStatus,
  sanitizeReadinessErrorCode,
  writePluginReadinessStatus
} from '../../src/runtime/host/plugin-readiness.js'
import { createRuntimeMonitor, type RuntimeSample } from '../../src/verification/runtime-health.js'
import { projectRuntimeAlertPayload } from '../../src/verification/runtime-health-alert.js'
import { formatRuntimeAlertEmail } from '../../src/verification/runtime-health-smtp.js'

const GiB = 2 ** 30
const at = (minute: number) => Date.parse('2026-12-30T13:00:00Z') + 60_000 * minute

const healthySample: RuntimeSample = Object.freeze({
  process: true,
  plugin: true,
  login: true,
  identity: true,
  channel: true,
  release: true,
  delivery: 'empty',
  freeBytes: 10 * GiB,
  memory: Object.freeze({
    availableBytes: GiB,
    swapFreeBytes: GiB,
    pagesIn: 0,
    pagesOut: 0,
    oomKills: 0
  })
})

test('plugin readiness marker writes loading, ready, and sanitized failed states with mode 0600', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gm-readiness-'))
  try {
    const file = join(dir, 'nested', 'runtime-status.json')

    assert.equal(writePluginReadinessStatus(file, { state: 'loading', pid: 42, now: 1_000 }), true)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    const loading = readPluginReadinessStatus(file)
    assert.equal(loading?.state, 'loading')
    assert.equal(loading?.pid, 42)
    assert.equal(loading?.appCount, null)
    assert.equal(loading?.errorCode, null)

    assert.equal(writePluginReadinessStatus(file, { state: 'ready', pid: 42, now: 2_000, appCount: 14 }), true)
    const ready = readPluginReadinessStatus(file)
    assert.equal(ready?.state, 'ready')
    assert.equal(ready?.appCount, 14)
    assert.equal(ready?.updatedAt, 2_000)

    const sensitiveFixture = ['fixture', 'sensitive', '12345'].join('-')
    const errorCode = sanitizeReadinessErrorCode(new TypeError(`trace Redis client is invalid ${sensitiveFixture}`))
    assert.equal(errorCode, 'TypeError')
    assert.equal(writePluginReadinessStatus(file, { state: 'failed', pid: 42, now: 3_000, errorCode }), true)
    const raw = readFileSync(file, 'utf8')
    assert.doesNotMatch(raw, /fixture-sensitive|trace Redis client/)
    const failed = readPluginReadinessStatus(file)
    assert.equal(failed?.state, 'failed')
    assert.equal(failed?.errorCode, 'TypeError')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readPluginReadinessStatus rejects oversized, malformed, and invalid records', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gm-readiness-bad-'))
  try {
    const oversized = join(dir, 'big.json')
    writeFileSync(oversized, 'x'.repeat(2_049), { mode: 0o600 })
    assert.equal(readPluginReadinessStatus(oversized), null)

    const malformed = join(dir, 'bad.json')
    writeFileSync(malformed, '{', { mode: 0o600 })
    assert.equal(readPluginReadinessStatus(malformed), null)

    const badState = join(dir, 'state.json')
    writeFileSync(badState, JSON.stringify({
      schemaVersion: 1,
      pid: 1,
      processGeneration: null,
      state: 'unknown_state',
      updatedAt: 100,
      appCount: null,
      errorCode: null
    }), { mode: 0o600 })
    assert.equal(readPluginReadinessStatus(badState), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runtime health monitor alerts on consecutive plugin failures and formats alert labels', () => {
  const monitor = createRuntimeMonitor()
  monitor(at(0), healthySample)
  const firstBad = monitor(at(1), { ...healthySample, plugin: false })!
  assert.equal(firstBad.readings.plugin, 'unhealthy')
  assert.deepEqual(firstBad.events, [])

  const secondBad = monitor(at(2), { ...healthySample, plugin: false })!
  assert.equal(secondBad.readings.plugin, 'unhealthy')
  assert.deepEqual(secondBad.events, [{ at: at(2), signal: 'plugin', kind: 'alert' }])

  const payload = projectRuntimeAlertPayload(secondBad, secondBad.events[0]!, { hostLabel: 'my' })
  assert.equal(payload.readings.plugin, 'unhealthy')
  assert.match(payload.summary, /GroupMate 插件/)
  const email = formatRuntimeAlertEmail(payload)
  assert.match(email.subject, /GroupMate 插件/)
  assert.match(email.text, /GroupMate 插件：异常/)

  assert.deepEqual(monitor(at(3), healthySample)!.events, [])
  assert.deepEqual(monitor(at(4), healthySample)!.events, [{ at: at(4), signal: 'plugin', kind: 'recovered' }])
})
