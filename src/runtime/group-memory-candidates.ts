import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { admittedGroupText } from './group-memory-admission.js'
import { cultureKindV1 } from '../agent/contracts/CultureRecord.js'
import { issueMemoryPolicyCapabilityV1, type MemoryLifecycleAuthorityRootV1, type MemoryPolicyCapabilityV1 } from '../agent/memory/memory-lifecycle-authority.js'
import { MEMORY_PROPOSAL_DEADLINE_DAYS_V2, type MemoryProposalV2 } from '../agent/memory/memory-lifecycle-domain.js'
import type { MemoryNamespaceV1 } from '../agent/memory/memory-namespace.js'

/**
 * One numbered view of a group's pending candidates, shared by the review
 * commands and by the proactive notice.
 *
 * Administrators used to copy an eight hex digit proposal id out of the list on
 * a phone keyboard, one command per candidate. The short ordinal below is what
 * both surfaces print, so a notice and a later `#群记忆 候选` agree on which
 * number means which candidate, and `通过 1 3` or `通过 全部` stays typable.
 * Ordinals are positions in this exact ordering, not stored identifiers: a
 * review or an expiry renumbers the rest, which is why every reviewed
 * candidate is echoed back by its text.
 */

/**
 * Ordinals cover every pending candidate of a group, so a culture candidate is
 * never hidden behind a page of rule candidates. The per-group caps are eight
 * automatic candidates plus the classified-culture pending cap, so this bound
 * holds the whole set.
 */
export const GROUP_MEMORY_CANDIDATE_LIST_LIMIT_V1 = 48

/** Lines per reply, so one group message stays readable. */
export const GROUP_MEMORY_CANDIDATE_PAGE_V1 = 16
const NOTICE_LINE_LIMIT = 120

/** Veto window for candidates the bot may approve on the owner's standing policy. */
export const GROUP_MEMORY_IMPLICIT_APPROVAL_HOURS_V1 = 24

export interface GroupMemoryCandidateRowV1 {
  readonly ordinal: number
  /** Stable across renumbering, different for each exact review target. */
  readonly target: string
  readonly policyGeneration: number | null
  readonly proposalId: string
  readonly text: string
  readonly blocked: boolean
  /** Classified culture, reviewed through `#群文化` as well as `#群记忆`. */
  readonly culture: boolean
  /** Proposed by the extraction model rather than by a member command. */
  readonly automatic: boolean
  /** Close to an existing record; implicit approval never applies to these. */
  readonly conflicting: boolean
  /** Only a complete single-line notice can start an automatic deadline. */
  readonly implicitApprovable: boolean
  readonly proposedAtMs: number
}

export function groupCandidateTarget (
  namespaceRef: string, generation: number, proposalId: string, revision: number, consentTargetHash: string
): string {
  return createHash('sha256').update(JSON.stringify([namespaceRef, generation, proposalId, revision, consentTargetHash])).digest('hex')
}

export function matchesGroupCandidate (row: GroupMemoryCandidateRowV1, proposal: MemoryProposalV2): boolean {
  return row.target === groupCandidateTarget(proposal.namespaceRef, proposal.namespaceGeneration,
    proposal.proposalId, proposal.revision, proposal.consentTargetHash)
}

const SELECT = `SELECT proposal_id, proposed_at_ms,
    json_extract(proposal_wire, '$.revision') AS revision,
    json_extract(proposal_wire, '$.consentTargetHash') AS consent_hash,
    json_extract(proposal_wire, '$.consentPolicyGeneration') AS policy_generation,
    json_extract(proposal_wire, '$.text') AS text,
    json_extract(proposal_wire, '$.proposedBy.kind') AS proposer,
    json_extract(proposal_wire, '$.conflict.state') AS conflict,
    json_extract(proposal_wire, '$.consentRequirement') AS consent
  FROM proposals WHERE namespace_ref = ? AND namespace_generation = ?
  AND state = 'pending' AND proposed_at_ms > ?
  ORDER BY proposed_at_ms, proposal_id LIMIT ?`

/**
 * Pending, not yet expired candidates in a stable order. The predicate matches
 * the lifecycle projection's `pending` effective state, so a row here is one the
 * control port will also accept for review.
 */
export function listGroupMemoryCandidateRowsV1 (
  database: DatabaseSync, namespaceRef: string, generation: number, nowMs: number
): readonly GroupMemoryCandidateRowV1[] {
  const rows = database.prepare(SELECT).all(namespaceRef, generation,
    nowMs - MEMORY_PROPOSAL_DEADLINE_DAYS_V2 * 86_400_000, GROUP_MEMORY_CANDIDATE_LIST_LIMIT_V1)
  return Object.freeze(rows.map((row, index) => {
    const text = String(row.text)
    const visible = admittedGroupText(text)
    return Object.freeze({
      target: groupCandidateTarget(namespaceRef, generation, String(row.proposal_id), Number(row.revision), String(row.consent_hash)),
      policyGeneration: row.policy_generation === null ? null : Number(row.policy_generation),
      ordinal: index + 1, proposalId: String(row.proposal_id), text: visible ?? '', blocked: visible === null,
      culture: cultureKindV1(text) !== null, automatic: row.proposer === 'model',
      conflicting: row.conflict !== 'none',
      implicitApprovable: row.consent === 'group_policy' && visible === text &&
        [...text].length <= NOTICE_LINE_LIMIT && !/[\r\n\u2028\u2029]/u.test(text),
      proposedAtMs: Number(row.proposed_at_ms)
    })
  }))
}

