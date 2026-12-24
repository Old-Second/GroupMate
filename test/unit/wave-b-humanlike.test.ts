import assert from 'node:assert/strict'
import test from 'node:test'
import type { AuthorizedToolContext } from '../../src/agent/tools/tool-context.js'
import { resolveQqFaceName } from '../../src/runtime/qq-face-table.js'
import { formatJsonCardSummary } from '../../src/runtime/json-card-parser.js'
import { MessageDebouncer } from '../../src/runtime/message-debounce.js'
import { splitNaturalBubbles, splitProactiveText } from '../../src/runtime/presentation/text-presentation.js'
import { createYunzaiPokeController } from '../../src/runtime/yunzai-poke-controller.js'
import { inspectImageDimensions, prepareBoundedImageDataUrl } from '../../src/runtime/image-dimensions.js'
import { createBilibiliVideoTool } from '../../src/tools/BilibiliVideoTool.js'
import { createReactMessageTool, resolveEmojiLikeId } from '../../src/tools/ReactMessageTool.js'
import { normalizeMessageContent } from '../../src/runtime/message-content.js'
import type { PolicyFetch } from '../../src/runtime/tools/policy-fetch.js'

const groupContext: AuthorizedToolContext = {
  runId: 'run-1',
  callId: 'call-1',
  snapshotId: 'snap-1',
  target: { kind: 'none' },
  facts: {
    botId: '10000',
    actor: { userId: '10001', role: 'member', isBotMaster: false },
    channel: { kind: 'group', botId: '10000', groupId: '20001' },
    scope: { kind: 'group', groupId: '20001' },
    actorGroupRole: 'member',
    botGroupRole: 'member',
    targetRole: 'none',
    targetExists: false,
    targetIsBotMaster: false
  },
  signal: new AbortController().signal
}

test('qq face table resolves classic and modern NTQQ IDs in message-content', () => {
  assert.equal(resolveQqFaceName(277), '旺柴')
  assert.equal(resolveQqFaceName('14'), '微笑')
  assert.equal(resolveQqFaceName(357), '裂开')
  assert.equal(resolveQqFaceName('invalid'), null)
  const normalized = normalizeMessageContent([{ type: 'face', id: 277 }])
  assert.equal(normalized.text, '[表情:旺柴]')
})

test('json card parser extracts readable share summary and drops unsafe URLs', () => {
  const card = JSON.stringify({
    app: 'com.tencent.structmsg',
    meta: {
      detail_1: {
        title: '哔哩哔哩',
        desc: '超赞的科普视频',
        qqdocurl: 'https://www.bilibili.com/video/BV1xx411c7mD'
      }
    }
  })
  const summary = formatJsonCardSummary(card)
  assert.match(summary ?? '', /超赞的科普视频/)
  assert.match(summary ?? '', /https:\/\/www\.bilibili\.com\/video\/BV1xx411c7mD/)
  const normalized = normalizeMessageContent([{ type: 'json', data: card }])
  assert.equal(normalized.text, summary)
  const unsafe = formatJsonCardSummary(JSON.stringify({ meta: { news: { title: 'x', jumpUrl: 'javascript:alert(1)' } } }))
  assert.equal(unsafe, '[分享卡片: x]')
})

test('MessageDebouncer merges rapid messages and discards earlier call cleanly', async () => {
  const debouncer = new MessageDebouncer({ windowMs: () => 40, maxMessages: 5 })
  // Production timers call unref() so idle buckets never hold exit; keep the Node 22 test loop alive until settled.
  const keepAlive = setTimeout(() => undefined, 2_000)
  try {
    const first = debouncer.enqueue('g1:u1', '在吗')
    const second = debouncer.enqueue('g1:u1', '帮我看个报错')
    const [r1, r2] = await Promise.all([first, second])
    assert.equal(r1.merged, true)
    assert.equal(r2.merged, false)
    assert.equal(r2.messageCount, 2)
    assert.equal(r2.prompt, '在吗\n帮我看个报错')
  } finally {
    clearTimeout(keepAlive)
    debouncer.close()
  }
})

test('MessageDebouncer.close cancels pending and future enqueues without flushing', async () => {
  const debouncer = new MessageDebouncer({ windowMs: () => 5_000, maxMessages: 5 })
  const keepAlive = setTimeout(() => undefined, 2_000)
  try {
    const pending = debouncer.enqueue('g1:u1', '待取消消息')
    debouncer.close()
    const result = await pending
    assert.deepEqual(result, { merged: true, cancelled: true, prompt: '', messageCount: 0 })
    const afterClose = await debouncer.enqueue('g1:u1', '关闭后消息')
    assert.deepEqual(afterClose, { merged: true, cancelled: true, prompt: '', messageCount: 0 })
  } finally {
    clearTimeout(keepAlive)
    debouncer.close()
  }
})

test('splitNaturalBubbles protects paired delimiters, code fences, lists, and URLs', () => {
  const withParens = '我觉得挺好的（真的不是在敷衍你。别怀疑我！）。那晚上吃什么？'
  const bubbles = splitNaturalBubbles(withParens, { maxParts: 3, maxTotalChars: 240 })
  assert.equal(bubbles.length, 2)
  assert.match(bubbles[0] ?? '', /真的不是在敷衍你。别怀疑我！/)
  assert.equal(bubbles[1], '那晚上吃什么？')

  const code = '先试试这个命令：\n```bash\npnpm test\n```\n跑完再看结果。'
  assert.equal(splitNaturalBubbles(code).length, 1)

  const list = '建议：\n- 第一点非常非常重要非常长\n- 第二点也挺重要'
  assert.equal(splitNaturalBubbles(list).length, 1)

  assert.equal(splitProactiveText('（括号里的。不拆）外面才拆。后面还有一句', 3).length, 2)
})

