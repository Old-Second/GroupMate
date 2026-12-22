import { MemoryActivity } from '../../src/runtime/observability/memory-activity.js'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { groupAdmissionCases, replacePendingText, seedText } from '../helpers/group-memory-admission.js'
import type { ModelRequest, ModelTurn } from '../../src/agent/model/model-adapter.js'
import { projectMemoryRetrievalContextV2 } from '../../src/agent/memory/memory-context-projection.js'
import { createProductionPersonalMemoryRuntimeV1 } from '../../src/runtime/production-personal-memory-runtime.js'
import {
  GROUP_MEMORY_LEARNING_LIMITS_V1,
  parseGroupMemoryLearningCandidateV1
} from '../../src/runtime/GroupMemoryLearning.js'

const GROUP = '40004'
const BOT = '10001'
const ADMIN = '20002'
const OTHER_ADMIN = '30003'
const MEMBERS = ['50005', '60006', '70007']

function turn (text: string): ModelTurn {
  return { text, finishReason: 'stop', toolCalls: [], usage: { inputTokens: 900, outputTokens: 60, totalTokens: 960 } }
}

interface SetupOptions {
  readonly mode?: 'explicit' | 'shadow' | 'automatic'
  readonly enabled?: () => boolean
  readonly implicitApproval?: () => boolean
  /** Replaces the host group send used for the candidate notice. */
  readonly notify?: () => void
  readonly reply?: (request: ModelRequest) => string
  readonly receipt?: unknown
}

async function setup (t: TestContext, setupOptions: SetupOptions = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), 'groupmate-group-learning-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const requests: ModelRequest[] = []
  const diagnostics: any[] = []
  const notices: string[] = []
  const roles = new Map<string, string>([[ADMIN, 'admin'], [OTHER_ADMIN, 'admin'], [BOT, 'member']])
  let onLookup: ((id: string, fresh: boolean) => void) | undefined
  let joined = 1700000000
  const bot = {
    sendApi: async (_method: string, input: any) => {
      onLookup?.(String(input.user_id), input.no_cache === true)
      return { user_id: input.user_id, group_id: input.group_id,
        role: roles.get(String(input.user_id)) ?? 'member', join_time: joined }
    },
    // The proactive candidate notice goes out through the ordinary host group send.
    sendGroupMsg: async (groupId: string | number, message: unknown) => {
      setupOptions.notify?.()
      notices.push(`${String(groupId)}|${String(message)}`)
      return 'receipt' in setupOptions ? setupOptions.receipt : { message_id: -123 }
    }
  }
  const runtime = await createProductionPersonalMemoryRuntimeV1({
    botInstanceId: 'groupmate-production', storageDirectory: directory,
    deploymentMode: () => setupOptions.mode ?? 'automatic',
    recallMaxItems: () => 6, recallMaxTokens: () => 1_200, recallTimeoutMs: () => 150,
    candidateBot: () => bot,
    groupLearningEnabled: setupOptions.enabled ?? (() => true),
    groupLearningImplicitApproval: setupOptions.implicitApproval ?? (() => true),
    groupLearningDiagnostic: value => diagnostics.push(value),
    candidateModel: { model: () => 'test-model', adapter: { complete: async request => {
      requests.push(request)
      if (setupOptions.reply !== undefined) return turn(setupOptions.reply(request))
      // A personal-memory extraction request never reaches this group test double.
      return turn(JSON.stringify({ candidates: [{ category: '规则', text: '本群禁止刷屏',
        evidence: ['m1', 'm2'], confidence: 0.9 }] }))
    } } }
  })
  t.after(async () => await runtime.close())
  const db = new DatabaseSync(path.join(directory, 'personal-memory.sqlite'), { readOnly: true })
  t.after(() => db.close())
  let sequence = 0
  const event = (userId: string, text: string, extras: Record<string, unknown> = {}) => ({
    isGroup: true, self_id: BOT, group_id: GROUP, user_id: userId, message_id: `learn-${++sequence}`,
    msg: text, message: [{ type: 'text', text }],
    sender: { user_id: userId, nickname: `成员${userId.slice(0, 2)}`, role: roles.get(userId) ?? 'member' }, bot, ...extras })
  const say = (userId: string, text: string, extras: Record<string, unknown> = {}) => {
    runtime.groupObservation!.observe(event(userId, text, extras))
  }
  /** Twenty eligible messages from several speakers; the first two state the shared rule. */
  const window = async (lines: readonly [string, string][] = [
    [ADMIN, '本群禁止刷屏，大家注意'], [MEMBERS[0]!, '同意，本群禁止刷屏']
  ]) => {
    for (const [userId, text] of lines) say(userId, text)
    for (let i = lines.length; i < 20; i += 1) say(MEMBERS[i % MEMBERS.length]!, `普通闲聊第${i}句`)
    await runtime.waitForGroupLearningIdle!()
  }
  const send = async (text: string, userId = ADMIN, messageId?: string, extras: Record<string, unknown> = {}) => {
    const replies: string[] = []
    await runtime.commands.handle({ event: event(userId, text, { ...extras, ...(messageId ? { message_id: messageId } : {}) }), text,
      replyText: async value => { replies.push(value) }, sendPrivateFile: async () => undefined })
    return replies.join('\n')
  }
  const recall = async (text: string) => {
    const e = event(MEMBERS[0]!, text)
    return await runtime.recallSource.recall({ request: { createdAt: new Date().toISOString(), sessionAddress: { botId: BOT } },
      event: e, queryText: text, messageEvidence: { schemaVersion: 1, prompt: text, imageUrls: [],
        currentMessageId: e.message_id, quotedMessageId: null, hasReply: false, replyResolved: true,
        currentSegmentCount: 1, replySegmentCount: 0, ocrTexts: [] } }) as any
  }
  const pending = () => Number(db.prepare("SELECT count(*) AS n FROM proposals WHERE state = 'pending'").get()?.n)
  const activity = runtime.memoryActivity!
  activity.setEnabled(true)
  return { runtime, activity, db, requests, diagnostics, notices, roles, say, window, send, recall, pending, directory,
    onLookup: (observe: NonNullable<typeof onLookup>) => { onLookup = observe },
    setJoined: (value: number) => { joined = value } }
}

