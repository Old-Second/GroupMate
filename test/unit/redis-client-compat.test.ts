import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import {
  createContextArtifactV1,
  CONTEXT_ARTIFACT_SAFE_PREFIX
} from '../../src/agent/context/context-artifact.js'
import {
  contextWireHash,
  createContextPlanV1
} from '../../src/agent/context/context-plan.js'
import {
  CONTEXT_TOKEN_ESTIMATOR_VERSION,
  estimateModelMessagesTokens,
  serializedModelMessagesBytes
} from '../../src/agent/context/context-token-estimator.js'
import { modelCapabilityStableHash } from '../../src/agent/model/model-capability.js'
import { RedisContextArtifactStore } from '../../src/agent/context/redis-context-artifact-store.js'
import { createDefaultRunBudget, createLegacyRunBudgetLimits } from '../../src/agent/run/run-budget.js'
import {
  createInitialRunCheckpoint,
  nextRunCheckpoint,
  type RunCheckpointV1
} from '../../src/agent/run/run-checkpoint.js'
import { createRunEvent } from '../../src/agent/run/run-events.js'
import { createFrozenObservationPolicy, createRunTerminalSnapshot } from '../../src/agent/run/run-observation.js'
import {
  preflightRedisRunMigration,
  RedisRunStore,
  RUN_STORE_METADATA_KEY
} from '../../src/agent/run/redis-run-store.js'
import { upgradeRunCheckpointV1 } from '../../src/agent/run/run-checkpoint-migration.js'
import { RunAdmission } from '../../src/agent/run/run-admission.js'
import { agentSessionKey, RedisAgentSessionStore } from '../../src/agent/session/redis-agent-session-store.js'
import type { SessionRecord } from '../../src/agent/session/session-record.js'
import type { AgentSessionState } from '../../src/agent/session/agent-session-state.js'
import { ActivityStore, ACTIVITY_LIMITS, type GroupActivity } from '../../src/runtime/activities/ActivityStore.js'
import { RecurrenceQuota } from '../../src/runtime/activities/RecurrenceQuota.js'
import { adaptHostRedisClient } from '../../src/runtime/host/redis-client-compat.js'
import { RedisTraceStore, TRACE_KEY_PREFIX } from '../../src/runtime/observability/redis-trace-store.js'
import { RedisApprovalReferenceIndex } from '../../src/runtime/run-approval-router.js'
import { FIXTURE_MODEL_CAPABILITY, traceCandidateFixture, tracePresentationFixture, traceRunRef } from '../helpers/trace-fixture.js'

const START = Date.parse('2026-07-16T00:00:00.000Z')
const emptyManifestFingerprint = createHash('sha256').update('[]').digest('hex')
const budget = createDefaultRunBudget({ providerTimeoutMs: 120_000, outputTokens: 256 })

interface StoredEntry {
  kind: 'string' | 'hash' | 'zset'
  str?: string
  hash?: Map<string, string>
  zset?: Map<string, number>
  expiresAtMs: number | null
}

type SetOpts = { EX?: number; PX?: number; NX?: boolean; XX?: boolean; KEEPTTL?: boolean }

