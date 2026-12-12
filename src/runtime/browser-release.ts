type MaybePromise<T> = T | Promise<T>

export interface BrowserHandle {
  readonly connected?: boolean
  isConnected?: () => boolean
  process?: () => unknown
  close?: () => MaybePromise<void>
  disconnect?: () => MaybePromise<void>
  removeAllListeners?: (event: string) => unknown
}

interface BrowserReleaseOperations {
  browser?: BrowserHandle | false | null
  reportFailure: (error: unknown) => void
  canRetry?: () => boolean
}

export type BrowserReleaseResult = 'closed' | 'disconnected' | 'failed' | 'skipped'

const browserReleaseResults = new Set<BrowserReleaseResult>([
  'closed',
  'disconnected',
  'failed',
  'skipped'
])

export function createBrowserReleaseLog (result: unknown) {
  return {
    event: 'picture.browser.release',
    result: typeof result === 'string' && browserReleaseResults.has(result as BrowserReleaseResult)
      ? result as BrowserReleaseResult
      : 'unknown'
  } as const
}

function createUnsupportedError () {
  return Object.assign(new Error('Browser handle cannot be released'), {
    name: 'BrowserReleaseUnsupportedError',
    code: 'unsupported_browser'
  })
}

// The manager knows how a handle was acquired even on older Chromium clients
// without process(). Never turn a failed disconnect into a process close.
const borrowed = new WeakSet<BrowserHandle>()
const pending = new WeakMap<BrowserHandle, Promise<BrowserReleaseResult>>()

export function rememberBrowserConnection <T extends BrowserHandle> (browser: T): T {
  borrowed.add(browser)
  return browser
}

function stillConnected (browser: BrowserHandle): boolean {
  try {
    const current = browser.isConnected?.()
    const flag = browser.connected
    return current !== false && flag !== false && (current === true || flag === true)
  } catch {
    return false
  }
}

async function release (browser: BrowserHandle, operations: BrowserReleaseOperations): Promise<BrowserReleaseResult> {
  try {
    browser.removeAllListeners?.('disconnected')
    const shared = borrowed.has(browser) || (typeof browser.process === 'function' && browser.process() === null)
    const close = !shared && typeof browser.close === 'function'
    const perform = close ? browser.close : browser.disconnect
    if (!perform) throw createUnsupportedError()
    try {
      await perform.call(browser)
    } catch (error) {
      // Only retry a rejected operation on a demonstrably live connection.
      // A timeout, a lost acknowledgement or an unknown state cannot authorize a retry.
      if (operations.canRetry?.() === false || !stillConnected(browser)) throw error
      await perform.call(browser)
    }
    return close ? 'closed' : 'disconnected'
  } catch (error) {
    try { operations.reportFailure(error) } catch { /* Diagnostics cannot replace a rendered reply. */ }
    return 'failed'
  }
}

export async function releaseBrowserAfterRender (
  operations: BrowserReleaseOperations
): Promise<BrowserReleaseResult> {
  const browser = operations.browser
  if (!browser) return 'skipped'
  const current = pending.get(browser)
  if (current) return await current
  const operation = release(browser, operations)
  pending.set(browser, operation)
  try {
    return await operation
  } finally {
    pending.delete(browser)
  }
}
