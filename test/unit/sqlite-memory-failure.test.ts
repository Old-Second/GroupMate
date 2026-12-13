import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sqliteFailure, sqliteLowByteFailure } from '../../src/agent/memory/sqlite-memory-failure.js'
import { classifySqliteMemoryErrcodeV1 } from '../../src/agent/memory/sqlite-memory-repository.js'

const storage = { status: 'unavailable', category: 'storage', retryable: false }
const busy = { status: 'unavailable', category: 'busy', retryable: true }
const io = { status: 'unavailable', category: 'io', retryable: true }
const corrupt = { status: 'corrupt', category: 'canonical_data' }

test('SQLite failures never inspect inherited, accessor, coerced or proxied diagnostics', () => {
  let called = 0
  const trap = (): never => { called++; throw new Error('accessed') }
  const revoked = Proxy.revocable({ errcode: 5 }, {})
  revoked.revoke()
  for (const error of [
    null, undefined, 5, '5', Object.assign(() => 1, { errcode: 5 }),
    Object.create({ errcode: 5 }), Object.defineProperty({}, 'errcode', { get: trap }),
    new Proxy({ errcode: 5 }, { get: trap, getOwnPropertyDescriptor: trap }), revoked.proxy,
    ...['5', 5n, 5.5, NaN, Infinity, { valueOf: trap }, 2 ** 53 + 6].map(errcode => ({ errcode }))
  ]) {
    assert.deepEqual(sqliteFailure(error), storage)
    assert.deepEqual(sqliteLowByteFailure(error), storage)
  }
  assert.equal(called, 0)
})

test('SQLite failure ports keep their own range checks, closed categories and retry semantics', () => {
  for (const [code, expected] of [
    [0, storage], [5, busy], [6, busy], [10, io], [11, corrupt], [26, corrupt], [19, storage],
    [0x105, busy], [0x206, busy], [0xc0a, io], [0x10b, corrupt], [0x21a, corrupt],
    [0x7fffff05, busy], [0x7fffffff, storage], [0x80000005, busy], [-251, busy],
    [-246, io], [0x8000000b, corrupt], [Number.MAX_SAFE_INTEGER, storage]
  ] as const) {
    const error = Object.defineProperty(new Error('diagnostic'), 'errcode', { value: code })
    const checked = code < 0 || code > 0x7fffffff ? storage : expected
    const read = sqliteFailure(error)
    const write = sqliteLowByteFailure(error)
    assert.deepEqual(read, checked)
    assert.deepEqual(classifySqliteMemoryErrcodeV1(code), checked)
    assert.deepEqual(write, expected)
    assert.equal(Object.isFrozen(read) && Object.isFrozen(write), true)
  }
  assert.deepEqual(classifySqliteMemoryErrcodeV1(null), storage)
  assert.deepEqual(classifySqliteMemoryErrcodeV1(5.5), storage)
})
