import { groupMemoryCandidateLineV1, type GroupMemoryCandidateRowV1 } from './group-memory-candidates.js'
import { normalizeYunzaiHostDispatchResult } from './yunzai-host-result.js'

/** A resolved call or a generic true result gives no evidence of a posted notice. */
export function confirmedGroupNotice (result: unknown): boolean {
  try {
    const receipt = normalizeYunzaiHostDispatchResult(result)
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return false
    const snake = Object.getOwnPropertyDescriptor(receipt, 'message_id')
    const camel = Object.getOwnPropertyDescriptor(receipt, 'messageId')
    if ((snake && !Object.hasOwn(snake, 'value')) || (camel && !Object.hasOwn(camel, 'value')) ||
      (snake && camel && snake.value !== camel.value)) return false
    const id: unknown = (snake ?? camel)?.value
    // OneBot also uses negative signed message IDs.
    if (typeof id === 'number') return Number.isSafeInteger(id) && id !== 0
    return typeof id === 'string' && /^[\x21-\x7e]{1,128}$/u.test(id) && !/^[+-]?0+$/u.test(id)
  } catch {
    return false
  }
}

/** One process-local, bounded set per tracked group. No text or receipt is retained. */
export class GroupNoticeWindow {
  readonly #confirmed = new Map<string, number>()

  constructor (readonly limit: number, readonly duration: number) {}

  clear (): void { this.#confirmed.clear() }

  has (key: string): boolean { return this.#confirmed.has(key) }

  due (now: number): boolean {
    for (const at of this.#confirmed.values()) if (now - at >= this.duration) return true
    return false
  }

  retain (pending: readonly GroupMemoryCandidateRowV1[]): void {
    for (const key of this.#confirmed.keys()) {
      if (!pending.some(row => row.target === key)) this.#confirmed.delete(key)
    }
  }

  record (visible: readonly GroupMemoryCandidateRowV1[], confirmedAt: number): void {
    if (!Number.isSafeInteger(confirmedAt)) return
    this.retain(visible)
    for (const row of visible) {
      if (this.#confirmed.size >= this.limit) break
      if (row.automatic && !row.blocked && !row.conflicting && row.implicitApprovable &&
        row.proposedAtMs <= confirmedAt && !this.has(row.target)) this.#confirmed.set(row.target, confirmedAt)
    }
  }

  ready (row: GroupMemoryCandidateRowV1, now: number): boolean {
    const at = this.#confirmed.get(row.target)
    return at !== undefined && row.automatic && !row.blocked && row.implicitApprovable &&
      !row.conflicting && row.proposedAtMs <= at && now - at >= this.duration
  }

  forget (key: string): void { this.#confirmed.delete(key) }
}

export function prepareGroupNotice (
  rows: readonly GroupMemoryCandidateRowV1[], allowCulture: boolean, policyGeneration: number,
  windowHours: number | null, limit: number
) {
  const visible = rows.filter(row => row.automatic && !row.blocked && (!row.culture || allowCulture))
    .slice(0, limit)
  if (!visible.length) return null
  const eligible = visible.filter(row => windowHours !== null && row.implicitApprovable &&
    row.policyGeneration === policyGeneration && !row.conflicting)
  const text = [
    `本群有 ${visible.length} 条待审候选，是我从群聊里归纳的，不代表群共识，通过后才会用于回答：`,
    ...visible.map(row => groupMemoryCandidateLineV1(row, eligible.includes(row) ? windowHours : null, true)),
    '群管理员可以回复「#群记忆 通过 1 3」或「#群记忆 拒绝 1 3」。处理后编号会变，请用「#群记忆 候选」核对。',
    '「#群记忆 通过 全部」和「#群记忆 拒绝 全部」会处理当前群的全部待审候选，含成员提议。',
    eligible.length
      ? `仅标明自动保存的条目从首次确认公示起计 ${windowHours} 小时。再次公示不会延长时间。群管理员可以在此期间拒绝。`
      : '这些候选需要管理员确认，未处理的候选 7 天后过期。'
  ].join('\n')
  return { text, eligible, count: visible.length }
}
