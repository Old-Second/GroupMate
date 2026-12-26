import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createRuntimePresentationHooks } from '../../src/runtime/runtime-presentation-hooks.js'

// Our supported runtimes have synchronous module hooks, @types/node 22.14 does not.
type Context = { parentURL?: string }
type Hook<T> = (key: string, context: Context, next: (key: string, context: Context) => T) => T
const { registerHooks } = createRequire(import.meta.url)('node:module') as {
  registerHooks(hooks: {
    resolve: Hook<{ url: string, shortCircuit?: boolean }>
    load: Hook<{ format: string, source: string, shortCircuit?: boolean }>
  }): { deregister(): void }
}

test('discover all Yunzai commands and postprocessors and render help with the packaged runtime', async t => {
  const root = process.cwd()
  const url = (name: string) => pathToFileURL(join(root, name)).href
  const host = mkdtempSync(join(tmpdir(), 'groupmate-discovery-'))
  const screenshots: unknown[][] = []
  const original = new Map<string, PropertyDescriptor | undefined>()
  t.after(() => {
    process.chdir(root)
    for (const [name, property] of original) {
      if (property) Object.defineProperty(globalThis, name, property)
      else Reflect.deleteProperty(globalThis, name)
    }
    rmSync(host, { recursive: true, force: true })
  })
  const bind = (name: string, value: unknown) => {
    original.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { configurable: true, value })
  }
  bind('Bot', Object.freeze({ uin: [] }))
  const fixtureConfig = {
    version: 'test', apiKey: 'test-key', openAiBaseUrl: 'https://private.invalid',
    blockWords: ['first'], oldCredential: 'ignored-private', debug: false
  }
  bind('fixtureConfig', fixtureConfig)
  bind('redis', {
    get: async (key: string) => { assert.equal(key, 'CHATGPT:CONFIRM'); return 'on' },
    set: async (key: string, value: string) => { assert.equal(key, 'CHATGPT:CONFIRM'); assert.equal(value, 'on') }
  })
  bind('logger', { debug () {}, warn () {}, info () {}, error (error: unknown) { throw error } })
  bind('screenshot', async (...args: unknown[]) => {
    screenshots.push(args)
    return 'rendered-help'
  })
  mkdirSync(join(host, 'data'))
  process.chdir(host)

  // Run the host's exact discovery loader directly, without creating the production agent or opening stores.
  const entry = readFileSync(join(root, 'index.js'), 'utf8')
  assert.match(entry, /listAppFiles:\s*directory => fs\.readdirSync\(directory\)/)
  assert.match(entry, /importAppModule:\s*async file => await import\(`\.\/apps\/\$\{file\}`\)/)
  const discovery = `
    import fs from 'node:fs'
    import { resolvePluginPath } from './dist/runtime/plugin-context.js'
    import { loadHostApps } from './dist/runtime/host/host-composition.js'
    const runtimeLogger = {
      info () {}, warn () {}, debug () {},
      error (value) { if (typeof value !== 'string') throw value }
    }
    const { apps } = await loadHostApps({
      files: fs.readdirSync(resolvePluginPath('apps')),
      importAppModule: async file => await import(\`./apps/\${file}\`),
      logger: runtimeLogger
    })
    export { apps }
  `
  const shims = new Map([
    ['../../../lib/plugins/plugin.js', 'export default class Plugin { constructor (options) { Object.assign(this, options) } }'],
    ['../../../lib/plugins/loader.js', 'export default {}'],
    ['../../../lib/common/common.js', 'export default {}'],
    ['../../../lib/puppeteer/puppeteer.js', 'export default { screenshot: globalThis.screenshot }'],
    ['../../../renderers/puppeteer/lib/puppeteer.js', 'export default class Puppeteer {}'],
    ['md5', 'export default () => { throw Error("unexpected hash") }'],
    ['yaml', 'export default {}']
  ])
  const hook = registerHooks({
    resolve (key, context, next) {
      const shim = shims.get(key)
      const parent = context.parentURL ?? ''
      if (shim && ['apps/', 'utils/', 'client/'].some(dir => parent.startsWith(url(dir)))) {
        return { url: 'data:text/javascript,' + encodeURIComponent(shim), shortCircuit: true }
      }
      return next(key, context)
    },
    load (key, context, next) {
      if (key === url('index.js')) return { format: 'module', source: discovery, shortCircuit: true }
      if (key === url('utils/config.js')) {
        return { format: 'module', source: `
          export const Config = globalThis.fixtureConfig
          export const applyConfigPatch = patch => Object.assign(globalThis.fixtureConfig, patch)
          export const supportedConfigKeys = ['version', 'apiKey', 'openAiBaseUrl', 'blockWords', 'debug']
        `, shortCircuit: true }
      }
      return next(key, context)
    }
  })
  t.after(() => hook.deregister())
  const { apps } = await import(url('index.js'))
  const names = readdirSync(join(root, 'apps')).filter(name => name.endsWith('.js')).map(name => basename(name, '.js'))
  assert.deepEqual(Object.keys(apps).sort(), names.sort())
  for (const name of names) assert.equal(typeof apps[name], 'function', name)
  const { collectProcessors } = await import(url('utils/postprocessors/BasicProcessor.js'))
  const processors = await collectProcessors('post')
  const reasoner = processors.find((item: { name: string }) => item.name === 'ReasonerPostProcessor')
  assert.ok(reasoner)
  assert.deepEqual(await reasoner.processInner({ text: '<think>draft</think>answer' }), { text: 'answer', thinking_text: 'draft' })

  const replies: unknown[] = []
  const help = new apps.help()
  assert.match('#chatgpt帮助', new RegExp(help.rule[0].reg))
  await help.help({ reply (value: unknown) { replies.push(value) } })
  assert.deepEqual(replies, ['rendered-help'])
  assert.equal(screenshots.length, 1)
  assert.equal(screenshots[0]![0], basename(root) + '/help/index')
  const payload = screenshots[0]![1] as { helpData: unknown[], version: string }
  assert.ok(payload.helpData.length > 0)
  assert.equal(payload.version, 'test')

  const { configInfo } = (await import(url('guoba.support.js'))).supportGuoba()
  const form = await configInfo.getConfigData()
  assert.doesNotMatch(JSON.stringify(form), /test-key|private\.invalid|ignored-private/)
  assert.equal(form.oldCredential, undefined)
  assert.ok(form.apiKey)
  const Result = { ok: () => 'saved' }
  const before = structuredClone(fixtureConfig)
  assert.equal(await configInfo.setConfigData({ ...form, debug: true, oldCredential: 'replace' }, { Result }), 'saved')
  assert.deepEqual(fixtureConfig, { ...before, debug: true })
  assert.equal(await configInfo.setConfigData({ apiKey: 'changed-secret' }, { Result }), 'saved')
  assert.equal(fixtureConfig.apiKey, 'changed-secret')
  assert.doesNotMatch(JSON.stringify(await configInfo.getConfigData()), /changed-secret/)
})

