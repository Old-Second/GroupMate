import { createHash } from 'node:crypto'
import type { RunCheckpoint } from '../../agent/run/run-checkpoint.js'
import { protocolMessages, toolLedgerIsTerminal, type ToolExecutionLedger } from '../../agent/run/tool-ledger.js'
import { toolArgumentIdentity, type SerializablePreparedCapability } from '../../agent/tools/prepared-capability.js'
import type { ToolPreparationContext } from '../../agent/tools/tool-context.js'
import { toolResultForModel } from '../../agent/tools/tool-result.js'
import { avatarUserIds } from '../../tools/SendAvatarTool.js'
import { httpUrl, urlIdentity } from '../../tools/search-result-support.js'

interface CurrentPictures {
  readonly direct: ReadonlySet<string>
  readonly actorId: string
  readonly avatars: ReadonlySet<string>
}

function identity (value: unknown): string | null {
  const url = httpUrl(value)
  return url === null ? null : urlIdentity(url)
}

// Only the current speaker, this message's real mentions and explicitly named
// accounts can identify an avatar. A recipient is not necessarily the subject.
function avatarSubjects (text: string, actorId: string, mentions: readonly string[]): ReadonlySet<string> {
  const subjects = new Set<string>()
  if (!text.includes('头像')) return subjects
  const discussion = /不要|别发|别执行|不许|无需|禁止|不想|他说|她说|原话|示例|举例|讨论|介绍|解释|如何|怎么|刚发|发了|发过(?!来)|[“”「」"]/
  const otherOperation = /画|绘制|生成|处理|搜|找|更换/
  const delivery = /(?:看看|看下|看一下|发|贴|甩|来张).{0,32}头像|头像.{0,12}(?:发给|发到|发送到|发来|发出来|贴出来|给我看看)/
  if (discussion.test(text) || otherOperation.test(text) || !delivery.test(text)) return subjects

  if (/(?:我(?:自己)?的|我自己|本人(?:的)?)\s*(?:QQ\s*)?头像/i.test(text)) return new Set([actorId])
  for (const id of mentions) subjects.add(id)
  const account = /(?:QQ号?|用户|账号|发(?:送|一下|下)?|看(?:看|一下|下))\s*[:：#]?\s*([1-9]\d{0,19})(?=\s*(?:的?头像|[和与、，,]\s*(?:QQ号?|用户|账号)))/gi
  for (const match of text.matchAll(account)) subjects.add(match[1])
  return subjects
}

/** Only command-stripped, top-level text and images. Do not scan a rendered prompt. */
export function currentPictures (
  text: string,
  images: readonly string[],
  actorId: string,
  mentions: readonly string[]
): CurrentPictures {
  const direct = new Set<string>()
  if (Buffer.byteLength(text) > 32 * 1024) return { direct, actorId, avatars: new Set() }
  const withoutLinks = text.replace(/https?:\/\/[^\s<>"“”]+/giu, (address, offset: number) => {
    if (offset === 0 || /[\s<"'(（“‘【：:\p{Script=Han}]/u.test(text[offset - 1])) {
      const id = identity(address.replace(/[，。！？、；”’】）>]+$/u, ''))
      if (id !== null) direct.add(id)
    }
    return ' '
  })
  if (/(?:搜|找|换|另来).{0,24}(?:图|照片|壁纸|表情包)|(?:搜|找).{0,12}新的/u.test(withoutLinks)) {
    return { direct: new Set(), actorId, avatars: new Set() }
  }
  for (const value of images) {
    const id = identity(value)
    if (id !== null) direct.add(id)
  }
  return { direct, actorId, avatars: avatarSubjects(withoutLinks, actorId, mentions) }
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
  return (call, values, actorId) => {
    const avatar = call.requestedName === 'sendAvatar'
    if (avatar && (actorId !== checkpoint.presentationRoute?.actorId ||
      (current !== undefined && current.actorId !== actorId))) return undefined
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
        latest ? 'image_search' : 'current_request', actorId)
      if (capability.argumentHash !== createHash('sha256').update(expected).digest('hex') ||
        JSON.stringify(capability.canonicalArguments) !== JSON.stringify(call.arguments)) return undefined
      if (!latest) return 'current_request'
    }
    if (call.requestedName === 'sendPicture' && latest !== undefined) {
      const allowed = candidates(checkpoint, latest)
      return matches(allowed, values) ? 'image_search' : undefined
    }
    if (latest !== undefined || current === undefined) return undefined
    if (avatar) {
      const ids = avatarUserIds(values, actorId)
      return ids.length > 0 && ids.length === current.avatars.size && ids.every(id => current.avatars.has(id))
        ? 'current_request' : undefined
    }
    return matches(current.direct, values) ? 'current_request' : undefined
  }
}

function matches (allowed: ReadonlySet<string>, urls: unknown): boolean {
  if (!Array.isArray(urls) || urls.length < 1 || urls.length > 4) return false
  return urls.every(value => {
    const id = identity(value)
    return id !== null && allowed.has(id)
  })
}
