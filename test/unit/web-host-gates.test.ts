import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import Fastify, { type FastifyInstance } from 'fastify'

// The minimum runtime includes synchronous module hooks. @types/node 22.14 predates their declaration.
type Resolution = { url: string, shortCircuit?: boolean }
type Resolve = (specifier: string, context: { parentURL?: string }) => Resolution
const { registerHooks } = createRequire(import.meta.url)('node:module') as {
  registerHooks(options: { resolve(specifier: string, context: Parameters<Resolve>[1], next: Resolve): Resolution }): {
    deregister(): void
  }
}

class Socket extends EventEmitter {
  readonly received: Record<string, unknown>[] = []
  send (frame: string) { this.received.push(JSON.parse(frame)) }
  async dispatch (body: Record<string, unknown>) {
    const handlers = this.listeners('message')
    assert.equal(handlers.length, 1)
    await handlers[0]!(JSON.stringify(body))
    return this.received.at(-1)
  }
}

async function fixture (t: TestContext) {
  const root = process.cwd()
  const directory = mkdtempSync(join(tmpdir(), 'groupmate-web-'))
  const original = new Map<string, PropertyDescriptor | undefined>()
  const stub = (name: string, value: unknown) => {
    original.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { configurable: true, value, writable: true })
  }
  process.chdir(directory)
  t.after(() => {
    process.chdir(root)
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    rmSync(directory, { recursive: true, force: true })
  })

  const state = new Map([['CHATGPT:ADMIN_PASSWD', 'test-current']])
  const calls = { addresses: 0, relay: 0, quickLink: 0, sends: 0, codes: 0, ttl: 0, ip: 0, userReads: 0, history: 0 }
  const touches: string[] = []
  const redis = {
    async get (key: string) { touches.push(key); return state.get(key) ?? null },
    async exists (key: string) { touches.push(key); return Number(state.has(key)) },
    async set (key: string, value: string, options?: { EX: number }) {
      touches.push(key)
      state.set(key, value)
      if (options) calls.ttl = options.EX
    },
    async eval (_script: string, options: { keys: string[], arguments: string[] }) {
      const key = options.keys[0]!
      if (state.get(key) !== options.arguments[0]) return 0
      return Number(state.delete(key))
    }
  }
  const bot = Object.assign(new EventEmitter(), {
    uin: 10001,
    sendGroupMsg: async () => { calls.sends++ },
    sendPrivateMsg: async () => { calls.sends++ },
    pickUser: () => ({ sendMsg: () => { calls.codes++ } }),
    getGroupList: async () => { calls.history++; return [] },
    getFriendList: async () => []
  })
  let response: 'ok' | 'rejected' | 'error' = 'ok'
  const outbound: { url: string, method: string, redirect?: string, body?: string }[] = []
  stub('fetch', async (url: string, init: RequestInit) => {
    calls.relay++
    outbound.push({ url, method: init.method!, redirect: init.redirect, body: init.body as string })
    if (response === 'error') throw new Error('private error details')
    return { ok: response === 'ok', json: async () => url.endsWith('/check') ? { state: 'ok' } : { accepted: true } }
  })
  const config = {
    debug: false, promptPrefixOverride: 'old', cloudTranscode: '', serverPort: 3321,
    apiKey: 'test-key', model: 'synthetic-model', proxy: 'https://private.invalid/proxy',
    blockWords: ['one', 'two'], promptBlockWords: ['three'], autoUsePictureThreshold: 1200,
    unknownLegacy: 'preserved-setting', version: 'fixture'
  }
  let route: undefined | ((connection: { socket: Socket }, request: object) => Promise<unknown>)
  const cache = join(directory, 'resources/ChatGPTCache')
  const userPath = (actor: string) => join(cache, 'user', actor + '.json')
  mkdirSync(join(cache, 'user'), { recursive: true })
  writeFileSync(userPath('20002'), JSON.stringify({ passwd: 'local-member', chat: [] }))
  const host = {
    fastify: () => {
      const app = Fastify()
      app.addHook('onRoute', options => {
        if (options.url === '/ws' && options.method === 'GET') route = options.handler as unknown as typeof route
      })
      return app
    },
    Config: config,
    supportedConfigKeys: Object.keys(config).filter(name => name !== 'unknownLegacy'),
    getUin: () => bot.uin,
    getMasterQQ: async () => ['30003'],
    getPublicIP: async () => { calls.ip++; return 'service.invalid' },
    getUserData: async (actor: string) => {
      calls.userReads++
      return existsSync(userPath(actor)) ? JSON.parse(readFileSync(userPath(actor), 'utf8')) : { chat: [], passwd: '' }
    },
    mkdirs: (path: string) => mkdirSync(path, { recursive: true }),
    listYunzaiBots: () => [bot],
    resolvePluginPath: (...parts: string[]) => join(parts[0] === 'prompts' ? directory : root, ...parts),
    supportGuoba: () => ({ configInfo: { schemas: [] } }),
    LoginService: class {
      async signToken () { return 'synthetic-relay' }
      async setQuickLogin () { calls.quickLink++; return 'synthetic-link' }
    },
    getAllWebAddress: async () => { calls.addresses++; return { local: ['https://sibling.invalid'] } }
  }
  stub('Bot', bot)
  stub('redis', redis)
  stub('logger', { debug: () => {}, error: () => {} })
  stub('chatgpt', {})
  stub('__groupmateWebFixture', host)
  const shim = (names: string) => 'data:text/javascript,' + encodeURIComponent(
    names === 'default' ? 'export default globalThis.__groupmateWebFixture.fastify'
      : 'export const { ' + names + ' } = globalThis.__groupmateWebFixture')
  const bindings = new Map([
    ['fastify', 'default'],
    ['utils/config.js', 'Config, supportedConfigKeys'],
    ['Guoba-Plugin/server/service/both/LoginService.js', 'LoginService'],
    ['Guoba-Plugin/utils/common.js', 'getAllWebAddress'],
    ['utils/common.js', 'getUserData, getMasterQQ, getUin, getPublicIP, mkdirs'],
    ['./common.js', 'mkdirs'],
    ['dist/runtime/yunzai-bot-registry.js', 'listYunzaiBots'],
    ['dist/runtime/plugin-context.js', 'resolvePluginPath'],
    ['guoba.support.js', 'supportGuoba']
  ])
  const hook = registerHooks({ resolve (specifier, context, next) {
    const parent = context.parentURL ?? ''
    if (parent.startsWith(pathToFileURL(root + '/server/').href) || parent.endsWith('/utils/prompts.js')) {
      for (const [suffix, names] of bindings) {
        if (specifier === suffix || specifier.endsWith('/' + suffix)) return { url: shim(names), shortCircuit: true }
      }
    }
    return next(specifier, context)
  } })
  t.after(() => hook.deregister())
  const load = (name: string) => import(pathToFileURL(join(root, name)).href)
  const app: FastifyInstance = await (await load('server/index.js')).createServer()
  await app.ready()
  const registry = await load('server/modules/user_data.js')
  const post = async (url: string, payload: object = {}, token?: string, headers: Record<string, string> = {}) => {
    const res = await app.inject({ method: 'POST', url, payload, headers, cookies: token ? { token } : {} })
    assert.equal(res.statusCode, 200, url)
    return res
  }
  const connect = async () => {
    const socket = new Socket()
    assert.ok(route)
    await route({ socket }, {})
    return socket
  }
  return { directory, cache, userPath, app, registry, calls, state, touches, outbound, bot, config, connect, post,
    respond: (value: typeof response) => { response = value } }
}