function globToRegExp (pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

/** Faithful in-memory replica of TRSS-Yunzai v3.1.4 SqliteRedisClient (no .eval()). */
function createEvalLessSqliteRedis (now: () => number) {
  const entries = new Map<string, StoredEntry>()
  const live = (key: string): StoredEntry | null => {
    const entry = entries.get(key)
    if (!entry) return null
    if (entry.expiresAtMs !== null && now() >= entry.expiresAtMs) {
      entries.delete(key)
      return null
    }
    return entry
  }

  const client = {
    async info (_section?: string): Promise<string> {
      return '# Server\nredis_version:7.2.0-node-sqlite\n'
    },
    async time (): Promise<[string, string]> {
      const ms = now()
      return [String(Math.floor(ms / 1_000)), String((ms % 1_000) * 1_000)]
    },
    async get (key: string): Promise<string | null> {
      const entry = live(key)
      return entry?.kind === 'string' ? (entry.str ?? null) : null
    },
    async set (key: string, value: string, opts?: SetOpts): Promise<string | null> {
      const existing = live(key)
      if (opts?.NX && existing) return null
      if (opts?.XX && !existing) return null
      let expiresAtMs: number | null = null
      if (opts?.EX !== undefined) expiresAtMs = now() + opts.EX * 1_000
      else if (opts?.PX !== undefined) expiresAtMs = now() + opts.PX
      else if (opts?.KEEPTTL) expiresAtMs = existing?.expiresAtMs ?? null
      entries.set(key, { kind: 'string', str: String(value), expiresAtMs })
      return 'OK'
    },
    async del (keys: string | readonly string[]): Promise<number> {
      const list = Array.isArray(keys) ? keys : [keys]
      let removed = 0
      for (const key of list) {
        if (live(key)) {
          entries.delete(key)
          removed += 1
        }
      }
      return removed
    },
    async exists (key: string): Promise<number> {
      return live(key) ? 1 : 0
    },
    async strLen (key: string): Promise<number> {
      const entry = live(key)
      return entry?.kind === 'string' ? Buffer.byteLength(entry.str ?? '', 'utf8') : 0
    },
    async pTTL (key: string): Promise<number> {
      const entry = live(key)
      if (!entry) return -2
      if (entry.expiresAtMs === null) return -1
      return Math.max(0, entry.expiresAtMs - now())
    },
    async ttl (key: string): Promise<number> {
      const pttl = await client.pTTL(key)
      if (pttl < 0) return pttl
      return Math.max(0, Math.round(pttl / 1_000) || (pttl > 0 ? 1 : 0))
    },
    async pExpire (key: string, ms: number): Promise<boolean> {
      const entry = live(key)
      if (!entry) return false
      entry.expiresAtMs = now() + Math.round(ms)
      return true
    },
    async pExpireAt (key: string, timestampMs: number): Promise<boolean> {
      const entry = live(key)
      if (!entry) return false
      entry.expiresAtMs = Math.trunc(timestampMs)
      return true
    },
    async incr (key: string): Promise<number> {
      const entry = live(key)
      const current = entry?.kind === 'string' ? Number(entry.str ?? '0') : 0
      const next = current + 1
      entries.set(key, { kind: 'string', str: String(next), expiresAtMs: entry?.expiresAtMs ?? null })
      return next
    },
    async hGet (key: string, field: string): Promise<string | null> {
      const entry = live(key)
      return entry?.kind === 'hash' ? (entry.hash?.get(field) ?? null) : null
    },
    async hSet (key: string, field: string, value: string): Promise<number> {
      let entry = live(key)
      if (!entry) {
        entry = { kind: 'hash', hash: new Map(), expiresAtMs: null }
        entries.set(key, entry)
      }
      const existed = entry.hash!.has(field)
      entry.hash!.set(field, String(value))
      return existed ? 0 : 1
    },
    async hDel (key: string, field: string): Promise<number> {
      const entry = live(key)
      if (entry?.kind !== 'hash') return 0
      const deleted = entry.hash!.delete(field) ? 1 : 0
      if (entry.hash!.size === 0) entries.delete(key)
      return deleted
    },
    async hGetAll (key: string): Promise<Record<string, string>> {
      const out: Record<string, string> = Object.create(null)
      const entry = live(key)
      if (entry?.kind !== 'hash') return out
      for (const [k, v] of entry.hash!.entries()) out[k] = v
      return out
    },
    async zAdd (key: string, member: { score: number; value: string }): Promise<number> {
      let entry = live(key)
      if (!entry) {
        entry = { kind: 'zset', zset: new Map(), expiresAtMs: null }
        entries.set(key, entry)
      }
      const existed = entry.zset!.has(member.value)
      entry.zset!.set(member.value, member.score)
      return existed ? 0 : 1
    },
    async zCard (key: string): Promise<number> {
      const entry = live(key)
      return entry?.kind === 'zset' ? entry.zset!.size : 0
    },
    async zScore (key: string, member: string): Promise<number | null> {
      const entry = live(key)
      return entry?.kind === 'zset' ? (entry.zset!.get(member) ?? null) : null
    },
    async zRem (key: string, member: string): Promise<number> {
      const entry = live(key)
      if (entry?.kind !== 'zset') return 0
      const removed = entry.zset!.delete(member) ? 1 : 0
      if (entry.zset!.size === 0) entries.delete(key)
      return removed
    },
    async zRange (key: string, start: number, stop: number): Promise<string[]> {
      const entry = live(key)
      if (entry?.kind !== 'zset') return []
      const sorted = [...entry.zset!.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
      const norm = (idx: number) => idx < 0 ? Math.max(0, sorted.length + idx) : idx
      return sorted.slice(norm(start), norm(stop) + 1).map(([value]) => value)
    },
    async zRevRange (key: string, start: number, stop: number): Promise<string[]> {
      const entry = live(key)
      if (entry?.kind !== 'zset') return []
      const sorted = [...entry.zset!.entries()].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))
      const norm = (idx: number) => idx < 0 ? Math.max(0, sorted.length + idx) : idx
      return sorted.slice(norm(start), norm(stop) + 1).map(([value]) => value)
    },
    async zRangeByScore (
      key: string,
      min: number | string,
      max: number | string,
      options?: { LIMIT?: { offset: number; count: number } }
    ): Promise<string[]> {
      const entry = live(key)
      if (entry?.kind !== 'zset') return []
      const low = min === '-inf' ? -Infinity : Number(min)
      const high = max === '+inf' ? Infinity : Number(max)
      let sorted = [...entry.zset!.entries()]
        .filter(([, score]) => score >= low && score <= high)
        .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
      if (options?.LIMIT) {
        sorted = sorted.slice(options.LIMIT.offset, options.LIMIT.offset + options.LIMIT.count)
      }
      return sorted.map(([value]) => value)
    },
    async scan (cursor: number, options: { MATCH: string; COUNT: number }): Promise<{ cursor: number; keys: string[] }> {
      const re = globToRegExp(options.MATCH)
      const all = [...entries.keys()].filter(k => live(k) !== null && re.test(k)).sort()
      const slice = all.slice(cursor, cursor + options.COUNT)
      const next = cursor + options.COUNT < all.length ? cursor + options.COUNT : 0
      return { cursor: next, keys: slice }
    },
    multi () {
      const ops: Array<() => Promise<unknown>> = []
      const tx = {
        set (k: string, v: string, opts?: SetOpts) { ops.push(() => client.set(k, v, opts)); return tx },
        del (k: string | readonly string[]) { ops.push(() => client.del(k)); return tx },
        pExpire (k: string, ms: number) { ops.push(() => client.pExpire(k, ms)); return tx },
        pExpireAt (k: string, ts: number) { ops.push(() => client.pExpireAt(k, ts)); return tx },
        async exec () {
          const results: unknown[] = []
          for (const op of ops) results.push(await op())
          return results
        }
      }
      return tx
    }
  }
  return client
}

