import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createGroupMessageObserverHub } from '../../src/runtime/host/group-message-observer.js'
import type { WebPreviewAutoInput } from '../../src/runtime/web-preview/web-preview-ports.js'

const SAMPLE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
])

test('group message observer dispatches raw Bot.on(message.group) events to all 4 channels before loader populates isGroup/msg', async () => {
  const bot = new EventEmitter()
  const calls: string[] = []
  const previewInputs: WebPreviewAutoInput[] = []
  const sentGroupPayloads: unknown[] = []
  const logs: unknown[] = []

  const hub = createGroupMessageObserverHub({
    hostBot: () => bot,
    segment: () => ({
      reply: (id: unknown) => ({ type: 'reply', id }),
      image: (buf: Buffer) => ({ type: 'image', file: buf })
    }),
    onSticker: () => { calls.push('sticker') },
    onCognition: () => { calls.push('cognition') },
    onAtMe: () => { calls.push('at_me') },
    onWebPreview: async input => {
      calls.push('web_preview')
      previewInputs.push(input)
      await input.replyImage(SAMPLE_PNG)
      await input.replyText('摘要文本')
    },
    logger: { info: msg => logs.push(msg) }
  })

  assert.equal(hub.attach(), true)
  assert.equal(bot.listenerCount('message.group'), 1)
  assert.deepEqual(logs, [{ event: 'groupmate.host.group_observer', attached: true }])

  const rawEvent = {
    post_type: 'message',
    message_type: 'group',
    self_id: 99900,
    group_id: 30001,
    user_id: 10001,
    message_id: 777,
    message: [{ type: 'text', text: '快看 https://example.com/news' }],
    raw_message: '快看 https://example.com/news',
    group: {
      sendMsg: async (payload: unknown) => {
        sentGroupPayloads.push(payload)
      }
    }
  }
  bot.emit('message.group', rawEvent)
  await new Promise(resolve => setTimeout(resolve, 10))

  assert.deepEqual(calls, ['sticker', 'cognition', 'at_me', 'web_preview'])
  assert.equal(previewInputs.length, 1)
  assert.equal(previewInputs[0]?.text, '快看 https://example.com/news')
  assert.deepEqual(sentGroupPayloads, [
    [{ type: 'reply', id: 777 }, { type: 'image', file: SAMPLE_PNG }],
    [{ type: 'reply', id: 777 }, '摘要文本']
  ])

  // Private or message_sent events are ignored completely
  bot.emit('message.group', { post_type: 'message_sent', message_type: 'group', message_id: 778 })
  bot.emit('message.group', { post_type: 'message', message_type: 'private', message_id: 779 })
  bot.emit('message.group', { post_type: 'message', isGroup: false, message_id: 780 })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(calls.length, 4)

  hub.detach()
  assert.equal(bot.listenerCount('message.group'), 0)
})

test('group message observer deduplicates same object and cloned objects sharing message_id', async () => {
  const bot = new EventEmitter()
  let nowMs = 1_000_000
  const counts = { sticker: 0, cognition: 0, at_me: 0, web_preview: 0 }

  const hub = createGroupMessageObserverHub({
    hostBot: () => bot,
    segment: () => ({}),
    now: () => nowMs,
    onSticker: () => { counts.sticker += 1 },
    onCognition: () => { counts.cognition += 1 },
    onAtMe: () => { counts.at_me += 1 },
    onWebPreview: async () => { counts.web_preview += 1 }
  })
  hub.attach()

  const ev = {
    post_type: 'message',
    message_type: 'group',
    self_id: 99900,
    group_id: 30001,
    user_id: 10001,
    message_id: 'msg-abc',
    message: [{ type: 'text', text: 'https://example.com/a' }]
  }
  bot.emit('message.group', ev)

  // Fallback accept() fires with the same object -> ignored
  hub.observeChannel('sticker', ev)
  hub.observeChannel('cognition', ev)
  hub.observeChannel('at_me', ev)
  await hub.observeWebPreview({
    event: ev,
    text: 'https://example.com/a',
    replyText: async () => undefined,
    replyImage: async () => undefined
  })

  // Fallback accept() fires with a cloned object carrying the same message_id -> ignored
  const cloned = { ...ev, isGroup: true }
  hub.observeChannel('sticker', cloned)
  hub.observeChannel('cognition', cloned)
  hub.observeChannel('at_me', cloned)
  await hub.observeWebPreview({
    event: cloned,
    text: 'https://example.com/a',
    replyText: async () => undefined,
    replyImage: async () => undefined
  })

  assert.deepEqual(counts, { sticker: 1, cognition: 1, at_me: 1, web_preview: 1 })

  // After TTL expiry, a distinct object with the same id can be observed again
  nowMs += 61_000
  const later = { ...ev, isGroup: true }
  hub.observeChannel('sticker', later)
  assert.equal(counts.sticker, 2)

  hub.detach()
})

