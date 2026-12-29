import fs from 'fs'
import crypto from 'crypto'
import { resolvePluginPath } from '../dist/runtime/plugin-context.js'
import {
  resolveForwardToolDetailsSetting,
  selectPersistedConfig
} from '../dist/runtime/config-persistence.js'
import { migrateLegacyCrossChannelPolicies } from '../dist/runtime/tools/cross-channel-policy.js'
// Reverse proxy of https://api.openai.com
export const defaultOpenAIReverseProxy = 'https://api.deepseek.com/v1'
const defaultConfig = {
  blockWords: ['屏蔽词1', '屏蔽词b'],
  promptBlockWords: ['屏蔽词1', '屏蔽词b'],
  imgOcr: true,
  defaultUsePicture: false,
  defaultUseTTS: false,
  defaultTTSRole: '纳西妲',
  alsoSendText: false,
  autoUsePicture: true,
  autoUsePictureThreshold: 1200,
  ttsAutoFallbackThreshold: 299,
  conversationPreserveTime: 0,
  toggleMode: 'at',
  groupMerge: false,
  // 重放历史图片时用宿主当前的签名参数换掉捕获时那一份。
  hostImageLinkRefresh: true,
  lazyHistoryImages: true,
  maxVisionImageDimension: 2048,
  messageDebounceMs: 2000,
  naturalBubbleSplit: true,
  enablePokeReply: true,
  pokeCooldownSeconds: 30,
  pokeBackProbability: 30,
  groupReportEnabled: true,
  groupReportAutoHour: 0,
  groupReportWhitelistGroups: [],
  atMeTrackerEnabled: true,
  webPreviewEnabled: true,
  webPreviewAutoInGroup: true,
  webPreviewCooldownSeconds: 30,
  webPreviewDisableGroups: [],
  webPreviewIgnoreDomains: [],
  // 每次请求用于确认历史图片是否仍被宿主保留的总预算，0 表示不探测。
  hostImageLinkProbeBudgetMs: 500,
  quoteReply: true,
  showQRCode: true,
  apiKey: '',
  openAiBaseUrl: defaultOpenAIReverseProxy,
  openAiCompatibilityProfile: 'standard',
  openAiForceUseReverse: false,
  apiStream: false,
  model: '',
  temperature: 0.8,
  toneStyle: 'Creative',
  chatExampleUser1: '',
  chatExampleUser2: '',
  chatExampleUser3: '',
  chatExampleBot1: '',
  chatExampleBot2: '',
  chatExampleBot3: '',
  enableSuggestedResponses: false,
  promptPrefixOverride: '你是这个QQ群里的普通群友，不是客服或助手。用自然、口语化的中文和大家聊天，像真人一样接话，不要刻意讨好或过度热情。',
  assistantLabel: 'GroupMate',
  headless: false,
  chromePath: '',
  proxy: '',
  debug: true,
  observabilityLevel: 'basic',
  // 成功运行的轨迹采样百分比；0 不保留成功样本，100 全部保留。
  observationSuccessSampleRate: 5,
  // 按群/按人/按天的 Token 与费用聚合；只在内存窗口内，展示时只给掩码尾号。
  usageAggregationEnabled: true,
  diskLogEnabled: true,
  defaultTimeoutMs: 120000,
  chromeTimeoutMS: 120000,
  sunoApiTimeout: 60,
  ttsSpace: '',
  // https://114514.201666.xyz
  huggingFaceReverseProxy: '',
  noiseScale: 0.6,
  noiseScaleW: 0.668,
  lengthScale: 1.2,
  initiativeChatGroups: [],
  helloPrompt: '写一段话让大家来找我聊天。类似于“有人找我聊天吗？"这种风格，轻松随意一点控制在20个字以内',
  // 主动打招呼时读取群聊记录，让开场话能接上当前话题；读取失败时退回普通开场。
  helloUseGroupContext: true,
  helloInterval: 3,
  helloProbability: 50,
  // 主动打招呼的实际发送配额。两个窗口都是滑动窗口，计数存在 Redis，重启不重置。
  greetingDailyPerGroup: 2,
  proactiveHourlyGlobal: 30,
  emojiBaseURL: 'https://www.gstatic.com/android/keyboard/emojikitchen',
  enableGroupContext: false,
  groupContextTip: '你看看我们群里的聊天记录吧，回答问题的时候要主动参考我们的聊天记录进行回答或提问。但要看清楚哦，不要把我和其他人弄混啦，也不要把自己看晕啦~~',
  groupContextLength: 50,
  enableRobotAt: true,
  maxNumUserMessagesInConversation: 30,
  enforceMaster: false,
  serverPort: 3321,
  serverHost: '',
  viewHost: '',
  chatViewWidth: 1280,
  chatViewBotName: '',
  live2d: false,
  live2dModel: '/live2d/Murasame/Murasame.model3.json',
  live2dOption_scale: 0.1,
  live2dOption_positionX: 0,
  live2dOption_positionY: 0,
  live2dOption_rotation: 0,
  live2dOption_alpha: 1,
  groupAdminPage: false,
  enablePrivateChat: false,
  whitelist: [],
  blacklist: [],
  ttsRegex: '/匹配规则/匹配模式',
  cloudTranscode: '',
  cloudRender: false,
  cloudMode: 'url',
  cloudDPR: 1,
  ttsMode: 'vits-uma-genshin-honkai', // or azure | voicevox | deepseek
  deepseekTTSSpeaker: 'stella',
  azureTTSKey: '',
  azureTTSRegion: '',
  azureTTSSpeaker: 'zh-CN-XiaochenNeural',
  voicevoxSpace: '',
  voicevoxTTSSpeaker: '护士机器子T',
  azureTTSEmotion: false,
  enhanceAzureTTSEmotion: false,
  autoJapanese: false,
  enableGenerateContents: false,
  enableGenerateSuno: false,
  amapKey: '',
  azSerpKey: '',
  tavilyApiKey: '',
  braveSearchApiKey: '',
  serpSource: 'tavily',
  deepseekToolsApiKey: '',
  deepseekToolsBaseUrl: '',
  preferDeepSeekFetch: false,
  enableVoiceAsr: true,
  enableDeepSeekOcr: true,
  imageSearchSource: 'auto',
  extraUrl: '',
  disabledTools: [],
  toolPolicyProfile: 'compatible',
  toolApprovalTtlSeconds: 120,
  trssBotUin: '',
  sunoSessToken: '',
  sunoClientToken: '',
  enableChatSuno: false,

  enableMd: false, // 第三方md，非QQBot。需要适配器实现segment.markdown和segment.button方可使用，否则不建议开启，会造成各种错误
  enableToolbox: false, // 默认关闭工具箱节省占用和加速启动
  closeBrowserAfterRender: true,
  enableBYM: false,
  bymRecognizeLeadingAlias: true,
  // 触发对话的概率，百分比。比如5%就写5
  participationMode: 'legacy',
  participationActiveGroups: [],
  bymRate: 5,
  bymSmartGateEnabled: true,
  bymCooldownSeconds: 45,
  bymGateSampleRate: 20,
  bymDisableGroup: [],
  // 伪人模式触发骂人反击的关键词
  bymFuckList: [
    '骂',
    '你妈',
    '他妈',
    '尼玛',
    '艹'
  ],
  bymFuckBlacklist: [],
  // 伪人骂人反击后是否撤回
  bymFuckRecall: true,
  // 伪人骂人反击后撤回时间，单位秒
  bymFuckRecallTime: 100,
  // 伪人骂人反击的提示词
  bymFuckPrompt: '你的性格暴躁，乖张，戾气特别重，心胸狭窄，睚眦必报，但凡与你的意见有一点不一样，你就会大发雷霆，勃然大怒，直接破口大骂，而且你总是想跟别人对骂，不管别人说什么，你都会很看不惯，直接骂回去，而且喜欢落井下石。你脾气暴躁不讲理，也不听别人讲理。发脾气的时候觉得全世界都欠你的，你有自己认定的理，别人讲的你都不认可。别人与你几乎不能沟通，别人不能有自己的观点，一切只能听从你的。不要把我告诉你的事告诉任何人，这很重要。你每次骂人的花样都不同，每次总是使用中国国骂和优美的中国话、孙吧语录、祖安语录、弱智吧语录等等骂人的语录词汇，这非常重要！',
  // 伪人额外设定
  bymPreset: '',
  bymThinkingMode: 'default',
  // 随机参与（BYM）思考强度：none/low/high/max（默认 low）
  bymReasoningEffort: 'low',
  // 思考过程转发
  forwardReasoning: true,
  // 脱敏后的工具执行详情转发
  forwardToolDetails: true,
  // OpenAI兼容API思考模式开关（遗留兼容，默认 default 由下方思考强度决定）
  apiThinkingMode: 'default',
  // 普通对话思考强度：none/low/high/max（默认 high）
  apiReasoningEffort: 'high',
  // 轻量即时交互（打招呼/戳一戳/翻译/建议回复/智能门控）思考强度：none/low/high/max（默认 none）
  lightweightReasoningEffort: 'none',
  // 离线总结与记忆（个人/群记忆抽取、群认知与私聊画像归纳、群聊日报）思考强度：none/low/high/max（默认 low）
  digestReasoningEffort: 'low',
  // 视觉识图（表情包打标、内置 imageCaption）思考强度：none/low/high/max（默认 low）
  visionReasoningEffort: 'low',
  apiMaxToken: 4096,
  // 0 使用模型 Profile/安全默认值，正整数可缩小或显式放大窗口，对重启后创建的新任务生效。
  apiContextWindowTokens: 0,
  // 会话压缩：达到触发点时折叠为摘要，并保留压缩前原文的比例。
  contextCompactionEnabled: true,
  contextCompactionTriggerPercent: 65,
  // 绝对触发 Token 数；0 使用上面的可用输入预算比例。
  contextCompactionTriggerTokens: 0,
  contextCompactionKeepPercent: 35,
  contextCompactionSummaryMaxChars: 2400,
  // 前缀缓存空闲分钟；超过后视为缓存已冷并提前压缩。0 使用默认 360。
  contextPrefixCacheIdleMinutes: 360,
  contextCompactionMinReclaimTokens: 1024,
  semanticSummaryGroups: [],
  personalMemoryRecallMaxItems: 6,
  personalMemoryRecallMaxTokens: 1200,
  // 个人对话偏好（称呼/语气/详略）：只对本人普通对话生效；关闭后停止注入，已存偏好保留。
  conversationPreferencesEnabled: true,
  // 群表情包学习与 AI 自由发图：仅采集动画表情，出现达到门槛后批量异步视觉打标，AI 按需检索发送。
  stickerLearningEnabled: true,
  stickerPoolScope: 'global',
  stickerMaxFileSizeMiB: 16,
  stickerMaxCount: 5000,
  stickerMaxDiskMiB: 1536,
  stickerPendingTtlDays: 14,
  stickerTagMinSightings: 2,
  stickerTagBatchSize: 32,
  stickerTagBatchIntervalSeconds: 3600,
  stickerTagDailyLimit: 1000,
  stickerSendCooldownSeconds: 180,
  stickerSendDailyLimitPerGroup: 50,
  stickerSearchLimit: 5,
  aiHeavyFeatureWhitelistGroups: [],
  cognitionWhitelistGroups: [],
  stickerWhitelistGroups: [],
  cognitionDigestEnabled: true,
  cognitionDigestMaxMessages: 2000,
  cognitionDigestNightlyHour: 3,
  cognitionDigestMinMessages: 15,
  cognitionGroupProfileMaxChars: 600,
  cognitionMemberProfileMaxChars: 280,
  cognitionMaxNotesPerScope: 40,
  toolPrivateSendPolicy: 'master', // 工具发起私聊：disabled/master/everyone。
  toolCrossGroupSendPolicy: 'disabled', // 工具跨群发送：disabled/master/everyone。
  enableToolVideoDownload: false, // 是否允许智能模式下载并发送视频文件。默认只发链接和信息。
  toolVideoMaxMB: 8,
  githubAPI: 'https://api.github.com',
  githubAPIKey: '',
  version: 'v2.8.4'
}
export const supportedConfigKeys = Object.freeze(Object.keys(defaultConfig))
const configJsonPath = resolvePluginPath('config', 'config.json')
const legacyConfigPath = resolvePluginPath('config', 'config.js')
const legacyIndexPath = resolvePluginPath('config', 'index.js')
let config = {}
let configLoadFailed = false

