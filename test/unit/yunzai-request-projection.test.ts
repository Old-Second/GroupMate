import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deriveContextBudget } from '../../src/runtime/context-budget-policy.js'
import { prepareYunzaiMessageEvidence } from '../../src/runtime/message-input.js'
import { projectGroupContext, runtimeIdentityItem } from '../../src/runtime/yunzai-context-projection.js'
import { adaptYunzaiRequest, prepareYunzaiPresentationRequest } from '../../src/runtime/yunzai-request-adapter.js'
import { projectYunzaiRequest } from '../../src/runtime/yunzai-request-projection.js'

const createdAt = '2026-08-21T07:02:10.000Z'

test('request projection preserves route, deadlines, reservations and caller overrides', async () => {
  const event = { self_id: 'bot', user_id: 'actor', message_id: 'current', isGroup: true,
    group_id: 'room', sender: { user_id: 'actor', role: 'member', nickname: '群友', card: '群名片' },
    message: [{ type: 'text', text: '原文' }] }
  const messageEvidence = await prepareYunzaiMessageEvidence({ event, currentPrompt: '原文', ocrTexts: [] })
  const { route } = prepareYunzaiPresentationRequest({ event, evidence: messageEvidence, getBotId: () => 'bot',
    requestKind: 'ordinary_chat', presentationIntent: { schemaVersion: 1, kind: 'ordinary', forcePicture: false } })
  const input = projectYunzaiRequest({
    event, messageEvidence, requestRef: 'a'.repeat(32), requestId: 'test', createdAt
  }, {
    model: ' fixture-model ', apiContextWindowTokens: 65_536, apiMaxToken: 512,
    apiStream: true, apiThinkingMode: 'disabled', contextCompactionKeepPercent: 150,
    temperature: 10, promptPrefixOverride: 'ignored'
  }, { presentationRoute: route, sessionTtlSeconds: 90, systemInstructions: ['caller'],
    thinkingMode: 'enabled', reasoningEffort: 'low' }, { systemAddition: 'tools' })
  assert.equal(input.presentationRoute, route)
  assert.equal(input.messageEvidence, messageEvidence)
  assert.equal(input.deadlineAt, '2026-08-21T07:06:10.000Z')
  assert.equal(input.sessionTtlSeconds, 90)
  assert.deepEqual(input.systemInstructions.slice(0, 2), ['caller', 'tools'])
  assert.deepEqual(input.model, { model: 'fixture-model', streaming: true, maxOutputTokens: 512,
    reasoning: { enabled: true, effort: 'low' }, temperature: 2 })
  assert.deepEqual(input.contextBudget, deriveContextBudget({ contextWindowTokens: 65_536, maxOutputTokens: 512 }))
  assert.equal(input.historyCompaction?.keepPercent, 98)
  const fact = runtimeIdentityItem(await adaptYunzaiRequest(input), event, messageEvidence)
  assert.equal(fact.message.provenance.trust, 'untrusted')
  assert.equal(fact.message.provenance.sensitivity, 'group')
  assert.match(JSON.stringify(fact.message.parts), /群名片/)
})

test('group projection excludes current and quoted rows and preserves the original untrusted sender', () => {
  const items = projectGroupContext([
    { message_id: 'current', raw_message: '本轮' }, { seq: 'quoted', raw_message: '引用' },
    { message_id: 'hint', raw_message: '建议的回复 1' },
    { message_id: 'previous', sender: { card: ' ', nickname: '甲', user_id: 'peer' },
      message: [{ type: 'text', data: { text: '昨天' } }, { type: 'at', qq: 'guest' }, { type: 'image' }] }
  ], 8, 'request', createdAt, { currentMessageId: 'current', quotedMessageId: 'quoted' })
  assert.equal(items.length, 1)
  const row = items[0]!.message
  assert.deepEqual(row.parts, [{ type: 'text', text: '【甲】(peer)：昨天@guest[图片]' }])
  assert.equal(row.provenance.sourceId, 'previous')
  assert.equal(row.provenance.trust, 'untrusted')
  assert.equal(row.createdAt, createdAt)
})

