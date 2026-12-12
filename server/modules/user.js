import { UserInfo, AddUser } from './user_data.js'
import { getUserData, getMasterQQ, getUin } from '../../utils/common.js'
import { listYunzaiBots } from '../../dist/runtime/yunzai-bot-registry.js';
import {
  consumeQuickLogin,
  createOneTimeCodeGate,
  safeActorId,
  webOneTimeCode,
  webSessionToken,
  WEB_ONE_TIME_CODE_TTL_SECONDS
} from '../../dist/runtime/web-request-guards.js'
import fs from 'fs'
import path from 'path';

// httpOnly 可以加：两套面板产物里 document.cookie 只出现在 axios 的 XSRF 读取里
// （xsrfCookieName 始终是默认的 XSRF-TOKEN），应用自身不读这个 cookie。
// 不加 secure——面板经明文 HTTP 提供，置上会直接登不进去。
const SESSION_COOKIE = { path: '/', httpOnly: true, sameSite: 'lax' }
const quickLoginGate = createOneTimeCodeGate()

// Load the optional sibling plugin only after verifying an administrator.
async function guobaSession (qq) {
  try {
    const { LoginService } = await import('../../../Guoba-Plugin/server/service/both/LoginService.js')
    const { getAllWebAddress } = await import('../../../Guoba-Plugin/utils/common.js')
    return { guobaToken: await new LoginService().signToken(qq), guoba: await getAllWebAddress() }
  } catch { return { guobaToken: null, guoba: '' } }
}

