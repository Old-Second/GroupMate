import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createOneTimeCodeGate,
  safeActorId,
  safeCacheKey,
  safeCacheKeyFromHref,
  safeGuobaRelayPath,
  safeGuobaRelayPayload,
  safeProxyPath,
  safeProxyQuery,
  safePromptName,
  webOneTimeCode,
  webSessionToken,
  GUOBA_RELAY_ALLOWED_CONFIG_KEYS,
  GUOBA_RELAY_ALLOWED_ENDPOINTS,
  WEB_ONE_TIME_CODE_LENGTH,
  WEB_ONE_TIME_CODE_TTL_SECONDS,
  WEB_SESSION_TOKEN_LENGTH
} from '../../src/runtime/web-request-guards.js'

const ESCAPES = Object.freeze([
  '../../../etc/passwd',
  '..%2f..%2fetc',
  'a/../../b',
  './x',
  '/absolute',
  'C:\\windows\\system32',
  'name\u0000.json',
  'nested/child',
  'back\\slash',
  '..',
  '.',
  '.hidden'
])

test('cache keys and actor ids reject every traversal form and accept only bounded stems', () => {
  for (const value of ESCAPES) {
    assert.equal(safeCacheKey(value), null, value)
    assert.equal(safeActorId(value), null, value)
  }
  for (const value of [undefined, null, 0, {}, [], ['abc'], true, '', 'a'.repeat(65)]) {
    assert.equal(safeCacheKey(value), null, JSON.stringify(value))
    assert.equal(safeActorId(value), null, JSON.stringify(value))
  }
  assert.equal(safeCacheKey('abc123'), 'abc123')
  assert.equal(safeCacheKey('a-b_C9'), 'a-b_C9')
  assert.equal(safeCacheKey('a'.repeat(64)), 'a'.repeat(64))
  assert.equal(safeActorId('10001'), '10001')
  assert.equal(safeActorId(123456789), '123456789')
  assert.equal(safeActorId('1234'), null)
  assert.equal(safeActorId('12345678901234567'), null)
  assert.equal(safeActorId(-1), null)
  assert.equal(safeActorId(1.5), null)
  assert.equal(safeActorId('123a5'), null)
})

test('stored cache hrefs yield only their final stem and never a path', () => {
  assert.equal(safeCacheKeyFromHref('http://host:3321/page/abc123'), 'abc123')
  assert.equal(safeCacheKeyFromHref('/page/abc123'), 'abc123')
  // Only the last segment survives, so a traversal in the stored href cannot
  // reach back out of the page directory.
  assert.equal(safeCacheKeyFromHref('http://host/page/../../../etc/passwd'), 'passwd')
  assert.equal(safeCacheKeyFromHref('http://host/page/..'), null)
  assert.equal(safeCacheKeyFromHref('http://host/page/x.json'), null)
  assert.equal(safeCacheKeyFromHref('http://host/page/'), null)
  assert.equal(safeCacheKeyFromHref(''), null)
  assert.equal(safeCacheKeyFromHref(undefined), null)
  for (const value of ['/a/../b', 'x/./y', '//', 'a\\b\\c']) {
    const stem = safeCacheKeyFromHref(value)
    if (stem === null) continue
    assert.doesNotMatch(stem, /[./\\]/, value)
  }
})

test('prompt names keep non-Latin text but lose every path separator', () => {
  assert.equal(safePromptName('猫娘'), '猫娘')
  assert.equal(safePromptName('  我的设定  '), '我的设定')
  assert.equal(safePromptName('API默认'), 'API默认')
  for (const value of ['../../config/qsign', 'a/b', 'a\\b', 'C:name', '.hidden', '', '   ',
    'x'.repeat(65), 'line\nbreak', 'tab\tname', undefined, null, 42]) {
    assert.equal(safePromptName(value as unknown), null, JSON.stringify(value))
  }
})

test('proxy paths stay on the reported host and query values are encoded, not concatenated', () => {
  assert.equal(safeProxyPath('api/config/get'), 'api/config/get')
  assert.equal(safeProxyPath('api/plugin?name=a'), 'api/plugin?name=a')
  for (const value of ['/api/config', '../api', 'a/../b', 'http://evil.invalid/x',
    'evil.invalid@host/x', 'api/config#frag', 'api config', 'api\\config',
    'a/./b', '', 'x'.repeat(513), undefined, null, 7]) {
    assert.equal(safeProxyPath(value as unknown), null, JSON.stringify(value))
  }
  assert.equal(safeProxyQuery({}), '')
  assert.equal(safeProxyQuery({ name: 'a b&c=d' }), 'name=a+b%26c%3Dd')
  assert.equal(safeProxyQuery({ flag: true, miss: null, gone: undefined }), 'flag=true')
  assert.equal(safeProxyQuery({ 'bad key': '1' }), null)
  assert.equal(safeProxyQuery({ nested: { a: 1 } }), null)
  assert.equal(safeProxyQuery([{ a: 1 }]), null)
  assert.equal(safeProxyQuery(null), null)
  assert.equal(safeProxyQuery('name=a'), null)
})

