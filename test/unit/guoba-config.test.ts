import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildGuobaConfigPatch,
  buildWebConfigPatch,
  projectAdminConfig,
  GUOBA_MASKED_SECRET_FIELDS,
  guobaConfigSaveMessage,
  normalizeGuobaConfigValue,
  PERSONAL_MEMORY_CONFIG_DEFAULTS
} from '../../src/runtime/guoba-config.js'

test('semantic summary scope is a strict bounded explicit group list requiring restart', () => {
  assert.deepEqual(normalizeGuobaConfigValue('semanticSummaryGroups', []), [])
  assert.deepEqual(normalizeGuobaConfigValue('semanticSummaryGroups', ['123456']), ['123456'])
  for (const value of ['123456', [123456], ['0'], ['01'], ['123456', '123456'], Array(65).fill('123456')]) {
    assert.throws(() => normalizeGuobaConfigValue('semanticSummaryGroups', value))
  }
  assert.match(guobaConfigSaveMessage(['semanticSummaryGroups']), /重启/)
})

test('normalizes editable Guoba list fields into unique trimmed values', () => {
  assert.deepEqual(
    normalizeGuobaConfigValue('bymFuckList', ' 骂,你妈；骂 | 艹 '),
    ['骂', '你妈', '艹']
  )
  assert.deepEqual(
    normalizeGuobaConfigValue('initiativeChatGroups', ['123456', ' 654321 ']),
    ['123456', '654321']
  )
  assert.deepEqual(
    normalizeGuobaConfigValue('blockWords', 'bad phrase, second phrase'),
    ['bad phrase', 'second phrase']
  )
})

test('normalizes the bounded personal memory pilot configuration fail closed', () => {
  assert.deepEqual(PERSONAL_MEMORY_CONFIG_DEFAULTS, {
    personalMemoryMode: 'automatic',
    personalMemoryRecallMaxItems: 6,
    personalMemoryRecallMaxTokens: 1_200,
    personalMemoryRecallTimeoutMs: 150
  })

  for (const mode of ['off', 'explicit', 'shadow', 'automatic']) {
    assert.equal(normalizeGuobaConfigValue('personalMemoryMode', mode), mode)
  }
  for (const value of ['enabled', 'auto', '', 1]) {
    assert.throws(
      () => normalizeGuobaConfigValue('personalMemoryMode', value),
      /长期记忆模式配置无效/
    )
  }

  assert.equal(normalizeGuobaConfigValue('personalMemoryRecallMaxItems', 1), 1)
  assert.equal(normalizeGuobaConfigValue('personalMemoryRecallMaxItems', 12), 12)
  assert.equal(normalizeGuobaConfigValue('personalMemoryRecallMaxTokens', 1), 1)
  assert.equal(normalizeGuobaConfigValue('personalMemoryRecallMaxTokens', 2_400), 2_400)
  assert.equal(normalizeGuobaConfigValue('personalMemoryRecallTimeoutMs', 1), 1)
  assert.equal(normalizeGuobaConfigValue('personalMemoryRecallTimeoutMs', 500), 500)
  for (const [field, values] of [
    ['personalMemoryRecallMaxItems', [0, 13, 1.5, '6']],
    ['personalMemoryRecallMaxTokens', [0, 2_401, 1.5, '1200']],
    ['personalMemoryRecallTimeoutMs', [0, 501, 1.5, '150']]
  ] as const) {
    for (const value of values) {
      assert.throws(
        () => normalizeGuobaConfigValue(field, value),
        /长期记忆召回预算配置无效/
      )
    }
  }
})

test('Guoba patch keeps masked secrets, saves ordinary empty values and ignores unknown fields', () => {
  const current = {
    apiKey: 'existing-secret',
    model: 'deepseek-chat',
    personalMemoryMode: 'off',
    legacyUnknown: 'must-survive-outside-the-form'
  }
  assert.deepEqual(buildGuobaConfigPatch({
    apiKey: '',
    model: '',
    personalMemoryMode: 'explicit',
    unknownSubmittedField: 'drop-me'
  }, {
    current,
    supportedKeys: ['apiKey', 'model', 'personalMemoryMode']
  }), {
    model: '',
    personalMemoryMode: 'explicit'
  })
  assert.deepEqual(buildGuobaConfigPatch({}, {
    current,
    supportedKeys: ['apiKey', 'model']
  }), {})
  assert.deepEqual(buildGuobaConfigPatch({ apiKey: 'replacement-secret' }, {
    current,
    supportedKeys: ['apiKey']
  }), { apiKey: 'replacement-secret' })
  assert.deepEqual(buildGuobaConfigPatch({
    personalMemoryOperationsStatus: 'hostile-status',
    personalMemoryMaintenanceAction: 'verify'
  }, {
    current,
    supportedKeys: [],
    virtualKeys: ['personalMemoryMaintenanceAction']
  }), { personalMemoryMaintenanceAction: 'verify' })
})

