import { currentGroupMember } from './CurrentGroupMember.js'
import { changedContextError } from './MemoryContextBoundary.js'
import type { RunBoundaryGuard } from '../agent/run/RunBoundary.js'

import type { SceneDependency } from '../agent/context/ContextDependency.js'

// Live notices invalidate only affected actor tickets (or the whole group when
// the bot/whole group is impacted). Eviction also fails closed; no timers.
interface SceneTicket {
  readonly actorId: string
  valid: boolean
}

const MAX_GROUPS = 64
const MAX_TICKETS_PER_GROUP = 32
const tickets = new Map<string, Set<SceneTicket>>()
const keyFor = (botId: string, groupId: string): string => JSON.stringify([botId, groupId])

export function invalidateGroupScene (botId: string, groupId: string, targetUserId?: string): void {
  const key = keyFor(botId, groupId)
  const groupTickets = tickets.get(key)
  if (groupTickets === undefined) return
  if (targetUserId === undefined || targetUserId === '' || targetUserId === botId) {
    for (const ticket of groupTickets) ticket.valid = false
    tickets.delete(key)
    return
  }
  for (const ticket of groupTickets) {
    if (ticket.actorId === targetUserId) {
      ticket.valid = false
      groupTickets.delete(ticket)
    }
  }
  if (groupTickets.size === 0) tickets.delete(key)
}

export function invalidateYunzaiGroupNotice (event: Record<string, any>): void {
  const kind = String(event.notice_type ?? '')
  const subtype = String(event.sub_type ?? '')
  if (!['group_decrease', 'group_increase', 'group_admin'].includes(kind) &&
    !(kind === 'group' && ['decrease', 'increase', 'admin'].includes(subtype))) return
  const botId = String(event.self_id ?? event.bot?.uin ?? '')
  const groupId = String(event.group_id ?? '')
  const targetUserId = String(event.user_id ?? '')
  if (botId && groupId) invalidateGroupScene(botId, groupId, targetUserId || undefined)
}

export async function captureSceneDependency (
  bot: Record<string, any>, botId: string, groupId: string, actorId: string, signal: AbortSignal
): Promise<SceneDependency> {
  const [actor, self] = await Promise.all([currentGroupMember(bot, groupId, actorId, signal),
    currentGroupMember(bot, groupId, botId, signal)])
  if (actor === null || self === null) throw changedContextError()
  return Object.freeze({ botId, groupId, actorId, botJoinedAt: self.joinedAt, actorJoinedAt: actor.joinedAt })
}

export function sceneBoundary (bot: Record<string, any>, scene: SceneDependency): RunBoundaryGuard {
  const key = keyFor(scene.botId, scene.groupId)
  let groupTickets = tickets.get(key)
  if (groupTickets === undefined) {
    if (tickets.size >= MAX_GROUPS) {
      const oldestKey = tickets.keys().next().value!
      const oldestSet = tickets.get(oldestKey)
      if (oldestSet !== undefined) {
        for (const t of oldestSet) t.valid = false
      }
      tickets.delete(oldestKey)
    }
    groupTickets = new Set<SceneTicket>()
    tickets.set(key, groupTickets)
  } else {
    tickets.delete(key)
    tickets.set(key, groupTickets)
  }
  if (groupTickets.size >= MAX_TICKETS_PER_GROUP) {
    const oldestTicket = groupTickets.values().next().value!
    oldestTicket.valid = false
    groupTickets.delete(oldestTicket)
  }
  const ticket: SceneTicket = { actorId: scene.actorId, valid: true }
  groupTickets.add(ticket)
  return async (_boundary, signal) => {
    if (!ticket.valid) throw changedContextError()
    const current = await captureSceneDependency(bot, scene.botId, scene.groupId, scene.actorId, signal)
    if (!ticket.valid || current.botJoinedAt !== scene.botJoinedAt || current.actorJoinedAt !== scene.actorJoinedAt) throw changedContextError()
  }
}

export function combineBoundaries (...guards: readonly (RunBoundaryGuard | undefined)[]): RunBoundaryGuard {
  return async (boundary, signal) => { for (const guard of guards) await guard?.(boundary, signal) }
}
