import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'node:test'
import { ActivityStore, ACTIVITY_LIMITS, decodeActivityData, type ActivityData, type ActivityRedisClient, type GroupActivity } from '../../src/runtime/activities/ActivityStore.js'
import { GroupActivityService, activityNotification, type ActivityRecipientLookup } from '../../src/runtime/activities/GroupActivityService.js'
import { ActivityWorker, type ActivityDispatchLease } from '../../src/runtime/activities/ActivityWorker.js'
import { createGroupPollTool, createScheduledTaskTool } from '../../src/tools/GroupActivityTool.js'
import type { AuthorizedToolContext, ToolRuntimeFacts } from '../../src/agent/tools/tool-context.js'
import { ToolPolicyEngine } from '../../src/agent/tools/policy-engine.js'
import { ToolRegistry } from '../../src/agent/tools/tool-registry.js'
import { extractIntentEvidence } from '../../src/runtime/tools/intent-evidence.js'
import { toolAvailableInScene } from '../../src/runtime/tools/tool-availability.js'

class MemoryRedis implements ActivityRedisClient {
  raw: string | null = null
  commits = 0
  failAfterCommit = false
  async get (): Promise<string | null> { return this.raw }
  async eval (_script: string, input: { keys: string[]; arguments: string[] }): Promise<number> {
    if ((this.raw ?? '') !== input.arguments[0]) return 0
    this.raw = input.arguments[1]
    this.commits++
    if (this.failAfterCommit) { this.failAfterCommit = false; throw new Error('lost receipt') }
    return 1
  }
}
const facts: ToolRuntimeFacts = { botId: '10000', actor: { userId: '7', role: 'member', isBotMaster: false },
  channel: { kind: 'group', botId: '10000', groupId: '9' }, scope: { kind: 'group', groupId: '9' },
  actorGroupRole: 'member', botGroupRole: 'member', targetRole: 'none', targetExists: true, targetIsBotMaster: false }
