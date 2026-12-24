import lodash from 'lodash'
import fs from 'node:fs'
import path from 'node:path'
import yaml from 'yaml'
import puppeteer from '../../../lib/puppeteer/puppeteer.js'
import common from '../../../lib/common/common.js'
import { Config } from './config.js'
import { speakers as vitsRoleList } from './tts.js'
import { supportConfigurations as voxRoleList } from './tts/voicevox.js'
import { supportConfigurations as azureRoleList } from './tts/microsoft-azure.js'
import {
  createBrowserReleaseLog,
  releaseBrowserAfterRender
} from '../dist/runtime/browser-release.js'
import { createChatErrorLog } from '../dist/runtime/safe-chat-logging.js'
import { safeActorId } from '../dist/runtime/web-request-guards.js'
import fetch, { FormData, fileFromSync } from 'node-fetch'
import https from 'https'
export {
  formatDuration,
  limitString,
  maskEmail,
  maskQQ,
  parseDuration,
  wrapTextByLanguage
} from '../dist/runtime/common-text-helpers.js'
let _puppeteer
try {
  const Puppeteer = (await import('../../../renderers/puppeteer/lib/puppeteer.js')).default
  let puppeteerCfg = {}
  let configFile = './renderers/puppeteer/config.yaml'
  if (fs.existsSync(configFile)) {
    try {
      puppeteerCfg = yaml.parse(fs.readFileSync(configFile, 'utf8'))
    } catch (e) {
      puppeteerCfg = {}
    }
  }
  _puppeteer = new Puppeteer(puppeteerCfg)
} catch (e) {
  logger.debug('未能加载puppeteer，尝试降级到Yunzai的puppeteer尝试')
  _puppeteer = puppeteer
}

let localIP = ''

export async function makeForwardMsg (e, msg = [], dec = '') {
  return common.makeForwardMsg(e, msg, dec)
}

export function mkdirs (dirname) {
  if (fs.existsSync(dirname)) {
    return true
  } else {
    if (mkdirs(path.dirname(dirname))) {
      fs.mkdirSync(dirname)
      return true
    }
  }
}

export async function getMasterQQ () {
  return (await import('../../../lib/config/config.js')).default.masterQQ
}

/**
 *
 * @param pluginKey plugin key
 * @param htmlPath html文件路径，相对于plugin resources目录
 * @param data 渲染数据
 * @param renderCfg 渲染配置
 * @param renderCfg.retType 返回值类型
 * * default/空：自动发送图片，返回true
 * * msgId：自动发送图片，返回msg id
 * * base64: 不自动发送图像，返回图像base64数据
 * @param renderCfg.beforeRender({data}) 可改写渲染的data数据
 * @returns {Promise<boolean>}
 */
export async function render (e, pluginKey, htmlPath, data = {}, renderCfg = {}) {
  // 处理传入的path
  htmlPath = htmlPath.replace(/.html$/, '')
  let paths = lodash.filter(htmlPath.split('/'), (p) => !!p)
  htmlPath = paths.join('/')
  // 创建目录
  const mkdir = (check) => {
    let currDir = `${process.cwd()}/data`
    for (let p of check.split('/')) {
      currDir = `${currDir}/${p}`
      if (!fs.existsSync(currDir)) {
        fs.mkdirSync(currDir)
      }
    }
    return currDir
  }
  mkdir(`html/${pluginKey}/${htmlPath}`)
  // 自动计算pluResPath
  let pluResPath = `../../../${lodash.repeat('../', paths.length)}plugins/${pluginKey}/resources/`
  // 渲染data
  data = {
    ...data,
    _plugin: pluginKey,
    _htmlPath: htmlPath,
    pluResPath,
    tplFile: `./plugins/${pluginKey}/resources/${htmlPath}.html`,
    saveId: data.saveId || data.save_id || paths[paths.length - 1],
    pageGotoParams: {
      waitUntil: 'networkidle0'
    }
  }
  // 处理beforeRender
  if (renderCfg.beforeRender) {
    data = renderCfg.beforeRender({ data }) || data
  }
  // 保存模板数据
  if (process.argv.includes('web-debug')) {
    // debug下保存当前页面的渲染数据，方便模板编写与调试
    // 由于只用于调试，开发者只关注自己当时开发的文件即可，暂不考虑app及plugin的命名冲突
    let saveDir = mkdir(`ViewData/${pluginKey}`)
    let file = `${saveDir}/${data._htmlPath.split('/').join('_')}.json`
    fs.writeFileSync(file, JSON.stringify(data))
  }
  // 截图
  let base64 = await puppeteer.screenshot(`${pluginKey}/${htmlPath}`, data)
  if (renderCfg.retType === 'base64') {
    return base64
  }
  let ret = true
  if (base64) {
    ret = await e.reply(base64)
  }
  return renderCfg.retType === 'msgId' ? ret : true
}

