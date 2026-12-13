import type { MemoryRetrievalResultV2 } from '../../agent/memory/memory-retrieval.js'
import { types as utilTypes } from 'node:util'

const paths = Object.freeze({ personal: '个人记忆', group: '群候选', preference: '对话偏好' })
const outcomes = Object.freeze({
  disabled: '未开启', identity: '身份不明', undelivered: '未投递', ineligible: '不符合条件',
  buffered: '等待成批', limited: '频限', queued: '已入队', duplicateJob: '重复任务',
  queueRejected: '队列拒绝', admissionFailed: '准入异常',
  policyChanged: '授权失效', cancelled: '取消', paused: '资源暂停', extracted: '有候选', noFact: '无持久事实',
  extractionFailed: '抽取失败', retried: '安排重试', exhausted: '重试耗尽',
  pending: '待审核', saved: '已保存', cleared: '清除', unchanged: '重复',
  notSaved: '未保存', indexReady: '索引成功', indexFailed: '索引失败',
  recallOff: '检索关闭', recallDenied: '检索受限', recallEmpty: '检索为空',
  recallHit: '检索命中', recallFailed: '检索失败', injected: '已注入', omitted: '未注入',
  modelRetry: '回答重试', answered: '生成文字', unanswered: '未生成文字', deferred: '等待审批'
})

export type MemoryPath = keyof typeof paths
export type MemoryOutcome = keyof typeof outcomes
export type MemoryActivitySink = (path: MemoryPath, outcome: MemoryOutcome) => void

const pathKeys = Object.freeze(Object.keys(paths) as MemoryPath[])
const outcomeKeys = Object.freeze(Object.keys(outcomes) as MemoryOutcome[])

/** Only closed event codes cross this boundary. Never retain request data or error objects. */
export function noteMemoryActivity (
  sink: MemoryActivitySink | undefined, path: MemoryPath, outcome: MemoryOutcome
): void {
  if (!sink) return
  try {
    const result: unknown = sink(path, outcome)
    if (utilTypes.isPromise(result)) void result.catch(() => undefined)
  } catch { /* Diagnostics cannot affect a reply, a commit or a recovery decision. */ }
}

/** Fixed-size, process-local counters. No per-request map, storage, logging or trace schema changes. */
export class MemoryActivity {
  readonly #counts = new Uint32Array(pathKeys.length * outcomeKeys.length)
  #enabled = false
  #window = 0

  setEnabled (enabled: boolean): void {
    this.#enabled = enabled
    if (!enabled) {
      this.#window++
      this.#counts.fill(0)
    }
  }

  /** In-flight reads and provider attempts cannot repopulate a new window after off/on. */
  capture (): MemoryActivitySink | undefined {
    if (!this.#enabled) return undefined
    const window = this.#window
    return (path, outcome) => {
      if (window === this.#window) this.record(path, outcome)
    }
  }

  readonly record: MemoryActivitySink = (path, outcome) => {
    if (!this.#enabled) return
    const row = pathKeys.indexOf(path)
    const column = outcomeKeys.indexOf(outcome)
    if (row < 0 || column < 0) return
    const offset = row * outcomeKeys.length + column
    if (this.#counts[offset] < 0xffffffff) this.#counts[offset]++
  }

  count (path: MemoryPath, outcome: MemoryOutcome): number {
    const row = pathKeys.indexOf(path)
    const column = outcomeKeys.indexOf(outcome)
    return row < 0 || column < 0 ? 0 : this.#counts[row * outcomeKeys.length + column]
  }
}

export function memoryActivityLines (activity?: MemoryActivity): readonly string[] {
  if (!activity) return []
  try {
    const rows = pathKeys.map(path => {
      const present: string[] = []
      for (const key of outcomeKeys) {
        const value = activity.count(path, key)
        if (Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff) {
          present.push(outcomes[key] + ' ' + value)
        }
      }
      return paths[path] + '　' + (present.join('，') || '暂无样本')
    })
    return ['记忆分阶段计数（各阶段分别统计）', ...rows]
  } catch { return [] }
}

export function recallOutcome (result: MemoryRetrievalResultV2): MemoryOutcome {
  if (result.status === 'completed') return result.candidates.length > 0 ? 'recallHit' : 'recallEmpty'
  if (result.status === 'denied') return 'recallDenied'
  if (result.reason === 'disabled' || result.reason === 'not_opted_in' || result.reason === 'not_in_canary') {
    return 'recallOff'
  }
  return 'recallFailed'
}
