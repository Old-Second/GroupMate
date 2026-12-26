import { selectImportableConfig } from './config-persistence.js'
import { migrateLegacyCrossChannelPolicies } from './tools/cross-channel-policy.js'
import { resolveDeepSeekToolsAuth } from './tools/deepseek-tool-client.js'
import type { PendingIndicatorConfigPort } from './presentation/pending-indicator-config.js'
import {
  providerModeMigrationEvent,
  resolveProviderMode,
  resolveProviderModeForRuntime
} from './provider-mode-policy.js'

export interface UserReplySettingSnapshot {
  readonly usePicture?: boolean
  readonly useTTS?: boolean
  readonly ttsRole?: string
  readonly ttsRoleAzure?: string
  readonly ttsRoleVoiceVox?: string
  readonly ttsRoleDeepSeek?: string
}

export interface ManagementConfigStore {
  version?: string
  model?: string
  apiKey?: string
  openAiBaseUrl?: string
  apiStream?: boolean
  enableBYM?: boolean
  enableToolbox?: boolean
  enablePrivateChat?: boolean
  enableGroupContext?: boolean
  promptPrefixOverride?: string
  defaultUsePicture?: boolean
  defaultUseTTS?: boolean
  defaultTTSRole?: string
  azureTTSSpeaker?: string
  voicevoxTTSSpeaker?: string
  ttsMode?: string
  azureTTSKey?: string
  ttsSpace?: string
  voicevoxSpace?: string
  disabledTools?: readonly string[]
  [key: string]: unknown
}

export interface AzureRoleEntry {
  readonly name: string
  readonly code: string
}

export interface VoiceVoxRoleEntry {
  readonly name: string
  readonly styles: readonly { readonly name: string }[]
}

export interface ManagementVoiceDeps {
  readonly azureRoleList: readonly AzureRoleEntry[]
  readonly vitsRoleList: readonly string[]
  readonly voxRoleList: readonly VoiceVoxRoleEntry[]
  readonly getAzureRoleList: () => string
  readonly getVitsRoleList: () => string
  readonly getVoicevoxRoleList: () => string
  readonly convertSpeaker: (speaker: string) => string
}

export interface ManagementRedisPort {
  get(key: string): Promise<string | null>
  set(key: string, value: string, options?: { readonly EX?: number }): Promise<unknown>
  del(key: string): Promise<unknown>
  keys(pattern: string): Promise<readonly string[]>
  ttl(key: string): Promise<number>
  exists(key: string): Promise<number>
}

export interface ManagementLoggerPort {
  info?(event: unknown): void
}

export const RETIRED_TOOLBOX_MESSAGES = Object.freeze({
  adminPassword: '旧版 Fastify Web 管理面板已退役，不再使用独立管理密码；请直接通过原生锅巴面板（#锅巴登录）管理配置。',
  userPassword: '旧版 Fastify Web 用户面板已退役，不再需要设置独立 Web 密码；个人对话偏好与记忆可直接在聊天中通过 #对话偏好、#长期记忆 管理。',
  adminPage: '旧版 Fastify Web 工具箱/管理页已退役，不再启动独立后台服务；请使用原生锅巴面板（#锅巴登录）管理 GroupMate 配置。',
  userPage: '旧版 Fastify Web 用户管理页已退役；请直接使用聊天命令（#对话偏好、#长期记忆、#群记忆）管理个人设置。',
  toolsPage: '旧版第三方工具箱登录入口已退役，不再生成快捷登录码；请直接使用原生锅巴面板（#锅巴登录）。',
  switchToolbox: '旧版 Fastify Web 管理面板（工具箱）已退役，不再启动旧服务；请使用原生锅巴面板（#锅巴登录）管理配置。'
})

