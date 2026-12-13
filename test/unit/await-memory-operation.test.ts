import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'node:test'
import { awaitMemoryOperation } from '../../src/agent/memory/await-memory-operation.js'

test('cancelled memory operations never start and late settlements cannot leak listeners', async () => {
  const controller = new AbortController()
  const { signal } = controller
  let received = 0
  let late!: () => void
  const running = awaitMemoryOperation(signal, () => new Promise<number>((_resolve, reject) => {
    received++
    late = () => { reject(new Error('late')) }
  }))
  assert.equal(getEventListeners(signal, 'abort').length, 1)
  controller.abort()
  await assert.rejects(running, { name: 'AbortError' })
  late()
  await assert.rejects(awaitMemoryOperation(signal, async () => ++received), { name: 'AbortError' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(received, 1)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})

test('memory read and receipt waits always release listeners, including reentrant abort and sync throw', async () => {
  const controller = new AbortController()
  const { signal } = controller
  for (let i = 0; i < 64; i++) {
    assert.equal(await awaitMemoryOperation(signal, async () => i), i)
    await assert.rejects(awaitMemoryOperation(signal, () => { throw new Error('not available') }), /not available/)
    assert.equal(getEventListeners(signal, 'abort').length, 0)
  }
  await assert.rejects(awaitMemoryOperation(signal, () => {
    controller.abort()
    throw new Error('not available')
  }))
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})