const signal = new AbortController().signal
const poll = { operation: 'create', id: '', title: '聚餐时间', options: ['周五', '周六'], choices: [], closesAt: '', timeZone: 'Asia/Shanghai', multiple: false }
const reminder = { operation: 'create', id: '', text: '记得喝水', fromPollId: '', at: '', timeZone: 'Asia/Shanghai', delaySeconds: 10, intervalSeconds: 0, occurrences: 1, notifyTargets: [] as string[] }
function fixture () {
  let clock = Date.UTC(2026, 9, 12)
  const redis = new MemoryRedis()
  const store = new ActivityStore(redis)
  const service = new GroupActivityService(store, () => clock)
  const members = new Map([['7', { nickname: '小甲', card: '甲' }], ['8', { nickname: '小乙', card: '乙' }], ['10', { nickname: '重名', card: '甲' }]])
  const recipients: ActivityRecipientLookup = { members: async () => members,
    current: async id => members.has(id) ? { joinedAt: Math.floor(clock / 1000) - 100 } : null }
  const perform = async (kind: GroupActivity['kind'], input: Record<string, unknown>, current = facts, request = 'run1'): Promise<any> => await service.perform(kind, input, current, request, signal, recipients)
  const created = async (input = reminder): Promise<string> => (await perform('reminder', input)).id
  return { redis, store, service, recipients, members, perform, created, now: () => clock, advance: (ms: number) => { clock += ms } }
}
function worker (f: ReturnType<typeof fixture>, options: Partial<ActivityDispatchLease> = {}) {
  const messages: string[] = []
  let released = 0
  const create = (): ActivityWorker => new ActivityWorker({ store: f.store, now: f.now, acquire: async () => ({
    authorize: async () => 'allowed', deliver: async text => { messages.push(text); return 'sent' },
    release: async () => { released++ }, ...options }) })
  return { create, messages, releases: () => released }
}
test('group tools have strict schemas, explicit-intent gates and no private or disabled discovery', () => {
  const f = fixture()
  const tools = [createGroupPollTool(f.service), createScheduledTaskTool(f.service)]
  new ToolRegistry(tools)
  const policy = new ToolPolicyEngine()
  for (const definition of tools) {
    assert.equal(toolAvailableInScene(definition, facts, []), true)
    assert.equal(toolAvailableInScene(definition, facts, [definition.name]), false)
    assert.equal(toolAvailableInScene(definition, { ...facts, channel: { kind: 'private', botId: '10000', userId: '7' } }, []), false)
    const input = definition.name === 'groupPoll' ? poll : reminder
    const base = { profile: 'compatible' as const, definition, input, facts, target: { kind: 'group' as const, groupId: '9' } }
    assert.equal(policy.decide({ ...base, intent: extractIntentEvidence({ text: '你好', mentions: [], reply: null }) }).kind, 'deny')
    const intent = extractIntentEvidence({ text: definition.name === 'groupPoll' ? '发起聚餐投票' : '10秒后提醒我喝水', mentions: [], reply: null })
    assert.equal(policy.decide({ ...base, intent }).kind, 'allow')
    assert.equal(policy.decide({ ...base, profile: 'strict', intent }).kind, 'approval_required')
    assert.equal(policy.decide({ ...base, input: { operation: 'list' }, profile: 'strict', intent }).kind, 'allow')
  }
})
test('questions about tools and cancellation requests cannot authorize creation or a different poll mutation', () => {
  const f = fixture()
  const policy = new ToolPolicyEngine()
  for (const definition of [createGroupPollTool(f.service), createScheduledTaskTool(f.service)]) {
    const base = { profile: 'compatible' as const, definition, facts, target: { kind: 'group' as const, groupId: '9' } }
    for (const text of ['解释一下你的提醒和投票功能', definition.name === 'groupPoll' ? '取消投票abc' : '取消定时任务abc，不要再提醒']) {
      const intent = extractIntentEvidence({ text, mentions: [], reply: null })
      assert.equal(policy.decide({ ...base, input: { operation: 'create' }, intent }).kind, 'deny')
    }
  }
  const intent = extractIntentEvidence({ text: '给投票abc投票，我选2', mentions: [], reply: null })
  const definition = createGroupPollTool(f.service)
  const base = { profile: 'compatible' as const, definition, facts, target: { kind: 'group' as const, groupId: '9' }, intent }
  assert.equal(policy.decide({ ...base, input: { operation: 'vote' } }).kind, 'allow')
  assert.equal(policy.decide({ ...base, input: { operation: 'close' } }).kind, 'deny')
})
test('notification wording authorizes scheduling but a negated notification does not', () => {
  const definition = createScheduledTaskTool(fixture().service)
  const base = { profile: 'compatible' as const, definition, facts, input: reminder, target: { kind: 'group' as const, groupId: '9' } }
  for (const [text, expected] of [['30秒后通知小乙开会', 'allow'], ['30秒后不要通知小乙开会', 'deny'], ['通知功能怎么用', 'deny']]) {
    assert.equal(new ToolPolicyEngine().decide({ ...base, intent: extractIntentEvidence({ text, mentions: [], reply: null }) }).kind, expected)
  }
})
test('self, numeric IDs and unique names become deduplicated durable notification targets across restart', async () => {
  const f = fixture()
  const input = { ...reminder, notifyTargets: ['self', '8', '小乙'] }
  const id = await f.created(input)
  assert.deepEqual((await f.perform('reminder', { operation: 'status', id })).notifyUserIds, ['7', '8'])
  const restarted = new ActivityStore(f.redis)
  assert.deepEqual((await restarted.read()).records[0].notifyUserIds, ['7', '8'])
  const ids = (await restarted.read()).records[0].notifyUserIds!
  assert.throws(() => ids.push('11'), TypeError)
  const same = await f.created({ ...reminder, notifyTargets: ['小乙', '7'] })
  assert.equal(same, id)
  assert.notEqual(await f.created({ ...reminder, notifyTargets: ['self'] }), id)
  assert.notEqual(await f.created(), id)
})
test('ambiguous, missing, bot, all and excessive recipients are rejected before writing', async () => {
  const f = fixture()
  for (const notifyTargets of [['甲'], ['不存在'], ['10000'], ['all'], ['0'], ['99'], Array(9).fill('7'), ['']]) {
    await assert.rejects(f.perform('reminder', { ...reminder, notifyTargets }), TypeError)
    assert.equal(f.redis.raw, null)
  }
  await assert.rejects(f.service.perform('reminder', { ...reminder, notifyTargets: ['self'] }, facts, 'no-port', signal), /无法核验/)
  assert.equal(f.redis.raw, null)
})
test('the scheduled tool forwards its recipient lookup and errors cannot create a partial task', async () => {
  const f = fixture()
  const context = { runId: 'run', facts, signal } as AuthorizedToolContext
  const tool = createScheduledTaskTool(f.service, () => f.recipients)
  assert.ok('type' in tool.inputSchema && tool.inputSchema.type === 'object')
  if ('type' in tool.inputSchema && tool.inputSchema.type === 'object') assert.ok(tool.inputSchema.required.includes('notifyTargets'))
  assert.equal((await tool.execute({ ...reminder, notifyTargets: ['小乙'] }, context)).status, 'success')
  assert.deepEqual((await f.store.read()).records[0].notifyUserIds, ['8'])
  assert.equal((await tool.execute({ ...reminder, notifyTargets: ['甲'] }, context)).status, 'denied')
  assert.equal((await f.store.read()).records.length, 1)
})
test('legacy records stay text-only and invalid durable targets never become notification atoms', async () => {
  const f = fixture()
  await f.created()
  await f.store.update(data => { delete data.records[0].notifyUserIds })
  const raw = f.redis.raw!
  assert.equal(decodeActivityData(raw).records[0].notifyUserIds, undefined)
  for (const notifyUserIds of [['all'], ['0'], ['7', '7'], ['10000'], Array(9).fill('8'), [8]]) {
    const data = JSON.parse(raw)
    data.records[0].notifyUserIds = notifyUserIds
    assert.throws(() => decodeActivityData(JSON.stringify(data)), /invalid/)
  }
  assert.deepEqual((await f.perform('reminder', { operation: 'list' })).activities[0].notifyUserIds, [])
})
test('reminder and poll notifications separate title, body, results and actionable IDs', async () => {
  const f = fixture()
  const id = await f.created({ ...reminder, text: '第一行\n第二行' })
  const r = (await f.store.read()).records[0]
  assert.equal(activityNotification(r), `⏰ 定时提醒\n\n第一行\n第二行\n\n任务编号：${id}`)
  assert.match(activityNotification({ ...r, intervalMs: 60000 }), /^⏰ 重复提醒\n\n/)
  const pollId = (await f.perform('poll', poll)).id
  await f.perform('poll', { operation: 'vote', id: pollId, choices: [2] })
  assert.equal(activityNotification((await f.store.read()).records[1]),
    `📊 投票结果\n\n聚餐时间\n\n1. 周五：0 票\n2. 周六：1 票\n\n参与 1 人 · 单选\n投票编号：${pollId}`)
})
test('votes are one per actor, replaceable, retractable and only aggregate counts are returned', async () => {
  const f = fixture()
  const id = (await f.perform('poll', poll)).id
  const vote = { ...poll, operation: 'vote', id, choices: [1] }
  const result = await f.perform('poll', vote)
  assert.equal(result.voters, 1)
  assert.deepEqual(result.options.map((o: any) => o.votes), [1, 0])
  await f.perform('poll', { ...vote, choices: [2] })
  assert.deepEqual((await f.perform('poll', { ...vote, operation: 'status' })).options.map((o: any) => o.votes), [0, 1])
  assert.equal((await f.perform('poll', { ...vote, operation: 'retract' })).voters, 0)
  assert.equal(JSON.stringify(result).includes('ownerId'), false)
  assert.equal(JSON.stringify(result).includes('botId'), false)
})
test('simultaneous votes and duplicate creation do not lose updates', async () => {
  const f = fixture()
  const [one, two] = await Promise.all([f.perform('poll', poll), f.perform('poll', { ...poll, id: 'unused', offset: 4, choices: [2] })])
  assert.equal(one.id, two.id)
  await Promise.all(['7', '8', '10', '11'].map(userId => f.perform('poll', { ...poll, operation: 'vote', id: one.id, choices: [1] },
    { ...facts, actor: { ...facts.actor, userId } })))
  assert.equal((await f.perform('poll', { ...poll, operation: 'status', id: one.id })).voters, 4)
})
test('single and multiple choices validate counts, range and duplicate options', async () => {
  const f = fixture()
  const id = (await f.perform('poll', poll)).id
  for (const choices of [[1, 2], [0], [3], [], [1.5]]) await assert.rejects(f.perform('poll', { ...poll, id, operation: 'vote', choices }), TypeError)
  await assert.rejects(f.perform('poll', { ...poll, options: ['甲', '甲'] }), /重复/)
  const multi = (await f.perform('poll', { ...poll, multiple: true })).id
  assert.equal((await f.perform('poll', { ...poll, id: multi, operation: 'vote', choices: [1, 2] })).voters, 1)
  await assert.rejects(f.perform('poll', { ...poll, id: multi, operation: 'vote', choices: [1, 1] }), /重复/)
})
test('cross-group, cross-bot, private and nonmember access is rejected; only creator or current admin cancels', async () => {
  const f = fixture()
  const id = (await f.perform('poll', poll)).id
  const cancel = { ...poll, operation: 'cancel', id }
  await assert.rejects(f.perform('poll', cancel, { ...facts, channel: { ...facts.channel, kind: 'group', groupId: 'other' } }), /没有/)
  await assert.rejects(f.perform('poll', cancel, { ...facts, botId: '20000' }), /没有/)
  await assert.rejects(f.perform('poll', cancel, { ...facts, actorGroupRole: 'none' }), /现有成员/)
  await assert.rejects(f.perform('poll', cancel, { ...facts, actor: { ...facts.actor, userId: '8' } }), /发起人/)
  assert.equal((await f.perform('poll', cancel, { ...facts, actorGroupRole: 'admin', actor: { ...facts.actor, userId: '8' } })).state, 'cancelled')
  await assert.rejects(f.perform('poll', { ...cancel, operation: 'vote', choices: [1] }), /截止或取消/)
})
test('reminder list and status are private to its creator and current administrators', async () => {
  const f = fixture()
  const id = await f.created()
  const other = { ...facts, actor: { ...facts.actor, userId: '8' } }
  assert.equal((await f.perform('reminder', { operation: 'list' }, other)).activities.length, 0)
  await assert.rejects(f.perform('reminder', { operation: 'status', id }, other), /没有/)
})
test('poll deadline closes voting before a delayed worker runs and only one summary is sent', async () => {
  const f = fixture()
  const id = (await f.perform('poll', { ...poll, closesAt: '2026-10-12T00:00:10Z' })).id
  await f.perform('poll', { ...poll, id, operation: 'vote', choices: [2] })
  f.advance(10000)
  await assert.rejects(f.perform('poll', { ...poll, id, operation: 'vote', choices: [1] }), /截止/)
  const w = worker(f)
  assert.equal(await w.create().tick(), 1)
  assert.equal(await w.create().tick(), 0)
  assert.match(w.messages[0], /周六：1 票/)
})
test('manual poll closure uses the same durable scheduled dispatch and cancellation suppresses notification', async () => {
  const f = fixture()
  const id = (await f.perform('poll', poll)).id
  await f.perform('poll', { ...poll, id, operation: 'close' })
  const w = worker(f)
  assert.equal(await w.create().tick(), 1)
  const next = (await f.perform('poll', { ...poll, title: '游戏' })).id
  await f.perform('poll', { ...poll, id: next, operation: 'cancel' })
  assert.equal(await w.create().tick(), 0)
})
test('future reminder survives a new worker and concurrent workers claim exactly once', async () => {
  const f = fixture()
  await f.created()
  const w = worker(f)
  assert.equal(await w.create().tick(), 0)
  f.advance(10000)
  const result = await Promise.all([w.create().tick(), w.create().tick()])
  assert.equal(result.reduce((a, b) => a + b), 1)
  assert.equal(w.messages.length, 1)
  assert.equal(w.releases(), 1)
})
test('cancel racing with membership authorization prevents the first dispatch', async () => {
  const f = fixture()
  const id = await f.created()
  f.advance(10000)
  const w = worker(f, { authorize: async () => { await f.perform('reminder', { operation: 'cancel', id }); return 'allowed' } })
  assert.equal(await w.create().tick(), 0)
  assert.equal(w.messages.length, 0)
  assert.equal((await f.store.read()).records[0].state, 'cancelled')
})
test('completed one-time and final recurring notifications have zero future occurrences', async () => {
  for (const occurrences of [1, 2]) {
    const f = fixture()
    const id = await f.created({ ...reminder, intervalSeconds: occurrences === 1 ? 0 : 60, occurrences })
    f.advance(10000)
    const w = worker(f)
    assert.equal(await w.create().tick(), 1)
    if (occurrences === 2) {
      const first = await f.perform('reminder', { operation: 'status', id })
      assert.equal(first.state, 'pending')
      assert.equal(first.remaining, 1)
      f.advance(60000)
      assert.equal(await w.create().tick(), 1)
    }
    const summary = await f.perform('reminder', { operation: 'status', id })
    assert.equal(summary.state, 'completed')
    assert.equal(summary.remaining, 0)
    assert.equal((await f.store.read()).records[0].remaining, 0)
    assert.equal(await w.create().tick(), 0)
    assert.equal(w.messages.length, occurrences)
  }
})
test('older terminal snapshots do not show pending countdowns or future occurrences', async () => {
  const f = fixture()
  const id = await f.created({ ...reminder, intervalSeconds: 60, occurrences: 3 })
  for (const state of ['completed', 'cancelled', 'expired', 'failed', 'indeterminate'] as const) {
    await f.store.update(data => { data.records[0].state = state })
    const summary = await f.perform('reminder', { operation: 'status', id })
    assert.equal(summary.remaining, 0)
    assert.equal(summary.secondsLeft, 0)
    const list = await f.perform('reminder', { operation: 'list' })
    assert.equal(list.activities[0].remaining, 0)
    assert.equal(list.activities[0].secondsLeft, 0)
  }
})
test('a settled poll leaves no future occurrences in its durable record or in either projection', async () => {
  const f = fixture()
  const id = (await f.perform('poll', { ...poll, closesAt: '2026-10-12T00:00:10Z' })).id
  assert.equal((await f.store.read()).records[0].remaining, 1)
  f.advance(10000)
  const w = worker(f)
  assert.equal(await w.create().tick(), 1)
  const record = (await f.store.read()).records[0]
  assert.equal(record.state, 'completed')
  assert.equal(record.remaining, 0)
  const summary = await f.perform('poll', { ...poll, id, operation: 'status' })
  assert.equal(summary.remaining, 0)
  assert.equal(summary.secondsLeft, 0)
  const list = await f.perform('poll', { ...poll, operation: 'list' })
  assert.equal(list.activities[0].remaining, 0)
  assert.equal(list.activities[0].secondsLeft, 0)
})
test('leaving an active state zeroes the pending count while a recoverable one keeps it', async () => {
  const unknown = fixture()
  await unknown.created({ ...reminder, intervalSeconds: 60, occurrences: 3 })
  await unknown.store.update(data => { data.records[0].state = 'dispatching'; data.records[0].token = 'a'.repeat(32); data.records[0].leaseUntil = unknown.now() + 1000 })
  unknown.advance(10000)
  assert.equal(await worker(unknown).create().tick(), 0)
  assert.deepEqual([(await unknown.store.read()).records[0].state, (await unknown.store.read()).records[0].remaining], ['indeterminate', 0])

  const stale = fixture()
  await stale.created({ ...reminder, intervalSeconds: 60, occurrences: 3 })
  stale.advance(10000 + 86400001)
  assert.equal(await worker(stale).create().tick(), 0)
  assert.deepEqual([(await stale.store.read()).records[0].state, (await stale.store.read()).records[0].remaining], ['expired', 0])

  const deferred = fixture()
  await deferred.created({ ...reminder, intervalSeconds: 60, occurrences: 3 })
  deferred.advance(10000)
  assert.equal(await worker(deferred, { authorize: async () => 'unavailable' }).create().tick(), 0)
  assert.deepEqual([(await deferred.store.read()).records[0].state, (await deferred.store.read()).records[0].remaining], ['pending', 3])
})
test('cancelling during send zeroes the pending count before the dispatch is finalized', async () => {
  const f = fixture()
  const id = await f.created({ ...reminder, intervalSeconds: 60, occurrences: 3 })
  f.advance(10000)
  let duringSend: number | undefined
  const w = worker(f, { deliver: async (text: string) => {
    await f.perform('reminder', { operation: 'cancel', id })
    duringSend = (await f.store.read()).records[0].remaining
    assert.match(text, /记得喝水/)
    return 'sent'
  } })
  assert.equal(await w.create().tick(), 1)
  assert.equal(duringSend, 0)
  const record = (await f.store.read()).records[0]
  assert.equal(record.state, 'cancelled')
  assert.equal(record.remaining, 0)
  assert.equal((await f.perform('reminder', { operation: 'status', id })).remaining, 0)
})
test('an absolute local due time notifies once and reaches the same zeroed terminal state', async () => {
  const f = fixture()
  const id = await f.created({ ...reminder, delaySeconds: 0, at: '2026-10-12T08:00:30' })
  const w = worker(f)
  assert.equal(await w.create().tick(), 0)
  f.advance(30000)
  assert.equal(await w.create().tick(), 1)
  assert.match(w.messages[0], /记得喝水/)
  const summary = await f.perform('reminder', { operation: 'status', id })
  assert.equal(summary.state, 'completed')
  assert.equal(summary.remaining, 0)
  assert.equal((await f.store.read()).records[0].remaining, 0)
})
test('cancel during send does not promise recall and suppresses every later recurrence', async () => {
  const f = fixture()
  const id = await f.created({ ...reminder, intervalSeconds: 60, occurrences: 3 })
  f.advance(10000)
  const w = worker(f, { deliver: async () => { const result = await f.perform('reminder', { operation: 'cancel', id }); assert.match(result.notice, /不能撤回/); return 'sent' } })
  assert.equal(await w.create().tick(), 1)
  f.advance(60000)
  assert.equal(await w.create().tick(), 0)
  assert.equal((await f.store.read()).records[0].state, 'cancelled')
})
test('unconfirmed receipt and exceptions after dispatch never repeat, including across restart', async () => {
  for (const deliver of [async () => 'outcome_unknown' as const, async (): Promise<never> => { throw new Error('receipt lost') }]) {
    const f = fixture()
    await f.created({ ...reminder, intervalSeconds: 60, occurrences: 3 })
    f.advance(10000)
    assert.equal(await worker(f, { deliver }).create().tick(), 0)
    assert.equal((await f.store.read()).records[0].state, 'indeterminate')
    f.advance(600000)
    assert.equal(await worker(f).create().tick(), 0)
  }
})
test('expired pre-dispatch claims recover, persisted dispatches become unknown and are never replayed', async () => {
  for (const state of ['claimed', 'dispatching'] as const) {
    const f = fixture()
    await f.created()
    await f.store.update(data => { data.records[0].state = state; data.records[0].token = 'a'.repeat(32); data.records[0].leaseUntil = f.now() + 1000 })
    f.advance(10000)
    const w = worker(f)
    assert.equal(await w.create().tick(), state === 'claimed' ? 1 : 0)
    assert.equal((await f.store.read()).records[0].state, state === 'claimed' ? 'completed' : 'indeterminate')
  }
})
test('CAS transport failure after dispatch marker persists unknown and sends nothing', async () => {
  const f = fixture()
  await f.created()
  f.advance(10000)
  const w = worker(f, { authorize: async () => { f.redis.failAfterCommit = true; return 'allowed' } })
  assert.equal(await w.create().tick(), 0)
  assert.equal(w.messages.length, 0)
  assert.equal((await f.store.read()).records[0].state, 'indeterminate')
})
test('temporary authority failure defers; revocation cancels with zero sends', async () => {
  const f = fixture()
  await f.created()
  f.advance(10000)
  assert.equal(await worker(f, { authorize: async () => 'unavailable' }).create().tick(), 0)
  assert.equal((await f.store.read()).records[0].state, 'pending')
  assert.equal(await worker(f, { authorize: async () => 'revoked' }).create().tick(), 0)
  assert.equal((await f.store.read()).records[0].state, 'cancelled')
})
test('repeat recovery skips accumulated occurrences and reminders older than one day expire', async () => {
  const f = fixture()
  await f.created({ ...reminder, intervalSeconds: 60, occurrences: 5 })
  f.advance(10_000 + 120000)
  const w = worker(f)
  assert.equal(await w.create().tick(), 1)
  const next = (await f.store.read()).records[0]
  assert.equal(next.remaining, 2)
  assert.equal(next.dueAt, f.now() + 60000)
  f.advance(86400000 + 60001)
  assert.equal(await w.create().tick(), 0)
  assert.equal((await f.store.read()).records[0].state, 'expired')
})
test('resource bounds reject overlong or excessive tasks and clean only expired terminal records', async () => {
  const f = fixture()
  for (const input of [{ ...reminder, delaySeconds: 0 }, { ...reminder, at: '2026-10-12T00:00:10Z' },
    { ...reminder, occurrences: 31 }, { ...reminder, intervalSeconds: 1, occurrences: 2 },
    { ...reminder, text: 'x'.repeat(501) }]) await assert.rejects(f.perform('reminder', input), TypeError)
  for (let index = 0; index < ACTIVITY_LIMITS.perActor; index++) await f.created({ ...reminder, text: `test${index}` })
  await assert.rejects(f.created({ ...reminder, text: 'excess' }), /容量/)
  assert.throws(() => decodeActivityData('x'.repeat(ACTIVITY_LIMITS.bytes + 1)), /budget/)
  assert.throws(() => decodeActivityData('{"schemaVersion":2,"records":[]}'), /invalid/)
  const first = (await f.store.read()).records[0]
  await f.perform('reminder', { operation: 'cancel', id: first.id })
  f.advance(ACTIVITY_LIMITS.retentionMs)
  assert.equal((await f.perform('reminder', { operation: 'list' })).total, ACTIVITY_LIMITS.perActor - 1)
  assert.equal((await f.store.read()).records.some(r => r.id === first.id), true)
  const w = worker(f)
  assert.equal(await w.create().tick(), 0)
  assert.equal(w.messages.length, 0)
  assert.equal((await f.store.read()).records.some(r => r.id === first.id), false)
  assert.equal((await f.store.read()).records.length, ACTIVITY_LIMITS.perActor - 1)
})
test('storage confirmation loss is visible as unknown to the caller and the created id can be found', async () => {
  const f = fixture()
  f.redis.failAfterCommit = true
  const context = { runId: 'run', facts, signal } as AuthorizedToolContext
  const result = await createScheduledTaskTool(f.service).execute(reminder, context)
  assert.equal(result.status, 'indeterminate')
  assert.equal((await f.perform('reminder', { operation: 'list' })).activities.length, 1)
})
test('immutable cached reads are invalidated by another writer and cannot mutate durable authority', async () => {
  const f = fixture()
  const id = await f.created()
  const first = await f.store.read()
  assert.equal(await f.store.read(), first)
  assert.throws(() => { first.records[0].state = 'completed' }, TypeError)
  const other = new GroupActivityService(new ActivityStore(f.redis), f.now)
  await other.perform('reminder', { operation: 'cancel', id }, facts, 'other', signal)
  const second = await f.store.read()
  assert.notEqual(second, first)
  assert.equal(second.records[0].state, 'cancelled')
})
test('acknowledged CAS snapshots cannot be mutated through a returned alias', async () => {
  const f = fixture()
  await f.created({ ...reminder, notifyTargets: ['self'] })
  const committed = await f.store.update(data => { data.records[0].content = '新正文'; return data.records[0] })
  assert.throws(() => { committed.content = '篡改' }, TypeError)
  assert.throws(() => committed.notifyUserIds!.push('8'), TypeError)
  assert.equal((await f.store.read()).records[0].content, '新正文')
  assert.deepEqual(JSON.parse(f.redis.raw!).records[0].notifyUserIds, ['7'])
})
test('activity lists are paginated and only a fresh actor may fill or change their own ballot', async () => {
  const f = fixture()
  for (let index = 0; index < 5; index++) await f.created({ ...reminder, text: `页${index}` })
  const page = await f.perform('reminder', { operation: 'list', offset: 0 })
  assert.equal(page.activities.length, 4)
  assert.equal(page.total, 5)
  assert.equal(page.nextOffset, 4)
  assert.equal((await f.perform('reminder', { operation: 'list', offset: 4 })).activities.length, 1)
  const id = (await f.perform('poll', poll)).id
  for (let index = 0; index < 100; index++) await f.perform('poll', { ...poll, operation: 'vote', id, choices: [1] },
    { ...facts, actor: { ...facts.actor, userId: String(100 + index) } })
  await assert.rejects(f.perform('poll', { ...poll, operation: 'vote', id, choices: [1] }), /100/)
  assert.equal((await f.perform('poll', { ...poll, operation: 'vote', id, choices: [2] },
    { ...facts, actor: { ...facts.actor, userId: '100' } })).voters, 100)
})
test('closing a worker aborts owned dispatch, clears the timer and never starts future work', async () => {
  const f = fixture()
  await f.created()
  const w = worker(f).create()
  w.start()
  await w.close()
  f.advance(10000)
  assert.equal(await w.tick(), 0)
})

