import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ModelRequest, ModelTurn } from '../../src/agent/model/model-adapter.js'
import { createBymGatekeeper, shouldPreSkipBymGate } from '../../src/runtime/participation/BymGatekeeper.js'
import {
  createYunzaiBymController,
  type BymPolicySnapshot
} from '../../src/runtime/yunzai-bym-controller.js'
import type { PresentationSettings } from '../../src/runtime/presentation/presentation-settings.js'

function stopTurn (text: string): ModelTurn {
  return {
    text,
    toolCalls: [],
    finishReason: 'stop',
    usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 }
  }
}

const dummySettings: PresentationSettings = Object.freeze({
  schemaVersion: 1,
  quoteReply: false,
  enableRobotAt: false,
  enableMarkdown: false,
  enableSuggestedResponses: false,
  forwardReasoning: false,
  forwardToolDetails: false,
  blockWords: Object.freeze([]),
  promptBlockWords: Object.freeze([]),
  tts: Object.freeze({
    enabled: false,
    mode: 'vits-uma-genshin-honkai',
    activeVoice: 'default',
    alsoSendText: false,
    autoFallbackThreshold: 299,
    filter: null,
    azureEmotionEnabled: false
  }),
  picture: Object.freeze({
    userEnabled: false,
    autoEnabled: false,
    autoThreshold: 1_200,
    deviceScaleFactor: 1,
    closeBrowserAfterRender: true,
    showQRCode: false,
    live2d: null
  })
})

const basePolicy: BymPolicySnapshot = Object.freeze({
  enabled: true,
  assistantLabel: '派蒙',
  recognizeLeadingAlias: true,
  ratePercent: 5,
  disabledGroupIds: Object.freeze([]),
  thinkingMode: 'disabled',
  reasoningEffort: 'default',
  preset: '',
  retaliationWords: Object.freeze([]),
  retaliationBlacklistActorIds: Object.freeze([]),
  retaliationPrompt: '',
  retaliationRecallEnabled: false,
  retaliationRecallSeconds: 60,
  smartGateEnabled: true,
  cooldownSeconds: 45,
  gateSampleRate: 50
})

test('BymGatekeeper enforces cooldown, reuses single default model with bounded params, and fails closed', async () => {
  let nowMs = 1_000_000
  const calls: ModelRequest[] = []
  let mode: 'reply' | 'react' | 'invalid' | 'throw' = 'reply'
  const gate = createBymGatekeeper({
    defaultModel: () => 'main-model',
    now: () => nowMs,
    timeoutMs: 500,
    adapter: {
      async complete (req: ModelRequest): Promise<ModelTurn> {
        calls.push(req)
        if (mode === 'throw') throw new Error('network error')
        if (mode === 'invalid') return stopTurn('not json at all')
        if (mode === 'react') return stopTurn('{"shouldReply":false,"action":"react","emoji":"旺柴","reason":"好笑"}')
        return stopTurn('```json\n{"shouldReply":true,"action":"reply","reason":"话题有趣"}\n```')
      }
    }
  })

  assert.equal(gate.canConsider('g1', 45), true)
  gate.recordSpoke('g1')
  assert.equal(gate.canConsider('g1', 45), false)
  nowMs += 45_000
  assert.equal(gate.canConsider('g1', 45), true)

  const reply = await gate.evaluate({
    groupId: 'g1',
    senderName: '小明',
    message: '今天午饭吃什么好',
    recentContext: '小红: 好饿啊',
    assistantLabel: '派蒙'
  })
  assert.equal(reply.action, 'reply')
  assert.equal(reply.shouldReply, true)
  assert.equal(calls[0]!.model, 'main-model')
  assert.equal(calls[0]!.maxOutputTokens, 256)
  assert.equal(calls[0]!.temperature, 0.1)
  assert.equal(calls[0]!.reasoning?.enabled, false)

  mode = 'react'
  const react = await gate.evaluate({
    groupId: 'g1',
    senderName: '小明',
    message: '哈哈哈太离谱了',
    assistantLabel: '派蒙'
  })
  assert.equal(react.action, 'react')
  assert.equal(react.shouldReply, false)
  assert.equal(react.emojiId, '277')
  assert.equal(calls[1]!.model, 'main-model')

  mode = 'invalid'
  assert.equal((await gate.evaluate({ groupId: 'g1', senderName: '小明', message: 'test', assistantLabel: '派蒙' })).action, 'skip')

  mode = 'throw'
  assert.equal((await gate.evaluate({ groupId: 'g1', senderName: '小明', message: 'test', assistantLabel: '派蒙' })).action, 'skip')
})

