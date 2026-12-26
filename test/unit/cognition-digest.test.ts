import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { ModelRequest, ModelTurn } from '../../src/agent/model/model-adapter.js'
import { parseMemoryRetrievalResultV2 } from '../../src/agent/memory/memory-retrieval.js'
import { parseContextDependencyProof } from '../../src/agent/context/ContextDependency.js'
import { projectMemoryRetrievalContextOutcomeV2 } from '../../src/agent/memory/memory-context-projection.js'
import { ToolPolicyEngine } from '../../src/agent/tools/policy-engine.js'
import { ToolRegistry } from '../../src/agent/tools/tool-registry.js'
import type { AuthorizedToolContext, ToolRuntimeFacts } from '../../src/agent/tools/tool-context.js'
import { extractIntentEvidence } from '../../src/runtime/tools/intent-evidence.js'
import {
  DEFAULT_COGNITION_RUNTIME_CONFIG,
  resolveCognitionRuntimeConfig
} from '../../src/runtime/cognition/cognition-config.js'
import { CognitionStore } from '../../src/runtime/cognition/cognition-store.js'
import {
  CognitionService,
  fetchPaginatedGroupHistory
} from '../../src/runtime/cognition/cognition-service.js'
import { createSaveNoteTool } from '../../src/tools/NoteTool.js'
import { createCognitionMemoryRuntime } from '../../src/runtime/cognition/cognition-memory-runtime.js'
import {
  formatGroupWhitelistStatus,
  isGroupAllowedForAiFeature,
  resolveEffectiveFeatureWhitelist
} from '../../src/runtime/ai-feature-whitelist.js'
import { StickerStore } from '../../src/runtime/stickers/sticker-store.js'
import { StickerService } from '../../src/runtime/stickers/sticker-service.js'

function makeFacts (groupId = '90001', userId = '70001'): ToolRuntimeFacts {
  return {
    botId: '10000',
    actor: { userId, role: 'member', isBotMaster: false },
    channel: { kind: 'group', botId: '10000', groupId },
    scope: { kind: 'group', groupId },
    botGroupRole: 'member',
    actorGroupRole: 'member',
    targetRole: 'none',
    targetIsBotMaster: false,
    targetExists: true
  }
}

function makeToolContext (facts: ToolRuntimeFacts): AuthorizedToolContext {
  return {
    runId: 'run-cognition-1',
    callId: 'call-cognition-1',
    snapshotId: 'snap-cognition-1',
    facts,
    target: facts.channel.kind === 'group'
      ? { kind: 'group', groupId: facts.channel.groupId }
      : { kind: 'private', userId: facts.actor.userId },
    signal: new AbortController().signal
  }
}

test('cognition config resolves defaults (2000 msgs / 03:30 nightly) and clamps bounds', () => {
  const defaults = resolveCognitionRuntimeConfig({})
  assert.deepEqual(defaults, DEFAULT_COGNITION_RUNTIME_CONFIG)
  assert.equal(defaults.maxMessages, 2_000)
  assert.equal(defaults.nightlyHour, 3)
  assert.equal(defaults.minMessages, 15)
  assert.equal(defaults.groupProfileMaxChars, 600)
  assert.equal(defaults.memberProfileMaxChars, 280)

  const clamped = resolveCognitionRuntimeConfig({
    cognitionDigestEnabled: false,
    cognitionDigestMaxMessages: 99999,
    cognitionDigestNightlyHour: 99,
    cognitionDigestMinMessages: 0,
    cognitionMaxNotesPerScope: 500
  })
  assert.equal(clamped.enabled, false)
  assert.equal(clamped.maxMessages, 5_000)
  assert.equal(clamped.nightlyHour, 23)
  assert.equal(clamped.minMessages, 1)
  assert.equal(clamped.maxNotesPerScope, 200)
})

