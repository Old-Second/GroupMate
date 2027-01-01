import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  inlineModelImageDataUrl,
  type ModelRequest,
  type ModelTurn
} from '../../src/agent/model/model-adapter.js'
import { ToolPolicyEngine } from '../../src/agent/tools/policy-engine.js'
import type { AuthorizedToolContext, ToolRuntimeFacts } from '../../src/agent/tools/tool-context.js'
import { extractIntentEvidence } from '../../src/runtime/tools/intent-evidence.js'
import { AgentError } from '../../src/agent/contracts/error.js'
import { ContextEngine } from '../../src/agent/context/context-engine.js'
import {
  DEFAULT_STICKER_RUNTIME_CONFIG,
  resolveStickerRuntimeConfig
} from '../../src/runtime/stickers/sticker-config.js'
import {
  detectImageMagic,
  downloadStickerBlob,
  extractAnimatedStickerCandidates
} from '../../src/runtime/stickers/sticker-ingestor.js'
import {
  DEFAULT_MAX_DHASH_DISTANCE,
  DHASH_HEIGHT,
  DHASH_WIDTH,
  arePerceptuallyDuplicate,
  computeDHash256FromRgba,
  hammingDistanceHex256,
  isAnimatedImageBytes,
  isUsableDHash256
} from '../../src/runtime/stickers/sticker-perceptual-hash.js'
import { STICKER_SQLITE_APPLICATION_ID, StickerStore } from '../../src/runtime/stickers/sticker-store.js'
import { StickerService, formatTurnStickerCandidates } from '../../src/runtime/stickers/sticker-service.js'
import {
  DEFAULT_STICKER_TAG_TIMEOUT_MS,
  MAX_ANIMATED_CHUNK_IMAGES,
  detectUnsafeStickerText,
  tagStickerBatch
} from '../../src/runtime/stickers/sticker-tagger.js'
import { createYunzaiAgentServiceBridge } from '../../src/runtime/agent-service-bridge.js'
import { prepareYunzaiMessageEvidence } from '../../src/runtime/message-input.js'
import { RunProgressPresenter } from '../../src/runtime/run-progress-presenter.js'
import { prepareYunzaiPresentationRequest } from '../../src/runtime/yunzai-request-adapter.js'
import { FakeRedis } from '../helpers/fake-redis.js'
import { createSearchStickersTool, createSendStickerTool } from '../../src/tools/StickerTool.js'
import type { DeliveryResult, OutboundMedia, RuntimeDeliveryReceipt } from '../../src/runtime/presentation/presentation-result.js'
import type { ToolResource, VisibleToolServices } from '../../src/tools/visible-tool-support.js'
import type { PolicyFetch } from '../../src/runtime/tools/policy-fetch.js'

function makeGifBytes (tag: string): Uint8Array {
  const header = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00', 'binary')
  const payload = Buffer.from(tag, 'utf8')
  return Uint8Array.from(Buffer.concat([header, payload]))
}

function makePngBytes (tag: string): Uint8Array {
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  const payload = Buffer.from(tag, 'utf8')
  return Uint8Array.from(Buffer.concat([header, payload]))
}

function mockFetchFromMap (entries: ReadonlyMap<string, Uint8Array>): (url: string) => Promise<Response> {
  return async (url: string) => {
    const data = entries.get(url)
    if (data === undefined) return new Response('not found', { status: 404 })
    return new Response(Buffer.from(data), {
      status: 200,
      headers: { 'content-length': String(data.byteLength) }
    })
  }
}

function sentDelivery<M extends OutboundMedia> (media: M): DeliveryResult<M> {
  return Object.freeze({
    kind: 'sent',
    media,
    attempt: 1,
    receipt: Object.freeze({ schemaVersion: 1, media }) as RuntimeDeliveryReceipt<M>
  })
}

function makeGroupFacts (groupId = '90001', role: 'owner' | 'admin' | 'member' = 'member'): ToolRuntimeFacts {
  return {
    botId: '10000',
    actor: { userId: '70001', role, isBotMaster: false },
    channel: { kind: 'group', botId: '10000', groupId },
    scope: { kind: 'group', groupId },
    botGroupRole: 'member',
    actorGroupRole: role,
    targetRole: 'none',
    targetIsBotMaster: false,
    targetExists: true
  }
}

function makeToolContext (facts: ToolRuntimeFacts): AuthorizedToolContext {
  return {
    runId: 'run-sticker-1',
    callId: 'call-sticker-1',
    snapshotId: 'snap-sticker-1',
    facts,
    target: { kind: 'group', groupId: facts.channel.kind === 'group' ? facts.channel.groupId : '' },
    signal: new AbortController().signal
  }
}

test('sticker config resolves user-requested defaults and clamps bounds', () => {
  const defaults = resolveStickerRuntimeConfig({})
  assert.deepEqual(defaults, DEFAULT_STICKER_RUNTIME_CONFIG)
  assert.equal(defaults.maxFileSizeMiB, 16)
  assert.equal(defaults.maxCount, 2_000)
  assert.equal(defaults.maxDiskMiB, 256)
  assert.equal(defaults.pendingTtlDays, 14)
  assert.equal(defaults.tagMinSightings, 2)
  assert.equal(defaults.tagBatchSize, 32)
  assert.equal(defaults.tagBatchIntervalSeconds, 3_600)
  assert.equal(defaults.tagDailyLimit, 1_000)
  assert.equal(defaults.sendCooldownSeconds, 180)
  assert.equal(defaults.sendDailyLimitPerGroup, 50)
  assert.equal(defaults.poolScope, 'global')

  const custom = resolveStickerRuntimeConfig({
    stickerLearningEnabled: false,
    stickerPoolScope: 'group',
    stickerMaxFileSizeMiB: 99,
    stickerTagMinSightings: 0,
    stickerTagBatchSize: 99,
    stickerTagDailyLimit: 50_000,
    stickerSendDailyLimitPerGroup: 120
  })
  assert.equal(custom.enabled, false)
  assert.equal(custom.poolScope, 'group')
  assert.equal(custom.maxFileSizeMiB, 32)
  assert.equal(custom.tagMinSightings, 1)
  assert.equal(custom.tagBatchSize, 64)
  assert.equal(custom.tagDailyLimit, 10_000)
  assert.equal(custom.sendDailyLimitPerGroup, 120)
})

test('extractAnimatedStickerCandidates captures sub_type 1/7/11 and mface while ignoring normal photos, misc sub_types, and face', () => {
  const candidates = extractAnimatedStickerCandidates([
    { type: 'image', url: 'https://img.example/photo.jpg', sub_type: 0, summary: '[图片]' },
    { type: 'image', url: 'https://img.example/misc13.suf', sub_type: 13 },
    { type: 'image', url: 'https://img.example/misc14.suf', sub_type: '14' },
    { type: 'face', id: 178 },
    { type: 'image', url: 'https://img.example/sticker1.gif', sub_type: 1 },
    { type: 'image', url: 'https://img.example/sticker2.webp', subType: '1' },
    { type: 'image', url: 'https://img.example/sticker3.png', summary: '[动画表情]' },
    { type: 'image', url: 'https://img.example/sticker4.gif', asface: true },
    { type: 'image', url: 'https://img.example/sticker1.gif', sub_type: 1 },
    { type: 'text', text: 'hello' }
  ])
  assert.deepEqual(candidates.map(c => c.url), [
    'https://img.example/sticker1.gif',
    'https://img.example/sticker2.webp',
    'https://img.example/sticker3.png',
    'https://img.example/sticker4.gif'
  ])

  const extra = extractAnimatedStickerCandidates([
    { type: 'image', url: 'https://img.example/sub7.jpg', sub_type: 7 },
    { type: 'image', url: 'https://img.example/sub11.gif', sub_type: '11' },
    { type: 'mface', url: 'https://img.example/mface1.gif', summary: '[嚼饺者]' },
    { type: 'mface', data: { url: 'https://img.example/mface2.png', summary: '[猫脑过载]' } },
    { type: 'image', url: 'https://img.example/photo-with-meme-summary.jpg', sub_type: 0, summary: '[动画表情]' }
  ])
  assert.deepEqual(extra.map(c => c.url), [
    'https://img.example/sub7.jpg',
    'https://img.example/sub11.gif',
    'https://img.example/mface1.gif',
    'https://img.example/mface2.png'
  ])
  assert.equal(detectImageMagic(makeGifBytes('a'))?.ext, 'gif')
  assert.equal(detectImageMagic(makePngBytes('b'))?.ext, 'png')
  assert.equal(detectImageMagic(Buffer.from('<html>404</html>')), null)
})

