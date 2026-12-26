import plugin from '../../../lib/plugins/plugin.js'
import { Config, supportedConfigKeys } from '../utils/config.js'
import {
  formatDuration,
  getAzureRoleList,
  getUserReplySetting,
  getVitsRoleList,
  getVoicevoxRoleList,
  makeForwardMsg,
  parseDuration
} from '../utils/common.js'
import { convertSpeaker, speakers as vitsRoleList } from '../utils/tts.js'
import fs from 'fs'
import loader from '../../../lib/plugins/loader.js'
import { supportConfigurations as voxRoleList } from '../utils/tts/voicevox.js'
import { supportConfigurations as azureRoleList } from '../utils/tts/microsoft-azure.js'
import fetch from 'node-fetch'
import { resolvePluginPath } from '../dist/runtime/plugin-context.js'
import { buildCommandHelp, commandHelpRule } from '../dist/runtime/command-help.js'
import { createPendingIndicatorConfigPort } from '../dist/runtime/presentation/pending-indicator-config.js'
import {
  RETIRED_TOOLBOX_MESSAGES,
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
  validateOpenAiBaseUrlInput
} from '../dist/runtime/yunzai-management-controller.js'

const pendingIndicatorConfig = createPendingIndicatorConfigPort(redis)

export class ChatgptManagement extends plugin {
  constructor (e) {
    super({
      name: 'ChatGPT-Plugin 管理',
      dsc: '插件的管理项配置，让你轻松掌控各个功能的开闭和管理。包含各种实用的配置选项，让你的聊天更加便捷和高效！',
      event: 'message',
      priority: 500,
      rule: [
        { reg: '^#chatgpt开启(问题)?(回复)?确认', fnc: 'turnOnConfirm', permission: 'master' },
        { reg: '^#chatgpt关闭(问题)?(回复)?确认', fnc: 'turnOffConfirm', permission: 'master' },
        { reg: '^#chatgpt(模式(帮助)?|切换API)$', fnc: 'modeHelp' },
        { reg: '^#chatgpt版本(信息)', fnc: 'versionChatGPTPlugin' },
        { reg: '^#chatgpt(本群)?(群\\d+)?(闭嘴|关机|休眠|下班)', fnc: 'shutUp', permission: 'master' },
        { reg: '^#chatgpt(本群)?(群\\d+)?(张嘴|开口|说话|上班)$', fnc: 'openMouth', permission: 'master' },
        { reg: '^#chatgpt查看?(闭嘴|关机|休眠|下班)列表$', fnc: 'listShutUp', permission: 'master' },
        { reg: '^#chatgpt设置(API|key)(Key|key)$', fnc: 'setAPIKey', permission: 'master' },
        { reg: '^#chatgpt设置(API|api)设定$', fnc: 'setAPIPromptPrefix', permission: 'master' },
        { reg: '^#chatgpt查看(API|api)设定$', fnc: 'queryAPIPromptPrefix', permission: 'master' },
        { reg: '^#chatgpt(打开|关闭|设置)?全局((文本模式|图片模式|语音模式|((azure|vits|vox)?语音角色|角色语音|角色).*)|回复帮助)$', fnc: 'setDefaultReplySetting', permission: 'master' },
        { reg: '^#(chatgpt)?(关闭|打开)群聊上下文$', fnc: 'enableGroupContext', permission: 'master' },
        { reg: '^#chatgpt(允许|禁止|打开|关闭|同意)私聊$', fnc: 'enablePrivateChat', permission: 'master' },
        { reg: '^#(chatgpt)?(设置|修改)管理密码', fnc: 'setAdminPassword', permission: 'master' },
        { reg: '^#(chatgpt)?(设置|修改)用户密码', fnc: 'setUserPassword' },
        { reg: '^#(chatgpt)?工具箱', fnc: 'toolsPage', permission: 'master' },
        { reg: '^#chatgpt系统(设置|配置|管理)', fnc: 'adminPage', permission: 'master' },
        { reg: '^#chatgpt用户(设置|配置|管理)', fnc: 'userPage' },
        { reg: commandHelpRule, fnc: 'commandHelp' },
        { reg: '^#(chatgpt)?语音切换.*', fnc: 'ttsSwitch', permission: 'master' },
        { reg: '^#(chatgpt)?(vits|azure|vox|deepseek)?语音(角色列表|服务)$', fnc: 'getTTSRoleList' },
        { reg: '^#(chatgpt)?查看回复设置$', fnc: 'viewUserSetting' },
        { reg: '^#chatgpt导出配置', fnc: 'exportConfig', permission: 'master' },
        { reg: '^#chatgpt导入配置', fnc: 'importConfig', permission: 'master' },
        { reg: '^#chatgpt模型列表$', fnc: 'viewAPIModel' },
        { reg: '^#chatgpt设置(API|api)模型$', fnc: 'setAPIModel', permission: 'master' },
        { reg: '^#chatgpt设置(API|api)反代$', fnc: 'setOpenAiBaseUrl', permission: 'master' },
        { reg: '^#chatgpt查看当前配置$', fnc: 'queryConfig', permission: 'master' },
        { reg: '^#chatgpt(开启|关闭)(api|API)流$', fnc: 'switchStream', permission: 'master' },
        { reg: '^#chatgpt(开启|关闭)(工具箱|后台服务)$', fnc: 'switchToolbox', permission: 'master' },
        { reg: '^#chatgpt(开启|关闭)(伪人|bym)$', fnc: 'switchBYM', permission: 'master' }
      ]
    })
    this.task = []
    this.reply = async (msg, quote, data) => {
      if (!Config.enableMd) return e.reply(msg, quote, data)
      const handler = e.runtime?.handler || {}
      const btns = await handler.call('chatgpt.button.post', this.e)
      if (btns) {
        const btnElement = { type: 'button', content: btns }
        msg = Array.isArray(msg) ? [...msg, btnElement] : [msg, btnElement]
      }
      return e.reply(msg, quote, data)
    }
  }

