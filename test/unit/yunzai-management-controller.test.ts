import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applyDefaultReplySetting,
  applyImportedConfigData,
  applyToggleSwitch,
  applyTtsSwitch,
  formatCurrentConfigSummary,
  formatUserReplySetting,
  formatVersionInfo,
  handleListShutUpCommand,
  handleOpenMouthCommand,
  handleShutUpCommand,
  readGuardedRuntimeMode,
  resolveTtsRoleListQuery,
  validateApiKeyInput,
  validateOpenAiBaseUrlInput,
  type ManagementConfigStore,
  type ManagementRedisPort
} from '../../src/runtime/yunzai-management-controller.js'
import { createPendingIndicatorConfigPort } from '../../src/runtime/presentation/pending-indicator-config.js'

function createMemoryRedis (): ManagementRedisPort & { readonly data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    get: async key => data.get(key) ?? null,
    set: async (key, value) => {
      data.set(key, value)
      return 'OK'
    },
    del: async key => data.delete(key) ? 1 : 0,
    keys: async pattern => {
      const prefix = pattern.replace(/\*$/, '')
      return [...data.keys()].filter(key => key.startsWith(prefix))
    },
    ttl: async () => 120,
    exists: async key => data.has(key) ? 1 : 0
  }
}

test('formatVersionInfo and formatUserReplySetting render clean user-facing summaries', () => {
  const version = formatVersionInfo('1.2.3')
  assert.match(version, /GroupMate 版本：v1\.2\.3/)
  assert.match(version, /OpenAI-compatible/)

  const setting = formatUserReplySetting('10001', {
    usePicture: false,
    useTTS: true,
    ttsRole: '纳西妲',
    ttsRoleAzure: 'zh-CN-XiaochenNeural',
    ttsRoleVoiceVox: '护士机器子T'
  }, 'azure')
  assert.match(setting, /10001的回复设置/)
  assert.match(setting, /当前语音模式为azure/)
})

test('applyDefaultReplySetting fixes Azure and VoiceVox speaker field updates without corrupting defaultUseTTS', () => {
  const config: ManagementConfigStore = {
    azureTTSKey: 'test-key',
    ttsSpace: 'https://example.invalid',
    voicevoxSpace: 'https://example.invalid',
    defaultUseTTS: false,
    azureTTSSpeaker: '',
    voicevoxTTSSpeaker: ''
  }
  const deps = {
    azureRoleList: [{ name: '晓辰', code: 'zh-CN-XiaochenNeural' }],
    vitsRoleList: ['纳西妲'],
    voxRoleList: [{ name: '护士机器子T', styles: [{ name: '普通' }] }],
    getAzureRoleList: () => '晓辰',
    getVitsRoleList: () => '纳西妲',
    getVoicevoxRoleList: () => '护士机器子T-普通',
    convertSpeaker: (speaker: string) => speaker
  }

  const azureRes = applyDefaultReplySetting('#chatgpt设置全局azure语音角色晓辰', config, deps)
  assert.match(azureRes.text, /晓辰/)
  assert.equal(config.azureTTSSpeaker, 'zh-CN-XiaochenNeural')
  assert.equal(config.defaultUseTTS, false)

  const voxRes = applyDefaultReplySetting('#chatgpt设置全局vox语音角色护士机器子T-普通', config, deps)
  assert.match(voxRes.text, /护士机器子T/)
  assert.equal(config.voicevoxTTSSpeaker, '护士机器子T-普通')

  const noTtsConfig: ManagementConfigStore = {}
  const missingTts = applyDefaultReplySetting('#chatgpt设置全局azure语音角色晓辰', noTtsConfig, deps)
  assert.match(missingTts.text, /没有配置任何语音服务/)
})

test('shutUp, openMouth and listShutUp handle global, group and empty states cleanly', async () => {
  const redis = createMemoryRedis()
  const formatDuration = (s: number) => `${s}秒`
  const parseDuration = () => 600

  const emptyOpen = await handleOpenMouthCommand('#chatgpt张嘴', {
    isGroup: true,
    groupId: 123,
    hasGroup: () => true,
    redis
  })
  assert.equal(emptyOpen.text, '我没有在任何群休眠哦')

  const shutGroup = await handleShutUpCommand('#chatgpt本群闭嘴10分钟', {
    isGroup: true,
    groupId: 123,
    hasGroup: () => true,
    redis,
    parseDuration,
    formatDuration
  })
  assert.match(shutGroup.text, /600秒/)
  assert.equal(redis.data.get('CHATGPT:SHUT_UP:123'), '1')

  const list = await handleListShutUpCommand({ redis, formatDuration })
  assert.match(list.text, /群聊123: 120秒/)

  const openGroup = await handleOpenMouthCommand('#chatgpt本群张嘴', {
    isGroup: true,
    groupId: 123,
    hasGroup: () => true,
    redis
  })
  assert.match(openGroup.text, /又可以和大家聊天啦/)
  assert.equal(redis.data.has('CHATGPT:SHUT_UP:123'), false)
})