test('real Fastify handlers with local host, Redis, file and Guoba fixtures', async t => {
  const f = await fixture(t)
  const { app, bot, calls, post, state } = f
  const auth = { qq: '10001', passwd: 'test-current' }
  try {
    await t.test('rejected credentials and missing sessions do not enter the cache, relay or mutating handlers', async () => {
      assert.equal((await post('/login', { qq: 'invalid', passwd: 'x' })).json().login, false)
      assert.equal((await post('/login', { ...auth, passwd: 'incorrect' })).json().login, false)
      assert.equal((await post('/userData')).json().chat.length, 0)
      assert.equal((await post('/cleanCache')).json().state, false)
      assert.equal((await post('/cache', { content: {}, entry: 'page' })).json().error, 'bad request')
      assert.equal((await post('/page', { code: 'invalid.name' })).json().error, 'bad request')
      assert.equal((await post('/page')).json().error, 'bad request')
      assert.deepEqual((await post('/help', { use: 'constructor' })).json(), {})
      assert.equal(calls.addresses + calls.relay + calls.ip, 0)
      // The failed password can fall back to ordinary user authentication, once.
      assert.equal(calls.userReads, 1)
      assert.equal(state.size, 1)
      assert.equal(existsSync(join(f.cache, 'page')), false)
    })
    const adminSession = await post('/login', auth)
    const admin = adminSession.json().token
    const member = (await post('/login', { qq: 20002, passwd: 'local-member' })).json().token
    assert.equal(typeof admin, 'string')
    assert.equal(typeof member, 'string')
    assert.notEqual(admin, member)
    await t.test('sessions, verification, one-time expiry, correct password source and concurrent consumption', async () => {
      const cookie = String(adminSession.headers['set-cookie'])
      assert.ok(cookie.includes('HttpOnly') && cookie.includes('SameSite=Lax'))
      assert.equal((await post('/verify', {}, member)).json().autho, 'user')
      assert.equal((await post('/verify', {}, admin)).json().autho, 'admin')
      assert.equal((await post('/changePassword', { newPasswd: 'new' }, admin)).json().state, false)
      assert.equal(state.get('CHATGPT:ADMIN_PASSWD'), auth.passwd)
      assert.equal((await post('/changePassword', { passwd: auth.passwd, newPasswd: 'new' }, admin)).json().state, true)
      assert.equal(state.get('CHATGPT:ADMIN_PASSWD'), 'new')
      assert.equal((await post('/changePassword', { newPasswd: 'new' }, member)).json().state, false)
      assert.equal((await post('/changePassword', { passwd: 'local-member', newPasswd: 'new' }, member)).json().state, true)
      assert.equal(JSON.parse(readFileSync(f.userPath('20002'), 'utf8')).passwd, 'new')
      assert.equal((await post('/quick')).json().state, true)
      assert.equal((await post('/quick')).json().state, false)
      assert.equal(calls.codes, 1)
      assert.equal(calls.ttl, 60)
      const otp = state.get('CHATGPT:SERVER_QUICK')
      assert.equal(otp?.length, 6)
      const attempts = await Promise.all([post('/login', { otp }), post('/login', { otp })])
      assert.equal(attempts.filter(row => row.json().login === true).length, 1)
      assert.equal(state.has('CHATGPT:SERVER_QUICK'), false)
    })
    await t.test('SPA shells, dashboard redirects and static assets remain reachable offline', async () => {
      for (const url of ['/version', '/page/demo', '/auth/login', '/index.html', '/page.html']) {
        const res = await app.inject({ method: 'GET', url })
        assert.equal(res.statusCode, 200, url)
        assert.match(String(res.headers['content-type']), /text\/html/)
      }
      const get = async (url: string, token: string) => app.inject({ method: 'GET', url, cookies: { token } })
      assert.equal((await get('/admin/dashboard', member)).statusCode, 200)
      assert.equal((await get('/admin/settings', member)).headers.location, '/admin/')
      assert.equal((await get('/admin/dashboard', admin)).headers.location, '/admin/settings')
      assert.equal((await get('/admin/settings', admin)).statusCode, 200)
    })
    await t.test('page cache creation and cleanup affect the authenticated account alone', async () => {
      const body = { qq: '30003', entry: 'page1', content: { senderName: 'synthetic', content: 'test' } }
      assert.equal((await post('/cache', body, member)).json().file, 'page1')
      assert.equal((await post('/cache', body, admin)).json().error, '生成缓存失败')
      assert.equal(existsSync(f.userPath('30003')), false)
      assert.equal((await post('/page', { code: 'page1' })).json().message, 'test')
      assert.equal((await post('/userData', {}, member)).json().chat.length, 1)
      assert.equal((await post('/cleanCache', {}, member)).json().state, true)
      assert.equal((await post('/page', { code: 'page1' })).json().error, 'not found')
      assert.equal((await post('/deleteUser', {}, member)).json().state, true)
      assert.equal(existsSync(f.userPath('20002')), false)
      assert.equal((await post('/deleteUser', {}, member)).json().state, true)
    })
    await t.test('only a current administrator can reach shared prompt files and settings', async () => {
      const payload = { prompt: '合成测试', content: 'fixture' }
      const file = join(f.directory, 'prompts', payload.prompt + '.txt')
      for (const url of ['/addPrompt', '/usePrompt', '/deletePrompt', '/getPromptList', '/settingView']) {
        assert.ok((await post(url, payload, member)).json().err, url)
      }
      assert.ok((await post('/addPrompt', { ...payload, prompt: 'bad/name' }, admin)).json().err)
      assert.equal(existsSync(file), false)
      assert.equal((await post('/addPrompt', payload, admin)).json().state, true)
      assert.equal(readFileSync(file, 'utf8'), 'fixture')
      assert.equal((await post('/getPromptList', {}, admin)).json().length, 2)
      assert.equal((await post('/usePrompt', payload, admin)).json().state, true)
      assert.equal(f.config.promptPrefixOverride, 'fixture')
      assert.equal((await post('/deletePrompt', payload, admin)).json().state, true)
      assert.equal(existsSync(file), false)
      assert.ok(Array.isArray((await post('/settingView', {}, admin)).json()))
      assert.equal((await post('/sysconfig', {}, admin)).headers['cache-control'], 'no-store')
      assert.equal((await post('/sysconfig', {}, member)).json().chatConfig, undefined)
      assert.equal((await post('/saveconfig', { chatConfig: { debug: true } }, member)).json().state, true)
      assert.equal(f.config.debug, false)
      assert.equal((await post('/saveconfig', { chatConfig: { debug: true } }, admin)).json().state, true)
      assert.equal(f.config.debug, true)
      assert.equal((await post('/serverTest')).json().cloud, false)
    })
    await t.test('old whole forms and single fields cannot read, erase or echo stored credentials', async () => {
      const legacy = ['CHATGPT:BING_TOKENS', 'CHATGPT:TOKEN', 'CHATGPT:?', 'CHATGPT:USE']
      for (const key of legacy) f.state.set(key, '["legacy-private"]')
      f.config.cloudTranscode = 'https://endpoint.invalid'
      const before = structuredClone(f.config)
      const outbound = f.outbound.length
      f.touches.length = 0
      const response = await post('/sysconfig', {}, admin)
      const { chatConfig, redisConfig } = response.json()
      assert.doesNotMatch(response.body, /test-key|synthetic-model|private\.invalid|endpoint\.invalid|legacy-private|preserved-setting/)
      assert.equal(chatConfig.unknownLegacy, undefined)
      assert.deepEqual(chatConfig.blockWords, ['one', 'two'])
      assert.deepEqual(chatConfig.promptBlockWords, ['three'])
      assert.deepEqual(redisConfig.bingTokens, [])
      assert.equal(redisConfig.useMode, 'api')
      assert.equal(typeof redisConfig.turnConfirm, 'boolean')
      assert.ok(chatConfig.apiKey)
      assert.equal(chatConfig.cloudTranscode, chatConfig.apiKey)
      const save = await post('/saveconfig', {
        chatConfig: { ...chatConfig, unknownLegacy: 'replace', unrelated: 'no', version: 'override' },
        redisConfig: { ...redisConfig, bingTokens: ['replace'], openAiPlatformAccessToken: 'replace', useMode: 'old' }
      }, admin)
      assert.deepEqual(save.json(), { state: true, change: [] })
      assert.equal(save.headers['cache-control'], 'no-store')
      assert.deepEqual(f.config, before)
      assert.equal(f.outbound.length, outbound)
      assert.deepEqual(f.touches.filter(key => legacy.includes(key)), [])
      for (const key of legacy) assert.equal(f.state.get(key), '["legacy-private"]')

      const blank = await post('/saveconfig', { chatConfig: { apiKey: '', blockWords: 'one，two' } }, admin)
      assert.deepEqual(blank.json().change, [])
      assert.equal(f.config.apiKey, before.apiKey)
      const invalid = await post('/saveconfig', { chatConfig: { apiKey: 'new-secret', debug: {} } }, admin)
      assert.equal(invalid.json().state, false)
      assert.doesNotMatch(invalid.body, /secret/)
      assert.deepEqual(f.config, before)
      const changed = await post('/saveconfig', {
        chatConfig: { apiKey: 'replacement-secret', autoUsePictureThreshold: '1500' }
      }, admin)
      assert.deepEqual(changed.json(), { state: true, change: [{ item: 'apiKey' }, { item: 'autoUsePictureThreshold' }] })
      assert.equal(f.config.apiKey, 'replacement-secret')
      assert.equal(f.config.autoUsePictureThreshold, 1500)
      assert.doesNotMatch((await post('/sysconfig', {}, admin)).body, /replacement-secret/)
      const missingOrigin = await post('/saveconfig', { chatConfig: { cloudTranscode: 'https://new.invalid', debug: false } }, admin)
      assert.equal(missingOrigin.json().state, false)
      assert.equal(f.config.cloudTranscode, before.cloudTranscode)
      assert.equal(f.config.debug, before.debug)
      assert.equal(f.outbound.length, outbound)
      const headers = { referer: 'https://dashboard.invalid/admin?private=secret' }
      const endpoint = { chatConfig: { cloudTranscode: 'https://replacement.invalid/' } }
      f.respond('rejected')
      assert.equal((await post('/saveconfig', endpoint, admin, headers)).json().state, false)
      assert.equal(f.config.cloudTranscode, before.cloudTranscode)
      f.respond('ok')
      assert.deepEqual((await post('/saveconfig', endpoint, admin, headers)).json().change, [{ item: 'cloudTranscode' }])
      assert.equal(f.config.cloudTranscode, endpoint.chatConfig.cloudTranscode)
      assert.deepEqual(f.outbound.at(-1), {
        method: 'POST', url: 'https://replacement.invalid/check', redirect: 'error',
        body: JSON.stringify({ url: 'https://dashboard.invalid' })
      })
      assert.equal(f.outbound.length, outbound + 2)
      assert.equal((await post('/saveconfig', { chatConfig: { cloudTranscode: '' } }, admin)).json().state, true)
      assert.equal(f.config.cloudTranscode, '')
      assert.equal(f.outbound.length, outbound + 2)
    })
    await t.test('Guoba denies before discovery, relays approved GET and POST, handles non-2xx and redacts failures', async () => {
      const payload = { path: 'api/config/data', guobaToken: 'test-relay', data: { key: 'system.bot' } }
      const before = calls.addresses
      const outbound = f.outbound.length
      const relays = calls.relay
      assert.equal((await post('/guobaLogin', {}, member)).json().state, false)
      assert.equal((await post('/guobaApi', payload, member)).json().state, false)
      assert.equal((await post('/guobaApi', { ...payload, data: { key: 'other' } }, admin)).json().state, false)
      assert.equal(calls.addresses, before)
      assert.equal(calls.quickLink, 0)
      assert.equal(calls.relay, relays)
      assert.equal((await post('/guobaLogin', {}, admin)).json().guoba, 'synthetic-link')
      assert.equal(calls.quickLink, 1)
      assert.equal((await post('/guobaApi', payload, admin)).json().accepted, true)
      assert.equal((await post('/guobaApi', { ...payload, post: true }, admin)).json().accepted, true)
      assert.deepEqual(f.outbound.slice(outbound).map(row => [row.method, row.url, row.redirect]), [
        ['GET', 'https://sibling.invalid/api/config/data?key=system.bot', 'error'],
        ['POST', 'https://sibling.invalid/api/config/data', 'error']
      ])
      assert.deepEqual(JSON.parse(f.outbound[outbound + 1]!.body!), payload.data)
      for (const mode of ['rejected', 'error'] as const) {
        f.respond(mode)
        assert.deepEqual((await post('/guobaApi', payload, admin)).json(), { state: false, error: '锅巴接口异常' })
      }
    })
    await t.test('WebSocket actions, subscriptions, history and cleanup recheck the bound session', async () => {
      const owner = await f.connect()
      const ordinary = await f.connect()
      assert.equal((await ordinary.dispatch({ command: 'ping' }))?.state, true)
      const command = { command: 'sendMsg', group: true, id: '40004', message: 'test' }
      assert.equal((await ordinary.dispatch({ ...command, token: admin }))?.state, false)
      assert.equal((await ordinary.dispatch({ command: 'login', token: member }))?.state, true)
      assert.equal((await ordinary.dispatch({ command: 'userInfo', token: member }))?.state, true)
      assert.equal((await ordinary.dispatch({ ...command, token: admin }))?.state, false)
      assert.equal((await ordinary.dispatch({ ...command, token: member }))?.state, false)
      await ordinary.dispatch({ command: 'initQQMessageInfo', token: member })
      assert.equal(calls.sends + calls.history, 0)
      assert.equal((await owner.dispatch({ command: 'login', token: admin }))?.state, true)
      const before = calls.relay
      for (const command of ['post_login', 'post_command']) {
        assert.deepEqual(await owner.dispatch({ command, token: admin }), { state: false, error: '未知命令' })
      }
      assert.equal(calls.relay, before)
      assert.equal((await owner.dispatch({ ...command, token: admin }))?.state, true)
      assert.equal(calls.sends, 1)
      await owner.dispatch({ command: 'initQQMessageInfo', token: admin })
      assert.equal(calls.history, 1)
      const emit = (user_id: number) => bot.emit('message', { message: [{ type: 'text', text: 'test' }],
        user_id, sender: { nickname: 'synthetic' }, bot: { gl: new Map() } })
      const count = (socket: Socket) => socket.received.filter(frame => frame.notice === 'clientMessage').length
      emit(30003)
      assert.equal(count(ordinary), 0)
      assert.equal(count(owner), 1)
      emit(20002)
      assert.equal(count(ordinary), 1)
      await f.registry.AddUser({ user: 10001, token: 'downgraded', autho: 'user' })
      assert.equal((await owner.dispatch({ ...command, token: admin }))?.state, false)
      assert.equal(calls.sends, 1)
      ordinary.emit('close')
      emit(20002)
      assert.equal(count(ordinary), 1)
      assert.equal(count(owner), 2)
    })
    await t.test('the configured transcode health check still performs a single GET', async () => {
      f.config.cloudTranscode = 'https://transcode.invalid/'
      f.respond('ok')
      const before = f.outbound.length
      assert.equal((await post('/serverTest')).json().cloud, true)
      assert.deepEqual(f.outbound.slice(before).map(({ method, url }) => [method, url]), [
        ['GET', f.config.cloudTranscode]
      ])
    })
  } finally {
    await app.close()
    assert.equal(bot.listenerCount('message'), 0)
  }
})
