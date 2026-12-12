import { createHash } from 'node:crypto'
import type { RunCheckpoint } from '../../agent/run/run-checkpoint.js'
import { protocolMessages, toolLedgerIsTerminal, type ToolExecutionLedger } from '../../agent/run/tool-ledger.js'
import { toolArgumentIdentity, type SerializablePreparedCapability } from '../../agent/tools/prepared-capability.js'
import type { ToolPreparationContext } from '../../agent/tools/tool-context.js'
import { toolResultForModel } from '../../agent/tools/tool-result.js'
import { httpUrl, urlIdentity } from '../../tools/search-result-support.js'

interface CurrentPictures {
  readonly direct: ReadonlySet<string>
  readonly avatar: boolean
}

function identity (value: unknown): string | null {
  const url = httpUrl(value)
  return url === null ? null : urlIdentity(url)
}

/** Only command-stripped, top-level text and images. Do not scan a rendered prompt. */
export function currentPictures (text: string, images: readonly string[]): CurrentPictures {
  const direct = new Set<string>()
  if (Buffer.byteLength(text) > 32 * 1024) return { direct, avatar: false }
  const withoutLinks = text.replace(/https?:\/\/[^\s<>"“”]+/giu, (address, offset: number) => {
    if (offset === 0 || /[\s<"'(（“‘【：:\p{Script=Han}]/u.test(text[offset - 1])) {
      const id = identity(address.replace(/[，。！？、；”’】）>]+$/u, ''))
      if (id !== null) direct.add(id)
    }
    return ' '
  })
  if (/(?:搜|找|换|另来).{0,24}(?:图|照片|壁纸|表情包)|(?:搜|找).{0,12}新的/u.test(withoutLinks)) {
    return { direct: new Set(), avatar: false }
  }
  for (const value of images) {
    const id = identity(value)
    if (id !== null) direct.add(id)
  }
  return { direct, avatar: withoutLinks.includes('头像') }
}

function candidates (checkpoint: RunCheckpoint, ledger: ToolExecutionLedger): ReadonlySet<string> {
  const allowed = new Set<string>()
  if (!toolLedgerIsTerminal(ledger) || ledger.step >= checkpoint.step) return allowed
  // Only the completed protocol present in the model's input. Digests, pending records,
  // old chat messages and the upstream response cannot grant additional addresses.
  const protocol = protocolMessages(checkpoint.messages, ledger)
  const assistant = protocol?.[0]
  if (assistant?.role !== 'assistant' || protocol === null) return allowed
  for (const call of ledger.calls) {
    const { capability, result, callId, toolName, index } = call
    if (toolName !== 'searchImage' || call.status !== 'succeeded' ||
      capability?.executionClass !== 'read_only' || capability.snapshotId !== checkpoint.toolSnapshot.id ||
      capability.callId !== callId || capability.toolName !== toolName ||
      result?.status !== 'success' || result.effect !== 'none' ||
      result.content.length !== 1 || result.content[0].type !== 'text') continue
    const input = toolArgumentIdentity(toolName, {
      runId: checkpoint.runId, snapshotId: capability.snapshotId, callId
    }, capability.canonicalArguments)
    if (createHash('sha256').update(input).digest('hex') !== capability.argumentHash) continue
    const request = assistant.toolCalls?.[index]
    const message = protocol[index + 1]
    if (request?.name !== toolName || request.arguments.q !== capability.canonicalArguments.q ||
      request.arguments.limit !== capability.canonicalArguments.limit ||
      message?.role !== 'tool' || message.content !== toolResultForModel(result)) continue
    const body = JSON.parse(message.content)
    if (!Array.isArray(body?.images) || body.images.length > 6) continue
    for (const item of body.images) {
      const id = identity(item?.url)
      if (id !== null) allowed.add(id)
    }
  }
  return allowed
}

export function pictureSource (
  checkpoint: RunCheckpoint,
  snapshotId: string,
  current: CurrentPictures | undefined,
  reauthorize: (checkpoint: RunCheckpoint, capability: SerializablePreparedCapability) => SerializablePreparedCapability
): NonNullable<ToolPreparationContext['pictureSource']> {
  return (call, urls) => {
    if (checkpoint.runId !== call.runId || checkpoint.toolSnapshot?.id !== snapshotId ||
      call.snapshotId !== snapshotId) return undefined
    let latest: ToolExecutionLedger | undefined
    for (const ledger of checkpoint.toolLedgers) {
      if (ledger.step === checkpoint.step) {
        // Only one delivery per batch. This also covers a second attempt after an unknown receipt.
        const first = ledger.calls.find(item => item.toolName === 'sendPicture' || item.toolName === 'sendAvatar')
        if (first && first.callId !== call.callId) return undefined
      }
      for (const item of ledger.calls) {
        if (item.toolName === 'searchImage') latest = ledger
        if ((item.toolName === 'sendPicture' || item.toolName === 'sendAvatar') &&
          (item.status === 'indeterminate' || item.status === 'succeeded')) return undefined
      }
    }
    // Recovered runs have no original event. A waiting or already approved capability
    // carries authority only for its exact run, call, arguments and type of source.
    if (current === undefined) {
      const saved = checkpoint.preparedBatch?.calls.find(item => item.kind !== 'completed' &&
        item.capability.callId === call.callId && item.capability.toolName === call.requestedName)
      if (!saved || saved.kind === 'completed') return undefined
      const capability = reauthorize(checkpoint, saved.capability)
      const expected = toolArgumentIdentity(call.requestedName, call, capability.canonicalArguments,
        latest ? 'image_search' : 'current_request')
      if (capability.argumentHash !== createHash('sha256').update(expected).digest('hex') ||
        JSON.stringify(capability.canonicalArguments) !== JSON.stringify(call.arguments)) return undefined
      if (!latest) return 'current_request'
    }
    if (call.requestedName === 'sendPicture' && latest !== undefined) {
      const allowed = candidates(checkpoint, latest)
      return matches(allowed, urls) ? 'image_search' : undefined
    }
    if (latest !== undefined || current === undefined) return undefined
    const allowed = call.requestedName === 'sendAvatar' ? current.avatar : matches(current.direct, urls)
    return allowed ? 'current_request' : undefined
  }
}

function matches (allowed: ReadonlySet<string>, urls: unknown): boolean {
  if (!Array.isArray(urls) || urls.length < 1 || urls.length > 4) return false
  return urls.every(value => {
    const id = identity(value)
    return id !== null && allowed.has(id)
  })
}
