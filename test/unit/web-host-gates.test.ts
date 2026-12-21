import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { FastifyInstance } from 'fastify'

type Resolution = { url: string, shortCircuit?: boolean }
type Resolve = (specifier: string, context: { parentURL?: string }) => Resolution
const { registerHooks } = createRequire(import.meta.url)('node:module') as {
  registerHooks(options: { resolve(specifier: string, context: Parameters<Resolve>[1], next: Resolve): Resolution }): {
    deregister(): void
  }
}

async function createMinimalServerFixture (t: TestContext) {
  const root = process.cwd()
  const original = new Map<string, PropertyDescriptor | undefined>()
  const stub = (name: string, value: unknown) => {
    original.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { configurable: true, value, writable: true })
  }
  const bot = new EventEmitter()
  stub('Bot', bot)
  stub('chatgpt', {})
  stub('__groupmateMinimalWebFixture', { Config: { debug: false, serverPort: 3321 } })
  const shim = 'data:text/javascript,' + encodeURIComponent(
    'export const { Config } = globalThis.__groupmateMinimalWebFixture'
  )
  const hook = registerHooks({
    resolve (specifier, context, next) {
      const parent = context.parentURL ?? ''
      if (parent.startsWith(pathToFileURL(root + '/server/').href) &&
        (specifier === 'utils/config.js' || specifier.endsWith('/utils/config.js'))) {
        return { url: shim, shortCircuit: true }
      }
      return next(specifier, context)
    }
  })
  t.after(() => {
    hook.deregister()
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  const mod = await import(pathToFileURL(join(root, 'server/index.js')).href)
  const app: FastifyInstance = await mod.createServer()
  await app.ready()
  t.after(async () => { await app.close() })
  return { app, bot }
}

test('minimal Fastify server serves only the bounded remote reply route and returns 404 on retired admin endpoints', async t => {
  const { app, bot } = await createMinimalServerFixture(t)
  assert.equal(bot.listenerCount('message'), 0)

  const created = await app.inject({
    method: 'POST',
    url: '/groupmate/reply/v1',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({
      schemaVersion: 1,
      replyText: '安全远程渲染正文',
      citations: [],
      reasoningView: null,
      showQRCode: false
    })
  })
  assert.equal(created.statusCode, 201)
  const { pagePath } = created.json() as { pagePath: string }
  assert.match(pagePath, /^\/groupmate\/reply\/v1\/[0-9a-f]{32}$/)

  const rendered = await app.inject({ method: 'GET', url: pagePath })
  assert.equal(rendered.statusCode, 200)
  assert.equal(rendered.headers['cache-control'], 'no-store')
  assert.match(String(rendered.headers['content-security-policy']), /default-src 'none'/)
  assert.match(rendered.body, /安全远程渲染正文/)

  for (const [method, url] of [
    ['POST', '/login'],
    ['POST', '/quick'],
    ['POST', '/verify'],
    ['POST', '/sysconfig'],
    ['POST', '/saveconfig'],
    ['POST', '/guobaLogin'],
    ['POST', '/guobaApi'],
    ['POST', '/cache'],
    ['POST', '/cleanCache'],
    ['POST', '/page'],
    ['POST', '/help'],
    ['POST', '/userData'],
    ['POST', '/deleteUser'],
    ['POST', '/changePassword'],
    ['POST', '/addPrompt'],
    ['POST', '/usePrompt'],
    ['POST', '/deletePrompt'],
    ['POST', '/getPromptList'],
    ['POST', '/settingView'],
    ['POST', '/serverTest'],
    ['GET', '/ws'],
    ['GET', '/admin'],
    ['GET', '/admin/settings'],
    ['GET', '/prompt/list']
  ] as const) {
    const res = await app.inject({ method, url })
    assert.equal(res.statusCode, 404, `${method} ${url} must be retired`)
  }
})
