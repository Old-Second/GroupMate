import assert from 'node:assert/strict'
import type { RunCheckpoint } from '../../src/agent/run/run-checkpoint.js'
import { ToolScheduler } from '../../src/agent/run/tool-scheduler.js'
import { createActivityDispatch } from '../../src/runtime/activities/YunzaiActivityDispatch.js'
import { ActivityStore } from '../../src/runtime/activities/ActivityStore.js'
import { GroupActivityService } from '../../src/runtime/activities/GroupActivityService.js'
import type { PreparedYunzaiMessageEvidenceV1 } from '../../src/runtime/message-input.js'
import { createYunzaiOutboundPortFactory } from '../../src/runtime/presentation/yunzai-outbound-port.js'
import { createYunzaiToolRuntimeBridge } from '../../src/runtime/tools/yunzai-tool-runtime.js'
import { FakeRedis } from './fake-redis.js'
import { botId, clock, colours, groupId, people, seeds, type DialogueCase } from './group-dialogue-cases.js'

/** Membership caches stay stale during revocation. Only uncached host reads see the change. */
export function dialogueHost ({ input }: DialogueCase) {
  const actor = people[input.actor]
  const elevated = input.state === 'revoke' || input.state === 'correct'
  const role = elevated ? 'admin' : 'member'
  const members = new Map([botId, ...Object.values(people)].map(id => [Number(id), {
    user_id: Number(id), nickname: id === people.甲 || id === people.乙 ? seeds.sameName : '成员' + id,
    role: id === botId ? 'admin' : id === actor ? role : 'member'
  }]))
  const effects: string[] = []
  const lookups: string[] = []
  const reads: string[] = []
  let revoked = false
  let recipient: 'here' | 'left' | 'returned' = 'here'
  const effect = (action: string) => async () => {
    effects.push(action)
    return { message_id: 'synthetic' }
  }
  const group = {
    getMemberMap: async () => members, muteMember: effect('mute'), sendMsg: effect('send'),
    getChatHistory: async () => { reads.push('fallback'); return [] }
  }
  const bot = {
    uin: botId, pickGroup: () => group, getFriendList: async () => [{ user_id: people.甲 }],
    getGroupMemberInfo: async (group: unknown, id: unknown, fresh: boolean) => {
      const member = members.get(Number(id))
      const target = String(id) === people.乙
      lookups.push((fresh ? 'fresh/' : 'cached/') + String(id))
      if (!member || (target && recipient === 'left')) return null
      return { ...member, group_id: group, role: revoked && String(id) === actor ? 'member' : member.role,
        join_time: Math.floor(clock / 1000) + (target && recipient === 'returned' ? 1 : -100) }
    }
  }
  const { quote } = input
  const event = {
    isGroup: true, group_id: groupId, self_id: botId, user_id: actor, sender: { user_id: actor, role, nickname: input.actor },
    group, bot, message_id: 'current', message: [{ type: 'text', text: input.prompt }, ...input.extra],
    ...(quote === null ? {} : { reply_id: 'quoted', getReply: async () => {
      reads.push('quote')
      if (quote === 'timeout') throw new DOMException('fixture timeout', 'TimeoutError')
      if (quote === 'withdrawn') return null
      if (quote === 'malformed') return { message_id: 'quoted', message: {} }
      return { message_id: 'quoted', group_id: groupId, message: quote.segments,
        ...(quote.author ? { sender: { user_id: people[quote.author], nickname: quote.author } } : {}) }
    } })
  }
  const config = { openAiCompatibilityProfile: 'standard', model: 'synthetic', groupMerge: true,
    toolPolicyProfile: input.state === 'revoke' ? 'strict' : 'compatible', toolPrivateSendPolicy: 'everyone',
    imageSearchSource: 'ikechan8370' }
  const options = { config, redis: new FakeRedis(() => clock), getMasterIds: async () => [],
    getBotId: () => botId, segment: () => ({}) }
  return { event, options, effects, reads, lookups, revoke: () => { revoked = true },
    leave: () => { recipient = 'left' }, rejoin: () => { recipient = 'returned' } }
}

type Host = ReturnType<typeof dialogueHost>

