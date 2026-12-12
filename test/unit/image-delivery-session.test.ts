import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ModelRequest } from '../../src/agent/model/model-adapter.js'
import { createYunzaiAgentServiceBridge } from '../../src/runtime/agent-service-bridge.js'
import { createPendingIndicatorConfigPort } from '../../src/runtime/presentation/pending-indicator-config.js'
import { RunProgressPresenter } from '../../src/runtime/run-progress-presenter.js'
import { prepareYunzaiPresentationRequest } from '../../src/runtime/yunzai-request-adapter.js'
import type { ToolResult } from '../../src/agent/tools/tool-result.js'
import { toolResultForModel } from '../../src/agent/tools/tool-result.js'
import { botId, groupId } from '../helpers/group-dialogue-cases.js'
import {
  avatar, first, second, thumbnail, source, imageSession, search, send
} from '../helpers/image-delivery-session.js'

type Session = Awaited<ReturnType<typeof imageSession>>

function confirmed (s: Session, result: ToolResult, urls: string[], partial = false) {
  assert.equal(result.status, 'success')
  assert.equal(result.effect, 'visible')
  assert.equal(result.retryable, false)
  assert.deepEqual(s.deliveries, urls)
  assert.deepEqual(s.targets, urls.map(() => ({ botId, scope: { kind: 'group', groupId } })))
  assert.equal(toolResultForModel(result), '已发送 ' + urls.length + ' 张图片' +
    (partial ? '，其余图片暂时无法发送。' : '。'))
}

async function denied (s: Session, ...urls: string[]) {
  const before = s.log.slice()
  const [result] = await s.turn(send(...urls))
  assert.equal(result.status, 'denied')
  assert.equal(result.effect, 'none')
  assert.equal(result.retryable, false)
  assert.deepEqual(s.log, before)
  assert.doesNotMatch(toolResultForModel(result), /https?:|已发送/)
}

for (const variant of ['text', 'attachment', 'duplicate'] as const) {
  test('I1 explicit current picture ' + variant, async () => {
    const s = await imageSession(variant === 'attachment'
      ? { prompt: '把这张图片发出来', attachment: first }
      : { prompt: '请发送这张图片 ' + first + '。' })
    const urls = variant === 'duplicate' ? [first, first.replace('media.invalid', 'MEDIA.invalid:443')] : [first]
    confirmed(s, (await s.turn(send(...urls)))[0], [first])
    assert.deepEqual(s.log, ['fetch:' + first, 'send:' + first])
  })
}

for (const backend of ['brave', 'tavily', 'ikechan8370'] as const) {
  test('I2 uses a complete model-visible result from ' + backend, async () => {
    const s = await imageSession({ backend, candidates: () => backend === 'brave'
      ? { results: [{ url: source, properties: { url: first }, thumbnail: { src: thumbnail } }] }
      : backend === 'tavily' ? { images: [first] } : { data: [{ murl: first, turl: thumbnail }] } })
    const [result] = await s.turn(search)
    assert.equal(result.status, 'success')
    assert.equal(JSON.parse(toolResultForModel(result)).images[0].url, first)
    confirmed(s, (await s.turn(send(first)))[0], [first])
    assert.deepEqual(s.log, ['search', 'fetch:' + first, 'send:' + first])
  })
}

for (const order of ['before', 'after', 'stale'] as const) {
  test('I3 blocks a consumer in the search batch ' + order, async () => {
    const s = await imageSession()
    if (order === 'stale') await s.turn(search)
    const items = order === 'before' ? [send(first), search] : [search, send(first)]
    const results = await s.turn(...items)
    const blocked = results[items.findIndex(item => item.name === 'sendPicture')]
    assert.equal(blocked.status, 'denied')
    assert.equal(blocked.reasonCode, 'batch_dependency_pending')
    assert.deepEqual(s.log, order === 'stale' ? ['search', 'search'] : ['search'])
    confirmed(s, (await s.turn(send(first)))[0], [first])
  })
}

