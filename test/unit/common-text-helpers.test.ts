import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  formatDuration,
  limitString,
  maskEmail,
  maskQQ,
  parseDuration,
  wrapTextByLanguage
} from '../../src/runtime/common-text-helpers.js'

test('parseDuration and formatDuration convert Chinese duration strings deterministically', () => {
  assert.equal(parseDuration('30秒'), 30)
  assert.equal(parseDuration('5分钟'), 300)
  assert.equal(parseDuration('2小时'), 7200)
  assert.throws(() => parseDuration('abc'))
  assert.throws(() => parseDuration('5天'))
  assert.equal(formatDuration(0), '0秒钟')
  assert.equal(formatDuration(3665), '1小时1分钟5秒钟')
})

test('limitString, maskQQ, maskEmail, and wrapTextByLanguage preserve expected formatting', () => {
  assert.equal(limitString('hello', 10), 'hello')
  assert.equal(limitString('abcdefghij', 5), 'abcde...')
  assert.equal(limitString('abcdefghij', 5, false), 'abcde')
  assert.equal(maskQQ(''), '未知')
  assert.equal(maskQQ('1234567890'), '123***890')
  assert.equal(maskEmail('alice.smith@example.com'), 'ali*****ith@exa*****com')
  assert.throws(() => maskEmail('invalid'))
  assert.equal(wrapTextByLanguage('你好，こんにちは，Hello！'), '[ZH]你好，[ZH][JA]こんにちは，[JA][ZH]！[ZH]')
})
