import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWebSessionRegistry, createWebSocketSessions } from '../../src/runtime/web-session-registry.js'
import { consumeQuickLogin } from '../../src/runtime/web-request-guards.js'

function registry () {
  let value: string | null = null
  let failing = false
  const db = createWebSessionRegistry({
    async load () { return value },
    async save (next) {
      if (failing) throw new Error('unavailable')
      value = next
    }
  })
  return { ...db, fail: (yes: boolean) => { failing = yes }, restore: (rows: unknown[]) => {
    value = JSON.stringify({ user: rows })
    return db.replaceUsers()
  } }
}

test('load merges duplicate accounts, trims history and ignores malformed records and tokens', async () => {
  const r = registry()
  const view = r.users
  await r.restore([
    null, {}, { user: '10001', autho: 'admin', token: 'partial' },
    { user: 10001, autho: 'admin', label: '备注', token: ['first', 'old', '', 'unknown', null] },
    { user: '10001', autho: 'user', token: ['old', 'last'] },
    { user: '20002', autho: 'user', token: Array.from({ length: 13 }, (_, i) => String(i)) }
  ])
  assert.equal(view.user.length, 2)
  assert.equal(r.userInfo('partial'), undefined)
  assert.equal(r.userInfo('first')?.autho, 'user')
  assert.equal(r.userInfo('old')?.label, '备注')
  assert.deepEqual(r.getUser('10001')?.token, ['first', 'old', 'last'])
  assert.deepEqual(r.getUser(20002)?.token, ['5', '6', '7', '8', '9', '10', '11', '12'])
  assert.equal(r.getUser(['10001']), undefined)
  await r.restore([])
  assert.deepEqual(view.user, [])
})

test('persistent sessions are published only after a successful write, and concurrent logins keep the latest eight', async () => {
  const r = registry()
  r.fail(true)
  await assert.rejects(r.addUser({ user: '10001', token: 'bad', autho: 'admin' }))
  r.fail(false)
  assert.equal(r.userInfo('bad'), undefined)
  await Promise.all(Array.from({ length: 12 }, async (_, i) =>
    await r.addUser({ user: 10001, token: 's-' + i, autho: 'user' })))
  await r.addUser({ user: '10001', token: 's-5', autho: 'user' })
  await r.replaceUsers()
  assert.deepEqual(r.getUser(10001)?.token, ['s-4', 's-6', 's-7', 's-8', 's-9', 's-10', 's-11', 's-5'])
  await r.addUser({ user: 10001, token: 'admin', autho: 'admin' })
  assert.equal(r.userInfo('s-5'), undefined)
  assert.equal(r.userInfo('admin')?.autho, 'admin')
  await r.addUser({ user: '10001', token: 'new', autho: 'user' })
  assert.equal(r.userInfo('admin')?.autho, 'user')
})

test('each socket is bound to one active account and loses access on rotation, failure, replacement or close', async () => {
  const r = registry()
  const clients = createWebSocketSessions(r.userInfo)
  await r.addUser({ user: 10001, token: 'owner', autho: 'admin' })
  await r.addUser({ user: 20002, token: 'member', autho: 'user' })
  const admin = { name: 'admin' }
  const member = { name: 'member' }
  const replaced = { name: 'old' }
  assert.ok(clients.login(admin, 'owner'))
  assert.ok(clients.login(replaced, 'member'))
  assert.ok(clients.login(member, 'member'))
  assert.equal(clients.current(replaced, 'member'), undefined)
  assert.equal(clients.current(member, 'owner'), undefined)
  assert.deepEqual([...clients.recipients()], [admin])
  assert.deepEqual([...clients.recipients('20002')], [admin, member])
  assert.deepEqual([...clients.recipients(30003)], [admin])
  assert.equal(clients.login(admin, 'missing'), false)
  assert.deepEqual([...clients.recipients()], [])
  for (let i = 1; i <= 8; i++) await r.addUser({ user: 20002, token: 'next' + i, autho: 'user' })
  assert.deepEqual([...clients.recipients(20002)], [])
  assert.equal(clients.current(member), undefined)
  assert.ok(clients.login(admin, 'owner'))
  clients.remove(admin)
  assert.deepEqual([...clients.recipients()], [])
})

test('only an atomic Redis match can consume a quick code, once, including concurrent requests', async () => {
  let current: string | null = 'abc123'
  let calls = 0
  const redis = { async eval (script: string, options: { keys: string[], arguments: string[] }) {
    calls++
    assert.match(script, /GET.+KEYS\[1\].+== ARGV\[1\]/u)
    assert.match(script, /DEL.+KEYS\[1\]/u)
    assert.deepEqual(options.keys, ['CHATGPT:SERVER_QUICK'])
    if (current !== options.arguments[0]) return 0
    current = null
    return 1
  } }
  for (const input of [undefined, null, {}, ['abc123'], 'too-long']) assert.equal(await consumeQuickLogin(redis, input), false)
  assert.equal(calls, 0)
  assert.equal(await consumeQuickLogin(redis, 'xyz000'), false)
  assert.deepEqual(await Promise.all([consumeQuickLogin(redis, 'abc123'), consumeQuickLogin(redis, 'abc123')]), [true, false])
  assert.equal(await consumeQuickLogin({ eval: async () => { throw new Error('unavailable') } }, 'abc123'), false)
})