for (const variant of ['quote', 'newer', 'failed'] as const) {
  test('I4 no old image after ' + variant, async () => {
    const s = await imageSession({
      attachment: avatar, ocr: avatar, candidates: round => ({ data: round === 1
        ? [{ url: first }] : variant === 'failed' ? [] : [{ url: second }] })
    })
    if (variant === 'quote') return await denied(s, avatar)
    await s.turn(search)
    const [latest] = await s.turn(search)
    assert.equal(latest.status, variant === 'failed' ? 'failed' : 'success')
    await denied(s, first)
  })
}

for (const drift of ['run', 'snapshot', 'projection'] as const) {
  test('I5 rejects a candidate with a different ' + drift, async () => {
    const s = await imageSession()
    await s.turn(search)
    if (drift === 'projection') {
      s.messages.splice(1, 2, { role: 'assistant', content: first })
      return await denied(s, first)
    }
    const other = await imageSession({ runId: drift === 'run' ? 'other-run' : 'image-run' })
    other.messages.push(...s.messages.slice(1))
    other.ledgers.push(...s.ledgers)
    if (drift === 'run') {
      const ledger = other.ledgers[0]
      const call = ledger.calls[0]
      assert.ok(call.capability)
      other.ledgers[0] = { ...ledger, calls: [{ ...call, capability: {
        ...call.capability, snapshotId: other.run.snapshot.id
      } }] }
    }
    await denied(other, first)
  })
}

for (const [kind, value] of [['page', source], ['avatar', avatar], ['thumbnail', thumbnail]] as const) {
  test('I6 rejects a whole list mixed with ' + kind, async () => {
    const s = await imageSession()
    await s.turn(search)
    await denied(s, first, value)
    assert.deepEqual(s.log, ['search'])
  })
}

for (const at of ['first', 'last', 'dispatch'] as const) {
  test('I7 counts only confirmed pictures when a definite failure occurs at ' + at, async () => {
    const s = await imageSession(at === 'dispatch'
      ? { onDispatch: index => index === 1 } : { unavailable: at === 'first' ? first : second })
    await s.turn(search)
    const [result] = await s.turn(send(first, second))
    if (at === 'dispatch') {
      assert.deepEqual(s.deliveries, [first, second])
      assert.equal(toolResultForModel(result), '已发送 1 张图片，其余图片暂时无法发送。')
    } else confirmed(s, result, [at === 'first' ? second : first], true)
    await denied(s, first, second)
  })
}

for (const kind of ['missing', 'lost', 'after-prefix'] as const) {
  test('I8 no replay of an unknown delivery ' + kind, async () => {
    const s = await imageSession({ onDispatch: index => {
      if (kind === 'lost') throw new Error('untrusted host failure')
      return kind === 'after-prefix' && index === 1 ? true : {}
    } })
    await s.turn(search)
    const [result, again] = await s.turn(send(first, second), send(first))
    assert.equal(result.status, 'indeterminate')
    assert.equal(result.retryable, false)
    assert.equal(again.status, 'denied')
    assert.doesNotMatch(toolResultForModel(result), /已发送|untrusted/)
    assert.deepEqual(s.deliveries, kind === 'after-prefix' ? [first, second] : [first])
    await denied(s, first)
  })
}

test('neither a preview nor the website URL fills a missing original image', async () => {
  for (const backend of ['brave', 'ikechan8370'] as const) {
    const s = await imageSession({ backend, candidates: () => backend === 'brave'
      ? { results: [{ url: source, thumbnail: { src: thumbnail } }] } : { data: [{ thumbnail: { src: thumbnail } }] } })
    assert.equal((await s.turn(search))[0].status, 'failed')
    await denied(s, source, thumbnail)
  }
})

test('a redirect or changed signature cannot enlarge the returned address set', async () => {
  const s = await imageSession({ redirect: first })
  await s.turn(search)
  await denied(s, first.replace('first', 'changed'))
  await denied(s, first.split('?')[0])
  const [result] = await s.turn(send(first))
  assert.equal(result.status, 'failed')
  assert.equal(result.retryable, false)
  assert.deepEqual(s.log, ['search', 'fetch:' + first])
})

