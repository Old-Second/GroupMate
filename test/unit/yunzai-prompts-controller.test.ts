import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildCloudPromptUrl,
  buildPromptExamples,
  formatCloudPromptDetail,
  formatCloudPromptList,
  formatLocalPromptList,
  formatPromptDetail,
  parseBrowsePromptQuery,
  validateLocalPromptName
} from '../../src/runtime/yunzai-prompts-controller.js'

test('prompt query, formatting, and validation helpers work safely', () => {
  const list = formatLocalPromptList('默认设定', [{ name: '猫娘', content: '喵'.repeat(120) }])
  assert.equal(list.length, 2)
  assert.match(list[0]!, /API默认/)
  assert.match(list[1]!, /《猫娘》/)

  assert.match(formatPromptDetail({ name: 'test', content: 'a'.repeat(550) }), /\.\.\.$/)

  const browse = parseBrowsePromptQuery('#chatgpt浏览设定猫娘页码3')
  assert.equal(browse.search, '猫娘')
  assert.equal(browse.page, 3)
  assert.match(browse.url, /page=2/)

  assert.equal(validateLocalPromptName('../evil'), false)
  assert.equal(validateLocalPromptName('合法设定名'), true)
  assert.match(buildCloudPromptUrl('a b'), /name=a%20b$/)

  const table = formatCloudPromptList(
    [{ title: 'T1', qq: '1234567890', createTime: '2026-01-01', r18: false, use: 'ChatGPT' }],
    0,
    1
  )
  assert.match(table, /123\*\*\*890/)
  assert.match(
    formatCloudPromptDetail({ title: 'T1', prompt: 'hi', description: 'd', r18: false, qq: '100', use: 'ChatGPT' }),
    /是否r18：否/
  )
  assert.deepEqual(buildPromptExamples({ chatExampleUser1: 'u1', chatExampleBot1: 'b1' }), [{ user: 'u1', bot: 'b1' }])
})
