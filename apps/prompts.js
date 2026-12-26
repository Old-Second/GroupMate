import plugin from '../../../lib/plugins/plugin.js'
import { Config } from '../utils/config.js'
import { getMasterQQ, makeForwardMsg, getUin } from '../utils/common.js'
import { deleteOnePrompt, getPromptByName, readPrompts, saveOnePrompt } from '../utils/prompts.js'
import { safePromptName } from '../dist/runtime/web-request-guards.js'
import AzureTTS from '../utils/tts/microsoft-azure.js'
import { resolvePluginPath } from '../dist/runtime/plugin-context.js'
import {
  buildCloudPromptUrl,
  buildPromptExamples,
  formatCloudPromptDetail,
  formatCloudPromptList,
  formatLocalPromptList,
  formatPromptDetail,
  parseBrowsePromptQuery,
  parsePromptNameCommand,
  validateLocalPromptName
} from '../dist/runtime/yunzai-prompts-controller.js'

const MAX_CLOUD_RESPONSE_BYTES = 256 * 1024

function addPromptKey (event) {
  return `CHATGPT:ADD_PROMPT_NAME:${String(event?.user_id ?? event?.sender?.user_id ?? 'default')}`
}

function uploadPromptKey (event) {
  return `CHATGPT:UPLOAD_PROMPT:${String(event?.user_id ?? event?.sender?.user_id ?? 'default')}`
}