// 同时经过动态扫描得到的处理器和呈现层。只测空处理器列表无法覆盖线上加载顺序。
for (const [name, input, visible, marker] of [
  ['trailing', '几点提醒你？<think>甲</think>', '几点提醒你？', '甲'],
  ['middle', '请告诉我<think>乙</think>提醒时间。', '请告诉我提醒时间。', '乙'],
  ['multiple', '先<think>甲</think>中<think>乙</think>后', '先中后', '甲\n乙'],
  ['leading', '<think>  甲  </think>\n几点？', '几点？', '甲'],
  ['unclosed', '示例<think>保持原样', '示例<think>保持原样', ''],
  ['plain', '  你好  ', '你好', '']
] as const) {
  test(`packaged postprocessors keep visible text with ${name} inline tags`, async t => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'logger')
    t.after(() => {
      if (original) Object.defineProperty(globalThis, 'logger', original)
      else Reflect.deleteProperty(globalThis, 'logger')
    })
    Object.defineProperty(globalThis, 'logger', { configurable: true, value: { debug () {} } })
    const url = pathToFileURL(join(process.cwd(), 'utils/postprocessors/BasicProcessor.js')).href
    const { collectProcessors } = await import(url)
    const processors = await collectProcessors('post')
    const reasoner = processors.find((item: { name: string }) => item.name === 'ReasonerPostProcessor')
    assert.ok(reasoner)
    const hooks = createRuntimePresentationHooks({
      loadPostprocessors: async () => processors,
      convertText: async () => [],
      notifyResponsePost: () => {}
    })
    assert.deepEqual(await hooks.postprocess({ text: input }), {
      text: visible,
      ...(marker === '' ? {} : { reasoningView: { text: marker, truncated: false } })
    })
    assert.deepEqual(await reasoner.processInner({ text: input, thinking_text: '已有' }), {
      text: visible, thinking_text: '已有' + marker
    })
  })
}
