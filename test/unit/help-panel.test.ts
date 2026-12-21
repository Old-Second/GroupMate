import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { buildHelpPanelData } from '../../src/runtime/help-panel.js'
import { buildCommandHelp } from '../../src/runtime/command-help.js'

test('buildHelpPanelData adapts to toggleMode dynamically and never lists nonexistent commands', async () => {
  const atData = buildHelpPanelData('at')
  const prefixData = buildHelpPanelData('prefix')

  assert.equal(atData[0]?.list[0]?.title, '@我+聊天内容')
  assert.equal(prefixData[0]?.list[0]?.title, '#chat+聊天内容')

  const serialized = JSON.stringify(atData)
  assert.doesNotMatch(serialized, /#记忆状态/)
  assert.match(serialized, /#群记忆 状态/)
  assert.match(serialized, /#长期记忆 状态/)
  assert.match(serialized, /#群文化 状态/)
  assert.match(serialized, /#群表情 状态/)
  assert.match(serialized, /#GroupMate状态/)
  assert.match(serialized, /#GroupMate指标/)
  assert.match(serialized, /#GroupMate用量/)

  const helpJson = await readFile('resources/help.json', 'utf8')
  assert.doesNotMatch(helpJson, /#记忆状态/)
  assert.match(helpJson, /#群文化 状态/)
})

test('command-help includes GroupMate sticker and help plugins while keeping internal listeners hidden', () => {
  const entries = [
    { plugin: { name: 'GroupMate 群表情包管理', dsc: '管理群表情包', rule: [{ reg: '^#群表情(?:\\s*.*)?$' }] } },
    { plugin: { name: 'GroupMate 帮助', dsc: 'GroupMate 帮助面板', rule: [{ reg: '^#GroupMate帮助$' }] } },
    { plugin: { name: 'GroupMate 群表情包学习', dsc: '被动采集', rule: [{ reg: 'hidden-listener' }] } },
    { plugin: { name: 'GroupMate 旧模型兼容提示', dsc: '兼容提示', rule: [{ reg: 'hidden-legacy' }] } }
  ]

  const list = buildCommandHelp(entries, '#chatgpt指令表')
  assert.equal(list.kind, 'list')
  const joined = list.lines.join('\n')
  assert.match(joined, /GroupMate 群表情包管理/)
  assert.match(joined, /GroupMate 帮助/)
  assert.doesNotMatch(joined, /hidden-listener|hidden-legacy/)

  const search = buildCommandHelp(entries, '#chatgpt指令表搜索群表情')
  assert.equal(search.kind, 'search')
  assert.deepEqual(search.lines, ['^#群表情(?:\\s*.*)?$'])
})
