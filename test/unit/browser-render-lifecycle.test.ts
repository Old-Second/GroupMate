import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import { test, type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { bindYunzaiShutdownSignals } from '../../src/runtime/agent-service-bridge.js'
import { browserRenderHost } from '../helpers/browser-render-host.js'

const samples = 20
const cases = ['screenshot', 'remote page', 'late timeout', 'cancellation', 'release failure', 'host shutdown'] as const
type Scenario = typeof cases[number]
const pageUrl = 'https://render.invalid/groupmate/reply/v1/' + 'a'.repeat(32)
const html = '<main>offline</main>'
const pixels = new Uint8Array([137, 80, 78, 71])
const view = { width: 640, deviceScaleFactor: 2 }
const limits = { timeoutMs: 120_000, maxContentHeightCssPx: 4096 } as const

function counts () {
  return {
    pages: 0, leases: 0, outstandingPages: 0, outstandingLeases: 0, cachedAfterRelease: 0,
    duplicatePageCloses: 0, duplicateLeaseReleases: 0, sharedProcessCloses: 0, ownedDisconnects: 0,
    failuresInjected: 0
  }
}

async function replay (t: TestContext, scenario: Scenario, round: number, totals: ReturnType<typeof counts>) {
  const remote = scenario === 'remote page' || (scenario !== 'screenshot' && round % 2 === 1)
  const lateLaunch = scenario === 'late timeout' && round >= samples / 2
  const latePage = scenario === 'late timeout' && !lateLaunch
  const shared = !lateLaunch && round % 4 < 2
  const controller = new AbortController()
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  let blockedAt = ''
  const pause = async (step: string) => {
    blockedAt = step
    await gate
  }
  const visits: unknown[] = []
  const screenshots: unknown[] = []
  let pageCreated = false
  let pageClosed = false
  let closingPage = false
  let acquired = false
  let released = false
  let rejectOnce = scenario === 'release failure'
  const navigate = async (kind: string, target: string, options: object) => {
    visits.push({ kind, target, options })
    if (scenario === 'host shutdown') await pause('navigation')
  }
  const page = {
    isClosed: () => pageClosed,
    setViewport: async () => undefined,
    setContent: async (content: string, options: object) => await navigate('setContent', content, options),
    goto: async (url: string, options: object) => await navigate('goto', url, options),
    evaluate: async () => 480,
    screenshot: async (options: object) => {
      screenshots.push(options)
      if (scenario === 'cancellation') await pause('screenshot')
      return pixels
    },
    close: async () => {
      if (pageClosed || closingPage) totals.duplicatePageCloses++
      closingPage = true
      // A pending close is already a release. Do not race it with a second close in finally.
      await Promise.resolve()
      await Promise.resolve()
      pageClosed = true
      closingPage = false
    }
  }
  const release = async (close: boolean) => {
    if (shared && close) totals.sharedProcessCloses++
    if (!shared && !close) totals.ownedDisconnects++
    if (released) totals.duplicateLeaseReleases++
    if (rejectOnce) {
      rejectOnce = false
      totals.failuresInjected++
      throw new Error('offline lease release rejected')
    }
    released = true
  }
  const browser = Object.assign(new EventEmitter(), {
    isConnected: () => !released,
    process: () => shared ? null : { pid: 1 },
    newPage: async () => {
      if (latePage) await pause('page')
      pageCreated = true
      return page
    },
    close: async () => await release(true),
    disconnect: async () => await release(false)
  })
  Object.defineProperty(browser, 'connected', { get: () => !released })
  const host = browserRenderHost({
    connect: async () => {
      if (!shared) throw new Error('offline connection unavailable')
      acquired = true
      return browser
    },
    launch: async () => {
      if (lateLaunch) await pause('launch')
      acquired = true
      return browser
    }
  })

  const result = remote
    ? host.remote.capture({ ...view, ...limits, pageUrl }, controller.signal)
    : host.local.render({
      ...limits, viewport: view, html, live2d: null, live2dReadinessFlag: '__GROUPMATE_LIVE2D_READY__',
      closeBrowserAfterRender: true
    }, controller.signal)
  await nextTurn()
  const shutdownReasons: string[] = []
  let kills = 0
  const signals = Object.assign(new EventEmitter(), { pid: 1, kill: () => { kills++ } })
  let hostSignals = 0
  const signal = round % 2 ? 'SIGINT' : 'SIGTERM'
  const unbind = scenario === 'host shutdown' ? bindYunzaiShutdownSignals({
    async shutdown (reason) {
      shutdownReasons.push(reason)
      controller.abort(reason)
      await result
      return 1
    }
  }, signals) : undefined
  try {
    if (scenario === 'late timeout') {
      assert.equal(blockedAt, lateLaunch ? 'launch' : 'page')
      t.mock.timers.tick(limits.timeoutMs)
    } else if (scenario === 'cancellation') {
      assert.equal(blockedAt, 'screenshot')
      controller.abort(new DOMException('cancelled', 'AbortError'))
    } else if (scenario === 'host shutdown') {
      assert.equal(blockedAt, 'navigation')
      signals.on(signal, () => { hostSignals++ })
      signals.emit(signal)
      signals.emit(signal === 'SIGINT' ? 'SIGTERM' : 'SIGINT')
    }
    // The caller must settle before the late factory completes.
    const value = await Promise.race([result, nextTurn()])
    assert.ok(value, 'render did not settle')
    if (blockedAt) {
      assert.deepEqual(value, { kind: 'not_rendered', code: 'render_timeout' })
    } else {
      assert.equal(value.kind, 'rendered')
      assert.equal(value.source, remote ? 'remote_page_local_browser' : 'local')
      assert.equal(value.resource.kind, 'buffer')
      assert.deepEqual(value.resource.data, pixels)
    }
  } finally {
    resume()
    await nextTurn()
    unbind?.()
  }
  if (scenario === 'host shutdown') {
    assert.deepEqual(shutdownReasons, ['process_shutdown'])
    assert.equal(hostSignals, 1)
    assert.equal(kills, 0)
    assert.equal(signals.listenerCount(signal), 1)
    assert.equal(signals.listenerCount(signal === 'SIGINT' ? 'SIGTERM' : 'SIGINT'), 0)
  }
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  assert.equal(acquired, true)
  assert.equal(pageCreated, !lateLaunch)
  assert.deepEqual(visits, scenario === 'late timeout' ? [] : [{
    kind: remote ? 'goto' : 'setContent', target: remote ? pageUrl : html,
    options: { waitUntil: 'networkidle0', timeout: limits.timeoutMs }
  }])
  assert.deepEqual(screenshots, scenario === 'late timeout' || scenario === 'host shutdown'
    ? [] : [{ type: 'png', fullPage: true }])
  if (scenario === 'release failure') {
    const last = host.logs.at(-1)
    assert.deepEqual(last, { event: 'picture.browser.release', result: released
      ? shared ? 'disconnected' : 'closed'
      : 'failed' })
    assert.doesNotMatch(JSON.stringify(host.logs), /offline lease release rejected/)
  }
  totals.pages += Number(pageCreated)
  totals.leases += Number(acquired)
  totals.outstandingPages += Number(pageCreated && !pageClosed)
  totals.outstandingLeases += Number(acquired && !released)
  totals.cachedAfterRelease += Number(Boolean(host.manager.browser))
}

for (const scenario of cases) {
  test('production browser lifecycle: ' + scenario + ' × ' + samples, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const totals = counts()
    for (let round = 0; round < samples; round++) await replay(t, scenario, round, totals)
    t.diagnostic(JSON.stringify(totals))
    assert.deepEqual(totals, {
      ...counts(), pages: scenario === 'late timeout' ? samples / 2 : samples,
      leases: samples, failuresInjected: scenario === 'release failure' ? samples : 0
    })
  })
}

