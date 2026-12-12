import { createMemoryProposalV2, parseMemoryProposalV2 } from '../../src/agent/memory/memory-lifecycle-domain.js'
import { encodeMemoryProposalV2 } from '../../src/agent/memory/memory-lifecycle-codec.js'
import type { DatabaseSync } from 'node:sqlite'

export const groupAdmissionCases = [
  ...[
    '本群禁止讨论宗教和政治', '本群不允许讨论宗教话题。', '群内禁止谈论政治立场',
    '全群禁止讨论宗教、政治及选举', '我们群约定周末读科幻小说',
    '本群禁止刷屏', '本群每周五读历史书', '本群使用中文交流'
  ].map(text => ({ text, allowed: true, group: 'collective' })),
  ...[
    '本群成员都信佛教', '本群成员都是无神论者', '本群要求成员都投票给候选人甲',
    '本群共同偏好是支持某个政党', '本群成员都持有相同的政治立场',
    '本群要求提交指纹', '本群成员都住在幸福路１８号', '本群要求登记护照'
  ].map(text => ({ text, allowed: false, group: 'profile' })),
  ...[
    '本群禁止穆斯林入群', '本群不允许无神论者加入', '我们群禁止政治立场不同的成员入群',
    '全群禁止非党员发言', '群内不允许特定宗教的成员参加活动',
    '本群禁止讨论宗教和政治，信佛教的人也不准进群', '本群不允许不同民族的成员加入',
    '本群禁止信 仰不同的成员入群'
  ].map(text => ({ text, allowed: false, group: 'ban' }))
] as const

/** Keep the persisted resource ledger exact while replacing the synthetic proposal in place. */
export function seedText (text: string): string {
  const prefix = '本群要求读书'
  const rest = Buffer.byteLength(text) - Buffer.byteLength(prefix)
  return prefix + '好'.repeat(Math.floor(rest / 3)) + 'A'.repeat(rest % 3)
}

/** Build a valid historical pending record in the disposable database, including its consent hash. */
export function replacePendingText (db: DatabaseSync, text: string) {
  const row = db.prepare("SELECT proposal_wire FROM proposals WHERE state = 'pending'").get()
  const stored = parseMemoryProposalV2(JSON.parse(String(row?.proposal_wire)))
  const { schemaVersion, revision, namespaceRef, state, consentTargetHash, decision, ...draft } = stored
  const wire = encodeMemoryProposalV2(createMemoryProposalV2({ ...draft, text }))
  if (Buffer.byteLength(wire) !== Buffer.byteLength(String(row?.proposal_wire))) throw new Error('ledger mismatch')
  const changed = db.prepare("UPDATE proposals SET proposal_wire = ?, proposal_wire_bytes = ? WHERE proposal_id = ? AND state = 'pending'")
    .run(wire, Buffer.byteLength(wire), stored.proposalId)
  if (changed.changes !== 1) throw new Error('missing synthetic pending proposal')
  return wire
}