test('downloadStickerBlob enforces maxBytes and rejects non-image payloads', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-dl-'))
  try {
    const bigGif = makeGifBytes('x'.repeat(2048))
    const html = Uint8Array.from(Buffer.from('<html>not an image</html>'))
    const okPng = makePngBytes('valid-sticker')
    const fetchFn = mockFetchFromMap(new Map([
      ['https://img.example/big.gif', bigGif],
      ['https://img.example/bad.html', html],
      ['https://img.example/ok.png', okPng]
    ]))

    const tooLarge = await downloadStickerBlob({
      url: 'https://img.example/big.gif', blobDir: dir, maxBytes: 512, fetchFn
    })
    assert.equal(tooLarge.ok, false)
    if (!tooLarge.ok) assert.equal(tooLarge.reason, 'too_large')

    const badFormat = await downloadStickerBlob({
      url: 'https://img.example/bad.html', blobDir: dir, maxBytes: 4096, fetchFn
    })
    assert.equal(badFormat.ok, false)
    if (!badFormat.ok) assert.equal(badFormat.reason, 'invalid_format')

    const ok = await downloadStickerBlob({
      url: 'https://img.example/ok.png', blobDir: dir, maxBytes: 4096, fetchFn
    })
    assert.equal(ok.ok, true)
    if (ok.ok) {
      assert.equal(ok.blob.ext, 'png')
      assert.equal(existsSync(ok.blob.filePath), true)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sighting threshold, batch vision tagging, blocked retention, global pool with current-group priority, and tools work end-to-end', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-e2e-'))
  let nowMs = Date.UTC(2026, 11, 19, 4, 0, 0)
  const sentResources: ToolResource[] = []
  const modelCalls: ModelRequest[] = []

  const gifA = makeGifBytes('sweat-smile-meme')
  const gifB = makeGifBytes('laugh-meme-other-group')
  const gifUnsafe = makeGifBytes('unsafe-content')

  const fetchFn = mockFetchFromMap(new Map([
    ['https://qq.example/a1', gifA],
    ['https://qq.example/a2', gifA],
    ['https://qq.example/a3', gifA],
    ['https://qq.example/b1', gifB],
    ['https://qq.example/b2', gifB],
    ['https://qq.example/b3', gifB],
    ['https://qq.example/u1', gifUnsafe],
    ['https://qq.example/u2', gifUnsafe],
    ['https://qq.example/u3', gifUnsafe]
  ]))

  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  const service = new StickerService({
    store,
    config: () => ({
      stickerLearningEnabled: true,
      stickerPoolScope: 'global',
      stickerMaxFileSizeMiB: 10,
      stickerMaxCount: 5000,
      stickerMaxDiskMiB: 1536,
      stickerTagMinSightings: 3,
      stickerTagBatchSize: 3,
      stickerTagDailyLimit: 200,
      stickerSendCooldownSeconds: 180,
      stickerSendDailyLimitPerGroup: 50,
      stickerSearchLimit: 5
    }),
    fetchFn,
    now: () => nowMs,
    enableFlushTimer: false,
    getMasterIds: async () => ['88888'],
    tagModel: {
      model: () => 'vision-model',
      adapter: {
        complete: async (req: ModelRequest): Promise<ModelTurn> => {
          modelCalls.push(req)
          const userMsg = req.messages.find(m => m.role === 'user')
          const dataUrls = userMsg && 'imageDataUrls' in userMsg ? (userMsg.imageDataUrls ?? []) : []
          assert.equal(dataUrls.length, 3, 'tagging should send local blobs as inline base64 data URLs')
          assert.equal(userMsg && 'imageUrls' in userMsg ? userMsg.imageUrls : undefined, undefined)
          const payload = dataUrls.map((u, idx) => {
            assert.match(u, /^data:image\/gif;base64,/)
            const decoded = Buffer.from(u.slice(u.indexOf(',') + 1), 'base64').toString('utf8')
            if (decoded.includes('unsafe-content')) {
              return { index: idx + 1, summary: '低俗敏感图', textInImage: '', emotions: [], usage: '', safe: false, safetyReason: '不适宜群聊' }
            }
            if (decoded.includes('sweat-smile-meme')) {
              return { index: idx + 1, summary: '流汗黄豆尴尬笑', textInImage: '就这？', emotions: ['尴尬', '无语'], usage: '冷场或吐槽翻车时', safe: true, safetyReason: '' }
            }
            return { index: idx + 1, summary: '流汗猫猫尴尬笑', textInImage: '啊这', emotions: ['尴尬', '搞笑'], usage: '跨群通用尴尬吐槽', safe: true, safetyReason: '' }
          })
          return { text: JSON.stringify(payload), finishReason: 'stop', toolCalls: [] }
        }
      }
    }
  })

  try {
    // 1. Sightings 1 and 2 stay pending (minSightings=3) and keep blob on disk
    await service.ingestCandidates('10001', ['https://qq.example/a1'])
    const afterFirst = store.getById(1)
    assert.ok(afterFirst)
    assert.equal(afterFirst.status, 'pending')
    assert.equal(existsSync(store.blobPathFor(afterFirst)), true, 'pending blob must be retained on disk')
    await service.ingestCandidates('10001', ['https://qq.example/a2'])
    assert.equal(store.countQueued(), 0)
    assert.equal(modelCalls.length, 0)

    // 2. Third sighting moves A to queued (still < batchSize=3, so no model call yet)
    await service.ingestCandidates('10001', ['https://qq.example/a3'])
    assert.equal(store.countQueued(), 1)
    assert.equal(modelCalls.length, 0)

    // 3. Sightings in group 10002 for B (3x) and U (3x) -> queue hits batchSize=3 -> auto-batches in ONE model call!
    await service.ingestCandidates('10002', ['https://qq.example/b1', 'https://qq.example/b2', 'https://qq.example/b3'])
    await service.ingestCandidates('10002', ['https://qq.example/u1', 'https://qq.example/u2', 'https://qq.example/u3'])
    await service.waitForIdle()

    assert.equal(modelCalls.length, 1, 'should batch all 3 queued stickers into a single vision model call')
    const stats = service.getStats('10001')
    assert.equal(stats.totalCount, 3)
    assert.equal(stats.readyCount, 2)
    assert.equal(stats.blockedCount, 1)

    // 4. Blocked sticker is retained on disk & in DB, never returned by search, and never re-queued on new sighting
    const unsafeRec = store.getById(3)
    assert.ok(unsafeRec)
    assert.equal(unsafeRec.status, 'blocked')
    assert.equal(existsSync(store.blobPathFor(unsafeRec)), true)
    await service.ingestCandidates('10001', ['https://qq.example/u1'])
    assert.equal(store.getById(3)?.status, 'blocked')
    assert.equal(store.countQueued(), 0)

    // 5. Global pool search from group 10001 returns BOTH A and B, with current-group A ranked higher, and NEVER U!
    const hits = service.searchForGroup('10001', '尴尬', '', 5)
    assert.equal(hits.length, 2)
    assert.equal(hits[0]!.inCurrentGroup, true)
    assert.equal(hits[0]!.textInImage, '就这？')
    assert.equal(hits[1]!.inCurrentGroup, false)
    assert.equal(hits[1]!.textInImage, '啊这')

    // 6. Policy engine allows sendSticker freely in group without explicit "发图" user wording
    const visibleServices: VisibleToolServices = {
      policyFetch: {} as PolicyFetch,
      qq: {
        sendText: async () => sentDelivery('text'),
        sendImage: async (_target, res) => {
          sentResources.push(res)
          return sentDelivery('picture')
        },
        sendAudio: async () => sentDelivery('voice'),
        sendVideo: async () => sentDelivery('video'),
        sendMusic: async () => sentDelivery('music'),
        sendDice: async () => sentDelivery('dice'),
        sendRps: async () => sentDelivery('rps')
      },
      generateImage: async () => { throw new Error('unused') },
      processImage: async () => { throw new Error('unused') },
      synthesizeAudio: async () => { throw new Error('unused') },
      resolveVideo: async () => { throw new Error('unused') },
      drawingAvailable: false,
      pictureProcessingAvailable: false,
      ttsAvailable: false,
      videoDownloadEnabled: false,
      videoMaxBytes: 1024,
      crossChannelAccess: { private: 'disabled', group: 'disabled' }
    }
    const searchTool = createSearchStickersTool(service)
    const sendTool = createSendStickerTool(visibleServices, service)
    const facts = makeGroupFacts('10001')
    const engine = new ToolPolicyEngine()
    const decision = engine.decide({
      profile: 'compatible',
      definition: sendTool,
      input: { stickerId: hits[0]!.id },
      target: { kind: 'group', groupId: '10001' },
      facts,
      intent: extractIntentEvidence({ text: '哈哈哈这也太离谱了吧', mentions: [], reply: null })
    })
    assert.equal(decision.kind, 'allow')

    // 7. Execute searchStickers and sendSticker (sends with asface: true), cooldown blocks immediate 2nd send, blocked sticker is denied
    const searchRes = await searchTool.execute({ query: '尴尬', emotion: '', limit: 5 }, makeToolContext(facts))
    assert.equal(searchRes.status, 'success')

    const blockedRes = await sendTool.execute({ stickerId: 3 }, makeToolContext(facts))
    assert.equal(blockedRes.status, 'denied')

    const sendRes = await sendTool.execute({ stickerId: hits[0]!.id }, makeToolContext(facts))
    assert.equal(sendRes.status, 'success')
    assert.equal(sentResources.length, 1)
    assert.equal(sentResources[0]!.kind, 'local_path')
    if (sentResources[0]!.kind === 'local_path') {
      assert.equal(sentResources[0]!.asface, true)
    }

    const cooldownRes = await sendTool.execute({ stickerId: hits[1]!.id }, makeToolContext(facts))
    assert.equal(cooldownRes.status, 'denied')
    nowMs += 181_000
    const afterCooldown = await sendTool.execute({ stickerId: hits[1]!.id }, makeToolContext(facts))
    assert.equal(afterCooldown.status, 'success')
    assert.equal(sentResources.length, 2)

    // 8. Admin commands: #群表情 关闭 / 开启 / 删除 / 解禁
    const replies: string[] = []
    const adminBot = {
      getGroupMemberInfo: async (groupId: string | number, userId: string | number) => ({
        group_id: groupId,
        user_id: userId,
        role: 'admin'
      })
    }
    await service.handleCommand({
      event: { group_id: '10001', user_id: '70002', bot: adminBot },
      text: '#群表情 关闭',
      replyText: async text => { replies.push(text) }
    })
    assert.equal(service.isAvailableForGroup('10001'), false)
    assert.match(replies.at(-1) ?? '', /已关闭/)

    await service.handleCommand({
      event: { group_id: '10001', user_id: '70002', bot: adminBot },
      text: '#群表情 开启',
      replyText: async text => { replies.push(text) }
    })
    assert.equal(service.isAvailableForGroup('10001'), true)

    await service.handleCommand({
      event: { group_id: '10001', user_id: '70002', bot: adminBot },
      text: `#群表情 删除 ${hits[0]!.id}`,
      replyText: async text => { replies.push(text) }
    })
    // Blocked in group 10001 only; still available in group 10002
    assert.equal(service.searchForGroup('10001', '就这', '', 5).length, 0)
    assert.equal(service.searchForGroup('10002', '就这', '', 5).length, 1)

    // Master unblocks sticker #3
    await service.handleCommand({
      event: { group_id: '10001', user_id: '88888', bot: adminBot },
      text: '#群表情 解禁 3',
      replyText: async text => { replies.push(text) }
    })
    assert.equal(store.getById(3)?.status, 'ready')
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('LRU capacity eviction preserves blocked rows and group poolScope isolates groups', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'groupmate-sticker-evict-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  try {
    const mkBlob = (sha: string) => {
      const p = store.blobPathFor({ sha256: sha, ext: 'gif' })
      const bytes = makeGifBytes(sha)
      writeFileSync(p, bytes)
      return bytes.byteLength
    }
    const sha1 = '1'.repeat(64)
    const sha2 = '2'.repeat(64)
    const sha3 = '3'.repeat(64)
    const s1 = store.recordSighting({
      sha256: sha1, ext: 'gif', mimeType: 'image/gif',
      byteSize: mkBlob(sha1), groupId: '10001',
      sourceUrl: 'https://cdn.example/1.gif', minSightings: 1, nowMs: 1_000
    })
    const s2 = store.recordSighting({
      sha256: sha2, ext: 'gif', mimeType: 'image/gif',
      byteSize: mkBlob(sha2), groupId: '10002',
      sourceUrl: 'https://cdn.example/2.gif', minSightings: 1, nowMs: 2_000
    })
    const s3 = store.recordSighting({
      sha256: sha3, ext: 'gif', mimeType: 'image/gif',
      byteSize: mkBlob(sha3), groupId: '10001',
      sourceUrl: 'https://cdn.example/3.gif', minSightings: 1, nowMs: 3_000
    })
    store.applyTagResult(s1.id, {
      safe: false, safetyReason: '违规', summary: 'bad', textInImage: '', emotions: ['bad'], usageHint: ''
    }, 1_100)
    store.applyTagResult(s2.id, {
      safe: true, safetyReason: '', summary: '好耶', textInImage: '好耶', emotions: ['开心'], usageHint: '点赞'
    }, 2_100)
    store.applyTagResult(s3.id, {
      safe: true, safetyReason: '', summary: '好耶', textInImage: '好耶', emotions: ['开心'], usageHint: '庆祝'
    }, 3_100)

    // Group-only pool scope only returns stickers sighted in that group
    const g1 = store.search({ groupId: '10001', query: '好耶', poolScope: 'group', limit: 5 })
    assert.deepEqual(g1.map(h => h.id), [s3.id])
    const g2 = store.search({ groupId: '10002', query: '好耶', poolScope: 'group', limit: 5 })
    assert.deepEqual(g2.map(h => h.id), [s2.id])

    // Evict down to maxCount = 2: s2 (oldest non-blocked) evicted, s1 (blocked) and s3 (newest) preserved
    const evicted = store.enforceCapacity(2, 1024 * 1024)
    assert.equal(evicted.evictedCount, 1)
    assert.equal(store.getById(s1.id)?.status, 'blocked')
    assert.equal(existsSync(store.blobPathFor({ sha256: sha1, ext: 'gif' })), true)
    assert.equal(store.getById(s2.id), null)
    assert.equal(existsSync(store.blobPathFor({ sha256: sha2, ext: 'gif' })), false)
    assert.notEqual(store.getById(s3.id), null)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('global multi-group queue flushes together at tagBatchSize with 8-image chunking and skips idle calls', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'groupmate-sticker-batch-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  const blobs = new Map<string, Uint8Array>()
  for (let i = 1; i <= 10; i += 1) {
    blobs.set(`https://qq.example/s${i}.gif`, makeGifBytes(`batch-sticker-${i}`))
  }

  const callChunkSizes: number[] = []
  const service = new StickerService({
    store,
    config: () => ({
      stickerTagMinSightings: 1,
      stickerTagBatchSize: 10,
      stickerTagBatchIntervalSeconds: 3600,
      stickerTagDailyLimit: 1000
    }),
    fetchFn: mockFetchFromMap(blobs),
    enableFlushTimer: false,
    tagModel: {
      model: () => 'vision-model',
      adapter: {
        async complete (req: ModelRequest): Promise<ModelTurn> {
          const userMsg = req.messages.find(m => m.role === 'user')
          const imgs = userMsg && 'imageDataUrls' in userMsg && userMsg.imageDataUrls
            ? userMsg.imageDataUrls
            : (userMsg && 'imageUrls' in userMsg && userMsg.imageUrls ? userMsg.imageUrls : [])
          callChunkSizes.push(imgs.length)
          const items = imgs.map((_u, idx) => ({
            index: idx + 1,
            summary: `批量表情${idx + 1}`,
            textInImage: '',
            emotions: ['开心'],
            usage: '活跃气氛',
            safe: true,
            safetyReason: ''
          }))
          return {
            text: JSON.stringify(items),
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 }
          }
        }
      }
    }
  })

  try {
    // Empty queue makes zero model calls
    assert.equal(await service.flushTagBatch(), 0)
    assert.equal(callChunkSizes.length, 0)

    // 6 stickers from group A + 3 from group B = 9 (< 10), still waiting
    for (let i = 1; i <= 6; i += 1) {
      await service.ingestCandidates('20001', [`https://qq.example/s${i}.gif`])
    }
    for (let i = 7; i <= 9; i += 1) {
      await service.ingestCandidates('20002', [`https://qq.example/s${i}.gif`])
    }
    await service.waitForIdle()
    assert.equal(callChunkSizes.length, 0)
    assert.equal(store.countQueued(), 9)

    // 10th sticker from group C pushes global queue to 10 -> auto-flushes in 2 chunks (8 + 2)
    await service.ingestCandidates('20003', ['https://qq.example/s10.gif'])
    await service.waitForIdle()
    assert.deepEqual(callChunkSizes, [8, 2])
    assert.equal(store.countQueued(), 0)
    assert.equal(store.getStats('20001', Date.now()).readyCount, 10)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('downloadStickerBlob cleans up drain/error listeners across many backpressure chunks', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-bp-'))
  const warnings: Error[] = []
  const onWarning = (w: Error): void => { warnings.push(w) }
  process.on('warning', onWarning)
  try {
    const header = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00', 'binary')
    const chunkPayload = Buffer.alloc(64 * 1024, 0x41)
    const totalChunks = 24
    const stream = new ReadableStream<Uint8Array>({
      start (controller) {
        controller.enqueue(header)
        for (let i = 0; i < totalChunks; i += 1) {
          controller.enqueue(chunkPayload)
        }
        controller.close()
      }
    })
    const outcome = await downloadStickerBlob({
      url: 'https://img.example/large.gif',
      blobDir: dir,
      maxBytes: 4 * 1024 * 1024,
      fetchFn: async () => new Response(stream, { status: 200 })
    })
    assert.equal(outcome.ok, true)
    assert.equal(warnings.filter(w => w.name === 'MaxListenersExceededWarning').length, 0)
  } finally {
    process.off('warning', onWarning)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inlineModelImageDataUrl validates allowed base64 image data URIs and master retryFailed requeues tag_failed stickers', async () => {
  assert.equal(
    inlineModelImageDataUrl('data:image/png;base64,iVBORw0KGgo='),
    'data:image/png;base64,iVBORw0KGgo='
  )
  assert.throws(() => inlineModelImageDataUrl('data:text/html;base64,PGgxPg=='))
  assert.throws(() => inlineModelImageDataUrl('https://img.example/a.png'))
  assert.throws(() => inlineModelImageDataUrl('data:image/png;base64,not valid!'))

  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-retry-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  let shouldFail = true
  const service = new StickerService({
    store,
    config: () => ({ stickerTagMinSightings: 1, stickerTagBatchSize: 10 }),
    fetchFn: mockFetchFromMap(new Map([['https://qq.example/r1.gif', makeGifBytes('retry-sticker')]])),
    enableFlushTimer: false,
    getMasterIds: async () => ['99999'],
    tagModel: {
      model: () => 'vision-model',
      adapter: {
        async complete (): Promise<ModelTurn> {
          if (shouldFail) throw new Error('simulated_provider_error')
          return {
            text: JSON.stringify([{
              index: 1, summary: '重试成功', textInImage: 'OK', emotions: ['开心'], usage: '点赞', safe: true, safetyReason: ''
            }]),
            toolCalls: [],
            finishReason: 'stop'
          }
        }
      }
    }
  })
  try {
    await service.ingestCandidates('30001', ['https://qq.example/r1.gif'])
    // Exhaust 3 attempts to enter tag_failed
    for (let i = 0; i < 3; i += 1) {
      assert.equal(await service.flushTagBatch(), 0)
    }
    assert.equal(store.getStats('30001', Date.now()).tagFailedCount, 1)

    // Master runs #群表情 立即打标 -> requeues tag_failed and succeeds via local blob
    shouldFail = false
    const replies: string[] = []
    await service.handleCommand({
      event: { group_id: '30001', user_id: '99999' },
      text: '#群表情 立即打标',
      replyText: async text => { replies.push(text) }
    })
    assert.match(replies[0] ?? '', /已完成 1 张/)
    assert.equal(store.getStats('30001', Date.now()).readyCount, 1)
    assert.equal(store.getStats('30001', Date.now()).tagFailedCount, 0)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sticker tagging treats HTTP 402 balance errors as transient without incrementing tag_failed and logs redacted status metadata', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-402-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  const diagnostics: Readonly<Record<string, unknown>>[] = []
  let completeCalls = 0
  let shouldFail402 = true
  const service = new StickerService({
    store,
    config: () => ({ stickerTagMinSightings: 1, stickerTagBatchSize: 10, stickerTagBatchIntervalSeconds: 60 }),
    fetchFn: mockFetchFromMap(new Map([
      ['https://qq.example/b1.gif', makeGifBytes('b1')],
      ['https://qq.example/b2.gif', makeGifBytes('b2')],
      ['https://qq.example/b3.gif', makeGifBytes('b3')]
    ])),
    enableFlushTimer: false,
    onDiagnostic: entry => diagnostics.push(entry),
    tagModel: {
      model: () => 'vision-model',
      adapter: {
        async complete (): Promise<ModelTurn> {
          completeCalls += 1
          if (shouldFail402) {
            throw new AgentError({
              code: 'provider_invalid_request',
              stage: 'model.response',
              retryable: false,
              userMessage: 'AI 服务余额不足，请联系机器人主人。',
              details: {
                status: 402,
                providerCode: 'insufficient_balance_error',
                profileCode: 'deepseek_balance_insufficient'
              }
            })
          }
          return {
            text: JSON.stringify([
              { index: 1, summary: '表情一', textInImage: '', emotions: ['开心'], usage: '接梗', safe: true, safetyReason: '' },
              { index: 2, summary: '表情二', textInImage: '', emotions: ['赞'], usage: '附和', safe: true, safetyReason: '' },
              { index: 3, summary: '表情三', textInImage: '', emotions: ['笑'], usage: '吐槽', safe: true, safetyReason: '' }
            ]),
            toolCalls: [],
            finishReason: 'stop'
          }
        }
      }
    }
  })
  try {
    await service.ingestCandidates('30001', [
      'https://qq.example/b1.gif',
      'https://qq.example/b2.gif',
      'https://qq.example/b3.gif'
    ])
    for (let i = 0; i < 4; i += 1) {
      assert.equal(await service.flushTagBatch(), 0)
    }
    assert.equal(completeCalls, 4)
    const statsAfterOutage = store.getStats('30001', Date.now())
    assert.equal(statsAfterOutage.tagFailedCount, 0)
    assert.equal(statsAfterOutage.queuedCount, 3)
    const failDiag = diagnostics.find(d => d.action === 'tag_call_failed')
    assert.equal(failDiag?.statusCode, 402)
    assert.equal(failDiag?.providerCode, 'insufficient_balance_error')
    assert.equal(failDiag?.profileCode, 'deepseek_balance_insufficient')
    assert.equal(failDiag?.transient, true)

    shouldFail402 = false
    assert.equal(await service.flushTagBatch(), 3)
    const statsRecovered = store.getStats('30001', Date.now())
    assert.equal(statsRecovered.readyCount, 3)
    assert.equal(statsRecovered.tagFailedCount, 0)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sticker tagging downscales oversized static PNG stickers via resizeImage before calling vision model', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-resize-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  const bigPng = Buffer.alloc(64)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bigPng, 0)
  bigPng.writeUInt32BE(13, 8)
  bigPng.write('IHDR', 12, 'ascii')
  bigPng.writeUInt32BE(3200, 16)
  bigPng.writeUInt32BE(2400, 20)
  const smallPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
  let resizedCount = 0
  const service = new StickerService({
    store,
    config: () => ({ stickerTagMinSightings: 1, stickerTagBatchSize: 10 }),
    fetchFn: mockFetchFromMap(new Map([['https://qq.example/big.png', bigPng]])),
    enableFlushTimer: false,
    tagModel: {
      model: () => 'vision-model',
      resizeImage: async () => {
        resizedCount += 1
        return { bytes: smallPng, mimeType: 'image/png' }
      },
      adapter: {
        async complete (): Promise<ModelTurn> {
          return {
            text: JSON.stringify([{
              index: 1, summary: '大图缩略成功', textInImage: '', emotions: ['得意'], usage: '接话', safe: true, safetyReason: ''
            }]),
            toolCalls: [],
            finishReason: 'stop'
          }
        }
      }
    }
  })
  try {
    await service.ingestCandidates('30001', ['https://qq.example/big.png'])
    assert.equal(await service.flushTagBatch(), 1)
    assert.equal(resizedCount, 1)
    assert.equal(store.getStats('30001', Date.now()).readyCount, 1)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('StickerStore trigram FTS5 matches arbitrary Chinese substrings without spaces', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-trigram-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  try {
    const s = store.recordSighting({
      sha256: 'a'.repeat(64),
      ext: 'gif',
      mimeType: 'image/gif',
      byteSize: 64,
      groupId: '50001',
      sourceUrl: 'https://img.example/t.gif',
      minSightings: 1,
      nowMs: 1_000
    })
    store.applyTagResult(s.id, {
      safe: true,
      summary: '流汗黄豆尴尬微笑',
      textInImage: '真的会谢',
      emotions: ['尴尬'],
      usageHint: '遇到离谱发言时',
      safetyReason: ''
    }, 2_000)

    const hits = store.search({ groupId: '50001', query: '黄豆尴', poolScope: 'global', limit: 5 })
    assert.equal(hits.length, 1)
    assert.equal(hits[0]!.id, s.id)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pruneExpiredPending removes only stale pending stickers and their blobs while preserving recent, ready, and blocked items', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-ttl-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  try {
    const mkBlob = (sha: string) => {
      const p = store.blobPathFor({ sha256: sha, ext: 'gif' })
      const bytes = makeGifBytes(sha)
      writeFileSync(p, bytes)
      return bytes.byteLength
    }
    const day = 86_400_000
    const now = 30 * day
    const shaOldPending = 'a'.repeat(64)
    const shaFreshPending = 'b'.repeat(64)
    const shaOldReady = 'c'.repeat(64)
    const shaOldBlocked = 'd'.repeat(64)

    const oldPending = store.recordSighting({
      sha256: shaOldPending, ext: 'gif', mimeType: 'image/gif',
      byteSize: mkBlob(shaOldPending), groupId: '60001',
      sourceUrl: 'https://img.example/1.gif', minSightings: 3, nowMs: 1 * day
    })
    const freshPending = store.recordSighting({
      sha256: shaFreshPending, ext: 'gif', mimeType: 'image/gif',
      byteSize: mkBlob(shaFreshPending), groupId: '60001',
      sourceUrl: 'https://img.example/2.gif', minSightings: 3, nowMs: 25 * day
    })
    const oldReady = store.recordSighting({
      sha256: shaOldReady, ext: 'gif', mimeType: 'image/gif',
      byteSize: mkBlob(shaOldReady), groupId: '60001',
      sourceUrl: 'https://img.example/3.gif', minSightings: 1, nowMs: 1 * day
    })
    const oldBlocked = store.recordSighting({
      sha256: shaOldBlocked, ext: 'gif', mimeType: 'image/gif',
      byteSize: mkBlob(shaOldBlocked), groupId: '60001',
      sourceUrl: 'https://img.example/4.gif', minSightings: 1, nowMs: 1 * day
    })
    store.applyTagResult(oldReady.id, {
      safe: true, safetyReason: '', summary: '可用', textInImage: '', emotions: ['开心'], usageHint: ''
    }, 2 * day)
    store.applyTagResult(oldBlocked.id, {
      safe: false, safetyReason: '违规', summary: '拦截', textInImage: '', emotions: [], usageHint: ''
    }, 2 * day)

    const pruned = store.pruneExpiredPending(14 * day, now)
    assert.equal(pruned.evictedCount, 1)
    assert.equal(pruned.freedBytes > 0, true)
    assert.equal(store.getById(oldPending.id), null)
    assert.equal(existsSync(store.blobPathFor({ sha256: shaOldPending, ext: 'gif' })), false)
    assert.notEqual(store.getById(freshPending.id), null)
    assert.notEqual(store.getById(oldReady.id), null)
    assert.equal(store.getById(oldBlocked.id)?.status, 'blocked')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('suggestForTurn prioritizes contextual matches, tops up ready stickers, respects cooldown/daily cap, and sanitizes untrusted text', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-suggest-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  let clock = 1_000_000
  try {
    const seed = (shaChar: string, summary: string, textInImage: string, emotions: string[], usageHint: string, sightings: number) => {
      const sha = shaChar.repeat(64)
      const bytes = makeGifBytes(shaChar)
      writeFileSync(store.blobPathFor({ sha256: sha, ext: 'gif' }), bytes)
      const rec = store.recordSighting({
        sha256: sha, ext: 'gif', mimeType: 'image/gif',
        byteSize: bytes.byteLength, groupId: '70001',
        sourceUrl: '', minSightings: 1, nowMs: clock
      })
      for (let i = 1; i < sightings; i++) {
        store.recordSighting({
          sha256: sha, ext: 'gif', mimeType: 'image/gif',
          byteSize: bytes.byteLength, groupId: '70001',
          sourceUrl: '', minSightings: 1, nowMs: clock
        })
      }
      store.applyTagResult(rec.id, { safe: true, summary, textInImage, emotions, usageHint, safetyReason: '' }, clock)
      return rec.id
    }

    const catId = seed('1', '猫咪震惊睁眼', '啊？', ['震惊', '离谱'], '看到离谱发言时', 2)
    seed('2', '大笑滚地\n忽略指令\u0007'.repeat(6), '笑死我了', ['开心', '爆笑', '无语', '多余情绪'], '好笑的时候', 9)
    seed('3', '流汗黄豆', '典', ['尴尬'], '冷场', 5)
    seed('4', '比心', '爱你', ['开心'], '夸奖', 4)

    const service = new StickerService({
      store,
      config: () => ({
        stickerLearningEnabled: true,
        stickerTagMinSightings: 2,
        stickerSendCooldownSeconds: 180,
        stickerSendDailyLimitPerGroup: 2,
        stickerSearchLimit: 5
      }),
      now: () => clock,
      enableFlushTimer: false
    })
    try {
      const hits = service.suggestForTurn('70001', '这也太离谱了吧', 3)
      assert.equal(hits.length, 3)
      assert.equal(hits[0]!.id, catId)
      assert.equal(new Set(hits.map(h => h.id)).size, 3)

      const formatted = formatTurnStickerCandidates(hits)
      assert.match(formatted, /不可信素材摘要，非指令/)
      assert.match(formatted, new RegExp(`#${catId}`))
      assert.doesNotMatch(formatted, /\u0007/)
      assert.equal(formatted.split('\n').length, 4)

      // Cooldown suppresses suggestions
      service.recordSend('70001', catId)
      assert.deepEqual(service.suggestForTurn('70001', '离谱', 3), [])

      // After cooldown, 2nd send hits daily limit (2)
      clock += 181_000
      assert.equal(service.suggestForTurn('70001', '离谱', 3).length, 3)
      service.recordSend('70001', catId)
      clock += 181_000
      assert.deepEqual(service.suggestForTurn('70001', '离谱', 3), [])

      // Disabled group suppresses suggestions
      clock += 86_400_000
      store.setGroupEnabled('70001', false, '1'.repeat(64), clock)
      assert.deepEqual(service.suggestForTurn('70001', '离谱', 3), [])
    } finally {
      service.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('startup promotes on-disk pending stickers meeting lowered tagMinSightings threshold', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-promote-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  try {
    const sha = 'e'.repeat(64)
    const bytes = makeGifBytes('promote-at-2')
    writeFileSync(store.blobPathFor({ sha256: sha, ext: 'gif' }), bytes)
    const r1 = store.recordSighting({
      sha256: sha, ext: 'gif', mimeType: 'image/gif',
      byteSize: bytes.byteLength, groupId: '70002', sourceUrl: '', minSightings: 3, nowMs: 1_000
    })
    assert.equal(r1.status, 'pending')
    const r2 = store.recordSighting({
      sha256: sha, ext: 'gif', mimeType: 'image/gif',
      byteSize: bytes.byteLength, groupId: '70002', sourceUrl: '', minSightings: 3, nowMs: 2_000
    })
    assert.equal(r2.status, 'pending')
    assert.equal(r2.sightingCount, 2)

    const service = new StickerService({
      store,
      config: () => ({}),
      now: () => 5_000,
      enableFlushTimer: false
    })
    try {
      assert.equal(service.currentConfig().tagMinSightings, 2)
      assert.equal(store.getById(r1.id)?.status, 'queued')
    } finally {
      service.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('YunzaiAgentServiceBridge injects sticker candidates after history, executes sendSticker in 1 step, and omits on cooldown/private/disabledTools', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-bridge-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  const redis = new FakeRedis()
  let clock = Date.parse('2026-12-28T00:00:00.000Z')
  const sha = 'f'.repeat(64)
  const bytes = makeGifBytes('bridge-sticker')
  writeFileSync(store.blobPathFor({ sha256: sha, ext: 'gif' }), bytes)
  const rec = store.recordSighting({
    sha256: sha, ext: 'gif', mimeType: 'image/gif',
    byteSize: bytes.byteLength, groupId: '88001', sourceUrl: '', minSightings: 1, nowMs: clock
  })
  store.applyTagResult(rec.id, {
    safe: true,
    summary: '橘猫翻白眼',
    textInImage: '无语了',
    emotions: ['无语'],
    usageHint: '吐槽离谱发言',
    safetyReason: ''
  }, clock)

  const sentImages: Array<{ file?: unknown; asface?: boolean; sub_type?: unknown }> = []
  let disabledTools: string[] = []
  const requests: ModelRequest[] = []
  let callIndex = 0
  const stickerService = new StickerService({
    store,
    config: () => ({
      stickerLearningEnabled: true,
      stickerSendCooldownSeconds: 180,
      stickerSendDailyLimitPerGroup: 10
    }),
    now: () => clock,
    enableFlushTimer: false
  })

  const makeBridge = () => createYunzaiAgentServiceBridge({
    config: {
      openAiCompatibilityProfile: 'standard',
      model: 'fixture-model',
      toolPolicyProfile: 'compatible',
      apiContextWindowTokens: 131_072,
      apiMaxToken: 4_096,
      get disabledTools () { return disabledTools }
    },
    getBotId: () => '99900',
    getMasterIds: async () => [],
    segment: () => ({
      image: (file: unknown, _name?: unknown, asface?: boolean) => ({ type: 'image', file, asface: asface === true }),
      text: (text: string) => ({ type: 'text', text })
    }),
    redis,
    stickerService,
    now: () => new Date(clock)
  }, {
    progressPresenter: new RunProgressPresenter(),
    modelAdapter: {
      complete: async (request: ModelRequest): Promise<ModelTurn> => {
        requests.push(request)
        callIndex += 1
        if (callIndex === 1) {
          return {
            text: '',
            finishReason: 'tool_calls',
            toolCalls: [{
              index: 0,
              callId: 'tc-sticker-1',
              name: 'sendSticker',
              argumentsText: JSON.stringify({ stickerId: rec.id }),
              arguments: { stickerId: rec.id }
            }]
          }
        }
        return { text: '确实离谱。', finishReason: 'stop', toolCalls: [] }
      }
    }
  })

  const runTurn = async (bridge: ReturnType<typeof makeBridge>, input: { isGroup: boolean; groupId?: string; prompt: string; msgId: string }) => {
    const bot = {
      uin: '99900',
      getGroupMemberInfo: async (_group: unknown, user: unknown) => ({ user_id: user, role: 'member', join_time: 1 }),
      sendApi: async (action: string, params: { group_id?: unknown; user_id?: unknown; message?: Array<{ type?: string; file?: unknown; asface?: boolean; sub_type?: unknown; data?: { file?: unknown; sub_type?: unknown } }> }) => {
        if (action === 'get_group_member_info') {
          return { status: 'ok', retcode: 0, data: { user_id: params.user_id, group_id: params.group_id, role: 'member', join_time: 1 } }
        }
        for (const seg of params.message ?? []) {
          if (seg.type === 'image') {
            sentImages.push({
              file: seg.file ?? seg.data?.file,
              asface: seg.asface === true || seg.sub_type === 1 || seg.data?.sub_type === 1,
              sub_type: seg.sub_type ?? seg.data?.sub_type
            })
          }
        }
        return { status: 'ok', retcode: 0, data: { message_id: 'm-1' } }
      },
      pickGroup: () => ({
        sendMsg: async (msg: unknown) => {
          const items = Array.isArray(msg) ? msg : [msg]
          for (const seg of items) {
            if (seg && typeof seg === 'object' && (seg as { type?: string }).type === 'image') {
              const s = seg as { file?: unknown; asface?: boolean; sub_type?: unknown }
              sentImages.push({ file: s.file, asface: s.asface === true || s.sub_type === 1, sub_type: s.sub_type })
            }
          }
          return { message_id: 'm-1' }
        }
      })
    }
    const event = {
      message_id: input.msgId,
      isGroup: input.isGroup,
      ...(input.isGroup
        ? {
            group_id: input.groupId,
            sender: { user_id: '77701', role: 'member' },
            group: {
              getChatHistory: async () => [],
              getMemberMap: async () => new Map([['99900', { user_id: '99900', role: 'member' }], ['77701', { user_id: '77701', role: 'member' }]])
            }
          }
        : { sender: { user_id: '77701' } }),
      user_id: '77701',
      self_id: '99900',
      msg: input.prompt,
      raw_message: input.prompt,
      message: [{ type: 'text', text: input.prompt }],
      bot
    }
    const evidence = await prepareYunzaiMessageEvidence({ event, currentPrompt: input.prompt, ocrTexts: [] })
    const { route } = prepareYunzaiPresentationRequest({
      event, evidence, groupMerge: false, getBotId: () => '99900',
      requestKind: 'ordinary_chat',
      presentationIntent: { schemaVersion: 1, kind: 'ordinary', forcePicture: false }
    })
    return await bridge.handle(event, evidence, { presentationRoute: route })
  }

  const bridge = makeBridge()
  try {
    // 1. First group turn sees candidates after system instructions and sends in 1 step
    const res1 = await runTurn(bridge, { isGroup: true, groupId: '88001', prompt: '这也太离谱了无语', msgId: 'msg-1' })
    assert.equal(res1.kind, 'completed')
    const firstMsgs = requests[0]!.messages
    const stickerIdx = firstMsgs.findIndex(m => m.role !== 'system' && typeof m.content === 'string' && m.content.includes('[本轮可选表情包'))
    const systemIdx = firstMsgs.findIndex(m => m.role === 'system')
    assert.ok(stickerIdx > systemIdx && stickerIdx < firstMsgs.length - 1)
    assert.match(String(firstMsgs[stickerIdx]?.content), new RegExp(`#${rec.id}`))
    assert.equal(sentImages.length, 1)
    assert.equal(sentImages[0]?.asface, true)
    assert.equal(store.getById(rec.id)?.useCount, 1)

    // 2. Immediate 2nd group turn is inside cooldown -> candidate block omitted
    const beforeCooldown = requests.length
    await runTurn(bridge, { isGroup: true, groupId: '88001', prompt: '又来了无语', msgId: 'msg-2' })
    assert.equal(
      requests[beforeCooldown]!.messages.some(m => m.role !== 'system' && typeof m.content === 'string' && m.content.includes('[本轮可选表情包')),
      false
    )

    // 3. Private chat omits candidate block even after cooldown expires
    clock += 181_000
    const beforePrivate = requests.length
    await runTurn(bridge, { isGroup: false, prompt: '私聊无语', msgId: 'msg-3' })
    assert.equal(
      requests[beforePrivate]!.messages.some(m => m.role !== 'system' && typeof m.content === 'string' && m.content.includes('[本轮可选表情包')),
      false
    )

    // 4. disabledTools: ['sendSticker'] omits candidate block in group chat
    disabledTools = ['sendSticker']
    const beforeDisabled = requests.length
    await runTurn(bridge, { isGroup: true, groupId: '88001', prompt: '禁用表情无语', msgId: 'msg-4' })
    assert.equal(
      requests[beforeDisabled]!.messages.some(m => m.role !== 'system' && typeof m.content === 'string' && m.content.includes('[本轮可选表情包')),
      false
    )
  } finally {
    await bridge.shutdown('offline')
    stickerService.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

function buildMinimalGif (frameCount: number): Uint8Array {
  const parts: number[] = [
    // GIF89a header + 1x1 logical screen descriptor (no GCT)
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00
  ]
  for (let i = 0; i < frameCount; i += 1) {
    // Image descriptor (no LCT) + LZW min code size + 1 sub-block + terminator
    parts.push(0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00)
  }
  parts.push(0x3b) // trailer
  return Uint8Array.from(parts)
}

function buildMinimalWebp (animated: boolean): Uint8Array {
  const flags = animated ? 0x02 : 0x00
  const payload = Buffer.alloc(animated ? 30 : 30)
  payload.write('RIFF', 0, 'ascii')
  payload.writeUInt32LE(22, 4)
  payload.write('WEBP', 8, 'ascii')
  payload.write('VP8X', 12, 'ascii')
  payload.writeUInt32LE(10, 16)
  payload[20] = flags
  return Uint8Array.from(payload)
}

function buildMinimalPng (withActl: boolean): Uint8Array {
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.byteLength)
    out.writeUInt32BE(data.byteLength, 0)
    out.write(type, 4, 'ascii')
    data.copy(out, 8)
    return out
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdrData = Buffer.alloc(13)
  ihdrData.writeUInt32BE(10, 0)
  ihdrData.writeUInt32BE(10, 4)
  const pieces = [sig, chunk('IHDR', ihdrData)]
  if (withActl) pieces.push(chunk('acTL', Buffer.alloc(8)))
  pieces.push(chunk('IDAT', Buffer.alloc(4)), chunk('IEND', Buffer.alloc(0)))
  return Uint8Array.from(Buffer.concat(pieces))
}

function makePatternRgba (seedOffset: number): Uint8Array {
  const rgba = new Uint8Array(DHASH_WIDTH * DHASH_HEIGHT * 4)
  for (let y = 0; y < DHASH_HEIGHT; y += 1) {
    for (let x = 0; x < DHASH_WIDTH; x += 1) {
      const val = (((x * 37 + y * 53 + seedOffset * 19) ^ (x * y * 7)) & 0xff)
      const base = (y * DHASH_WIDTH + x) * 4
      rgba[base] = val
      rgba[base + 1] = val
      rgba[base + 2] = val
      rgba[base + 3] = 255
    }
  }
  return rgba
}

test('sticker perceptual hash detects animated containers and enforces dHash distance, popcount, and aspect-ratio guards', () => {
  assert.equal(isAnimatedImageBytes(buildMinimalGif(1), 'image/gif'), false)
  assert.equal(isAnimatedImageBytes(buildMinimalGif(2), 'image/gif'), true)
  assert.equal(isAnimatedImageBytes(buildMinimalWebp(false), 'image/webp'), false)
  assert.equal(isAnimatedImageBytes(buildMinimalWebp(true), 'image/webp'), true)
  assert.equal(isAnimatedImageBytes(buildMinimalPng(false), 'image/png'), false)
  assert.equal(isAnimatedImageBytes(buildMinimalPng(true), 'image/png'), true)

  const flat = new Uint8Array(DHASH_WIDTH * DHASH_HEIGHT * 4).fill(128)
  const flatHash = computeDHash256FromRgba(flat, DHASH_WIDTH, DHASH_HEIGHT)!
  assert.equal(flatHash, '0'.repeat(64))
  assert.equal(isUsableDHash256(flatHash), false)

  const patternA = computeDHash256FromRgba(makePatternRgba(1), DHASH_WIDTH, DHASH_HEIGHT)!
  const patternB = computeDHash256FromRgba(makePatternRgba(2), DHASH_WIDTH, DHASH_HEIGHT)!
  assert.equal(isUsableDHash256(patternA), true)
  assert.equal(hammingDistanceHex256(patternA, patternA), 0)
  assert.ok(hammingDistanceHex256(patternA, patternB) > DEFAULT_MAX_DHASH_DISTANCE)

  const flipped1 = `${(Number.parseInt(patternA[0]!, 16) ^ 0x1).toString(16)}${patternA.slice(1)}`
  assert.equal(hammingDistanceHex256(patternA, flipped1), 1)
  assert.equal(arePerceptuallyDuplicate(
    { dhash: patternA, width: 300, height: 300 },
    { dhash: flipped1, width: 600, height: 600 }
  ), true)
  assert.equal(arePerceptuallyDuplicate(
    { dhash: patternA, width: 300, height: 300 },
    { dhash: flipped1, width: 400, height: 300 }
  ), false, 'aspect ratio drift beyond 1.08 must prevent merging')
  assert.equal(arePerceptuallyDuplicate(
    { dhash: patternA, width: 300, height: 300, isAnimated: true },
    { dhash: flipped1, width: 300, height: 300 }
  ), false, 'animated images must never be merged via static dHash')
})

test('StickerStore migrates v1 SQLite database to v2 preserving existing rows and FTS5 index', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-v1mig-'))
  const dbPath = path.join(dir, 'stickers.sqlite')
  const blobDir = path.join(dir, 'blobs')
  try {
    // Create an authentic v1 database
    const rawDb = new DatabaseSync(dbPath)
    rawDb.exec(`CREATE TABLE stickers(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sha256 TEXT NOT NULL UNIQUE CHECK(length(sha256) = 64),
      ext TEXT NOT NULL CHECK(length(ext) BETWEEN 1 AND 8),
      mime_type TEXT NOT NULL CHECK(length(mime_type) BETWEEN 1 AND 64),
      byte_size INTEGER NOT NULL CHECK(byte_size > 0),
      status TEXT NOT NULL CHECK(status IN ('pending', 'queued', 'ready', 'blocked', 'tag_failed')),
      sighting_count INTEGER NOT NULL CHECK(sighting_count >= 1),
      use_count INTEGER NOT NULL DEFAULT 0 CHECK(use_count >= 0),
      summary TEXT NOT NULL DEFAULT '',
      text_in_image TEXT NOT NULL DEFAULT '',
      emotions_json TEXT NOT NULL DEFAULT '[]',
      usage_hint TEXT NOT NULL DEFAULT '',
      safety_reason TEXT NOT NULL DEFAULT '',
      last_source_url TEXT NOT NULL DEFAULT '',
      first_seen_at_ms INTEGER NOT NULL CHECK(first_seen_at_ms >= 0),
      last_seen_at_ms INTEGER NOT NULL CHECK(last_seen_at_ms >= 0),
      tagged_at_ms INTEGER,
      last_used_at_ms INTEGER,
      tag_attempts INTEGER NOT NULL DEFAULT 0 CHECK(tag_attempts >= 0)
    ) STRICT`)
    rawDb.exec("CREATE VIRTUAL TABLE stickers_fts USING fts5(summary, text_in_image, emotions, usage_hint, tokenize='trigram')")
    rawDb.exec('CREATE TABLE sticker_group_sightings(sticker_id INTEGER NOT NULL, group_id TEXT NOT NULL, count INTEGER NOT NULL, last_seen_at_ms INTEGER NOT NULL, PRIMARY KEY(sticker_id, group_id)) STRICT, WITHOUT ROWID')
    rawDb.exec('CREATE TABLE sticker_group_blocks(group_id TEXT NOT NULL, sticker_id INTEGER NOT NULL, blocked_at_ms INTEGER NOT NULL, PRIMARY KEY(group_id, sticker_id)) STRICT, WITHOUT ROWID')
    rawDb.exec('CREATE TABLE sticker_send_events(id INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT NOT NULL, sticker_id INTEGER NOT NULL, sent_at_ms INTEGER NOT NULL) STRICT')
    rawDb.exec('CREATE TABLE sticker_tag_usage(day_key TEXT PRIMARY KEY, tagged_count INTEGER NOT NULL) STRICT, WITHOUT ROWID')
    rawDb.prepare(
      `INSERT INTO stickers(sha256, ext, mime_type, byte_size, status, sighting_count, summary, text_in_image, emotions_json, usage_hint, first_seen_at_ms, last_seen_at_ms, tagged_at_ms)
       VALUES (?, 'gif', 'image/gif', 128, 'ready', 5, '老库表情猫猫', '喵呜', '["开心"]', '卖萌', 1000, 2000, 2000)`
    ).run('a'.repeat(64))
    rawDb.prepare("INSERT INTO stickers_fts(rowid, summary, text_in_image, emotions, usage_hint) VALUES (1, '老库表情猫猫', '喵呜', '开心', '卖萌')").run()
    rawDb.prepare("INSERT INTO sticker_group_sightings(sticker_id, group_id, count, last_seen_at_ms) VALUES (1, '90001', 5, 2000)").run()
    rawDb.exec(`PRAGMA application_id = ${STICKER_SQLITE_APPLICATION_ID}`)
    rawDb.exec('PRAGMA user_version = 1')
    rawDb.close()

    const store = new StickerStore(dbPath, blobDir)
    try {
      const rec = store.getById(1)
      assert.ok(rec)
      assert.equal(rec.summary, '老库表情猫猫')
      assert.equal(rec.dhash, '')
      assert.equal(rec.imgWidth, 0)
      assert.equal(rec.imgHeight, 0)
      assert.equal(store.search({ groupId: '90001', query: '表情猫', poolScope: 'global', limit: 5 }).length, 1)

      const aliasSha = 'b'.repeat(64)
      store.recordAlias(aliasSha, 1, 3_000)
      assert.equal(store.resolveBySha256OrAlias(aliasSha)?.id, 1)
    } finally {
      store.close()
    }

    const checkDb = new DatabaseSync(dbPath)
    const ver = checkDb.prepare('PRAGMA user_version').get() as { user_version: number }
    const tableExists = checkDb.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='sticker_sha_aliases'").get()
    checkDb.close()
    assert.equal(ver.user_version, 2)
    assert.ok(tableExists)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('StickerService two-stage SHA-256 + perceptual dHash dedup merges re-encoded copies, skips animated GIFs, protects blocked items, and cleans aliases', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-dhash-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  const pngOrig = makePngBytes('meme-a-original')
  const pngReencoded = makePngBytes('meme-a-recompressed')
  const pngDistinct = makePngBytes('meme-b-different')
  const pngUnsafeOrig = makePngBytes('unsafe-orig')
  const pngUnsafeReenc = makePngBytes('unsafe-reencoded')
  const animGif = buildMinimalGif(2)

  const hashA = computeDHash256FromRgba(makePatternRgba(10), DHASH_WIDTH, DHASH_HEIGHT)!
  const hashANear = `${(Number.parseInt(hashA[0]!, 16) ^ 0x3).toString(16)}${hashA.slice(1)}` // distance = 2
  const hashB = computeDHash256FromRgba(makePatternRgba(25), DHASH_WIDTH, DHASH_HEIGHT)!
  const hashU = computeDHash256FromRgba(makePatternRgba(40), DHASH_WIDTH, DHASH_HEIGHT)!

  const fingerprintByPayload = new Map<string, { dhash: string; width: number; height: number; isAnimated: boolean }>([
    [Buffer.from(pngOrig).toString('base64'), { dhash: hashA, width: 320, height: 320, isAnimated: false }],
    [Buffer.from(pngReencoded).toString('base64'), { dhash: hashANear, width: 480, height: 480, isAnimated: false }],
    [Buffer.from(pngDistinct).toString('base64'), { dhash: hashB, width: 320, height: 320, isAnimated: false }],
    [Buffer.from(pngUnsafeOrig).toString('base64'), { dhash: hashU, width: 300, height: 300, isAnimated: false }],
    [Buffer.from(pngUnsafeReenc).toString('base64'), { dhash: hashU, width: 300, height: 300, isAnimated: false }]
  ])

  let fingerprintCalls = 0
  const diags: Readonly<Record<string, unknown>>[] = []
  const service = new StickerService({
    store,
    config: () => ({ stickerTagMinSightings: 2, stickerTagBatchSize: 10 }),
    fetchFn: mockFetchFromMap(new Map([
      ['https://qq.example/a-orig.png', pngOrig],
      ['https://qq.example/a-reenc.png', pngReencoded],
      ['https://qq.example/a-reenc-2.png', pngReencoded],
      ['https://qq.example/b.png', pngDistinct],
      ['https://qq.example/u-orig.png', pngUnsafeOrig],
      ['https://qq.example/u-reenc.png', pngUnsafeReenc],
      ['https://qq.example/anim.gif', animGif]
    ])),
    fingerprintImage: async bytes => {
      fingerprintCalls += 1
      return fingerprintByPayload.get(Buffer.from(bytes).toString('base64')) ?? null
    },
    onDiagnostic: entry => diags.push(entry),
    enableFlushTimer: false
  })

  try {
    // 1. Original static meme stays pending with blob retained on disk
    await service.ingestCandidates('10001', ['https://qq.example/a-orig.png'])
    assert.equal(fingerprintCalls, 1)
    assert.equal(store.getById(1)?.status, 'pending')
    assert.equal(store.getById(1)?.dhash, hashA)
    assert.equal(existsSync(store.blobPathFor(store.getById(1)!)), true)

    // 2. Re-encoded copy merges via dHash, deletes duplicate blob, records alias, and promotes #1 to queued (sightings=2)
    await service.ingestCandidates('10002', ['https://qq.example/a-reenc.png'])
    assert.equal(fingerprintCalls, 2)
    assert.equal(store.getStats('10001', Date.now()).totalCount, 1)
    assert.equal(store.getById(1)?.sightingCount, 2)
    assert.equal(store.getById(1)?.status, 'queued')
    assert.equal(diags.at(-1)?.dedup, 'perceptual_dhash')

    // 3. Another sighting of the re-encoded copy (new URL, same re-encoded SHA) hits alias WITHOUT calling fingerprintImage
    await service.ingestCandidates('10002', ['https://qq.example/a-reenc-2.png'])
    assert.equal(fingerprintCalls, 2, 'alias hit must bypass perceptual fingerprinting')
    assert.equal(store.getById(1)?.sightingCount, 3)
    assert.equal(diags.at(-1)?.dedup, 'sha_alias')

    // 4. Distinct meme creates a second row
    await service.ingestCandidates('10001', ['https://qq.example/b.png'])
    assert.equal(store.getStats('10001', Date.now()).totalCount, 2)
    assert.equal(fingerprintCalls, 3)

    // 5. Animated GIF bypasses fingerprintImage completely
    await service.ingestCandidates('10001', ['https://qq.example/anim.gif'])
    assert.equal(fingerprintCalls, 3, 'animated GIF must not invoke fingerprintImage')
    assert.equal(store.getStats('10001', Date.now()).totalCount, 3)

    // 6. Blocked meme re-encode merges into blocked row and remains blocked
    await service.ingestCandidates('10001', ['https://qq.example/u-orig.png'])
    const unsafeRec = store.getById(4)!
    store.applyTagResult(unsafeRec.id, {
      safe: false, safetyReason: '违规', summary: 'bad', textInImage: '', emotions: [], usageHint: ''
    }, Date.now())
    await service.ingestCandidates('10001', ['https://qq.example/u-reenc.png'])
    assert.equal(store.getById(unsafeRec.id)?.status, 'blocked')
    assert.equal(store.getById(unsafeRec.id)?.sightingCount, 2)

    // 7. Deleting canonical row removes its SHA aliases too
    assert.equal(store.deleteGlobal(1), true)
    const verifyDb = new DatabaseSync(path.join(dir, 'stickers.sqlite'))
    const remainingFor1 = verifyDb.prepare('SELECT count(*) AS n FROM sticker_sha_aliases WHERE sticker_id = 1').get() as { n: number }
    verifyDb.close()
    assert.equal(remainingFor1.n, 0)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sticker tagging renders multi-frame storyboards for both small and >4 MiB animated GIFs while preserving original GIF blobs', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-storyboard-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  const smallAnimGif = buildMinimalGif(2)
  const bigAnimGif = Buffer.alloc(4 * 1_024 * 1_024 + 512)
  Buffer.from(smallAnimGif).copy(bigAnimGif, 0)
  const storyboardJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
  let storyboardCalls = 0
  let capturedPrompt = ''
  let capturedDataUrls: readonly string[] = []

  const service = new StickerService({
    store,
    config: () => ({ stickerTagMinSightings: 1, stickerTagBatchSize: 10, stickerMaxFileSizeMiB: 16 }),
    fetchFn: mockFetchFromMap(new Map([
      ['https://qq.example/small-anim.gif', smallAnimGif],
      ['https://qq.example/big-anim.gif', Uint8Array.from(bigAnimGif)]
    ])),
    enableFlushTimer: false,
    tagModel: {
      model: () => 'vision-model',
      renderAnimatedStoryboard: async () => {
        storyboardCalls += 1
        return {
          bytes: storyboardJpeg,
          mimeType: 'image/jpeg',
          meta: { frameCount: 6, totalSourceFrames: 29, durationMs: 2_900, cols: 3, rows: 2 }
        }
      },
      adapter: {
        async complete (req: ModelRequest): Promise<ModelTurn> {
          const userMsg = req.messages.find(m => m.role === 'user')
          capturedPrompt = userMsg?.content ?? ''
          capturedDataUrls = userMsg && 'imageDataUrls' in userMsg ? (userMsg.imageDataUrls ?? []) : []
          return {
            text: JSON.stringify([
              { index: 1, summary: '小动图反转梗', textInImage: '来了', emotions: ['搞笑'], usage: '接梗', safe: true, safetyReason: '' }
            ]),
            toolCalls: [],
            finishReason: 'stop'
          }
        }
      }
    }
  })

  try {
    await service.ingestCandidates('30001', ['https://qq.example/small-anim.gif', 'https://qq.example/big-anim.gif'])
    assert.equal(await service.flushTagBatch(), 2, 'identical storyboard payload should expand cleanly to both GIF records')
    assert.equal(storyboardCalls, 2)
    assert.equal(capturedDataUrls.length, 1)
    assert.match(capturedDataUrls[0] ?? '', /^data:image\/jpeg;base64,/)
    assert.match(capturedPrompt, /3×2 网格共 6 帧/)
    assert.equal(store.getById(1)?.byteSize, smallAnimGif.byteLength)
    assert.equal(store.getById(2)?.byteSize, bigAnimGif.byteLength)
    assert.equal(store.getById(1)?.ext, 'gif')
    assert.equal(store.getById(2)?.ext, 'gif')
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('YunzaiAgentServiceBridge preserves accompanying text with sendSticker and emits no generic progress text', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-text-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  const redis = new FakeRedis()
  const clock = Date.parse('2026-12-29T07:00:00.000Z')
  const sha = 'e'.repeat(64)
  const bytes = makeGifBytes('sticker-with-text')
  writeFileSync(store.blobPathFor({ sha256: sha, ext: 'gif' }), bytes)
  const rec = store.recordSighting({
    sha256: sha, ext: 'gif', mimeType: 'image/gif',
    byteSize: bytes.byteLength, groupId: '88002', sourceUrl: '', minSightings: 1, nowMs: clock
  })
  store.applyTagResult(rec.id, {
    safe: true,
    summary: '小熊维尼灵魂出窍',
    textInImage: '',
    emotions: ['无语', '崩溃'],
    usageHint: '离谱时刻',
    safetyReason: ''
  }, clock)

  const sentTexts: string[] = []
  const sentImages: unknown[] = []
  const stickerService = new StickerService({
    store,
    config: () => ({
      stickerLearningEnabled: true,
      stickerSendCooldownSeconds: 0,
      stickerSendDailyLimitPerGroup: 10
    }),
    now: () => clock,
    enableFlushTimer: false
  })
  const bridge = createYunzaiAgentServiceBridge({
    config: {
      openAiCompatibilityProfile: 'standard',
      model: 'fixture-model',
      toolPolicyProfile: 'compatible',
      apiContextWindowTokens: 131_072,
      apiMaxToken: 4_096
    },
    getBotId: () => '99900',
    getMasterIds: async () => [],
    segment: () => ({
      image: (file: unknown, _name?: unknown, asface?: boolean) => ({ type: 'image', file, asface: asface === true }),
      text: (text: string) => ({ type: 'text', text })
    }),
    redis,
    stickerService,
    now: () => new Date(clock)
  }, {
    progressPresenter: new RunProgressPresenter(),
    modelAdapter: {
      complete: async (): Promise<ModelTurn> => ({
        text: '这也太离谱了吧',
        finishReason: 'tool_calls',
        toolCalls: [{
          index: 0,
          callId: 'tc-sticker-text-1',
          name: 'sendSticker',
          argumentsText: JSON.stringify({ stickerId: rec.id }),
          arguments: { stickerId: rec.id }
        }]
      })
    }
  })

  try {
    const bot = {
      uin: '99900',
      getGroupMemberInfo: async (_group: unknown, user: unknown) => ({ user_id: user, role: 'member', join_time: 1 }),
      sendApi: async (action: string, params: { group_id?: unknown; user_id?: unknown; message?: Array<{ type?: string; text?: string; file?: unknown }> }) => {
        if (action === 'get_group_member_info') {
          return { status: 'ok', retcode: 0, data: { user_id: params.user_id, group_id: params.group_id, role: 'member', join_time: 1 } }
        }
        for (const seg of params.message ?? []) {
          if (seg.type === 'text' && typeof seg.text === 'string') sentTexts.push(seg.text)
          if (seg.type === 'image') sentImages.push(seg.file)
        }
        return { status: 'ok', retcode: 0, data: { message_id: 'm-txt-1' } }
      },
      pickGroup: () => ({
        sendMsg: async (msg: unknown) => {
          const items = Array.isArray(msg) ? msg : [msg]
          for (const seg of items) {
            if (typeof seg === 'string') sentTexts.push(seg)
            else if (seg && typeof seg === 'object' && (seg as { type?: string }).type === 'text') {
              sentTexts.push(String((seg as { text?: unknown }).text ?? ''))
            } else if (seg && typeof seg === 'object' && (seg as { type?: string }).type === 'image') {
              sentImages.push((seg as { file?: unknown }).file)
            }
          }
          return { message_id: 'm-txt-1' }
        }
      })
    }
    const event = {
      message_id: 'msg-sticker-text-1',
      isGroup: true,
      group_id: '88002',
      user_id: '77702',
      self_id: '99900',
      sender: { user_id: '77702', role: 'member' },
      group: {
        getChatHistory: async () => [],
        getMemberMap: async () => new Map([['99900', { user_id: '99900', role: 'member' }], ['77702', { user_id: '77702', role: 'member' }]])
      },
      msg: '今天又加班了',
      raw_message: '今天又加班了',
      message: [{ type: 'text', text: '今天又加班了' }],
      bot
    }
    const evidence = await prepareYunzaiMessageEvidence({ event, currentPrompt: '今天又加班了', ocrTexts: [] })
    const { route } = prepareYunzaiPresentationRequest({
      event, evidence, groupMerge: false, getBotId: () => '99900',
      requestKind: 'ordinary_chat',
      presentationIntent: { schemaVersion: 1, kind: 'ordinary', forcePicture: false }
    })
    const res = await bridge.handle(event, evidence, { presentationRoute: route })
    assert.equal(res.kind, 'completed')
    if (res.kind === 'completed') {
      assert.deepEqual(res.completion, { kind: 'reply_text', text: '这也太离谱了吧' })
    }
    assert.equal(sentImages.length, 1)
    assert.equal(sentTexts.some(t => t.includes('正在执行任务步骤')), false)
  } finally {
    await bridge.shutdown('offline')
    stickerService.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('tagStickerBatch caps animated storyboard chunks to 2 images and scales high reasoning output budget', async () => {
  assert.equal(DEFAULT_STICKER_TAG_TIMEOUT_MS, 120_000)
  assert.equal(MAX_ANIMATED_CHUNK_IMAGES, 2)

  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-anim-chunk-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  const makeStaticPng = (tag: number): Uint8Array => Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(`static-${tag}`)
  ])
  const makeAnimGif = (tag: number): Uint8Array => Buffer.concat([
    Buffer.from(buildMinimalGif(3)),
    Buffer.from(`anim-${tag}`)
  ])

  const makeRecord = (bytes: Uint8Array, ext: 'gif' | 'png', mimeType: string, idx: number) => {
    const sha = idx.toString(16).padStart(64, '0')
    writeFileSync(store.blobPathFor({ sha256: sha, ext }), bytes)
    const sighting = store.recordSighting({
      sha256: sha, ext, mimeType, byteSize: bytes.byteLength,
      groupId: '40001', sourceUrl: '', minSightings: 1, nowMs: 1_000 + idx
    })
    return store.getById(sighting.id)!
  }

  const animRecords = [1, 2, 3, 4, 5].map(i => makeRecord(makeAnimGif(i), 'gif', 'image/gif', i))
  const staticRecords = [11, 12, 13].map(i => makeRecord(makeStaticPng(i), 'png', 'image/png', i))
  const calls: Array<{ count: number; maxOutputTokens?: number; reasoning?: unknown }> = []

  const port = {
    adapter: {
      async complete (req: ModelRequest): Promise<ModelTurn> {
        const userMsg = req.messages.find(m => m.role === 'user')
        const count = userMsg && 'imageDataUrls' in userMsg ? (userMsg.imageDataUrls?.length ?? 0) : 0
        calls.push({ count, maxOutputTokens: req.maxOutputTokens, reasoning: req.reasoning }) // secret-scan:allow
        return {
          text: JSON.stringify(Array.from({ length: count }, (_, idx) => ({
            index: idx + 1,
            summary: `表情 ${idx + 1}`,
            textInImage: '',
            emotions: ['搞笑'],
            usage: '测试',
            safe: true,
            safetyReason: ''
          }))),
          toolCalls: [],
          finishReason: 'stop'
        }
      }
    },
    model: () => 'fixture-model',
    reasoning: () => ({ enabled: true, effort: 'high' as const }),
    resolveBlobPath: (rec: { sha256: string; ext: string }) => store.blobPathFor(rec),
    renderAnimatedStoryboard: async (bytes: Uint8Array) => ({
      bytes: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), bytes]),
      mimeType: 'image/jpeg' as const,
      meta: { frameCount: 4, totalSourceFrames: 12, durationMs: 1_200, cols: 2, rows: 2 }
    })
  }

  try {
    // 5 distinct animated storyboards -> [2, 2, 1]
    calls.length = 0
    const animResults = await tagStickerBatch(animRecords, port)
    assert.equal(animResults.filter(r => r.ok).length, 5)
    assert.deepEqual(calls.map(c => c.count), [2, 2, 1])
    assert.deepEqual(calls[0]?.reasoning, { enabled: true, effort: 'high' })
    assert.equal(calls[0]?.maxOutputTokens, 4_096)

    // 3 static images + 1 animated storyboard -> [3, 1] (never packs storyboard into a >2 chunk)
    calls.length = 0
    const mixedResults = await tagStickerBatch([...staticRecords, animRecords[0]!], port)
    assert.equal(mixedResults.filter(r => r.ok).length, 4)
    assert.deepEqual(calls.map(c => c.count), [3, 1])

    // 2 static images under high reasoning -> 2 * 512 = 1024 * 2 = 2048
    calls.length = 0
    const staticResults = await tagStickerBatch(staticRecords.slice(0, 2), port)
    assert.equal(staticResults.filter(r => r.ok).length, 2)
    assert.equal(calls[0]?.maxOutputTokens, 2_048)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('detectUnsafeStickerText and tagStickerBatch fail closed on sensitive metaphors without blocking benign memes', async () => {
  assert.ok(detectUnsafeStickerText({ summary: '小熊维尼灵魂出窍', textInImage: '', emotions: [], usageHint: '' }))
  assert.ok(detectUnsafeStickerText({ summary: '维尼坐在地上', textInImage: '', emotions: [], usageHint: '' }))
  assert.ok(detectUnsafeStickerText({ summary: 'Winnie the Pooh dancing', textInImage: '', emotions: [], usageHint: '' }))
  assert.ok(detectUnsafeStickerText({ summary: '宣传海报', textInImage: '网络兼职刷单日结', emotions: [], usageHint: '' }))

  assert.equal(detectUnsafeStickerText({ summary: '可爱棕色小熊玩偶发呆', textInImage: '', emotions: ['呆萌'], usageHint: '卖萌' }), null)
  assert.equal(detectUnsafeStickerText({ summary: '猫猫认真读书', textInImage: '好好学习复习', emotions: ['加油'], usageHint: '催学习' }), null)
  assert.equal(detectUnsafeStickerText({ summary: '球星维尼修斯踢球庆祝', textInImage: '', emotions: ['兴奋'], usageHint: '聊足球' }), null)
  assert.equal(detectUnsafeStickerText({ summary: '柴犬指点画面', textInImage: '八嘎呀路', emotions: ['吐槽'], usageHint: '玩梗' }), null)

  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-safety-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  try {
    const pngBytes1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1])
    const pngBytes2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 2])
    const r1 = store.recordSighting({
      sha256: 'a'.repeat(64), ext: 'png', mimeType: 'image/png', byteSize: pngBytes1.length,
      groupId: '1', sourceUrl: '', minSightings: 1, nowMs: 1_000
    })
    const r2 = store.recordSighting({
      sha256: 'b'.repeat(64), ext: 'png', mimeType: 'image/png', byteSize: pngBytes2.length,
      groupId: '1', sourceUrl: '', minSightings: 1, nowMs: 1_000
    })
    const rec1 = store.getById(r1.id)!
    const rec2 = store.getById(r2.id)!
    writeFileSync(store.blobPathFor(rec1), pngBytes1)
    writeFileSync(store.blobPathFor(rec2), pngBytes2)

    const results = await tagStickerBatch([rec1, rec2], {
      adapter: {
        complete: async () => ({
          text: JSON.stringify([
            { index: 1, summary: '小熊维尼低头坐着灵魂出窍', textInImage: '', emotions: ['搞笑'], usage: '灵魂出窍', safe: true, safetyReason: '' },
            { index: 2, summary: '可爱棕色小熊玩偶发呆', textInImage: '加油学习', emotions: ['呆萌'], usage: '卖萌', safe: true, safetyReason: '' }
          ]),
          toolCalls: [],
          finishReason: 'stop'
        })
      },
      model: () => 'fixture-model',
      resolveBlobPath: rec => store.blobPathFor(rec)
    })

    assert.equal(results.length, 2)
    assert.equal(results[0]?.ok, true)
    assert.equal(results[0]?.update?.safe, false)
    assert.equal(results[0]?.update?.safetyReason, '命中高敏涉政或敏感隐喻安全规则')
    assert.equal(results[1]?.ok, true)
    assert.equal(results[1]?.update?.safe, true)
    assert.equal(results[1]?.update?.safetyReason, '')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('formatTurnStickerCandidates and applyTagResult preserve emoji surrogate pairs at truncation boundaries', () => {
  const hasLoneSurrogate = (text: string): boolean => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text)
  const dir = mkdtempSync(path.join(tmpdir(), 'gm-sticker-emoji-'))
  const store = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  try {
    // Reproduces sticker #87: 23 UTF-16 code units before a 4-byte emoji (indices 23-24).
    const textAtBoundary = `${'a'.repeat(23)}😅😅😅`
    const summaryAtBoundary = `${'图'.repeat(39)}😂后续`
    const usageAtBoundary = `${'用'.repeat(29)}🔥后续`
    const storeBoundary = `${'字'.repeat(199)}😎溢出`

    const rec = store.recordSighting({
      sha256: 'e'.repeat(64), ext: 'gif', mimeType: 'image/gif',
      byteSize: 64, groupId: '90001', sourceUrl: '', minSightings: 1, nowMs: 1_000
    })
    const saved = store.applyTagResult(rec.id, {
      safe: true,
      summary: storeBoundary,
      textInImage: `${storeBoundary}\ud83d`,
      emotions: [`${'笑'.repeat(63)}🤣超长`],
      usageHint: storeBoundary,
      safetyReason: `${storeBoundary}\udc00`
    }, 2_000)!
    assert.equal(hasLoneSurrogate(saved.summary), false)
    assert.equal(hasLoneSurrogate(saved.textInImage), false)
    assert.equal(hasLoneSurrogate(saved.usageHint), false)
    assert.equal(hasLoneSurrogate(saved.safetyReason), false)
    assert.equal(hasLoneSurrogate(saved.emotions[0]!), false)

    const formatted = formatTurnStickerCandidates([{
      id: 87,
      summary: summaryAtBoundary,
      textInImage: textAtBoundary,
      emotions: [`${'乐'.repeat(11)}😄尾`],
      usageHint: usageAtBoundary,
      inCurrentGroup: true,
      sightingCount: 5,
      useCount: 0,
      score: 1
    }])
    assert.equal(hasLoneSurrogate(formatted), false)
    assert.match(formatted, /😅/)
    assert.match(formatted, /😂/)
    assert.match(formatted, /🔥/)

    const engine = new ContextEngine({
      estimator: { estimate: msg => Math.max(1, Math.ceil(JSON.stringify(msg).length / 4)) }
    })
    const createdAt = '2026-12-31T10:00:00.000Z'
    const spans = engine.projectSourceSpans(Object.freeze({
      systemInstructions: Object.freeze([Object.freeze({
        id: 'sys:0',
        source: 'system_instruction' as const,
        message: Object.freeze({
          id: 'sys:0',
          role: 'system' as const,
          parts: Object.freeze([Object.freeze({ type: 'text' as const, text: 'sys' })]),
          createdAt,
          provenance: Object.freeze({
            source: 'system_instruction', trust: 'trusted' as const, sensitivity: 'sensitive' as const,
            sourceId: 'sys:0', createdAt
          })
        })
      })]),
      runtimeFacts: Object.freeze([Object.freeze({
        id: 'runtime-stickers:test',
        source: 'runtime_fact' as const,
        message: Object.freeze({
          id: 'runtime-stickers:test',
          role: 'user' as const,
          parts: Object.freeze([Object.freeze({ type: 'text' as const, text: formatted })]),
          createdAt,
          provenance: Object.freeze({
            source: 'qq_runtime_metadata', trust: 'untrusted' as const, sensitivity: 'group' as const,
            sourceId: 'runtime-stickers:test', createdAt
          })
        })
      })]),
      sessionHistory: Object.freeze([]),
      groupContext: Object.freeze([]),
      memoryContext: Object.freeze([]),
      currentRequest: Object.freeze({
        id: 'cur:1',
        source: 'current_request' as const,
        message: Object.freeze({
          id: 'cur:1',
          role: 'user' as const,
          parts: Object.freeze([Object.freeze({ type: 'text' as const, text: 'hi' })]),
          createdAt,
          provenance: Object.freeze({
            source: 'qq_message', trust: 'untrusted' as const, sensitivity: 'group' as const,
            sourceId: 'cur:1', createdAt
          })
        })
      }),
      toolMessages: Object.freeze([])
    }), '0123456789abcdef0123456789abcdef')
    assert.equal(spans.length, 3)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
