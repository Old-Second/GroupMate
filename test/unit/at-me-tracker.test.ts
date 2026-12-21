import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createAtMeTracker,
  createYunzaiAtMePort
} from '../../src/runtime/at-me-tracker.js'

class MemoryRedis {
  readonly data = new Map<string, string>()
  readonly ttls = new Map<string, unknown>()
  async get (key: string): Promise<string | null> { return this.data.get(key) ?? null }
  async set (key: string, value: string, options?: unknown): Promise<string> {
    this.data.set(key, value)
    this.ttls.set(key, options)
    return 'OK'
  }
  async del (key: string): Promise<number> { return this.data.delete(key) ? 1 : 0 }
}

test('AtMeTracker caps ring at 20 with 7d TTL, ignores self/@all/secrets, and isolates users/groups', async () => {
  const redis = new MemoryRedis()
  let nowMs = Date.parse('2026-12-21T10:00:00.000Z')
  const tracker = createAtMeTracker({
    redis,
    enabled: () => true,
    now: () => nowMs
  })

  // Self @ ignored
  await tracker.observeGroupEvent({
    group_id: 9001, user_id: 1001, sender: { nickname: '甲' },
    message: [{ type: 'at', qq: 1001 }, { type: 'text', text: '自己艾特自己' }]
  })
  // @all ignored
  await tracker.observeGroupEvent({
    group_id: 9001, user_id: 1001, sender: { nickname: '甲' },
    message: [{ type: 'at', qq: 'all' }, { type: 'text', text: '全体通知' }]
  })
  // Secret-bearing preview skipped
  const syntheticKey = ['sk', '1234567890abcdef1234567890'].join('-')
  await tracker.observeGroupEvent({
    group_id: 9001, user_id: 1001, sender: { nickname: '甲' },
    message: [{ type: 'at', qq: 1002 }, { type: 'text', text: `密钥 ${syntheticKey}` }]
  })
  assert.equal((await tracker.list('9001', '1002')).length, 0)

  // Push 25 mentions -> ring keeps latest 20
  for (let i = 1; i <= 25; i += 1) {
    nowMs += 1_000
    await tracker.observeGroupEvent({
      group_id: 9001, user_id: 1001, sender: { nickname: '甲' },
      message: [{ type: 'at', qq: 1002 }, { type: 'text', text: `第 ${i} 次喊你` }]
    })
  }
  const list = await tracker.list('9001', '1002')
  assert.equal(list.length, 20)
  assert.equal(list[0]?.preview, '第 25 次喊你')
  assert.deepEqual(redis.ttls.get('GROUPMATE:AT_ME:9001:1002'), { EX: 7 * 86_400 })
  assert.equal((await tracker.list('9002', '1002')).length, 0)

  // Also test command port: query self, query other, clear self, clear all permission check
  await tracker.observeGroupEvent({
    group_id: 9001, user_id: 1002, sender: { nickname: '乙' },
    message: [{ type: 'at', qq: 1003 }, { type: 'text', text: '找丙吃饭' }]
  })
  const port = createYunzaiAtMePort(tracker)
  const replies: string[] = []
  await port.handleQuery({
    event: { isGroup: true, group_id: 9001, user_id: 1002, message: [] },
    text: '谁艾特我',
    replyText: async t => { replies.push(t) }
  })
  assert.match(replies[0] ?? '', /第 25 次喊你/)

  await port.handleQuery({
    event: { isGroup: true, group_id: 9001, user_id: 1001, message: [{ type: 'at', qq: 1003 }] },
    text: '谁艾特他',
    replyText: async t => { replies.push(t) }
  })
  assert.match(replies[1] ?? '', /找丙吃饭/)

  await port.handleClearAll({
    event: { isGroup: true, group_id: 9001, user_id: 1002, sender: { role: 'member' } },
    replyText: async t => { replies.push(t) }
  })
  assert.match(replies[2] ?? '', /仅群管理员/)

  await port.handleClearSelf({
    event: { isGroup: true, group_id: 9001, user_id: 1002 },
    replyText: async t => { replies.push(t) }
  })
  assert.equal((await tracker.list('9001', '1002')).length, 0)

  await port.handleClearAll({
    event: { isGroup: true, group_id: 9001, user_id: 1001, sender: { role: 'admin' } },
    replyText: async t => { replies.push(t) }
  })
  assert.equal((await tracker.list('9001', '1003')).length, 0)
})