export const TTS_SERVICES_HELP = `当前支持vox、vits、azure、deepseek语音服务，可使用'#(vox|azure|vits)语音角色列表'查看支持的语音角色。

deepseek语音：复用 DeepSeek API Key，支持 stella（女声）和 tide（男声），开箱即用。

vits语音：主要有赛马娘，原神中文，原神日语，崩坏 3 的音色、结果有随机性，语调可能很奇怪。

vox语音：Voicevox 是一款由日本 DeNA 开发的语音合成软件，它可以将文本转换为自然流畅的语音。Voicevox 支持多种语言和声音，可以用于制作各种语音内容，如动画、游戏、广告等。Voicevox 还提供了丰富的调整选项，可以调整声音的音调、速度、音量等参数，以满足不同需求。除了桌面版软件外，Voicevox 提供了 Web 版本和 API 接口，方便开发者在各种平台上使用。

azure语音：Azure 语音是微软 Azure 平台提供的一项语音服务，它可以帮助开发者将语音转换为文本、将文本转换为语音、实现自然语言理解和对话等功能。Azure 语音支持多种语言和声音，可以用于构建各种语音应用程序，如智能客服、语音助手、自动化电话系统等。Azure 语音还提供了丰富的 API 和 SDK，方便开发者在各种平台上集成使用。`

import { buildGuobaConfigPatch } from './guoba-config.js'
import { updateProductionObservabilityLevel } from './production-yunzai-agent.js'

async function scanShutUpKeys (redis: ManagementRedisPort): Promise<string[]> {
  if (typeof (redis as { scan?: unknown }).scan === 'function') {
    const scanFn = (redis as unknown as {
      scan: (cursor: number, options: { MATCH: string; COUNT: number }) => Promise<{ cursor: number; keys: string[] }>
    }).scan
    const found = new Set<string>()
    let cursor = 0
    for (let i = 0; i < 128; i += 1) {
      const page = await scanFn.call(redis, cursor, { MATCH: 'CHATGPT:SHUT_UP:*', COUNT: 200 })
      for (const k of page.keys) found.add(k)
      cursor = Number(page.cursor)
      if (!Number.isFinite(cursor) || cursor === 0) break
    }
    return [...found]
  }
  return [...await redis.keys('CHATGPT:SHUT_UP:*')]
}

export function formatVersionInfo (version?: string): string {
  const clean = String(version ?? 'unknown').replace(/^v+/i, '')
  return [
    `GroupMate 版本：v${clean}`,
    '运行架构：OpenAI-compatible Agent Runtime',
    '配置与管理：请使用原生锅巴面板（#锅巴登录）或发送 #GroupMate帮助 查看命令'
  ].join('\n')
}

export function formatUserReplySetting (
  userId: string | number,
  userSetting: UserReplySettingSnapshot,
  ttsMode?: string
): string {
  const lines = [
    `${userId}的回复设置:`,
    `图片模式: ${userSetting.usePicture === true ? '开启' : '关闭'}`,
    `语音模式: ${userSetting.useTTS === true ? '开启' : '关闭'}`,
    `Vits语音角色: ${userSetting.ttsRole ?? ''}`,
    `Azure语音角色: ${userSetting.ttsRoleAzure ?? ''}`,
    `VoiceVox语音角色: ${userSetting.ttsRoleVoiceVox ?? ''}`,
    `DeepSeek语音角色: ${userSetting.ttsRoleDeepSeek ?? 'stella'}`
  ]
  if (userSetting.useTTS === true) {
    lines.push(`当前语音模式为${ttsMode ?? ''}`)
  }
  return lines.join('\n')
}

export type TtsRoleListResolution =
  | { readonly kind: 'reply', readonly text: string, readonly handled: boolean }
  | { readonly kind: 'forward', readonly chunks: readonly string[], readonly title: string }

