import { contextItemSpanId } from '../../agent/context/context-engine.js'
import type { ContextItem } from '../../agent/context/context-item.js'
import type { RunRuntimeBinding } from '../../agent/run/run-engine.js'
import { noteMemoryActivity, type MemoryActivity, type MemoryPath } from './memory-activity.js'

interface PathSpans {
  readonly ids: Set<string>
  injected: boolean
}

function pathOf (item: ContextItem): MemoryPath | undefined {
  const source = item.message.provenance.source
  if (item.source === 'runtime_fact' && source === 'groupmate_conversation_preference') return 'preference'
  if (item.source !== 'memory' || !item.memoryRecord) return undefined
  if (source === 'personal_memory_retrieval') return 'personal'
  if (source === 'group_memory_retrieval') return 'group'
  return undefined
}

/** Only the current turn's existing span references live here, never prompt text or a cross-turn key. */
export function observeMemoryTurn (activity?: MemoryActivity) {
  const sink = activity?.capture()
  if (!sink) return undefined
  const spans = new Map<MemoryPath, PathSpans>()
  const onContextDispatch: NonNullable<RunRuntimeBinding['onContextDispatch']> = (includesRaw, retry) => {
    for (const [path, entry] of spans) {
      if (entry.injected && !retry) continue
      for (const id of entry.ids) {
        if (!includesRaw(id)) continue
        if (!entry.injected) noteMemoryActivity(sink, path, 'injected')
        if (retry) noteMemoryActivity(sink, path, 'modelRetry')
        entry.injected = true
        break
      }
    }
  }
  return {
    onContextDispatch,
    expect (items: readonly ContextItem[]): void {
      try {
        for (const item of items) {
          const path = pathOf(item)
          if (!path) continue
          const entry = spans.get(path) ?? { ids: new Set<string>(), injected: false }
          entry.ids.add(contextItemSpanId(item))
          spans.set(path, entry)
        }
      } catch { /* Never reject a request because diagnostics were unavailable. */ }
    },
    finish (result: 'answered' | 'unanswered' | 'deferred'): void {
      for (const [path, entry] of spans) {
        noteMemoryActivity(sink, path, entry.injected ? result : 'omitted')
      }
      spans.clear()
    }
  }
}
