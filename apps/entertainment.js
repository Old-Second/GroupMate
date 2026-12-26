import plugin from '../../../lib/plugins/plugin.js'
import { Config } from '../utils/config.js'
let cachedEmojiData = null
const emojiComboCooldown = new Map()
const emojiComboUrlCache = new Map()
import { generateHello } from '../utils/randomMessage.js'
import { generateVitsAudio } from '../utils/tts.js'
import fs from 'fs'
import { emojiRegex } from '../dist/runtime/emoji-kitchen.js'
import { getImageOcrText, getImg, makeForwardMsg, mkdirs, render } from '../utils/common.js'
import uploadRecord from '../utils/uploadRecord.js'
import { makeWordcloud } from '../dist/runtime/wordcloud.js'
import { translate, translateLangSupports } from '../dist/runtime/translation-service.js'
import AzureTTS from '../utils/tts/microsoft-azure.js'
import VoiceVoxTTS from '../utils/tts/voicevox.js'
import { listYunzaiBots } from '../dist/runtime/yunzai-bot-registry.js'
import { runScheduledGreetings, sendScheduledGroupMessage } from '../dist/runtime/ScheduledGreeting.js'
import { getProductionYunzaiAgent } from '../dist/runtime/production-yunzai-agent.js'
import { getHostDeepSeekTools, getHostPolicyFetch } from '../dist/runtime/host/host-composition.js'
import { resolvePluginPath } from '../dist/runtime/plugin-context.js'
import {
  GREETING_HELP_TEXT,
  applyGreetingSettingsCommand,
  formatTranslateHelp,
  resolveEmojiComboUrl,
  resolveLatestWordcloudHours,
  resolveNamedWordcloudDurationHours
} from '../dist/runtime/yunzai-entertainment-controller.js'

let useSilk = false
try {
  await import('node-silk')
  useSilk = true
} catch (e) {
  useSilk = false
}
export class Entertainment extends plugin {
  constructor (e) {
    super({
      name: 'ChatGPT-Plugin 娱乐小功能',
      dsc: '让你的聊天更有趣！现已支持主动打招呼、表情合成、群聊词云统计、文本翻译与图片ocr小功能！',
      event: 'message',
      priority: 500,
      rule: [
        {
          reg: '^#chatgpt打招呼(帮助)?',
          fnc: 'sendMessage',
          permission: 'master'
        },
        {
          reg: '^#chatgpt(查看|设置|删除)打招呼',
          fnc: 'handleSentMessage',
          permission: 'master'
        },
        {
          reg: `^(${emojiRegex()}){2}$`,
          fnc: 'combineEmoj'
        },
        {
          // 先匹配带范围和对象的形式，再回落到最近 N 小时，否则 #词云 永远被下一条吃掉
          reg: '^#(我的)?(本月|本周|今日)?词云\\s*$',
          fnc: 'wordcloud_new'
        },
        {
          reg: '^#(|最新)词云(\\d{1,2}h{0,1}|)$',
          fnc: 'wordcloud_latest'
        },
        {
          reg: '^#?(今日词云|群友在聊什么)$',
          fnc: 'wordcloud_new'
        },
        {
          reg: '^#((寄批踢|gpt|GPT)?翻[\\s\\S]*|chatgpt翻译帮助)',
          fnc: 'translate'
        },
        {
          reg: '^#ocr',
          fnc: 'ocr'
        },
      ]
    })
    this.task = [
      {
        // 设置十分钟左右的浮动
        cron: '0 ' + Math.ceil(Math.random() * 10) + ' 7-23/' + Config.helloInterval + ' * * ?',
        // cron: '*/2 * * * *',
        name: 'ChatGPT主动随机说话',
        fnc: this.sendRandomMessage.bind(this)
      }
    ]
    this.reply = async (msg, quote, data) => {
      if (!Config.enableMd) {
        return e.reply(msg, quote, data)
      }
      let handler = e.runtime?.handler || {}
      const btns = await handler.call('chatgpt.button.post', this.e)
      const btnElement = {
        type: 'button',
        content: btns
      }
      if (Array.isArray(msg)) {
        msg.push(btnElement)
      } else {
        msg = [msg, btnElement]
      }
      return e.reply(msg, quote, data)
    }
  }