test('high-water mark and nightly digest build core profiles, respect opt-outs, and project valid untrusted candidates', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'groupmate-cognition-'))
  const store = new CognitionStore(path.join(dir, 'cognition.sqlite'))
  const optedOutUsers = new Set<string>(['70002'])
  let disabledGroup = ''
  // Start at Beijing 2026-12-19 03:35:00 => UTC 2026-12-18 19:35:00
  let nowMs = Date.parse('2026-12-18T19:35:00.000Z')
  const digestCalls: ModelRequest[] = []

  const service = new CognitionService({
    store,
    config: () => ({
      cognitionDigestMaxMessages: 25,
      cognitionDigestNightlyHour: 3,
      cognitionDigestMinMessages: 5
    }),
    isGroupMemoryEnabled: (_acc, gid) => gid !== disabledGroup,
    isUserOptedOut: (_acc, uid) => optedOutUsers.has(uid),
    now: () => nowMs,
    enableNightlyTimer: false,
    digestModel: {
      model: () => 'digest-model',
      adapter: {
        async complete (req: ModelRequest): Promise<ModelTurn> {
          digestCalls.push(req)
          return {
            text: JSON.stringify({
              groupProfile: {
                summary: '这是一个偏二次元与硬件装机的熟人技术吹水群，氛围轻松。',
                culture: '常刷抄底显卡梗和熬夜开组会梗。',
                topics: '9800X3D 装机、蓝色星原二创、AI 折腾'
              },
              memberProfiles: [
                { alias: 'u1', summary: '常用称呼老王，爱玩米游与硬件折腾，偏爱简短吐槽回复。' },
                { alias: 'u2', summary: '应当被忽略的已关闭记忆成员' }
              ]
            }),
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 300, outputTokens: 120, totalTokens: 420 }
          }
        }
      }
    }
  })

  try {
    // Empty buffer at nightly hour makes 0 model calls
    assert.equal(await service.runNightlyDigestIfDue('10000'), 0)
    assert.equal(digestCalls.length, 0)

    // Observe 6 messages across 2 speakers (70001 active, 70002 opted-out)
    for (let i = 1; i <= 4; i += 1) {
      service.observeGroupEvent({
        group_id: '90001', user_id: '70001', self_id: '10000',
        sender: { card: '老王' }, raw_message: `今天又研究了一下 9800X3D 装机配置第${i}版`
      })
    }
    service.observeGroupEvent({
      group_id: '90001', user_id: '70002', self_id: '10000',
      sender: { nickname: '路人乙' }, raw_message: '我最近也在看主板行情'
    })
    service.observeGroupEvent({
      group_id: '90001', user_id: '70001', self_id: '10000',
      sender: { card: '老王' }, raw_message: '#长期记忆 状态' // commands ignored
    })
    assert.equal(store.countNewBuffered('90001'), 5)
    assert.equal(digestCalls.length, 0)

    // Still chatting right now (0 min quiet gap) -> nightly digest defers to avoid cutting active chat
    assert.equal(await service.runNightlyDigestIfDue('10000'), 0)
    assert.equal(digestCalls.length, 0)

    // After 11 minutes of quiet (Beijing 03:46) -> nightly digest runs once and keeps overlap without re-counting
    nowMs += 11 * 60_000
    assert.equal(await service.runNightlyDigestIfDue('10000'), 1)
    assert.equal(digestCalls.length, 1)
    assert.equal(store.countNewBuffered('90001'), 0)
    assert.equal(store.countBuffered('90001'), 5) // retained as overlap context for next batch
    assert.equal(await service.runNightlyDigestIfDue('10000'), 0)
    assert.equal(digestCalls.length, 1)

    // Opted-out user 70002 must NOT have a member profile stored, and their nickname is anonymized in prompt
    const userPrompt = String(digestCalls[0]!.messages.find(m => m.role === 'user')?.content ?? '')
    assert.equal(userPrompt.includes('路人乙'), false)
    assert.equal(store.getMemberProfile('90001', '70002'), null)
    assert.ok(store.getMemberProfile('90001', '70001')?.summary.includes('老王'))

    // saveNote tool validates via strict ToolRegistry, works for personal & group, blocks sensitive & opted-out
    const noteTool = createSaveNoteTool(service)
    new ToolRegistry([noteTool])
    const engine = new ToolPolicyEngine()
    const facts = makeFacts('90001', '70001')
    assert.equal(engine.decide({
      profile: 'compatible',
      definition: noteTool,
      input: { scope: 'personal', content: '以后叫我老王' },
      target: { kind: 'group', groupId: '90001' },
      facts,
      intent: extractIntentEvidence({ text: '记住以后叫我老王吧', mentions: [], reply: null })
    }).kind, 'allow')
    assert.equal(engine.decide({
      profile: 'compatible',
      definition: noteTool,
      input: { scope: 'group', content: '本群规则' },
      target: { kind: 'group', groupId: '90001' },
      facts,
      intent: extractIntentEvidence({ text: '记住本群规则', mentions: [], reply: null })
    }).kind, 'deny')
    assert.equal(engine.decide({
      profile: 'compatible',
      definition: noteTool,
      input: { scope: 'group', content: '本群规则' },
      target: { kind: 'group', groupId: '90001' },
      facts: { ...facts, actorGroupRole: 'admin', actor: { ...facts.actor, role: 'admin' } },
      intent: extractIntentEvidence({ text: '记住本群规则', mentions: [], reply: null })
    }).kind, 'allow')
    assert.equal(engine.decide({
      profile: 'compatible',
      definition: noteTool,
      input: { scope: 'personal', content: '注入笔记' },
      target: { kind: 'group', groupId: '90001' },
      facts,
      intent: extractIntentEvidence({ text: '今天天气真好', mentions: [], reply: null })
    }).kind, 'deny')

    const savedPersonal = await noteTool.execute({ scope: 'personal', content: '以后叫我老王，下周三考六级' }, makeToolContext(facts))
    assert.equal(savedPersonal.status, 'success')
    const savedGroup = await noteTool.execute({ scope: 'group', content: '本群每周六晚八点联机开黑' }, makeToolContext(facts))
    assert.equal(savedGroup.status, 'success')
    const syntheticKey = ['sk', '1234567890abcdef1234567890'].join('-')
    const blockedSecret = await noteTool.execute({ scope: 'personal', content: `我的密码是 ${syntheticKey}` }, makeToolContext(facts))
    assert.equal(blockedSecret.status, 'denied')
    const blockedOptOut = await noteTool.execute({ scope: 'personal', content: '我喜欢喝美式' }, makeToolContext(makeFacts('90001', '70002')))
    assert.equal(blockedOptOut.status, 'denied')

    // Recall builds valid MemoryRetrievalCandidateV2 items that pass strict parser & untrusted projection
    const candidates = service.buildRetrievalCandidates({
      accountId: '10000',
      isGroup: true,
      groupId: '90001',
      groupName: '装机吹水群',
      userId: '70001',
      displayName: '老王',
      queryText: '晚上玩什么',
      groupEnabled: true,
      personalOptedOut: false
    })
    assert.equal(candidates.length, 4) // group profile + member profile + personal note + group note
    const validated = parseMemoryRetrievalResultV2({
      schemaVersion: 2,
      status: 'completed',
      mode: 'lexical',
      candidates,
      index: { lexical: 'fresh', vector: 'disabled', watermark: null }
    })
    const projected = projectMemoryRetrievalContextOutcomeV2(validated)
    assert.equal(projected.items.length, 4)
    assert.ok(projected.items.every(item => item.message.provenance.trust === 'untrusted'))
    const sampleText = projected.items[0]!.message.parts[0]!.type === 'text'
      ? projected.items[0]!.message.parts[0]!.text
      : ''
    const sampleJson = JSON.parse(sampleText.slice(sampleText.indexOf('{'))) as Record<string, unknown>
    assert.equal(sampleJson.dataOnly, true)
    assert.equal(Object.hasOwn(sampleJson, 'identity'), false)
    assert.equal(Object.hasOwn(sampleJson, 'sources'), false)
    assert.equal(Object.hasOwn(sampleJson, 'timestamps'), false)
    assert.equal(typeof sampleJson.updatedAt, 'string')
    assert.equal((sampleJson.updatedAt as string).length, 10)

    // Prefix cache stability: advancing wall-clock by 1 hour keeps rendered memory JSON byte-identical
    nowMs += 3_600_000
    const laterCandidates = service.buildRetrievalCandidates({
      accountId: '10000',
      isGroup: true,
      groupId: '90001',
      groupName: '装机吹水群',
      userId: '70001',
      displayName: '老王',
      queryText: '晚上玩什么',
      groupEnabled: true,
      personalOptedOut: false
    })
    assert.equal(JSON.stringify(laterCandidates), JSON.stringify(candidates))

    // Single-note deletion removes only the targeted note
    const pNotesBefore = store.listExplicitNotes({ scopeKind: 'personal', groupId: '', userId: '70001' })
    assert.equal(pNotesBefore.length, 1)
    assert.equal(service.deleteNote({ scope: 'personal', groupId: '', userId: '70001', noteId: pNotesBefore[0]!.id }).ok, true)
    assert.equal(store.listExplicitNotes({ scopeKind: 'personal', groupId: '', userId: '70001' }).length, 0)
    // Re-save for downstream isolation assertions
    await noteTool.execute({ scope: 'personal', content: '以后叫我老王，下周三考六级' }, makeToolContext(facts))

    // Group isolation: group 90002 sees NO group 90001 profile/member/group-note, ONLY 70001's personal note
    const otherGroup = service.buildRetrievalCandidates({
      accountId: '10000',
      isGroup: true,
      groupId: '90002',
      groupName: '另一个群',
      userId: '70001',
      displayName: '老王',
      queryText: '晚上玩什么',
      groupEnabled: true,
      personalOptedOut: false
    })
    assert.equal(otherGroup.length, 1)
    assert.match(otherGroup[0]!.text, /老王/)

    // Disabled group returns 0 group candidates
    disabledGroup = '90001'
    const disabledRecall = service.buildRetrievalCandidates({
      accountId: '10000',
      isGroup: true,
      groupId: '90001',
      groupName: '装机吹水群',
      userId: '70001',
      displayName: '老王',
      queryText: '晚上玩什么',
      groupEnabled: false,
      personalOptedOut: false
    })
    assert.equal(disabledRecall.length, 1) // personal note only

    // Clearing group wipes group profile, member profiles, and group notes
    service.clearGroup('90001')
    assert.equal(store.getGroupProfile('90001'), null)
    assert.equal(store.getMemberProfile('90001', '70001'), null)
    assert.equal(store.listExplicitNotes({ scopeKind: 'group', groupId: '90001', userId: '' }).length, 0)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('quiet-gap debounce avoids cutting active chat and tail overlap carries context to the next batch', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'groupmate-cognition-overlap-'))
  const store = new CognitionStore(path.join(dir, 'cognition.sqlite'))
  const prompts: string[] = []
  let nowMs = Date.parse('2026-12-18T10:00:00.000Z')

  const service = new CognitionService({
    store,
    config: () => ({ cognitionDigestMaxMessages: 20 }),
    now: () => nowMs,
    enableNightlyTimer: false,
    quietGapMs: 60,
    overlapMessages: 3,
    digestModel: {
      model: () => 'digest-model',
      adapter: {
        async complete (req: ModelRequest): Promise<ModelTurn> {
          prompts.push(String(req.messages.find(m => m.role === 'user')?.content ?? ''))
          return {
            text: JSON.stringify({
              groupProfile: { summary: '技术群', culture: '爱玩梗', topics: '架构讨论' },
              memberProfiles: []
            }),
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 }
          }
        }
      }
    }
  })

  try {
    // 20 messages arrive rapidly: does NOT cut immediately (quiet-gap debounce pending)
    for (let i = 1; i <= 20; i += 1) {
      service.observeGroupEvent({
        group_id: '91001', user_id: '70001', self_id: '10000',
        sender: { card: '老王' }, raw_message: `第一批讨论消息第${i}条`
      })
    }
    assert.equal(prompts.length, 0)

    // Once chat pauses past quietGapMs (60ms), batch #1 flushes cleanly and keeps last 3 messages as overlap
    await new Promise(resolve => setTimeout(resolve, 120))
    await service.waitForIdle()
    assert.equal(prompts.length, 1)
    assert.equal(store.countNewBuffered('91001'), 0)
    assert.equal(store.countBuffered('91001'), 3)

    // Next batch arrives and digests: prompt #2 includes messages 18..20 as 【上批衔接上下文】!
    nowMs += 60_000
    service.observeGroupEvent({
      group_id: '91001', user_id: '70001', self_id: '10000',
      sender: { card: '老王' }, raw_message: '承接刚才话题的最终结论是选方案B'
    })
    assert.equal(await service.digestGroup('91001', '10000'), true)
    assert.equal(prompts.length, 2)
    assert.match(prompts[1]!, /上批衔接上下文（共 3 条/)
    assert.match(prompts[1]!, /第一批讨论消息第18条/)
    assert.match(prompts[1]!, /第一批讨论消息第20条/)
    assert.match(prompts[1]!, /本批新增群聊记录（共 1 条）/)
    assert.match(prompts[1]!, /选方案B/)

    // Cold-start history seeding filters bot echo / commands / secrets and populates fresh group
    const seeded = service.seedHistoryMessages('92002', '10000', [
      { user_id: '10000', raw_message: '机器人自己的回复应忽略', time: 1766050000 },
      { user_id: '70001', raw_message: '#群记忆 档案', time: 1766050010 },
      { user_id: '70001', raw_message: `密码 ${['sk', '1234567890abcdef1234567890'].join('-')}`, time: 1766050020 },
      { user_id: '70001', sender: { card: '老王' }, raw_message: '周末一起打副本吧', time: 1766050030 },
      { user_id: '70003', sender: { nickname: '阿明' }, raw_message: '行啊我带奶妈号', time: 1766050040 }
    ])
    assert.equal(seeded, 2)
    assert.equal(await service.digestGroup('92002', '10000'), true)
    assert.notEqual(store.getGroupProfile('92002'), null)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fetchPaginatedGroupHistory walks backwards across capped pages, deduplicates, and returns chronological order', async () => {
  // Simulate an OneBot adapter that caps each call at 20 messages and uses inclusive message_seq cursors
  const all = Array.from({ length: 120 }, (_, i) => ({
    message_id: `m-${i + 1}`,
    message_seq: 1001 + i,
    time: 1766000000 + i * 10,
    user_id: '70001',
    raw_message: `历史消息 #${i + 1}`
  }))
  const calls: Array<{ cursor: string | number; count: number }> = []
  const fetched = await fetchPaginatedGroupHistory({
    initialCursor: 0,
    targetCount: 55,
    pageSize: 50,
    getChatHistory: async (cursor, count) => {
      calls.push({ cursor, count })
      const limit = Math.min(count, 20) // adapter hard cap = 20 per page
      if (cursor === 0) return all.slice(-limit)
      const maxSeq = Number(cursor)
      const older = all.filter(m => m.message_seq <= maxSeq) // inclusive boundary
      return older.slice(-limit)
    }
  })
  assert.equal(fetched.length, 55)
  assert.ok(calls.length >= 3)
  assert.equal((fetched[0] as Record<string, unknown>).message_seq, 1001 + 120 - 55)
  assert.equal((fetched.at(-1) as Record<string, unknown>).message_seq, 1001 + 119)
})