test('group projection strips rotating rkey image CQ tags and raw JSON card payloads', () => {
  const first = projectGroupContext([
    {
      message_id: 'm-1',
      sender: { nickname: '甲', user_id: 'u1' },
      raw_message: '发图 [CQ:image,file=a.png,url=https://example.invalid/x?rkey=FIRST]'
    },
    {
      message_id: 'm-2',
      sender: { nickname: '乙', user_id: 'u2' },
      raw_message: '[CQ:json,data={"app":"demo","prompt":"[QQ小程序]热帖","config":{"autosize":1,"ctime":123}}]'
    }
  ], 8, 'req-1', createdAt, { currentMessageId: 'current', quotedMessageId: null })
  const second = projectGroupContext([
    {
      message_id: 'm-1',
      sender: { nickname: '甲', user_id: 'u1' },
      raw_message: '发图 [CQ:image,file=a.png,url=https://example.invalid/x?rkey=SECOND]'
    },
    {
      message_id: 'm-2',
      sender: { nickname: '乙', user_id: 'u2' },
      raw_message: '[CQ:json,data={"app":"demo","prompt":"[QQ小程序]热帖","config":{"autosize":1,"ctime":456}}]'
    }
  ], 8, 'req-2', createdAt, { currentMessageId: 'current', quotedMessageId: null })

  assert.deepEqual(first[0]?.message.parts, [{ type: 'text', text: '【甲】(u1)：发图 [图片]' }])
  assert.deepEqual(first[0]?.message.parts, second[0]?.message.parts)
  assert.deepEqual(first[1]?.message.parts, [{ type: 'text', text: '【乙】(u2)：[分享卡片:[QQ小程序]热帖]' }])
  assert.deepEqual(first[1]?.message.parts, second[1]?.message.parts)
})

test('context projection and request adaptation strip lone surrogates and clip by code point', async () => {
  const hasLoneSurrogate = (text: string): boolean => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text)
  const emojiName = `${'a'.repeat(255)}😅尾巴`
  const longGroupName = `${'群'.repeat(255)}😂后缀`
  const longText = `${'字'.repeat(4095)}🔥结束`
  const event = {
    self_id: 'bot',
    user_id: 'actor',
    message_id: 'current',
    isGroup: true,
    group_id: 'room',
    group_name: longGroupName,
    sender: { user_id: 'actor', role: 'member', nickname: emojiName, card: `${emojiName}\ud83d` },
    message: [{ type: 'text', text: '原文' }]
  }
  const messageEvidence = await prepareYunzaiMessageEvidence({ event, currentPrompt: '原文', ocrTexts: [] })
  const { route } = prepareYunzaiPresentationRequest({
    event,
    evidence: messageEvidence,
    getBotId: () => 'bot',
    requestKind: 'ordinary_chat',
    presentationIntent: { schemaVersion: 1, kind: 'ordinary', forcePicture: false }
  })
  const input = projectYunzaiRequest({
    event, messageEvidence, requestRef: 'b'.repeat(32), requestId: 'emoji-test', createdAt
  }, {
    model: 'fixture-model', apiContextWindowTokens: 65_536, apiMaxToken: 512,
    apiStream: false, apiThinkingMode: 'disabled'
  }, { presentationRoute: route }, { systemAddition: 'tools' })
  const adapted = await adaptYunzaiRequest(input)
  assert.equal(hasLoneSurrogate(adapted.actor.displayName ?? ''), false)
  assert.equal([...(adapted.actor.displayName ?? '')].length, 256)

  const fact = runtimeIdentityItem(adapted, event, messageEvidence)
  const factText = JSON.stringify(fact.message.parts)
  assert.equal(hasLoneSurrogate(factText), false)

  const groupItems = projectGroupContext([
    {
      message_id: 'm-emoji',
      sender: { card: emojiName, user_id: 'peer' },
      raw_message: `${longText}\udc00`
    }
  ], 8, 'req-emoji', createdAt, { currentMessageId: 'current', quotedMessageId: null })
  assert.equal(groupItems.length, 1)
  const rendered = groupItems[0]!.message.parts[0]!.type === 'text' ? groupItems[0]!.message.parts[0]!.text : ''
  assert.equal(hasLoneSurrogate(rendered), false)
  assert.match(rendered, /😅/)
  assert.match(rendered, /🔥/)
})
