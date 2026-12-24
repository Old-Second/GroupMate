import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NetworkPolicy } from '../../src/agent/tools/network-policy.js'
import { ToolPolicyEngine } from '../../src/agent/tools/policy-engine.js'
import { ToolRegistry } from '../../src/agent/tools/tool-registry.js'
import { ActivityWorker } from '../../src/runtime/activities/ActivityWorker.js'
import type { ActivityData, GroupActivity } from '../../src/runtime/activities/ActivityStore.js'
import { createYunzaiOutboundPortFactory } from '../../src/runtime/presentation/yunzai-outbound-port.js'
import { PolicyFetch, type PolicyTransportResponse } from '../../src/runtime/tools/policy-fetch.js'
import { toolAvailableInScene } from '../../src/runtime/tools/tool-availability.js'
import { createBilibiliVideoTool } from '../../src/tools/BilibiliVideoTool.js'
import { createSaveNoteTool } from '../../src/tools/NoteTool.js'
import { createReactMessageTool } from '../../src/tools/ReactMessageTool.js'
import { createReadDocumentTool } from '../../src/tools/ReadDocumentTool.js'
import { createSearchStickersTool, createSendStickerTool } from '../../src/tools/StickerTool.js'
import { buildYunzaiChatRules } from '../../src/runtime/yunzai-chat-controller.js'
import { deepSeekBillingPeriod } from '../../src/agent/model/deepseek-billing-calendar.js'
import { resolveModelPriceSnapshot } from '../../src/agent/model/model-price-catalog.js'
import { DEFAULT_STICKER_RUNTIME_CONFIG } from '../../src/runtime/stickers/sticker-config.js'
import type { ToolRuntimeFacts, ToolTarget } from '../../src/agent/tools/tool-context.js'
import type { VisibleToolServices } from '../../src/tools/visible-tool-support.js'

const groupTarget: ToolTarget = Object.freeze({ kind: 'group', groupId: '20001' })
const dmTarget: ToolTarget = Object.freeze({ kind: 'private', userId: '30001' })

const groupFacts: ToolRuntimeFacts = Object.freeze({
  botId: '10000',
  channel: Object.freeze({ kind: 'group' as const, botId: '10000', groupId: '20001' }),
  scope: Object.freeze({ kind: 'group' as const, groupId: '20001' }),
  actor: Object.freeze({ userId: '30001', role: 'member' as const, isBotMaster: false }),
  actorGroupRole: 'member' as const,
  botGroupRole: 'member' as const,
  targetRole: 'none' as const,
  targetIsBotMaster: false,
  targetExists: true
})

const dmFacts: ToolRuntimeFacts = Object.freeze({
  botId: '10000',
  channel: Object.freeze({ kind: 'private' as const, botId: '10000', userId: '30001' }),
  scope: Object.freeze({ kind: 'private' as const, userId: '30001' }),
  actor: Object.freeze({ userId: '30001', role: 'member' as const, isBotMaster: false }),
  actorGroupRole: 'none' as const,
  botGroupRole: 'none' as const,
  targetRole: 'none' as const,
  targetIsBotMaster: false,
  targetExists: true
})

test('sendSticker with asface: true and 9 MiB local_path passes real createYunzaiOutboundPortFactory', async () => {
  assert.equal(DEFAULT_STICKER_RUNTIME_CONFIG.maxFileSizeMiB, 16)
  const dispatched: unknown[] = []
  const factory = createYunzaiOutboundPortFactory({
    async forTarget () {
      return {
        dispatch: async part => {
          dispatched.push(part)
          return { message_id: 'msg-1' }
        },
        recall: async () => true
      }
    }
  })
  const port = await factory.forTarget({ botId: '10000', scope: { kind: 'group', groupId: '20001' } })
  const receipt = await port.deliver({
    media: 'picture',
    resource: Object.freeze({
      kind: 'local_path',
      path: '/tmp/sticker.gif',
      mimeType: 'image/gif',
      byteLength: 9 * 1024 * 1024,
      asface: true
    })
  }, 1, { signal: new AbortController().signal })
  assert.equal(receipt.kind, 'sent')
  assert.equal(dispatched.length, 1)

  const oversizedNonSticker = await port.deliver({
    media: 'picture',
    resource: Object.freeze({
      kind: 'local_path',
      path: '/tmp/photo.jpg',
      mimeType: 'image/jpeg',
      byteLength: 9 * 1024 * 1024
    })
  }, 1, { signal: new AbortController().signal })
  assert.equal(oversizedNonSticker.kind, 'failed_definite')
})