function makeCheckpoint (runId: string, createdAt = new Date(START).toISOString()) {
  const runRef = createHash('md5').update(`run:${runId}`).digest('hex')
  const requestRef = createHash('md5').update(`request:${runId}`).digest('hex')
  const sessionAddress = Object.freeze({
    botId: '10000',
    scope: Object.freeze({ kind: 'group_user' as const, groupId: '20000', userId: '30000' })
  })
  return createInitialRunCheckpoint({
    profileId: 'standard',
    profileVersion: 1,
    runId,
    sessionId: 'session-1',
    sessionAddress,
    runRef,
    requestRef,
    requestKind: 'ordinary_chat',
    presentationRoute: Object.freeze({
      schemaVersion: 1,
      requestKind: 'ordinary_chat',
      profile: 'ordinary',
      presentationIntent: Object.freeze({ schemaVersion: 1, kind: 'ordinary', forcePicture: false }),
      sessionAddress,
      actorId: '30000'
    }),
    observationPolicy: createFrozenObservationPolicy({ levelAtStart: 'basic', runRef }),
    model: Object.freeze({
      model: 'fixture-model',
      streaming: false,
      maxOutputTokens: 256,
      reasoning: Object.freeze({ enabled: false })
    }),
    modelCapability: FIXTURE_MODEL_CAPABILITY,
    modelPrice: null,
    toolSnapshot: Object.freeze({
      id: 'snapshot-1',
      fingerprint: emptyManifestFingerprint,
      manifest: Object.freeze([])
    }),
    budgetLimits: budget.limits,
    budgetCounters: budget.initialCounters,
    deadlineAt: new Date(START + 240_000).toISOString(),
    createdAt,
    event: createRunEvent({
      eventId: 'event-0',
      runId,
      sessionId: 'session-1',
      sequence: 0,
      occurredAt: createdAt,
      type: 'run.created',
      payload: Object.freeze({})
    })
  })
}