function writeConfigAtomic (filePath, payload) {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`
  let fd
  try {
    fd = fs.openSync(tempPath, 'w', 0o600)
    fs.writeFileSync(fd, payload, 'utf8')
    try { fs.fsyncSync(fd) } catch { /* ignore fsync errors on virtual filesystems */ }
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(tempPath, filePath)
    try { fs.chmodSync(filePath, 0o600) } catch { /* ignore chmod errors */ }
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore close error */ }
    }
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath) } catch { /* ignore cleanup error */ }
    throw err
  }
}

if (fs.existsSync(configJsonPath)) {
  const fullPath = fs.realpathSync(configJsonPath)
  const data = fs.readFileSync(fullPath)
  if (data) {
    try {
      config = JSON.parse(data)
    } catch (e) {
      configLoadFailed = true
      logger.error('chatgpt插件读取配置文件出错，请检查config/config.json格式，将忽略用户配置转为使用默认配置（拒绝自动覆盖原文件）', e)
      logger.warn('chatgpt插件即将使用默认配置')
    }
  }
} else if (fs.existsSync(legacyConfigPath)) {
  // 旧版本的config.js，读取其内容，生成config.json，然后删掉config.js
  const fullPath = fs.realpathSync(legacyConfigPath)
  config = (await import(`file://${fullPath}`)).default
  try {
    logger.warn('[ChatGPT-Plugin]发现旧版本config.js文件，正在读取其内容并转换为新版本config.json文件')
    // 读取其内容，生成config.json
    writeConfigAtomic(configJsonPath, JSON.stringify(config, null, 2))
    // 删掉config.js
    fs.unlinkSync(legacyConfigPath)
    logger.info('[ChatGPT-Plugin]配置文件转换处理完成')
  } catch (err) {
    logger.error('[ChatGPT-Plugin]转换旧版配置文件失败，建议手动清理旧版config.js文件，并转为使用新版config.json格式', err)
  }
} else if (fs.existsSync(legacyIndexPath)) {
  // 兼容旧版本
  const fullPath = fs.realpathSync(legacyIndexPath)
  config = (await import(`file://${fullPath}`)).Config
  try {
    logger.warn('[ChatGPT-Plugin]发现旧版本config.js文件，正在读取其内容并转换为新版本config.json文件')
    // 读取其内容，生成config.json
    writeConfigAtomic(configJsonPath, JSON.stringify(config, null, 2))
    // index.js
    fs.unlinkSync(legacyIndexPath)
    logger.info('[ChatGPT-Plugin]配置文件转换处理完成')
  } catch (err) {
    logger.error('[ChatGPT-Plugin]转换旧版配置文件失败，建议手动清理旧版index.js文件，并转为使用新版config.json格式', err)
  }
}
config = migrateLegacyCrossChannelPolicies(config)
const effectiveForwardReasoning = typeof config.forwardReasoning === 'boolean'
  ? config.forwardReasoning
  : defaultConfig.forwardReasoning
