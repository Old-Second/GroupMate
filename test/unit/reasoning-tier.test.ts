import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_REASONING_TIER_EFFORTS,
  MODEL_TASK_POLICIES,
  normalizeReasoningTierEffort,
  resolveReasoningOutputLimit,
  resolveStickerTagReasoningOptions,
  resolveTaskOutputLimit,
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
  assert.deepEqual(resolveStickerTagReasoningOptions({}), { enabled: true, effort: 'high' })
  assert.deepEqual(resolveStickerTagReasoningOptions({ visionReasoningEffort: 'low' }), { enabled: true, effort: 'high' })
  assert.deepEqual(resolveStickerTagReasoningOptions({ visionReasoningEffort: 'high' }), { enabled: true, effort: 'high' })
  assert.deepEqual(resolveStickerTagReasoningOptions({ visionReasoningEffort: 'max' }), { enabled: true, effort: 'max' })
  assert.deepEqual(resolveStickerTagReasoningOptions({ visionReasoningEffort: 'none' }), { enabled: false })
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

test('resolveReasoningOutputLimit and MODEL_TASK_POLICIES scale across none/low/high/max with ceiling clamps', () => {
  assert.equal(resolveReasoningOutputLimit({ enabled: false }, 512, 2_048), 512)
  assert.equal(resolveReasoningOutputLimit({ enabled: true, effort: 'low' }, 512, 2_048), 2_048)
  assert.equal(resolveReasoningOutputLimit({ enabled: true, effort: 'high' }, 512, 2_048), 4_096)
  assert.equal(resolveReasoningOutputLimit({ enabled: true, effort: 'max' }, 512, 2_048), 8_192)
  assert.equal(resolveReasoningOutputLimit({ enabled: true, effort: 'max' }, 512, 8_192, 16_384), 16_384)
  assert.equal(resolveReasoningOutputLimit({ enabled: true, effort: 'medium' }, 512, 2_048), 4_096)
  assert.equal(resolveReasoningOutputLimit({ enabled: true, effort: 'ultra' }, 512, 2_048), 8_192)

  assert.equal(MODEL_TASK_POLICIES.translation.temperature, 0.2)
  assert.equal(MODEL_TASK_POLICIES.group_memory.temperature, 0.2)
  assert.equal(MODEL_TASK_POLICIES.personal_memory.temperature, 0.2)
  assert.equal(resolveTaskOutputLimit('group_cognition', { enabled: false }), 8_192)
  assert.equal(resolveTaskOutputLimit('group_cognition', { enabled: true, effort: 'low' }), 32_768)
  assert.equal(resolveTaskOutputLimit('group_cognition', { enabled: true, effort: 'high' }), 65_536)
  assert.equal(resolveTaskOutputLimit('group_cognition', { enabled: true, effort: 'max' }), 131_072)
  assert.equal(resolveTaskOutputLimit('private_cognition', { enabled: false }), 2_048)
  assert.equal(resolveTaskOutputLimit('private_cognition', { enabled: true, effort: 'low' }), 8_192)
  assert.equal(resolveTaskOutputLimit('private_cognition', { enabled: true, effort: 'high' }), 16_384)
  assert.equal(resolveTaskOutputLimit('private_cognition', { enabled: true, effort: 'max' }), 32_768)
  assert.equal(resolveTaskOutputLimit('group_report', { enabled: false }), 2_048)
  assert.equal(resolveTaskOutputLimit('group_report', { enabled: true, effort: 'low' }), 8_192)
  assert.equal(resolveTaskOutputLimit('group_report', { enabled: true, effort: 'high' }), 16_384)
  assert.equal(resolveTaskOutputLimit('group_report', { enabled: true, effort: 'max' }), 32_768)
})