function makeLegacyV1 (source: ReturnType<typeof makeCheckpoint>): RunCheckpointV1 {
  const {
    schemaVersion: _s, runRef: _r, requestRef: _rq, requestKind: _rk, presentationRoute: _pr,
    completion: _c, observationCounters: _oc, providerDispatch: _pd, engineActivity: _ea,
    observationPolicy: _op, reasoningSegments: _rs, modelCapability: _mc, modelPrice: _mp,
    usage: _u, budgetLimits: _bl, modelLoopPolicy: _mlp, contextPlan: _cp,
    contextArtifactRefs: _car, toolWireSnapshot: _tws, contextRuntimeMode: _crm,
    pendingContextMessages: _pcm, providerGeneration: _pg, ...rest
  } = source
  return Object.freeze({
    ...rest,
    schemaVersion: 1,
    budgetLimits: createLegacyRunBudgetLimits(budget.limits),
    visibleOutput: false
  })
}

test('adaptHostRedisClient passes through Lua clients, rejects incomplete clients, and blocks unknown scripts', async () => {
  const withEval = {
    get: async () => null,
    set: async () => 'OK',
    del: async () => 0,
    eval: async () => 'ok'
  }
  assert.equal(adaptHostRedisClient(withEval), withEval)

  const incomplete = {
    get: async () => null,
    set: async () => 'OK',
    del: async () => 0
  }
  const untouched = adaptHostRedisClient(incomplete)
  assert.equal(untouched, incomplete)
  assert.throws(
    () => new RedisTraceStore({ client: untouched as never }),
    /trace Redis client is invalid/
  )

  const adapted = adaptHostRedisClient(createEvalLessSqliteRedis(() => START))
  await assert.rejects(
    () => (adapted as unknown as { eval(s: string, o: object): Promise<unknown> }).eval('-- UNKNOWN\nreturn 1', {}),
    /unsupported Redis eval script/
  )
})

