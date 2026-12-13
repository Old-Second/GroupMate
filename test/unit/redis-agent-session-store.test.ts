import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SessionAddress } from '../../src/agent/contracts/identity.js'
import { canonicalSessionKey, legacySessionKey } from '../../src/agent/session/conversation-scope.js'
import { agentSessionCodec } from '../../src/agent/session/agent-session-codec.js'
import {
  AGENT_SESSION_NAMESPACE,
  RedisAgentSessionStore,
  agentSessionKey
} from '../../src/agent/session/redis-agent-session-store.js'
import { legacySessionCodec } from '../../src/agent/session/legacy-session-codec.js'
import type { SessionRecord } from '../../src/agent/session/session-record.js'
import { MAX_AGENT_SESSION_BYTES, type AgentSessionState } from '../../src/agent/session/agent-session-state.js'
import { FakeRedis } from '../helpers/fake-redis.js'

const timestamp = '2026-07-14T01:00:00.000Z'
const address: SessionAddress = Object.freeze({
  botId: 'bot-1',
  scope: Object.freeze({ kind: 'group_user', groupId: 'group-1', userId: 'actor-1' })
})

function v2Record (text = 'canonical v2'): SessionRecord<AgentSessionState> {
  return {
    schemaVersion: 1,
    sessionId: 'session-v2',
    botId: address.botId,
    scope: address.scope,
    startedBy: { userId: 'actor-1' },
    createdAt: timestamp,
    updatedAt: timestamp,
    turnCount: 1,
    state: {
      schemaVersion: 1,
      messages: [{
        kind: 'message',
        message: {
          id: 'message-v2', role: 'user', parts: [{ type: 'text', text }],
          createdAt: timestamp,
          provenance: {
            source: 'test', trust: 'untrusted', sensitivity: 'group',
            sourceId: 'message-v2', createdAt: timestamp
          }
        }
      }]
    }
  }
}

function v1Record () {
  return {
    schemaVersion: 1 as const,
    sessionId: 'session-v1',
    botId: address.botId,
    scope: address.scope,
    startedBy: { userId: 'actor-1' },
    createdAt: timestamp,
    updatedAt: timestamp,
    turnCount: 1,
    state: { messages: [{ role: 'user', content: 'legacy v1' }] }
  }
}

test('conditional append preserves deleted, expired and concurrently changed summary sources', async () => {
  let now = Date.parse(timestamp)
  const redis = new FakeRedis(() => now)
  const store = new RedisAgentSessionStore({ redis })
  const original = v2Record()
  const next = { ...original, turnCount: 2, state: v2Record('new terminal').state }
  await store.save(original)
  assert.equal(await store.saveIfUnchanged(original, next, { ttlSeconds: 10 }), true)
  assert.equal((await store.get(address))?.turnCount, 2)
  assert.equal(await store.saveIfUnchanged(original, next), false)
  assert.equal((await store.get(address))?.turnCount, 2)
  await store.delete(address)
  assert.equal(await store.saveIfUnchanged(original, next), false)
  assert.equal(await store.get(address), null)
  await store.save(original, { ttlSeconds: 1 })
  now += 1001
  assert.equal(await store.saveIfUnchanged(original, next), false)
  assert.equal(await store.get(address), null)
})

test('v2 session wins without rewriting the preserved v1 source', async () => {
  const redis = new FakeRedis(() => Date.parse(timestamp))
  await redis.set(agentSessionKey(address), agentSessionCodec.encode(v2Record()))
  await redis.set(canonicalSessionKey(address), legacySessionCodec.encode(v1Record()))
  const store = new RedisAgentSessionStore({ redis, now: () => new Date(timestamp) })

  const loaded = await store.get(address)
  assert.equal(loaded?.sessionId, 'session-v2')
  assert.notEqual(await redis.get(canonicalSessionKey(address)), null)
})