/**
 * The dispatch signal used to be `AbortSignal.any([<worker lifetime>, AbortSignal.timeout(...)])`,
 * which left about 2.2 KiB of live heap per dispatch registered against the worker-lifetime
 * signal. It is now a per-dispatch controller released when the dispatch returns, so these fix
 * both halves of the contract: everything that used to be cancelled still is, and nothing new is.
 */

/** The claim CAS receives the worker's signal before its dispatch gets a separate one. */
function observeWorkerSignal (f: ReturnType<typeof fixture>): () => AbortSignal {
  const seen: AbortSignal[] = []
  const transition = f.store.transition.bind(f.store)
  Object.defineProperty(f.store, 'transition', {
    configurable: true,
    value: async (...args: Parameters<ActivityStore['transition']>) => {
      const signal = args[2]
      if (signal !== undefined && !seen.includes(signal)) seen.push(signal)
      return await transition(...args)
    }
  })
  return () => seen[0]
}
test('an in-flight dispatch holds one scoped registration and closing the worker still aborts it', async () => {
  const f = fixture()
  await f.created()
  f.advance(10000)
  const workerSignal = observeWorkerSignal(f)
  let captured: AbortSignal | null = null
  let admit = (): void => {}
  let arrive = (): void => {}
  const gate = new Promise<void>(resolve => { admit = resolve })
  const arrived = new Promise<void>(resolve => { arrive = resolve })
  const w = new ActivityWorker({ store: f.store, now: f.now, acquire: async (_record, signal) => {
    captured = signal
    arrive()
    await gate
    return { authorize: async () => 'allowed', deliver: async () => 'sent', release: async () => undefined }
  } })
  const running = w.tick()
  await arrived
  assert.equal(getEventListeners(workerSignal(), 'abort').length, 1)
  assert.equal(captured!.aborted, false)
  const closing = w.close()
  assert.equal(captured!.aborted, true)
  assert.equal((captured!.reason as Error).name, 'AbortError')
  admit()
  assert.equal(await running, 0)
  await closing
  assert.equal(getEventListeners(workerSignal(), 'abort').length, 0)
  assert.equal((await f.store.read()).records[0].state, 'pending')
})
test('the dispatch budget aborts only its own dispatch and the next dispatch starts clean', async () => {
  const f = fixture()
  await f.created()
  f.advance(10000)
  const captured: AbortSignal[] = []
  let attempt = 0
  const w = new ActivityWorker({ store: f.store, now: f.now, dispatchTimeoutMs: 20,
    acquire: async (_record, signal) => {
      captured.push(signal)
      if (++attempt === 1) await new Promise(resolve => setTimeout(resolve, 80))
      return { authorize: async () => 'allowed', deliver: async () => 'sent', release: async () => undefined }
    } })
  assert.equal(await w.tick(), 0)
  assert.equal(captured[0].aborted, true)
  assert.equal((captured[0].reason as Error).name, 'TimeoutError')
  assert.equal((await f.store.read()).records[0].state, 'pending')
  assert.equal(await w.tick(), 1)
  assert.notEqual(captured[1], captured[0])
  assert.equal(captured[1].aborted, false)
  assert.equal((await f.store.read()).records[0].state, 'completed')
  await w.close()
})
test('a successful dispatch releases its registration and is never cancelled afterwards', async () => {
  const f = fixture()
  await f.perform('reminder', { ...reminder, intervalSeconds: 60, occurrences: 10 })
  f.advance(10000)
  const workerSignal = observeWorkerSignal(f)
  const delivered: AbortSignal[] = []
  const w = new ActivityWorker({ store: f.store, now: f.now, acquire: async (_record, signal) => ({
    authorize: async () => 'allowed',
    deliver: async () => { delivered.push(signal); return 'sent' },
    release: async () => undefined
  }) })
  for (let round = 0; round < 9; round++) {
    assert.equal(await w.tick(), 1)
    assert.equal(getEventListeners(workerSignal(), 'abort').length, 0)
    f.advance(60000)
  }
  assert.equal(delivered.length, 9)
  assert.equal(new Set(delivered).size, 9)
  assert.equal(delivered.some(signal => signal.aborted), false)
  await w.close()
  assert.equal(delivered.some(signal => signal.aborted), false)
})


