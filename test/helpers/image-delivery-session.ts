import assert from 'node:assert/strict'
import type { ModelMessage } from '../../src/agent/model/model-adapter.js'
import type { JsonObject } from '../../src/agent/model/json-value.js'
import type { RunCheckpoint } from '../../src/agent/run/run-checkpoint.js'
import {
  applyToolPreflight, completeToolExecutionLedger, createToolExecutionLedger,
  toolLedgerModelMessages, type ToolExecutionLedger
} from '../../src/agent/run/tool-ledger.js'
import { ToolScheduler } from '../../src/agent/run/tool-scheduler.js'
import { NetworkPolicy } from '../../src/agent/tools/network-policy.js'
import { prepareYunzaiMessageEvidence } from '../../src/runtime/message-input.js'
import { createYunzaiOutboundPortFactory } from '../../src/runtime/presentation/yunzai-outbound-port.js'
import { PolicyFetch, type PolicyTransportResponse } from '../../src/runtime/tools/policy-fetch.js'
import { createYunzaiToolRuntimeBridge } from '../../src/runtime/tools/yunzai-tool-runtime.js'
import { botId, dialogueCases, groupId } from './group-dialogue-cases.js'
import { dialogueHost } from './group-dialogue-tools.js'

export const image = (id: string) => 'https://media.invalid/' + id + '.png'
export const first = image('one') + '?signature=first&size=2'
export const second = image('two')
export const source = image('page')
export const thumbnail = image('tiny')
export const avatar = image('avatar')
export const search = { name: 'searchImage', arguments: { q: '合成山景', limit: 4 } }
export const send = (...urls: string[]) => ({ name: 'sendPicture', arguments: { urls } })

function response (payload: string, type: string, status = 200, location?: string): PolicyTransportResponse {
  return {
    status, statusText: 'fixture', headers: { 'content-type': type, ...(location ? { location } : {}) },
    body: (async function * () { yield Buffer.from(payload) })()
  }
}

interface FixtureOptions {
  readonly prompt?: string
  readonly attachment?: string
  readonly ocr?: string
  readonly mentions?: readonly string[]
  readonly strict?: boolean
  readonly runId?: string
  readonly backend?: 'brave' | 'tavily' | 'ikechan8370'
  readonly onDispatch?: (index: number) => unknown
  readonly unavailable?: string
  readonly redirect?: string
  readonly candidates?: (round: number) => unknown
}

export async function imageSession (options: FixtureOptions = {}) {
  const host = dialogueHost(dialogueCases.find(row => row.id === 'T4-08')!)
  const prompt = options.prompt ?? '搜一张新的山景图发来'
  const event = { ...host.event,
    message: [{ type: 'text', text: prompt },
      ...(options.mentions ?? []).map(qq => ({ type: 'at', qq })), ...(options.attachment ? [{ type: 'image', url: options.attachment }] : [])],
    getReply: async () => ({ group_id: groupId, message_id: 'quoted', message: [{ type: 'image', url: avatar }] })
  }
  const messageEvidence = await prepareYunzaiMessageEvidence({
    event, currentPrompt: prompt, ocrTexts: options.ocr ? [options.ocr] : []
  })
  const log: string[] = []
  const deliveries: string[] = []
  const avatarSubjects: string[] = []
  const targets: unknown[] = []
  const outboundFactory = createYunzaiOutboundPortFactory({ forTarget: async target => ({
    dispatch: async part => {
      if (part.media !== 'picture' || part.resource.kind !== 'buffer') throw new Error('not buffered picture')
      const value = Buffer.from(part.resource.data).toString()
      log.push('send:' + value)
      deliveries.push(value)
      targets.push(target)
      return options.onDispatch ? options.onDispatch(deliveries.length) : { message_id: 'synthetic' }
    },
    recall: async () => undefined
  }) })
  let searches = 0
  const policyFetch = new PolicyFetch({
    networkPolicy: new NetworkPolicy({ resolve: async () => [{ address: '93.184.216.34', family: 4 }] }),
    transport: { request: async ({ url }) => {
      if (url.hostname === 'media.invalid') {
        const id = url.href
        log.push('fetch:' + id)
        if (id === options.redirect) return response('', 'image/png', 302, avatar)
        return response(id, 'image/png', id === options.unavailable ? 404 : 200)
      }
      if (url.hostname === 'q1.qlogo.cn') {
        avatarSubjects.push(url.searchParams.get('nk') ?? '')
        log.push('avatar')
        return response('self', 'image/png')
      }
      log.push('search')
      searches++
      const body = options.candidates?.(searches) ?? { data: [
        { murl: first, purl: source, turl: thumbnail, title: avatar }, { murl: second }
      ] }
      return response(JSON.stringify(body), 'application/json')
    } }
  })
  const config = { ...host.options.config, imageSearchSource: options.backend ?? 'ikechan8370',
    toolPolicyProfile: options.strict ? 'strict' : 'compatible',
    braveSearchApiKey: 'fixture', tavilyApiKey: 'fixture' }
  const bridge = createYunzaiToolRuntimeBridge({ ...host.options, config, policyFetch, outboundFactory })
  const run = await bridge.prepareAgentRun({ event, prompt: messageEvidence.prompt, messageEvidence })
  const scheduler = new ToolScheduler({ runtime: bridge.runtime })
  const { snapshot } = run
  const signal = new AbortController().signal
  const messages: ModelMessage[] = [{ role: 'user', content: messageEvidence.prompt }]
  const ledgers: ToolExecutionLedger[] = []
  const runId = options.runId ?? 'image-run'
  const sessionAddress = { botId, scope: { kind: 'group', groupId } }
  const checkpoint = (extra: Record<string, unknown> = {}) => ({
    runId, step: ledgers.length, sessionAddress, messages: messages.slice(), toolLedgers: ledgers.slice(),
    toolSnapshot: { id: snapshot.id, manifest: snapshot.manifest, fingerprint: snapshot.fingerprint },
    presentationRoute: { actorId: event.user_id }, approvalHistory: [], interruption: null, ...extra
  }) as unknown as RunCheckpoint
  async function turn (...items: { name: string, arguments: JsonObject }[]) {
    const step = ledgers.length
    const calls = items.map((item, index) => ({ ...item, index, argumentsText: JSON.stringify(item.arguments), callId: 'c-' + step + '-' + index }))
    const planned = createToolExecutionLedger(step, calls)
    const at = (ledger: ToolExecutionLedger) => checkpoint({ toolLedgers: [...ledgers, ledger] })
    const context = await run.binding.prepareToolContext(at(planned), signal)
    const preflight = await scheduler.preflight(calls.map(call => ({
      runId, snapshotId: snapshot.id, callId: call.callId, requestedName: call.name, arguments: call.arguments
    })), { snapshot, context, remainingToolCalls: 8 })
    assert.equal(preflight.kind, 'ready')
    const ready = applyToolPreflight(planned, preflight.batch)
    const executed = await scheduler.execute(preflight.batch, {
      snapshot, contextFor: async capability => run.binding.contextFor(capability, at(ready), signal), signal
    })
    const completed = completeToolExecutionLedger(ready, executed.results)
    ledgers.push(completed)
    messages.push({ role: 'assistant', content: null, toolCalls: calls.map(({ callId, name, arguments: args }) =>
      ({ callId, name, arguments: args })) }, ...toolLedgerModelMessages(completed))
    return executed.results.map(r => r.result)
  }
  return { turn, bridge, run, event, signal, checkpoint, messages, ledgers, log, deliveries, avatarSubjects, targets,
    messageEvidence, options: { ...host.options, policyFetch, config } }
}