  async viewUserSetting (e) {
    const userSetting = await getUserReplySetting(this.e)
    await this.reply(formatUserReplySetting(this.e.sender.user_id, userSetting, Config.ttsMode), e.isGroup)
    return true
  }

  async getTTSRoleList (e) {
    const userReplySetting = await getUserReplySetting(this.e)
    const wantsVits = /^#(chatgpt)?vits语音角色列表/.test(e.msg) ||
      (/^#(chatgpt)?语音角色列表/.test(e.msg) && userReplySetting.useTTS &&
        (!Config.ttsMode || Config.ttsMode === 'vits-uma-genshin-honkai'))
    if (wantsVits) {
      await this.reply(await getVitsRoleList(this.e))
      return true
    }
    const result = resolveTtsRoleListQuery(e.msg, userReplySetting, Config.ttsMode, {
      getAzureRoleList,
      getVitsRoleList: () => '',
      getVoicevoxRoleList
    })
    if (result.kind === 'forward') {
      await this.reply(await makeForwardMsg(e, [...result.chunks], result.title))
      return true
    }
    await this.reply(result.text)
    return result.handled
  }

  async ttsSwitch (e) {
    const userReplySetting = await getUserReplySetting(this.e)
    const result = applyTtsSwitch(e.msg, userReplySetting, Config)
    await this.reply(result.text, result.quoteGroup ? e.isGroup : false)
    return false
  }

  async commandHelp (e) {
    const result = buildCommandHelp(loader.priority, e.msg)
    if (result.kind === 'notice') {
      await this.reply(result.text)
      return false
    }
    if (!result.lines.length) {
      await this.reply('没有找到符合的结果，换个关键词吧！', e.isGroup)
      return 0
    }
    if (result.kind === 'search' && result.lines.length <= 5) {
      await this.reply(result.lines.join('\n'), e.isGroup)
    } else {
      await this.reply(await makeForwardMsg(e, result.lines, result.title))
    }
    return result.kind === 'search' ? 1 : true
  }

  async enablePrivateChat (e) {
    Config.enablePrivateChat = !!e.msg.match(/(允许|打开|同意)/)
    await this.reply('设置成功', e.isGroup)
    return false
  }

  async enableGroupContext (e) {
    const match = e.msg.match(/(关闭|打开)/)
    if (match) {
      const opening = match[1] === '打开'
      Config.enableGroupContext = opening
      await this.reply(opening ? '已打开群聊上下文功能' : '已关闭群聊上下文功能', true)
    }
    return false
  }

  async setDefaultReplySetting (e) {
    const result = applyDefaultReplySetting(e.msg, Config, {
      azureRoleList,
      vitsRoleList,
      voxRoleList,
      getAzureRoleList,
      getVitsRoleList: () => getVitsRoleList(this.e),
      getVoicevoxRoleList,
      convertSpeaker
    })
    await this.reply(result.text, result.quote)
  }

  async turnOnConfirm () {
    await pendingIndicatorConfig.setEnabled(true)
    await this.reply('已开启显示正在思考提示', true)
    return false
  }

  async turnOffConfirm () {
    await pendingIndicatorConfig.setEnabled(false)
    await this.reply('已关闭显示正在思考提示', true)
    return false
  }

  async versionChatGPTPlugin () {
    await this.reply(formatVersionInfo(Config.version))
  }