export function resolveTtsRoleListQuery (
  msg: string,
  userSetting: UserReplySettingSnapshot,
  ttsMode: string | undefined,
  deps: Pick<ManagementVoiceDeps, 'getAzureRoleList' | 'getVitsRoleList' | 'getVoicevoxRoleList'>
): TtsRoleListResolution {
  const match = msg.match(/^#(chatgpt)?(vits|azure|vox|deepseek)?语音(服务|角色列表)/)
  if (!match) {
    return { kind: 'reply', text: '设置错误,请使用"#chatgpt语音服务"查看支持的语音配置', handled: false }
  }
  if (match[3] === '服务') {
    return { kind: 'reply', text: TTS_SERVICES_HELP, handled: true }
  }
  const explicitKind = match[2]
  if (!userSetting.useTTS && explicitKind === undefined) {
    return {
      kind: 'reply',
      text: '当前不是语音模式,如果想查看不同语音模式下支持的角色列表,可使用"#(vox|azure|vits)语音角色列表"查看',
      handled: false
    }
  }
  let roleList = ''
  if (explicitKind === 'vits') {
    roleList = deps.getVitsRoleList()
  } else if (explicitKind === 'vox') {
    roleList = deps.getVoicevoxRoleList()
  } else if (explicitKind === 'azure') {
    roleList = deps.getAzureRoleList()
  } else if (explicitKind === 'deepseek') {
    roleList = 'stella、tide'
  } else if (explicitKind === undefined) {
    if (ttsMode === 'vits-uma-genshin-honkai') roleList = deps.getVitsRoleList()
    else if (ttsMode === 'voicevox') roleList = deps.getVoicevoxRoleList()
    else if (ttsMode === 'azure') roleList = deps.getAzureRoleList()
    else if (ttsMode === 'deepseek') roleList = 'stella、tide'
  } else {
    return { kind: 'reply', text: '设置错误,请使用"#chatgpt语音服务"查看支持的语音配置', handled: false }
  }
  if (roleList.length > 300) {
    const chunks = roleList.match(/[^、]+(?:、[^、]+){0,30}/g) ?? [roleList]
    return { kind: 'forward', chunks, title: `${ttsMode ?? ''}语音角色列表` }
  }
  return { kind: 'reply', text: roleList, handled: true }
}

export function applyTtsSwitch (
  msg: string,
  userSetting: UserReplySettingSnapshot,
  config: ManagementConfigStore
): { readonly text: string, readonly quoteGroup: boolean } {
  if (!userSetting.useTTS) {
    const modeLabel = userSetting.usePicture ? '图片模式' : '文本模式'
    return { text: `当前为${modeLabel}，请先切换到语音模式吧~`, quoteGroup: true }
  }
  const match = msg.match(/#(?:chatgpt)?语音切换(.*)/)
  const target = (match?.[1] ?? '').trim()
  if (target === 'vits' || target === 'azure' || target === 'voicevox' || target === 'deepseek') {
    config.ttsMode = target === 'vits' ? 'vits-uma-genshin-honkai' : target
    const suffix = config.ttsMode === 'azure' ? '，建议重新开始对话以获得更好的对话效果！' : ''
    return { text: `语音回复已切换至${config.ttsMode}模式${suffix}`, quoteGroup: false }
  }
  return { text: '暂不支持此模式，当前支持vits，azure，voicevox，deepseek。', quoteGroup: false }
}

export function applyDefaultReplySetting (
  msg: string,
  config: ManagementConfigStore,
  deps: ManagementVoiceDeps
): { readonly text: string, readonly quote: boolean } {
  const reg = /^#chatgpt(打开|关闭|设置)?全局((文本模式|图片模式|语音模式|((azure|vits|vox)?语音角色|角色语音|角色)(.*))|回复帮助)/
  const match = msg.match(reg)
  if (!match) {
    return { text: "无法识别的设置类型\n请使用'#chatgpt全局回复帮助'查看正确命令", quote: true }
  }
  const action = match[1]
  const settingType = match[2] ?? ''
  const ttsSupportKinds: number[] = []
  if (config.azureTTSKey) ttsSupportKinds.push(1)
  if (config.ttsSpace) ttsSupportKinds.push(2)
  if (config.voicevoxSpace) ttsSupportKinds.push(3)
  if (resolveDeepSeekToolsAuth(config) !== null) ttsSupportKinds.push(4)

  if (settingType === '图片模式') {
    if (action === '打开') {
      config.defaultUsePicture = true
      config.defaultUseTTS = false
      return { text: 'ChatGPT将默认以图片回复', quote: true }
    }
    if (action === '关闭') {
      config.defaultUsePicture = false
      return { text: config.defaultUseTTS ? 'ChatGPT将默认以语音回复' : 'ChatGPT将默认以文本回复', quote: true }
    }
    if (action === '设置') {
      return { text: '请使用“#chatgpt打开全局图片模式”或“#chatgpt关闭全局图片模式”命令来设置回复模式', quote: true }
    }
    return { text: '', quote: true }
  }

  if (settingType === '文本模式') {
    if (action === '打开') {
      config.defaultUsePicture = false
      config.defaultUseTTS = false
      return { text: 'ChatGPT将默认以文本回复', quote: true }
    }
    if (action === '关闭') {
      if (config.defaultUseTTS) return { text: 'ChatGPT将默认以语音回复', quote: true }
      if (config.defaultUsePicture) return { text: 'ChatGPT将默认以图片回复', quote: true }
      config.defaultUseTTS = true
      return { text: 'ChatGPT将默认以语音回复', quote: true }
    }
    if (action === '设置') {
      return { text: '请使用“#chatgpt打开全局文本模式”或“#chatgpt关闭全局文本模式”命令来设置回复模式', quote: true }
    }
    return { text: '', quote: true }
  }

  if (settingType === '语音模式') {
    if (ttsSupportKinds.length === 0) {
      return { text: '您没有配置任何语音服务，请前往锅巴面板进行配置', quote: true }
    }
    if (action === '打开') {
      config.defaultUseTTS = true
      config.defaultUsePicture = false
      return { text: 'ChatGPT将默认以语音回复', quote: true }
    }
    if (action === '关闭') {
      config.defaultUseTTS = false
      return { text: config.defaultUsePicture ? 'ChatGPT将默认以图片回复' : 'ChatGPT将默认以文本回复', quote: true }
    }
    if (action === '设置') {
      return { text: '请使用“#chatgpt打开全局语音模式”或“#chatgpt关闭全局语音模式”命令来设置回复模式', quote: true }
    }
    return { text: '', quote: true }
  }

  if (settingType === '回复帮助') {
    return {
      text: '可使用以下命令配置全局回复:\n#chatgpt(打开/关闭)全局(语音/图片/文本)模式\n#chatgpt设置全局(vox|azure|vits)语音角色+角色名称(留空则为随机)\n',
      quote: true
    }
  }

  if (ttsSupportKinds.length === 0) {
    return { text: '您没有配置任何语音服务，请前往锅巴面板进行配置', quote: true }
  }

  if (/(语音角色|角色语音|角色)/.test(settingType)) {
    const voiceKind = match[5]
    let speaker = match[6] || ''
    if (voiceKind === undefined) {
      return { text: '请选择需要设置的语音类型。使用"#chatgpt语音服务"查看支持的语音类型', quote: false }
    }
    if (!speaker.length || speaker === '随机') {
      if (voiceKind === 'vits') config.defaultTTSRole = '随机'
      if (voiceKind === 'azure') config.azureTTSSpeaker = '随机'
      if (voiceKind === 'vox') config.voicevoxTTSSpeaker = '随机'
      return { text: `设置成功,ChatGpt将在${voiceKind}语音模式下随机挑选角色进行回复`, quote: true }
    }
    if (ttsSupportKinds.includes(1) && voiceKind === 'azure') {
      const hit = deps.azureRoleList.find(item => item.name === speaker)
      if (hit && deps.getAzureRoleList().includes(speaker)) {
        config.azureTTSSpeaker = hit.code
        return { text: `ChatGPT默认语音角色已被设置为“${speaker}”`, quote: true }
      }
      return {
        text: `抱歉，没有"${speaker}"这个角色，目前azure模式下支持的角色有${deps.azureRoleList.map(item => item.name).join('、')}`,
        quote: false
      }
    }
    if (ttsSupportKinds.includes(2) && voiceKind === 'vits') {
      const ttsRole = deps.convertSpeaker(speaker)
      if (deps.vitsRoleList.includes(ttsRole)) {
        config.defaultTTSRole = ttsRole
        return { text: `ChatGPT默认语音角色已被设置为“${ttsRole}”`, quote: true }
      }
      return {
        text: `抱歉，我还不认识“${ttsRole}”这个语音角色,可使用'#vits角色列表'查看可配置的角色`,
        quote: true
      }
    }
    if (ttsSupportKinds.includes(3) && voiceKind === 'vox') {
      if (deps.getVoicevoxRoleList().includes(speaker)) {
        const parts = /^(.*?)-(.*)$/.exec(speaker)
        let style: string | null = null
        if (parts) {
          speaker = parts[1] ?? speaker
          style = parts[2] ?? null
        }
        const chosen = deps.voxRoleList.find(item => item.name === speaker)
        if (!chosen) {
          return {
            text: `抱歉，没有"${speaker}"这个角色，目前voicevox模式下支持的角色有${deps.voxRoleList.map(item => item.name).join('、')}`,
            quote: false
          }
        }
        if (style && !chosen.styles.find(item => item.name === style)) {
          return {
            text: `抱歉，"${speaker}"这个角色没有"${style}"这个风格，目前支持的风格有${chosen.styles.map(item => item.name).join('、')}`,
            quote: false
          }
        }
        config.voicevoxTTSSpeaker = chosen.name + (style ? `-${style}` : '')
        return { text: `ChatGPT默认语音角色已被设置为“${speaker}”`, quote: true }
      }
      return {
        text: `抱歉，没有"${speaker}"这个角色，目前voicevox模式下支持的角色有${deps.voxRoleList.map(item => item.name).join('、')}`,
        quote: false
      }
    }
    return { text: `${voiceKind}语音角色设置错误,请检查语音配置~`, quote: true }
  }

  return { text: "无法识别的设置类型\n请使用'#chatgpt全局回复帮助'查看正确命令", quote: true }
}

export async function handleShutUpCommand (
  msg: string,
  context: {
    readonly isGroup: boolean
    readonly groupId?: number
    readonly hasGroup: (groupId: number) => boolean | Promise<boolean>
    readonly redis: ManagementRedisPort
    readonly parseDuration: (raw: string) => number
    readonly formatDuration: (seconds: number) => string
  }
): Promise<{ readonly text: string, readonly handled: boolean }> {
  const duration = msg.replace(/^#chatgpt(本群)?(群\d+)?(闭嘴|关机|休眠|下班)/, '')
  let time = 3_600
  if (duration === '永久') {
    time = 0
  } else if (duration) {
    time = context.parseDuration(duration)
  }
  const setMute = async (key: string): Promise<void> => {
    if (await context.redis.get(key)) await context.redis.del(key)
    if (time > 0) await context.redis.set(key, '1', { EX: time })
    else await context.redis.set(key, '1')
  }
  const match = msg.match(/^#chatgpt群(\d+)?(闭嘴|关机|休眠|下班)(.*)/)
  if (msg.includes('本群')) {
    if (!context.isGroup || context.groupId === undefined) {
      return { text: '主人，这里好像不是群哦', handled: false }
    }
    await setMute(`CHATGPT:SHUT_UP:${context.groupId}`)
    return { text: `好的，已切换休眠状态：倒计时${time > 0 ? context.formatDuration(time) : '永久'}`, handled: true }
  }
  if (match) {
    const groupId = Number.parseInt(match[1] ?? '', 10)
    if (!Number.isFinite(groupId) || !await context.hasGroup(groupId)) {
      return { text: '主人还没告诉我群号呢', handled: false }
    }
    await setMute(`CHATGPT:SHUT_UP:${groupId}`)
    return { text: `好的，即将在群${groupId}中休眠${time > 0 ? context.formatDuration(time) : '永久'}`, handled: true }
  }
  await setMute('CHATGPT:SHUT_UP:ALL')
  return { text: `好的，我会延长休眠时间${time > 0 ? context.formatDuration(time) : '永久'}`, handled: true }
}

export async function handleOpenMouthCommand (
  msg: string,
  context: {
    readonly isGroup: boolean
    readonly groupId?: number
    readonly hasGroup: (groupId: number) => boolean | Promise<boolean>
    readonly redis: ManagementRedisPort
  }
): Promise<{ readonly text: string, readonly handled: boolean }> {
  const match = msg.match(/^#chatgpt群(\d+)/)
  if (msg.includes('本群')) {
    if (await context.redis.get('CHATGPT:SHUT_UP:ALL')) {
      return { text: '当前为休眠模式，没办法做出回应呢', handled: false }
    }
    if (!context.isGroup || context.groupId === undefined) {
      return { text: '主人，这里好像不是群哦', handled: false }
    }
    const key = `CHATGPT:SHUT_UP:${context.groupId}`
    if (await context.redis.get(key)) {
      await context.redis.del(key)
      return { text: '好的主人，我又可以和大家聊天啦', handled: true }
    }
    return { text: '主人，我已经启动过了哦', handled: true }
  }
  if (match) {
    if (await context.redis.get('CHATGPT:SHUT_UP:ALL')) {
      return { text: '当前为休眠模式，没办法做出回应呢', handled: false }
    }
    const groupId = Number.parseInt(match[1] ?? '', 10)
    if (!Number.isFinite(groupId) || !await context.hasGroup(groupId)) {
      return { text: '主人还没告诉我群号呢', handled: false }
    }
    const key = `CHATGPT:SHUT_UP:${groupId}`
    if (await context.redis.get(key)) {
      await context.redis.del(key)
      return { text: `好的主人，我终于又可以在群${groupId}和大家聊天了`, handled: true }
    }
    return { text: `主人，我在群${groupId}中已经是启动状态了哦`, handled: true }
  }
  const keys = await scanShutUpKeys(context.redis)
  if (await context.redis.get('CHATGPT:SHUT_UP:ALL')) {
    await context.redis.del('CHATGPT:SHUT_UP:ALL')
    for (const key of keys) await context.redis.del(key)
    return { text: '好的，我会开启所有群聊响应', handled: true }
  }
  if (keys.length > 0) {
    for (const key of keys) await context.redis.del(key)
    return { text: '已经开启过全群响应啦', handled: true }
  }
  return { text: '我没有在任何群休眠哦', handled: true }
}

export async function handleListShutUpCommand (context: {
  readonly redis: ManagementRedisPort
  readonly formatDuration: (seconds: number) => string
}): Promise<{ readonly text: string, readonly quote: boolean }> {
  const keys = await scanShutUpKeys(context.redis)
  if (!keys || keys.length === 0) {
    return { text: '已经开启过全群响应啦', quote: true }
  }
  const lines: string[] = []
  for (const key of keys) {
    const groupId = key.replace('CHATGPT:SHUT_UP:', '')
    const ttl = await context.redis.ttl(key)
    const ttlFormat = ttl < 0 ? '永久' : context.formatDuration(ttl)
    lines.push(groupId !== 'ALL' ? `群聊${groupId}: ${ttlFormat}` : `全局: ${ttlFormat}`)
  }
  return { text: lines.join('\n'), quote: false }
}

export function validateApiKeyInput (token: string): string | null {
  if (!token.startsWith('sk-') && !token.startsWith('sess-')) {
    return 'OpenAI API Key格式错误。如果是格式特殊的非官方Key请前往锅巴面板手动设置'
  }
  return null
}

export function validateOpenAiBaseUrlInput (url: string): boolean {
  return url.startsWith('http://') || url.startsWith('https://')
}

export interface ConfigChangeEntry {
  readonly item: string
  readonly value: unknown
  readonly old: unknown
  readonly type: 'config' | 'redis'
}

export async function applyImportedConfigData (
  data: Readonly<{ chatConfig?: Record<string, unknown>, redisConfig?: Record<string, unknown> }>,
  deps: {
    readonly config: ManagementConfigStore
    readonly supportedConfigKeys: readonly string[]
    readonly pendingIndicatorConfig: PendingIndicatorConfigPort
    readonly logger?: ManagementLoggerPort
  }
): Promise<readonly ConfigChangeEntry[]> {
  const changeConfig: ConfigChangeEntry[] = []
  const rawChatData = selectImportableConfig(
    migrateLegacyCrossChannelPolicies(data.chatConfig || {}),
    deps.supportedConfigKeys.filter(key => key !== 'version')
  )
  const chatdata = buildGuobaConfigPatch(rawChatData, {
    current: deps.config,
    supportedKeys: deps.supportedConfigKeys.filter(key => key !== 'version')
  })
  const SENSITIVE_IMPORT_KEY = /(?:key|token|secret|password|pass|cookie|auth|credential|proxy|baseurl)/i
  for (let [keyPath, value] of Object.entries(chatdata)) {
    if (keyPath === 'version') continue
    if (keyPath === 'blockWords' || keyPath === 'promptBlockWords') {
      value = Array.isArray(value)
        ? value
        : String(value ?? '').split(/[,，;；|]/).map(s => s.trim()).filter(Boolean)
    } else if (keyPath === 'initiativeChatGroups') {
      if (!Array.isArray(value)) {
        value = String(value ?? '').split(/[,，;；|]/).map(s => s.trim()).filter(Boolean)
      }
    }
    const prevSerialized = typeof deps.config[keyPath] === 'object' ? JSON.stringify(deps.config[keyPath]) : deps.config[keyPath]
    const nextSerialized = typeof value === 'object' ? JSON.stringify(value) : value
    if (prevSerialized !== nextSerialized) {
      const redact = SENSITIVE_IMPORT_KEY.test(keyPath)
      changeConfig.push({
        item: keyPath,
        value: redact ? '***' : nextSerialized,
        old: redact ? '***' : prevSerialized,
        type: 'config'
      })
      if (keyPath === 'observabilityLevel') {
        if (value === 'off') {
          deps.config.observabilityLevel = 'off'
          try { await updateProductionObservabilityLevel('off') } catch { /* best-effort barrier */ }
        } else {
          try {
            const obs = await updateProductionObservabilityLevel(value as 'basic' | 'diagnostic')
            if (obs.kind === 'applied') deps.config.observabilityLevel = value
          } catch { /* keep previous observability level */ }
        }
      } else {
        deps.config[keyPath] = value
      }
    }
  }
  const redisConfig = data.redisConfig || {}
  if (redisConfig.turnConfirm != null) {
    changeConfig.push({
      item: 'turnConfirm',
      value: redisConfig.turnConfirm ? 'on' : 'off',
      old: (await deps.pendingIndicatorConfig.getEnabled()) ? 'on' : 'off',
      type: 'redis'
    })
    await deps.pendingIndicatorConfig.setEnabled(redisConfig.turnConfirm === true)
  }
  if (redisConfig.useMode != null) {
    const importedMode = resolveProviderMode(redisConfig.useMode)
    if (importedMode.migrated) {
      deps.logger?.info?.(providerModeMigrationEvent)
    }
  }
  return Object.freeze(changeConfig)
}

export async function readGuardedRuntimeMode (
  redis: Pick<ManagementRedisPort, 'get'>,
  logger?: ManagementLoggerPort
): Promise<'api'> {
  const modeLogger = logger?.info ? { info: (event: unknown) => logger.info?.(event) } : undefined
  return resolveProviderModeForRuntime(await redis.get('CHATGPT:USE'), modeLogger)
}

export function formatCurrentConfigSummary (
  config: ManagementConfigStore,
  isPrivate: boolean
): readonly string[] {
  const lines = [
    '当前 Provider：OpenAI-compatible API',
    `\n当前模型：${config.model ?? ''}`,
    `\n当前开启流式输出：${String(config.apiStream)}`,
    `\n当前开启主动群聊：${String(config.enableBYM)}`,
    `\n当前隐藏工具：${config.disabledTools?.length ? config.disabledTools.join('、') : '无'}`
  ]
  if (isPrivate) {
    lines.push(`\n当前APIKey：${config.apiKey ?? ''}`)
    lines.push(`\n当前API地址：${config.openAiBaseUrl ?? ''}`)
  }
  return lines
}

export function applyToggleSwitch (
  msg: string,
  current: boolean,
  labels: Readonly<{ alreadyOn: string, turnedOn: string, alreadyOff: string, turnedOff: string }>
): { readonly next: boolean, readonly changed: boolean, readonly text: string } {
  if (msg.includes('开启')) {
    if (current) return { next: true, changed: false, text: labels.alreadyOn }
    return { next: true, changed: true, text: labels.turnedOn }
  }
  if (!current) return { next: false, changed: false, text: labels.alreadyOff }
  return { next: false, changed: true, text: labels.turnedOff }
}