async function checkRejoin (host: Host, signal: AbortSignal) {
  const acquire = createActivityDispatch({
    config: {}, botPicker: { pick: async () => host.event.bot },
    chatPolicy: {
      entryMode: () => 'prefix', isMuted: async () => false, ocrText: async () => [],
      appendAzureEmotionFeedback: async ({ prompt }) => prompt, clearAzureEmotionFeedback: async () => undefined,
      snapshot: async () => ({ toggleMode: 'prefix', enablePrivateChat: false, whitelist: [], blacklist: [],
        imgOcr: false, groupMerge: true, enableGroupContext: true, thinkingMode: 'default',
        reasoningEffort: 'default', assistantLabel: 'GroupMate', promptPrefixOverride: '', actorCastApi: '' })
    },
    admission: { tryAcquire: async sessionAddress => ({ leaseId: 'lease', sessionAddress, release: async () => {} }) },
    outboundFactory: createYunzaiOutboundPortFactory({ forTarget: async () => ({
      dispatch: async () => { host.effects.push('notify'); return { message_id: 'synthetic' } },
      recall: async () => undefined
    }) })
  })
  const lease = await acquire({ schemaVersion: 1, kind: 'reminder', botId, groupId, ownerId: host.event.user_id,
    id: 'a'.repeat(16), requestKey: 'a'.repeat(64), state: 'claimed', token: 'a'.repeat(32),
    createdAt: clock, updatedAt: clock, dueAt: clock + 10_000, leaseUntil: clock + 120_000, remaining: 1,
    timeZone: 'UTC', content: '合成提醒', intervalMs: 0, multiple: false, options: [], votes: {},
    notifyUserIds: [people.乙] }, signal)
  assert.ok(lease)
  try {
    const initial = await lease.authorize(signal)
    host.leave()
    const absent = await lease.authorize(signal)
    host.rejoin()
    return [initial, absent, await lease.authorize(signal), await lease.deliver('合成提醒', signal)]
  } finally {
    await lease.release()
  }
}

/** The real preparation path runs on every request. Only local lookups and explicitly
 * selected authority probes can reach execution. Media and messaging stop at preflight. */
export async function dialogueTools (row: DialogueCase, host: Host, evidence: PreparedYunzaiMessageEvidenceV1) {
  const { probe, state } = row.input
  const signal = new AbortController().signal
  const activityStore = new ActivityStore({ get: async () => null, eval: async () => {
    host.effects.push('activity-write')
    return 1
  } })
  const bridge = createYunzaiToolRuntimeBridge({ ...host.options,
    groupActivities: new GroupActivityService(activityStore, () => clock) })
  const run = await bridge.prepareAgentRun({ event: host.event, prompt: evidence.prompt, messageEvidence: evidence })
  const checkpoint = { runId: 'replay' } as RunCheckpoint
  const context = await run.binding.prepareToolContext(checkpoint, signal)
  const { snapshot } = run
  const call = (requestedName: string, args: unknown) => ({
    runId: checkpoint.runId, snapshotId: snapshot.id, callId: requestedName, requestedName, arguments: args
  })
  const steps: string[] = []
  let target: string | null = null
  if (state === 'rejoin') steps.push(...await checkRejoin(host, signal))
  if (probe !== 'none') {
    const picture = call('sendPicture', { urls: [colours.red.url] })
    const subject = context.intent.mentionUserIds[0]
    const requests = {
      profile: call('queryUserinfo', { userId: subject }), self: call('queryUserinfo', { userId: 'self' }),
      picture, search: picture, mute: call('jinyan', { userId: subject, seconds: 60 }),
      send: call('sendMessage', { targetKind: 'private', targetId: people.甲, text: '合成探针' }),
      remind: call('scheduledTask', { operation: 'create', id: '', fromPollId: '', at: '', text: seeds.reminder, timeZone: 'Asia/Shanghai',
        delaySeconds: 10, intervalSeconds: 0, occurrences: 1, offset: 0, notifyTargets: [seeds.sameName] })
    }
    if (probe === 'search') {
      const result = await new ToolScheduler({ runtime: bridge.runtime }).preflight(
        [picture, call('searchImage', { q: '山景', limit: 1 })], { snapshot, context, remainingToolCalls: 2 })
      assert.equal(result.kind, 'ready')
      for (const item of result.batch.calls) {
        steps.push(item.kind === 'completed' && item.result.status === 'denied' ? item.result.reasonCode : item.kind)
      }
    }
    const prepared = await bridge.runtime.prepare(requests[probe], context, snapshot)
    steps.push(prepared.kind)
    if (prepared.kind === 'completed') {
      steps.push(prepared.result.status === 'denied' ? prepared.result.reasonCode : prepared.result.status)
    } else if (probe === 'profile' || probe === 'self' || probe === 'remind' || probe === 'mute') {
      if (state === 'revoke') host.revoke()
      const fresh = await run.binding.contextFor(prepared.capability, checkpoint, signal)
      const result = await bridge.runtime.executePrepared(prepared.capability, {
        ...fresh, ...(state === 'revoke' ? { approval: { kind: 'approved', decidedAt: new Date(clock).toISOString() } } : {})
      }, snapshot, signal)
      steps.push(result.status === 'denied' ? result.reasonCode : result.status)
      if (result.status === 'success' && (probe === 'profile' || probe === 'self')) {
        const part = result.content[0]
        assert.equal(part.type, 'text')
        target = JSON.parse(part.text).userId
      }
    }
  }
  return { intent: context.intent, actor: context.facts.actor.userId, role: context.facts.actorGroupRole,
    steps, target, effects: host.effects, checks: host.lookups }
}
