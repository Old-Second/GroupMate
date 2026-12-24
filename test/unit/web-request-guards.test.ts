import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  safeActorId,
  safePromptName
} from '../../src/runtime/web-request-guards.js'

const ESCAPES = Object.freeze([
  '../../../etc/passwd',
  '..%2f..%2fetc',
  'a/../../b',
  './x',
  '/absolute',
  'C:\\windows\\system32',
  'name\u0000.json',
  'nested/child',
  'back\\slash',
  '..',
  '.',
  '.hidden'
])

test('actor ids reject every traversal form and accept only bounded QQ stems', () => {
  for (const value of ESCAPES) {
    assert.equal(safeActorId(value), null, value)
  }
  for (const value of [undefined, null, 0, {}, [], ['abc'], true, '', 'a'.repeat(65)]) {
    assert.equal(safeActorId(value), null, JSON.stringify(value))
  }
  assert.equal(safeActorId('10001'), '10001')
  assert.equal(safeActorId(123456789), '123456789')
  assert.equal(safeActorId('1234'), null)
  assert.equal(safeActorId('12345678901234567'), null)
  assert.equal(safeActorId(-1), null)
  assert.equal(safeActorId(1.5), null)
  assert.equal(safeActorId('123a5'), null)
})

test('prompt names keep non-Latin text but lose every path separator', () => {
  assert.equal(safePromptName('猫娘'), '猫娘')
  assert.equal(safePromptName('  我的设定  '), '我的设定')
  assert.equal(safePromptName('API默认'), 'API默认')
  for (const value of ['../../config/qsign', 'a/b', 'a\\b', 'C:name', '.hidden', '', '   ',
    'x'.repeat(65), 'line\nbreak', 'tab\tname', undefined, null, 42]) {
    assert.equal(safePromptName(value as unknown), null, JSON.stringify(value))
  }
})
