import assert from 'node:assert/strict'
import Fastify from 'fastify'
import fastifyCookie from '@fastify/cookie'
import { test } from 'node:test'

// G12-00a sentinel. Every synthetic credential and traversal payload carries the
// marker below; the assertions are that no unauthenticated or non-owner request
// produces an effect, and that the marker never reaches an outbound request or a
// response body.
//
// Only the route modules that load without the Yunzai host are exercised here.
// `server/index.js`, `server/modules/user.js` and `server/modules/prompts.js`
// pull in `utils/common.js`, which imports host-only paths and the undeclared
// `yaml` package, so they are covered by the static audit in
// `src/verification/phase-12-web-security-audit.ts` and by the guard unit tests
// instead. That split is a recorded limitation, not an omission.
const SENTINEL = 'SYNTHETIC_WEB_SESSION_SECRET'

function fakeRedis () {
  const store = new Map()
  return {
    calls: [],
    async get (key) { return store.has(key) ? store.get(key) : null },
    async set (key, value) { store.set(key, value) },
    async del (key) { store.delete(key) },
    async exists (key) { return store.has(key) ? 1 : 0 }
  }
}

async function harness (t, routes) {
  const server = Fastify()
  t.after(async () => await server.close())
  await server.register(fastifyCookie)
  await server.register(routes)
  await server.ready()
  return server
}

test('session registry authorizes by identity, bounds tokens and rejects placeholder tokens', async () => {
  globalThis.redis = fakeRedis()
  const { AddUser, GetUser, UserInfo, ReplaceUsers } = await import('../../server/modules/user_data.js')
  await ReplaceUsers()

  await AddUser({ user: '10001', token: 'admin-token', autho: 'admin' })
  await AddUser({ user: '20002', token: 'member-token', autho: 'user' })

  // The legacy predicate was `find(user => user === user)`, always true, so every
  // lookup returned the first record — an admin — and the websocket broadcast
  // handed one member's conversations to every logged-in client.
  assert.equal(GetUser('20002').autho, 'user')
  assert.equal(GetUser(20002).autho, 'user')
  assert.equal(GetUser('10001').autho, 'admin')
  assert.equal(GetUser('30003'), undefined)
  assert.equal(GetUser(SENTINEL), undefined)

  assert.equal(UserInfo('member-token').user, '20002')
  for (const token of ['unknown', '', null, undefined, 42, ['member-token'], { token: 'member-token' }]) {
    assert.equal(UserInfo(token), undefined, JSON.stringify(token))
  }

  // One record per account, and the token list cannot grow without bound.
  for (let attempt = 0; attempt < 32; attempt++) {
    await AddUser({ user: '20002', token: `rotated-${attempt}`, autho: 'user' })
  }
  const stored = JSON.parse(await globalThis.redis.get('CHATGPT:SERVER_USER'))
  assert.equal(stored.user.length, 2)
  const member = stored.user.find(entry => entry.user === '20002')
  assert.equal(member.token.length, 8)
  assert.deepEqual(member.token.slice(-1), ['rotated-31'])
  assert.equal(UserInfo('rotated-31').user, '20002')
  assert.equal(UserInfo('member-token'), undefined)
})

test('page shells redirect once without a session and never double-send', async t => {
  globalThis.redis = fakeRedis()
  const { AddUser, ReplaceUsers } = await import('../../server/modules/user_data.js')
  const routes = (await import('../../server/modules/web_route.js')).default
  await ReplaceUsers()
  await AddUser({ user: '20002', token: 'member-token', autho: 'user' })
  const server = await harness(t, routes)

  for (const url of ['/admin', '/admin/dashboard', '/admin/settings']) {
    const anonymous = await server.inject({ method: 'GET', url })
    assert.equal(anonymous.statusCode, 301, url)
    assert.equal(anonymous.body, '', url)
  }
  // A member reaching the admin settings shell is redirected, not served.
  const member = await server.inject({
    method: 'GET', url: '/admin/settings', cookies: { token: 'member-token' }
  })
  assert.equal(member.statusCode, 301)
  const dashboard = await server.inject({
    method: 'GET', url: '/admin/dashboard', cookies: { token: 'member-token' }
  })
  assert.equal(dashboard.statusCode, 200)
  assert.match(dashboard.headers['content-type'], /text\/html/)
})

