import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runCognitionMemoryVerification } from '../../src/verification/cognition-memory-verification.js'

test('cognition single-store memory verification gate passes with zero findings', async () => {
  const report = await runCognitionMemoryVerification(process.cwd())
  assert.equal(report.passed, true, JSON.stringify(report, null, 2))
  assert.equal(report.findingCount, 0)
  assert.equal(report.checks.length, 5)
  assert.ok(report.checks.every(check => check.status === 'passed'))
})

test('cognition memory verification gate rejects reintroduced retired dual-store paths', async () => {
  const report = await runCognitionMemoryVerification(process.cwd(), {
    presentOverrides: {
      'src/runtime/ProductionShadowMemory.ts': true
    }
  })
  assert.equal(report.passed, false)
  const surfaceCheck = report.checks.find(check => check.name === 'retired_surface_absent')
  assert.equal(surfaceCheck?.status, 'failed')
  assert.deepEqual(surfaceCheck?.findings, ['src/runtime/ProductionShadowMemory.ts:retired_path_present'])
})