test('searchStickers schema accepts property descriptions and reactToMessage passes ToolPolicyEngine in groups only', () => {
  const searchTool = createSearchStickersTool()
  const sendTool = createSendStickerTool({} as VisibleToolServices)
  const reactTool = createReactMessageTool({ react: async () => true })
  const noteTool = createSaveNoteTool()
  const registry = new ToolRegistry([searchTool, sendTool, reactTool, noteTool])
  assert.ok(registry.createSnapshot({ id: 'snap-1', facts: groupFacts, enabledTools: ['searchStickers', 'sendSticker', 'reactToMessage', 'saveNote'] }).manifest.length === 4)

  assert.equal(toolAvailableInScene(reactTool, groupFacts, []), true)
  assert.equal(toolAvailableInScene(reactTool, dmFacts, []), false)
  assert.equal(toolAvailableInScene(noteTool, groupFacts, []), true)
  assert.equal(toolAvailableInScene(noteTool, dmFacts, []), true)

  const policy = new ToolPolicyEngine()
  const groupDecision = policy.decide({
    profile: 'compatible',
    definition: reactTool,
    input: { emoji: '赞', target: 'current' },
    facts: groupFacts,
    target: groupTarget,
    intent: {
      trustedSources: ['current_request'],
      actions: [],
      mentionUserIds: [],
      explicitTargetIds: [],
      replyMessageId: null,
      currentMessageId: '1'
    }
  })
  assert.equal(groupDecision.kind, 'allow')
  const strictDecision = policy.decide({
    profile: 'strict',
    definition: noteTool,
    input: { scope: 'personal', content: 'remember milk' },
    facts: dmFacts,
    target: dmTarget,
    intent: {
      trustedSources: ['current_request'],
      actions: [],
      mentionUserIds: [],
      explicitTargetIds: [],
      replyMessageId: null,
      currentMessageId: '1'
    }
  })
  assert.equal(strictDecision.kind, 'approval_required')
})

test('readDocument passes real NetworkPolicy with 16 MiB limit and readBilibiliVideo resolves b23.tv redirects', async () => {
  const seenUrls: string[] = []
  const policyFetch = new PolicyFetch({
    networkPolicy: new NetworkPolicy({
      resolve: async () => [{ address: '93.184.216.34', family: 4 }]
    }),
    transport: {
      request: async req => {
        seenUrls.push(req.url.href)
        if (req.url.hostname === 'b23.tv') {
          const resp: PolicyTransportResponse = {
            status: 302,
            statusText: 'Found',
            headers: { location: 'https://www.bilibili.com/video/BV1xx411c7mD' },
            body: (async function * () {})(),
            cancel: () => {}
          }
          return resp
        }
        if (req.url.pathname === '/x/web-interface/view') {
          const payload = JSON.stringify({
            code: 0,
            data: { bvid: 'BV1xx411c7mD', aid: 1, cid: 1, title: 'Demo', desc: '', duration: 60, owner: { name: 'UP' }, stat: { view: 10, like: 1 } }
          })
          return {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            body: (async function * () { yield Buffer.from(payload) })()
          }
        }
        if (req.url.pathname === '/file.pdf') {
          return {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/pdf' },
            body: (async function * () { yield Buffer.from('%PDF-1.4') })()
          }
        }
        return {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          body: (async function * () { yield Buffer.from('{"code":0,"data":{}}') })()
        }
      }
    }
  })

  const docTool = createReadDocumentTool({
    policyFetch,
    deepseekClient: {
      isConfigured: () => true,
      ocrDocument: async () => ({ ok: true, data: { text: 'hello pdf', pageCount: 1 } })
    }
  })
  const docRes = await docTool.execute(
    { url: 'https://example.test/file.pdf', fileId: '', filename: 'file.pdf' },
    { facts: groupFacts, signal: new AbortController().signal, runId: 'r1', callId: 'c1', snapshotId: 's1', target: groupTarget }
  )
  assert.equal(docRes.status, 'success')

  const biliTool = createBilibiliVideoTool({ policyFetch })
  const biliRes = await biliTool.execute(
    { urlOrBvid: 'https://b23.tv/abc123' },
    { facts: groupFacts, signal: new AbortController().signal, runId: 'r1', callId: 'c2', snapshotId: 's1', target: groupTarget }
  )
  assert.equal(biliRes.status, 'success')
  assert.ok(seenUrls.some(u => u.includes('BV1xx411c7mD')))
})

