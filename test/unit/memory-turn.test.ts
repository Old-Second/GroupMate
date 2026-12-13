import assert from 'node:assert/strict'
import { test } from 'node:test'
import { contextItemSpanId } from '../../src/agent/context/context-engine.js'
import type { ContextItem } from '../../src/agent/context/context-item.js'
import { conversationPreferenceContextItem } from '../../src/runtime/conversation-preferences.js'
import { MemoryActivity } from '../../src/runtime/observability/memory-activity.js'
import { observeMemoryTurn } from '../../src/runtime/observability/memory-turn.js'

const preference = conversationPreferenceContextItem({
  requestId: 'synthetic',
  createdAt: '2026-10-29T00:00:00.000Z',
  preferences: { schemaVersion: 1, detail: 'brief' },
  blockWords: [],
  sensitivity: 'group'
})!

function record (id: string, source: string): ContextItem {
  return {
    id,
    source: 'memory',
    memoryRecord: { memoryId: id, namespaceRef: 'test', revision: 1, revisionHash: 'a'.repeat(64) },
    // Identical content on purpose. No inference from JSON-like text or user messages.
    message: { ...preference.message, provenance: { ...preference.message.provenance, source } }
  }
}

test('turn observations count a path once, retain retry counts and exclude omitted or untrusted lookalikes', () => {
  const activity = new MemoryActivity()
  assert.equal(observeMemoryTurn(activity), undefined)
  activity.setEnabled(true)
  const turn = observeMemoryTurn(activity)!
  const one = record('one', 'personal_memory_retrieval')
  const two = record('two', 'personal_memory_retrieval')
  const group = record('three', 'group_memory_retrieval')
  turn.expect([one, two, group, preference, { ...preference, source: 'current_request' }])
  const selected = new Set([one, two, preference].map(contextItemSpanId))
  turn.onContextDispatch(id => selected.has(id), false)
  turn.onContextDispatch(id => selected.has(id), true)
  turn.onContextDispatch(id => selected.has(id), false)
  turn.finish('answered')
  turn.finish('answered')
  for (const path of ['personal', 'preference'] as const) {
    assert.equal(activity.count(path, 'injected'), 1)
    assert.equal(activity.count(path, 'answered'), 1)
    assert.equal(activity.count(path, 'modelRetry'), 1)
  }
  assert.equal(activity.count('group', 'injected'), 0)
  assert.equal(activity.count('group', 'omitted'), 1)
  assert.equal(activity.count('group', 'answered'), 0)
  const lookalike = observeMemoryTurn(activity)!
  lookalike.expect([{ ...preference, source: 'current_request' }])
  lookalike.onContextDispatch(() => true, false)
  lookalike.finish('answered')
  assert.equal(activity.count('preference', 'injected'), 1)
})

test('no dispatch, no text, pending approval and a cleared window give distinct results', () => {
  const activity = new MemoryActivity()
  activity.setEnabled(true)
  const failed = observeMemoryTurn(activity)!
  failed.expect([preference])
  failed.finish('unanswered')
  for (const state of ['unanswered', 'deferred', 'answered'] as const) {
    const turn = observeMemoryTurn(activity)!
    turn.expect([preference])
    if (state === 'answered') {
      assert.equal(activity.count('preference', 'omitted'), 1)
      assert.equal(activity.count('preference', 'unanswered'), 1)
      assert.equal(activity.count('preference', 'deferred'), 1)
      activity.setEnabled(false)
      activity.setEnabled(true)
    }
    turn.onContextDispatch(() => true, false)
    turn.finish(state)
  }
  assert.equal(activity.count('preference', 'injected'), 0)
  assert.equal(activity.count('preference', 'answered'), 0)
})
