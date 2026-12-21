import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emojiRegex, googleRequestUrl } from '../../src/runtime/emoji-kitchen.js'
import { decrypt } from '../../src/runtime/jwt-payload.js'
import {
  isTimestampInDateRange,
  rankWordcloudKeywords,
  resolveWordcloudTimeWindow
} from '../../src/runtime/wordcloud.js'

test('emoji-kitchen builds Google Emoji Kitchen asset URLs and matches emoji pairs', () => {
  const url = googleRequestUrl({
    date: '20201001',
    leftEmoji: '1F600',
    rightEmoji: '1F431-FE0F'
  }, 'https://www.gstatic.com/android/keyboard/emojikitchen')
  assert.equal(
    url,
    'https://www.gstatic.com/android/keyboard/emojikitchen/20201001/u1f600/u1f600_u1f431-ufe0f.png'
  )
  const pairPattern = new RegExp(`^(${emojiRegex()}){2}$`)
  assert.match('😀🐱', pairPattern)
  assert.doesNotMatch('hello', pairPattern)
})

test('jwt-payload decodes Base64 payload segment', () => {
  const payload = JSON.stringify({ sid: 'sess_123' })
  const token = `hdr.${Buffer.from(payload, 'utf8').toString('base64')}.sig`
  assert.equal(decrypt(token), payload)
})

test('wordcloud time window and keyword ranking filter stopwords and low-frequency tokens', () => {
  const now = new Date('2026-12-22T12:00:00Z')
  const rolling = resolveWordcloudTimeWindow(now, 6)
  assert.equal(rolling.endMs - rolling.startMs, 6 * 3_600_000)
  assert.equal(isTimestampInDateRange(Math.floor(now.getTime() / 1_000) - 60, rolling.startMs, rolling.endMs), true)
  assert.equal(isTimestampInDateRange(Math.floor(now.getTime() / 1_000) - 7 * 3_600, rolling.startMs, rolling.endMs), false)

  const chats = [
    { message: [{ type: 'text', text: 'A' }] },
    { message: [{ type: 'text', text: 'A' }] },
    { message: [{ type: 'text', text: 'A' }] },
    { message: [{ type: 'text', text: 'A' }] },
    { message: [{ type: 'text', text: 'B' }] },
    { message: [{ type: 'text', text: 'B' }] },
    { message: [{ type: 'text', text: 'B' }] },
    { message: [{ type: 'text', text: 'STOP' }] },
    { message: [{ type: 'text', text: 'STOP' }] },
    { message: [{ type: 'text', text: 'STOP' }] },
    { message: [{ type: 'text', text: 'RARE' }] }
  ]
  const ranked = rankWordcloudKeywords(
    chats,
    text => [{ keyword: text }],
    new Set(['STOP']),
    10
  )
  assert.deepEqual(ranked, [['A', 4], ['B', 3]])
})
