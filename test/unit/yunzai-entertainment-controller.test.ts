import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applyGreetingSettingsCommand,
  formatTranslateHelp,
  normalizeScreenshotUrl,
  resolveEmojiComboUrl,
  resolveLatestWordcloudHours,
  resolveNamedWordcloudDurationHours
} from '../../src/runtime/yunzai-entertainment-controller.js'

test('greeting settings command helper validates group ids, clamps interval/probability, and hides group ids inside groups', () => {
  const base = { initiativeChatGroups: ['123456789'], helloInterval: 3, helloProbability: 50 }
  const inGroup = applyGreetingSettingsCommand('#chatgpt查看打招呼', base, true)
  assert.doesNotMatch(inGroup.reply, /123456789/)

  const invalid = applyGreetingSettingsCommand('#chatgpt设置打招呼 123', base, false)
  assert.match(invalid.reply, /不合法/)

  const added = applyGreetingSettingsCommand('#chatgpt设置打招呼 987654321 99 150', base, false)
  assert.deepEqual(added.next?.initiativeChatGroups, ['123456789', '987654321'])
  assert.equal(added.next?.helloInterval, 24)
  assert.equal(added.next?.helloProbability, 100)

  const deleted = applyGreetingSettingsCommand('#chatgpt删除打招呼 123456789', added.next!, false)
  assert.deepEqual(deleted.next?.initiativeChatGroups, ['987654321'])
})

test('wordcloud, emoji combo, translate help, and screenshot url helpers behave predictably', () => {
  assert.deepEqual(resolveLatestWordcloudHours('#词云'), { ok: true, hours: 12 })
  assert.deepEqual(resolveLatestWordcloudHours('#词云30h'), { ok: false, hours: 30 })

  const now = new Date('2026-12-22T12:00:00Z')
  assert.ok(resolveNamedWordcloudDurationHours('#今日词云', now) > 0)
  assert.ok(resolveNamedWordcloudDurationHours('#本周词云', now) >= resolveNamedWordcloudDurationHours('#今日词云', now))
  assert.ok(resolveNamedWordcloudDurationHours('#本月词云', now) >= resolveNamedWordcloudDurationHours('#本周词云', now))

  const combo = resolveEmojiComboUrl(
    '😀🐱',
    { '1f431': [{ date: '20201001', leftEmoji: '1f600', rightEmoji: '1f431' }] },
    'https://www.gstatic.com/android/keyboard/emojikitchen'
  )
  assert.equal(combo?.url, 'https://www.gstatic.com/android/keyboard/emojikitchen/20201001/u1f600/u1f600_u1f431.png')
  assert.equal(resolveEmojiComboUrl('😀😀', {}, 'https://example.invalid'), null)

  assert.equal(normalizeScreenshotUrl('#url:example.com'), 'http://example.com/')
  assert.equal(normalizeScreenshotUrl('#url:'), null)
  assert.match(formatTranslateHelp('英，日'), /英，日/)
})
