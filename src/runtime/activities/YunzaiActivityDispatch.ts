import type { RunAdmission } from '../../agent/run/run-admission.js'
import type { YunzaiBotPicker, YunzaiMessageEvent } from '../agent-service-bridge.js'
import { currentGroupMemberResult } from '../CurrentGroupMember.js'
import type { SafeTextAtom, YunzaiOutboundPortFactory } from '../presentation/yunzai-outbound-port.js'
import { chatEntryAuthorized, type ChatEntryPolicyPort } from '../yunzai-chat-controller.js'
import type { ActivityDispatchLease } from './ActivityWorker.js'
import type { GroupActivity } from './ActivityStore.js'

export function createActivityDispatch (options: {
  botPicker: YunzaiBotPicker
  outboundFactory: YunzaiOutboundPortFactory
  admission: Pick<RunAdmission, 'tryAcquire'>
  chatPolicy: ChatEntryPolicyPort
  config: Readonly<Record<string, unknown>>
}): (record: Readonly<GroupActivity>, signal: AbortSignal) => Promise<ActivityDispatchLease | null> {
  return async (record, signal) => {
    const bot = await options.botPicker.pick(record.botId)
    if (bot === null || String((bot as Record<string, unknown>).uin ?? (bot as Record<string, unknown>).self_id ?? '') !== record.botId) return null
    const address = { botId: record.botId, scope: { kind: 'group' as const, groupId: record.groupId } }
    const lease = await options.admission.tryAcquire(address, signal)
    if (lease === null) return null
    let authorized = false
    return {
      authorize: async freshSignal => {
        authorized = false
        const name = record.kind === 'poll' ? 'groupPoll' : 'scheduledTask'
        if (Array.isArray(options.config.disabledTools) && options.config.disabledTools.includes(name)) return 'revoked'
        const event = { bot, self_id: record.botId, user_id: record.ownerId, group_id: record.groupId,
          sender: { user_id: record.ownerId }, isGroup: true, isPrivate: false, message: [] } as unknown as YunzaiMessageEvent
        const policy = await options.chatPolicy.snapshot(event)
        if (!chatEntryAuthorized(policy, event)) return 'revoked'
        if (await options.chatPolicy.isMuted(address)) return 'unavailable'
        const ownerLookup = await currentGroupMemberResult(bot, record.groupId, record.ownerId, freshSignal)
        if (ownerLookup.kind === 'not_found') return 'revoked'
        if (ownerLookup.kind !== 'found') return 'unavailable'
        const owner = ownerLookup.member
        const botLookup = await currentGroupMemberResult(bot, record.groupId, record.botId, freshSignal)
        if (botLookup.kind === 'not_found') return 'revoked'
        if (botLookup.kind !== 'found') return 'unavailable'
        const member = botLookup.member
        if (owner.joinedAt === 0 || member.joinedAt === 0) return 'unavailable'
        if (owner.joinedAt * 1000 > record.createdAt || member.joinedAt * 1000 > record.createdAt) return 'revoked'
        for (const userId of record.notifyUserIds ?? []) {
          const recipient = userId === record.ownerId
            ? owner
            : await (async () => {
                const lookup = await currentGroupMemberResult(bot, record.groupId, userId, freshSignal)
                return lookup.kind === 'found' ? lookup.member : lookup.kind
              })()
          if (recipient === 'not_found') return 'revoked'
          if (recipient === 'unavailable' || recipient.joinedAt === 0) return 'unavailable'
          if (recipient.joinedAt * 1000 > record.createdAt) return 'revoked'
        }
        authorized = true
        return 'allowed'
      },
      deliver: async (text, freshSignal) => {
        if (!authorized) return 'failed_definite'
        authorized = false
        const outbound = await options.outboundFactory.forTarget(address)
        const atoms: SafeTextAtom[] = []
        for (const userId of record.notifyUserIds ?? []) {
          if (atoms.length > 0) atoms.push({ kind: 'text', text: ' ' })
          atoms.push({ kind: 'at', target: { userId } })
        }
        if (atoms.length > 0) atoms.push({ kind: 'text', text: '\n' })
        atoms.push({ kind: 'text', text })
        const receipt = await outbound.deliver({ media: 'text', atoms }, 1, { signal: freshSignal })
        return receipt.kind
      },
      release: async () => await lease.release()
    }
  }
}