test('Guoba patch rejects accessors without invoking them', () => {
  let reads = 0
  const hostile = Object.create(null) as Record<string, unknown>
  Object.defineProperty(hostile, 'apiKey', {
    enumerable: true,
    get () {
      reads += 1
      return 'leaked'
    }
  })
  assert.throws(() => buildGuobaConfigPatch(hostile, {
    current: { apiKey: 'existing-secret' },
    supportedKeys: ['apiKey']
  }), /Guoba 配置数据无效/)
  assert.equal(reads, 0)
  assert.throws(() => buildGuobaConfigPatch(new Proxy({ apiKey: 'leaked' }, {}), {
    current: { apiKey: 'existing-secret' },
    supportedKeys: ['apiKey']
  }), /Guoba 配置数据无效/)
})

test('Guoba patch accepts only bounded plain strings for masked secrets', () => {
  let serialized = 0
  const hostile = {
    toJSON () {
      serialized += 1
      return 'leaked'
    }
  }
  for (const value of [1, true, hostile, 'a\0b', 'a'.repeat(16 * 1_024 + 1)]) {
    assert.throws(() => buildGuobaConfigPatch({ apiKey: value }, {
      current: { apiKey: 'existing-secret' },
      supportedKeys: ['apiKey']
    }), /Guoba 密钥配置无效/)
  }
  assert.equal(serialized, 0)
  assert.deepEqual(buildGuobaConfigPatch({ apiKey: 'a'.repeat(16 * 1_024) }, {
    current: { apiKey: 'existing-secret' },
    supportedKeys: ['apiKey']
  }), { apiKey: 'a'.repeat(16 * 1_024) })
})

test('validates QQ scope and BYM exception identifiers', () => {
  assert.deepEqual(
    normalizeGuobaConfigValue('whitelist', '123456,^234567,345678^456789,invalid'),
    ['123456', '^234567', '345678^456789']
  )
  assert.deepEqual(
    normalizeGuobaConfigValue('bymFuckBlacklist', '123456,invalid,123456,234567'),
    ['123456', '234567']
  )
})

test('leaves scalar Guoba values unchanged', () => {
  assert.equal(normalizeGuobaConfigValue('temperature', 0.8), 0.8)
  assert.equal(normalizeGuobaConfigValue('model', 'deepseek-chat'), 'deepseek-chat')
})

test('normalizes the explicit context window override with zero as profile default', () => {
  for (const value of [0, 1, 65_536, 1_000_000, 1_048_576, 16_777_216]) {
    assert.equal(normalizeGuobaConfigValue('apiContextWindowTokens', value), value)
  }
  for (const value of [-1, 1.5, '65536', 16_777_217, Number.NaN]) {
    assert.throws(
      () => normalizeGuobaConfigValue('apiContextWindowTokens', value),
      /模型上下文窗口配置无效/
    )
  }
})