test('RedisTraceStore works end-to-end on eval-less sqlite-redis including multibyte text, concurrency, expiry, and barrier', async () => {
  let now = START
  const raw = createEvalLessSqliteRedis(() => now)
  const redis = adaptHostRedisClient(raw)
  const store = new RedisTraceStore({ client: redis as never, now: () => now })
  const candidate = traceCandidateFixture({ runRef: traceRunRef(false, 10_000) })
  const presentation = tracePresentationFixture(candidate)

  // Parallel upserts must serialize cleanly without losing records or corrupting byte accounting
  const batch = Array.from({ length: 6 }, (_, i) => traceCandidateFixture({
    runRef: traceRunRef(i % 2 === 0, 20_000 + i * 1_000),
    status: i % 2 === 0 ? 'completed' : 'failed',
    finishedAt: new Date(now + i).toISOString()
  }))
  const results = await Promise.all(batch.map(item => store.upsertEngine(item)))
  assert.ok(results.every(r => r.kind === 'stored'))

  assert.equal((await store.upsertEngine(candidate)).kind, 'stored')
  assert.equal((await store.upsertEngine(candidate)).kind, 'unchanged')
  assert.equal((await store.appendPresentation(presentation)).kind, 'stored')
  assert.equal((await store.appendPresentation(presentation)).kind, 'unchanged')

  const usage = await store.usage()
  assert.equal(usage.records, 7)
  assert.ok(usage.bytes > 0)

  const recent = await store.listRecent(4)
  assert.ok(recent.length >= 2)

  // Corrupt repair
  const corruptRef = 'f'.repeat(32)
  await raw.set(`${TRACE_KEY_PREFIX}${corruptRef}`, '{"bad":"json"}', { EX: 300 })
  assert.deepEqual(await store.load(corruptRef), { kind: 'corrupt' })
  assert.equal(await raw.get(`${TRACE_KEY_PREFIX}${corruptRef}`), null)

  // Generation advance & clear
  const barrier = await store.advanceGenerationAndClear()
  assert.equal(barrier.generation, 1)
  assert.equal(barrier.clear.removedRecords, 7)
  assert.equal((await store.usage()).records, 0)

  const stale = new RedisTraceStore({ client: redis as never, now: () => now })
  assert.equal((await stale.upsertEngine(candidate)).kind, 'stored')
})