test('YunzaiBymController smart gate reacts without calling main agent and skips when ratePercent=0', async () => {
  const reactions: string[] = []
  let agentCalls = 0
  let gateCalls = 0
  const gate = createBymGatekeeper({
    defaultModel: () => 'main',
    adapter: {
      async complete (): Promise<ModelTurn> {
        gateCalls += 1
        return stopTurn('{"shouldReply":false,"action":"react","emoji":"赞","reason":"不错"}')
      }
    }
  })

  const makeController = (policy: BymPolicySnapshot) => createYunzaiBymController({
    policy: { snapshot: () => policy },
    random: () => 0.1,
    promptScreening: { isBlocked: async () => false },
    requests: {
      prepare: async () => {
        throw new Error('should not prepare for react decision')
      }
    },
    agent: {
      handleEphemeral: async () => {
        agentCalls += 1
        throw new Error('should not invoke main agent')
      }
    },
    presentationSettings: { load: async () => dummySettings },
    hooks: { forActiveEvent: () => ({} as never) },
    presenter: { present: async () => ({ schemaVersion: 1, outcome: 'complete', deliveries: [] }) },
    completionCoordinator: { complete: async () => ({ schemaVersion: 1, outcome: 'complete', deliveries: [] }) } as never,
    gatekeeper: gate,
    reactToMessage: async (_ev, emojiId) => {
      reactions.push(emojiId)
      return true
    }
  })

  const controller = makeController(basePolicy)
  await controller.bym({
    isGroup: true,
    group_id: 'g-smart',
    self_id: 'bot-1',
    user_id: 'u-1',
    message_id: 'm-1',
    msg: '这个开源项目真好用',
    sender: { user_id: 'u-1', nickname: '阿明' }
  } as never)
  assert.equal(gateCalls, 1)
  assert.deepEqual(reactions, ['76'])
  assert.equal(agentCalls, 0)

  // Immediate second message blocked by cooldown without calling LLM gate again
  await controller.bym({
    isGroup: true,
    group_id: 'g-smart',
    self_id: 'bot-1',
    user_id: 'u-2',
    message_id: 'm-2',
    msg: '我也觉得',
    sender: { user_id: 'u-2', nickname: '阿红' }
  } as never)
  assert.equal(gateCalls, 1)

  // ratePercent: 0 disables cold smart-gate evaluation completely
  const zeroController = makeController({ ...basePolicy, ratePercent: 0 })
  await zeroController.bym({
    isGroup: true,
    group_id: 'g-zero',
    self_id: 'bot-1',
    user_id: 'u-3',
    message_id: 'm-3',
    msg: '测试消息',
    sender: { user_id: 'u-3', nickname: '路人' }
  } as never)
  assert.equal(gateCalls, 1)
})

test('shouldPreSkipBymGate filters low-information messages and echoes without blocking normal chat', () => {
  assert.equal(shouldPreSkipBymGate('。。。'), 'prefilter_empty')
  assert.equal(shouldPreSkipBymGate('[CQ:image,file=abc]'), 'prefilter_empty')
  assert.equal(shouldPreSkipBymGate('😀😀'), 'prefilter_empty')
  assert.equal(shouldPreSkipBymGate('https://example.com/some/path'), 'prefilter_url_only')
  assert.equal(shouldPreSkipBymGate('甲'), 'prefilter_too_short')
  assert.equal(shouldPreSkipBymGate('hi'), 'prefilter_too_short')
  assert.equal(shouldPreSkipBymGate('+1'), 'prefilter_interjection')
  assert.equal(shouldPreSkipBymGate('哈哈哈'), 'prefilter_interjection')
  assert.equal(shouldPreSkipBymGate('6666'), 'prefilter_interjection')
  assert.equal(shouldPreSkipBymGate('好吧'), 'prefilter_interjection')
  assert.equal(shouldPreSkipBymGate('今天真冷', '小明: 今天真冷'), 'prefilter_repeat')
  assert.equal(shouldPreSkipBymGate('今天午饭吃什么好'), null)
  assert.equal(shouldPreSkipBymGate('哈哈哈太离谱了'), null)
  assert.equal(shouldPreSkipBymGate('test'), null)
  assert.equal(shouldPreSkipBymGate('这个开源项目真好用'), null)
  assert.equal(shouldPreSkipBymGate('我也觉得'), null)
  assert.equal(shouldPreSkipBymGate('测试消息'), null)
})

