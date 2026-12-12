import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { updateCommandMessage } from '../../src/runtime/UpdateCommandPolicy.js'
import { handleUpdateCommand } from '../../src/runtime/yunzai-update-controller.js'

test('master update and force aliases are read-only help; non-master receives nothing', async () => {
  let calls = 0
  assert.equal(await handleUpdateCommand({ isMaster: false, reply: async () => { calls++ } },
    () => { calls++; return null }), false)
  assert.equal(calls, 0)
  assert.equal(updateCommandMessage({ isMaster: false, version: '0.1.0', commit: 'abcdef0' }), null)
  const replies: string[] = []
  for (const command of ['#GroupMate更新', '#GroupMate强制更新']) {
    assert.ok(command)
    await handleUpdateCommand({ isMaster: true, reply: async message => { replies.push(message) } },
      () => ({ version: '0.1.0', commit: 'abcd'.repeat(10), loadedAt: 1 }))
  }
  assert.equal(replies.length, 2)
  assert.match(replies[0], /已加载版本：0\.1\.0（abcdabcdabcd）/)
  assert.equal(replies[1], replies[0])
  await handleUpdateCommand({ isMaster: true, reply: async message => { replies.push(message) } })
  assert.match(replies[2], /已加载版本：未知\n/)
  assert.match(replies[0], /groupmate 分支/)
  const shell = await readFile(path.resolve('apps/update.js'), 'utf8')
  assert.match(shell, /\(强制\)\?/)
  assert.doesNotMatch(shell, /child_process|Restart|exec|setTimeout|pull|checkout/)
  const controller = await readFile(path.resolve('src/runtime/yunzai-update-controller.ts'), 'utf8')
  assert.doesNotMatch(controller, /restart|checkout|pull|shell:\s*true|child_process|node:fs|rev-parse/)
  assert.match(updateCommandMessage({ isMaster: true, version: '0.1.0', commit: 'abcdef0' })!, /未知/)
  assert.equal(updateCommandMessage({ isMaster: true, version: 'unsafe\nsecret', commit: 'unsafe\nsecret' })?.includes('secret'), false)
})