test('poke controller enforces target, mute, cooldown, and poke-back', async () => {
  const sent: string[] = []
  let poked = 0
  let clock = 100_000
  const controller = createYunzaiPokeController({
    policy: () => ({ enabled: true, cooldownSeconds: 30, pokeBackProbability: 100, assistantLabel: 'GroupMate' }),
    isMuted: async () => false,
    generateReply: async () => '别戳啦',
    random: () => 0.1,
    now: () => clock
  })
  const ev = {
    group_id: '20001',
    target_id: '10000',
    operator_id: '10001',
    self_id: '10000',
    sender: { nickname: 'Alice' },
    group: {
      sendMsg: async (msg: string) => { sent.push(msg) },
      pokeMember: async () => { poked += 1 }
    }
  }
  assert.equal(await controller.handlePoke({ ...ev, target_id: '99999' }), false)
  assert.equal(await controller.handlePoke(ev), true)
  assert.equal(await controller.handlePoke(ev), false) // cooldown
  clock += 31_000
  assert.equal(await controller.handlePoke(ev), true)
  assert.deepEqual(sent, ['别戳啦', '别戳啦'])
  assert.equal(poked, 2)
})

test('inspectImageDimensions parses PNG and GIF headers and rejects oversized static images', async () => {
  const png = Buffer.alloc(24)
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  png.writeUInt32BE(3000, 16)
  png.writeUInt32BE(1200, 20)
  assert.deepEqual(inspectImageDimensions(png), { format: 'png', width: 3000, height: 1200 })

  const tooWide = await prepareBoundedImageDataUrl(png, 'image/png', { maxDimension: 2048 })
  assert.deepEqual(tooWide, { ok: false, reason: 'too_wide_or_tall' })

  const resized = await prepareBoundedImageDataUrl(png, 'image/png', {
    maxDimension: 2048,
    resizeWithBrowser: async () => ({ bytes: Buffer.from('small'), mimeType: 'image/jpeg' })
  })
  assert.equal(resized.ok, true)
  if (resized.ok) assert.equal(resized.resized, true)

  const gif = Buffer.alloc(10)
  gif.write('GIF89a', 0, 'ascii')
  gif.writeUInt16LE(320, 6)
  gif.writeUInt16LE(240, 8)
  assert.deepEqual(inspectImageDimensions(gif), { format: 'gif', width: 320, height: 240 })
})

test('readBilibiliVideo fetches metadata, hot comments, and subtitles read-only', async () => {
  const pf = {
    request: async (req: { url: string }) => {
      if (req.url.includes('/x/web-interface/view')) {
        return {
          status: 200, statusText: 'OK', contentType: 'application/json', finalUrl: req.url,
          body: Buffer.from(JSON.stringify({
            code: 0,
            data: { bvid: 'BV1xx411c7mD', aid: 123, cid: 456, title: '测试视频', desc: '简介', duration: 125, owner: { name: 'UP主' }, stat: { view: 99, like: 10, coin: 2, favorite: 3, reply: 4 } }
          }))
        }
      }
      if (req.url.includes('/x/v2/reply/main')) {
        return {
          status: 200, statusText: 'OK', contentType: 'application/json', finalUrl: req.url,
          body: Buffer.from(JSON.stringify({
            code: 0,
            data: { replies: [{ member: { uname: '热评A' }, content: { message: '太强了' }, like: 88 }] }
          }))
        }
      }
      return {
        status: 200, statusText: 'OK', contentType: 'application/json', finalUrl: req.url,
        body: Buffer.from(JSON.stringify({
          code: 0,
          data: { subtitle: { subtitles: [{ lan_doc: '中文（自动生成）' }] } }
        }))
      }
    }
  } as unknown as PolicyFetch
  const tool = createBilibiliVideoTool({ policyFetch: pf })
  const res = await tool.execute({ urlOrBvid: 'https://www.bilibili.com/video/BV1xx411c7mD' }, groupContext)
  assert.equal(res.status, 'success')
  if (res.status === 'success' && res.content[0]?.type === 'text') {
    const parsed = JSON.parse(res.content[0].text)
    assert.equal(parsed.title, '测试视频')
    assert.equal(parsed.duration, '2:05')
    assert.equal(parsed.hotComments[0].text, '太强了')
    assert.deepEqual(parsed.subtitles, ['中文（自动生成）'])
  }
})

test('reactToMessage resolves emoji aliases and stays group-scoped', async () => {
  assert.equal(resolveEmojiLikeId('旺柴'), '277')
  assert.equal(resolveEmojiLikeId('bad'), null)
  const calls: Array<{ target: 'current' | 'quoted'; emojiId: string }> = []
  const tool = createReactMessageTool({
    react: async input => {
      calls.push({ target: input.target, emojiId: input.emojiId })
      return true
    }
  })
  const res = await tool.execute({ emoji: '旺柴', target: 'current' }, groupContext)
  assert.equal(res.status, 'success')
  assert.deepEqual(calls, [{ target: 'current', emojiId: '277' }])
})