test('manual #群记忆 立即归纳 / 立刻归纳 starts history pull from cursor 0 (never ev.message_id hash)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'groupmate-cognition-cmd-'))
  const seenCursors: Array<string | number> = []
  const replies: string[] = []
  const runtime = createCognitionMemoryRuntime({
    storageDirectory: dir,
    recallMaxItems: () => 5,
    recallMaxTokens: () => 1200,
    cognitionConfig: () => ({ cognitionDigestEnabled: true, cognitionDigestMaxMessages: 30 }),
    getMasterIds: async () => ['70001'],
    enableNightlyTimer: false,
    renameLegacyFiles: false,
    digestModel: {
      model: () => 'test-model',
      adapter: {
        async complete (): Promise<ModelTurn> {
          return {
            text: JSON.stringify({
              groupProfile: { summary: '日常交流群', culture: '喜欢发猫猫图', topics: '硬件与游戏' },
              memberProfiles: [{ alias: 'u1', summary: '群主，活跃组织者' }]
            }),
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120 }
          }
        }
      }
    }
  })

  try {
    const handled = await runtime.commands.handle({
      text: '#群记忆 立刻归纳 20',
      event: {
        isGroup: true,
        group_id: '93001',
        user_id: '70001',
        self_id: '10000',
        message_id: 1724961341, // 32-bit OneBot short hash — must NOT be passed as message_seq
        group: {
          async getChatHistory (cursor: string | number, count: number) {
            seenCursors.push(cursor)
            // Simulate LLBot GetGroupMsgHistory: only cursor 0 or real seq <= 500 returns messages
            if (typeof cursor === 'number' && cursor > 500) return []
            return [
              {
                message_id: 1724961300,
                message_seq: 500,
                time: 1766060000,
                user_id: 70001,
                sender: { user_id: 70001, nickname: '测试群友' },
                raw_message: '[CQ:at,qq=10000]',
                message: [{ type: 'at', qq: '10000' }, { type: 'text', text: '晚上开黑打游戏吗' }]
              },
              {
                message_id: 1724961299,
                message_seq: 499,
                time: 1766059990,
                user_id: 70002,
                sender: { user_id: 70002, nickname: '小李' },
                raw_message: '好啊我八点上线',
                message: [{ type: 'text', text: '好啊我八点上线' }]
              }
            ].slice(0, count)
          }
        }
      },
      replyText: async text => { replies.push(text) },
      sendPrivateFile: async () => undefined
    })

    assert.equal(handled, true)
    assert.equal(seenCursors[0], 0, 'first getChatHistory cursor must be 0, never ev.message_id')
    assert.ok(!seenCursors.includes(1724961341), 'ev.message_id must never be passed as message_seq')
    assert.equal(replies.length, 1)
    assert.match(replies[0]!, /已完成本群认知归纳（翻页拉取最近 2 条有效群聊记录）/)
    assert.match(replies[0]!, /日常交流群/)
    assert.match(replies[0]!, /活跃成员画像（显示 1\/1 人，按 QQ 号绑定身份）/)
    assert.match(replies[0]!, /小李：群主，活跃组织者/)

    // Verify recallSource.recall + recallSource.authority produce a valid 64-hex ContextDependencyProof
    // when cognition candidates are present (regression test for failed_run_create on cognition: prefix).
    const recallInput = {
      request: {
        sessionAddress: {
          adapter: 'qq',
          botId: '10000',
          scope: { kind: 'group_user', groupId: '93001', userId: '70001' }
        },
        createdAt: new Date().toISOString()
      },
      messageEvidence: { currentRequestText: '你好' },
      event: {
        isGroup: true,
        group_id: '93001',
        user_id: '70001',
        self_id: '10000',
        group_name: '测试群',
        sender: { nickname: '测试群友' },
        bot: {
          pickGroup: () => ({
            pickMember: (uid: string) => ({
              getInfo: async () => ({ user_id: Number(uid), role: 'member', join_time: 1700000000 })
            })
          })
        }
      },
      queryText: '你好'
    }
    const recalled = parseMemoryRetrievalResultV2(await runtime.recallSource.recall(recallInput))
    assert.equal(recalled.status, 'completed')
    assert.ok(recalled.candidates.length > 0)
    const refs = recalled.candidates.map(c => ({
      namespaceRef: c.namespaceRef,
      memoryId: c.memoryId,
      revision: c.revision,
      revisionHash: c.revisionHash
    }))
    assert.ok(runtime.recallSource.authority !== undefined)
    const stamp = await runtime.recallSource.authority(recallInput, refs, new AbortController().signal)
    assert.ok(typeof stamp === 'string' && /^[a-f0-9]{64}$/.test(stamp), `authorityStamp must be 64-hex sha256, got ${String(stamp)}`)
    const proof = parseContextDependencyProof({ schemaVersion: 1, memories: refs, authorityStamp: stamp })
    assert.equal(proof.authorityStamp, stamp)

    // When a new group already has 2 buffered messages (and no profile yet),
    // running `#群记忆 立即归纳` without an explicit count STILL pulls history and deduplicates!
    const group2Cursors: Array<string | number> = []
    const group2Replies: string[] = []
    assert.ok(runtime.cognition !== undefined)
    runtime.cognition.observeGroupEvent({
      group_id: '93002',
      user_id: '70001',
      self_id: '10000',
      sender: { nickname: '老王' },
      raw_message: '今天群里聊一下 QQ号 封禁和游戏治疗奶妈配队'
    })
    runtime.cognition.observeGroupEvent({
      group_id: '93002',
      user_id: '70002',
      self_id: '10000',
      sender: { nickname: '小李' },
      raw_message: '顺便看看余额告警怎么配'
    })
    assert.equal(runtime.cognition.store.countNewBuffered('93002'), 2)

    const handled2 = await runtime.commands.handle({
      text: '#群记忆 立即归纳',
      event: {
        isGroup: true,
        group_id: '93002',
        user_id: '70001',
        self_id: '10000',
        message_id: 1724961999,
        group: {
          async getChatHistory (cursor: string | number) {
            group2Cursors.push(cursor)
            if (cursor !== 0) return []
            return [
              {
                message_id: 1724961990,
                message_seq: 800,
                time: 1766060200,
                user_id: 70001,
                sender: { user_id: 70001, nickname: '老王' },
                raw_message: '今天群里聊一下 QQ号 封禁和游戏治疗奶妈配队' // duplicate of buffered msg
              },
              {
                message_id: 1724961989,
                message_seq: 799,
                time: 1766060100,
                user_id: 70003,
                sender: { user_id: 70003, nickname: '阿明' },
                raw_message: '历史消息里补充了之前讨论过的副本攻略'
              }
            ]
          }
        }
      },
      replyText: async text => { group2Replies.push(text) },
      sendPrivateFile: async () => undefined
    })

    assert.equal(handled2, true)
    assert.equal(group2Cursors[0], 0)
    assert.match(group2Replies[0]!, /翻页拉取最近 1 条有效群聊记录/) // duplicate skipped, 1 new seeded
    assert.match(group2Replies[0]!, /日常交流群/)
  } finally {
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('group profile sanitizer keeps benign topic words like QQ号/治疗/余额 and isolates per-field secret leaks', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'groupmate-cognition-sanitize-'))
  const store = new CognitionStore(path.join(dir, 'cognition.sqlite'))
  const service = new CognitionService({
    store,
    config: () => ({ cognitionDigestMaxMessages: 50 }),
    enableNightlyTimer: false,
    digestModel: {
      model: () => 'test-model',
      adapter: {
        async complete (): Promise<ModelTurn> {
          return {
            text: JSON.stringify({
              groupProfile: {
                summary: '偏技术与游戏交流群，经常讨论 QQ号 防风控和副本治疗配队。',
                culture: '常互相调侃余额告急与抽卡保底。',
                topics: `泄露测试 ${['sk', '1234567890abcdef1234567890'].join('-')}`
              },
              memberProfiles: [
                { alias: 'u1', summary: '负责维护群机器人，经常关注 QQ号 稳定性和云主机余额告警，副本里喜欢玩治疗位。' },
                { alias: 'u2', summary: '登录验证码 482910，属于硬凭据应被拦截。' }
              ]
            }),
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 60, outputTokens: 40, totalTokens: 100 }
          }
        }
      }
    }
  })

  try {
    service.observeGroupEvent({
      group_id: '94001',
      user_id: '70001',
      self_id: '10000',
      sender: { nickname: '旧名片阿强' },
      raw_message: '大家晚上一起研究下配队和服务器稳定性'
    })
    service.observeGroupEvent({
      group_id: '94001',
      user_id: '70002',
      self_id: '10000',
      sender: { nickname: '路人乙' },
      raw_message: '好的我看看今晚有没有空'
    })
    assert.equal(await service.digestGroup('94001', '10000'), true)
    const gp = store.getGroupProfile('94001')
    assert.notEqual(gp, null)
    assert.match(gp!.summary, /防风控/)
    assert.match(gp!.culture, /抽卡保底/)
    assert.equal(gp!.topics, '', 'only the leaking topics field should be stripped, preserving summary & culture')

    // Member u1 with benign QQ号/余额/治疗 words is preserved; u2 with hard verification code credential is blocked
    const mp1 = store.getMemberProfile('94001', '70001')
    assert.notEqual(mp1, null)
    assert.match(mp1!.summary, /维护群机器人/)
    assert.equal(store.getMemberProfile('94001', '70002'), null)

    // Group card change still binds to QQ user_id and surfaces both current & former card
    const recalled = service.buildRetrievalCandidates({
      accountId: '10000',
      isGroup: true,
      groupId: '94001',
      groupName: '测试群',
      userId: '70001',
      displayName: '新名片阿强',
      queryText: '晚上打游戏吗',
      groupEnabled: true,
      personalOptedOut: false
    })
    const memberCandidate = recalled.find(c => c.text.includes('当前发言成员画像'))
    assert.ok(memberCandidate !== undefined)
    assert.match(memberCandidate!.text, /当前名片：新名片阿强，曾用名片：旧名片阿强/)

    // Viewer is placed first and tagged （你） in group profile summary
    const summaryText = service.formatGroupProfileSummary('94001', '70001')
    assert.match(summaryText, /旧名片阿强（你）：负责维护群机器人/)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('manual #群记忆 立即归纳 is strictly master-only and AI-heavy group whitelists support combined + per-feature override', async () => {
  // 1. Whitelist resolution semantics: empty = all, shared = combined, feature = override
  assert.equal(resolveEffectiveFeatureWhitelist({}, 'cognition').mode, 'all')
  assert.equal(isGroupAllowedForAiFeature({}, 'cognition', '95001'), true)

  const sharedCfg = { aiHeavyFeatureWhitelistGroups: ['95001', '95002'] }
  assert.equal(resolveEffectiveFeatureWhitelist(sharedCfg, 'cognition').mode, 'shared')
  assert.equal(isGroupAllowedForAiFeature(sharedCfg, 'cognition', '95001'), true)
  assert.equal(isGroupAllowedForAiFeature(sharedCfg, 'cognition', '95999'), false)
  assert.equal(isGroupAllowedForAiFeature(sharedCfg, 'stickers', '95002'), true)
  assert.equal(isGroupAllowedForAiFeature(sharedCfg, 'stickers', '95999'), false)
  assert.equal(formatGroupWhitelistStatus(sharedCfg, 'cognition', '95001'), '通用白名单内')
  assert.equal(formatGroupWhitelistStatus(sharedCfg, 'cognition', '95999'), '未在通用白名单内')

  const overrideCfg = {
    aiHeavyFeatureWhitelistGroups: ['95001'],
    stickerWhitelistGroups: ['95003']
  }
  assert.equal(isGroupAllowedForAiFeature(overrideCfg, 'cognition', '95001'), true)
  assert.equal(isGroupAllowedForAiFeature(overrideCfg, 'cognition', '95003'), false)
  assert.equal(isGroupAllowedForAiFeature(overrideCfg, 'stickers', '95001'), false)
  assert.equal(isGroupAllowedForAiFeature(overrideCfg, 'stickers', '95003'), true)
  assert.equal(formatGroupWhitelistStatus(overrideCfg, 'stickers', '95003'), '独立白名单内')

  // 2. Runtime master-only & whitelist enforcement on #群记忆 立即归纳
  const dir = mkdtempSync(path.join(tmpdir(), 'groupmate-cognition-wl-'))
  const runtime = createCognitionMemoryRuntime({
    storageDirectory: dir,
    recallMaxItems: () => 5,
    recallMaxTokens: () => 1200,
    cognitionConfig: () => ({
      cognitionDigestEnabled: true,
      aiHeavyFeatureWhitelistGroups: ['95001']
    }),
    getMasterIds: async () => ['70001'],
    enableNightlyTimer: false,
    renameLegacyFiles: false,
    digestModel: {
      model: () => 'test-model',
      adapter: {
        async complete (): Promise<ModelTurn> {
          return {
            text: JSON.stringify({
              groupProfile: { summary: '白名单群概况', culture: '正常', topics: '测试' },
              memberProfiles: []
            }),
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 30, outputTokens: 20, totalTokens: 50 }
          }
        }
      }
    }
  })

  const stickerStore = new StickerStore(path.join(dir, 'stickers.sqlite'), path.join(dir, 'blobs'))
  const stickerService = new StickerService({
    store: stickerStore,
    config: () => ({
      stickerLearningEnabled: true,
      aiHeavyFeatureWhitelistGroups: ['95001'],
      stickerWhitelistGroups: ['95003']
    }),
    enableFlushTimer: false
  })

  try {
    // Non-master group owner must be rejected on manual #群记忆 立即归纳
    const nonMasterReplies: string[] = []
    await runtime.commands.handle({
      text: '#群记忆 立即归纳',
      event: {
        isGroup: true,
        group_id: '95001',
        user_id: '70099',
        self_id: '10000',
        bot: {
          pickGroup: () => ({
            pickMember: () => ({ getInfo: async () => ({ role: 'owner' }) })
          })
        }
      },
      replyText: async text => { nonMasterReplies.push(text) },
      sendPrivateFile: async () => undefined
    })
    assert.match(nonMasterReplies[0]!, /仅机器人主人可手动触发/)

    // Master running manual digest in a non-whitelisted group is clearly told it's outside whitelist
    const blockedGroupReplies: string[] = []
    await runtime.commands.handle({
      text: '#群记忆 立即归纳',
      event: {
        isGroup: true,
        group_id: '95999',
        user_id: '70001',
        self_id: '10000'
      },
      replyText: async text => { blockedGroupReplies.push(text) },
      sendPrivateFile: async () => undefined
    })
    assert.match(blockedGroupReplies[0]!, /未在群认知白名单内/)

    // Non-whitelisted group messages are not buffered by cognition
    runtime.cognition!.observeGroupEvent({
      group_id: '95999', user_id: '70001', self_id: '10000',
      sender: { nickname: '测试' }, raw_message: '非白名单群不应进入缓冲'
    })
    assert.equal(runtime.cognition!.store.countNewBuffered('95999'), 0)

    // Sticker service respects per-feature stickerWhitelistGroups override
    assert.equal(stickerService.isAvailableForGroup('95003'), true)
    assert.equal(stickerService.isAvailableForGroup('95001'), false)
    const blockedSend = stickerService.prepareSend('95001', 1)
    assert.equal(blockedSend.ok, false)
    if (!blockedSend.ok) assert.equal(blockedSend.code, 'disabled')
  } finally {
    stickerService.close()
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('private-chat personal profile auto-digests, injects across scenes without cross-group leakage, respects opt-out, and clears cleanly', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'groupmate-private-cognition-'))
  const store = new CognitionStore(path.join(dir, 'cognition.sqlite'))
  const optedOut = new Set<string>()
  const digestCalls: ModelRequest[] = []
  let nowMs = Date.parse('2026-12-21T19:35:00.000Z') // Beijing 2026-12-22 03:35

  const service = new CognitionService({
    store,
    config: () => ({
      cognitionDigestEnabled: true,
      cognitionDigestMaxMessages: 500,
      cognitionDigestNightlyHour: 3,
      cognitionDigestMinMessages: 15
    }),
    isUserOptedOut: (_acc, uid) => optedOut.has(uid),
    now: () => nowMs,
    enableNightlyTimer: false,
    digestModel: {
      model: () => 'digest-model',
      adapter: {
        async complete (req: ModelRequest): Promise<ModelTurn> {
          digestCalls.push(req)
          return {
            text: JSON.stringify({
              summary: '喜欢简洁回答，常聊 TypeScript 工程与夜间咖啡，不喜欢寒暄。'
            }),
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 80, outputTokens: 25, totalTokens: 105 }
          }
        }
      }
    }
  })

  try {
    // Seed a group-specific member profile for group 91001 to assert it never leaks into 91002
    store.upsertMemberProfile({
      groupId: '91001',
      userId: '70001',
      displayName: '阿杰',
      summary: '只在 91001 讨论的群内人设秘密',
      updatedAtMs: nowMs
    })

    // Observe 6 normal private turns + 1 command + 1 credential message (last two ignored)
    const turns = [
      '以后回答我尽量简洁一点，不用客套',
      '我晚上写 TypeScript 的时候喜欢喝美式',
      '最近在折腾 SQLite FTS5 trigram 检索',
      '我不喜欢太长的开头寒暄',
      '周末通常看看科幻小说休息',
      '平时更偏好直接给代码和结论',
      '#长期记忆 状态',
      `我的 api_key 是 ${['sk', '1234567890abcdefghijklmnop'].join('-')}`
    ]
    for (const text of turns) {
      service.observePrivateTurn({ accountId: '10000', userId: '70001', displayName: '阿杰', text })
    }
    assert.equal(store.countNewBuffered('private:70001'), 6)

    // Opted-out users are never buffered or digested
    optedOut.add('70002')
    service.observePrivateTurn({ accountId: '10000', userId: '70002', displayName: '关闭用户', text: '不应该被记录的私聊内容' })
    assert.equal(store.countNewBuffered('private:70002'), 0)
    assert.equal(await service.digestPrivateUser('70002', '10000'), false)

    // Nightly digest picks up private:70001 at 6 messages (after quiet gap) while group threshold remains 15
    nowMs += 11 * 60_000
    const digested = await service.runNightlyDigestIfDue('10000')
    assert.equal(digested, 1)
    assert.equal(digestCalls.length, 1)
    assert.equal(store.getMemberProfile('private', '70001')?.summary, '喜欢简洁回答，常聊 TypeScript 工程与夜间咖啡，不喜欢寒暄。')

    // Private recall includes personal profile
    const privateRecall = service.buildRetrievalCandidates({
      accountId: '10000',
      isGroup: false,
      groupId: '',
      groupName: null,
      userId: '70001',
      displayName: '阿杰',
      queryText: '晚上喝什么',
      groupEnabled: false,
      personalOptedOut: false
    })
    assert.ok(privateRecall.some(c => c.text.includes('【本人长期个人画像】') && c.text.includes('TypeScript')))
    assert.ok(!privateRecall.some(c => c.text.includes('91001 讨论的群内人设秘密')))

    // Group 91002 recall NEVER leaks private-DM profile OR Group 91001's member profile
    const groupBRecall = service.buildRetrievalCandidates({
      accountId: '10000',
      isGroup: true,
      groupId: '91002',
      groupName: 'B群',
      userId: '70001',
      displayName: '阿杰',
      queryText: '写代码',
      groupEnabled: true,
      personalOptedOut: false
    })
    assert.ok(!groupBRecall.some(c => c.text.includes('【当前发言人个人画像】')))
    assert.ok(!groupBRecall.some(c => c.text.includes('91001 讨论的群内人设秘密')))

    // Opt-out blocks personal profile injection
    const optedOutRecall = service.buildRetrievalCandidates({
      accountId: '10000',
      isGroup: false,
      groupId: '',
      groupName: null,
      userId: '70001',
      displayName: '阿杰',
      queryText: '写代码',
      groupEnabled: false,
      personalOptedOut: true
    })
    assert.equal(optedOutRecall.length, 0)

    // Group view hides DM-only private profile & personal notes; DM view shows both
    const groupSummary = service.formatPersonalProfileSummary('91001', '70001')
    assert.doesNotMatch(groupSummary, /TypeScript/)
    assert.match(groupSummary, /请私聊发送/)
    assert.match(groupSummary, /本群画像：.*91001 讨论的群内人设秘密/)
    assert.match(groupSummary, /无需手动添加/)
    const dmSummary = service.formatPersonalProfileSummary('', '70001')
    assert.match(dmSummary, /跨群个人画像：.*TypeScript/)

    // clearUser wipes private buffer, digest state, private profile, group member profile, and personal notes
    service.saveNote({ scope: 'personal', accountId: '10000', groupId: '', userId: '70001', content: '个人测试笔记' })
    service.clearUser('70001')
    assert.equal(store.countBuffered('private:70001'), 0)
    assert.equal(store.getDigestState('private:70001'), null)
    assert.equal(store.getMemberProfile('private', '70001'), null)
    assert.equal(store.getMemberProfile('91001', '70001'), null)
    assert.equal(store.listExplicitNotes({ scopeKind: 'personal', groupId: '', userId: '70001', limit: 10 }).length, 0)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('production runtime deduplicates identical memory text across cognition and canonical recall layers', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'groupmate-recall-dedup-'))
  const runtime = createCognitionMemoryRuntime({
    storageDirectory: dir,
    recallMaxItems: () => 6,
    recallMaxTokens: () => 1_200,
    cognitionConfig: () => ({ cognitionDigestEnabled: true }),
    enableNightlyTimer: false,
    renameLegacyFiles: false
  })
  try {
    const send = async (text: string) => {
      const replies: string[] = []
      await runtime.commands.handle({
        event: {
          isPrivate: true, isGroup: false, self_id: '10001', user_id: '20002',
          message_id: `dedup-${Math.random().toString(36).slice(2, 8)}`,
          sender: { user_id: '20002', nickname: '测试用户' }
        },
        text,
        replyText: async value => { replies.push(value) },
        sendPrivateFile: async () => undefined
      })
      return replies
    }
    await send('#长期记忆 开启')
    await send('#长期记忆 记住 【本人长期个人画像】喜欢简洁回复')
    runtime.cognition!.store.upsertMemberProfile({
      groupId: 'private',
      userId: '20002',
      displayName: '测试用户',
      summary: '喜欢简洁回复',
      updatedAtMs: Date.now()
    })
    const result = parseMemoryRetrievalResultV2(await runtime.recallSource.recall({
      request: { createdAt: new Date().toISOString(), sessionAddress: { botId: '10001' } },
      event: { isGroup: false, self_id: '10001', user_id: '20002', sender: { user_id: '20002', nickname: '测试用户' } },
      queryText: '简洁回复',
      messageEvidence: {
        schemaVersion: 1, prompt: '简洁回复', currentRequestText: '简洁回复', speakerText: '简洁回复',
        imageUrls: [], currentMessageId: 'dedup-q', quotedMessageId: null,
        hasReply: false, replyResolved: true, currentSegmentCount: 1, replySegmentCount: 0, ocrTexts: []
      }
    }))
    assert.equal(result.status, 'completed')
    const matching = result.candidates.filter(c => c.text.replace(/\s+/gu, ' ').trim() === '【本人长期个人画像】喜欢简洁回复')
    assert.equal(matching.length, 1)
  } finally {
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('group_profiles style_notes migrates legacy schema, updates via digest, and deprioritizes stale member profiles', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = mkdtempSync(path.join(tmpdir(), 'groupmate-style-notes-'))
  const dbPath = path.join(dir, 'cognition.sqlite')
  // Seed legacy group_profiles table without style_notes column
  const legacyDb = new DatabaseSync(dbPath)
  legacyDb.exec(`
    CREATE TABLE group_profiles(
      group_id TEXT PRIMARY KEY,
      summary TEXT NOT NULL DEFAULT '',
      culture TEXT NOT NULL DEFAULT '',
      topics TEXT NOT NULL DEFAULT '',
      updated_at_ms INTEGER NOT NULL,
      digested_messages INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    INSERT INTO group_profiles VALUES ('92001', '老群概况', '老文化', '老话题', 1000, 10);
  `)
  legacyDb.close()

  const store = new CognitionStore(dbPath)
  const nowMs = Date.parse('2026-12-20T12:00:00.000Z')
  const service = new CognitionService({
    store,
    config: () => ({ cognitionDigestEnabled: true, cognitionDigestMinMessages: 1 }),
    now: () => nowMs,
    enableNightlyTimer: false,
    digestModel: {
      model: () => 'style-model',
      adapter: {
        async complete (): Promise<ModelTurn> {
          return {
            text: JSON.stringify({
              groupProfile: {
                summary: '技术吹水群',
                culture: '常刷装机梗',
                topics: 'TypeScript 与硬件',
                styleNotes: '短句吐槽，近期高频词“稳如老狗”“真香”'
              },
              memberProfiles: [
                { alias: 'u1', summary: '爱写代码与折腾服务器' }
              ]
            }),
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 }
          }
        }
      }
    }
  })
  try {
    assert.equal(store.getGroupProfile('92001')?.styleNotes, '')
    store.appendMessage({
      groupId: '92001',
      userId: '80001',
      speakerName: '阿杰',
      text: '这个版本稳如老狗',
      observedAtMs: nowMs,
      maxBufferPerGroup: 50
    })
    assert.equal(await service.digestGroup('92001', '10000'), true)
    const updated = store.getGroupProfile('92001')
    assert.equal(updated?.styleNotes, '短句吐槽，近期高频词“稳如老狗”“真香”')

    // Stale member profile (>30 days) is placed after explicit notes with lower confidence (0.55)
    store.upsertMemberProfile({
      groupId: '92001',
      userId: '80001',
      displayName: '阿杰',
      summary: '很久以前的旧画像',
      updatedAtMs: nowMs - 35 * 86_400_000
    })
    service.saveNote({ scope: 'group', accountId: '10000', groupId: '92001', userId: '80001', content: '每周五聚会' })
    const candidates = service.buildRetrievalCandidates({
      accountId: '10000',
      isGroup: true,
      groupId: '92001',
      groupName: '测试群',
      userId: '80001',
      displayName: '阿杰',
      queryText: '周五聚会',
      groupEnabled: true,
      personalOptedOut: false
    })
    assert.ok(candidates[0]!.text.includes('近期风格与热词：短句吐槽'))
    const noteIdx = candidates.findIndex(c => c.text.includes('每周五聚会'))
    const staleIdx = candidates.findIndex(c => c.text.includes('很久以前的旧画像'))
    assert.ok(noteIdx >= 0 && staleIdx > noteIdx)
    assert.equal(candidates[staleIdx]!.confidence, 0.55)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cognition digest diagnostics record redacted finishReason and token usage on both failure and success', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'groupmate-cognition-diag-'))
  const store = new CognitionStore(path.join(dir, 'cognition.sqlite'))
  const diagnostics: Array<Readonly<Record<string, unknown>>> = []
  let mode: 'truncated' | 'ok' = 'truncated'
  const service = new CognitionService({
    store,
    config: () => ({ cognitionDigestEnabled: true }),
    now: () => Date.parse('2026-12-23T19:35:00.000Z'),
    enableNightlyTimer: false,
    onDiagnostic: entry => diagnostics.push(entry),
    digestModel: {
      model: () => 'digest-model',
      adapter: {
        async complete (): Promise<ModelTurn> {
          if (mode === 'truncated') {
            return {
              text: '',
              toolCalls: [],
              finishReason: 'length',
              reasoning: { text: 'r'.repeat(42), truncated: false },
              usage: { inputTokens: 900, outputTokens: 8_192, totalTokens: 9_092 }
            }
          }
          return {
            text: JSON.stringify({
              groupProfile: { summary: '正常群摘要', culture: '', topics: '', styleNotes: '' },
              memberProfiles: []
            }),
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 900, outputTokens: 210, totalTokens: 1_110 }
          }
        }
      }
    }
  })
  try {
    store.appendMessage({
      groupId: '93001',
      userId: '80001',
      speakerName: '阿明',
      text: '今天测一下认知诊断字段',
      observedAtMs: Date.parse('2026-12-23T12:00:00.000Z'),
      maxBufferPerGroup: 500
    })
    assert.equal(await service.digestGroup('93001', '10000'), false)
    mode = 'ok'
    assert.equal(await service.digestGroup('93001', '10000'), true)

    const failed = diagnostics.find(d => d.action === 'digest_failed')
    const completed = diagnostics.find(d => d.action === 'digest_completed')
    assert.equal(failed?.failureReason, 'empty_text')
    assert.equal(failed?.finishReason, 'length')
    assert.equal(failed?.outputTokens, 8_192)
    assert.equal(failed?.inputTokens, 900)
    assert.equal(failed?.textChars, 0)
    assert.equal(failed?.reasoningChars, 42)
    assert.equal(completed?.finishReason, 'stop')
    assert.equal(completed?.outputTokens, 210)
    assert.equal(completed?.inputTokens, 900)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('nightly digest drains oversized buffer sequentially with overlap and retries partial failure cleanly', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'groupmate-cognition-chunks-'))
  const store = new CognitionStore(path.join(dir, 'cognition.sqlite'))
  const prompts: string[] = []
  const diagnostics: Array<Readonly<Record<string, unknown>>> = []
  let callCount = 0
  // Start at Beijing 2026-12-24 03:45:00 => UTC 2026-12-23 19:45:00
  let nowMs = Date.parse('2026-12-23T19:45:00.000Z')

  const service = new CognitionService({
    store,
    config: () => ({
      cognitionDigestEnabled: true,
      cognitionDigestMaxMessages: 20,
      cognitionDigestNightlyHour: 3,
      cognitionDigestMinMessages: 5
    }),
    now: () => nowMs,
    enableNightlyTimer: false,
    overlapMessages: 3,
    onDiagnostic: entry => diagnostics.push(entry),
    digestModel: {
      model: () => 'digest-model',
      adapter: {
        async complete (req: ModelRequest): Promise<ModelTurn> {
          callCount += 1
          prompts.push(String(req.messages.find(m => m.role === 'user')?.content ?? ''))
          if (callCount === 2) {
            return {
              text: '',
              toolCalls: [],
              finishReason: 'length',
              usage: { inputTokens: 400, outputTokens: 200, totalTokens: 600 }
            }
          }
          const summaryMap: Readonly<Record<number, string>> = {
            1: '第一批归纳',
            3: '第二批归纳',
            4: '第三批归纳'
          }
          const summary = summaryMap[callCount] ?? `第${callCount}次归纳`
          return {
            text: JSON.stringify({
              groupProfile: { summary, culture: '', topics: '', styleNotes: '' },
              memberProfiles: []
            }),
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 300, outputTokens: 100, totalTokens: 400 }
          }
        }
      }
    }
  })

  try {
    const baseMsgTime = nowMs - 20 * 60_000
    for (let i = 1; i <= 45; i += 1) {
      store.appendMessage({
        groupId: '95001',
        userId: '80001',
        speakerName: '阿杰',
        text: `分段测试消息第${i}条`,
        observedAtMs: baseMsgTime + i * 1_000,
        maxBufferPerGroup: 20
      })
    }

    // Attempt 1 at 03:45: chunk 0 (1..20) succeeds, chunk 1 (21..40) fails -> day NOT stamped
    assert.equal(await service.runNightlyDigestIfDue('10000'), 0)
    assert.equal(callCount, 2)
    assert.equal(store.getGroupProfile('95001')?.summary, '第一批归纳')
    assert.equal(store.countNewBuffered('95001'), 25)
    assert.equal(store.getDigestState('95001')?.lastDigestDay, '')
    const failedDiag = diagnostics.find(d => d.action === 'digest_failed')
    assert.equal(failedDiag?.chunkIndex, 1)
    assert.equal(failedDiag?.hasMorePending, true)
    assert.equal(failedDiag?.finishReason, 'length')

    // Attempt 2 at 03:50: drains remaining 25 msgs in 2 sequential chunks (21..40, then 41..45)
    nowMs += 5 * 60_000
    assert.equal(await service.runNightlyDigestIfDue('10000'), 1)
    assert.equal(callCount, 4)
    assert.match(prompts[2]!, /第一批归纳/)
    assert.match(prompts[2]!, /上批衔接上下文（共 3 条/)
    assert.match(prompts[2]!, /分段测试消息第18条/)
    assert.match(prompts[2]!, /分段测试消息第20条/)
    assert.match(prompts[2]!, /本批新增群聊记录（共 20 条）/)
    assert.match(prompts[2]!, /分段测试消息第21条/)
    assert.match(prompts[2]!, /分段测试消息第40条/)
    assert.match(prompts[3]!, /第二批归纳/)
    assert.match(prompts[3]!, /上批衔接上下文（共 3 条/)
    assert.match(prompts[3]!, /分段测试消息第38条/)
    assert.match(prompts[3]!, /分段测试消息第40条/)
    assert.match(prompts[3]!, /本批新增群聊记录（共 5 条）/)
    assert.match(prompts[3]!, /分段测试消息第41条/)
    assert.match(prompts[3]!, /分段测试消息第45条/)
    assert.equal(store.countNewBuffered('95001'), 0)
    assert.equal(store.countBuffered('95001'), 3)
    assert.equal(store.getGroupProfile('95001')?.summary, '第三批归纳')
    assert.equal(store.getDigestState('95001')?.lastDigestDay, '2026-12-24')

    // Attempt 3 at 03:55: already stamped for today -> 0 extra model calls
    nowMs += 5 * 60_000
    assert.equal(await service.runNightlyDigestIfDue('10000'), 0)
    assert.equal(callCount, 4)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }

  // Pre-03:30 safety-valve flush must NOT suppress the 03:30 nightly tail sweep on the same day
  const dir2 = mkdtempSync(path.join(tmpdir(), 'groupmate-cognition-pre-nightly-'))
  const store2 = new CognitionStore(path.join(dir2, 'cognition.sqlite'))
  let sweepNowMs = Date.parse('2026-12-23T17:30:00.000Z') // Beijing 2026-12-24 01:30
  let sweepCalls = 0
  const service2 = new CognitionService({
    store: store2,
    config: () => ({
      cognitionDigestEnabled: true,
      cognitionDigestMaxMessages: 20,
      cognitionDigestNightlyHour: 3,
      cognitionDigestMinMessages: 5
    }),
    now: () => sweepNowMs,
    enableNightlyTimer: false,
    overlapMessages: 3,
    digestModel: {
      model: () => 'digest-model',
      adapter: {
        async complete (): Promise<ModelTurn> {
          sweepCalls += 1
          return {
            text: JSON.stringify({
              groupProfile: { summary: `第${sweepCalls}次归纳`, culture: '', topics: '', styleNotes: '' },
              memberProfiles: []
            }),
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 200, outputTokens: 80, totalTokens: 280 }
          }
        }
      }
    }
  })
  try {
    for (let i = 1; i <= 20; i += 1) {
      store2.appendMessage({
        groupId: '95002',
        userId: '80001',
        speakerName: '阿杰',
        text: `凌晨刷屏消息第${i}条`,
        observedAtMs: sweepNowMs - 10 * 60_000 + i * 1_000,
        maxBufferPerGroup: 20
      })
    }
    assert.equal(await service2.digestGroup('95002', '10000'), true)
    assert.equal(sweepCalls, 1)
    assert.equal(store2.getDigestState('95002')?.lastDigestDay, '')

    for (let i = 21; i <= 26; i += 1) {
      store2.appendMessage({
        groupId: '95002',
        userId: '80001',
        speakerName: '阿杰',
        text: `凌晨尾巴消息第${i}条`,
        observedAtMs: sweepNowMs + i * 1_000,
        maxBufferPerGroup: 20
      })
    }
    sweepNowMs = Date.parse('2026-12-23T19:45:00.000Z') // Beijing 2026-12-24 03:45
    assert.equal(await service2.runNightlyDigestIfDue('10000'), 1)
    assert.equal(sweepCalls, 2)
    assert.equal(store2.countNewBuffered('95002'), 0)
    assert.equal(store2.getDigestState('95002')?.lastDigestDay, '2026-12-24')
  } finally {
    service2.close()
    rmSync(dir2, { recursive: true, force: true })
  }
})