/** Resolve ordinals, a legacy proposal suffix or a batch against a single numbered snapshot. */
export function selectGroupMemoryCandidates (
  rows: readonly GroupMemoryCandidateRowV1[], body: string
): readonly GroupMemoryCandidateRowV1[] | string {
  if (rows.length === 0) return '当前群没有待审核的候选。'
  const selectors = body.split(/\s+/u).filter(value => value !== '')
  if (selectors.length === 1 && (selectors[0] === '全部' || selectors[0] === '所有')) return rows
  if (selectors.length > GROUP_MEMORY_CANDIDATE_LIST_LIMIT_V1) return '一次最多处理一个候选列表的编号。'
  const picked = new Map<string, GroupMemoryCandidateRowV1>()
  for (const selector of selectors) {
    const legacy = /^@[0-9a-f]{8}$/u.exec(selector) === null ? []
      : rows.filter(row => row.proposalId.slice(-8) === selector.slice(1))
    const row = /^[1-9][0-9]?$/u.test(selector) ? rows.find(item => item.ordinal === Number(selector))
      : legacy.length === 1 ? legacy[0] : undefined
    if (row === undefined) return '请使用候选列表里的编号（1、2、3），或“全部”。'
    picked.set(row.proposalId, row)
  }
  return Object.freeze([...picked.values()])
}

/** Fixed labels only; the candidate text is already bounded by the group memory text rules. */
export function groupMemoryCandidateLineV1 (
  row: GroupMemoryCandidateRowV1, implicitApprovalHours: number | null, notice = false
): string {
  if (row.blocked) return `${row.ordinal}. [内容已隐藏，不能通过，可拒绝]`
  const deadline = new Date(row.proposedAtMs + MEMORY_PROPOSAL_DEADLINE_DAYS_V2 * 86_400_000)
    .toISOString().slice(0, 10)
  const note = row.conflicting
    ? '（与已有记录相近，需管理员确认）'
    : implicitApprovalHours !== null && row.automatic && row.implicitApprovable
      ? `（公示后 ${implicitApprovalHours} 小时内无人处理将自动保存）`
      : `（${deadline} 前审核）`
  const points = [...row.text.replace(/[\r\n\u2028\u2029]+/gu, ' ')]
  const shown = notice && points.length > NOTICE_LINE_LIMIT
    ? points.slice(0, NOTICE_LINE_LIMIT).join('') + '…（请查候选全文，需管理员确认）'
    : points.join('')
  return `${row.ordinal}. ${row.culture ? '[文化] ' : ''}${shown}` +
    `${row.automatic ? ' [自动]' : ' [成员提议]'}${note}`
}

/**
 * Issues the authority for approving a candidate whose consent is the group's
 * own policy rather than a single message.
 *
 * Candidates created while the public-notice window is on record
 * `group_policy` consent, which the lifecycle port only accepts from a policy
 * capability. Both approval paths go through here: an administrator applying
 * the policy early inside the window, and the bot applying it after the window
 * elapsed. Who acted stays visible in the approving actor ref and the revision
 * reason; the administrator gate itself lives in the calling command, which
 * verifies the live group role before it gets here.
 */
export function issueGroupMemoryPolicyApprovalCapabilityV1 (
  root: MemoryLifecycleAuthorityRootV1,
  input: {
    readonly proposal: MemoryProposalV2
    readonly namespace: MemoryNamespaceV1
    readonly namespaceRef: string
    readonly generation: number
    readonly botInstanceId: string
    readonly accountId: string
    readonly sceneRef: string
    readonly actorRef: string
    readonly actorUserId: string
    readonly now: string
  }
): MemoryPolicyCapabilityV1 {
  const { proposal } = input
  return issueMemoryPolicyCapabilityV1(root, {
    schemaVersion: 1, botInstanceId: input.botInstanceId, adapter: 'qq', accountId: input.accountId,
    sceneRef: input.sceneRef, namespace: input.namespace, namespaceRef: input.namespaceRef,
    generation: input.generation, policyRef: proposal.consentPolicyRef,
    policyGeneration: proposal.consentPolicyGeneration,
    createdByActorRef: input.actorRef, createdByUserId: input.actorUserId,
    consent: 'group_policy',
    // Scoped to exactly this candidate, so the capability cannot cover anything else.
    allowedKinds: [proposal.kind], allowedSensitivities: [proposal.sensitivity],
    allowedSourceKinds: [...new Set(proposal.sources.map(source => source.sourceKind))],
    allowedRetentionPolicyRefs: [proposal.retentionPolicyRef]
  }, input.now)
}