export async function renderUrl (e, url, renderCfg = {}) {
  // 云渲染
  if (Config.cloudRender) {
    url = url.replace(`127.0.0.1:${Config.serverPort || 3321}`, Config.serverHost || `${await getPublicIP()}:${Config.serverPort || 3321}`)
    const cloudUrl = new URL(Config.cloudTranscode)
    const resultres = await fetch(`${cloudUrl.href}screenshot`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        url,
        option: {
          width: renderCfg.Viewport.width || 1280,
          height: renderCfg.Viewport.height || 720,
          timeout: 120000,
          waitUtil: renderCfg.waitUtil || 'networkidle2',
          wait: renderCfg.wait || 1000,
          func: renderCfg.func || '',
          dpr: renderCfg.deviceScaleFactor || 1
        },
        type: 'image'
      })
    })
    if (resultres.ok) {
      const buff = Buffer.from(await resultres.arrayBuffer())
      if (buff) {
        const base64 = segment.image(buff)
        if (renderCfg.retType === 'base64') {
          return base64
        }
        let ret = true
        if (base64) {
          ret = await e.reply(base64)
        }
        return renderCfg.retType === 'msgId' ? ret : true
      }
    }
  }

  let page
  let base64
  try {
    await _puppeteer.browserInit()
    page = await _puppeteer.browser.newPage()
    await page.setViewport(renderCfg.Viewport || {
      width: 1280,
      height: 720
    })
    await page.goto(url, { timeout: 120000, waitUntil: 'networkidle0' })
    const buff = await page.screenshot({ fullPage: true })
    const imageBase64 = Buffer.from(buff).toString('base64')
    base64 = segment.image(`base64://${imageBase64}`)
  } catch (error) {
    logger.error(createChatErrorLog({ mode: 'picture', error }))
  } finally {
    await page?.close().catch(error => {
      logger.warn(createChatErrorLog({ mode: 'picture_cleanup', error }))
    })
    if (Config.closeBrowserAfterRender && _puppeteer.browser) {
      const releaseResult = await releaseBrowserAfterRender({
        browser: _puppeteer.browser,
        reportFailure: (error) => logger.warn(createChatErrorLog({ mode: 'picture_cleanup', error }))
      })
      if (Config.debug) logger.info(createBrowserReleaseLog(releaseResult))
      if (releaseResult !== 'failed') _puppeteer.browser = false
    }
  }

  if (renderCfg.retType === 'base64') {
    return base64
  }
  let ret = true
  if (base64) {
    ret = await e.reply(base64)
  }
  return renderCfg.retType === 'msgId' ? ret : true
}

export function getDefaultReplySetting () {
  return {
    usePicture: Config.defaultUsePicture,
    useTTS: Config.defaultUseTTS,
    ttsRole: Config.defaultTTSRole,
    ttsRoleAzure: Config.azureTTSSpeaker,
    ttsRoleVoiceVox: Config.voicevoxTTSSpeaker
  }
}