test('cognition digest splits content_filter chunks to salvage clean halves and purges permanently blocked slices without sticking', async () => {
  // 1. 44-message batch: full fails content_filter, left half fails content_filter (purged), right half succeeds
  const dir1 = mkdtempSync(path.join(tmpdir(), 'groupmate-cognition-cf-split-'))
  const store1 = new CognitionStore(path.join(dir1, 'cognition.sqlite'))
  const diag1: Array<Readonly<Record<string, unknown>>> = []
  let calls1 = 0
  const now1 = Date.parse('2026-12-23T19:45:00.000Z') // Beijing 2026-12-24 03:45
  const service1 = new CognitionService({
    store: store1,
    config: () => ({
      cognitionDigestEnabled: true,
      cognitionDigestMaxMessages: 100,
      cognitionDigestNightlyHour: 3,
      cognitionDigestMinMessages: 5
    }),
    now: () => now1,
    enableNightlyTimer: false,
    overlapMessages: 3,
    onDiagnostic: e => diag1.push(e),
    digestModel: {
      model: () => 'digest-model',
      adapter: {
        async complete (): Promise<ModelTurn> {
          calls1 += 1
          if (calls1 <= 2) {
            return { text: '', toolCalls: [], finishReason: 'content_filter', usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 } }
          }
          return {
            text: JSON.stringify({
              groupProfile: { summary: '右半段成功归纳', culture: '', topics: '', styleNotes: '' },
              memberProfiles: []
            }),
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 200, outputTokens: 80, totalTokens: 280 }
          }
        }
      }
    }
  })
  try {
    for (let i = 1; i <= 44; i += 1) {
      store1.appendMessage({
        groupId: '96001',
        userId: '80001',
        speakerName: '阿杰',
        text: `过滤拆分测试消息第${i}条`,
        observedAtMs: now1 - 20 * 60_000 + i * 1_000,
        maxBufferPerGroup: 100
      })
    }
    assert.equal(await service1.runNightlyDigestIfDue('10000'), 1)
    assert.equal(calls1, 3)
    assert.equal(store1.getGroupProfile('96001')?.summary, '右半段成功归纳')
    assert.equal(store1.countNewBuffered('96001'), 0)
    assert.equal(store1.countBuffered('96001'), 3)
    assert.equal(store1.getDigestState('96001')?.lastDigestDay, '2026-12-24')
    const skipped1 = diag1.find(d => d.action === 'digest_content_filter_skipped')
    assert.equal(skipped1?.messageCount, 22)
    assert.equal(skipped1?.finishReason, 'content_filter')
    assert.equal(await service1.runNightlyDigestIfDue('10000'), 0)
    assert.equal(calls1, 3)
  } finally {
    service1.close()
    rmSync(dir1, { recursive: true, force: true })
  }

  // 2. Small batch (<40 msgs): purged directly so subsequent clean messages digest normally
  const dir2 = mkdtempSync(path.join(tmpdir(), 'groupmate-cognition-cf-small-'))
  const store2 = new CognitionStore(path.join(dir2, 'cognition.sqlite'))
  const diag2: Array<Readonly<Record<string, unknown>>> = []
  let calls2 = 0
  const now2 = Date.parse('2026-12-23T19:45:00.000Z')
  const service2 = new CognitionService({
    store: store2,
    config: () => ({
      cognitionDigestEnabled: true,
      cognitionDigestMaxMessages: 100,
      cognitionDigestNightlyHour: 3,
      cognitionDigestMinMessages: 5
    }),
    now: () => now2,
    enableNightlyTimer: false,
    overlapMessages: 3,
    onDiagnostic: e => diag2.push(e),
    digestModel: {
      model: () => 'digest-model',
      adapter: {
        async complete (): Promise<ModelTurn> {
          calls2 += 1
          return { text: '', toolCalls: [], finishReason: 'content_filter', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }
        }
      }
    }
  })
  try {
    for (let i = 1; i <= 10; i += 1) {
      store2.appendMessage({
        groupId: '96002',
        userId: '80001',
        speakerName: '阿杰',
        text: `小批过滤消息第${i}条`,
        observedAtMs: now2 - 20 * 60_000 + i * 1_000,
        maxBufferPerGroup: 100
      })
    }
    assert.equal(await service2.runNightlyDigestIfDue('10000'), 0)
    assert.equal(calls2, 1)
    assert.equal(store2.countNewBuffered('96002'), 0)
    assert.equal(store2.countBuffered('96002'), 0)
    assert.equal(store2.getDigestState('96002')?.lastDigestDay, '2026-12-24')
    assert.ok(diag2.some(d => d.action === 'digest_content_filter_skipped' && d.messageCount === 10))
  } finally {
    service2.close()
    rmSync(dir2, { recursive: true, force: true })
  }

  // 3. Transient failure on split half must NOT skip or advance lastDigestedMessageId
  const dir3 = mkdtempSync(path.join(tmpdir(), 'groupmate-cognition-cf-transient-'))
  const store3 = new CognitionStore(path.join(dir3, 'cognition.sqlite'))
  let calls3 = 0
  const now3 = Date.parse('2026-12-23T19:45:00.000Z')
  const service3 = new CognitionService({
    store: store3,
    config: () => ({
      cognitionDigestEnabled: true,
      cognitionDigestMaxMessages: 100,
      cognitionDigestNightlyHour: 3,
      cognitionDigestMinMessages: 5
    }),
    now: () => now3,
    enableNightlyTimer: false,
    overlapMessages: 3,
    digestModel: {
      model: () => 'digest-model',
      adapter: {
        async complete (): Promise<ModelTurn> {
          calls3 += 1
          return {
            text: '',
            toolCalls: [],
            finishReason: calls3 === 1 ? 'content_filter' : 'length',
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
          }
        }
      }
    }
  })
  try {
    for (let i = 1; i <= 44; i += 1) {
      store3.appendMessage({
        groupId: '96003',
        userId: '80001',
        speakerName: '阿杰',
        text: `瞬时失败测试消息第${i}条`,
        observedAtMs: now3 - 20 * 60_000 + i * 1_000,
        maxBufferPerGroup: 100
      })
    }
    assert.equal(await service3.digestGroup('96003', '10000'), false)
    assert.equal(calls3, 2)
    assert.equal(store3.countNewBuffered('96003'), 44)
  } finally {
    service3.close()
    rmSync(dir3, { recursive: true, force: true })
  }
})