test('listing empty activities does not initialize the store', async () => {
  const f = fixture()
  for (const kind of ['poll', 'reminder'] as const) {
    const list = await f.perform(kind, { operation: 'list' })
    assert.deepEqual(list, { activities: [], total: 0, nextOffset: null })
  }
  assert.equal(f.redis.commits, 0)
  assert.equal(f.redis.raw, null)
})

test('list and status omit expired terminal records without persisting retention changes', async () => {
  for (const op of ['list', 'status']) {
    const f = fixture()
    const stale = (await f.perform('poll', poll)).id
    await f.perform('poll', { operation: 'cancel', id: stale })
    const current = await f.created()
    const { commits, raw } = f.redis
    f.advance(ACTIVITY_LIMITS.retentionMs - 1)
    assert.equal((await f.perform('poll', { operation: 'list' })).total, 1)
    f.advance(1)
    const result = await f.perform('reminder', { operation: op, id: current })
    assert.equal((op === 'list' ? result.activities[0] : result).id, current)
    assert.equal((await f.perform('poll', { operation: 'list' })).total, 0)
    await assert.rejects(f.perform('poll', { operation: 'status', id: stale }), /没有可访问/)
    assert.equal(f.redis.commits, commits)
    assert.equal(f.redis.raw, raw)
    // The next authorized mutation still enforces physical retention.
    await f.perform('reminder', { operation: 'cancel', id: current })
    assert.deepEqual((await f.store.read()).records.map(r => r.id), [current])
  }
})

