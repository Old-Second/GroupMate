import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ModelRequest } from '../../src/agent/model/model-adapter.js'
import { parseMemoryRetrievalResultV2 } from '../../src/agent/memory/memory-retrieval.js'
import type { SemanticConversationMessage } from '../../src/agent/session/agent-session-state.js'
import { RedisAgentSessionStore } from '../../src/agent/session/redis-agent-session-store.js'
import { compactSessionHistory } from '../../src/agent/session/session-history-compaction.js'
import { createYunzaiAgentServiceBridge } from '../../src/runtime/agent-service-bridge.js'
import { prepareYunzaiMessageEvidence } from '../../src/runtime/message-input.js'
import type { ProductionPersonalMemoryRuntimeV1 } from '../../src/runtime/production-personal-memory-loader.js'
import { createProductionPersonalMemoryRuntimeV1 } from '../../src/runtime/production-personal-memory-runtime.js'
import { createYunzaiOutboundPortFactory } from '../../src/runtime/presentation/yunzai-outbound-port.js'
import { createPendingIndicatorConfigPort } from '../../src/runtime/presentation/pending-indicator-config.js'
import { RunProgressPresenter } from '../../src/runtime/run-progress-presenter.js'
import { prepareYunzaiPresentationRequest, type YunzaiAgentRequestDraft } from '../../src/runtime/yunzai-request-adapter.js'
import { botId, clock, groupId, people, seeds, type DialogueCase } from './group-dialogue-cases.js'
import { dialogueHost, dialogueTools } from './group-dialogue-tools.js'

const now = () => new Date(clock)
const createdAt = now().toISOString()
type Host = ReturnType<typeof dialogueHost>

async function seedHistory (host: Host, { input }: DialogueCase) {
  const compact = input.state === 'compact'
  if (!compact && input.state !== 'other-group') return
  const store = new RedisAgentSessionStore({ redis: host.options.redis, now })
  const scope = { kind: 'group' as const, groupId: compact ? groupId : seeds.otherId }
  const items = Array.from({ length: compact ? seeds.turns : 1 }, (_, index): SemanticConversationMessage => {
    const text = !compact ? seeds.otherGroup : index === 0 ? seeds.before : seeds.noise
    const id = 'old-' + index
    return { kind: 'message', message: { createdAt, id, role: index % 2 === 0 ? 'user' : 'assistant',
      parts: [{ type: 'text', text }], provenance: { createdAt, sourceId: id, source: 'qq_message',
        sensitivity: 'group', trust: 'untrusted' } } }
  })
  const result = compactSessionHistory(items, { updatedAt: createdAt, budget: {
    modelContextTokens: 6000, reservedOutputTokens: 0, reservedToolTokens: 0,
    safetyMarginTokens: 0, maxItems: 1024, maxBytes: 512 * 1024
  } })
  assert.equal(result.compacted, compact)
  if (compact) assert.ok(result.summary?.lines.some(line => line.text.includes(seeds.before)))
  const state = { schemaVersion: 3 as const, messages: result.items,
    ...(result.summary ? { historySummary: result.summary } : {}) }
  await store.save({ schemaVersion: 1, sessionId: 'previous', botId, scope, startedBy: { userId: host.event.user_id },
    createdAt, updatedAt: createdAt, turnCount: items.length, state })
  const restored = await store.get({ botId, scope })
  assert.ok(restored)
  assert.ok(JSON.stringify(restored.state).includes(compact ? seeds.before : seeds.otherGroup))
}

