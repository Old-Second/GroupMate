import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CONTEXT_ARTIFACT_SAFE_PREFIX, MAX_CONTEXT_ARTIFACT_CONTENT_BYTES } from '../../src/agent/context/context-span.js'
import { estimateModelMessagesTokens } from '../../src/agent/context/context-token-estimator.js'
import type { ModelRequest } from '../../src/agent/model/model-adapter.js'
import { MODEL_TURN_CAPACITY_LIMITS } from '../../src/agent/run/model-turn-capacity.js'
import { agentSessionCodec } from '../../src/agent/session/agent-session-codec.js'
import type { AgentSessionState, CanonicalConversationItem } from '../../src/agent/session/agent-session-state.js'
import { agentSessionKey, RedisAgentSessionStore } from '../../src/agent/session/redis-agent-session-store.js'
import {
  compactSessionHistory,
  DEFAULT_SESSION_HISTORY_COMPACTION_POLICY as policy
} from '../../src/agent/session/session-history-compaction.js'
import { createSessionHistorySummary, historySummaryMessages } from '../../src/agent/session/session-history-summary.js'
import { createYunzaiAgentServiceBridge } from '../../src/runtime/agent-service-bridge.js'
import { availableInputTokens, deriveContextBudget } from '../../src/runtime/context-budget-policy.js'
import { prepareYunzaiMessageEvidence } from '../../src/runtime/message-input.js'
import { CONTEXT_ESTIMATE_GUARD_FACTOR } from '../../src/runtime/run-context-planner.js'
import { RunProgressPresenter } from '../../src/runtime/run-progress-presenter.js'
import { prepareYunzaiPresentationRequest } from '../../src/runtime/yunzai-request-adapter.js'
import { FakeRedis } from '../helpers/fake-redis.js'

const createdAt = '2026-10-21T01:00:00.000Z'
const windowSize = 131_072
const apiMaxToken = 4_096
const budget = deriveContextBudget({ contextWindowTokens: windowSize, maxOutputTokens: apiMaxToken })
const highWater = Math.floor(availableInputTokens(budget) * policy.triggerPercent / 100)
const address = { botId: 'bot', scope: { kind: 'group_user', groupId: 'room', userId: 'actor' } } as const
const dialogue = {
  protocol: ['帮我查甲和乙。', '我来查。', '甲和乙的结果不要混在一起。', '分开列出。'],
  correction: ['甲和乙原定周二参加。', '收到。', '更正：甲不参加，乙改为周四参加。', '已了解更正。'],
  role: ['甲：我负责主持。', '我来计时。', '乙：我负责记录，不是主持。', '知道了。'],
  restart: ['甲：之前讨论的是红色。', '收到。', '甲：重启后沿用蓝色，红色已取消。', '好的。']
} as const
type Scenario = keyof typeof dialogue

function message (index: number, text: string): CanonicalConversationItem {
  const id = `history-${index}`
  return { kind: 'message', message: { id, role: index % 2 === 0 ? 'user' : 'assistant',
    parts: [{ type: 'text', text }], createdAt, provenance: { source: 'qq_message',
      trust: 'untrusted', sensitivity: 'group', sourceId: id, createdAt } } }
}

function protocol (id: string): CanonicalConversationItem {
  const calls = ['a', 'b'].map(key => ({ callId: `${id}-${key}`, name: 'search', arguments: { key } }))
  return { kind: 'provider_protocol_span', id, profileId: 'standard', profileVersion: 1, createdAt,
    messages: [
      { role: 'assistant', content: null, toolCalls: calls },
      ...calls.map(({ callId }) => ({ role: 'tool' as const, toolCallId: callId, content: `外部结果 ${callId}` }))
    ] }
}

function tokens (item: unknown): number {
  return Math.ceil(Buffer.byteLength(JSON.stringify(item), 'utf8') / 4)
}

function size (items: readonly CanonicalConversationItem[]): number {
  return items.reduce((sum, item) => sum + tokens(item), 0)
}