test('validates the compaction trigger and keep settings independently', () => {
  assert.equal(normalizeGuobaConfigValue('contextCompactionTriggerPercent', 65), 65)
  assert.equal(normalizeGuobaConfigValue('contextCompactionTriggerTokens', 0), 0)
  assert.equal(normalizeGuobaConfigValue('contextCompactionTriggerTokens', 262_144), 262_144)
  assert.equal(normalizeGuobaConfigValue('contextCompactionKeepPercent', 35), 35)
  assert.equal(normalizeGuobaConfigValue('contextCompactionEnabled', false), false)
  assert.equal(normalizeGuobaConfigValue('contextCompactionSummaryMaxChars', 20_000), 20_000)
  assert.equal(normalizeGuobaConfigValue('contextPrefixCacheIdleMinutes', 0), 0)
  assert.equal(normalizeGuobaConfigValue('contextCompactionMinReclaimTokens', 0), 0)
  for (const value of [0, 100, 1.5, '65']) {
    assert.throws(
      () => normalizeGuobaConfigValue('contextCompactionTriggerPercent', value),
      /压缩触发比例/
    )
  }
  for (const value of [-1, 1.5, '262144', 16_777_217]) {
    assert.throws(
      () => normalizeGuobaConfigValue('contextCompactionTriggerTokens', value),
      /压缩触发 Token/
    )
  }
  for (const value of [0, 99, 1.5]) {
    assert.throws(
      () => normalizeGuobaConfigValue('contextCompactionKeepPercent', value),
      /保留比例/
    )
  }
  // The keep share is relative to the history at the fold, so it is allowed to
  // exceed the trigger share — the two values use different bases.
  assert.deepEqual(
    buildGuobaConfigPatch({
      contextCompactionTriggerPercent: 25,
      contextCompactionKeepPercent: 35
    }, {
      current: { contextCompactionTriggerPercent: 65, contextCompactionKeepPercent: 35 },
      supportedKeys: ['contextCompactionTriggerPercent', 'contextCompactionKeepPercent']
    }),
    { contextCompactionTriggerPercent: 25, contextCompactionKeepPercent: 35 }
  )
})

test('normalizes the OpenAI compatibility profile explicitly and fail closed', () => {
  assert.equal(normalizeGuobaConfigValue('openAiCompatibilityProfile', 'standard'), 'standard')
  assert.equal(normalizeGuobaConfigValue('openAiCompatibilityProfile', 'deepseek'), 'deepseek')
  assert.throws(
    () => normalizeGuobaConfigValue('openAiCompatibilityProfile', 'auto'),
    /兼容配置无效/
  )
  assert.throws(
    () => normalizeGuobaConfigValue('openAiCompatibilityProfile', 1),
    /兼容配置无效/
  )
})

test('normalizes the tool policy profile and approval TTL fail closed', () => {
  assert.equal(normalizeGuobaConfigValue('toolPolicyProfile', 'compatible'), 'compatible')
  assert.equal(normalizeGuobaConfigValue('toolPolicyProfile', 'safe'), 'safe')
  assert.equal(normalizeGuobaConfigValue('toolPolicyProfile', 'strict'), 'strict')
  assert.throws(() => normalizeGuobaConfigValue('toolPolicyProfile', 'unknown'), /工具权限策略配置无效/)
  assert.throws(() => normalizeGuobaConfigValue('toolPolicyProfile', 1), /工具权限策略配置无效/)

  assert.equal(normalizeGuobaConfigValue('toolApprovalTtlSeconds', 12), 30)
  assert.equal(normalizeGuobaConfigValue('toolApprovalTtlSeconds', 120.9), 120)
  assert.equal(normalizeGuobaConfigValue('toolApprovalTtlSeconds', 999), 300)
  assert.equal(normalizeGuobaConfigValue('toolApprovalTtlSeconds', 'bad'), 120)
})

test('normalizes pending indicator compatibility as a boolean-only field', () => {
  assert.equal(normalizeGuobaConfigValue('turnConfirm', true), true)
  assert.equal(normalizeGuobaConfigValue('turnConfirm', false), false)
  assert.throws(
    () => normalizeGuobaConfigValue('turnConfirm', 'on'),
    /正在思考提示配置无效/
  )
})

test('normalizes the conversation preference owner switch as a live boolean', () => {
  assert.equal(normalizeGuobaConfigValue('conversationPreferencesEnabled', true), true)
  assert.equal(normalizeGuobaConfigValue('conversationPreferencesEnabled', false), false)
  assert.throws(
    () => normalizeGuobaConfigValue('conversationPreferencesEnabled', 'off'),
    /对话偏好开关配置无效/
  )
  assert.equal(guobaConfigSaveMessage(['conversationPreferencesEnabled']), '保存成功~')
})

test('normalizes the group memory learning owner switch as a live boolean', () => {
  assert.equal(normalizeGuobaConfigValue('groupMemoryLearningEnabled', true), true)
  assert.equal(normalizeGuobaConfigValue('groupMemoryLearningEnabled', false), false)
  assert.throws(
    () => normalizeGuobaConfigValue('groupMemoryLearningEnabled', 'off'),
    /群记忆自动候选开关配置无效/
  )
  assert.equal(guobaConfigSaveMessage(['groupMemoryLearningEnabled']), '保存成功~')
})

