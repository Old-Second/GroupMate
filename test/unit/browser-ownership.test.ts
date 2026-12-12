import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { releaseBrowserAfterRender } from '../../src/runtime/browser-release.js'
import { browserRenderHost } from '../helpers/browser-render-host.js'

// These are explicit API calls, separate from the renderer's normal finally path.
test('closing the browser manager detaches a borrowed connection without closing its host', async () => {
  let closed = 0
  let disconnected = 0
  const shared = Object.assign(new EventEmitter(), {
    process: () => null,
    close: async () => { closed++ },
    disconnect: async () => { disconnected++ }
  })
  const { manager } = browserRenderHost({
    connect: async () => shared,
    launch: async () => assert.fail('unexpected launch')
  })
  assert.ok('getBrowser' in manager && typeof manager.getBrowser === 'function')
  assert.equal(await manager.getBrowser(), shared)
  await manager.close()
  await manager.close()
  assert.deepEqual({ closed, disconnected }, { closed: 0, disconnected: 1 })
  assert.ok(!manager.browser)
})

test('a known shared connection with no disconnect capability never grants permission to close', async () => {
  let closed = 0
  const failures: unknown[] = []
  const result = await releaseBrowserAfterRender({
    browser: {
      process: () => null,
      close: async () => { closed++ }
    },
    reportFailure: error => failures.push(error)
  })
  assert.deepEqual({ closed, result, failures: failures.length }, { closed: 0, result: 'failed', failures: 1 })
})

test('borrowed legacy handles without process metadata and racing closes disconnect only once', async () => {
  let disconnects = 0
  let closes = 0
  const connection = Object.assign(new EventEmitter(), {
    close: async () => { closes++ },
    disconnect: async () => { disconnects++ }
  })
  const { manager } = browserRenderHost({
    connect: async () => connection,
    launch: async () => assert.fail('unexpected launch')
  })
  await manager.getBrowser()
  await Promise.all([manager.close(), manager.close()])
  assert.equal(closes, 0)
  assert.equal(disconnects, 1)
})

test('unknown, disconnected or contradictory states never trigger a release retry', async () => {
  for (const status of [{}, { isConnected: () => false }, { connected: false, isConnected: () => true },
    { connected: true, isConnected () { throw Error('unreadable') } }]) {
    let attempts = 0
    const result = await releaseBrowserAfterRender({
      browser: {
        process: () => ({ pid: 1 }),
        ...status,
        close: async () => {
          attempts++
          throw Error('outcome unknown')
        }
      },
      reportFailure: () => { throw Error('diagnostics unavailable') }
    })
    assert.equal(result, 'failed')
    assert.equal(attempts, 1)
  }
})