test('the Guoba relay accepts only the endpoints and methods the panel calls', () => {
  assert.equal(safeGuobaRelayPath('api/config/data', 'GET'), 'api/config/data')
  assert.equal(safeGuobaRelayPath('api/config/data', 'POST'), 'api/config/data')
  assert.equal(safeGuobaRelayPath('api/home/data', 'GET'), 'api/home/data')
  assert.equal(safeGuobaRelayPath('api/plugin/list', 'GET'), 'api/plugin/list')

  // Read-only endpoints keep their method, and nothing outside the list passes
  // even when it is a perfectly contained relative path.
  assert.equal(safeGuobaRelayPath('api/home/data', 'POST'), null)
  assert.equal(safeGuobaRelayPath('api/plugin/list', 'POST'), null)
  for (const value of ['api/config/set', 'api/plugin/do', 'api/config/data/', 'API/config/data',
    'api/config/data?key=system.bot', '../api/config/data', 'constructor', '__proto__',
    'toString', '', undefined, null, 7]) {
    assert.equal(safeGuobaRelayPath(value as unknown, 'GET'), null, JSON.stringify(value))
  }
  for (const method of ['get', 'PUT', 'DELETE', '', undefined, null, 7, ['GET']]) {
    assert.equal(
      safeGuobaRelayPath('api/config/data', method as unknown), null, JSON.stringify(method))
  }
  assert.deepEqual(Object.keys(GUOBA_RELAY_ALLOWED_ENDPOINTS),
    ['api/config/data', 'api/home/data', 'api/plugin/list'])
})

test('the Guoba relay pins which configuration section a request may name', () => {
  for (const key of GUOBA_RELAY_ALLOWED_CONFIG_KEYS) {
    assert.equal(safeGuobaRelayPayload('api/config/data', { key }), true, key)
    assert.equal(safeGuobaRelayPayload('api/config/data', { key, data: { a: 1 } }), true, key)
  }
  // Any other section would hand back another plugin's configuration whole.
  for (const data of [{ key: 'system' }, { key: 'chatgpt-plugin' }, { key: 'system.bot.apiKey' },
    { key: '' }, { key: 7 }, { key: ['system.bot'] }, { data: { a: 1 } }, {}, [], null, undefined,
    'system.bot', 7]) {
    assert.equal(
      safeGuobaRelayPayload('api/config/data', data as unknown), false, JSON.stringify(data))
  }
  // `key` must be an own property, not something reached through the prototype.
  assert.equal(safeGuobaRelayPayload('api/config/data',
    Object.create({ key: 'system.bot' }) as unknown), false)

  // The two read-only endpoints take no parameters at all.
  for (const path of ['api/home/data', 'api/plugin/list']) {
    assert.equal(safeGuobaRelayPayload(path, undefined), true, path)
    assert.equal(safeGuobaRelayPayload(path, null), true, path)
    assert.equal(safeGuobaRelayPayload(path, { key: 'system.bot' }), false, path)
  }
  assert.equal(safeGuobaRelayPayload(7 as unknown, undefined), false)
})

test('session tokens and one-time codes come from a CSPRNG with the documented lifetime', () => {
  assert.equal(WEB_ONE_TIME_CODE_TTL_SECONDS, 60)
  const tokens = new Set<string>()
  for (let attempt = 0; attempt < 256; attempt++) {
    const token = webSessionToken()
    assert.equal(token.length, WEB_SESSION_TOKEN_LENGTH)
    assert.match(token, /^[0-9a-z]{32}$/)
    tokens.add(token)
  }
  assert.equal(tokens.size, 256)
  const codes = new Set<string>()
  for (let attempt = 0; attempt < 256; attempt++) {
    const code = webOneTimeCode()
    assert.equal(code.length, WEB_ONE_TIME_CODE_LENGTH)
    assert.match(code, /^[0-9a-z]{6}$/)
    codes.add(code)
  }
  // Uniform draws over 36^6 collide only by accident; a constant or a short
  // period would collapse this set.
  assert.ok(codes.size > 250, `distinct codes ${codes.size}`)
})

test('the one-time code gate admits one request per interval and rejects invalid clocks', () => {
  const gate = createOneTimeCodeGate(60_000)
  assert.equal(gate.allow(1_000), true)
  assert.equal(gate.allow(1_001), false)
  assert.equal(gate.allow(60_999), false)
  assert.equal(gate.allow(61_000), true)
  assert.equal(gate.allow(Number.NaN), false)
  assert.equal(Object.isFrozen(gate), true)
  assert.throws(() => createOneTimeCodeGate(-1), /interval/)
  assert.throws(() => createOneTimeCodeGate(Number.NaN), /interval/)
})