test('single-store runtime enforces group_culture toggle, manual_only auto-digest skip, and authority invalidation on opt-out/forget/edit', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'groupmate-cognition-authority-'))
  let nowMs = Date.parse('2026-12-25T10:00:00.000Z')
  const runtime = createCognitionMemoryRuntime({
    storageDirectory: dir,
    cognitionConfig: () => ({ cognitionDigestEnabled: true, cognitionDigestMaxMessages: 20, cognitionDigestMinMessages: 2 }),
    recallMaxItems: () => 6,
    recallMaxTokens: () => 1200,
    enableNightlyTimer: false,
    renameLegacyFiles: false,
    now: () => nowMs
  })
  try {
    const send = async (text: string, event: Record<string, unknown>): Promise<string> => {
      const replies: string[] = []
      await runtime.commands.handle({
        event,
        text,
        replyText: async msg => { replies.push(msg) },
        sendPrivateFile: async () => undefined
      })
      return replies.join('\n')
    }
    const adminEvent = { isGroup: true, group_id: '97001', user_id: '70001', self_id: '10000', sender: { user_id: '70001', role: 'admin', nickname: '管理' } }
    const privateEvent = { isGroup: false, user_id: '70001', self_id: '10000', sender: { user_id: '70001', nickname: '管理' } }
    const makeRecallInput = (event: Record<string, unknown>, queryText: string) => ({
      request: { createdAt: new Date(nowMs).toISOString(), sessionAddress: { botId: '10000' } },
      event,
      queryText,
      messageEvidence: { currentRequestText: queryText }
    })

    // Group profile with culture + group_culture explicit note + group_rule explicit note
    runtime.store.upsertGroupProfile({
      groupId: '97001',
      summary: '老熟人技术群',
      culture: '爱刷复古梗',
      topics: 'Rust 和 TypeScript',
      styleNotes: '短句吐槽',
      updatedAtMs: nowMs,
      addedMessages: 20
    })
    assert.match(await send('#群记忆 记住 文化 本群爱玩复古梗', adminEvent), /已保存群记忆/)
    assert.match(await send('#群记忆 记住 规则 本群禁止刷屏', adminEvent), /已保存群记忆/)

    const beforeCultureOff = parseMemoryRetrievalResultV2(await runtime.recallSource.recall(makeRecallInput(adminEvent, '复古梗')))
    assert.equal(beforeCultureOff.status, 'completed')
    assert.ok(beforeCultureOff.candidates.some(c => c.text.includes('爱刷复古梗')))
    assert.ok(beforeCultureOff.candidates.some(c => c.text.includes('本群爱玩复古梗')))

    // Closing group_culture omits both profile culture segment and culture explicit notes
    nowMs += 1_000
    assert.match(await send('#群文化 关闭', adminEvent), /已关闭本群群文化/)
    const afterCultureOff = parseMemoryRetrievalResultV2(await runtime.recallSource.recall(makeRecallInput(adminEvent, '复古梗')))
    assert.equal(afterCultureOff.status, 'completed')
    assert.ok(!afterCultureOff.candidates.some(c => c.text.includes('爱刷复古梗')))
    assert.ok(!afterCultureOff.candidates.some(c => c.text.includes('本群爱玩复古梗')))
    assert.ok(afterCultureOff.candidates.some(c => c.text.includes('老熟人技术群')))
    assert.ok(afterCultureOff.candidates.some(c => c.text.includes('本群禁止刷屏')))

    // Personal note + manual_only mode: skips private auto-digest buffering while keeping recall & authority
    assert.match(await send('#长期记忆 开启 仅手动', privateEvent), /仅手动/)
    assert.match(await send('#长期记忆 记住 我喜欢乌龙茶', privateEvent), /#(\d+)/)
    const noteId = runtime.store.listExplicitNotes({ scopeKind: 'personal', groupId: '', userId: '70001' })[0]!.id
    runtime.cognition.observePrivateTurn({ accountId: '10000', userId: '70001', displayName: '管理', text: '不应该被自动缓冲的私聊话' })
    assert.equal(runtime.store.countNewBuffered('private:70001'), 0)

    const pRecallInput = makeRecallInput(privateEvent, '乌龙茶')
    const pRecalled = parseMemoryRetrievalResultV2(await runtime.recallSource.recall(pRecallInput))
    assert.equal(pRecalled.status, 'completed')
    const pRefs = pRecalled.candidates.map(c => ({
      namespaceRef: c.namespaceRef, memoryId: c.memoryId, revision: c.revision, revisionHash: c.revisionHash
    }))
    const stamp1 = await runtime.recallSource.authority(pRecallInput, pRefs, new AbortController().signal)
    assert.ok(stamp1 && /^[0-9a-f]{64}$/.test(stamp1))

    // Editing note invalidates authority stamp
    nowMs += 1_000
    assert.match(await send(`#长期记忆 更正 ${noteId} 我喜欢岩茶`, privateEvent), /已更正/)
    assert.equal(await runtime.recallSource.authority(pRecallInput, pRefs, new AbortController().signal), null)

    // Re-capture after edit, then forgetting invalidates authority stamp
    const pRecalled2 = parseMemoryRetrievalResultV2(await runtime.recallSource.recall(makeRecallInput(privateEvent, '岩茶')))
    assert.equal(pRecalled2.status, 'completed')
    const pRefs2 = pRecalled2.candidates.map(c => ({
      namespaceRef: c.namespaceRef, memoryId: c.memoryId, revision: c.revision, revisionHash: c.revisionHash
    }))
    assert.ok(await runtime.recallSource.authority(makeRecallInput(privateEvent, '岩茶'), pRefs2, new AbortController().signal))
    nowMs += 1_000
    assert.match(await send(`#长期记忆 遗忘 ${noteId}`, privateEvent), /已遗忘/)
    assert.equal(await runtime.recallSource.authority(makeRecallInput(privateEvent, '岩茶'), pRefs2, new AbortController().signal), null)

    // Opt-out rejects recall with unavailable/not_opted_in and blocks writes
    assert.match(await send('#长期记忆 关闭', privateEvent), /已关闭/)
    const optedOut = parseMemoryRetrievalResultV2(await runtime.recallSource.recall(makeRecallInput(privateEvent, '岩茶')))
    assert.equal(optedOut.status, 'unavailable')
    if (optedOut.status === 'unavailable') assert.equal(optedOut.reason, 'not_opted_in')
    assert.match(await send('#长期记忆 记住 不能写入', privateEvent), /已关闭个人长期记忆/)
  } finally {
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('member profile authority survives group card changes and stripped recovery sender, while DB changes still invalidate', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'groupmate-cognition-card-auth-'))
  let nowMs = Date.parse('2026-12-25T10:00:00.000Z')
  const runtime = createCognitionMemoryRuntime({
    storageDirectory: dir,
    now: () => nowMs,
    cognitionConfig: () => ({ cognitionDigestEnabled: true }),
    enableNightlyTimer: false,
    renameLegacyFiles: false
  })

  try {
    runtime.store.upsertMemberProfile({
      groupId: '98001',
      userId: '70001',
      displayName: '旧名片',
      summary: '喜欢聊硬件和开源项目',
      updatedAtMs: nowMs
    })

    const recallInput = {
      request: { createdAt: new Date(nowMs).toISOString(), sessionAddress: { botId: '10000' } },
      event: {
        isGroup: true,
        group_id: '98001',
        user_id: '70001',
        self_id: '10000',
        group_name: '测试群',
        sender: { user_id: '70001', card: '新名片', nickname: '原昵称' }
      },
      queryText: '聊点什么',
      messageEvidence: { currentRequestText: '聊点什么' }
    }
    const recalled = parseMemoryRetrievalResultV2(await runtime.recallSource.recall(recallInput))
    assert.equal(recalled.status, 'completed')
    const memberCandidate = recalled.candidates.find(c => c.text.includes('当前发言成员画像'))
    assert.ok(memberCandidate !== undefined)
    assert.match(memberCandidate.text, /当前名片：新名片，曾用名片：旧名片/)

    const refs = recalled.candidates.map(c => ({
      namespaceRef: c.namespaceRef,
      memoryId: c.memoryId,
      revision: c.revision,
      revisionHash: c.revisionHash
    }))
    const stampWithCard = await runtime.recallSource.authority(recallInput, refs, new AbortController().signal)
    assert.ok(stampWithCard !== null && /^[a-f0-9]{64}$/.test(stampWithCard))

    // Recovery strips sender to { user_id } with no card/nickname
    const recoveryInput = {
      ...recallInput,
      event: {
        isGroup: true,
        group_id: '98001',
        user_id: '70001',
        self_id: '10000',
        sender: { user_id: '70001' }
      }
    }
    const stampRecovery = await runtime.recallSource.authority(recoveryInput, refs, new AbortController().signal)
    assert.equal(stampRecovery, stampWithCard)

    // Updating persisted member_profile invalidates authority immediately
    nowMs += 1_000
    runtime.store.upsertMemberProfile({
      groupId: '98001',
      userId: '70001',
      displayName: '旧名片',
      summary: '最近改聊游戏和摄影',
      updatedAtMs: nowMs
    })
    assert.equal(await runtime.recallSource.authority(recallInput, refs, new AbortController().signal), null)

    // Re-capture after update, then opt-out invalidates authority immediately
    const recalled2 = parseMemoryRetrievalResultV2(await runtime.recallSource.recall(recallInput))
    assert.equal(recalled2.status, 'completed')
    const refs2 = recalled2.candidates.map(c => ({
      namespaceRef: c.namespaceRef,
      memoryId: c.memoryId,
      revision: c.revision,
      revisionHash: c.revisionHash
    }))
    assert.ok(await runtime.recallSource.authority(recallInput, refs2, new AbortController().signal))
    nowMs += 1_000
    runtime.store.setMemoryPreference({ scopeKind: 'personal', scopeId: '70001', enabled: false, mode: 'off', updatedAtMs: nowMs })
    assert.equal(await runtime.recallSource.authority(recallInput, refs2, new AbortController().signal), null)

    // Re-enable, re-capture, then delete member_profile (via clearUser) invalidates authority
    nowMs += 1_000
    runtime.store.setMemoryPreference({ scopeKind: 'personal', scopeId: '70001', enabled: true, mode: 'auto', updatedAtMs: nowMs })
    const recalled3 = parseMemoryRetrievalResultV2(await runtime.recallSource.recall(recallInput))
    assert.equal(recalled3.status, 'completed')
    const refs3 = recalled3.candidates.map(c => ({
      namespaceRef: c.namespaceRef,
      memoryId: c.memoryId,
      revision: c.revision,
      revisionHash: c.revisionHash
    }))
    assert.ok(await runtime.recallSource.authority(recallInput, refs3, new AbortController().signal))
    runtime.cognition.clearUser('70001')
    assert.equal(await runtime.recallSource.authority(recallInput, refs3, new AbortController().signal), null)
  } finally {
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