test('read-only activity queries respect cancellation before and during the store read', async () => {
  for (const before of [true, false]) {
    const f = fixture()
    const id = await f.created()
    const controller = new AbortController()
    let gets = 0
    f.redis.get = async () => {
      gets++
      controller.abort()
      return f.redis.raw
    }
    if (before) controller.abort()
    await assert.rejects(f.service.perform('reminder', { operation: 'status', id }, facts, 'query', controller.signal),
      { name: 'AbortError' })
    assert.equal(gets, before ? 0 : 1)
  }
})


test('a worker closed before sending releases its claim for one first-tick delivery on restart', async () => {
  const f = fixture()
  const id = await f.created()
  f.advance(10_000)
  let arrive = (): void => {}
  const claimed = new Promise<void>(resolve => { arrive = resolve })
  const first = worker(f, {
    authorize: async signal => {
      arrive()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      signal.throwIfAborted()
      return 'allowed'
    }
  })
  const before = first.create()
  const running = before.tick()
  await claimed
  assert.equal((await f.store.read()).records[0].state, 'claimed')
  await before.close()
  assert.equal(await running, 0)
  assert.equal(first.releases(), 1)
  assert.equal((await f.store.read()).records[0].state, 'pending')
  f.advance(30_000)
  assert.equal(await before.tick(), 0)
  assert.deepEqual(first.messages, [])

  const after = worker({ ...f, store: new ActivityStore(f.redis) })
  const restarted = after.create()
  assert.equal(await restarted.tick(), 1)
  f.advance(10_000)
  assert.equal(await restarted.tick(), 0)
  assert.deepEqual(after.messages, ['⏰ 定时提醒\n\n记得喝水\n\n任务编号：' + id])
  const record = (await f.store.read()).records[0]
  assert.deepEqual([record.state, record.remaining, record.token, record.leaseUntil], ['completed', 0, '', 0])
  await restarted.close()
})