export async function getPublicIP () {
  try {
    if (localIP === '') {
      const res = await fetch('https://api.ipify.org?format=json')
      const data = await res.json()
      localIP = data.ip
    }
    return localIP
  } catch (err) {
    return '127.0.0.1'
  }
}

export async function getUserData (user) {
  try {
    const actor = safeActorId(user)
    if (!actor) throw new TypeError('user cache id is invalid')
    const filepath = path.join('resources/ChatGPTCache/user', `${actor}.json`)
    let data = fs.readFileSync(filepath, 'utf8')
    return JSON.parse(data)
  } catch (error) {
    return {
      user,
      passwd: '',
      chat: [],
      mode: '',
      cast: {
        azure: '',
        api: '', // API设定
        bing: '', // 必应设定
        bing_resource: '', // 必应扩展资料
        slack: '' // Slack设定
      }
    }
  }
}

export function getVoicevoxRoleList () {
  return voxRoleList.map(item => item.name).join(',')
}

export function getAzureRoleList () {
  return azureRoleList.map(item => item.roleInfo + (item?.emotion ? '-> 支持：' + Object.keys(item.emotion).join('，') + ' 情绪。' : '')).join('\n\n')
}

export async function getVitsRoleList (e) {
  const [firstHalf, secondHalf] = [vitsRoleList.slice(0, Math.floor(vitsRoleList.length / 2)).join('、'), vitsRoleList.slice(Math.floor(vitsRoleList.length / 2)).join('、')]
  const [chunk1, chunk2] = [firstHalf.match(/[^、]+(?:、[^、]+){0,30}/g), secondHalf.match(/[^、]+(?:、[^、]+){0,30}/g)]
  const list = [await makeForwardMsg(e, chunk1, 'vits角色列表1'), await makeForwardMsg(e, chunk2, 'vits角色列表2')]
  return await makeForwardMsg(e, list, 'vits角色列表')
}

export async function getUserReplySetting (e) {
  let userSetting = await redis.get(`CHATGPT:USER:${e.sender.user_id}`)
  if (userSetting) {
    userSetting = JSON.parse(userSetting)
    if (Object.keys(userSetting).indexOf('useTTS') < 0) {
      userSetting.useTTS = Config.defaultUseTTS
    }
  } else {
    userSetting = getDefaultReplySetting()
  }
  return userSetting
}

export async function getImg (e) {
  // 取消息中的图片、at的头像、回复的图片，放入e.img
  if (Array.isArray(e.groupmateMessageInputImages)) {
    e.img = e.groupmateMessageInputImages
    return e.img
  }
  if (e.at && !e.source) {
    e.img = [`https://q1.qlogo.cn/g?b=qq&s=0&nk=${e.at}`]
  }
  if (e.source) {
    let reply
    let seq = e.isGroup ? e.source.seq : e.source.time
    // if (e.adapter === 'shamrock') {
    //   seq = e.source.message_id
    // }
    if (e.isGroup) {
      reply = (await e.group.getChatHistory(seq, 1)).pop()?.message
    } else {
      reply = (await e.friend.getChatHistory(seq, 1)).pop()?.message
    }
    if (reply) {
      let i = []
      for (let val of reply) {
        if (val.type === 'image') {
          i.push(val.url)
        }
      }
      e.img = i
    }
  }
  return e.img
}

