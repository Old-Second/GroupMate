import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { buildYunzaiChatRules } from '../../src/runtime/yunzai-chat-controller.js'

const moduleUrl = (source: string) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
const loader = moduleUrl('export default { priority: [] }')
const unused = moduleUrl('export default null; export const supportConfigurations = []')
const imports = new Map([
  ['../../../lib/plugins/plugin.js', moduleUrl('export default class { constructor (options) { Object.assign(this, options) } }')],
  ['../../../lib/plugins/loader.js', loader],
  ['../utils/config.js', moduleUrl('export const Config = {}, supportedConfigKeys = []')],
  ['../utils/common.js', moduleUrl(`
    export const { formatDuration, getAzureRoleList, getPublicIP, getUserReplySetting, getVitsRoleList,
      getVoicevoxRoleList, parseDuration, renderUrl, randomString } = {}
    export const makeForwardMsg = (_, lines) => lines.join('\\n')
  `)],
  ['../utils/tts.js', moduleUrl('export const { convertSpeaker, speakers } = {}')],
  ['../utils/tts/voicevox.js', unused],
  ['../utils/tts/microsoft-azure.js', unused],
  ['../server/index.js', moduleUrl('export const { runServer, stopServer } = {}')],
  ['md5', unused], ['node-fetch', unused], ['path', 'node:path'], ['fs', 'node:fs']
])

// Exercise the actual adapters, their registered rules and built policies without a Yunzai host.
async function adapter (file: string) {
  const url = pathToFileURL(path.join(process.cwd(), 'apps', file))
  const source = await readFile(url, 'utf8')
  const local = source.replace(/ from '([^']+)'/g, (_, name: string) => {
    const target = name.startsWith('../dist/runtime/') ? new URL(name, url).href : imports.get(name)
    assert.ok(target, name)
    return ` from '${target}'`
  })
  return import(moduleUrl(`
    const redis = { get: async () => 'api' }
    const logger = {}
    ${local}
  `))
}

test('command lists and searches hide retired entries while old requests still get a clear reply', async () => {
  const { ChatgptManagement } = await adapter('management.js')
  const { history: History } = await adapter('history.js')
  const { default: registry } = await import(loader)
  const history = new History()
  assert.equal(history.rule[0].permission, 'master')
  const historyNotice = '当前暂不支持导出 OpenAI-compatible 聊天记录'
  for (const msg of ['#chatgpt导出聊天记录', '#ChatGPT聊天记录']) {
    assert.match(msg, new RegExp(history.rule[0].reg))
    const replies: string[] = []
    await history.history({ msg, reply: (text: string) => replies.push(text) })
    assert.deepEqual(replies, [historyNotice])
  }

  const help = async (msg: string) => {
    const replies: string[] = []
    const event = { msg, reply: (text: string) => replies.push(text) }
    const management = new ChatgptManagement(event)
    const rule = management.rule.find((item: { fnc: string }) => item.fnc === 'commandHelp')
    assert.match(msg, new RegExp(rule.reg))
    await management.commandHelp(event)
    assert.equal(replies.length, 1)
    return replies[0]!
  }
  assert.equal(await help('#chatgpt聊天记录指令表'), historyNotice)
  assert.match(await help('chatgpt绘图指令表'), /绘图分类已停用/)
  assert.match(await help('#chatgpt指令表帮助'), /对话\|管理\|娱乐\|人物设定\)/)
  assert.match(await help('chatgpt管理指令表帮助'), /对应分类/)

  for (const mode of ['at', 'prefix'] as const) {
    const rules = buildYunzaiChatRules(mode, ['api', 'API'])
    class Chat {
      name = 'ChatGpt 对话'
      rule = rules
    }
    class Extra {
      name = 'ChatGPT-Plugin 娱乐小功能'
      rule = [{ reg: /词云/ }, {}]
    }
    registry.priority = [ChatgptManagement, History, Chat, Extra].map(cls => ({ class: cls }))
    const all = await help('#chatgpt指令表')
    assert.ok(all.includes(String(rules[1]!.reg)))
    assert.match(all, /导出配置/)
    assert.match(all, /词云/)
    assert.doesNotMatch(all, /绘图|聊天记录/)
    assert.doesNotMatch(await help('#chatgpt管理指令表'), /绘图|聊天记录|词云/)
    assert.doesNotMatch(await help('#chatgpt指令表搜索指令表'), /绘图|聊天记录/)
    assert.match(await help('#chatgpt对话指令表'), /对话列表/)
    assert.equal(await help('#chatgpt指令表搜索词云'), '/词云/')
    assert.equal(await help('chatgpt指令表搜索词云'), '/词云/')
    assert.equal(await help('#chatgpt娱乐指令表搜索词云'), '/词云/')
    assert.match(await help('#chatgpt管理指令表搜索词云'), /没有找到/)
    const many = await help('chatgpt指令表搜索CHATGPT')
    assert.ok(many.split('\n').length > 5)
    assert.doesNotMatch(many, /绘图|聊天记录|词云/)
    for (const keyword of ['绘图', '聊天记录']) {
      assert.match(await help('#chatgpt指令表搜索' + keyword), /没有找到/)
      assert.match(await help('chatgpt指令表搜索' + keyword), /没有找到/)
    }
  }

  let created = 0
  class Throwing {
    constructor () {
      created++
      throw new Error('unavailable')
    }
  }
  const reg = /^#GroupMate状态$/
  const rule = Object.freeze({ reg, permission: 'master' })
  const plugin = Object.freeze({ name: 'GroupMate 主人诊断', rule: [rule] })
  registry.priority = [
    { plugin, class: Throwing },
    { name: 'other', class: Throwing },
    { plugin: { name: 'GroupMate 旧模型兼容提示', rule: [{ reg: 'old-model' }] } },
    { plugin: { name: 'GroupMate 群记忆自动候选' } }
  ]
  assert.equal(await help('chatgpt指令表搜索状态'), String(reg))
  assert.match(await help('#chatgpt指令表'), /GroupMate 主人诊断/)
  assert.doesNotMatch(await help('#chatgpt指令表'), /old-model|undefined|自动候选/)
  assert.equal(created, 0)
  registry.priority.unshift({ class: Throwing })
  assert.equal(await help('chatgpt指令表搜索状态'), String(reg))
  assert.equal(created, 1)
  assert.equal(plugin.rule[0]!.reg, reg)
  assert.equal(reg.lastIndex, 0)
})