test('the production dispatch budget expires at exactly 45 seconds and never aborts the next attempt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture()
  await f.created()
  f.advance(10_000)
  const signals: AbortSignal[] = []
  let arrive = (): void => {}
  const arrived = new Promise<void>(resolve => { arrive = resolve })
  const peer = worker(f, {
    authorize: async signal => {
      signals.push(signal)
      if (signals.length === 1) {
        arrive()
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      }
      signal.throwIfAborted()
      return 'allowed'
    }
  })
  const w = peer.create()
  const first = w.tick()
  await arrived
  f.advance(44_999)
  t.mock.timers.tick(44_999)
  assert.equal(signals[0].aborted, false)
  assert.equal((await f.store.read()).records[0].state, 'claimed')
  f.advance(1)
  t.mock.timers.tick(1)
  assert.equal(signals[0].aborted, true)
  assert.equal((signals[0].reason as Error).name, 'TimeoutError')
  assert.equal(await first, 0)
  assert.equal((await f.store.read()).records[0].state, 'pending')
  assert.equal(peer.messages.length, 0)
  assert.equal(await w.tick(), 1)
  assert.notEqual(signals[1], signals[0])
  t.mock.timers.tick(45_001)
  assert.equal(signals[1].aborted, false)
  assert.equal(peer.messages.length, 1)
  assert.equal(peer.releases(), 2)
  assert.equal((await f.store.read()).records[0].state, 'completed')
  await w.close()
})

test('cron fields and expressions never fall back to one-time execution or perform a write', async () => {
  const f = fixture()
  let cases = 0
  for (const expression of ['* * * * *', '0 30 7 * * ?', '@hourly', '*/2 5-8 * * 1,3']) {
    for (const field of ['cron', 'cronExpression', 'crontab', 'schedule']) {
      await assert.rejects(f.perform('reminder', { ...reminder, [field]: expression }), /cron/i)
      await assert.rejects(f.perform('poll', { ...poll, [field]: expression }), /cron/i)
      cases += 2
    }
    await assert.rejects(f.perform('reminder', { ...reminder, delaySeconds: 0, at: expression }))
    await assert.rejects(f.perform('poll', { ...poll, closesAt: expression }))
  }
  assert.equal(cases, 32)
  assert.equal(f.redis.commits, 0)
  // Punctuation and literal cron strings in reminder text are not scheduling instructions.
  const text = '讲解 */5 * * * * 和 #工具 命令'
  await f.created({ ...reminder, text })
  f.advance(10_000)
  const scheduled = worker(f)
  assert.equal(await scheduled.create().tick(), 1)
  assert.equal(scheduled.messages.length, 1)
  assert.ok(scheduled.messages[0].includes(text))
})

test('128 simultaneous deadlines deliver at most one per tick and never replay 20 unknown receipts', async () => {
  const f = fixture()
  await f.created()
  const template = (await f.store.read()).records[0]
  const records = Array.from({ length: ACTIVITY_LIMITS.records }, (_, i) => ({
    ...template, id: i.toString(16).padStart(16, '0'), requestKey: i.toString(16).padStart(64, '0'),
    groupId: String(9000 + Math.floor(i / 8)), content: '#工具 ' + i
  }))
  f.redis.raw = JSON.stringify({ schemaVersion: 1, records })
  assert.ok(Buffer.byteLength(f.redis.raw) <= ACTIVITY_LIMITS.bytes)
  f.advance(10_000)
  const issued = new Set<string>()
  let duplicates = 0, releases = 0
  const open = () => new ActivityWorker({ store: f.store, now: f.now, acquire: async record => ({
    authorize: async () => 'allowed', deliver: async text => {
      if (issued.has(record.id) || !text.includes(record.content)) duplicates++
      issued.add(record.id)
      return issued.size <= 20 ? 'outcome_unknown' : 'sent'
    }, release: async () => { releases++ }
  }) })
  let w = open()
  try {
    for (let tick = 0; tick < 128; tick++) {
      if (tick === 20) { await w.close(); w = open() }
      await w.tick()
      assert.equal(issued.size, tick + 1)
      assert.equal(releases, tick + 1)
      f.advance(5_000)
    }
    f.advance(ACTIVITY_LIMITS.leaseMs + 1)
    assert.equal(await w.tick(), 0)
    const result = (await f.store.read()).records
    assert.equal(result.filter(r => r.state === 'indeterminate').length, 20)
    assert.equal(result.filter(r => r.state === 'completed').length, 108)
    assert.equal(duplicates, 0)
    assert.equal(releases, 128)
  } finally { await w.close() }
})

