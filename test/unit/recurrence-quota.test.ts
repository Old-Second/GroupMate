import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  RecurrenceQuota,
  RECURRENCE_QUOTA_KEY,
  RECURRENCE_QUOTA_LIMITS,
  type RecurrenceQuotaDecision
} from '../../src/runtime/activities/RecurrenceQuota.js'
import { ACTIVE_PARTICIPATION_LIMITS } from '../../src/agent/participation/ActiveParticipationPolicy.js'
import { runScheduledGreetings } from '../../src/runtime/ScheduledGreeting.js'
import { ProactiveCoordination } from '../../src/runtime/participation/ProactiveCoordination.js'

/** Single-key compare-and-set store with the same contract as the activity store's client. */
function fakeRedis () {
  let stored: string | null = null
  return {
    get: async (key: string): Promise<string | null> => key === RECURRENCE_QUOTA_KEY ? stored : null,
    eval: async (_script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown> => {
      if (options.keys[0] !== RECURRENCE_QUOTA_KEY) return 0
      if ((stored ?? '') !== options.arguments[0]) return 0
      if (Buffer.byteLength(options.arguments[1]) > RECURRENCE_QUOTA_LIMITS.bytes) return -1
      stored = options.arguments[1]
      return 1
    },
    value: (): string | null => stored
  }
}

async function charge (quota: RecurrenceQuota, botId: string, groupId: string, source: 'cron' | 'bym' = 'cron') {
  const claim = await quota.reserve(botId, groupId, source)
  await claim.release()
  return claim.decision
}

const outcome = (decision: RecurrenceQuotaDecision): string =>
  decision.kind === 'rejected' ? decision.reason : 'allowed'

test('the daily group window stops sending after its limit and releases a day later', async () => {
  let time = 1_700_000_000_000
  const client = fakeRedis()
  const quota = new RecurrenceQuota({ client, now: () => time, dailyPerGroup: () => 2 })
  assert.deepEqual(await charge(quota, '10000', '90000'),
    { kind: 'allowed', dailyUsed: 1, dailyLimit: 2, hourlyUsed: 1, hourlyLimit: 30 })
  time += 60_000
  assert.equal(outcome(await charge(quota, '10000', '90000')), 'allowed')
  time += 60_000
  assert.deepEqual(await charge(quota, '10000', '90000'),
    { kind: 'rejected', reason: 'daily_group', dailyUsed: 2, dailyLimit: 2, hourlyUsed: 2, hourlyLimit: 30 })
  // Another group in the same round is independent of the exhausted one.
  assert.equal(outcome(await charge(quota, '10000', '90001')), 'allowed')
  time += RECURRENCE_QUOTA_LIMITS.dayMs - 120_001
  assert.equal(outcome(await charge(quota, '10000', '90000')), 'daily_group')
  time += 1
  assert.equal(outcome(await charge(quota, '10000', '90000')), 'allowed')
})

test('the global hourly window is shared across groups and bots', async () => {
  let time = 1_700_000_000_000
  const client = fakeRedis()
  const quota = new RecurrenceQuota({ client, now: () => time, dailyPerGroup: () => 8, hourlyGlobal: () => 3 })
  for (let n = 0; n < 3; n++) {
    assert.equal(outcome(await charge(quota, String(10_000 + n), String(90_000 + n))), 'allowed')
  }
  const rejected = await charge(quota, '10009', '90009')
  assert.equal(outcome(rejected), 'hourly_global')
  assert.equal(rejected.hourlyUsed, 3)
  time += RECURRENCE_QUOTA_LIMITS.hourMs
  assert.equal(outcome(await charge(quota, '10009', '90009')), 'allowed')
})

test('a configured limit of zero stops the path entirely and out-of-range values fall back to the default', async () => {
  const client = fakeRedis()
  const off = new RecurrenceQuota({ client, now: () => 1_000, dailyPerGroup: () => 0 })
  assert.equal(outcome(await charge(off, '10000', '90000')), 'daily_group')
  assert.equal(client.value(), null)
  const clamped = new RecurrenceQuota({ client, now: () => 1_000, dailyPerGroup: () => 4_096 })
  assert.equal((await charge(clamped, '10000', '90000')).dailyLimit, RECURRENCE_QUOTA_LIMITS.maxDailyPerGroup)
  const invalid = new RecurrenceQuota({ client, now: () => 1_000, dailyPerGroup: () => 'two' })
  assert.equal((await charge(invalid, '10000', '90001')).dailyLimit, RECURRENCE_QUOTA_LIMITS.defaultDailyPerGroup)
})

test('counters survive a restart and a store failure fails closed', async () => {
  const time = 1_700_000_000_000
  const client = fakeRedis()
  const before = new RecurrenceQuota({ client, now: () => time, dailyPerGroup: () => 1 })
  assert.equal(outcome(await charge(before, '10000', '90000')), 'allowed')
  // A new process reads the same Redis document, so the daily allowance is not reissued.
  const after = new RecurrenceQuota({ client, now: () => time, dailyPerGroup: () => 1 })
  assert.equal(outcome(await charge(after, '10000', '90000')), 'daily_group')
  const unreadable = new RecurrenceQuota({
    client: { get: async () => { throw new Error('redis down') }, eval: async () => 1 },
    now: () => time
  })
  assert.equal(outcome(await charge(unreadable, '10000', '90002')), 'store_unavailable')
  const unwritable = new RecurrenceQuota({
    client: { get: async () => null, eval: async () => { throw new Error('redis down') } },
    now: () => time
  })
  assert.equal(outcome(await charge(unwritable, '10000', '90002')), 'store_unavailable')
  const contended = new RecurrenceQuota({ client: { get: async () => null, eval: async () => 0 }, now: () => time })
  assert.equal(outcome(await charge(contended, '10000', '90002')), 'conflict')
  const oversized = new RecurrenceQuota({ client: { get: async () => null, eval: async () => -1 }, now: () => time })
  assert.equal(outcome(await charge(oversized, '10000', '90002')), 'store_unavailable')
})

test('a rejected identity or a full scope table never charges and never allows', async () => {
  let time = 1_700_000_000_000
  const client = fakeRedis()
  const quota = new RecurrenceQuota({ client, now: () => time })
  for (const [botId, groupId] of [['', '90000'], ['10000', ''], ['bot', '90000'], ['10000', '9e4']]) {
    assert.equal(outcome(await charge(quota, botId, groupId)), 'identity')
  }
  assert.equal(client.value(), null)
  // Fill every scope inside one day while keeping the hourly window under its own bound.
  for (let n = 0; n < RECURRENCE_QUOTA_LIMITS.scopes; n++) {
    if (n > 0 && n % RECURRENCE_QUOTA_LIMITS.maxHourlyGlobal === 0) time += RECURRENCE_QUOTA_LIMITS.hourMs + 1
    assert.equal(outcome(await charge(quota, '10000', String(90_000 + n))), 'allowed')
  }
  assert.equal(outcome(await charge(quota, '10000', '99999')), 'scope_pressure')
  const document = JSON.parse(client.value()!)
  assert.equal(document.scopes.length, RECURRENCE_QUOTA_LIMITS.scopes)
  assert.equal(Buffer.byteLength(client.value()!) <= RECURRENCE_QUOTA_LIMITS.bytes, true)
})

test('a clock that moves backwards cannot un-prune a charged window', async () => {
  let time = 1_700_000_000_000
  const quota = new RecurrenceQuota({ client: fakeRedis(), now: () => time, dailyPerGroup: () => 1 })
  assert.equal(outcome(await charge(quota, '10000', '90000')), 'allowed')
  time -= RECURRENCE_QUOTA_LIMITS.dayMs * 2
  assert.equal(outcome(await charge(quota, '10000', '90000')), 'daily_group')
})

test('the greeting hourly bound matches the proactive candidate bound', () => {
  assert.equal(RECURRENCE_QUOTA_LIMITS.maxHourlyGlobal, ACTIVE_PARTICIPATION_LIMITS.globalPerHour)
  assert.equal(RECURRENCE_QUOTA_LIMITS.defaultHourlyGlobal, ACTIVE_PARTICIPATION_LIMITS.globalPerHour)
})

test('a cron round over quota performs no model call and no send', async () => {
  let time = 1_700_000_000_000
  const quota = new RecurrenceQuota({ client: fakeRedis(), now: () => time, dailyPerGroup: () => 2 })
  const coordination = new ProactiveCoordination(() => time)
  const generated: number[] = []
  const sent: number[] = []
  const bot = { uin: '10000', gl: new Map([[90_000, {}], [90_001, {}]]) }
  const ports = {
    groups: ['90000', '90001'],
    probability: 100,
    bots: [bot],
    random: () => 0,
    claim: async (_bot: Record<string, any>, groupId: number) => {
      const ticket = coordination.begin('10000', String(groupId), 'cron')
      if (ticket === null) return null
      const decision = await charge(quota, '10000', String(groupId))
      if (decision.kind !== 'allowed') { await ticket.finish(false); return null }
      return ticket
    },
    generate: async (_bot: Record<string, any>, groupId: number) => { generated.push(groupId); return 'hello' },
    render: async (text: string) => text,
    send: async (_bot: Record<string, any>, groupId: number) => { sent.push(groupId); return true }
  }
  for (let round = 0; round < 6; round++) {
    time += 3 * RECURRENCE_QUOTA_LIMITS.hourMs
    assert.equal(await runScheduledGreetings(ports), true)
  }
  // Six rounds at 100% probability over two groups: the daily cap allows two sends per group.
  assert.deepEqual(generated, [90_000, 90_001, 90_000, 90_001])
  assert.deepEqual(sent, generated)
  time += RECURRENCE_QUOTA_LIMITS.dayMs
  assert.equal(await runScheduledGreetings(ports), true)
  assert.equal(generated.length, 6)
  assert.equal(sent.length, 6)
})

const epoch = 1_700_000_000_000

test('existing V1 greeting counters, the daily cap and the separate six passive slots survive the upgrade', async () => {
  let time = epoch
  const client = fakeRedis()
  const original = { schemaVersion: 1, scopes: [{ key: '1:2', sentAt: [epoch - 40_000] }], global: [epoch - 40_000] }
  await client.eval('', { keys: [RECURRENCE_QUOTA_KEY], arguments: ['', JSON.stringify(original)] })
  const quota = new RecurrenceQuota({ client, now: () => time, dailyPerGroup: () => 1 })
  assert.equal(outcome(await charge(quota, '1', '2')), 'daily_group')
  for (let i = 0; i < 6; i++) {
    assert.deepEqual(await charge(quota, '1', '2', 'bym'), {
      kind: 'allowed', dailyUsed: 1, dailyLimit: 1, hourlyUsed: i + 2, hourlyLimit: 30
    })
    time += 30_000
  }
  assert.equal(outcome(await charge(quota, '1', '2', 'bym')), 'hourly_group')
  assert.equal(outcome(await charge(quota, '1', '2')), 'daily_group')
  assert.deepEqual(JSON.parse(client.value()!).scopes[0].sentAt, original.scopes[0].sentAt)
  time = epoch + 3_600_000
  assert.equal(outcome(await charge(quota, '1', '2', 'bym')), 'allowed')
})

test('empty, truncated, duplicate, future-version and partially lost counters cannot mint slots', async () => {
  const scope = { key: '1:2', sentAt: [epoch] }
  const doc = { schemaVersion: 1, scopes: [scope], global: [epoch] }
  const invalid = ['', ' ', 'null', 'x'.repeat(16_385), '{', '{}', ...[
    { ...doc, schemaVersion: 2 }, { ...doc, global: null }, { ...doc, global: [] },
    { ...doc, scopes: [scope, scope] }, { ...doc, scopes: [{ ...scope, passiveAt: [-1] }] },
    { ...doc, scopes: [{ ...scope, holdUntil: '1' }] }, { ...doc, scopes: [{ ...scope, sentAt: null }] }
  ].map(value => JSON.stringify(value))]
  let writes = 0
  for (const raw of invalid) {
    const quota = new RecurrenceQuota({ client: {
      get: async () => raw, eval: async () => { writes++; return 1 }
    }, now: () => epoch + 60_000 })
    assert.equal(outcome(await charge(quota, '1', '2')), 'store_unavailable')
  }
  assert.equal(writes, 0)
  const redis = fakeRedis()
  let lost = false
  const quota = new RecurrenceQuota({ client: { ...redis, get: async key => lost ? null : redis.get(key) }, now: () => epoch })
  assert.equal(outcome(await charge(quota, '1', '2')), 'allowed')
  lost = true
  assert.equal(outcome(await charge(quota, '1', '3', 'bym')), 'store_unavailable')
})

test('both zero settings and an invalid clock have distinct fail-closed behavior', async () => {
  const noCron = new RecurrenceQuota({ client: fakeRedis(), now: () => epoch, dailyPerGroup: () => 0 })
  assert.equal(outcome(await charge(noCron, '1', '2', 'bym')), 'allowed')
  const off = new RecurrenceQuota({ client: fakeRedis(), now: () => epoch, hourlyGlobal: () => 0 })
  assert.equal(outcome(await charge(off, '1', '2', 'bym')), 'hourly_global')
  assert.equal(outcome(await charge(off, '1', '2')), 'hourly_global')
  const unavailable = new RecurrenceQuota({ client: fakeRedis(), now: () => NaN })
  assert.equal(outcome(await charge(unavailable, '1', '2', 'bym')), 'store_unavailable')
})

for (let n = 0; n < 10; n++) {
  const source = n % 2 === 0 ? 'bym' : 'cron'
  const other = source === 'bym' ? 'cron' : 'bym'
  const first = String(1000 + n), second = String(2000 + n)
  const bot = String(3000 + n)
  const start = epoch + 997 * n

  test('same group collision spends exactly one shared slot ' + n, async () => {
    const client = fakeRedis()
    const make = () => new RecurrenceQuota({ client, now: () => start })
    const claims = await Promise.all([make().reserve(bot, first, source), make().reserve(bot, first, other)])
    assert.equal(claims.filter(c => c.current()).length, 1)
    assert.equal(outcome(claims[1].decision), 'conflict')
    assert.equal(JSON.parse(client.value()!).global.length, 1)
    await Promise.all(claims.map(c => c.release()))
    assert.equal(outcome(await charge(make(), bot, first, other)), 'cooldown')
    assert.equal(JSON.parse(client.value()!).global.length, 1)
  })

  test('different groups only share the hourly limit ' + n, async () => {
    let time = start
    const q = new RecurrenceQuota({ client: fakeRedis(), now: () => time, hourlyGlobal: () => 2 })
    assert.equal(outcome(await charge(q, bot, first, source)), 'allowed')
    time += n
    assert.equal(outcome(await charge(q, bot, second, other)), 'allowed')
    time = start + 3_600_000 - 1
    assert.equal(outcome(await charge(q, bot, first, other)), 'hourly_global')
    time++
    assert.equal(outcome(await charge(q, bot, first, other)), 'allowed')
  })

  test('restart cannot duplicate in-flight or recently finished delivery ' + n, async () => {
    let time = start
    const client = fakeRedis()
    const make = () => new RecurrenceQuota({ client, now: () => time })
    const claim = await make().reserve(bot, first, source)
    time += 31_000 + 1000 * n
    assert.equal(claim.current(), true)
    assert.equal(outcome(await charge(make(), bot, first, other)), 'cooldown')
    await claim.release()
    assert.equal(claim.current(), false)
    time += 29_999
    assert.equal(outcome(await charge(make(), bot, first, other)), 'cooldown')
    time++
    assert.equal(outcome(await charge(make(), bot, first, other)), 'allowed')
  })

  test('clock rollback, abandoned lease and late finalizer respect the new owner ' + n, async () => {
    let time = start
    const client = fakeRedis()
    const make = () => new RecurrenceQuota({ client, now: () => time })
    const lease = await make().reserve(bot, first, source)
    time -= 100 + n
    assert.equal(outcome(await charge(make(), bot, first, other)), 'cooldown')
    time = start + RECURRENCE_QUOTA_LIMITS.leaseMs
    assert.equal(lease.current(), false)
    time += 29_999
    assert.equal(outcome(await charge(make(), bot, first, other)), 'cooldown')
    time++
    const next = await make().reserve(bot, first, other)
    assert.equal(next.current(), true)
    const raw = client.value()
    await lease.release()
    assert.equal(client.value(), raw)
    await next.release()
  })

  test('unreadable, failed, rejected and indeterminate storage has no delivery ticket ' + n, async () => {
    const down = async (): Promise<never> => { throw new Error('offline') }
    const failures = [undefined, false, null, -1, 2, 'OK', {}, []]
    const q = new RecurrenceQuota({ now: () => start, client: {
      get: n === 0 ? down : async () => null,
      eval: n === 1 ? down : async () => failures[n - 2]
    } })
    const ticket = await q.reserve(bot, first, source)
    assert.equal(ticket.decision.kind, 'rejected')
    assert.equal(ticket.current(), false)
    await ticket.release()
  })

  test('unknown send never refunds time or retries after a competing update ' + n, async () => {
    let time = start
    const client = fakeRedis()
    const q = new RecurrenceQuota({ client, now: () => time })
    const ticket = await q.reserve(bot, first, source)
    assert.equal(ticket.current(), true)
    time += 35_000 + 100 * n
    await charge(q, bot, second, other)
    await Promise.all([ticket.release(), ticket.release()])
    assert.equal(outcome(await charge(q, bot, first, other)), 'cooldown')
    assert.equal(JSON.parse(client.value()!).global.length, 2)
  })
}

test('a dropped Redis acknowledgement never authorizes a model call or a retry', async () => {
  let attempts = 0
  const quota = new RecurrenceQuota({ client: {
    get: async () => null,
    eval: async () => { attempts++; return await new Promise<never>(() => {}) }
  }, now: () => epoch })
  const claim = await quota.reserve('1', '2', 'bym')
  assert.equal(outcome(claim.decision), 'store_unavailable')
  assert.equal(claim.current(), false)
  await claim.release()
  assert.equal(attempts, 1)
})

test('both routes use the same charge, a direct call bypasses a full store, and stale work cannot spend', async () => {
  const client = fakeRedis()
  let time = epoch
  const quota = new RecurrenceQuota({ client, now: () => time, hourlyGlobal: () => 2 })
  const gate = new ProactiveCoordination(() => time, quota)
  const first = gate.begin('1', '2', 'bym')!
  assert.equal(first.current(), false)
  assert.equal(await first.reserve!(), true)
  assert.equal(await first.reserve!(), false)
  assert.equal(first.current(), true)
  assert.equal(gate.begin('1', '2', 'cron'), null)
  await first.finish(false)
  const afterRestart = new ProactiveCoordination(() => time, quota)
  const early = afterRestart.begin('1', '2', 'cron')!
  assert.equal(await early.reserve!(), false)
  await early.finish(false)
  time += 30_000
  const cron = afterRestart.begin('1', '2', 'cron')!
  assert.equal(await cron.reserve!(), true)
  await cron.finish(true)
  const full = gate.begin('1', '3', 'bym')!
  assert.equal(await full.reserve!(), false)
  assert.equal(full.current(), false)
  const pending = gate.begin('1', '4', 'cron')!
  const direct = gate.begin('1', '4', 'bym', true)!
  assert.equal(direct.reserve, undefined)
  assert.equal(direct.current(), true)
  assert.equal(await pending.reserve!(), false)
  await pending.finish(false)
  await direct.finish(true)
  await full.finish(false)
  assert.equal(JSON.parse(client.value()!).global.length, 2)
})

test('scope pressure never steals a live ticket or denies the 65th direct request', async () => {
  let time = epoch
  const gate = new ProactiveCoordination(() => time)
  const held = Array.from({ length: 64 }, (_, n) => gate.begin('1', String(n + 1), 'bym')!)
  assert.equal(gate.begin('1', '65', 'cron'), null)
  assert.equal(held.every(value => value.current()), true)
  const direct = gate.begin('1', '65', 'bym', true)!
  assert(direct.current())
  await direct.finish(true)
  assert.equal(held.every(value => value.current()), true)
  await held[0].finish(true)
  assert.equal(gate.begin('1', '65', 'cron'), null)
  time += 30_000
  assert(gate.begin('1', '65', 'cron'))
  gate.close()
  assert.equal(held.some(value => value.current()), false)
})

test('direct preemption during a pending CAS cannot deliver, leak the hold or reset the call budget', async () => {
  const redis = fakeRedis()
  let time = epoch
  const gate = new ProactiveCoordination(() => time, new RecurrenceQuota({ client: redis, now: () => time }))
  const work = gate.begin('1', '2', 'bym')!
  const pending = work.reserve!()
  const direct = gate.begin('1', '2', 'bym', true)!
  assert.equal(await pending, false)
  await work.finish(false)
  assert.equal(direct.current(), true)
  await direct.finish(true)
  assert.equal(JSON.parse(redis.value()!).global.length, 1)
  time += 30_000
  const next = gate.begin('1', '2', 'cron')!
  assert.equal(await next.reserve!(), true)
  await next.finish(false)
  assert.equal(JSON.parse(redis.value()!).global.length, 2)
})

async function replaceQuota (client: ReturnType<typeof fakeRedis>, raw: string) {
  const changed = await client.eval('', { keys: [RECURRENCE_QUOTA_KEY], arguments: [client.value() ?? '', raw] })
  assert.equal(changed, 1)
}

test('quota continuity rejects unassigned V1 hourly charges until their own expiry', async () => {
  let time = epoch + 30_000
  const client = fakeRedis()
  const raw = JSON.stringify({ schemaVersion: 1, scopes: [{ key: '1:4', sentAt: [epoch] }], global: [epoch, epoch] })
  await replaceQuota(client, raw)
  const quota = new RecurrenceQuota({ client, now: () => time })
  const gate = new ProactiveCoordination(() => time, quota)
  for (const source of ['cron', 'bym'] as const) {
    const lease = gate.begin('1', '2', source)!
    assert.equal(await lease.reserve!(), false)
    assert.equal(lease.current(), false)
    await lease.finish(false)
  }
  const direct = gate.begin('1', '2', 'bym', true)!
  assert.equal(direct.current(), true)
  await direct.finish(true)
  time = epoch + RECURRENCE_QUOTA_LIMITS.hourMs - 1
  assert.equal(outcome(await charge(quota, '1', '4')), 'store_unavailable')
  assert.equal(client.value(), raw)
  time++
  assert.equal((await charge(quota, '1', '4')).dailyUsed, 2)
})

test('quota continuity rejects restored older cron data through the last known day', async () => {
  const client = fakeRedis()
  let time = epoch
  const quota = new RecurrenceQuota({ client, now: () => time })
  await charge(quota, '1', '2')
  const earlier = client.value()!
  time += 30_000
  await charge(quota, '1', '2')
  const final = time
  time += 30_000
  assert.equal(outcome(await charge(quota, '1', '2')), 'daily_group')
  await replaceQuota(client, earlier)
  for (const dt of [30_000, RECURRENCE_QUOTA_LIMITS.hourMs, RECURRENCE_QUOTA_LIMITS.dayMs - 1]) {
    time = final + dt
    assert.equal(outcome(await charge(quota, '1', '2')), 'store_unavailable')
    assert.equal(client.value(), earlier)
  }
  time++
  assert.equal(outcome(await charge(quota, '1', '2')), 'allowed')
})

test('quota continuity recognizes replacement by another scope and resumes on exact recovery', async () => {
  const client = fakeRedis()
  let time = epoch
  const quota = new RecurrenceQuota({ client, now: () => time })
  await charge(quota, '1', '2', 'bym')
  const truth = client.value()!
  const different = JSON.parse(truth)
  different.scopes[0].key = '1:3'
  await replaceQuota(client, JSON.stringify(different))
  time += 30_000
  assert.equal(outcome(await charge(quota, '1', '2', 'bym')), 'store_unavailable')
  assert.equal(client.value(), JSON.stringify(different))
  await replaceQuota(client, truth)
  const allowed = await charge(quota, '1', '2', 'bym')
  assert.equal(outcome(allowed), 'allowed')
  assert.equal(allowed.hourlyUsed, 2)
})

test('quota continuity ignores an uncommitted write and preserves a later live snapshot across a late acknowledgement', async () => {
  const client = fakeRedis()
  let time = epoch
  let step = 0
  let written!: () => void, acknowledge!: () => void
  const committed = new Promise<void>(resolve => { written = resolve })
  const delayed = new Promise<void>(resolve => { acknowledge = resolve })
  const quota = new RecurrenceQuota({ client: {
    get: client.get,
    eval: async (script, args) => {
      const current = step++
      if (!current) return 0
      const result = await client.eval(script, args)
      if (current === 1) {
        written()
        await delayed
      }
      return result
    }
  }, now: () => time })
  assert.equal(outcome(await charge(quota, '1', '2')), 'conflict')
  const earlier = quota.reserve('1', '2', 'bym')
  await committed
  const stored = client.value()!
  time += 500
  const newer = await charge(quota, '1', '3')
  assert.equal(outcome(newer), 'allowed')
  acknowledge()
  const first = await earlier
  assert.equal(first.current(), true)
  await first.release()
  await replaceQuota(client, stored)
  time += 30_000
  assert.equal(outcome(await charge(quota, '1', '3')), 'store_unavailable')
  assert.equal(client.value(), stored)
})

test('quota continuity compares active entries after normal pruning and expiration', async () => {
  const client = fakeRedis()
  let time = epoch
  const quota = new RecurrenceQuota({ client, now: () => time })
  const another = new RecurrenceQuota({ client, now: () => time })
  for (let i = 0; i < 12; ++i) {
    const item = await charge(i % 2 ? quota : another, '1', '2', 'bym')
    assert.equal(outcome(item), 'allowed')
    assert.equal(item.hourlyUsed, Math.min(6, i + 1))
    time += 600_000
  }
  const conflicting = JSON.parse(client.value()!)
  conflicting.scopes[0].passiveAt = conflicting.scopes[0].passiveAt.slice(0, -1)
  conflicting.global.pop()
  await replaceQuota(client, JSON.stringify(conflicting))
  assert.equal(outcome(await charge(quota, '1', '2', 'bym')), 'store_unavailable')
  time += RECURRENCE_QUOTA_LIMITS.hourMs - 600_000
  assert.equal(outcome(await charge(quota, '1', '2', 'bym')), 'allowed')
})