test('normalizes the implicit approval owner switch as a live boolean', () => {
  assert.equal(normalizeGuobaConfigValue('groupMemoryAutoApprovalEnabled', true), true)
  assert.equal(normalizeGuobaConfigValue('groupMemoryAutoApprovalEnabled', false), false)
  assert.throws(
    () => normalizeGuobaConfigValue('groupMemoryAutoApprovalEnabled', 1),
    /自动候选公示期默示通过开关配置无效/
  )
  assert.equal(guobaConfigSaveMessage(['groupMemoryAutoApprovalEnabled']), '保存成功~')
})

test('normalizes the three observability levels fail closed', () => {
  assert.equal(normalizeGuobaConfigValue('observabilityLevel', 'off'), 'off')
  assert.equal(normalizeGuobaConfigValue('observabilityLevel', 'basic'), 'basic')
  assert.equal(normalizeGuobaConfigValue('observabilityLevel', 'diagnostic'), 'diagnostic')
  assert.throws(
    () => normalizeGuobaConfigValue('observabilityLevel', 'debug'),
    /可观测性级别配置无效/
  )
})

test('disk log saves require restart while ordinary live fields keep the normal result', () => {
  assert.equal(
    guobaConfigSaveMessage(['diskLogEnabled']),
    '保存成功；部分模型传输、运行入口、落盘日志或 Chromium 配置将在重启后生效~'
  )
  assert.equal(guobaConfigSaveMessage(['debug']), '保存成功~')
  assert.equal(guobaConfigSaveMessage([]), '保存成功~')
  assert.equal(
    guobaConfigSaveMessage(['diskLogEnabled'], '观测屏障优先'),
    '观测屏障优先'
  )
  assert.equal(
    guobaConfigSaveMessage(['apiContextWindowTokens']),
    '保存成功；部分模型传输、运行入口、落盘日志或 Chromium 配置将在重启后生效~'
  )
  assert.equal(
    guobaConfigSaveMessage(['personalMemoryMode']),
    '保存成功；部分模型传输、运行入口、落盘日志或 Chromium 配置将在重启后生效~'
  )
})


test('removed memory group lists are ordinary unknown values without restart semantics', () => {
  // Group memory and culture now default on everywhere; obsolete real-config keys stay untouched but unused.
  for (const key of ['personalMemoryGroupAllowlist', 'groupCultureGroups']) {
    assert.deepEqual(normalizeGuobaConfigValue(key, ['123456']), ['123456'])
    assert.doesNotMatch(guobaConfigSaveMessage([key]), /重启/)
  }
})
test('disabled tools only accept distinct canonical names and preserve the caller list', () => {
  const input = ['sendVideo', 'randomChoice']
  const normalized = normalizeGuobaConfigValue('disabledTools', input)
  assert.deepEqual(normalized, input)
  assert.notEqual(normalized, input)
  for (const value of ['sendVideo', ['sendVideo', 'sendVideo'], ['unknown'], [null], ['kick']]) {
    assert.throws(() => normalizeGuobaConfigValue('disabledTools', value), /隐藏工具列表无效/)
  }
})

test('both settings forms reserve masks for secrets and addresses and preserve legacy values', () => {
  const keys = [
    ...GUOBA_MASKED_SECRET_FIELDS, 'openAiBaseUrl', 'model', 'proxy', 'cloudTranscode', 'ttsSpace',
    'huggingFaceReverseProxy', 'emojiBaseURL', 'serverHost', 'viewHost', 'voicevoxSpace',
    'extraUrl', 'githubAPI', 'live2dModel'
  ]
  const current = Object.fromEntries([...keys, 'unknown'].map(key => [key, 'synthetic-' + key]))
  const view = projectAdminConfig(current, keys)
  assert.deepEqual(Object.keys(view), keys)
  assert.equal(typeof view.apiKey, 'string')
  assert.ok(view.apiKey)
  assert.equal(keys.every(key => view[key] === view.apiKey), true)
  assert.doesNotMatch(JSON.stringify(view), /synthetic|unknown/)
  for (const placeholder of [view.apiKey, '********', null]) {
    const payload = Object.fromEntries(keys.map(key => [key, placeholder]))
    assert.deepEqual(buildGuobaConfigPatch(payload, { current, supportedKeys: keys }), {})
    assert.deepEqual(buildWebConfigPatch(payload, current, keys), {})
  }
  const empty = Object.fromEntries(GUOBA_MASKED_SECRET_FIELDS.map(key => [key, '  ']))
  assert.deepEqual(buildWebConfigPatch(empty, current, keys), {})
  assert.deepEqual(buildGuobaConfigPatch(empty, { current, supportedKeys: keys }), {})
  assert.deepEqual(buildWebConfigPatch({ cloudTranscode: '', model: '' }, current, keys), { cloudTranscode: '', model: '' })
  assert.deepEqual(buildWebConfigPatch({ apiKey: 'new', unexpected: 'discard' }, current, keys), { apiKey: 'new' })
  assert.equal(projectAdminConfig({ apiKey: '' }, keys).apiKey, '')
  assert.equal(current.unknown, 'synthetic-unknown')
})