  async modeHelp () {
    await readGuardedRuntimeMode(redis, logger)
    await this.reply('GroupMate 当前仅支持 OpenAI-compatible API。')
  }

  async shutUp (e) {
    const result = await handleShutUpCommand(e.msg, {
      isGroup: Boolean(e.isGroup),
      groupId: e.group?.group_id,
      hasGroup: async groupId => Boolean((await e.bot?.getGroupList?.())?.get?.(groupId)),
      redis,
      parseDuration,
      formatDuration
    })
    await this.reply(result.text)
    if (!result.handled) return false
  }

  async openMouth (e) {
    const result = await handleOpenMouthCommand(e.msg, {
      isGroup: Boolean(e.isGroup),
      groupId: e.group?.group_id,
      hasGroup: async groupId => Boolean((await e.bot?.getGroupList?.())?.get?.(groupId)),
      redis
    })
    await this.reply(result.text)
    if (!result.handled) return false
  }

  async listShutUp () {
    const result = await handleListShutUpCommand({ redis, formatDuration })
    await this.reply(result.text, result.quote)
  }

  async setAPIKey (e) {
    if (e.isGroup || !e.isPrivate) {
      await this.reply('为保护密钥安全，请私聊发送此命令。', true)
      return true
    }
    this.setContext('saveAPIKey')
    await this.reply('请发送OpenAI API Key（发送「取消」放弃）。', true)
    return false
  }

  async saveAPIKey () {
    if (!this.e.msg) return
    if (this.e.msg.trim() === '取消') {
      await this.reply('已取消设置 API Key', true)
      this.finish('saveAPIKey')
      return
    }
    const invalid = validateApiKeyInput(this.e.msg)
    if (invalid) {
      await this.reply(invalid, true)
      this.finish('saveAPIKey')
      return
    }
    Config.apiKey = this.e.msg
    await this.reply('OpenAI API Key设置成功。请重启机器人使新 API 配置生效。', true)
    this.finish('saveAPIKey')
  }

  async setAPIPromptPrefix () {
    this.setContext('saveAPIPromptPrefix')
    await this.reply('请发送用于API模式的设定', true)
    return false
  }

  async saveAPIPromptPrefix () {
    if (!this.e.msg) return
    if (this.e.msg === '取消') {
      await this.reply('已取消设置API设定', true)
      this.finish('saveAPIPromptPrefix')
      return
    }
    Config.promptPrefixOverride = this.e.msg
    await this.reply('API模式的设定设置成功', true)
    this.finish('saveAPIPromptPrefix')
  }

  async queryAPIPromptPrefix () {
    await this.reply(Config.promptPrefixOverride, true)
  }

  async setAdminPassword () {
    await this.reply(RETIRED_TOOLBOX_MESSAGES.adminPassword, true)
    return true
  }

  async setUserPassword () {
    await this.reply(RETIRED_TOOLBOX_MESSAGES.userPassword, true)
    return true
  }

  async adminPage () {
    await this.reply(RETIRED_TOOLBOX_MESSAGES.adminPage, true)
    return true
  }

  async userPage () {
    await this.reply(RETIRED_TOOLBOX_MESSAGES.userPage, true)
    return true
  }

  async toolsPage () {
    await this.reply(RETIRED_TOOLBOX_MESSAGES.toolsPage, true)
    return true
  }

  async exportConfig (e) {
    if (e.isGroup || !e.isPrivate) {
      await this.reply('请私聊发送命令', true)
      return true
    }
    const redisConfig = { turnConfirm: await pendingIndicatorConfig.getEnabled() }
    if (await redis.exists('CHATGPT:USE') !== 0) {
      redisConfig.useMode = await readGuardedRuntimeMode(redis, logger)
    }
    const filepath = resolvePluginPath('resources', 'view', 'setting_view.json')
    const configView = JSON.parse(fs.readFileSync(filepath, 'utf8'))
    const chatConfig = Object.fromEntries(supportedConfigKeys.map(key => [key, Config[key]]))
    const buf = Buffer.from(JSON.stringify({ chatConfig, redisConfig, view: configView }))
    e.friend.sendFile(buf, `GroupMate Config ${Date.now()}.json`)
    return true
  }

  async importConfig (e) {
    if (e.isGroup || !e.isPrivate) {
      await this.reply('请私聊发送命令', true)
      return true
    }
    this.setContext('doImportConfig')
    await this.reply('请发送配置文件')
  }