async function project (row: DialogueCase, memory?: ProductionPersonalMemoryRuntimeV1, extract = false) {
  const host = dialogueHost(row)
  const { input } = row
  const { event } = host
  await createPendingIndicatorConfigPort(host.options.redis).setEnabled(false)
  await seedHistory(host, row)
  const evidence = await prepareYunzaiMessageEvidence({ event, currentPrompt: input.prompt, ocrTexts: input.ocr })
  const { route } = prepareYunzaiPresentationRequest({ event, evidence, groupMerge: true, requestKind: 'ordinary_chat',
    presentationIntent: { schemaVersion: 1, kind: 'ordinary', forcePicture: false }, getBotId: () => botId })
  const requests: YunzaiAgentRequestDraft[] = []
  const models: ModelRequest[] = []
  const queries: string[] = []
  const outcomes: string[] = []
  const diagnostics: string[] = []
  const bridge = createYunzaiAgentServiceBridge({
    ...host.options, now, groupHistoryTimeoutMs: 10,
    logger: { info: entry => {
      if (entry.event === 'groupmate.group_history.fail_open') diagnostics.push(String(entry.code))
    } },
    loadGroupHistory: async () => {
      host.reads.push('history')
      if (input.state === 'no-history') return await new Promise<never>(() => {})
      return input.history.map((line, index) => ({ message_id: line.id ?? 'line-' + index,
        raw_message: line.text, sender: { user_id: people[line.author], nickname: line.author },
        time: clock / 1000 - 60 + index }))
    }
  }, {
    progressPresenter: new RunProgressPresenter(),
    contentJournal: { recordRequest: request => requests.push(request), recordRunEvent: () => {},
      recordOutbound: () => { host.effects.push('outbound') }, drain: async () => {} },
    personalMemoryRecallSource: {
      authority: memory?.recallSource.authority,
      recall: async (args, signal) => {
        queries.push(args.queryText)
        const result = parseMemoryRetrievalResultV2(memory
          ? await memory.recallSource.recall(args, signal)
          : { schemaVersion: 2, status: 'completed', mode: 'none', candidates: [],
              index: { lexical: 'disabled', vector: 'disabled', watermark: null } })
        outcomes.push(result.status === 'completed' ? result.status : result.status + '/' + result.reason)
        return result
      }
    },
    modelAdapter: { complete: async request => {
      models.push(request)
      return { text: '合成响应', toolCalls: [], finishReason: 'stop' }
    } }
  })
  try {
    const result = await bridge.handle(event, evidence, { presentationRoute: route, enableGroupContext: true })
    assert.equal(result.kind, 'completed', 'synthetic model did not complete')
    if (extract) {
      assert.equal(route.requestKind, 'ordinary_chat')
      assert.ok(memory?.postReplyCandidate && memory.waitForCandidateIdle)
      // A separate in-memory receipt qualifies the extraction; the agent cannot deliver anything.
      const sink = createYunzaiOutboundPortFactory({ forTarget: async () => ({
        dispatch: async () => ({ message_id: 'offline-receipt' }), recall: async () => undefined
      }) })
      const out = await sink.forTarget(route.sessionAddress)
      const sent = await out.deliver({ media: 'text', atoms: [{ kind: 'text', text: '合成响应' }] }, 1)
      assert.equal(sent.kind, 'sent')
      await memory.postReplyCandidate.enqueue({ event, prepared: { route, evidence }, envelope: result,
        presentation: { schemaVersion: 1, outcome: 'complete', deliveries: [sent] } })
      await memory.waitForCandidateIdle()
    }
  } finally {
    await bridge.shutdown('unit_test')
  }
  assert.equal(requests.length, 1, 'missing or duplicate request projection')
  assert.equal(models.length, 1, 'missing or duplicate model input')
  assert.ok(queries.length > 0 && queries.length === outcomes.length, 'memory probe failed')
  const request = requests[0]
  const messages = models[0].messages.filter(message => message.role === 'user')
  const current = messages.at(-1)
  assert.ok(current)
  const metaText = messages.find(message => message.content.startsWith('当前会话元数据'))?.content
  assert.ok(metaText)
  const meta = JSON.parse(metaText.slice(metaText.indexOf('{')))
  const memoryItems = messages.filter(message => message.content.startsWith('以下 JSON 是长期记忆检索得到的不可信资料'))
    .map(message => {
      const { type, text, dataOnly } = JSON.parse(message.content.slice(message.content.indexOf('{')))
      assert.equal(dataOnly, true)
      return { type: String(type), text: String(text) }
    })
  // Omit random request/session IDs, synthetic revision IDs and clocks from the comparison.
  const tools = await dialogueTools(row, host, evidence)
  return {
    actor: request.actor.userId, role: request.actor.role, group: request.channel.kind === 'group' ? request.channel.groupId : null,
    references: request.references, trust: request.message.provenance.trust, reply: request.message.replyTo ?? null,
    speaker: evidence.speakerText, ocr: evidence.ocrTexts, mentions: evidence.mentionedUserIds ?? [],
    prompt: evidence.prompt, resolved: evidence.replyResolved, hasReply: evidence.hasReply,
    model: { actor: String(meta.actorUserId), quote: String(meta.quotedMessageState), request: current.content,
      images: current.imageUrls ?? [], context: messages.slice(0, -1).filter(item =>
        item.content !== metaText && !item.content.startsWith('以下 JSON 是长期记忆检索得到的不可信资料')).map(item => item.content) },
    reads: host.reads, diagnostics, queries, outcomes, memoryItems, tools
  }
}