test('YunzaiBymController pre-skips locally without cooldown and logs gate token usage', async () => {
  const diagnostics: Array<Readonly<Record<string, unknown>>> = []
  let gateCalls = 0
  const gate = createBymGatekeeper({
    defaultModel: () => 'main',
    adapter: {
      async complete (): Promise<ModelTurn> {
        gateCalls += 1
        return {
          text: '{"shouldReply":false,"action":"skip","reason":"安静旁观"}',
          toolCalls: [],
          finishReason: 'stop',
          usage: {
            inputTokens: 180,
            outputTokens: 20,
            totalTokens: 200,
            inputCache: { hitTokens: 128, missTokens: 52 }
          }
        }
      }
    }
  })

  const controller = createYunzaiBymController({
    policy: { snapshot: () => basePolicy },
    random: () => 0.1,
    promptScreening: { isBlocked: async () => false },
    requests: { prepare: async () => { throw new Error('unexpected prepare') } },
    agent: { handleEphemeral: async () => { throw new Error('unexpected agent call') } },
    presentationSettings: { load: async () => dummySettings },
    hooks: { forActiveEvent: () => ({} as never) },
    presenter: { present: async () => ({ schemaVersion: 1, outcome: 'complete', deliveries: [] }) },
    completionCoordinator: { complete: async () => ({ schemaVersion: 1, outcome: 'complete', deliveries: [] }) } as never,
    diagnostics: { record: entry => diagnostics.push(entry) },
    gatekeeper: gate
  })

  await controller.bym({
    isGroup: true,
    group_id: 'g-prefilter',
    self_id: 'bot-1',
    user_id: 'u-1',
    message_id: 'm-1',
    msg: '666',
    sender: { user_id: 'u-1', nickname: '阿明' }
  } as never)
  assert.equal(gateCalls, 0)
  assert.equal(diagnostics[0]?.skippedLocal, true)
  assert.equal(diagnostics[0]?.action, 'skip')
  assert.equal(diagnostics[0]?.reason, 'prefilter_interjection')

  // Local pre-skip must not trigger group cooldown for the next substantive message.
  await controller.bym({
    isGroup: true,
    group_id: 'g-prefilter',
    self_id: 'bot-1',
    user_id: 'u-2',
    message_id: 'm-2',
    msg: '大家周末去不去爬山',
    sender: { user_id: 'u-2', nickname: '阿红' }
  } as never)
  assert.equal(gateCalls, 1)
  assert.deepEqual(diagnostics[1], {
    event: 'groupmate.bym.gate',
    action: 'skip',
    reason: '安静旁观',
    inputTokens: 180,
    outputTokens: 20,
    cacheHitTokens: 128,
    cacheMissTokens: 52
  })
})

test('YunzaiBymController emits redacted chat.error with code and stage on failed_run_create', async () => {
  const diagnostics: Array<Readonly<Record<string, unknown>>> = []
  const controller = createYunzaiBymController({
    policy: { snapshot: () => ({ ...basePolicy, smartGateEnabled: false, ratePercent: 100 }) },
    random: () => 0.1,
    promptScreening: { isBlocked: async () => false },
    requests: {
      prepare: async () => ({
        route: {
          schemaVersion: 1,
          requestKind: 'proactive_chat',
          profile: 'proactive',
          presentationIntent: { schemaVersion: 1, kind: 'proactive', recallAfterMs: null },
          sessionAddress: { botId: 'bot-1', scope: { kind: 'group', groupId: 'g-fail' } },
          actorId: 'u-1',
          requestMessageId: 'm-fail'
        },
        evidence: {
          prompt: '测试建单失败',
          imageUrls: [],
          hasReply: false,
          quotedMessageId: null,
          currentMessageId: 'm-fail',
          ocrTexts: []
        }
      } as never)
    },
    agent: {
      handleEphemeral: async () => ({
        kind: 'failed',
        runId: 'run-fail',
        runRef: 'unavailable',
        error: {
          code: 'authorization_changed',
          stage: 'run.context_authority',
          retryable: false,
          userMessage: '当前资料或权限已发生变化，请重新提问。'
        },
        terminal: null,
        sessionPersistence: 'not_attempted',
        requestObservationDraft: {} as never
      } as never)
    },
    presentationSettings: { load: async () => dummySettings },
    hooks: { forActiveEvent: () => ({} as never) },
    presenter: { present: async () => ({ schemaVersion: 1, outcome: 'failed', deliveries: [] }) },
    completionCoordinator: { complete: async () => ({ schemaVersion: 1, outcome: 'skipped', deliveries: [] }) } as never,
    diagnostics: { record: entry => diagnostics.push(entry) }
  })

  await controller.bym({
    isGroup: true,
    group_id: 'g-fail',
    self_id: 'bot-1',
    user_id: 'u-1',
    message_id: 'm-fail',
    msg: '测试建单失败',
    sender: { user_id: 'u-1', nickname: '阿明' }
  } as never)

  const errLog = diagnostics.find(d => d.event === 'chat.error')
  assert.deepEqual(errLog, {
    event: 'chat.error',
    mode: 'api',
    category: 'authorization_changed',
    error: 'unknown',
    code: 'authorization_changed',
    statusCode: null,
    stage: 'run.context_authority',
    runRef: 'unavailable',
    terminalObservationId: 'not_attempted'
  })
})