test('a quoted picture, OCR and a reference provided for a new search cannot authorize direct delivery', async () => {
  const s = await imageSession({ prompt: '请发一张图片', ocr: first })
  await denied(s, avatar)
  await denied(s, first)
  const fresh = await imageSession({ prompt: '参考这张图，搜一张新图发来 ' + first })
  await denied(fresh, first)
  const nested = await imageSession({ prompt: '发一下这张图片 ' + source + '?u=' + first })
  await denied(nested, first)
})

test('an avatar is not a substitute for a new search and remains available on explicit request', async () => {
  const avatarCall = { name: 'sendAvatar', arguments: { userIds: ['self'] } }
  const s = await imageSession()
  const [result] = await s.turn(avatarCall)
  assert.equal(result.status, 'denied')
  assert.deepEqual(s.log, [])
  const explicit = await imageSession({ prompt: '把我自己的头像发到当前群' })
  assert.equal((await explicit.turn(avatarCall))[0].status, 'success')
  assert.equal(explicit.targets.length, 1)
})

test('the final candidate set is checked again before fetching, even after preflight succeeds', async () => {
  const s = await imageSession()
  await s.turn(search)
  const { bridge, run, signal } = s
  const { snapshot, binding } = run
  const before = s.checkpoint()
  const context = await binding.prepareToolContext(before, signal)
  const prepared = await bridge.runtime.prepare({ callId: 'pending', runId: before.runId,
    snapshotId: snapshot.id, requestedName: 'sendPicture', arguments: { urls: [first] } }, context, snapshot)
  assert.equal(prepared.kind, 'ready')
  const changed = s.checkpoint({ messages: s.messages.slice(0, -1) })
  const fresh = await binding.contextFor(prepared.capability, changed, signal)
  assert.equal((await bridge.runtime.executePrepared(prepared.capability, fresh, snapshot, signal)).status, 'denied')
  assert.deepEqual(s.log, ['search'])
})

for (const kind of ['direct', 'search'] as const) {
  test('strict recovery is confined to the approved ' + kind + ' picture and its original run', async () => {
    const s = await imageSession({ strict: true, ...(kind === 'direct' ? { prompt: '发这张图片 ' + first } : {}) })
    if (kind === 'search') await s.turn(search)
    const { bridge, run, signal } = s
    const { snapshot, binding } = run
    const at = s.checkpoint()
    const call = { callId: 'pending', runId: at.runId, snapshotId: snapshot.id,
      requestedName: 'sendPicture', arguments: { urls: [first] } }
    const initial = await bridge.runtime.prepare(call, await binding.prepareToolContext(at, signal), snapshot)
    assert.equal(initial.kind, 'approval_required')
    const { capability } = initial
    const interruption = { callId: call.callId, step: at.step, argumentHash: capability.argumentHash,
      toolFingerprint: snapshot.fingerprint, requester: { userId: s.event.user_id, role: 'member' } }
    const pending = s.checkpoint({ interruption, preparedBatch: { schemaVersion: 1, calls: [initial] } })
    const recovered = await bridge.recoverAgentRun({ checkpoint: pending, bot: s.event.bot })
    const context = await recovered.binding.prepareToolContext(pending, signal)
    const again = await bridge.runtime.prepare(call, context, recovered.snapshot)
    assert.deepEqual(again, initial)
    const drift = s.checkpoint({ interruption, preparedBatch: pending.preparedBatch, runId: 'another' })
    const driftContext = await recovered.binding.prepareToolContext(drift, signal)
    assert.equal((await bridge.runtime.prepare({ ...call, runId: 'another' }, driftContext, recovered.snapshot)).kind, 'completed')
    assert.equal((await bridge.runtime.prepare({ ...call, arguments: { urls: [avatar] } }, context, recovered.snapshot)).kind, 'completed')
    const decision = { kind: 'approved' as const, decidedAt: new Date().toISOString() }
    const approved = s.checkpoint({ preparedBatch: { schemaVersion: 1, calls: [{ kind: 'ready', capability }] },
      approvalHistory: [{ ...interruption, decision }] })
    const fresh = await recovered.binding.contextFor(capability, approved, signal)
    const result = await bridge.runtime.executePrepared(capability, { ...fresh, approval: decision }, recovered.snapshot, signal)
    confirmed(s, result, [first])
  })
}