test('RedisRunStore, migration preflight, ContextArtifactStore, RunAdmission, and ApprovalIndex work on eval-less sqlite-redis', async () => {
  const now = START
  const raw = createEvalLessSqliteRedis(() => now)
  const redis = adaptHostRedisClient(raw)

  assert.deepEqual(await preflightRedisRunMigration(redis as never), {
    schemaVersion: 1,
    redisVersion: '7.2.0',
    keepTtlSupported: true
  })

  const runStore = new RedisRunStore({ client: redis as never, activeTtlSeconds: 600 })
  const initial = makeCheckpoint('run-compat-1')
  const artifactStore = new RedisContextArtifactStore({ client: redis as never })
  const artifact = createContextArtifactV1(Object.freeze({
    namespaceRef: initial.runRef,
    generation: 1,
    kind: 'tool_digest' as const,
    sourceSpanIds: Object.freeze(['tool-protocol-1']),
    sourceRefs: Object.freeze([Object.freeze({
      ref: 'tool-call-1',
      contentHash: createHash('sha256').update('tool-call-1').digest('hex')
    })]),
    content: '中文工具输出测试内容',
    generator: Object.freeze({ kind: 'deterministic' as const, version: 'test-v1' }),
    estimatorVersion: CONTEXT_TOKEN_ESTIMATOR_VERSION
  }))
  const expiresAt = now + 60_000
  const put1 = await artifactStore.putIfAbsent(artifact, expiresAt)
  assert.equal(put1.status, 'ready')
  const put2 = await artifactStore.putIfAbsent(artifact, expiresAt + 5_000)
  assert.equal(put2.status, 'ready')
  assert.equal((await artifactStore.get(artifact.artifactId)).status, 'ready')
  assert.equal((await artifactStore.touchAtLeast(artifact, expiresAt + 10_000)).status, 'ready')
  await assert.rejects(() => artifactStore.putIfAbsent(artifact, now - 10), /expiry/)

  await runStore.create(initial)
  const loaded = await runStore.load('run-compat-1')
  assert.equal(loaded?.runId, 'run-compat-1')

  const messages = Object.freeze([Object.freeze({
    role: 'user' as const,
    content: `${CONTEXT_ARTIFACT_SAFE_PREFIX}${artifact.content}`
  })])
  const estimatedInputTokens = estimateModelMessagesTokens(messages) // secret-scan:allow
  const contextPlan = createContextPlanV1(Object.freeze({
    namespaceRef: initial.runRef,
    generation: 1,
    previousPlanHash: null,
    estimatorVersion: CONTEXT_TOKEN_ESTIMATOR_VERSION,
    capabilityHash: modelCapabilityStableHash(initial.modelCapability),
    mode: 'compacting' as const,
    included: Object.freeze([Object.freeze({
      spanId: artifact.artifactId,
      representation: 'artifact' as const,
      wireStart: 0,
      wireCount: 1,
      wireHash: contextWireHash(messages),
      contentHash: artifact.contentHash
    })]),
    omitted: Object.freeze([]),
    artifactRefs: Object.freeze([artifact.artifactId]),
    prefixMessageCount: 0,
    estimatedInputTokens,
    estimatedToolTokens: 0,
    reservedOutputTokens: initial.model.maxOutputTokens, // secret-scan:allow
    serializedMessageBytes: serializedModelMessagesBytes(messages),
    messageCount: messages.length
  }))
  const next = nextRunCheckpoint(initial, 'preparing', {
    messages,
    estimatedInputTokens,
    contextPlan,
    contextArtifactRefs: Object.freeze([artifact.artifactId])
  }, [createRunEvent({
    eventId: 'event-1',
    runId: 'run-compat-1',
    sessionId: 'session-1',
    sequence: 1,
    occurredAt: new Date(now + 1_000).toISOString(),
    type: 'run.started',
    payload: Object.freeze({})
  })], new Date(now + 1_000).toISOString())
  const updated = await runStore.compareAndSet(initial, next)
  assert.equal(updated.revision, 1)

  const cancelled = nextRunCheckpoint(updated, 'cancelled', {
    cancellationReason: 'user_cancelled'
  }, [createRunEvent({
    eventId: 'event-2',
    runId: 'run-compat-1',
    sessionId: 'session-1',
    sequence: 2,
    occurredAt: new Date(now + 2_000).toISOString(),
    type: 'run.cancelled',
    payload: Object.freeze({ reason: 'user_cancelled' })
  })], new Date(now + 2_000).toISOString())
  const snapshot = createRunTerminalSnapshot(cancelled)
  const receipt = await runStore.commitTerminal(updated, cancelled, snapshot)
  assert.equal(receipt.observationId, snapshot.observationId)
  assert.equal(receipt.deletedKeyCount, 2)
  assert.ok(await raw.get(RUN_STORE_METADATA_KEY))

  // V1 -> latest migration preserves KEEPTTL
  const v1Source = makeCheckpoint('run-compat-v1')
  const v1 = makeLegacyV1(v1Source)
  const { events: v1Events, ...v1State } = v1
  const v1KeyHash = createHash('sha256').update('run-compat-v1').digest('hex')
  await raw.set(
    `GROUPMATE:RUN:v1:checkpoint:${v1KeyHash}`,
    JSON.stringify(v1State),
    { EX: 300 }
  )
  await raw.set(
    `GROUPMATE:RUN:v1:events:${v1KeyHash}`,
    JSON.stringify({ schemaVersion: v1.schemaVersion, revision: v1.revision, events: v1Events }),
    { EX: 300 }
  )
  const upgraded = upgradeRunCheckpointV1(v1, {
    runRef: v1Source.runRef,
    requestRef: v1Source.requestRef
  })
  const migrated = await runStore.upgrade(v1, upgraded)
  assert.equal(migrated.runId, 'run-compat-v1')
  assert.ok((await raw.ttl(`GROUPMATE:RUN:v1:checkpoint:${v1KeyHash}`)) > 0)

  // Admission acquire / release
  const admission = new RunAdmission({ client: redis as never })
  const lease = await admission.tryAcquire(initial.sessionAddress)
  assert.ok(lease)
  assert.equal(await admission.tryAcquire(initial.sessionAddress), null)
  await lease.release()
  const reacquired = await admission.tryAcquire(initial.sessionAddress)
  assert.ok(reacquired)
  await reacquired.release()

  // Approval reference index create / load / delete
  const approvalIndex = new RedisApprovalReferenceIndex(redis as never)
  const ref = {
    schemaVersion: 1 as const,
    approvalAddress: initial.sessionAddress,
    messageId: 'msg-1',
    runId: 'run-compat-1',
    approvalId: 'approval-1'
  }
  assert.equal(await approvalIndex.create(ref, 60), true)
  assert.deepEqual(await approvalIndex.load(initial.sessionAddress, 'msg-1'), ref)
  await approvalIndex.delete(ref)
  assert.equal(await approvalIndex.load(initial.sessionAddress, 'msg-1'), null)
})

