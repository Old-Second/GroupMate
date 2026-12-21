import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ModelRequest, ModelTurn } from '../../src/agent/model/model-adapter.js'
import { createBymGatekeeper } from '../../src/runtime/participation/BymGatekeeper.js'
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
  gateSampleRate: 50,
  gateModel: 'gate-mini'
})

test('BymGatekeeper enforces cooldown, uses optional gateModel with bounded params, and fails closed', async () => {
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
    assistantLabel: '派蒙',
    gateModel: 'cheap-gate'
  })
  assert.equal(reply.action, 'reply')
  assert.equal(reply.shouldReply, true)
  assert.equal(calls[0]!.model, 'cheap-gate')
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