  async doImportConfig () {
    const file = this.e.message.find(item => item.type === 'file')
    if (file) {
      const fileUrl = await this.e.friend.getFileUrl(file.fid)
      if (!fileUrl) {
        await this.reply('无法获取配置文件下载地址')
        this.finish('doImportConfig')
        return
      }
      try {
        const response = await fetch(fileUrl, { signal: AbortSignal.timeout(15_000) })
        if (!response.ok) {
          await this.reply('配置文件下载失败')
          this.finish('doImportConfig')
          return
        }
        const MAX_IMPORT_BYTES = 512 * 1024
        const contentLen = Number(response.headers.get('content-length') || 0)
        if (Number.isFinite(contentLen) && contentLen > MAX_IMPORT_BYTES) {
          try { await response.body?.cancel?.() } catch { /* ignore cancel error */ }
          await this.reply('配置文件过大')
          this.finish('doImportConfig')
          return
        }
        const chunks = []
        let total = 0
        for await (const chunk of response.body) {
          total += chunk.byteLength
          if (total > MAX_IMPORT_BYTES) {
            await this.reply('配置文件过大')
            this.finish('doImportConfig')
            return
          }
          chunks.push(chunk)
        }
        const rawText = Buffer.concat(chunks).toString('utf8')
        const data = JSON.parse(rawText)
        const changeConfig = await applyImportedConfigData(data, {
          config: Config,
          supportedConfigKeys,
          pendingIndicatorConfig,
          logger
        })
        await this.reply(await makeForwardMsg(
          this.e,
          changeConfig.map(msg => `修改项:${msg.item}\n旧数据\n\n${msg.old}\n\n新数据\n ${msg.value}`)
        ))
      } catch {
        await this.reply('配置文件错误')
      }
    } else {
      await this.reply('未找到配置文件', false)
      return false
    }
    this.finish('doImportConfig')
  }

  async viewAPIModel (e) {
    const contents = [
      '当前模型：' + (Config.model || '未设置'),
      '可用模型由所配置的 OpenAI-compatible 服务决定，本插件不维护模型清单。',
      '请查阅服务方文档后用 #chatgpt设置API模型 设置。'
    ]
    await this.reply(await makeForwardMsg(e, contents, '模型列表'))
  }

  async setAPIModel () {
    this.setContext('saveAPIModel')
    await this.reply('请发送API模型', true)
    return false
  }

  async saveAPIModel () {
    if (!this.e.msg) return
    Config.model = this.e.msg
    await this.reply('API模型设置成功', true)
    this.finish('saveAPIModel')
  }

  async setOpenAiBaseUrl (e) {
    if (e.isGroup || !e.isPrivate) {
      await this.reply('为保护配置安全，请私聊发送此命令。', true)
      return true
    }
    this.setContext('saveOpenAiBaseUrl')
    await this.reply('请发送API反代（发送「取消」放弃）。', true)
    return false
  }

  async saveOpenAiBaseUrl () {
    if (!this.e.msg) return
    const value = this.e.msg.trim()
    if (value === '取消') {
      await this.reply('已取消设置 API 反代', true)
      this.finish('saveOpenAiBaseUrl')
      return
    }
    if (validateOpenAiBaseUrlInput(value)) {
      Config.openAiBaseUrl = value
      await this.reply('API反代设置成功。请重启机器人使新 API 配置生效。', true)
    } else {
      await this.reply('你的输入不是一个有效的URL,请检查是否含有http://或https://', true)
    }
    this.finish('saveOpenAiBaseUrl')
  }

  async queryConfig (e) {
    await readGuardedRuntimeMode(redis, logger)
    await this.reply([...formatCurrentConfigSummary(Config, Boolean(e.isPrivate))])
  }

  async switchStream (e) {
    const result = applyToggleSwitch(e.msg, Boolean(Config.apiStream), {
      alreadyOn: '已经开启了',
      turnedOn: '好的，已经打开API流式输出',
      alreadyOff: '已经是关闭得了',
      turnedOff: '好的，已经关闭API流式输出'
    })
    if (result.changed) Config.apiStream = result.next
    await this.reply(result.text)
  }

  async switchToolbox (e) {
    if (!e.msg.includes('开启') && Config.enableToolbox) {
      Config.enableToolbox = false
    }
    await this.reply(RETIRED_TOOLBOX_MESSAGES.switchToolbox)
  }

  async switchBYM (e) {
    const result = applyToggleSwitch(e.msg, Boolean(Config.enableBYM), {
      alreadyOn: '已经开启了',
      turnedOn: '好的，已经打开bym模式',
      alreadyOff: '已经是关闭的了',
      turnedOff: '好的，已经关闭bym模式'
    })
    if (result.changed) {
      Config.enableBYM = result.next
      if (result.next) await this.reply('开启中', true)
    }
    await this.reply(result.text)
  }
}