test('ActivityWorker skips a blocked due poll and dispatches another group due reminder', async () => {
  const now = 1_800_000_000_000
  const state: ActivityData = {
    schemaVersion: 1,
    records: [
      {
        schemaVersion: 1,
        id: '0000000000000001',
        kind: 'poll',
        botId: '10000',
        groupId: '90001',
        ownerId: '30001',
        requestKey: 'a'.repeat(64),
        content: 'stuck poll',
        timeZone: 'Asia/Shanghai',
        options: ['A', 'B'],
        multiple: false,
        votes: {},
        createdAt: now - 60_000,
        dueAt: now - 10_000,
        updatedAt: now - 10_000,
        intervalMs: 0,
        remaining: 1,
        state: 'pending',
        token: '',
        leaseUntil: 0
      },
      {
        schemaVersion: 1,
        id: '0000000000000002',
        kind: 'reminder',
        botId: '10000',
        groupId: '90002',
        ownerId: '30002',
        requestKey: 'b'.repeat(64),
        content: 'ok reminder',
        timeZone: 'Asia/Shanghai',
        options: [],
        multiple: false,
        votes: {},
        createdAt: now - 60_000,
        dueAt: now - 5_000,
        updatedAt: now - 5_000,
        intervalMs: 0,
        remaining: 1,
        state: 'pending',
        token: '',
        leaseUntil: 0
      }
    ]
  }
  const delivered: string[] = []
  const worker = new ActivityWorker({
    now: () => now,
    store: {
      read: async () => structuredClone(state),
      update: async (fn: (data: ActivityData) => string | undefined) => fn(state),
      transition: async (id: string, fn: (record: GroupActivity) => Partial<GroupActivity> | null) => {
        const rec = state.records.find(r => r.id === id)
        if (!rec) return null
        const patch = fn(structuredClone(rec))
        if (!patch) return null
        Object.assign(rec, patch)
        return structuredClone(rec)
      }
    } as never,
    acquire: async (record: Readonly<GroupActivity>) => {
      if (record.id === '0000000000000001') return null
      return {
        authorize: async () => 'allowed',
        deliver: async () => { delivered.push(record.id); return 'sent' },
        release: async () => {}
      }
    }
  })
  const sent = await worker.tick()
  assert.equal(sent, 1)
  assert.deepEqual(delivered, ['0000000000000002'])
  assert.equal(state.records.find(r => r.id === '0000000000000001')?.state, 'pending')
  assert.equal(state.records.find(r => r.id === '0000000000000002')?.state, 'completed')
  await worker.close()
})

test('switchTTSSource rule requires master permission and 2027 billing catalog resolves', () => {
  const rules = buildYunzaiChatRules('at', ['chat'])
  const switchRule = rules.find(r => r.fnc === 'switchTTSSource')
  assert.equal(switchRule?.permission, 'master')
  assert.equal(deepSeekBillingPeriod(new Date('2027-01-04T01:00:00Z')), 'peak')
  assert.equal(resolveModelPriceSnapshot('deepseek-flash', new Date('2026-12-25T04:00:00Z'))?.catalogVersion, 'deepseek-cny-2026-12-25-offpeak')
})