test('an ordinary due tick reuses unrelated frozen records and issues only three lifecycle writes', async () => {
  const f = fixture()
  const id = await f.created()
  await f.perform('poll', { ...poll, closesAt: '2026-10-12T10:00:00' }, facts, 'later')
  const before = await f.store.read()
  assert.equal(before.records.length, 2)
  const commits = f.redis.commits
  let reads = 0
  f.redis.get = async () => { reads++; return f.redis.raw }
  f.advance(10000)
  assert.equal(await worker(f).create().tick(), 1)
  assert.equal(f.redis.commits - commits, 3)
  assert.equal(reads, 4)
  const after = await f.store.read()
  assert.equal(after.records[0].id, id)
  assert.equal(after.records[0].state, 'completed')
  assert.equal(before.records[0].state, 'pending')
  assert.equal(after.records[1], before.records[1])
  assert.ok(Object.isFrozen(after.records[1].options))
  assert.deepEqual(after, decodeActivityData(f.redis.raw))
})

test('a conflicting claim takes a new snapshot and cannot resurrect a cancellation', async () => {
  const f = fixture()
  const id = await f.created()
  const original = f.redis.eval.bind(f.redis)
  let conflicts = 0
  f.redis.eval = async (script, input) => {
    if (conflicts === 0) {
      conflicts++
      const external = new ActivityStore(f.redis)
      await external.update(data => {
        assert.equal(data.records[0].id, id)
        data.records[0].state = 'cancelled'
        data.records[0].remaining = 0
      })
    }
    return await original(script, input)
  }
  f.advance(10000)
  const w = worker(f)
  assert.equal(await w.create().tick(), 0)
  assert.equal(w.messages.length, 0)
  assert.equal(conflicts, 1)
  assert.equal((await f.store.read()).records[0].state, 'cancelled')
})

test('a lifecycle edit never reuses a snapshot after a foreign write and rejects invalid updates', async () => {
  const f = fixture()
  const id = await f.created()
  const cached = await f.store.read()
  const remote = new ActivityStore(f.redis)
  await remote.update(data => { data.records[0].content = '稍后回电' })
  const committed = await f.store.transition(id, current => {
    assert.equal(current.content, '稍后回电')
    return { updatedAt: f.now() + 1 }
  })
  assert.equal(committed?.content, '稍后回电')
  assert.ok(Object.isFrozen(committed))
  assert.notEqual(cached.records[0], committed)
  const wire = f.redis.raw
  await assert.rejects(f.store.transition(id, () => ({ remaining: -1 })), /invalid/)
  await assert.rejects(f.store.transition(id, () => ({ state: 'pending', id: 'f'.repeat(16) })), /invalid/)
  assert.equal(f.redis.raw, wire)
  const abort = new AbortController()
  await assert.rejects(f.store.transition(id, () => { abort.abort(); return { remaining: 0 } }, abort.signal), { name: 'AbortError' })
  assert.equal(f.redis.raw, wire)
  f.redis.raw = '{"schemaVersion":1,"records":[null]}'
  await assert.rejects(f.store.transition(id, () => null), /invalid/)
})

test('a lifecycle retry merges a concurrent vote on a different record without sharing a stale snapshot', async () => {
  const f = fixture()
  await f.created()
  const pollId = (await f.perform('poll', { ...poll, closesAt: '2026-10-12T10:00:00' }, facts, 'sibling')).id
  const before = await f.store.read()
  const original = f.redis.eval.bind(f.redis)
  let writeVote = true
  const voter = 'a'.repeat(64)
  f.redis.eval = async (script, input) => {
    if (writeVote) {
      writeVote = false
      const external = new ActivityStore(f.redis)
      await external.update(data => {
        const target = data.records.find(r => r.id === pollId)!
        target.votes[voter] = [2]
      })
    }
    return await original(script, input)
  }
  f.advance(10000)
  const w = worker(f).create()
  assert.equal(await w.tick(), 1)
  const after = await f.store.read()
  assert.equal(after.records[0].state, 'completed')
  assert.notEqual(before.records[1], after.records[1])
  assert.deepEqual(before.records[1].votes, {})
  assert.deepEqual(after.records[1].votes[voter], [2])
  assert.ok(Object.isFrozen(after.records[1].votes[voter]))
  assert.deepEqual(after, decodeActivityData(f.redis.raw))
  await w.close()
})

test('a losing claim cannot deliver a reminder rescheduled beyond the due window by another writer', async () => {
  for (const offset of [-86400001, 60000]) {
    const f = fixture()
    await f.created()
    f.advance(10000)
    const original = f.redis.eval.bind(f.redis)
    let changed = false
    f.redis.eval = async (script, input) => {
      if (!changed) {
        changed = true
        await new ActivityStore(f.redis).update(data => { data.records[0].dueAt = f.now() + offset })
      }
      return await original(script, input)
    }
    const w = worker(f)
    const instance = w.create()
    assert.equal(await instance.tick(), 0)
    assert.equal(changed, true)
    assert.equal(await instance.tick(), 0)
    assert.equal(w.messages.length, 0)
    assert.equal((await f.store.read()).records[0].state, offset < 0 ? 'expired' : 'pending')
    await instance.close()
  }
})

test('a lifecycle write checks the final UTF-8 wire size and never caches an unacknowledged edit', async () => {
  const f = fixture()
  const id = await f.created()
  const before = await f.store.read()
  const padded = { ...before, padding: '' }
  padded.padding = 'x'.repeat(ACTIVITY_LIMITS.bytes - Buffer.byteLength(JSON.stringify(padded)))
  f.redis.raw = JSON.stringify(padded)
  const full = await f.store.read()
  const commits = f.redis.commits
  await assert.rejects(f.store.transition(id, () => ({ token: 'a'.repeat(32) })), /exceeds budget/)
  assert.equal(f.redis.commits, commits)
  assert.equal(await f.store.read(), full)
  assert.equal((await f.store.read()).records[0].token, '')
  f.redis.eval = async () => 0
  await assert.rejects(f.store.transition(id, () => ({ remaining: 0 })), /busy/)
  assert.equal(await f.store.read(), full)
  assert.equal(full.records[0].remaining, 1)
})