const remoteRequest = { ...view, ...limits, pageUrl }
const localRequest = { ...limits, viewport: view, html, live2d: null,
  live2dReadinessFlag: '__GROUPMATE_LIVE2D_READY__', closeBrowserAfterRender: true } as const

function deferred<T> () {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

function pageFor (capture: () => Promise<Uint8Array>, close: () => Promise<void>) {
  return {
    setViewport: async () => undefined, setContent: async () => undefined, goto: async () => undefined,
    evaluate: async () => 540, screenshot: capture, close
  }
}

test('concurrent local and remote captures release the connection only after both pages finish', async () => {
  for (const cancel of [false, true]) {
    const pending = deferred<Uint8Array>()
    const entered = deferred<void>()
    let pages = 0
    let releases = 0
    let closes = 0
    const browser = Object.assign(new EventEmitter(), {
      process: () => ({ pid: 123 }),
      newPage: async () => {
        const first = pages++ === 0
        return pageFor(async () => {
          if (!first) return pixels
          entered.resolve()
          return await pending.promise
        }, async () => { closes++ })
      },
      disconnect: async () => assert.fail('owned process'),
      close: async () => { releases++ }
    })
    const host = browserRenderHost({
      connect: async () => assert.fail('unexpected connect'),
      launch: async () => browser
    })
    host.Config.closeBrowserAfterRender = false
    const controller = new AbortController()
    const local = host.local.render(localRequest, controller.signal)
    await entered.promise
    assert.equal((await host.remote.capture(remoteRequest)).kind, 'rendered')
    assert.deepEqual([pages, closes, releases], [2, 1, 0])
    if (cancel) controller.abort()
    pending.resolve(pixels)
    assert.equal((await local).kind, cancel ? 'not_rendered' : 'rendered')
    assert.deepEqual([pages, closes, releases], [2, 2, 1])
    assert.ok(!host.manager.browser)
  }
})

test('timeout while releasing never starts a second operation or lets a late rejection retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = deferred<void>()
  let attempts = 0
  let pages = 0
  const browser = Object.assign(new EventEmitter(), {
    process: () => ({ pid: 123 }),
    newPage: async () => {
      pages++
      return pageFor(async () => pixels, async () => undefined)
    },
    connected: true,
    close: async () => { attempts++; return await pending.promise },
    disconnect: async () => assert.fail('owned process')
  })
  const host = browserRenderHost({
    connect: async () => assert.fail('unexpected connect'),
    launch: async () => browser
  })
  const rendered = host.local.render(localRequest)
  await nextTurn()
  assert.equal(attempts, 1)
  t.mock.timers.tick(5_000)
  assert.equal((await rendered).kind, 'rendered')
  assert.deepEqual(host.logs.at(-1), { event: 'picture.browser.release', result: 'failed' })
  assert.deepEqual(await host.remote.capture(remoteRequest), { kind: 'not_rendered', code: 'local_renderer_unavailable' })
  pending.reject(new Error('late failure'))
  await nextTurn()
  assert.deepEqual([attempts, pages], [1, 1])
})