test('v1 and raw legacy sessions project copy-on-read into v2 without deletion', async () => {
  for (const source of ['v1', 'legacy'] as const) {
    const redis = new FakeRedis(() => Date.parse(timestamp))
    const sourceKey = source === 'v1' ? canonicalSessionKey(address) : legacySessionKey(address.scope)
    const sourceRaw = source === 'v1'
      ? legacySessionCodec.encode(v1Record())
      : JSON.stringify({
          sender: { user_id: 'actor-1' }, ctime: timestamp, utime: timestamp,
          num: 1, messages: [{ role: 'user', content: `legacy ${source}` }]
        })
    await redis.set(sourceKey, sourceRaw, { EX: 600 })
    const store = new RedisAgentSessionStore({
      redis,
      now: () => new Date(timestamp),
      generateId: () => `migrated-${source}`
    })

    const loaded = await store.get(address)
    assert.equal(loaded?.state.migratedFrom?.kind, 'legacy')
    assert.notEqual(await redis.get(sourceKey), null)
    assert.notEqual(await redis.get(agentSessionKey(address)), null)
    assert.ok((await redis.ttl(agentSessionKey(address))) > 0)
  }
})

test('projection failure writes a fresh v2 session and emits only fixed metadata', async () => {
  const redis = new FakeRedis(() => Date.parse(timestamp))
  await redis.set(canonicalSessionKey(address), JSON.stringify({ privateValue: 'do-not-log' }))
  const events: unknown[] = []
  const store = new RedisAgentSessionStore({
    redis,
    now: () => new Date(timestamp),
    generateId: () => 'fresh-session',
    onProjectionFailure: event => events.push(event)
  })

  const loaded = await store.get(address)
  assert.equal(loaded?.sessionId, 'fresh-session')
  assert.deepEqual(loaded?.state.messages, [])
  assert.notEqual(await redis.get(canonicalSessionKey(address)), null)
  assert.notEqual(await redis.get(agentSessionKey(address)), null)
  assert.match(agentSessionKey(address), new RegExp(`^${AGENT_SESSION_NAMESPACE}`))
  assert.doesNotMatch(JSON.stringify(events), /do-not-log|actor-1|group-1|bot-1/)
})

test('a session lasts until the explicitly selected expiry and a default save does not impose one', async () => {
  let now = Date.parse(timestamp)
  const redis = new FakeRedis(() => now)
  const key = agentSessionKey(address)
  const store = new RedisAgentSessionStore({ redis })
  await store.save(v2Record())
  assert.equal(await redis.ttl(key), -1)
  now += 365 * 24 * 60 * 60 * 1_000
  assert.deepEqual(await new RedisAgentSessionStore({ redis }).get(address), v2Record())
  await store.save(v2Record(), { ttlSeconds: 10 })
  assert.equal(await redis.ttl(key), 10)
  now += 9_999
  assert.ok(await store.get(address))
  now += 1
  assert.equal(await store.get(address), null)
  assert.equal(await redis.ttl(key), -2)
})

test('the serialized session byte limit includes its envelope and rejected saves preserve the previous TTL', async () => {
  const redis = new FakeRedis(() => Date.parse(timestamp))
  const store = new RedisAgentSessionStore({ redis })
  const key = agentSessionKey(address)
  const overhead = Buffer.byteLength(agentSessionCodec.encode(v2Record('x'))) - 1
  const at = (delta: number) => v2Record('x'.repeat(MAX_AGENT_SESSION_BYTES - overhead + delta))
  for (const delta of [-1, 0]) {
    await store.save(at(delta), { ttlSeconds: 90 })
    const raw = await redis.get(key)
    assert.ok(raw)
    assert.equal(Buffer.byteLength(raw), MAX_AGENT_SESSION_BYTES + delta)
  }
  const preserved = await redis.get(key)
  await assert.rejects(store.save(at(1)), { code: 'storage_invalid_data', stage: 'agent.session.save' })
  assert.equal((await redis.get(key)) === preserved, true)
  assert.equal(await redis.ttl(key), 90)
  assert.equal((await store.get(address))?.sessionId, 'session-v2')
})