test('poll outcome reports unsettled, no_votes, tie, and unique winner only after settled delivery', async () => {
  const f = fixture()
  const noVotesId = (await f.perform('poll', poll, facts, 'poll-empty')).id
  const tieId = (await f.perform('poll', { ...poll, title: '活动地点' }, facts, 'poll-tie')).id
  const winnerId = (await f.perform('poll', { ...poll, title: '聚餐日期' }, facts, 'poll-win')).id

  // Open poll is unsettled.
  assert.equal((await f.perform('poll', { operation: 'status', id: winnerId })).outcome.status, 'unsettled')

  // Cast votes: tie poll gets 1-1; winner poll gets 2-0.
  const otherActor: ToolRuntimeFacts = { ...facts, actor: { userId: '8', role: 'member', isBotMaster: false } }
  await f.perform('poll', { operation: 'vote', id: tieId, choices: [1] }, facts, 'v1')
  await f.perform('poll', { operation: 'vote', id: tieId, choices: [2] }, otherActor, 'v2')
  await f.perform('poll', { operation: 'vote', id: winnerId, choices: [2] }, facts, 'v3')
  await f.perform('poll', { operation: 'vote', id: winnerId, choices: [2] }, otherActor, 'v4')

  // Closing marks dueAt = now, but poll remains unsettled until worker finishes delivery.
  for (const id of [noVotesId, tieId, winnerId]) {
    const closed = await f.perform('poll', { operation: 'close', id }, facts, 'close-' + id)
    assert.equal(closed.outcome.status, 'unsettled')
  }

  // Worker delivers all 3 polls.
  const w = worker(f)
  const instance = w.create()
  try {
    assert.equal(await instance.tick(), 1)
    assert.equal(await instance.tick(), 1)
    assert.equal(await instance.tick(), 1)
  } finally {
    await instance.close()
  }

  assert.equal((await f.perform('poll', { operation: 'status', id: noVotesId })).outcome.status, 'no_votes')
  const tieSummary = await f.perform('poll', { operation: 'status', id: tieId })
  assert.equal(tieSummary.outcome.status, 'tie')
  assert.deepEqual(tieSummary.outcome.winners.map((w: any) => w.text), ['周五', '周六'])
  const winSummary = await f.perform('poll', { operation: 'status', id: winnerId })
  assert.equal(winSummary.outcome.status, 'winner')
  assert.deepEqual(winSummary.outcome.winner, { number: 2, text: '周六', votes: 2 })
})

test('scheduledTask create with fromPollId reuses unique settled winner and rejects unsettled, tie, no_votes, or foreign polls', async () => {
  const f = fixture()
  const otherActor: ToolRuntimeFacts = { ...facts, actor: { userId: '8', role: 'member', isBotMaster: false } }
  const otherGroup: ToolRuntimeFacts = { ...facts, channel: { kind: 'group', botId: '10000', groupId: '99' }, scope: { kind: 'group', groupId: '99' } }

  const openId = (await f.perform('poll', { ...poll, title: '未结算投票' }, facts, 'p-open')).id
  const noVotesId = (await f.perform('poll', { ...poll, title: '无票投票' }, facts, 'p-none')).id
  const tieId = (await f.perform('poll', { ...poll, title: '平票投票' }, facts, 'p-tie')).id
  const winnerId = (await f.perform('poll', { ...poll, title: '周六吃什么', options: ['火锅', '烧烤'] }, facts, 'p-win')).id
  const foreignId = (await f.perform('poll', { ...poll, title: '他群投票' }, otherGroup, 'p-other')).id

  await f.perform('poll', { operation: 'vote', id: tieId, choices: [1] }, facts, 't1')
  await f.perform('poll', { operation: 'vote', id: tieId, choices: [2] }, otherActor, 't2')
  await f.perform('poll', { operation: 'vote', id: winnerId, choices: [1] }, otherActor, 'w1')
  await f.perform('poll', { operation: 'vote', id: foreignId, choices: [1] }, otherGroup, 'f1')

  for (const [id, who] of [[noVotesId, facts], [tieId, facts], [winnerId, facts], [foreignId, otherGroup]] as const) {
    await f.perform('poll', { operation: 'close', id }, who, 'c-' + id)
  }

  // Before delivery, closed poll is still unsettled and rejected.
  await assert.rejects(f.perform('reminder', { ...reminder, text: '', fromPollId: winnerId }, facts, 'r-early'), /尚未完成结算/)

  const w = worker(f)
  const instance = w.create()
  try {
    for (let i = 0; i < 4; i++) assert.equal(await instance.tick(), 1)
  } finally {
    await instance.close()
  }

  const beforeReminders = (await f.store.read()).records.filter(r => r.kind === 'reminder').length
  assert.equal(beforeReminders, 0)

  // Reject invalid format, unknown, foreign-group, unsettled, no_votes, and tie polls.
  await assert.rejects(f.perform('reminder', { ...reminder, text: '', fromPollId: 'not-hex' }, facts, 'r-bad'), /格式无效/)
  await assert.rejects(f.perform('reminder', { ...reminder, text: '', fromPollId: 'deadbeefdeadbeef' }, facts, 'r-miss'), /没有找到/)
  await assert.rejects(f.perform('reminder', { ...reminder, text: '', fromPollId: foreignId }, facts, 'r-foreign'), /没有找到/)
  await assert.rejects(f.perform('reminder', { ...reminder, text: '', fromPollId: openId }, facts, 'r-open'), /尚未完成结算/)
  await assert.rejects(f.perform('reminder', { ...reminder, text: '', fromPollId: noVotesId }, facts, 'r-none'), /无人参与/)
  await assert.rejects(f.perform('reminder', { ...reminder, text: '', fromPollId: tieId }, facts, 'r-tie'), /并列/)
  assert.equal((await f.store.read()).records.filter(r => r.kind === 'reminder').length, 0)

  // Succeeds with empty text (auto-derived from winner) and never auto-populates voter '8' into notifyUserIds.
  const autoReminder = await f.perform('reminder', { ...reminder, text: '', fromPollId: winnerId, notifyTargets: [] }, facts, 'r-win-1')
  assert.equal(autoReminder.content, '投票「周六吃什么」结果提醒：火锅')
  assert.deepEqual(autoReminder.notifyUserIds, [])

  // Succeeds with supplement text and strictly uses current-turn notifyTargets ('self' -> '7', NOT voter '8').
  const withSupplement = await f.perform('reminder', { ...reminder, text: '记得提前订座', fromPollId: winnerId, notifyTargets: ['self'] }, facts, 'r-win-2')
  assert.equal(withSupplement.content, '记得提前订座（投票「周六吃什么」胜出：火锅）')
  assert.deepEqual(withSupplement.notifyUserIds, ['7'])

  // Idempotent on same requestId + inputs.
  const duplicate = await f.perform('reminder', { ...reminder, text: '记得提前订座', fromPollId: winnerId, notifyTargets: ['self'] }, facts, 'r-win-2')
  assert.equal(duplicate.id, withSupplement.id)

  // Delivered cleanly by worker.
  f.advance(10_000)
  const deliverWorker = worker(f)
  const deliverInstance = deliverWorker.create()
  try {
    assert.equal(await deliverInstance.tick(), 1)
    assert.equal(await deliverInstance.tick(), 1)
  } finally {
    await deliverInstance.close()
  }
  assert.ok(deliverWorker.messages.some(m => m.includes('投票「周六吃什么」结果提醒：火锅')))
  assert.ok(deliverWorker.messages.some(m => m.includes('记得提前订座（投票「周六吃什么」胜出：火锅）')))
})