test('group message observer supports non-EventEmitter fallback, hot-reload replacement, single-arg event.reply, and channel error isolation', async () => {
  // Non-EventEmitter host: attach returns false, fallback observeChannel still works
  let fallbackHits = 0
  const nonEmitterHub = createGroupMessageObserverHub({
    hostBot: () => ({}),
    segment: () => ({}),
    onSticker: () => { fallbackHits += 1 }
  })
  assert.equal(nonEmitterHub.attach(), false)
  nonEmitterHub.observeChannel('sticker', { message_type: 'group', group_id: 1, message_id: 1 })
  assert.equal(fallbackHits, 1)

  // Hot reload replaces previous listener cleanly on the same Bot instance
  const bot = new EventEmitter()
  let firstHits = 0
  let secondHits = 0
  const hub1 = createGroupMessageObserverHub({
    hostBot: () => bot,
    segment: () => ({}),
    onSticker: () => { firstHits += 1 }
  })
  const hub2 = createGroupMessageObserverHub({
    hostBot: () => bot,
    segment: () => ({}),
    onSticker: () => { secondHits += 1 }
  })
  assert.equal(hub1.attach(), true)
  assert.equal(hub2.attach(), true)
  assert.equal(bot.listenerCount('message.group'), 1)

  bot.emit('message.group', { post_type: 'message', message_type: 'group', group_id: 1, message_id: 2 })
  assert.equal(firstHits, 0)
  assert.equal(secondHits, 1)
  hub2.detach()
  assert.equal(bot.listenerCount('message.group'), 0)

  // Per-channel error isolation + single-arg reply fallback when group.sendMsg is absent
  const replyArgs: unknown[][] = []
  const seen: string[] = []
  const isolatedHub = createGroupMessageObserverHub({
    hostBot: () => bot,
    segment: () => ({ reply: (id: unknown) => ({ type: 'reply', id }) }),
    onSticker: () => { throw new Error('sticker boom') },
    onCognition: () => { seen.push('cognition') },
    onAtMe: () => { seen.push('at_me') },
    onWebPreview: async input => {
      seen.push('web_preview')
      await input.replyText('ok')
    }
  })
  isolatedHub.attach()
  bot.emit('message.group', {
    post_type: 'message',
    message_type: 'group',
    group_id: 1,
    message_id: 99,
    message: [{ type: 'text', text: 'https://example.com/single-arg' }],
    reply: async (...args: unknown[]) => { replyArgs.push(args) }
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(seen, ['cognition', 'at_me', 'web_preview'])
  assert.deepEqual(replyArgs, [[[{ type: 'reply', id: 99 }, 'ok']]])
  isolatedHub.detach()
})

test('group message observer works with a TRSS-Yunzai-style Proxy Bot that throws on Symbol property access', () => {
  const emitter = new EventEmitter()
  const proxiedBot = new Proxy(emitter, {
    get (target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (value !== undefined) return value
      // Mirrors TRSS-Yunzai lib/bot.js:106 (`不存在 Bot.${prop}`)
      throw new TypeError(`Cannot convert a ${typeof prop} value to a string`)
    }
  })

  let hits = 0
  let hits2 = 0
  const hub1 = createGroupMessageObserverHub({
    hostBot: () => proxiedBot,
    segment: () => ({}),
    onSticker: () => { hits += 1 }
  })
  const hub2 = createGroupMessageObserverHub({
    hostBot: () => proxiedBot,
    segment: () => ({}),
    onSticker: () => { hits2 += 1 }
  })

  assert.equal(hub1.attach(), true)
  assert.equal(hub2.attach(), true)
  emitter.emit('message.group', { post_type: 'message', message_type: 'group', group_id: 1, message_id: 500 })
  assert.equal(hits, 0)
  assert.equal(hits2, 1)
  hub2.detach()
  assert.equal(emitter.listenerCount('message.group'), 0)
})

test('group message observer attaches, isolates, and detaches raw Bot.on(notice.group) listener', () => {
  const bot = new EventEmitter()
  const notices: unknown[] = []
  const hub = createGroupMessageObserverHub({
    hostBot: () => bot,
    segment: () => ({}),
    onGroupNotice: event => {
      if ((event as { boom?: boolean }).boom) throw new Error('notice boom')
      notices.push(event)
    }
  })

  assert.equal(hub.attach(), true)
  assert.equal(bot.listenerCount('notice.group'), 1)

  const sampleNotice = { notice_type: 'group_decrease', self_id: 1, group_id: 2, user_id: 3 }
  bot.emit('notice.group', { boom: true })
  bot.emit('notice.group', sampleNotice)
  assert.deepEqual(notices, [sampleNotice])

  hub.detach()
  assert.equal(bot.listenerCount('notice.group'), 0)
  bot.emit('notice.group', { notice_type: 'group_increase', self_id: 1, group_id: 2, user_id: 4 })
  assert.equal(notices.length, 1)
})
