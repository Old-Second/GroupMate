import assert from 'node:assert/strict'
import { test } from 'node:test'
import { selectGroupMemoryCandidates, type GroupMemoryCandidateRowV1 } from '../../src/runtime/group-memory-candidates.js'
import { factKey, relatedGroupFacts } from '../../src/runtime/group-memory-learning-input.js'

function row (ordinal: number, suffix: string): GroupMemoryCandidateRowV1 {
  return Object.freeze({ ordinal, policyGeneration: 1, target: 'test-' + ordinal, proposalId: 'proposal-' + ordinal + '-' + suffix, text: '本群每周五读书', blocked: false,
    culture: true, automatic: true, conflicting: false, implicitApprovable: true, proposedAtMs: 1_000 })
}

test('candidate selection keeps shared ordinals and one proposal per batch including legacy selectors', () => {
  const first = row(2, '1111aaaa'), second = row(17, 'bbbbbbbb')
  const rows = Object.freeze([first, second])
  assert.deepEqual(selectGroupMemoryCandidates(rows, '全部'), rows)
  assert.deepEqual(selectGroupMemoryCandidates(rows, '所有'), rows)
  assert.deepEqual(selectGroupMemoryCandidates(rows, '17 2 @bbbbbbbb 2'), [second, first])
  for (const invalid of ['1', '2 3', '2 全部', '17 @eeeeeeee', '0', '02', '2 '.repeat(49)]) {
    assert.equal(typeof selectGroupMemoryCandidates(rows, invalid), 'string')
  }
  assert.equal(typeof selectGroupMemoryCandidates([...rows, row(18, 'bbbbbbbb')], '@bbbbbbbb'), 'string')
  assert.equal(typeof selectGroupMemoryCandidates([], '全部'), 'string')
})

test('group conflict projection preserves category, language subtype and a bounded related list', () => {
  const rules = Array.from({ length: 6 }, (_, n) => ({ kind: 'group_rule', id: n, text: '本群禁止刷屏第' + n + '条' }))
  assert.equal(factKey('  本群禁止刷屏。！ '), '本群禁止刷屏')
  assert.deepEqual(relatedGroupFacts(rules, { kind: 'group_rule', text: '本群禁止刷屏第6条' }), rules.slice(0, 4))
  assert.deepEqual(relatedGroupFacts(rules, { kind: 'group_culture', text: rules[0]!.text }), [])
  const culture = { kind: 'group_culture', text: '本群语言约定：尽量用中文' }
  const topic = { kind: 'group_culture', text: '本群主题偏好：尽量用中文' }
  assert.deepEqual(relatedGroupFacts([topic, culture], { kind: 'group_culture', text: '本群语言约定：称呼用昵称' }), [culture])
})