test('the third-party prompt proxy makes zero outbound requests without a session', async t => {
  globalThis.redis = fakeRedis()
  const { AddUser, ReplaceUsers } = await import('../../server/modules/user_data.js')
  const routes = (await import('../../server/modules/web_route.js')).default
  await ReplaceUsers()
  await AddUser({ user: '20002', token: 'member-token', autho: 'user' })

  const outbound = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    outbound.push(String(url))
    return { ok: true, json: async () => ({ proxied: true }), text: async () => '' }
  }
  t.after(() => { globalThis.fetch = originalFetch })
  const server = await harness(t, routes)

  for (const url of ['/prompt/list', `/prompt/list?q=${SENTINEL}`, '/prompt/']) {
    const response = await server.inject({ method: 'GET', url })
    assert.equal(response.statusCode, 401, url)
  }
  assert.deepEqual(outbound, [])

  // With a session the forward happens. The property asserted here is host
  // containment: whatever the caller puts after `/prompt`, the outbound request
  // resolves to the one intended host. The rejection logic itself is covered
  // exhaustively in `test/unit/web-request-guards.test.ts`; `inject` normalizes
  // and percent-encodes the URL before routing, so several escape forms cannot
  // even reach the handler from here.
  for (const url of ['/prompt/../../etc', '/prompt/a\\b', '/promptNoSlash', '/prompt/a/./b',
    '/prompt/http://evil.invalid/x', `/prompt/list?q=${SENTINEL}x`, '/prompt/']) {
    const response = await server.inject({
      method: 'GET', url, cookies: { token: 'member-token' }
    })
    assert.notEqual(response.statusCode, 500, url)
  }
  for (const target of outbound) {
    assert.equal(new URL(target).host, 'chatgpt.roki.best', target)
    assert.ok(target.startsWith('https://chatgpt.roki.best/'), target)
  }
  outbound.length = 0

  const allowed = await server.inject({
    method: 'GET', url: '/prompt/list?page=1', cookies: { token: 'member-token' }
  })
  assert.equal(allowed.statusCode, 200)
  assert.deepEqual(allowed.json(), { proxied: true })
  assert.deepEqual(outbound, ['https://chatgpt.roki.best/list?page=1'])
})

test('the Guoba relay refuses to leave the reported local address', async t => {
  globalThis.redis = fakeRedis()
  const { AddUser, ReplaceUsers } = await import('../../server/modules/user_data.js')
  const routes = (await import('../../server/modules/guoba.js')).default
  await ReplaceUsers()
  await AddUser({ user: '10001', token: 'admin-token', autho: 'admin' })
  await AddUser({ user: '20002', token: 'member-token', autho: 'user' })

  const outbound = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async url => {
    outbound.push(String(url))
    return { ok: true, json: async () => ({ relayed: true }) }
  }
  t.after(() => { globalThis.fetch = originalFetch })
  const server = await harness(t, routes)

  const escapes = ['http://evil.invalid/x', '../../admin', '/etc/passwd', 'evil.invalid@host/x',
    'a/./b', `x#${SENTINEL}`]
  for (const value of escapes) {
    const response = await server.inject({
      method: 'POST',
      url: '/guobaApi',
      cookies: { token: 'admin-token' },
      payload: { guobaToken: SENTINEL, path: value }
    })
    assert.equal(response.statusCode, 200, value)
    assert.equal(response.json().state, false, value)
  }
  // Containment is not enough: an endpoint the panel never calls, and a write to
  // a read-only endpoint, must both be refused for an administrator session.
  const unlisted = ['api/config/set', 'api/plugin/do', 'api/config/data?key=system.bot', '__proto__']
  for (const value of unlisted) {
    const response = await server.inject({
      method: 'POST',
      url: '/guobaApi',
      cookies: { token: 'admin-token' },
      payload: { guobaToken: SENTINEL, path: value }
    })
    assert.equal(response.json().error, '锅巴接口路径不在允许列表内', value)
  }
  const writeToReadOnly = await server.inject({
    method: 'POST',
    url: '/guobaApi',
    cookies: { token: 'admin-token' },
    payload: { guobaToken: SENTINEL, path: 'api/home/data', post: true, data: { key: 'x' } }
  })
  assert.equal(writeToReadOnly.json().error, '锅巴接口路径不在允许列表内')

  // The endpoint allow list alone would still let api/config/data name any
  // plugin's configuration section and read it whole.
  const sections = [undefined, { key: 'system' }, { key: 'chatgpt-plugin' }, { key: '' },
    { data: { a: 1 } }]
  for (const data of sections) {
    const response = await server.inject({
      method: 'POST',
      url: '/guobaApi',
      cookies: { token: 'admin-token' },
      payload: { guobaToken: SENTINEL, path: 'api/config/data', ...(data ? { data } : {}) }
    })
    assert.equal(
      response.json().error, '锅巴接口参数不在允许列表内', JSON.stringify(data ?? null))
  }
  const parameterised = await server.inject({
    method: 'POST',
    url: '/guobaApi',
    cookies: { token: 'admin-token' },
    payload: { guobaToken: SENTINEL, path: 'api/home/data', data: { key: 'system.bot' } }
  })
  assert.equal(parameterised.json().error, '锅巴接口参数不在允许列表内')

  // A member token must not reach the relay at all, whatever the path.
  const member = await server.inject({
    method: 'POST',
    url: '/guobaApi',
    cookies: { token: 'member-token' },
    payload: { guobaToken: SENTINEL, path: 'api/config/data' }
  })
  assert.equal(member.json().error, '用户权限不足')
  const anonymous = await server.inject({
    method: 'POST', url: '/guobaApi', payload: { guobaToken: SENTINEL, path: 'api/config/data' }
  })
  assert.equal(anonymous.json().error, '用户权限不足')

  // The sibling plugin is absent here, so a well-formed request fails at the
  // dynamic import rather than reaching fetch. Either way nothing left the host.
  assert.deepEqual(outbound, [])
  assert.ok(!JSON.stringify(outbound).includes(SENTINEL))
})