function historyAt (target: number, scenario: Scenario) {
  const summary = scenario === 'restart'
    ? createSessionHistorySummary(undefined, [message(100, '保留早先摘要。')], createdAt)
    : undefined
  const summaryTokens = summary === undefined ? 0 : tokens(historySummaryMessages(summary))
  const fixed = new Map<number, string>(dialogue[scenario].map((line, i) => [48 + i, line]))
  fixed.set(78, '最后的问题。')
  fixed.set(79, '最后的答复。')
  const base = Array.from({ length: 80 }, (_, i) => message(i, fixed.get(i) ?? '段落'))
  const extraTokens = scenario === 'protocol' ? tokens(protocol('old')) + tokens(protocol('recent')) : 0
  let remaining = target - summaryTokens - size(base) - extraTokens
  let chunks = base.length - fixed.size
  const items: CanonicalConversationItem[] = []
  for (const [i, item] of base.entries()) {
    if (scenario === 'protocol' && (i === 49 || i === 79)) items.push(protocol(i === 49 ? 'old' : 'recent'))
    if (fixed.has(i)) items.push(item)
    else {
      const part = Math.floor(remaining / chunks--)
      remaining -= part
      items.push(message(i, '段落' + '文x'.repeat(part)))
    }
  }
  assert.equal(size(items) + summaryTokens, target)
  return { items, summary }
}

async function replay (state: AgentSessionState, requestId: string) {
  const redis = new FakeRedis(() => Date.parse(createdAt))
  const record = { ...address, schemaVersion: 1 as const, startedBy: { userId: address.scope.userId },
    sessionId: 'history', state, createdAt, updatedAt: createdAt, turnCount: 40 }
  // Start a fresh production bridge from the serialized record in each case.
  await new RedisAgentSessionStore({ redis }).save(record)
  const key = agentSessionKey(address)
  assert.equal(await redis.ttl(key), -1)
  const fromDisk = await new RedisAgentSessionStore({ redis }).get(address)
  assert.deepEqual(fromDisk?.state, state)
  const prompt = `请继续 ${requestId}`
  const event = { self_id: address.botId, user_id: address.scope.userId, group_id: address.scope.groupId,
    bot: { uin: address.botId, getGroupMemberInfo: async (_group: unknown, user: unknown) =>
      ({ user_id: user, role: 'member' }) },
    isGroup: true, message_id: requestId, msg: prompt, message: [{ type: 'text', text: prompt }],
    group: { name: '合成历史', getChatHistory: async () => [],
      getMemberMap: async () => new Map(['bot', 'actor'].map(user => [user, { user_id: user, role: 'member' }])) } }
  const evidence = await prepareYunzaiMessageEvidence({ event, currentPrompt: prompt, ocrTexts: [] })
  const getBotId = () => address.botId
  const { route } = prepareYunzaiPresentationRequest({ event, evidence, groupMerge: false, getBotId,
    requestKind: 'ordinary_chat', presentationIntent: { schemaVersion: 1, kind: 'ordinary', forcePicture: false } })
  assert.deepEqual(route.sessionAddress, address)
  const requests: ModelRequest[] = []
  const bridge = createYunzaiAgentServiceBridge({
    config: { openAiCompatibilityProfile: 'standard', model: 'fixture-model', toolPolicyProfile: 'compatible',
      apiContextWindowTokens: windowSize, apiMaxToken },
    getBotId, getMasterIds: async () => [], segment: () => ({}), redis,
    now: () => new Date(createdAt)
  }, {
    progressPresenter: new RunProgressPresenter(),
    modelAdapter: { complete: async request => {
      requests.push(request)
      return { text: '本轮已收到。', finishReason: 'stop', toolCalls: [] }
    } }
  })
  try {
    const result = await bridge.handle(event, evidence, { presentationRoute: route })
    assert.equal(result.kind, 'completed')
    assert.equal(requests.length, 1)
    const request = requests[0]!
    const stored = await new RedisAgentSessionStore({ redis }).get(address)
    assert.ok(stored)
    assert.equal(stored.turnCount, record.turnCount + 1)
    assert.equal(await redis.ttl(key), -1)
    const schema = request.tools.map(tool => ({ type: 'function', function: tool }))
    const input = estimateModelMessagesTokens(request.messages)
    const guarded = (input + (schema.length === 0 ? 0 : tokens(schema))) * CONTEXT_ESTIMATE_GUARD_FACTOR
    assert.ok(guarded + request.maxOutputTokens + MODEL_TURN_CAPACITY_LIMITS.safetyMarginTokens <= windowSize)
    assert.ok(input <= availableInputTokens(budget))
    assert.ok(Buffer.byteLength(JSON.stringify(request)) <= budget.maxBytes)
    assert.equal(request.messages[0]?.role, 'system')
    assert.ok(request.messages.at(-1)?.content?.includes(prompt))
    const transcript = request.messages.flatMap(item => {
      if (!item.content?.startsWith(CONTEXT_ARTIFACT_SAFE_PREFIX)) return [{ role: item.role, text: item.content }]
      assert.equal(item.role, 'user')
      const body = item.content.slice(CONTEXT_ARTIFACT_SAFE_PREFIX.length)
      assert.ok(Buffer.byteLength(body) <= MAX_CONTEXT_ARTIFACT_CONTENT_BYTES)
      assert.match(body, /^历史对话节选摘要/)
      const rows = JSON.parse(body.slice(body.indexOf('\n') + 1)) as {
        role: 'assistant' | 'user'; excerpt: string; sourceSpanId: string
      }[]
      assert.ok(rows.every(row => row.sourceSpanId.length > 0))
      return rows.map(row => ({ role: row.role, text: row.excerpt }))
    })
    assert.equal(transcript.find(item => item.text === '最后的答复。')?.role, 'assistant')
    assert.equal(transcript.find(item => item.text === '最后的问题。')?.role, 'user')
    const bytes = Buffer.byteLength(agentSessionCodec.encode(record))
    const nextBytes = Buffer.byteLength(agentSessionCodec.encode(stored))
    return { messages: request.messages, transcript, bytes, nextBytes, input, guarded, next: stored.state }
  } finally { await bridge.shutdown('offline') }
}