test('applyImportedConfigData migrates legacy policies, filters unknown keys, and never writes CHATGPT:USE', async () => {
  const redis = createMemoryRedis()
  const pendingIndicatorConfig = createPendingIndicatorConfigPort(redis as never)
  const config: ManagementConfigStore = {
    model: 'old-model',
    blockWords: ['a'],
    crossChannelGroupSendPolicy: 'disabled'
  }
  const logs: unknown[] = []

  const changes = await applyImportedConfigData({
    chatConfig: {
      model: 'new-model',
      blockWords: 'foo,bar',
      allowOtherMode: true,
      unknownLegacyKey: 'ignored'
    },
    redisConfig: {
      turnConfirm: false,
      useMode: 'bing'
    }
  }, {
    config,
    supportedConfigKeys: ['model', 'blockWords', 'crossChannelGroupSendPolicy'],
    pendingIndicatorConfig,
    logger: { info: event => logs.push(event) }
  })

  assert.equal(config.model, 'new-model')
  assert.deepEqual(config.blockWords, ['foo', 'bar'])
  assert.equal(config.unknownLegacyKey, undefined)
  assert.equal(await pendingIndicatorConfig.getEnabled(), false)
  assert.equal(redis.data.has('CHATGPT:USE'), false)
  assert.equal(logs.length, 1)
  assert.ok(changes.some(item => item.item === 'model'))
  assert.ok(changes.some(item => item.item === 'turnConfirm' && item.value === 'off'))
})

test('queryConfig redacts secrets in group chat and exposes them only in private chat', async () => {
  const redis = createMemoryRedis()
  redis.data.set('CHATGPT:USE', 'api')
  assert.equal(await readGuardedRuntimeMode(redis), 'api')

  const cfg: ManagementConfigStore = {
    model: 'deepseek-chat',
    apiStream: true,
    enableBYM: false,
    disabledTools: ['sendMessage'],
    apiKey: 'sk-secret',
    openAiBaseUrl: 'https://api.example.invalid/v1'
  }
  const groupText = formatCurrentConfigSummary(cfg, false).join('')
  assert.doesNotMatch(groupText, /sk-secret|api\.example\.invalid/)
  assert.match(groupText, /deepseek-chat/)
  assert.match(groupText, /sendMessage/)

  const privateText = formatCurrentConfigSummary(cfg, true).join('')
  assert.match(privateText, /sk-secret/)
  assert.match(privateText, /api\.example\.invalid/)
})

test('TTS query/switch, API key/URL validation and toggle helpers behave predictably', () => {
  const roleRes = resolveTtsRoleListQuery('#chatgpt语音服务', { useTTS: false }, 'azure', {
    getAzureRoleList: () => 'a',
    getVitsRoleList: () => 'v',
    getVoicevoxRoleList: () => 'x'
  })
  assert.equal(roleRes.kind, 'reply')

  const cfg: ManagementConfigStore = { ttsMode: 'azure' }
  assert.match(applyTtsSwitch('#chatgpt语音切换vits', { useTTS: true }, cfg).text, /vits-uma-genshin-honkai/)
  assert.equal(cfg.ttsMode, 'vits-uma-genshin-honkai')

  assert.equal(validateApiKeyInput('sk-test-123'), null)
  assert.match(validateApiKeyInput('bad-key') ?? '', /锅巴面板/)
  assert.equal(validateOpenAiBaseUrlInput('https://api.example.invalid/v1'), true)
  assert.equal(validateOpenAiBaseUrlInput('ftp://invalid'), false)

  const toggle = applyToggleSwitch('#chatgpt开启API流', false, {
    alreadyOn: 'on', turnedOn: 'turned-on', alreadyOff: 'off', turnedOff: 'turned-off'
  })
  assert.deepEqual(toggle, { next: true, changed: true, text: 'turned-on' })
})