  async ocr (e) {
    let imgOcrText = []
    if (Config.enableDeepSeekOcr !== false) {
      const dsClient = getHostDeepSeekTools()
      const policyFetch = getHostPolicyFetch()
      if (dsClient?.isConfigured() && policyFetch) {
        const imgs = await getImg(e)
        if (Array.isArray(imgs)) {
          for (const url of imgs.slice(0, 8)) {
            if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) continue
            try {
              const resp = await policyFetch.request({
                url,
                policy: { kind: 'open_http', maxBytes: 16 * 1024 * 1024, allowedContentTypes: ['image/*'] },
                timeoutMs: 15_000
              })
              if (resp.status >= 200 && resp.status < 300) {
                const ocr = await dsClient.ocrDocument({ bytes: resp.body, filename: 'image.png', mimeType: resp.contentType || 'image/png' })
                if (ocr.ok && ocr.data.text.trim() !== '') imgOcrText.push(ocr.data.text.trim())
              }
            } catch {
              // Fallback to legacy host OCR below.
            }
          }
        }
      }
    }
    if (imgOcrText.length === 0) {
      const legacy = await getImageOcrText(e)
      if (Array.isArray(legacy)) imgOcrText = legacy
      else if (legacy) imgOcrText = [legacy]
    }
    if (!imgOcrText || imgOcrText.length === 0) {
      await this.reply('没有识别到文字', e.isGroup)
      return false
    }
    const replyMsg = await makeForwardMsg(e, imgOcrText, 'OCR结果')
    await this.reply(replyMsg, e.isGroup)
  }

  async translate (e) {
    const translateLangLabels = translateLangSupports.map(item => item.label).join('，')
    const translateLangLabelAbbrS = translateLangSupports.map(item => item.abbr).join('，')
    if (e.msg.trim() === '#chatgpt翻译帮助') {
      await this.reply(formatTranslateHelp(translateLangLabels))
      return true
    }
    const regExp = /^#(寄批踢|gpt|GPT)?翻(.)([\s\S]*)/
    const match = e.msg.trim().match(regExp)
    if (!match) {
      await this.reply(`输入格式有误，当前支持${translateLangLabels}`, e.isGroup)
      return false
    }
    let languageCode = match[2] === '译' ? 'auto' : match[2]
    let pendingText = match[3]
    const isImg = !!(await getImg(e))?.length
    let result = []
    let multiText = false
    if (languageCode !== 'auto' && !translateLangLabelAbbrS.includes(languageCode)) {
      await this.reply(`输入格式有误或暂不支持该语言，\n当前支持${translateLangLabels}`, e.isGroup)
      return false
    }
    // 引用回复
    if (e.source) {
      if (pendingText.length) {
        await this.reply('引用模式下不需要添加翻译文本，已自动忽略输入文本...((*・∀・）ゞ→→”', e.isGroup)
      }
    } else {
      if (isImg && pendingText) {
        await this.reply('检测到图片输入，已自动忽略输入文本...((*・∀・）ゞ→→', e.isGroup)
      }
      if (!pendingText && !isImg) {
        await this.reply('你让我翻译啥呢￣へ￣！', e.isGroup)
        return false
      }
    }
    if (isImg) {
      let imgOcrText = await getImageOcrText(e)
      multiText = Array.isArray(imgOcrText)
      if (Array.isArray(imgOcrText) ? imgOcrText.length > 0 : Boolean(imgOcrText)) {
        pendingText = imgOcrText
      } else {
        await this.reply('没有识别到有效文字(・-・*)', e.isGroup)
        return false
      }
    } else {
      if (e.source) {
        let previousMsg
        if (e.isGroup) {
          previousMsg = (await e.group.getChatHistory(e.source.seq, 1)).pop()?.message
        } else {
          previousMsg = (await e.friend.getChatHistory(e.source.time, 1)).pop()?.message
        }
        // logger.warn('previousMsg', previousMsg)
        const quotedText = Array.isArray(previousMsg)
          ? previousMsg.find(msg => msg.type === 'text')?.text
          : undefined
        if (quotedText) {
          pendingText = quotedText
        } else {
          await this.reply('这是什么怪东西!(⊙ˍ⊙)', e.isGroup)
          return false
        }
      }
    }
    try {
      if (multiText) {
        result = await Promise.all(pendingText.map(text => translate(text, languageCode)))
      } else {
        result = await translate(pendingText, languageCode)
      }
      // logger.warn(multiText, result)
    } catch (err) {
      await this.reply(err.message, e.isGroup)
      return false
    }
    // const totalLength = Array.isArray(result)
    //   ? result.reduce((acc, cur) => acc + cur.length, 0)
    //   : result.length
    if (multiText) {
      // 多条翻译结果
      if (Array.isArray(result)) {
        result = await makeForwardMsg(e, result, '翻译结果')
      } else {
        result = ('译文：\n' + result.trim()).split()
        result.unshift('原文：\n' + pendingText.trim())
        result = await makeForwardMsg(e, result, '翻译结果')
      }
      await this.reply(result, e.isGroup)
      return true
    }
    // 保持原格式输出
    result = Array.isArray(result) ? result.join('\n') : result
    await this.reply(result, e.isGroup)
    return true
  }

  async wordcloud_latest (e) {
    if (e.isGroup) {
      let groupId = e.group_id
      const { ok, hours: duration } = resolveLatestWordcloudHours(e.msg)
      if (!ok) {
        await this.reply('最多只能统计24小时内的记录哦，你可以使用#本周词云和#本月词云获取更长时间的统计~')
        return false
      }
      const lockKey = `CHATGPT:WORDCLOUD:${groupId}`
      const acquired = await redis.set(lockKey, '1', { NX: true, EX: 600 })
      if (!acquired) {
        await this.reply('别着急，上次统计还没完呢')
        return true
      }
      await this.reply('在统计啦，请稍等...')
      try {
        // makeWordcloud 只返回图片，必须在这里投递，否则命令没有任何结果
        let img = await makeWordcloud(e, e.group_id, duration, undefined, { render, debug: Config.debug, logger })
        await this.reply(img, true)
      } catch (err) {
        logger.error(err)
        await this.reply('词云生成失败，请稍后重试。', true)
      } finally {
        await redis.del(lockKey)
      }
    } else {
      await this.reply('请在群里发送此命令')
    }
  }

  async wordcloud_new (e) {
    if (e.isGroup) {
      let groupId = e.group_id
      let userId
      if (e.msg.includes('我的')) {
        userId = e.sender.user_id
      }
      let at = e.message.find(m => m.type === 'at')
      if (at) {
        userId = at.qq
      }
      const lockKey = `CHATGPT:WORDCLOUD_NEW:${groupId}_${userId || 'all'}`
      const acquired = await redis.set(lockKey, '1', { NX: true, EX: 600 })
      if (!acquired) {
        await this.reply('别着急，上次统计还没完呢')
        return true
      }
      await this.reply('在统计啦，请稍等...')
      const duration = resolveNamedWordcloudDurationHours(e.msg)
      try {
        // makeWordcloud 只返回图片，必须在这里投递，否则命令没有任何结果
        let img = await makeWordcloud(e, e.group_id, duration, userId, { render, debug: Config.debug, logger })
        await this.reply(img, true)
      } catch (err) {
        logger.error(err)
        await this.reply('词云生成失败，请稍后重试。', true)
      } finally {
        await redis.del(lockKey)
      }
    } else {
      await this.reply('请在群里发送此命令')
    }
  }

  async combineEmoj (e) {
    if (e.isGroup) {
      const nowMs = Date.now()
      const last = emojiComboCooldown.get(e.group_id) ?? 0
      if (nowMs - last < 3_000) return false
      if (emojiComboCooldown.size >= 256) {
        const oldest = emojiComboCooldown.keys().next().value
        if (oldest !== undefined) emojiComboCooldown.delete(oldest)
      }
      emojiComboCooldown.set(e.group_id, nowMs)
    }
    mkdirs('data/chatgpt/emoji')
    if (!cachedEmojiData) {
      const fullPath = fs.realpathSync(resolvePluginPath('resources', 'emojiData.json'))
      cachedEmojiData = JSON.parse(fs.readFileSync(fullPath, 'utf8'))
    }
    const comboCacheKey = `${Config.emojiBaseURL ?? ''}\0${e.msg}`
    let combo = emojiComboUrlCache.get(comboCacheKey)
    if (combo === undefined) {
      combo = resolveEmojiComboUrl(e.msg, cachedEmojiData, Config.emojiBaseURL)
      if (combo) {
        if (emojiComboUrlCache.size >= 128) {
          const oldest = emojiComboUrlCache.keys().next().value
          if (oldest !== undefined) emojiComboUrlCache.delete(oldest)
        }
        emojiComboUrlCache.set(comboCacheKey, combo)
      }
    } else {
      emojiComboUrlCache.delete(comboCacheKey)
      emojiComboUrlCache.set(comboCacheKey, combo)
    }
    if (!combo) return false
    const { left, right, url } = combo
    logger.info('combine ' + e.msg)
    const resultFileLoc = `data/chatgpt/emoji/${left}_${right}.jpg`
    if (fs.existsSync(resultFileLoc)) {
      const image = segment.image(resultFileLoc)
      image.asface = true
      await this.reply(image, true)
      return true
    }
    logger.mark(`合成emoji：${left} ${right}`)
    if (!url) {
      await this.reply('不支持合成', true)
      return false
    }
    const image = segment.image(url)
    image.asface = true
    await this.reply(image, true)
    return true
  }

  async sendMessage (e) {
    if (e.msg.match(/^#chatgpt打招呼帮助/) !== null) {
      await this.reply(GREETING_HELP_TEXT)
      return false
    }
    let groupId = e.msg.replace(/^#chatgpt打招呼/, '')
    logger.info(groupId)
    groupId = parseInt(groupId)
    if (groupId && !e.bot.gl.get(groupId)) {
      await this.reply('机器人不在这个群里！')
      return
    }
    let message = await generateHello({
      bot: e.bot,
      // A bare command replies in the current chat; use that group's context.
      groupId: groupId || e.group_id
    })
    let sendable = message
    logger.info(`打招呼给群聊${groupId}：` + message)
    if (Config.defaultUseTTS) {
      let audio = await generateVitsAudio(message, Config.defaultTTSRole)
      sendable = segment.record(audio)
    }
    if (!groupId) {
      await this.reply(sendable)
    } else {
      await e.bot.sendGroupMsg(groupId, sendable)
      await this.reply('发送成功！')
    }
  }

  async sendRandomMessage () {
    // Yunzai callback and existing TTS adapters remain host glue; the bounded loop and send port are TypeScript.
    let pendingTempAudio = null
    return await runScheduledGreetings({
      claim: (bot, groupId) => getProductionYunzaiAgent().claimScheduledGreeting(bot, groupId),
      canRender: () => !Config.defaultUseTTS || Boolean(Config.azureTTSKey || Config.ttsSpace || Config.voicevoxSpace),
      groups: Config.initiativeChatGroups || [],
      probability: Config.helloProbability,
      bots: this.e ? [this.e.bot] : listYunzaiBots(),
      generate: (bot, groupId) => generateHello({ bot, groupId }),
      render: async message => {
        if (Config.defaultUseTTS) {
          let audio
          let isAzureTemp = false
          const [defaultVitsTTSRole, defaultAzureTTSRole, defaultVoxTTSRole] = [Config.defaultTTSRole, Config.azureTTSSpeaker, Config.voicevoxTTSSpeaker]
          let ttsSupportKinds = []
          if (Config.azureTTSKey) ttsSupportKinds.push(1)
          if (Config.ttsSpace) ttsSupportKinds.push(2)
          if (Config.voicevoxSpace) ttsSupportKinds.push(3)
          if (!ttsSupportKinds.length) {
            logger.warn('没有配置任何语音服务！')
            return null
          }
          const randomIndex = Math.floor(Math.random() * ttsSupportKinds.length)
          switch (ttsSupportKinds[randomIndex]) {
            case 1 : {
              try {
                const isEn = AzureTTS.supportConfigurations.find(config => config.code === defaultAzureTTSRole)?.language?.includes('en')
                if (isEn) {
                  message = (await translate(message, '英')).replaceAll('\n', '')
                }
                audio = await AzureTTS.generateAudio(message, {
                  speaker: defaultAzureTTSRole
                })
                isAzureTemp = true
              } catch (err) {
                logger.warn('打招呼语音生成失败。')
              }
              break
            }
            case 2 : {
              if (Config.autoJapanese) {
                try {
                  message = await translate(message, '日')
                } catch (err) {
                  logger.warn('打招呼语音生成失败。')
                }
              }
              try {
                audio = await generateVitsAudio(message, defaultVitsTTSRole, '中日混合（中文用[ZH][ZH]包裹起来，日文用[JA][JA]包裹起来）')
              } catch (err) {
                logger.warn('打招呼语音生成失败。')
              }
              break
            }
            case 3 : {
              try {
                message = (await translate(message, '日')).replaceAll('\n', '')
                audio = await VoiceVoxTTS.generateAudio(message, {
                  speaker: defaultVoxTTSRole
                })
              } catch (err) {
                logger.warn('打招呼语音生成失败。')
              }
              break
            }
          }
          if (!audio) return null
          if (useSilk) {
            try {
              return await uploadRecord(audio)
            } finally {
              if (isAzureTemp && typeof audio === 'string') {
                await fs.promises.unlink(audio).catch(() => undefined)
              }
            }
          }
          try {
            const payload = segment.record(audio)
            if (isAzureTemp && typeof audio === 'string') pendingTempAudio = audio
            return payload
          } catch (err) {
            if (isAzureTemp && typeof audio === 'string') {
              await fs.promises.unlink(audio).catch(() => undefined)
            }
            throw err
          }
        }
        return message
      },
      send: async (bot, groupId, payload) => {
        try {
          return await sendScheduledGroupMessage(bot, groupId, payload)
        } finally {
          if (pendingTempAudio) {
            const tempFile = pendingTempAudio
            pendingTempAudio = null
            await fs.promises.unlink(tempFile).catch(() => undefined)
          }
        }
      }
    })
  }

  async handleSentMessage (e) {
    const result = applyGreetingSettingsCommand(e.msg, {
      initiativeChatGroups: Config.initiativeChatGroups,
      helloInterval: Config.helloInterval,
      helloProbability: Config.helloProbability
    }, Boolean(e.isGroup))
    if (result.next) {
      Config.initiativeChatGroups = result.next.initiativeChatGroups
      Config.helloInterval = result.next.helloInterval
      Config.helloProbability = result.next.helloProbability
    }
    await this.reply(result.reply)
    return false
  }
}