test('whole-form saves preserve the exact legacy rendering of keyword lists, including literal separators', () => {
  const current = {
    blockWords: ['part,one', 'part；two', 'a|b'],
    promptBlockWords: ['a，b', 'c;d', 'a，b'],
    autoUsePictureThreshold: 1200
  }
  const build = (payload: unknown) => buildWebConfigPatch(payload, current, Object.keys(current))
  const legacy = {
    blockWords: current.blockWords.join(','),
    promptBlockWords: current.promptBlockWords.join(',')
  }
  assert.deepEqual(build(legacy), {})
  assert.deepEqual(build({ ...legacy, autoUsePictureThreshold: '900' }), { autoUsePictureThreshold: 900 })
  assert.deepEqual(build({ ...legacy, blockWords: 'x；y,z' }), { blockWords: ['x', 'y', 'z'] })
  assert.deepEqual(build({ ...legacy, promptBlockWords: '' }), { promptBlockWords: [] })
  const explicit = ['part', 'one', 'part；two', 'a|b']
  assert.deepEqual(build({ ...legacy, blockWords: explicit }), { blockWords: explicit })
  assert.deepEqual(buildGuobaConfigPatch({ blockWords: 'part,one' }, { current, supportedKeys: Object.keys(current) }),
    { blockWords: ['part', 'one'] })
  assert.throws(() => build({ ...legacy, blockWords: [null] }))
  assert.deepEqual(current.blockWords, ['part,one', 'part；two', 'a|b'])
})

test('legacy settings reject malformed values before writing and declare restart requirements', () => {
  const current = { debug: true, serverPort: 3321, temperature: 0.5, blockWords: ['one'], version: 'test', live2d: false }
  const build = (payload: unknown) => buildWebConfigPatch(payload, current, Object.keys(current))
  assert.deepEqual(build({ serverPort: '3321', temperature: '0.75', debug: 'false', live2d: true, version: 'untrusted' }),
    { temperature: 0.75, debug: false })
  for (const payload of [{ debug: 'yes' }, { serverPort: 0 }, { serverPort: 65536 }, { serverPort: '1.5' },
    { blockWords: [null] }, { temperature: 'NaN' }, [], null, new Proxy({}, {})]) assert.throws(() => build(payload))
  assert.deepEqual(build({ unknown: 'ignored', constructor: {}, toString: 'discard' }), {})
  for (const key of ['enableToolbox', 'serverPort']) assert.match(guobaConfigSaveMessage([key]), /重启/)
})

test('masked fields accept only bounded text and the old panel cannot bypass trace cleanup', () => {
  const current = { model: 'synthetic', proxy: 'https://fixture.invalid', observabilityLevel: 'basic' }
  const supportedKeys = Object.keys(current)
  for (const key of ['model', 'proxy']) {
    for (const raw of [{}, false, 0, 'a\0b', 'x'.repeat(16 * 1_024 + 1)]) {
      const payload = { [key]: raw }
      assert.throws(() => buildGuobaConfigPatch(payload, { current, supportedKeys }))
      assert.throws(() => buildWebConfigPatch(payload, current, supportedKeys))
    }
  }
  assert.deepEqual(buildWebConfigPatch(projectAdminConfig(current, supportedKeys), current, supportedKeys), {})
  assert.throws(() => buildWebConfigPatch({ observabilityLevel: 'off' }, current, supportedKeys))
  assert.deepEqual(buildGuobaConfigPatch({ observabilityLevel: 'off' }, { current, supportedKeys }),
    { observabilityLevel: 'off' })
})