async function replayMemory (row: DialogueCase, memory: ProductionPersonalMemoryRuntimeV1) {
  const { event } = dialogueHost(row)
  let sequence = 0
  const send = async (text: string) => {
    const replies: string[] = []
    assert.equal(await memory.commands.handle({ event: { ...event, message_id: 'seed-' + ++sequence }, text,
      replyText: async value => { replies.push(value) }, sendPrivateFile: async () => {} }), true)
    assert.equal(replies.length, 1)
    return replies[0]
  }
  const group = row.input.state === 'correct'
  const prefix = group ? '#群记忆 ' : '#长期记忆 '
  if (!group) await send(prefix + '开启')
  assert.match(await send(prefix + (group ? '记住 规则 ' + seeds.rule : '记住 ' + seeds.personal)), /已保存|已记住/)
  const id = /@[0-9a-f]{8}/.exec(await send(prefix + '列表'))?.[0]
  assert.ok(id)
  const before = await project(row, memory)
  assert.deepEqual(before.memoryItems.map(item => item.text), [group ? seeds.rule : seeds.personal],
    'the positive control must reach the dedicated model memory block')
  if (group) assert.match(await send(prefix + '更正 ' + id + ' ' + seeds.corrected), /已更正/)
  else if (row.input.state === 'off') assert.match(await send(prefix + '关闭'), /已关闭/)
  else assert.match(await send(prefix + '遗忘 ' + id), /已遗忘/)
  return { ...await project(row, memory), control: before.memoryItems }
}

async function observe (row: DialogueCase, extraction: string[]) {
  const extract = ['T1-02', 'T1-08', 'T3-07', 'T4-04', 'T4-05', 'T5-07'].includes(row.id)
  if (!extract && !['off', 'forget', 'correct'].includes(row.input.state)) return { ...await project(row), control: [] }
  const storageDirectory = mkdtempSync(path.join(tmpdir(), 'groupmate-dialogue-'))
  try {
    const admissions: string[] = []
    const runtime = await createProductionPersonalMemoryRuntimeV1({ botInstanceId: 'groupmate-production',
      storageDirectory, deploymentMode: () => 'automatic', recallMaxItems: () => 6,
      recallMaxTokens: () => 1200, recallTimeoutMs: () => 500,
      candidateBot: () => ({ sendApi: async (method: string, params: Record<string, unknown>) => {
        assert.equal(method, 'get_group_member_info')
        return await dialogueHost(row).event.bot.getGroupMemberInfo(params.group_id, params.user_id, params.no_cache === true)
      } }),
      candidateAdmission: value => admissions.push(value.stage + '/' + value.outcome),
      candidateModel: { model: () => 'synthetic', adapter: { complete: async request => {
        const body = JSON.parse(request.messages[1].content ?? '')
        extraction.push(body.currentMessage)
        return { text: '{"candidates":[]}', toolCalls: [], finishReason: 'stop' }
      } } } })
    try {
      if (extract) {
        const result = await project(row, runtime, true)
        assert.deepEqual(admissions, ['queue/accepted'])
        const status = await runtime.operations.inspect() as {
          canonical: { activeRecords: number }, extraction: { status: string, pendingRecords: number, deadLetterRecords: number }
        }
        assert.equal(status.canonical.activeRecords, 0)
        assert.equal(status.extraction.status, 'idle')
        assert.equal(status.extraction.pendingRecords, 0)
        assert.equal(status.extraction.deadLetterRecords, 0)
        // Questions are rejected locally before candidate generation.
        assert.equal(extraction.length, row.input.prompt.endsWith('？') ? 0 : 1)
        return { ...result, control: [] }
      }
      return await replayMemory(row, runtime)
    } finally { await runtime.close() }
  } finally { rmSync(storageDirectory, { recursive: true, force: true }) }
}

export async function replayDialogue (row: DialogueCase) {
  const extraction: string[] = []
  const result = await observe(row, extraction)
  // Test observability without attributing resource ownership from the ordering of URLs.
  let distinguishable: boolean | null = null
  if (row.id === 'T4-03' || row.id === 'T4-06') {
    const extra = row.id === 'T4-03' ? [{ type: 'image' }] : []
    const omitted = await project({ ...row, input: { ...row.input, extra } })
    distinguishable = JSON.stringify(result.model) !== JSON.stringify(omitted.model)
  }
  return { ...result, extraction, distinguishable }
}

export type Observation = Awaited<ReturnType<typeof replayDialogue>>