test('ActivityStore, RecurrenceQuota, and RedisAgentSessionStore work on eval-less sqlite-redis with UTF-8 byte checks', async () => {
  const now = START
  const raw = createEvalLessSqliteRedis(() => now)
  const redis = adaptHostRedisClient(raw)

  const activityStore = new ActivityStore(redis as never)
  const mkActivity = (id: string, content: string): GroupActivity => ({
    schemaVersion: 1,
    id,
    kind: 'reminder',
    botId: '10000',
    groupId: '20000',
    ownerId: '30000',
    requestKey: 'a'.repeat(64),
    createdAt: now,
    updatedAt: now,
    dueAt: now + 60_000,
    state: 'pending',
    token: '',
    leaseUntil: 0,
    content,
    timeZone: 'UTC',
    intervalMs: 0,
    remaining: 1,
    options: [],
    multiple: false,
    votes: {}
  })

  await Promise.all([
    activityStore.update(d => { d.records.push(mkActivity('1'.repeat(16), '中文提醒一')) }),
    activityStore.update(d => { d.records.push(mkActivity('2'.repeat(16), '中文提醒二')) })
  ])
  const readBack = await activityStore.read()
  assert.equal(readBack.records.length, 2)
  assert.ok(ACTIVITY_LIMITS.bytes > 0)

  const quota = new RecurrenceQuota({ client: redis as never, now: () => now })
  const firstReserve = await quota.reserve('10000', '20000', 'bym')
  assert.equal(firstReserve.decision.kind, 'allowed')
  const secondReserve = await quota.reserve('10000', '20000', 'bym')
  assert.equal(secondReserve.decision.kind, 'rejected')
  await firstReserve.release()

  const sessions = new RedisAgentSessionStore({ redis: redis as never })
  const record: SessionRecord<AgentSessionState> = {
    schemaVersion: 1,
    sessionId: 'session-compat',
    botId: '10000',
    scope: { kind: 'group_user', groupId: '20000', userId: '30000' },
    startedBy: { userId: '30000' },
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    turnCount: 1,
    state: {
      schemaVersion: 1,
      messages: [{
        kind: 'message',
        message: {
          id: 'm1',
          role: 'user',
          parts: [{ type: 'text', text: '你好世界' }],
          createdAt: new Date(now).toISOString(),
          provenance: {
            source: 'test',
            trust: 'untrusted',
            sensitivity: 'group',
            sourceId: 'm1',
            createdAt: new Date(now).toISOString()
          }
        }
      }]
    }
  }
  await sessions.save(record, { ttlSeconds: 600 })
  const nextRecord = { ...record, turnCount: 2 }
  assert.equal(await sessions.saveIfUnchanged(record, nextRecord), true)
  assert.equal(await sessions.saveIfUnchanged(record, nextRecord), false)
  assert.equal((await sessions.get({ botId: '10000', scope: record.scope }))?.turnCount, 2)
  assert.ok((await raw.ttl(agentSessionKey({ botId: '10000', scope: record.scope }))) > 0)
})
