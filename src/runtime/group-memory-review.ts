import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { GROUP_MEMORY_CANDIDATE_LIST_LIMIT_V1 } from './group-memory-candidates.js'

/** A QQ redelivery keeps the same message ID but receives a new observedAt.
 * Reserve slots by the original review command, never by a renumbered list.
 * The existing lifecycle ledger owns committed receipts and expiry. */
export function createGroupReviewGuard (database: DatabaseSync) {
  const active = new Set<string>()
  const placeholders = Array<string>(GROUP_MEMORY_CANDIDATE_LIST_LIMIT_V1).fill('?').join(',')
  const sql = `SELECT 1 FROM lifecycle_commands WHERE namespace_ref = ? AND command_ref IN (${placeholders}) LIMIT 1`

  return (namespace: string, actor: string, messageId: string) => {
    const identity = JSON.stringify(['groupmate.group-review.v1', namespace, actor, messageId])
    const slots = Array.from({ length: GROUP_MEMORY_CANDIDATE_LIST_LIMIT_V1 }, (_, index) =>
      'command:' + createHash('sha256').update(identity).update(String(index)).digest('hex'))
    const key = slots[0]!
    if (active.has(key) || database.prepare(sql).get(namespace, ...slots)) return null
    active.add(key)
    return { slots, release: () => active.delete(key) }
  }
}
