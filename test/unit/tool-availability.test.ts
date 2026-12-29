import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ToolPolicyEngine } from '../../src/agent/tools/policy-engine.js'
import type { ToolRuntimeFacts } from '../../src/agent/tools/tool-context.js'
import { createManagementToolDefinitions } from '../../src/runtime/tools/tool-runtime-factory.js'
import { selectedTtsConfigured, toolAvailableInScene } from '../../src/runtime/tools/tool-availability.js'

const definitions = createManagementToolDefinitions({
  muteMember: async () => {}, kickMember: async () => {}, setCard: async () => {},
  setTitle: async () => {}, recallMessage: async () => {}, setEssence: async () => {}
})
const facts: ToolRuntimeFacts = {
  botId: '10000', actor: { userId: '7', role: 'member', isBotMaster: false },
  channel: { kind: 'group', botId: '10000', groupId: '9' }, scope: { kind: 'group', groupId: '9' },
  actorGroupRole: 'member', botGroupRole: 'admin', targetRole: 'none', targetExists: false, targetIsBotMaster: false
}
const visible = (input: ToolRuntimeFacts, disabled: unknown = []): string[] => definitions
  .filter(tool => toolAvailableInScene(tool, input, disabled)).map(tool => tool.name).sort()

test('discovery stabilizes group management tools across speakers while policy still denies unauthorized actors', () => {
  const adminBotTools = ['editCard', 'handleMsg', 'jinyan', 'kickOut']
  assert.deepEqual(visible(facts), adminBotTools)
  assert.deepEqual(visible({ ...facts, actorGroupRole: 'admin' }), adminBotTools)
  assert.deepEqual(visible({ ...facts, actorGroupRole: 'owner' }), adminBotTools)
  assert.deepEqual(visible({ ...facts, actor: { ...facts.actor, isBotMaster: true } }), adminBotTools)

  const ownerBotTools = ['editCard', 'handleMsg', 'jinyan', 'kickOut', 'setTitle']
  assert.deepEqual(visible({ ...facts, botGroupRole: 'owner' }), ownerBotTools)
  assert.deepEqual(visible({ ...facts, actorGroupRole: 'owner', botGroupRole: 'owner' }), ownerBotTools)
  assert.deepEqual(visible({ ...facts, botGroupRole: 'member' }), [])
  assert.deepEqual(visible(facts, ['jinyan']), ['editCard', 'handleMsg', 'kickOut'])

  const policy = new ToolPolicyEngine()
  const memberFacts: ToolRuntimeFacts = { ...facts, botGroupRole: 'owner', targetExists: true, targetRole: 'member' }
  const handleMsgDef = definitions.find(tool => tool.name === 'handleMsg')!
  const kickOutDef = definitions.find(tool => tool.name === 'kickOut')!
  const setTitleDef = definitions.find(tool => tool.name === 'setTitle')!
  assert.equal(policy.decide({
    profile: 'compatible',
    definition: handleMsgDef,
    input: { type: 'recall', messageId: 'm-1' },
    facts: memberFacts,
    target: { kind: 'message', groupId: '9', messageId: 'm-1' },
    intent: {
      trustedSources: ['current_request'],
      actions: ['recall'],
      mentionUserIds: [],
      explicitTargetIds: ['m-1'],
      replyMessageId: null,
      currentMessageId: 'current'
    }
  }).kind, 'deny')
  assert.equal(policy.decide({
    profile: 'compatible',
    definition: kickOutDef,
    input: { userId: '8' },
    facts: memberFacts,
    target: { kind: 'member', groupId: '9', userId: '8' },
    intent: {
      trustedSources: ['current_request'],
      actions: ['kick'],
      mentionUserIds: ['8'],
      explicitTargetIds: ['8'],
      replyMessageId: null,
      currentMessageId: 'current'
    }
  }).kind, 'deny')
  assert.equal(policy.decide({
    profile: 'compatible',
    definition: setTitleDef,
    input: { userId: '8', title: 'star' },
    facts: memberFacts,
    target: { kind: 'member', groupId: '9', userId: '8' },
    intent: {
      trustedSources: ['current_request'],
      actions: ['set_title'],
      mentionUserIds: ['8'],
      explicitTargetIds: ['8'],
      replyMessageId: null,
      currentMessageId: 'current'
    }
  }).kind, 'deny')
})

test('TTS discovery requires the selected backend rather than any unrelated credential', () => {
  assert.equal(selectedTtsConfigured({ ttsMode: 'azure', ttsSpace: 'configured' }), false)
  assert.equal(selectedTtsConfigured({ ttsMode: 'azure', azureTTSKey: 'configured' }), false)
  assert.equal(selectedTtsConfigured({ ttsMode: 'azure', azureTTSKey: 'configured', azureTTSRegion: 'configured' }), true)
  assert.equal(selectedTtsConfigured({ ttsMode: 'voicevox', azureTTSKey: 'configured' }), false)
  assert.equal(selectedTtsConfigured({ ttsMode: 'voicevox', voicevoxSpace: 'configured' }), true)
  assert.equal(selectedTtsConfigured({ ttsMode: 'deepseek', apiKey: 'configured', openAiBaseUrl: 'https://proxy.example.com/v1' }), false)
  assert.equal(selectedTtsConfigured({ ttsMode: 'deepseek', apiKey: 'configured', openAiBaseUrl: 'https://api.deepseek.com/v1' }), true)
  assert.equal(selectedTtsConfigured({ ttsSpace: 'configured' }), true)
  assert.equal(selectedTtsConfigured({ ttsMode: 'unknown', ttsSpace: 'configured' }), false)
})