for (const scenario of ['normal', 'partial', 'unconfirmed', 'foreign'] as const) {
  test('full host bridge sends the selected image bytes and settles the run once: ' + scenario, async () => {
    const s = await imageSession(scenario === 'partial' ? { unavailable: first } : {})
    const requests: ModelRequest[] = []
    const observed: string[] = []
    const progress: string[] = []
    const delivered = async (item: string | { type: string, file: string }) => {
      if (typeof item === 'string') progress.push(item)
      else if (item.type === 'image' && item.file.startsWith('base64://')) {
        observed.push(Buffer.from(item.file.slice('base64://'.length), 'base64').toString())
        if (scenario === 'unconfirmed') return {}
      } else observed.push('unexpected')
      return { message_id: 'offline' }
    }
    const group = { ...s.event.group, sendMsg: delivered }
    const event = { ...s.event, group, bot: { ...s.event.bot, pickGroup: () => group } }
    await createPendingIndicatorConfigPort(s.options.redis).setEnabled(false)
    const { route } = prepareYunzaiPresentationRequest({ event, evidence: s.messageEvidence, groupMerge: true,
      requestKind: 'ordinary_chat', presentationIntent: { schemaVersion: 1, kind: 'ordinary', forcePicture: false },
      getBotId: () => botId })
    const bridge = createYunzaiAgentServiceBridge(s.options, {
      progressPresenter: new RunProgressPresenter(),
      modelAdapter: { complete: async request => {
        requests.push(request)
        if (requests.length > 2) return { text: '没有确认投递。', toolCalls: [], finishReason: 'stop' }
        const item = requests.length === 1 ? search : scenario === 'partial' ? send(first, second)
          : send(scenario === 'foreign' ? avatar : first)
        return { text: '', finishReason: 'tool_calls', toolCalls: [{ ...item, index: 0,
          callId: 'step-' + requests.length, argumentsText: JSON.stringify(item.arguments) }] }
      } }
    })
    try {
      const result = await bridge.handle(event, s.messageEvidence, { presentationRoute: route })
      const offered = requests[1]?.messages.find(message => message.role === 'tool')
      assert.ok(offered?.content, 'the model must receive the tool response')
      assert.deepEqual(JSON.parse(offered.content).images.map((item: { url: string }) => item.url), [first, second])
      assert.deepEqual(observed, scenario === 'foreign' ? [] : [scenario === 'partial' ? second : first])
      assert.doesNotMatch(progress.join(' '), /已发送|发送成功|https?:/)
      if (scenario === 'normal' || scenario === 'partial') {
        assert.equal(result.kind, 'completed')
        assert.equal(result.completion.kind, 'already_visible')
        assert.equal(requests.length, 2)
      } else if (scenario === 'unconfirmed') {
        assert.equal(result.kind, 'failed')
        assert.equal(result.error.code, 'tool_outcome_unknown')
        assert.equal(requests.length, 2)
      } else {
        assert.equal(result.kind, 'completed')
        assert.deepEqual(result.completion, { kind: 'reply_text', text: '没有确认投递。' })
        assert.equal(requests.length, 3)
        const rejected = requests[2].messages.find(message => message.role === 'tool' && message.toolCallId === 'step-2')
        assert.ok(rejected?.content)
        assert.equal(JSON.parse(rejected.content).status, 'denied')
      }
    } finally {
      await bridge.shutdown('unit_test')
    }
  })
}