export async function getImageOcrText (e) {
  const img = await getImg(e)
  if (img) {
    try {
      let resultArr = []
      let eachImgRes = ''
      const runImageOcr = typeof e.bot?.imageOcr === 'function'
        ? image => e.bot.imageOcr(image)
        : async (image) => {
          if (Config.extraUrl) {
            const md5 = image.split(/[/-]/).find(s => s.length === 32)?.toUpperCase() || `ocr_${Date.now()}`
            const safeName = `${md5.replace(/[^A-Za-z0-9_-]/g, '') || 'ocr'}.png`
            const filePath = await downloadFile(image, `ocr/${safeName}`)
            try {
              const formData = new FormData()
              formData.append('file', fileFromSync(filePath))
              const res = await fetch(`${Config.extraUrl}/ocr?lang=chi_sim%2Beng`, {
                body: formData,
                method: 'POST',
                signal: AbortSignal.timeout(20_000),
                headers: {
                  from: 'ikechan8370'
                }
              })
              if (res.status === 200) {
                return {
                  wordslist: [{ words: await res.text() }]
                }
              }
            } finally {
              await fs.promises.unlink(filePath).catch(() => undefined)
            }
          }
          return {
            wordslist: []
          }
        }
      for (let i in img) {
        const imgOCR = await runImageOcr(img[i])

        for (let text of imgOCR.wordslist) {
          eachImgRes += (`${text?.words}  \n`)
        }
        if (eachImgRes) resultArr.push(eachImgRes)
        eachImgRes = ''
      }
      // logger.warn('resultArr', resultArr)
      return resultArr
    } catch (err) {
      logger.warn(err)
      logger.warn('OCR失败，可能使用的适配器不支持OCR')
      return false
      // logger.error(err)
    }
  } else {
    return false
  }
}

export function getUin (e) {
  if (e?.self_id) return e.self_id
  if (e?.bot?.uin) return e.bot.uin
  if (Array.isArray(Bot.uin)) {
    if (Config.trssBotUin && Bot.uin.indexOf(Config.trssBotUin) > -1) { return Config.trssBotUin } else {
      Bot.uin.forEach((u) => {
        if (Bot[u].self_id) {
          return Bot[u].self_id
        }
      })
      return Bot.uin[Bot.uin.length - 1]
    }
  } else return Bot.uin
}

/**
 *
 * @param url 要下载的文件链接
 * @param destPath 目标路径，如received/abc.pdf. 目前如果文件名重复会覆盖。
 * @param absolute 是否是绝对路径，默认为false，此时拼接在data/chatgpt下
 * @param ignoreCertificateError 忽略证书错误
 * @param headers
 * @returns {Promise<string>} 最终下载文件的存储位置
 */
export async function downloadFile (url, destPath, absolute = false, ignoreCertificateError = false, headers) {
  const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024
  const parsedUrl = new URL(String(url))
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('download file scheme is invalid')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30_000)
  timer.unref?.()
  const init = { signal: controller.signal }
  if (headers) {
    init.headers = headers
  }
  if (ignoreCertificateError && parsedUrl.protocol === 'https:') {
    init.agent = new https.Agent({
      rejectUnauthorized: false
    })
  }
  let dest = destPath
  if (!absolute) {
    const baseDir = path.resolve(process.cwd(), 'data', 'chatgpt')
    dest = path.resolve(baseDir, String(destPath))
    const rel = path.relative(baseDir, dest)
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('download destination escapes allowed directory')
    }
    mkdirs(path.dirname(dest))
  }
  let fileStream
  try {
    const response = await fetch(parsedUrl.href, init)
    if (!response.ok) {
      throw new Error(`download file http error: status: ${response.status}`)
    }
    const contentLength = Number(response.headers.get('content-length') || 0)
    if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
      throw new Error('download file exceeds size limit')
    }
    fileStream = fs.createWriteStream(dest)
    let written = 0
    await new Promise((resolve, reject) => {
      const fail = err => {
        try { response.body?.destroy?.() } catch { /* ignore body destroy failure */ }
        try { fileStream?.destroy?.() } catch { /* ignore stream destroy failure */ }
        reject(err)
      }
      response.body.on('data', chunk => {
        written += chunk.length
        if (written > MAX_DOWNLOAD_BYTES) fail(new Error('download file exceeds size limit'))
      })
      response.body.on('error', fail)
      fileStream.on('error', fail)
      fileStream.on('finish', resolve)
      response.body.pipe(fileStream)
    })
    logger.info(`File downloaded successfully! Destination: ${dest}`)
    return dest
  } catch (err) {
    if (fileStream) {
      await fs.promises.unlink(dest).catch(() => undefined)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}
