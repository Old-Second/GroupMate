import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_REASONING_TIER_EFFORTS,
  normalizeReasoningTierEffort,
  resolveTierReasoningOptions
} from '../../src/runtime/reasoning-tier.js'
import { buildGuobaConfigPatch, normalizeGuobaConfigValue } from '../../src/runtime/guoba-config.js'

test('5-tier reasoning defaults match chat=high, bym=low, lightweight=none, digest=low, vision=low', () => {
  assert.deepEqual(DEFAULT_REASONING_TIER_EFFORTS, {
    chat: 'high',
    bym: 'low',
    lightweight: 'none',
    digest: 'low',
    vision: 'low'
  })
  assert.deepEqual(resolveTierReasoningOptions({}, 'chat'), { enabled: true, effort: 'high' })
  assert.deepEqual(resolveTierReasoningOptions({}, 'bym'), { enabled: true, effort: 'low' })
  assert.deepEqual(resolveTierReasoningOptions({}, 'lightweight'), { enabled: false })
  assert.deepEqual(resolveTierReasoningOptions({}, 'digest'), { enabled: true, effort: 'low' })
  assert.deepEqual(resolveTierReasoningOptions({}, 'vision'), { enabled: true, effort: 'low' })
})

test('reasoning tier normalization maps legacy names and honors explicit none/disabled', () => {
  assert.equal(normalizeReasoningTierEffort('medium', 'low'), 'high')
  assert.equal(normalizeReasoningTierEffort('xhigh', 'low'), 'high')
  assert.equal(normalizeReasoningTierEffort('ultra', 'low'), 'max')
  assert.equal(normalizeReasoningTierEffort('none', 'high'), 'none')
  assert.deepEqual(resolveTierReasoningOptions({ apiReasoningEffort: 'none' }, 'chat'), { enabled: false })
  assert.deepEqual(resolveTierReasoningOptions({ bymThinkingMode: 'disabled', bymReasoningEffort: 'high' }, 'bym'), { enabled: false })
  assert.deepEqual(resolveTierReasoningOptions({ digestReasoningEffort: 'max' }, 'digest'), { enabled: true, effort: 'max' })
})

test('Guoba validates unified none/low/high/max options and clears legacy ThinkingMode override on save', () => {
  for (const val of ['none', 'low', 'high', 'max']) {
    assert.equal(normalizeGuobaConfigValue('digestReasoningEffort', val), val)
  }
  assert.throws(() => normalizeGuobaConfigValue('visionReasoningEffort', 'ultra'))
  const patch = buildGuobaConfigPatch(
    { apiReasoningEffort: 'max', bymReasoningEffort: 'low' },
    { current: { apiThinkingMode: 'disabled', bymThinkingMode: 'disabled' }, supportedKeys: ['apiReasoningEffort', 'bymReasoningEffort', 'apiThinkingMode', 'bymThinkingMode'] }
  )
  assert.deepEqual(patch, {
    apiReasoningEffort: 'max',
    bymReasoningEffort: 'low',
    apiThinkingMode: 'default',
    bymThinkingMode: 'default'
  })
})