async function User (fastify, options) {
  // 登录
  fastify.post('/login', async (request, reply) => {
    const body = request.body || {}
    reply.header('Cache-Control', 'no-store')
    if (body.qq && typeof body.passwd === 'string' && body.passwd !== '') {
      // body.qq 会成为 resources/ChatGPTCache/user/<qq>.json 的文件名，先限定为 QQ 号。
      const qq = safeActorId(body.qq)
      if (!qq) {
        reply.send({ login: false, err: '用户名或密码错误' })
        return reply
      }
      const token = webSessionToken()
      if (qq === String(getUin()) && await redis.get('CHATGPT:ADMIN_PASSWD') === body.passwd) {
        await AddUser({ user: qq, token, autho: 'admin' })
        reply.setCookie('token', token, SESSION_COOKIE)
        reply.send({ login: true, autho: 'admin', token, ...await guobaSession(qq) })
      } else {
        const user = await getUserData(qq)
        if (user.passwd === body.passwd) {
          await AddUser({ user: qq, token, autho: 'user' })
          reply.setCookie('token', token, SESSION_COOKIE)
          reply.send({ login: true, autho: 'user', token })
        } else {
          reply.send({ login: false, err: `用户名密码错误,如果忘记密码请私聊机器人输入 ${qq === String(getUin()) ? '#修改管理密码' : '#修改用户密码'} 进行修改` })
        }
      }
    } else if (body.otp) {
      const token = webSessionToken()
      if (await consumeQuickLogin(redis, body.otp)) {
        await AddUser({ user: String(getUin()), token, autho: 'admin' })
        reply.setCookie('token', token, SESSION_COOKIE)
        reply.send({ login: true, autho: 'admin', token, user: String(getUin()), ...await guobaSession(getUin()) })
      } else {
        reply.send({ login: false, err: '快捷登录代码错误，请检查后重试' })
      }
    } else {
      reply.send({ login: false, err: '未输入用户名或密码' })
    }
    return reply
  })
  // 快速登录
  fastify.post('/quick', async (request, reply) => {
    // 本入口无需登录即可让机器人给主人发消息，按最小间隔限流，避免骚扰与爆破。
    if (!quickLoginGate.allow(Date.now())) {
      reply.send({ state: false, error: '快捷登录代码申请过于频繁，请稍后再试' })
      return reply
    }
    const otp = webOneTimeCode()
    const isTrss = Array.isArray(Bot.uin)
    await redis.set(
      'CHATGPT:SERVER_QUICK',
      otp,
      { EX: WEB_ONE_TIME_CODE_TTL_SECONDS }
    )
    const master = (await getMasterQQ())[0]
    let sent = false
    for (const bot of listYunzaiBots()) {
      if (!master) break
      try {
        const target = isTrss ? bot.pickFriend(master) : bot.pickUser(master)
        const result = await target.sendMsg(`收到工具箱快捷登录请求，1分钟内有效：${otp}`)
        if (result !== false) sent = true
      } catch { /* Do not log the code or the private target. */ }
    }
    if (!sent) await consumeQuickLogin(redis, otp)
    reply.send({ state: sent })
    return reply
  })
  // 检查用户是否存在
  fastify.post('/verify', async (request, reply) => {
    const token = request.cookies.token || request.body?.token || 'unknown'
    const user = UserInfo(token)
    if (!user || token === 'unknown') {
      reply.send({
        verify: false
      })
      return
    }
    reply.send({
      verify: true,
      user: user.user,
      autho: user.autho,
      version: 10016
    })
    return reply
  })
  // 获取用户数据
  fastify.post('/userData', async (request, reply) => {
    const token = request.cookies.token || request.body?.token || 'unknown'
    const user = UserInfo(token)
    const actor = user ? safeActorId(user.user) : null
    // 无会话时不再以空账号去读 resources/ChatGPTCache/user/.json，直接返回同形默认值。
    const userData = actor ? await getUserData(actor) : {}
    reply.send({
      chat: userData.chat || [],
      mode: userData.mode || '',
      cast: userData.cast || {
        api: '', // API设定
        bing: '', // 必应设定
        bing_resource: '', // 必应扩展资料
        slack: '' // Slack设定
      }
    })
    return reply
  })
  // 删除用户
  fastify.post('/deleteUser', async (request, reply) => {
    const token = request.cookies.token || request.body?.token || 'unknown'
    const user = UserInfo(token)
    if (!user) {
      reply.send({ state: false, error: '无效token' })
      return
    }
    const actor = safeActorId(user.user)
    if (!actor) {
      reply.send({ state: false, error: '错误的用户数据' })
      return
    }
    const filepath = path.join('resources/ChatGPTCache/user', `${actor}.json`)
    if (fs.existsSync(filepath)) {
      fs.unlinkSync(filepath)
    }
    reply.send({ state: true })
    return reply
  })
  // 修改密码
  fastify.post('/changePassword', async (request, reply) => {
    const token = request.cookies.token || request.body?.token || 'unknown'
    const user = UserInfo(token)
    if (!user) {
      reply.send({ state: false, error: '无效的用户信息' })
      return
    }
    const body = request.body || {}
    if (typeof body.newPasswd !== 'string' || body.newPasswd === '') {
      reply.send({ state: false, error: '无效参数' })
      return
    }
    // 原密码必须核验：旧实现只在 body.passwd 存在时比较，省略该字段即可跳过检查，
    // 且管理员分支比对的是用户文件里的口令，而登录比对的是 CHATGPT:ADMIN_PASSWD。
    if (user.autho === 'admin') {
      const current = await redis.get('CHATGPT:ADMIN_PASSWD')
      if (!current || body.passwd !== current) {
        reply.send({ state: false, error: '原始密码错误' })
        return
      }
      await redis.set('CHATGPT:ADMIN_PASSWD', body.newPasswd)
    } else if (user.autho === 'user') {
      const actor = safeActorId(user.user)
      if (!actor) {
        reply.send({ state: false, error: '错误的用户数据' })
        return
      }
      const userData = await getUserData(actor)
      if (!userData.passwd || body.passwd !== userData.passwd) {
        reply.send({ state: false, error: '原始密码错误' })
        return
      }
      const dir = 'resources/ChatGPTCache/user'
      const filepath = path.join(dir, `${actor}.json`)
      fs.mkdirSync(dir, { recursive: true })
      if (!fs.existsSync(filepath)) {
        reply.send({ state: false, error: '错误的用户数据' })
        return
      }
      const config = JSON.parse(fs.readFileSync(filepath, 'utf8'))
      config.passwd = body.newPasswd
      fs.writeFileSync(filepath, JSON.stringify(config))
    }
    reply.send({ state: true })
    return reply
  })
}

export default User