async function readBoundedText (response, maxBytes = MAX_CLOUD_RESPONSE_BYTES) {
  const contentLength = Number(response.headers?.get?.('content-length') || 0)
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    try { await response.body?.cancel?.() } catch { /* ignore */ }
    throw new Error('response_too_large')
  }
  if (!response.body || typeof response.body[Symbol.asyncIterator] !== 'function') {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('response_too_large')
    return text
  }
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > maxBytes) {
      try { response.body?.destroy?.() } catch { /* ignore */ }
      throw new Error('response_too_large')
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

export class help extends plugin {
  constructor () {
    super({
      name: 'ChatGPT-Plugin 人物设定',
      dsc: '让你的聊天更加有趣！本插件支持丰富的人物设定拓展，可以在线浏览并导入喜欢的设定和上传自己的设定。让你的聊天更加生动有趣！',
      event: 'message',
      priority: 500,
      rule: [
        { reg: '^#(chatgpt|ChatGPT)设定列表$', fnc: 'listPrompts', permission: 'master' },
        { reg: '^#(chatgpt|ChatGPT)查看设定', fnc: 'detailPrompt', permission: 'master' },
        { reg: '^#(chatgpt|ChatGPT)使用设定', fnc: 'usePrompt', permission: 'master' },
        { reg: '^#(chatgpt|ChatGPT)添加设定', fnc: 'addPrompt', permission: 'master' },
        { reg: '^#(chatgpt|ChatGPT)(删除|移除)设定', fnc: 'removePrompt', permission: 'master' },
        { reg: '^#(chatgpt|ChatGPT)(上传|分享|共享)设定', fnc: 'uploadPrompt', permission: 'master' },
        { reg: '^#(chatgpt|ChatGPT)(删除|取消|撤销)共享设定', fnc: 'removeSharePrompt', permission: 'master' },
        { reg: '^#(chatgpt|ChatGPT)导入设定', fnc: 'importPrompt', permission: 'master' },
        { reg: '^#(chatgpt|ChatGPT)(在线)?(浏览|查找)设定', fnc: 'browsePrompt' },
        { reg: '^#(chatgpt|ChatGPT)(在线)?预览设定详情', fnc: 'detailCloudPrompt' },
        { reg: '^#(chatgpt|ChatGPT)设定帮助$', fnc: 'helpPrompt', permission: 'master' }
      ]
    })
  }

  async listPrompts (e) {
    const lines = formatLocalPromptList(Config.promptPrefixOverride || '', readPrompts())
    await e.reply(await makeForwardMsg(e, lines, '设定列表'))
  }

  async detailPrompt (e) {
    const promptName = parsePromptNameCommand(e.msg, /^#(chatgpt|ChatGPT)查看设定/)
    let prompt = getPromptByName(promptName)
    if (!prompt) {
      if (promptName === 'API默认') {
        prompt = { name: 'API默认', content: Config.promptPrefixOverride || '' }
      } else {
        await e.reply('没有这个设定', true)
        return
      }
    }
    await e.reply(formatPromptDetail(prompt), true)
  }

  async usePrompt (e) {
    const promptName = parsePromptNameCommand(e.msg, /^#(chatgpt|ChatGPT)使用设定/)
    let prompt = getPromptByName(promptName)
    if (!prompt) {
      if (promptName === 'API默认') {
        prompt = { name: 'API默认', content: Config.promptPrefixOverride || '' }
      } else {
        e.msg = `#chatgpt导入设定${promptName}`
        await this.importPrompt(e)
        prompt = getPromptByName(promptName)
        if (!prompt) {
          await e.reply('没有这个设定', true)
          return
        }
      }
    }
    if (Config.ttsMode === 'azure') {
      Config.promptPrefixOverride = prompt.content + '\n' + await AzureTTS.getEmotionPrompt(e)
    } else {
      Config.promptPrefixOverride = prompt.content
    }
    await redis.set('CHATGPT:PROMPT_USE_api', promptName)
    await e.reply(`已将 OpenAI-compatible 设定应用为"${promptName}"。更改设定后建议结束对话以使设定更好生效`, true)
  }

  async removePrompt (e) {
    const promptName = e.msg.replace(/^#(chatgpt|ChatGPT)(删除|移除)设定/, '')
    if (!promptName) {
      await e.reply('你要删除哪个设定呢？')
      return
    }
    if (!validateLocalPromptName(promptName)) {
      await e.reply('设定名称不合法，请换一个不含路径分隔符的名称。')
      return
    }
    const deleted = deleteOnePrompt(promptName)
    await e.reply(deleted ? `设定${promptName}已删除。` : `没有找到设定${promptName}。`)
  }

  async addPrompt () {
    this.setContext('addPromptName')
    await this.reply('请输入设定名称', true)
  }

  async addPromptName () {
    if (!this.e.msg) return
    const name = this.e.msg
    if (getPromptByName(name)) {
      await this.e.reply('【警告】该设定已存在，新增的内容将会覆盖之前的设定', true)
    }
    if (!validateLocalPromptName(name)) {
      await this.reply('设定名称不合法，请换一个不含路径分隔符的名称。', true)
      this.finish('addPromptName')
      return
    }
    await redis.set(addPromptKey(this.e), name, { EX: 300 })
    await this.reply('请输入设定内容', true)
    this.finish('addPromptName')
    this.setContext('addPromptContext')
  }

  async addPromptContext () {
    if (!this.e.msg) return
    const key = addPromptKey(this.e)
    const name = await redis.get(key)
    if (!validateLocalPromptName(name)) {
      await redis.del(key)
      await this.reply('设定名称不合法或会话已过期，已取消本次添加。', true)
      this.finish('addPromptContext')
      return
    }
    saveOnePrompt(name, this.e.msg)
    await redis.del(key)
    await this.reply('设定添加成功', true)
    this.finish('addPromptContext')
  }

  async removeSharePrompt (e) {
    const master = (await getMasterQQ())[0]
    const name = e.msg.replace(/^#(chatgpt|ChatGPT)(删除|取消|撤销)共享设定/, '')
    try {
      const response = await fetch(buildCloudPromptUrl(name, master || String(getUin(e))), {
        method: 'DELETE',
        signal: AbortSignal.timeout(15_000),
        headers: { 'FROM-CHATGPT': 'ikechan8370' }
      })
      const body = await readBoundedText(response)
      if (response.status === 200) {
        const json = JSON.parse(body)
        await e.reply(json.code === 200 && json.data ? '已从云端删除该设定' : '操作失败：' + json.msg)
      } else {
        await e.reply('操作失败：' + body)
      }
    } catch {
      await e.reply('云端操作失败或超时，请稍后重试。')
    }
  }

  async uploadPrompt (e) {
    const key = uploadPromptKey(e)
    if (await redis.get(key)) {
      await redis.del(key)
    }
    const use = 'api'
    let currentUse = e.msg.replace(/^#(chatgpt|ChatGPT)(上传|分享|共享)设定/, '')
    if (!currentUse) currentUse = await redis.get(`CHATGPT:PROMPT_USE_${use}`)
    await this.reply(`即将向云端上传设定${currentUse}，确定请回复确定，取消请回复取消，或者回复其他本地存在设定的名字`, true)
    await redis.set(key, JSON.stringify({ currentUse, use }), { EX: 300 })
    this.setContext('uploadPromptConfirm')
  }

  async uploadPromptConfirm () {
    if (!this.e.msg) return
    const key = uploadPromptKey(this.e)
    const name = this.e.msg.trim()
    if (name === '取消') {
      await redis.del(key)
      await this.reply('已取消上传', true)
      this.finish('uploadPromptConfirm')
      return
    }
    const rawPending = await redis.get(key)
    if (!rawPending) {
      await this.reply('上传会话已过期，请重新发起上传。', true)
      this.finish('uploadPromptConfirm')
      return
    }
    const extraData = JSON.parse(rawPending)
    if (name !== '确定') {
      extraData.currentUse = name
      await redis.set(key, JSON.stringify(extraData), { EX: 300 })
    }
    if (!getPromptByName(extraData.currentUse)) {
      await redis.del(key)
      await this.reply(`设定${extraData.currentUse}不存在，已取消上传`, true)
      this.finish('uploadPromptConfirm')
      return
    }
    await this.reply('请输入对该设定的描述或备注，便于其他人快速了解该设定', true)
    this.finish('uploadPromptConfirm')
    this.setContext('uploadPromptDescription')
  }

  async uploadPromptDescription () {
    if (!this.e.msg) return
    const key = uploadPromptKey(this.e)
    const description = this.e.msg.trim()
    if (description === '取消') {
      await redis.del(key)
      await this.reply('已取消上传', true)
      this.finish('uploadPromptDescription')
      return
    }
    const rawPending = await redis.get(key)
    if (!rawPending) {
      await this.reply('上传会话已过期，请重新发起上传。', true)
      this.finish('uploadPromptDescription')
      return
    }
    const extraData = JSON.parse(rawPending)
    extraData.description = description
    await redis.set(key, JSON.stringify(extraData), { EX: 300 })
    await this.reply('该设定是否是R18设定？请回复是或否', true)
    this.finish('uploadPromptDescription')
    this.setContext('uploadPromptR18')
  }

  async uploadPromptR18 () {
    if (!this.e.msg) return
    const key = uploadPromptKey(this.e)
    const master = (await getMasterQQ())[0]
    if (this.e.msg.trim() === '取消') {
      await redis.del(key)
      await this.reply('已取消上传', true)
      this.finish('uploadPromptR18')
      return
    }
    if (this.e.msg !== '是' && this.e.msg !== '否') return
    const rawPending = await redis.get(key)
    if (!rawPending) {
      await this.reply('上传会话已过期，请重新发起上传。', true)
      this.finish('uploadPromptR18')
      return
    }
    const r18 = this.e.msg.trim() === '是'
    await this.reply('资料录入完成，正在上传中……', true)
    const { currentUse, description } = JSON.parse(rawPending)
    const { content } = getPromptByName(currentUse)
    const toUploadBody = {
      title: currentUse,
      prompt: content,
      qq: master || String(getUin(this.e)),
      use: 'ChatGPT',
      r18,
      description,
      examples: buildPromptExamples(Config)
    }
    try {
      const response = await fetch('https://prompt.ikechan8370.com/prompt', {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify(toUploadBody),
        headers: {
          'Content-Type': 'application/json',
          'FROM-CHATGPT': 'ikechan8370'
        }
      })
      const body = await readBoundedText(response)
      if (response.status === 200) {
        const result = JSON.parse(body)
        await this.reply(
          result.data === true
            ? `设定${currentUse}已上传，其他人可以通过#chatgpt导入设定${currentUse} 来快速导入该设定。感谢您的分享。`
            : `设定上传失败，原因：${result.msg}`,
          result.data === true
        )
      } else {
        await this.reply(`设定上传失败: ${body}`)
      }
    } catch {
      await this.reply('设定上传失败或超时，请稍后重试。')
    } finally {
      await redis.del(key)
      this.finish('uploadPromptR18')
    }
  }

  async detailCloudPrompt (e) {
    const name = e.msg.replace(/^#(chatgpt|ChatGPT)(在线)?预览设定详情/, '')
    try {
      const response = await fetch(buildCloudPromptUrl(name), {
        method: 'GET',
        signal: AbortSignal.timeout(15_000),
        headers: { 'FROM-CHATGPT': 'ikechan8370' }
      })
      const body = await readBoundedText(response)
      if (response.status === 200) {
        const r = JSON.parse(body)
        await e.reply(r.code === 200 ? formatCloudPromptDetail(r.data) : '获取设定详情失败：' + r.msg)
      } else {
        await this.reply('获取设定详情失败：' + body)
      }
    } catch {
      await this.reply('获取设定详情失败或超时，请稍后重试。')
    }
  }

  async browsePrompt (e) {
    const { url } = parseBrowsePromptQuery(e.msg)
    try {
      const response = await fetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(15_000),
        headers: { 'FROM-CHATGPT': 'ikechan8370' }
      })
      const body = await readBoundedText(response)
      if (response.status === 200) {
        const { totalElements, content, pageable } = JSON.parse(body).data
        await this.reply(formatCloudPromptList(content, pageable.pageNumber, totalElements))
      } else {
        await this.reply('查询失败：' + body)
      }
    } catch {
      await this.reply('查询失败或超时，请稍后重试。')
    }
  }

  async importPrompt (e) {
    const promptName = e.msg.replace(/^#(chatgpt|ChatGPT)导入设定/, '')
    if (!promptName) {
      await e.reply('设定名字呢？', true)
      return true
    }
    try {
      const response = await fetch(buildCloudPromptUrl(promptName), {
        method: 'GET',
        signal: AbortSignal.timeout(15_000),
        headers: { 'FROM-CHATGPT': 'ikechan8370' }
      })
      const body = await readBoundedText(response)
      if (response.status === 200) {
        const r = JSON.parse(body)
        if (r.code === 200) {
          if (!r.data) {
            await e.reply('没有这个设定', true)
            return true
          }
          const { prompt, title, examples } = r.data
          // title 来自远端分享站，旧实现把它直接当成文件名写盘。
          if (!safePromptName(title)) {
            await e.reply('导入失败：分享的设定名称不合法')
            return true
          }
          saveOnePrompt(title, prompt, examples)
          await e.reply(`导入成功。您现在可以使用 #chatgpt使用设定${title} 来体验这个设定了。`)
        } else {
          await e.reply('导入失败：' + r.msg)
        }
      } else {
        await e.reply('导入失败：' + body)
      }
    } catch {
      await this.reply('导入失败或超时，请稍后重试。')
    }
  }

  async helpPrompt () {
    await this.reply(`设定目录为${resolvePluginPath('prompts')}，将会读取该目录下的所有[设定名].txt文件作为设定列表`, true)
  }
}