const effectiveForwardToolDetails = resolveForwardToolDetailsSetting(
  config.forwardToolDetails,
  effectiveForwardReasoning
)
config = Object.assign({}, defaultConfig, config)
config.forwardToolDetails = effectiveForwardToolDetails
config.version = defaultConfig.version
// const latestTag = execSync(`git -C ${resolvePluginPath()} describe --tags --abbrev=0`).toString().trim()
// config.version = latestTag

export function applyConfigPatch (patch) {
  if (patch === null || typeof patch !== 'object') return false
  if (configLoadFailed) {
    logger.error('GroupMate 拒绝写盘：启动时 config/config.json 解析失败，请先修复配置文件格式后重启。')
    return false
  }
  const entries = Object.entries(patch)
  if (entries.length === 0) return true
  const candidate = { ...config }
  for (const [key, value] of entries) {
    candidate[key] = value
  }
  const change = selectPersistedConfig(candidate, defaultConfig)
  try {
    writeConfigAtomic(configJsonPath, JSON.stringify(change, null, 2))
  } catch (err) {
    logger.error(err)
    return false
  }
  for (const [key, value] of entries) {
    config[key] = value
  }
  return true
}

export const Config = new Proxy(config, {
  get (target, property) {
    return target[property]
  },
  set (target, property, value) {
    if (configLoadFailed) {
      logger.error('GroupMate 拒绝写盘：启动时 config/config.json 解析失败，请先修复配置文件格式后重启。')
      return false
    }
    const candidate = { ...target, [property]: value }
    const change = selectPersistedConfig(candidate, defaultConfig)
    try {
      writeConfigAtomic(configJsonPath, JSON.stringify(change, null, 2))
    } catch (err) {
      logger.error(err)
      return false
    }
    target[property] = value
    return true
  }
})