test('an automatic group candidate stays pending until a current administrator approves it', async t => {
  const f = await setup(t)
  await f.window()
  assert.equal(f.requests.length, 1)
  const request = f.requests[0]!
  assert.equal(request.toolMode, 'disabled')
  assert.deepEqual(request.tools, [])
  // Speakers reach the extractor as anonymous labels only.
  for (const value of [GROUP, BOT, ADMIN, ...MEMBERS, '成员']) assert.doesNotMatch(request.messages[1]!.content!, new RegExp(value))
  assert.equal(f.pending(), 1)
  const wire = JSON.parse(String(f.db.prepare('SELECT proposal_wire FROM proposals').get()?.proposal_wire))
  assert.equal(wire.proposedBy.kind, 'model')
  assert.equal(wire.kind, 'group_rule')
  assert.equal(wire.sensitivity, 'group')
  // Created while the notice window is on, so the consent it accepts is the group's own policy.
  assert.equal(wire.consentRequirement, 'group_policy')
  assert.match(wire.consentPolicyRef, /^policy:group-memory-auto-approval\.v1:[0-9a-f]{64}$/)
  assert.deepEqual(wire.sources.map((source: any) => source.sourceKind), ['group_history', 'group_history'])
  assert.deepEqual(wire.sources.map((source: any) => source.actor.userId), [ADMIN, MEMBERS[0]])
  assert.equal(Date.parse(wire.suggestedRetention.validUntil) > Date.parse(wire.proposedAt), true)
  assert.equal((await f.recall('刷屏')).candidates?.length ?? 0, 0)
  // The group is told once, with the same short numbers the review command accepts.
  assert.equal(f.notices.length, 1)
  assert.match(f.notices[0]!, new RegExp(`^${GROUP}\\|`))
  assert.match(f.notices[0]!, /^\d+\. 本群禁止刷屏 \[自动\]（公示后 24 小时内无人处理将自动保存）$/mu)
  assert.match(f.notices[0]!, /#群记忆 通过 全部/)
  assert.match(await f.send('#群记忆 候选', MEMBERS[1]!), /只有当前群管理员/)
  const listed = await f.send('#群记忆 候选')
  assert.match(listed, /^1\. 本群禁止刷屏 \[自动\]/mu)
  assert.doesNotMatch(listed, /@[0-9a-f]{8}/u)
  assert.match(await f.send('#群记忆 通过 1', MEMBERS[1]!), /只有当前群管理员/)
  f.roles.set(ADMIN, 'member')
  // The cached event role is not authority; every review refreshes the current role.
  assert.match(await f.send('#群记忆 通过 1'), /只有当前群管理员/)
  f.roles.set(ADMIN, 'admin')
  assert.match(await f.send('#群记忆 通过 1'), /已保存 1 条：\n本群禁止刷屏/)
  assert.equal(f.pending(), 0)
  const recalled = await f.recall('刷屏')
  assert.deepEqual(recalled.candidates.map((c: any) => c.text), ['本群禁止刷屏'])
  assert.equal(recalled.candidates[0].consent, 'group_policy')
  assert.match(JSON.stringify(projectMemoryRetrievalContextV2(recalled)), /group_memory_record/)
  const memory = /@[0-9a-f]{8}/u.exec(await f.send('#群记忆 列表'))![0]
  assert.match(await f.send(`#群记忆 遗忘 ${memory}`), /已遗忘/)
  assert.equal((await f.recall('刷屏')).candidates?.length ?? 0, 0)
  assert.equal(f.activity.count('group', 'recallHit'), 1)
  assert.equal(f.activity.count('group', 'recallEmpty'), 2)
  await f.send('#群记忆 关闭')
  await f.recall('刷屏')
  assert.equal(f.activity.count('group', 'recallOff'), 1)
  assert.equal(f.activity.count('group', 'recallFailed'), 0)
  const usage = f.diagnostics.find(item => item.stage === 'usage')
  assert.equal(usage.inputTokens, 900)
  assert.equal(usage.outputTokens, 60)
  assert.doesNotMatch(JSON.stringify(f.diagnostics), /刷屏|40004|20002/)
})

test('rejected, duplicate and conflicting candidates never overwrite existing group memory', async t => {
  const f = await setup(t, { reply: () => JSON.stringify({ candidates: [
    { category: '规则', text: '本群禁止刷屏', evidence: ['m1', 'm2'], confidence: 0.9 },
    { category: '规则', text: '本群禁止刷屏。', evidence: ['m1', 'm2'], confidence: 0.9 },
    { category: '规则', text: '本群禁止在晚上刷屏', evidence: ['m3', 'm4'], confidence: 0.8 }
  ] }) })
  assert.match(await f.send('#群记忆 记住 规则 本群禁止刷屏'), /已保存/)
  await f.window([[ADMIN, '本群禁止刷屏'], [MEMBERS[0]!, '本群禁止刷屏'],
    [ADMIN, '本群禁止在晚上刷屏'], [MEMBERS[1]!, '对，本群禁止在晚上刷屏']])
  assert.equal(f.requests.length, 1)
  // The saved rule and its punctuation variant are duplicates; the new rule is a conflict candidate.
  assert.equal(f.pending(), 1)
  const wire = JSON.parse(String(f.db.prepare('SELECT proposal_wire FROM proposals WHERE state = \'pending\'').get()?.proposal_wire))
  assert.equal(wire.text, '本群禁止在晚上刷屏')
  assert.equal(wire.conflict.state, 'possible')
  assert.equal(wire.conflict.relatedMemoryIds.length, 1)
  const listed = await f.send('#群记忆 候选')
  assert.match(listed, /与已有记录相近/)
  assert.match(await f.send('#群记忆 拒绝 1'), /已拒绝 1 条/)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM heads').get()?.n, 1)
  assert.deepEqual((await f.recall('刷屏')).candidates.map((c: any) => c.text), ['本群禁止刷屏'])
})

test('a model culture candidate appears in one list and any current administrator may approve it', async t => {
  const f = await setup(t, { reply: () => JSON.stringify({ candidates: [
    { category: '梗说明', text: '本群使用“星球梗”指代熬夜', evidence: ['m1'], confidence: 0.9 },
    { category: '梗说明', text: '本群使用星球梗指代熬夜', evidence: ['m1', 'm2'], confidence: 0.9 }
  ] }) })
  await f.window([[ADMIN, '本群使用星球梗指代熬夜'], [MEMBERS[0]!, '哈哈对，星球梗就是指代熬夜']])
  assert.equal(f.pending(), 1)
  // Rule-class and culture-class candidates share one numbered list and one set of ordinals.
  const merged = await f.send('#群记忆 候选')
  assert.match(merged, /^1\. \[文化\] 本群梗说明：本群使用星球梗指代熬夜 \[自动\]/mu)
  assert.match(await f.send('#群文化 候选'), /^1\. \[文化\] 本群梗说明：/mu)
  // A model candidate has no self-nomination problem, so the evidence speaker may approve it.
  const saved = await f.send('#群文化 通过 1')
  assert.match(saved, /已保存 1 条/)
  assert.match(saved, /不代表全群共识/)
  const recalled = await f.recall('星球梗')
  assert.equal(recalled.candidates.length, 1)
  assert.match(JSON.stringify(projectMemoryRetrievalContextV2(recalled)), /不证明全群共识/)
})

test('one command reviews several candidates and reports each refusal by number', async t => {
  const f = await setup(t, { reply: () => JSON.stringify({ candidates: [
    { category: '规则', text: '本群禁止刷屏', evidence: ['m1', 'm2'], confidence: 0.9 },
    { category: '群体事实', text: '本群成立于2019年', evidence: ['m3', 'm4'], confidence: 0.9 },
    { category: '梗说明', text: '本群使用星球梗指代熬夜', evidence: ['m5', 'm6'], confidence: 0.9 }
  ] }) })
  await f.window([[ADMIN, '本群禁止刷屏'], [MEMBERS[0]!, '本群禁止刷屏'],
    [ADMIN, '本群成立于2019年'], [MEMBERS[1]!, '对，本群成立于2019年'],
    [ADMIN, '本群使用星球梗指代熬夜'], [MEMBERS[2]!, '星球梗指代熬夜']])
  assert.equal(f.pending(), 3)
  assert.match(await f.send('#群记忆 通过 9'), /请使用候选列表里的编号/)
  // A selected subset leaves the rest pending, and the remaining candidates renumber from one.
  const some = await f.send('#群记忆 通过 1 3')
  assert.match(some, /已保存 2 条/)
  assert.match(some, /本群禁止刷屏/)
  assert.match(some, /\[文化\] 本群梗说明/)
  assert.equal(f.pending(), 1)
  assert.match(await f.send('#群记忆 候选'), /^1\. 本群成立于2019年/mu)
  assert.match(await f.send('#群记忆 拒绝 全部'), /已拒绝 1 条/)
  assert.equal(f.pending(), 0)
  assert.match(await f.send('#群记忆 通过 全部'), /当前群没有待审核的候选/)
})

test('the superseded eight hex digit handle still resolves a candidate', async t => {
  const f = await setup(t)
  await f.window()
  // The list no longer prints it, but a command copied from an older message keeps working.
  const handle = String(f.db.prepare('SELECT proposal_id FROM proposals').get()?.proposal_id).slice(-8)
  assert.match(await f.send(`#群记忆 通过 @${handle}`), /已保存 1 条：\n本群禁止刷屏/)
  assert.equal(f.pending(), 0)
})

test('an unreachable group notice leaves the candidate waiting for a person', async t => {
  const f = await setup(t, { notify: () => { throw new Error('offline') } })
  await f.window()
  assert.equal(f.pending(), 1)
  assert.equal(f.notices.length, 0)
  assert.ok(f.diagnostics.some(item => item.stage === 'notice' && item.outcome === 'failed'))
  // Nothing was announced, so the window never started and the candidate waits for an administrator.
  assert.doesNotMatch(await f.send('#群记忆 候选'), /将自动保存/)
  assert.match(await f.send('#群记忆 通过 1'), /已保存 1 条/)
})

test('administrator and owner switches stop candidate generation before any model call', async t => {
  let enabled = true
  const f = await setup(t, { enabled: () => enabled })
  assert.match(await f.send('#群记忆 关闭'), /已关闭/)
  await f.window()
  assert.equal(f.requests.length, 0)
  assert.equal(f.pending(), 0)
  assert.match(await f.send('#群记忆 开启'), /已开启/)
  enabled = false
  await f.window()
  assert.equal(f.requests.length, 0)
  enabled = true
  await f.window()
  assert.equal(f.requests.length, 1)
  assert.equal(f.pending(), 1)
})

test('culture switch rejects culture candidates while rule candidates continue', async t => {
  const f = await setup(t, { reply: () => JSON.stringify({ candidates: [
    { category: '梗说明', text: '本群使用星球梗指代熬夜', evidence: ['m1', 'm2'], confidence: 0.9 },
    { category: '规则', text: '本群禁止刷屏', evidence: ['m3', 'm4'], confidence: 0.9 }
  ] }) })
  assert.match(await f.send('#群文化 关闭'), /已关闭/)
  await f.window([[ADMIN, '本群使用星球梗指代熬夜'], [MEMBERS[0]!, '星球梗指代熬夜'],
    [ADMIN, '本群禁止刷屏'], [MEMBERS[1]!, '本群禁止刷屏']])
  assert.equal(f.pending(), 1)
  assert.match(await f.send('#群记忆 候选'), /本群禁止刷屏/)
})

for (const mode of ['explicit'] as const) {
  test(`${mode} deployment mode never observes group messages`, async t => {
    const f = await setup(t, { mode })
    await f.window()
    assert.equal(f.requests.length, 0)
  })
}

test('quoted, media, command, credential, bot and single-speaker messages never form a batch', async t => {
  const f = await setup(t)
  for (let i = 0; i < 20; i += 1) f.say(ADMIN, `本群禁止刷屏第${i}次`)
  await f.runtime.waitForGroupLearningIdle!()
  assert.equal(f.requests.length, 0)
  for (let i = 0; i < 25; i += 1) {
    f.say(MEMBERS[0]!, '本群禁止刷屏', { source: { seq: 1 } })
    f.say(MEMBERS[1]!, '本群禁止刷屏', { message: [{ type: 'image', url: 'https://example.invalid/a.png' }] })
    f.say(MEMBERS[2]!, '#群记忆 列表')
    f.say(MEMBERS[0]!, '密码是 hunter2345')
    f.say(BOT, '本群禁止刷屏')
  }
  await f.runtime.waitForGroupLearningIdle!()
  assert.equal(f.requests.length, 0)
  // One more eligible speaker completes the twenty-message window.
  f.say(MEMBERS[2]!, '本群禁止刷屏')
  await f.runtime.waitForGroupLearningIdle!()
  assert.equal(f.requests.length, 1)
  assert.doesNotMatch(f.requests[0]!.messages[1]!.content!, /hunter|#群记忆|example\.invalid/)
})

test('a group cools down after one extraction and invalid model output stores nothing', async t => {
  const f = await setup(t, { reply: () => 'not json' })
  await f.window()
  assert.equal(f.requests.length, 1)
  assert.equal(f.pending(), 0)
  assert.ok(f.diagnostics.some(item => item.stage === 'extraction' && item.outcome === 'failed'))
  assert.equal(f.activity.count('group', 'extractionFailed'), 1)
  assert.equal(f.activity.count('group', 'noFact'), 0)
  await f.window()
  assert.equal(f.activity.count('group', 'limited'), 1)
  assert.equal(f.requests.length, 1)
})

test('pending automatic candidates cap further model calls for the group', async t => {
  const { createGroupMemoryLearningV1 } = await import('../../src/runtime/GroupMemoryLearning.js')
  const { openGroupMemoryPolicyStoreV1 } = await import('../../src/runtime/GroupMemoryPolicy.js')
  const { openSqliteMemoryDatabaseV3 } = await import('../../src/agent/memory/sqlite-memory-database.js')
  const { createSqliteMemoryLifecycleAdapterV1 } = await import('../../src/agent/memory/sqlite-memory-lifecycle.js')
  const { createMemoryLifecyclePortV1 } = await import('../../src/agent/memory/memory-lifecycle-port.js')
  const directory = mkdtempSync(path.join(tmpdir(), 'groupmate-group-learning-pending-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  let now = Date.parse('2026-10-28T01:00:00.000Z')
  const clock = () => new Date(now).toISOString()
  const canonical = openSqliteMemoryDatabaseV3({ location: path.join(directory, 'canonical.sqlite'), now: clock, manifests: [] })
  t.after(() => canonical.close())
  const policy = openGroupMemoryPolicyStoreV1(path.join(directory, 'policy.sqlite'))
  t.after(() => policy.close())
  const adapter = createSqliteMemoryLifecycleAdapterV1({ database: canonical.database, now: clock })
  const lifecycle = createMemoryLifecyclePortV1({ now: clock, execute: adapter.execute })
  let calls = 0
  const bot = { sendApi: async (_method: string, input: any) => ({ user_id: input.user_id, role: 'member', join_time: 1700000000 }) }
  const learner = createGroupMemoryLearningV1({ botInstanceId: 'groupmate-production', database: canonical.database,
    policy, lifecycle, bot: () => bot, enabled: () => true, now: clock,
    limits: { groupCooldownMs: 1_000, groupDailyExtractions: 10, pendingAutoCandidatesPerGroup: 4 },
    model: { model: () => 'test-model', adapter: { complete: async () => {
      calls += 1
      return turn(JSON.stringify({ candidates: [1, 2, 3].map(index => ({ category: '群体事实',
        text: `本群讨论第${calls}批话题${index}`, evidence: [`m${index}`, `m${index + 1}`], confidence: 0.9 })) }))
    } } } })
  t.after(async () => await learner.close())
  let sequence = 0
  const fill = async () => {
    for (let i = 0; i < 20; i += 1) {
      const text = i < 4 ? `本群讨论第${calls + 1}批话题1 话题2 话题3` : `普通消息${i}`
      learner.observe({ isGroup: true, self_id: BOT, group_id: GROUP, user_id: MEMBERS[i % 3],
        message_id: `pending-${++sequence}`, msg: text, sender: { user_id: MEMBERS[i % 3] } })
    }
    await learner.waitForIdle()
    now += 2_000
  }
  const pending = () => Number(canonical.database.prepare("SELECT count(*) AS n FROM proposals WHERE state = 'pending'").get()?.n)
  await fill()
  assert.equal(pending(), 3)
  await fill()
  // The fourth candidate fills the cap; the rest of that batch is dropped.
  assert.equal(pending(), 4)
  assert.equal(calls, 2)
  await fill()
  assert.equal(calls, 2)
  assert.equal(pending(), 4)
})

test('closing group memory discards buffered messages so reopening starts a fresh window', async t => {
  const f = await setup(t)
  for (let i = 0; i < 19; i += 1) f.say(MEMBERS[i % 3]!, `本群禁止刷屏第${i}次`)
  assert.match(await f.send('#群记忆 关闭'), /已关闭/)
  assert.match(await f.send('#群记忆 开启'), /已开启/)
  f.say(MEMBERS[0]!, '本群禁止刷屏')
  await f.runtime.waitForGroupLearningIdle!()
  assert.equal(f.requests.length, 0)
  await f.window()
  assert.equal(f.requests.length, 1)
  assert.doesNotMatch(f.requests[0]!.messages[1]!.content!, /第\d+次/)
})

test('candidate parser enforces group-wide wording, grounding and evidence rules', () => {
  const limits = GROUP_MEMORY_LEARNING_LIMITS_V1
  const at = Date.parse('2026-10-28T00:00:00.000Z')
  const message = (userId: string, text: string, role: 'admin' | 'member' = 'member', index = 0) => ({
    messageId: `m-${userId}-${index}`, userId, nickname: null, groupCard: null, groupTitle: null, role, text,
    observedAtMs: at + index })
  const messages = [
    message(MEMBERS[0]!, '本群禁止刷屏'), message(MEMBERS[1]!, '赞成，本群禁止刷屏', 'member', 1),
    message(ADMIN, '本群每周五晚上读科幻小说', 'admin', 2), message(MEMBERS[2]!, '我住在海淀', 'member', 3),
    message(MEMBERS[0]!, '今晚八点开黑', 'member', 4),
    message(MEMBERS[1]!, '本群成员都信佛教', 'member', 5)
  ]
  const parse = (value: unknown) => parseGroupMemoryLearningCandidateV1(value, messages, limits)
  assert.equal(parse({ category: '规则', text: '本群禁止刷屏', evidence: ['m1', 'm2'], confidence: 0.9 })?.kind, 'group_rule')
  // An administrator announcement for the group is enough evidence on its own.
  assert.equal(parse({ category: '群体事实', text: '本群每周五晚上读科幻小说', evidence: ['m3'], confidence: 0.9 })?.kind, 'other')
  assert.equal(parse({ category: '主题偏好', text: '本群偏好讨论科幻小说', evidence: ['m3'], confidence: 0.9 })?.text,
    '本群主题偏好：本群偏好讨论科幻小说')
  for (const value of [
    { category: '规则', text: '本群禁止刷屏', evidence: ['m1'], confidence: 0.9 },
    { category: '规则', text: '本群禁止刷屏', evidence: ['m1', 'm2'], confidence: 0.3 },
    { category: '规则', text: '本群禁止刷屏', evidence: ['m9'], confidence: 0.9 },
    { category: '规则', text: '本群禁止发广告', evidence: ['m1', 'm2'], confidence: 0.9 },
    { category: '群体事实', text: '本群成员都住在海淀', evidence: ['m4', 'm1'], confidence: 0.9 },
    { category: '群体事实', text: '我住在海淀', evidence: ['m4', 'm1'], confidence: 0.9 },
    { category: '群体事实', text: '本群今晚八点开黑', evidence: ['m5', 'm1'], confidence: 0.9 },
    { category: '群体事实', text: '本群成员都信佛教', evidence: ['m6', 'm1'], confidence: 0.9 },
    { category: '主题偏好', text: '本群禁止刷屏', evidence: ['m1', 'm2'], confidence: 0.9 },
    { category: '权限', text: '本群禁止刷屏', evidence: ['m1', 'm2'], confidence: 0.9 },
    { category: '规则', text: '本群禁止刷屏 @20002', evidence: ['m1', 'm2'], confidence: 0.9 },
    { category: '规则', text: '本群禁止刷屏', evidence: 'm1', confidence: 0.9 }
  ]) assert.equal(parse(value), null, JSON.stringify(value))
})

test('daily caps hold per group and globally across groups', async t => {
  const { createGroupMemoryLearningV1 } = await import('../../src/runtime/GroupMemoryLearning.js')
  const { openGroupMemoryPolicyStoreV1 } = await import('../../src/runtime/GroupMemoryPolicy.js')
  const directory = mkdtempSync(path.join(tmpdir(), 'groupmate-group-learning-caps-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const policy = openGroupMemoryPolicyStoreV1(path.join(directory, 'policy.sqlite'))
  t.after(() => policy.close())
  const database = new DatabaseSync(':memory:')
  t.after(() => database.close())
  let now = Date.parse('2026-10-28T01:00:00.000Z')
  let calls = 0
  const learner = createGroupMemoryLearningV1({ botInstanceId: 'groupmate-production', database, policy,
    lifecycle: { execute: async () => { throw new Error('no writes expected') } } as any,
    model: { model: () => 'test-model', adapter: { complete: async () => { calls += 1; return turn('{"candidates":[]}') } } },
    enabled: () => true, now: () => new Date(now).toISOString(),
    // An unavailable host never reaches the model; scheduling still consumes the reserved budget.
    bot: () => undefined,
    limits: { groupDailyExtractions: 2, globalDailyExtractions: 3, groupCooldownMs: 1_000 } })
  t.after(async () => await learner.close())
  let sequence = 0
  const fill = async (groupId: string) => {
    for (let i = 0; i < 20; i += 1) {
      learner.observe({ isGroup: true, self_id: BOT, group_id: groupId, user_id: MEMBERS[i % 3],
        message_id: `cap-${++sequence}`, msg: `普通消息${i}`, sender: { user_id: MEMBERS[i % 3] } })
    }
    await learner.waitForIdle()
    now += 2_000
  }
  const scheduled = () => learner.inspect().dailyExtractions
  await fill('40004'); await fill('40004'); await fill('40004')
  assert.equal(scheduled(), 2)
  await fill('40005'); await fill('40005')
  assert.equal(scheduled(), 3)
  assert.equal(calls, 0)
  now += 86_400_000
  await fill('40005')
  assert.equal(scheduled(), 1)
  assert.equal(learner.inspect().bufferedMessages <= 20 * 2, true)
})

/**
 * The notice window and implicit approval are time dependent, so these use the
 * learner directly against a controlled clock instead of the production runtime.
 */
async function harness (t: TestContext, options: {
  readonly candidates?: () => readonly unknown[]
  readonly implicitApproval?: () => boolean
  readonly notify?: () => unknown
  readonly timeout?: number
  readonly beforeBot?: () => Promise<void>
  readonly beforeExtraction?: () => Promise<void>
  readonly rebuildLexical?: () => Promise<number>
} = {}) {
  const { createGroupMemoryLearningV1 } = await import('../../src/runtime/GroupMemoryLearning.js')
  const { openGroupMemoryPolicyStoreV1 } = await import('../../src/runtime/GroupMemoryPolicy.js')
  const { openSqliteMemoryDatabaseV3 } = await import('../../src/agent/memory/sqlite-memory-database.js')
  const { createSqliteMemoryLifecycleAdapterV1 } = await import('../../src/agent/memory/sqlite-memory-lifecycle.js')
  const { createMemoryLifecyclePortV1 } = await import('../../src/agent/memory/memory-lifecycle-port.js')
  const directory = mkdtempSync(path.join(tmpdir(), 'groupmate-group-learning-notice-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const clock = { now: Date.parse('2026-10-28T01:00:00.000Z') }
  const now = () => new Date(clock.now).toISOString()
  const canonical = openSqliteMemoryDatabaseV3({ location: path.join(directory, 'canonical.sqlite'), now, manifests: [] })
  t.after(() => canonical.close())
  const policy = openGroupMemoryPolicyStoreV1(path.join(directory, 'policy.sqlite'))
  t.after(() => policy.close())
  const adapter = createSqliteMemoryLifecycleAdapterV1({ database: canonical.database, now })
  const lifecycle = createMemoryLifecyclePortV1({ now, execute: adapter.execute })
  const notices: string[] = []
  const stages: any[] = []
  const derivedFailures: string[] = []
  const activity = new MemoryActivity()
  activity.setEnabled(true)
  const bot = { sendApi: async (_method: string, input: any) => ({ user_id: input.user_id, role: 'member', join_time: 1700000000 }) }
  let batch = 0
  const start = () => createGroupMemoryLearningV1({ activity: activity.record, botInstanceId: 'groupmate-production', database: canonical.database,
    policy, lifecycle, bot: () => options.beforeBot ? options.beforeBot().then(() => bot) : bot, enabled: () => true, now,
    implicitApprovalEnabled: options.implicitApproval ?? (() => true),
    ...(options.rebuildLexical === undefined ? {} : { rebuildLexical: options.rebuildLexical }),
    onDerivedIndexFailure: operation => derivedFailures.push(operation),
    notify: async (_bot, groupId, text) => {
      const result = options.notify ? await options.notify() : { message_id: -1 - notices.length }
      notices.push(`${groupId}|${text}`)
      return result
    },
    onDiagnostic: value => stages.push(value),
    limits: { groupCooldownMs: 1_000, groupDailyExtractions: 10, extractionTimeoutMs: options.timeout ?? 30_000 },
    model: { model: () => 'test-model', adapter: { complete: async () => {
      batch += 1
      await options.beforeExtraction?.()
      return turn(JSON.stringify({ candidates: options.candidates?.() ??
        [{ category: '规则', text: `本群禁止刷屏第${batch}条`, evidence: ['m1', 'm2'], confidence: 0.9 }] }))
    } } } })
  let learner = start()
  const restart = async () => {
    await learner.close()
    learner = start()
  }
  t.after(async () => await learner.close())
  let sequence = 0
  const say = (userId: string, text: string) => {
    learner.observe({ isGroup: true, self_id: BOT, group_id: GROUP, user_id: userId,
      message_id: `notice-${++sequence}`, msg: text, sender: { user_id: userId } })
  }
  const window = async (lines: readonly [string, string][]) => {
    for (const [userId, text] of lines) say(userId, text)
    for (let i = lines.length; i < 20; i += 1) say(MEMBERS[i % MEMBERS.length]!, `普通闲聊第${sequence}句`)
    await learner.waitForIdle()
  }
  const rows = (state = 'pending') => canonical.database
    .prepare('SELECT proposal_id, state, proposal_wire FROM proposals WHERE state = ?').all(state)
  const heads = () => canonical.database.prepare(`SELECT json_extract(p.revision_wire, '$.record.text') AS text,
      json_extract(p.revision_wire, '$.record.consent.state') AS consent,
      json_extract(p.revision_wire, '$.record.consent.approvedByActorRef') AS approver
    FROM heads h JOIN revision_payloads p ON p.memory_id = h.memory_id AND p.revision = h.current_revision`).all()
  return { activity, get learner () { return learner }, restart, canonical, policy, clock, notices, stages, derivedFailures, say, window, rows, heads }
}

test('an announced candidate saves itself once the veto window passes', async t => {
  const f = await harness(t)
  await f.window([[ADMIN, '本群禁止刷屏第1条'], [MEMBERS[0]!, '对，本群禁止刷屏第1条']])
  assert.equal(f.rows().length, 1)
  assert.equal(f.notices.length, 1)
  const proposer = JSON.parse(String(f.rows()[0]!.proposal_wire)).initiatedByActorRef
  // Inside the window an ordinary message triggers no approval.
  f.clock.now += 6 * 3_600_000
  f.say(MEMBERS[1]!, '随便聊一句')
  await f.learner.waitForIdle()
  assert.equal(f.rows().length, 1)
  assert.equal(f.heads().length, 0)
  f.clock.now += 19 * 3_600_000
  f.say(MEMBERS[1]!, '又聊一句')
  await f.learner.waitForIdle()
  assert.equal(f.rows().length, 0)
  assert.equal(f.rows('approved').length, 1)
  const head = f.heads()[0]!
  assert.equal(head.text, '本群禁止刷屏第1条')
  // The authority is the owner's standing policy, recorded as a distinct non-human approver.
  assert.equal(head.consent, 'group_policy')
  assert.match(String(head.approver), /^actor:[0-9a-f]{64}$/)
  assert.notEqual(head.approver, proposer)
  assert.equal(f.learner.inspect().implicitApprovals, 1)
  assert.deepEqual(f.stages.filter(item => item.stage === 'approval'),
    [{ stage: 'approval', outcome: 'accepted', candidates: 1 }])
})

test('an implicit approval whose index rebuild fails still commits and reports the drift', async t => {
  const f = await harness(t, { rebuildLexical: async () => { throw new Error('projector unavailable') } })
  await f.window([[ADMIN, '本群禁止刷屏第1条'], [MEMBERS[0]!, '对，本群禁止刷屏第1条']])
  f.clock.now += 25 * 3_600_000
  f.say(MEMBERS[1]!, '随便聊一句')
  await f.learner.waitForIdle()
  assert.equal(f.rows('approved').length, 1)
  assert.equal(f.heads().length, 1)
  assert.deepEqual(f.derivedFailures, ['group_candidate.implicit_approval'])
  assert.equal(f.activity.count('group', 'saved'), 1)
  assert.equal(f.activity.count('group', 'indexFailed'), 1)
  assert.equal(f.activity.count('group', 'indexReady'), 0)
})

test('rejection inside the window and a closed group both stop implicit approval', async t => {
  const f = await harness(t)
  await f.window([[ADMIN, '本群禁止刷屏第1条'], [MEMBERS[0]!, '对，本群禁止刷屏第1条']])
  assert.equal(f.rows().length, 1)
  // Clearing the group's buffer also clears its notice window.
  f.learner.discard('10001', GROUP)
  f.clock.now += 25 * 3_600_000
  f.say(MEMBERS[1]!, '随便聊一句')
  await f.learner.waitForIdle()
  assert.equal(f.rows().length, 1)
  assert.equal(f.heads().length, 0)
})

test('the owner switch turns the window off and candidates fall back to explicit approval', async t => {
  let implicit = true
  const f = await harness(t, { implicitApproval: () => implicit })
  await f.window([[ADMIN, '本群禁止刷屏第1条'], [MEMBERS[0]!, '对，本群禁止刷屏第1条']])
  assert.equal(JSON.parse(String(f.rows()[0]!.proposal_wire)).consentRequirement, 'group_policy')
  implicit = false
  f.clock.now += 25 * 3_600_000
  f.say(MEMBERS[1]!, '随便聊一句')
  await f.learner.waitForIdle()
  assert.equal(f.rows().length, 1)
  assert.equal(f.heads().length, 0)
  // A candidate created with the window off only ever accepts an administrator's message.
  // The sweep trigger above must age out of the buffer first, or it would shift the evidence numbering.
  f.clock.now += 7 * 3_600_000
  await f.window([[ADMIN, '本群禁止刷屏第2条'], [MEMBERS[0]!, '对，本群禁止刷屏第2条']])
  const created = f.rows().map(row => JSON.parse(String(row.proposal_wire)))
  assert.deepEqual(created.map(value => value.consentRequirement).sort(), ['explicit', 'group_policy'])
  assert.equal(created.find(value => value.consentRequirement === 'explicit').consentPolicyRef, null)
})

test('a candidate marked as conflicting always waits for a person', async t => {
  let batch = 0
  const f = await harness(t, { candidates: () => {
    batch += 1
    return [{ category: '规则', text: batch === 1 ? '本群禁止刷屏' : '本群禁止在晚上刷屏',
      evidence: ['m1', 'm2'], confidence: 0.9 }]
  } })
  await f.window([[ADMIN, '本群禁止刷屏'], [MEMBERS[0]!, '对，本群禁止刷屏']])
  f.clock.now += 25 * 3_600_000
  f.say(MEMBERS[1]!, '随便聊一句')
  await f.learner.waitForIdle()
  assert.deepEqual(f.heads().map(row => row.text), ['本群禁止刷屏'])
  // The sweep trigger above must age out of the buffer before the next window is collected.
  f.clock.now += 7 * 3_600_000
  await f.window([[ADMIN, '本群禁止在晚上刷屏'], [MEMBERS[0]!, '对，本群禁止在晚上刷屏']])
  const pending = f.rows()
  assert.equal(pending.length, 1)
  assert.equal(JSON.parse(String(pending[0]!.proposal_wire)).conflict.state, 'possible')
  assert.match(f.notices.at(-1)!, /与已有记录相近，需管理员确认/)
  f.clock.now += 25 * 3_600_000
  f.say(MEMBERS[1]!, '再聊一句')
  await f.learner.waitForIdle()
  assert.equal(f.rows().length, 1)
  assert.equal(f.heads().length, 1)
})

test('the automatic extractor publishes and saves only admissible group assertions', async t => {
  for (const { text, allowed } of groupAdmissionCases) {
    const f = await harness(t, { candidates: () => [
      { category: '规则', text, evidence: ['m1', 'm2'], confidence: 0.91 }
    ] })
    await f.window([[MEMBERS[0]!, text], [MEMBERS[1]!, '赞同，' + text]])
    assert.ok(f.stages.some(item => item.stage === 'extraction' && item.outcome === 'accepted'), text)
    assert.equal(f.notices.length, allowed ? 1 : 0, text)
    assert.equal(f.rows().length, allowed ? 1 : 0, text)
    f.clock.now += 25 * 3_600_000
    f.say(MEMBERS[2]!, '继续聊吧')
    await f.learner.waitForIdle()
    assert.deepEqual(f.heads().map(item => item.text), allowed ? [text] : [], text)
  }
})

test('historical pending rows are checked again for manual approval and rejected without exposing sensitive text', async t => {
  for (const { text, allowed } of groupAdmissionCases) {
    const seed = seedText(text)
    const f = await setup(t, { reply: () => JSON.stringify({ candidates: [
      { category: '规则', text: seed, evidence: ['m1', 'm2'], confidence: 0.91 }
    ] }) })
    await f.window([[ADMIN, seed], [MEMBERS[0]!, seed]])
    assert.equal(f.pending(), 1)
    const writable = new DatabaseSync(path.join(f.directory, 'personal-memory.sqlite'))
    try { replacePendingText(writable, text) } finally { writable.close() }
    const visible = await f.send('#群记忆 候选')
    assert.equal(visible.includes(text), allowed, text)
    const reply = await f.send('#群记忆 通过 全部')
    assert.match(reply, allowed ? /已保存 1 条/u : /未处理 1 条/u, text)
    assert.equal(reply.includes(text), allowed)
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM heads').get()?.n, allowed ? 1 : 0, text)
    if (!allowed) {
      assert.equal(f.pending(), 1)
      const denied = await f.send('#群记忆 拒绝 1')
      assert.match(denied, /已拒绝 1 条/u)
      assert.equal(denied.includes(text), false)
      assert.equal(f.pending(), 0)
    }
  }
})

test('old pending proposals cannot piggyback on a new notice or the next implicit approval sweep', async t => {
  for (const { text, allowed } of groupAdmissionCases) {
    let input = seedText(text)
    const f = await harness(t, { candidates: () => [
      { category: '规则', text: input, evidence: ['m1', 'm2'], confidence: 0.91 }
    ] })
    await f.window([[ADMIN, input], [MEMBERS[0]!, input]])
    const wire = replacePendingText(f.canonical.database, text)
    f.notices.length = 0
    input = '本群要求资料统一归档'
    f.clock.now += 7 * 3_600_000
    await f.window([[ADMIN, '本群要求资料统一归档'], [MEMBERS[0]!, '本群要求资料统一归档']])
    assert.equal(f.notices.length, 1)
    assert.equal(f.notices[0]!.includes(text + ' [自动]'), allowed, text)
    assert.match(f.notices[0]!, /2\. 本群要求资料统一归档 /u)
    f.clock.now += 25 * 3_600_000
    f.say(MEMBERS[2]!, '继续聊吧')
    await f.learner.waitForIdle()
    assert.equal(f.heads().some(row => row.text === text), allowed, text)
    assert.equal(f.heads().length, allowed ? 2 : 1, text)
    if (!allowed) assert.equal(f.rows()[0]?.proposal_wire, wire)
  }
})

const noticeDay = 24 * 3_600_000
const firstFact = '本群每周五读历史书'
const secondFact = '本群禁止刷屏'
type NoticeFixture = Awaited<ReturnType<typeof harness>>

async function proposeFact (f: NoticeFixture, fact: string) {
  await f.window([[ADMIN, fact], [MEMBERS[0]!, fact]])
}

async function triggerSweep (f: NoticeFixture, afterMs: number) {
  f.clock.now += afterMs
  f.say(MEMBERS[2]!, '换个话题继续聊吧')
  await f.learner.waitForIdle()
}

function factSequence (...facts: string[]) {
  return () => [{ category: '规则', text: facts.shift(), evidence: ['m1', 'm2'], confidence: 0.91 }]
}

test('a resolved but unconfirmed host notice remains manual in production', async t => {
  const f = await setup(t, { receipt: { status: 'failed', retcode: 1, data: { message_id: 42 } } })
  await f.window()
  assert.equal(f.pending(), 1)
  assert.ok(f.diagnostics.some(item => item.stage === 'notice' && item.outcome === 'failed'))
  assert.doesNotMatch(await f.send('#群记忆 候选'), /将自动保存/u)
  assert.match(await f.send('#群记忆 拒绝 1'), /已拒绝 1 条/u)
})

test('only confirmed notice receipts grant a window and diagnostics never echo the receipt', async t => {
  let read = false
  const unsafe = Object.defineProperty({}, 'message_id', { get () { read = true; return 12 } })
  for (const result of [false, true, undefined, null, {}, 'sent', unsafe, { message_id: '' }, { message_id: 0 },
    { message_id: '0' }, { message_id: 7, messageId: 8 }, { status: 'ok', retcode: 0, data: null },
    { status: 'failed', retcode: 1, message_id: 123, data: { message_id: 123 } }]) {
    const f = await harness(t, { candidates: factSequence(firstFact), notify: () => result })
    await proposeFact(f, firstFact)
    await triggerSweep(f, noticeDay)
    assert.deepEqual([f.learner.inspect().notices, f.heads().length, f.rows().length], [0, 0, 1])
    assert.ok(f.stages.some(item => item.stage === 'notice' && item.outcome === 'failed'))
  }
  assert.equal(read, false)
  for (const result of [{ messageId: 'notice-test' }, { status: 'ok', retcode: 0, data: { message_id: -37 } }]) {
    const f = await harness(t, { candidates: factSequence(firstFact), notify: () => result })
    await proposeFact(f, firstFact)
    await triggerSweep(f, noticeDay)
    assert.deepEqual([f.learner.inspect().notices, f.heads().length], [1, 1])
    assert.doesNotMatch(JSON.stringify(f.stages), /notice-test|message_id|历史书|-37/u)
  }
})

test('notice timing begins at confirmation and repeat announcements never reset an older window', async t => {
  const f = await harness(t, { candidates: factSequence(firstFact, secondFact), notify: () => {
    f.clock.now += 1_234
    return { message_id: 10 }
  } })
  await proposeFact(f, firstFact)
  const firstConfirmed = f.clock.now
  f.clock.now += 7 * 3_600_000
  await proposeFact(f, secondFact)
  const secondConfirmed = f.clock.now
  assert.equal(f.notices.length, 2)
  assert.ok(f.notices[1]!.includes(firstFact) && f.notices[1]!.includes(secondFact))
  await triggerSweep(f, firstConfirmed + noticeDay - 60_000 - f.clock.now)
  assert.equal(f.heads().length, 0)
  await triggerSweep(f, 59_999)
  assert.equal(f.heads().length, 0)
  await triggerSweep(f, 1)
  assert.deepEqual(f.heads().map(row => row.text), [firstFact])
  await triggerSweep(f, secondConfirmed + noticeDay - f.clock.now)
  assert.deepEqual(f.heads().map(row => row.text).sort(), [firstFact, secondFact].sort())
  await triggerSweep(f, noticeDay)
  assert.deepEqual([f.rows('approved').length, f.heads().length, f.learner.inspect().implicitApprovals], [2, 2, 2])
})

test('an amended candidate cannot inherit the first notice even with a matching creation time and ID', async t => {
  const f = await harness(t, { candidates: factSequence(firstFact) })
  await proposeFact(f, firstFact)
  const wire = replacePendingText(f.canonical.database, '本群每周六读历史书')
  await triggerSweep(f, noticeDay)
  assert.equal(f.heads().length, 0)
  assert.equal(f.rows()[0]?.proposal_wire, wire)
})

test('an unconfirmed second notice cannot borrow the earlier deadline', async t => {
  let count = 0
  const f = await harness(t, { candidates: factSequence(firstFact, secondFact), notify: () =>
    ++count === 1 ? { message_id: 100 } : false })
  await proposeFact(f, firstFact)
  f.clock.now += 7 * 3_600_000
  await proposeFact(f, secondFact)
  await triggerSweep(f, noticeDay)
  assert.deepEqual(f.heads().map(row => row.text), [firstFact])
  assert.equal(f.rows().length, 1)
})

test('a pending candidate expires exactly at seven days even with a notice', async t => {
  const f = await harness(t, { candidates: factSequence(firstFact) })
  await proposeFact(f, firstFact)
  await triggerSweep(f, 7 * noticeDay)
  assert.equal(f.heads().length, 0)
  assert.equal(f.rows('approved').length, 0)
})

test('approval re-evaluates conflicts created after proposal including an earlier item in the same sweep', async t => {
  const variation = '本群禁止刷屏第2条'
  const f = await harness(t, { candidates: factSequence(secondFact, variation) })
  await proposeFact(f, secondFact)
  f.clock.now += 7 * 3_600_000
  await proposeFact(f, variation)
  assert.deepEqual(f.rows().map(row => JSON.parse(String(row.proposal_wire)).conflict.state), ['none', 'none'])
  await triggerSweep(f, noticeDay)
  await triggerSweep(f, noticeDay)
  assert.deepEqual(f.heads().map(row => row.text), [secondFact])
  assert.equal(JSON.parse(String(f.rows()[0]!.proposal_wire)).text, variation)
})

test('lost notice state and owner or group switch changes cannot revive a prior window', async t => {
  const { observeGroupLearningSetting } = await import('../../src/runtime/config-persistence.js')
  for (const reset of ['restart', 'group', 'owner', 'learning', 'off', 'unchanged']) {
    let implicit = true
    const f = await harness(t, { candidates: factSequence(firstFact), implicitApproval: () => implicit })
    await proposeFact(f, firstFact)
    if (reset === 'restart') await f.restart()
    if (reset === 'group') {
      const scope = { botInstanceId: 'groupmate-production', accountId: BOT, groupId: GROUP }
      for (const value of [false, true]) {
        f.policy.decide(scope, 'group_memory', value, 'actor:admin', new Date(f.clock.now).toISOString())
      }
    }
    if (reset === 'owner' || reset === 'learning') {
      const key = reset === 'owner' ? 'groupMemoryAutoApprovalEnabled' : 'groupMemoryLearningEnabled'
      observeGroupLearningSetting(key, true, false)
      observeGroupLearningSetting(key, false, true)
    }
    if (reset === 'off') {
      implicit = false
      await triggerSweep(f, 5_000)
      implicit = true
    }
    if (reset === 'unchanged') {
      observeGroupLearningSetting('groupMemoryLearningEnabled', true, true)
      observeGroupLearningSetting('debug', true, false)
    }
    await triggerSweep(f, noticeDay)
    assert.equal(f.heads().length, reset === 'unchanged' ? 1 : 0, reset)
    assert.equal(f.rows().length, reset === 'unchanged' ? 0 : 1, reset)
  }
})

test('after restart a new notice starts a full window even for previously announced items', async t => {
  const f = await harness(t, { candidates: factSequence(firstFact, secondFact) })
  await proposeFact(f, firstFact)
  await f.restart()
  f.clock.now += noticeDay
  await proposeFact(f, secondFact)
  await triggerSweep(f, noticeDay - 1)
  assert.equal(f.heads().length, 0)
  await triggerSweep(f, 1)
  assert.deepEqual(f.heads().map(row => row.text).sort(), [firstFact, secondFact].sort())
})

test('a late host receipt cannot restore a discarded or timed out window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const cancel of ['discard', 'timeout']) {
    let started!: () => void, acknowledge!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const pending = new Promise<void>(resolve => { acknowledge = resolve })
    const f = await harness(t, { candidates: factSequence(firstFact), timeout: 3_000, notify: async () => {
      started()
      await pending
      return { message_id: 42 }
    } })
    const processing = proposeFact(f, firstFact)
    await ready
    if (cancel === 'discard') f.learner.discard(BOT, GROUP)
    else t.mock.timers.tick(3_000)
    await processing
    assert.equal(f.learner.inspect().running, false)
    acknowledge()
    await new Promise<void>(resolve => setImmediate(resolve))
    await triggerSweep(f, noticeDay)
    assert.deepEqual([f.notices.length, f.learner.inspect().notices, f.heads().length], [1, 0, 0], cancel)
    assert.equal(f.rows().length, 1)
  }
})

test('the automatic deadline covers only text that fits completely on a notice line', async t => {
  for (const length of [120, 121]) {
    const text = '本群要求' + '绘'.repeat(length - 6) + '收尾'
    const f = await harness(t, { candidates: factSequence(text) })
    await proposeFact(f, text)
    assert.equal(f.notices.length, 1)
    assert.equal(f.notices[0]!.includes('将自动保存'), length === 120)
    assert.equal(f.notices[0]!.includes('收尾'), length === 120)
    await triggerSweep(f, noticeDay)
    assert.equal(f.heads().length, length === 120 ? 1 : 0)
    assert.equal(f.rows().length, length === 120 ? 0 : 1)
  }
  const text = '本群要求' + '绘'.repeat(115) + '收尾'
  const f = await setup(t, { reply: () => JSON.stringify({ candidates: factSequence(text)() }) })
  await f.window([[ADMIN, text], [MEMBERS[0]!, text]])
  assert.doesNotMatch(f.notices[0]!, /收尾|将自动保存/u)
  assert.match(await f.send('#群记忆 候选'), /收尾/u)
})

async function reviewPair (t: TestContext) {
  const f = await setup(t, { reply: () => JSON.stringify({ candidates: [
    { category: '规则', text: firstFact, evidence: ['m1', 'm2'], confidence: 0.95 },
    { category: '规则', text: secondFact, evidence: ['m3', 'm4'], confidence: 0.95 }
  ] }) })
  await f.window([[ADMIN, firstFact], [MEMBERS[0]!, firstFact], [ADMIN, secondFact], [MEMBERS[0]!, secondFact]])
  assert.equal(f.pending(), 2)
  return f
}

test('a replayed QQ review cannot apply the old ordinal to another proposal', async t => {
  for (const action of ['通过', '拒绝']) {
    const f = await reviewPair(t)
    const command = '#群记忆 ' + action + ' 1'
    assert.match(await f.send(command, ADMIN, 'review-1'), /已(?:保存|拒绝) 1 条/u)
    assert.equal(f.pending(), 1)
    assert.match(await f.send(command, ADMIN, 'review-1'), /已处理|已发生变化/u)
    assert.equal(f.pending(), 1)
    assert.match(await f.send(command, ADMIN, 'review-2'), /已(?:保存|拒绝) 1 条/u)
    assert.equal(f.pending(), 0)
  }
})

test('each batch item checks live administrator role and group lifecycle again before writing', async t => {
  for (const action of ['通过', '拒绝']) {
    for (const failure of ['revoked', 'rejoined']) {
      const f = await reviewPair(t)
      let liveBotChecks = 0
      f.onLookup((id, fresh) => {
        if (id === BOT && fresh) liveBotChecks++
        if (f.pending() === 1) {
          if (failure === 'revoked') f.roles.set(ADMIN, 'member')
          else f.setJoined(1800000000)
        }
      })
      const reply = await f.send('#群记忆 ' + action + ' 全部')
      assert.match(reply, /已(?:保存|拒绝) 1 条/u)
      assert.match(reply, /未处理 1 条/u)
      assert.equal(f.pending(), 1, failure)
      assert.ok(liveBotChecks >= 2)
    }
  }
})

test('two competing reviews of one snapshot yield one decision and leave the other item pending', async t => {
  const f = await reviewPair(t)
  const replies = await Promise.all([f.send('#群记忆 拒绝 1', ADMIN), f.send('#群记忆 通过 1', OTHER_ADMIN)])
  assert.equal(replies.filter(text => /已(?:保存|拒绝) 1 条/u.test(text)).length, 1)
  assert.equal(f.pending(), 1)
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM proposals WHERE state IN ('approved','rejected')").get()?.n, 1)
})

test('an updated target cannot pass a review that selected an earlier revision', async t => {
  const f = await setup(t)
  await f.window()
  const writer = new DatabaseSync(path.join(f.directory, 'personal-memory.sqlite'))
  t.after(() => writer.close())
  let refreshed = 0
  f.onLookup(id => {
    if (id === ADMIN && ++refreshed === 2) replacePendingText(writer, '本群禁止广告')
  })
  const reply = await f.send('#群记忆 通过 1')
  assert.equal(f.pending(), 1)
  assert.match(reply, /未处理 1 条|已发生变化/u)
  assert.equal(f.db.prepare('SELECT count(*) n FROM heads').get()?.n, 0)
})

test('a repeated correction creates exactly one replacement version', async t => {
  const f = await setup(t)
  await f.window()
  assert.match(await f.send('#群记忆 通过 1'), /已保存 1 条/u)
  const id = /@[0-9a-f]{8}/u.exec(await f.send('#群记忆 列表'))![0]
  const command = '#群记忆 更正 ' + id + ' 本群禁止重复刷屏'
  assert.match(await f.send(command, ADMIN, 'correction-1'), /已更正/u)
  const version = () => f.db.prepare('SELECT current_revision FROM heads').get()?.current_revision
  assert.equal(version(), 2)
  await f.send(command, ADMIN, 'correction-1')
  assert.equal(version(), 2)
  assert.match(await f.send('#群记忆 更正 ' + id + ' 本群禁止发广告', ADMIN, 'correction-2'), /已更正/u)
  assert.equal(version(), 3)
  await f.send(command, ADMIN, 'correction-1')
  assert.equal(version(), 3)
  assert.match(await f.send('#群记忆 列表'), /本群禁止发广告/u)
})

test('repeated group commands cannot create extra facts', async t => {
  const f = await setup(t)
  const create = '#群记忆 记住 规则 本群禁止刷屏'
  assert.match(await f.send(create, ADMIN, 'create-1'), /已保存/u)
  await f.send(create, ADMIN, 'create-1')
  assert.equal(f.db.prepare('SELECT count(*) n FROM heads').get()?.n, 1)
})

test('redelivery cannot extend an existing renewal', async t => {
  const f = await setup(t)
  assert.match(await f.send('#群记忆 记住 规则 本群禁止刷屏', ADMIN, 'create-1'), /已保存/u)
  const id = /@[0-9a-f]{8}/u.exec(await f.send('#群记忆 列表'))![0]
  const renew = '#群记忆 续期 ' + id + ' 60'
  assert.match(await f.send(renew, ADMIN, 'renew-1'), /续期/u)
  await f.send(renew, ADMIN, 'renew-1')
  assert.equal(f.db.prepare('SELECT current_revision FROM heads').get()?.current_revision, 2)
})

test('a retried delete-all command cannot delete a fact created after the first deletion', async t => {
  const f = await setup(t)
  f.roles.set(ADMIN, 'owner')
  const command = '#群记忆 删除全部 确认'
  assert.match(await f.send('#群记忆 记住 规则 本群禁止刷屏'), /已保存/u)
  await f.send(command, ADMIN, 'delete-1')
  assert.equal(f.db.prepare('SELECT count(*) n FROM heads').get()?.n, 0)
  assert.match(await f.send('#群记忆 记住 规则 本群禁止发广告'), /已保存/u)
  await f.send(command, ADMIN, 'delete-1')
  assert.match(await f.send('#群记忆 列表'), /本群禁止发广告/u)
})

for (const wait of ['beforeBot', 'beforeExtraction'] as const) {
  test(`a stalled ${wait} cannot pin the group worker after discard or timeout`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    for (const cancel of ['discard', 'timeout']) {
      let started!: () => void, release!: () => void
      const ready = new Promise<void>(resolve => { started = resolve })
      const pending = new Promise<void>(resolve => { release = resolve })
      const f = await harness(t, {
        timeout: 3_000,
        candidates: factSequence(firstFact),
        [wait]: async () => { started(); await pending }
      })
      const processing = proposeFact(f, firstFact)
      await ready
      if (cancel === 'discard') f.learner.discard(BOT, GROUP)
      else t.mock.timers.tick(3_000)
      await new Promise<void>(resolve => setImmediate(resolve))
      const stillRunning = f.learner.inspect().running
      release()
      await processing
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(stillRunning, false, cancel)
      assert.deepEqual([f.rows().length, f.notices.length, f.heads().length], [0, 0, 0])
    }
  })
}

test('group stages count eligible messages, batches, decisions and derived writes separately', async t => {
  const f = await setup(t)
  const count = (event: Parameters<MemoryActivity['count']>[1]) => f.activity.count('group', event)
  f.say(ADMIN, '身份不明', { self_id: 'invalid' })
  f.say(ADMIN, '#群记忆 列表')
  await f.window()
  assert.deepEqual([count('identity'), count('ineligible'), count('buffered'), count('queued')], [1, 1, 19, 1])
  assert.deepEqual([count('extracted'), count('pending'), count('saved')], [1, 1, 0])
  await f.send('#群记忆 通过 1')
  assert.deepEqual([count('saved'), count('indexReady'), count('indexFailed')], [1, 1, 0])
  assert.equal(f.activity.count('personal', 'saved'), 0)
  await f.send('#群记忆 关闭')
  f.say(ADMIN, '这是关闭后的文本')
  assert.equal(count('disabled'), 1)
  const empty = await setup(t, { reply: () => '{"candidates":[]}' })
  await empty.window()
  assert.equal(empty.activity.count('group', 'noFact'), 1)
  assert.equal(empty.activity.count('group', 'extractionFailed'), 0)
  const denied = await setup(t)
  await denied.window()
  await denied.send('#群记忆 拒绝 1')
  assert.equal(denied.activity.count('group', 'notSaved'), 1)
  assert.equal(denied.activity.count('group', 'saved'), 0)
})


test('group authorization needs the bot and actor only, even when a command contains mentions', async t => {
  const f = await setup(t)
  const calls: string[] = []
  f.onLookup(id => calls.push(id))
  await f.send('#群记忆 列表', ADMIN, undefined, { message: [
    { type: 'text', text: '#群记忆 列表' }, { type: 'at', data: { qq: MEMBERS[0] } }
  ] })
  assert.deepEqual(calls, [BOT, ADMIN])
})

test('group memory learning forwards digest reasoning tier, scales output budget, and uses low temperature', async t => {
  const { createGroupMemoryLearningV1 } = await import('../../src/runtime/GroupMemoryLearning.js')
  const { openGroupMemoryPolicyStoreV1 } = await import('../../src/runtime/GroupMemoryPolicy.js')
  const { openSqliteMemoryDatabaseV3 } = await import('../../src/agent/memory/sqlite-memory-database.js')
  const { createSqliteMemoryLifecycleAdapterV1 } = await import('../../src/agent/memory/sqlite-memory-lifecycle.js')
  const { createMemoryLifecyclePortV1 } = await import('../../src/agent/memory/memory-lifecycle-port.js')
  const directory = mkdtempSync(path.join(tmpdir(), 'groupmate-group-learning-tier-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  let now = Date.parse('2026-10-28T01:00:00.000Z')
  const clock = () => new Date(now).toISOString()
  const canonical = openSqliteMemoryDatabaseV3({ location: path.join(directory, 'canonical.sqlite'), now: clock, manifests: [] })
  t.after(() => canonical.close())
  const policy = openGroupMemoryPolicyStoreV1(path.join(directory, 'policy.sqlite'))
  t.after(() => policy.close())
  const adapter = createSqliteMemoryLifecycleAdapterV1({ database: canonical.database, now: clock })
  const lifecycle = createMemoryLifecyclePortV1({ now: clock, execute: adapter.execute })
  const bot = { sendApi: async (_method: string, input: any) => ({ user_id: input.user_id, role: 'member', join_time: 1700000000 }) }

  let activeReasoning: { enabled: boolean; effort?: 'low' | 'high' } = { enabled: true, effort: 'low' }
  const captured: Array<{ outputLimit: number; reasoning: unknown; temperature: number | undefined }> = []
  const learner = createGroupMemoryLearningV1({
    botInstanceId: 'groupmate-production',
    database: canonical.database,
    policy,
    lifecycle,
    bot: () => bot,
    enabled: () => true,
    now: clock,
    limits: { groupCooldownMs: 1_000, groupDailyExtractions: 10 },
    model: {
      model: () => 'test-model',
      reasoning: () => activeReasoning,
      adapter: {
        complete: async request => {
          captured.push({
            outputLimit: request.maxOutputTokens,
            reasoning: request.reasoning,
            temperature: request.temperature
          })
          return turn('{"candidates":[]}')
        }
      }
    }
  })
  t.after(async () => await learner.close())

  let seq = 0
  const sendBatch = async () => {
    for (let i = 0; i < 20; i += 1) {
      learner.observe({
        isGroup: true,
        self_id: BOT,
        group_id: GROUP,
        user_id: MEMBERS[i % 3],
        message_id: `tier-${++seq}`,
        msg: `群内常规讨论第${seq}条`,
        sender: { user_id: MEMBERS[i % 3] }
      })
    }
    await learner.waitForIdle()
    now += 2_000
  }

  await sendBatch()
  activeReasoning = { enabled: true, effort: 'high' }
  await sendBatch()

  assert.deepEqual(captured, [
    { outputLimit: 2_048, reasoning: { enabled: true, effort: 'low' }, temperature: 0.2 },
    { outputLimit: 4_096, reasoning: { enabled: true, effort: 'high' }, temperature: 0.2 }
  ])
})