for (const scenario of Object.keys(dialogue) as Scenario[]) {
  for (const delta of [-1, 0, 1]) {
    test(`long session ${scenario} at high water ${delta > 0 ? '+' : ''}${delta}`, async () => {
      const { items, summary } = historyAt(highWater + delta, scenario)
      const folded = compactSessionHistory(items, { budget, summary, updatedAt: createdAt })
      assert.equal(folded.compacted, delta > 0)
      const share = size(folded.items) / size(items)
      if (delta > 0) {
        assert.ok(share >= 0.30 && share <= 0.40, `retained ${share}`)
        assert.ok(folded.summary)
        assert.ok(folded.summary.lines.reduce((n, line) => n + Array.from(line.text).length, 0) <= policy.summaryMaxChars)
        assert.equal(folded.summary.coveredItems + folded.items.length, items.length + (summary?.coveredItems ?? 0))
        assert.deepEqual(folded.items, items.slice(-folded.items.length))
      } else assert.equal(share, 1)
      const state: AgentSessionState = { schemaVersion: 3, messages: folded.items,
        ...(folded.summary === undefined ? {} : { historySummary: folded.summary }) }
      const { messages, transcript, bytes, nextBytes, input, guarded, next } = await replay(state, 'first')
      // Appending a terminal turn to an exact or just-below threshold history
      // must fold it. A previously folded history must remain stable instead.
      if (delta <= 0) {
        assert.ok(nextBytes < bytes)
        assert.ok((next.historySummary?.coveredItems ?? 0) > (summary?.coveredItems ?? 0))
      } else {
        assert.ok(nextBytes > bytes)
        assert.deepEqual(next.historySummary, state.historySummary)
      }
      const text = messages.map(item => item.content).join('\n')
      const [before, reply, after] = dialogue[scenario]
      assert.ok(text.includes(before) && text.includes(reply) && text.includes(after), scenario)
      assert.ok(text.indexOf(before) < text.indexOf(after))
      if (delta > 0) {
        assert.match(text, /用户（[^）]+）：[^\n]+/)
        assert.match(text, /助手（[^）]+）：[^\n]+/)
        assert.ok(text.includes(`：${after}`))
        assert.ok(text.includes('已确认摘要。'))
      } else {
        assert.equal(transcript.find(item => item.text === after)?.role, 'user')
        assert.equal(transcript.find(item => item.text === reply)?.role, 'assistant')
      }
      if (scenario === 'protocol') {
        const results = messages.filter(item => item.role === 'tool').map(item => item.toolCallId)
        const calls = messages.flatMap(item => item.role === 'assistant' ? (item.toolCalls ?? []).map(call => call.callId) : [])
        assert.deepEqual(calls, delta > 0 ? ['recent-a', 'recent-b'] : ['old-a', 'old-b', 'recent-a', 'recent-b'])
        assert.deepEqual(results, calls)
        if (delta > 0) assert.match(text, /工具（[^）]+）：外部结果 old-a/)
      }
      if (scenario === 'restart') {
        const twin = await replay(state, 'second')
        const end = messages.findIndex(item => item.content?.includes('最后的答复。')) + 1
        assert.ok(end > 2)
        assert.deepEqual(twin.messages.slice(0, end), messages.slice(0, end))
        if (delta > 0) {
          assert.ok(text.includes('保留早先摘要。'))
          const afterAppend = await replay(next, 'third')
          assert.deepEqual(afterAppend.messages.slice(0, end), messages.slice(0, end))
        }
      }
      assert.ok(input > 0 && guarded >= input)
    })
  }
}