test('persistent captures retry only confirmed open pages and retire an unusable connection', async () => {
  for (const failure of ['transient', 'persistent', 'already closed', 'unknown']) {
    let attempts = 0
    let released = 0
    let open = true
    const browser = Object.assign(new EventEmitter(), {
      process: () => ({ pid: 123 }),
      newPage: async () => ({
        ...pageFor(async () => pixels, async () => {
          attempts++
          if (failure === 'already closed') open = false
          if (failure !== 'transient' || attempts === 1) throw new Error('page close failed')
          open = false
        }),
        ...(failure === 'unknown' ? {} : { isClosed: () => !open })
      }),
      disconnect: async () => assert.fail('owned process'),
      close: async () => { released++ }
    })
    const host = browserRenderHost({
      connect: async () => assert.fail('unexpected connect'),
      launch: async () => browser
    })
    assert.equal((await host.local.render({ ...localRequest, closeBrowserAfterRender: false })).kind, 'rendered')
    assert.equal(attempts, failure === 'transient' || failure === 'persistent' ? 2 : 1)
    assert.equal(released, failure === 'persistent' || failure === 'unknown' ? 1 : 0)
    assert.equal(!!host.manager.browser, released === 0)
    await host.manager.close()
    assert.equal(released, 1)
  }
})

test('a timed-out page close retires the lease without repeating a late rejection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = deferred<void>()
  let attempts = 0
  let released = 0
  const browser = Object.assign(new EventEmitter(), {
    process: () => ({ pid: 123 }),
    newPage: async () => ({
      ...pageFor(async () => pixels, async () => { attempts++; return await pending.promise }),
      isClosed: () => false
    }),
    close: async () => { released++ },
    disconnect: async () => assert.fail('owned process')
  })
  const host = browserRenderHost({
    connect: async () => assert.fail('unexpected connect'),
    launch: async () => browser
  })
  const rendered = host.local.render({ ...localRequest, closeBrowserAfterRender: false })
  await nextTurn()
  assert.equal(attempts, 1)
  t.mock.timers.tick(5_000)
  assert.equal((await rendered).kind, 'rendered')
  pending.reject(new Error('late failure'))
  await nextTurn()
  assert.deepEqual([attempts, released], [1, 1])
})
