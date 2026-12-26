import {
  createBrowserReleaseLog,
  releaseBrowserAfterRender,
  type BrowserHandle,
  type BrowserReleaseResult
} from '../browser-release.js'
import { finiteInteger } from '../host/host-config-values.js'
import type { BrowserPicturePort, PictureRenderResult } from './groupmate-picture-renderer.js'
import type { RemotePageBrowserPort } from './remote-picture-renderer.js'

const BROWSER_RELEASE_TIMEOUT_MS = 5_000
const MAX_PICTURE_RASTER_BYTES = 32 * 1024 * 1024
const MAX_IMAGE_BYTES = 8 * 1024 * 1024

type Viewport = { width: number, height: number, deviceScaleFactor: number }
type Navigation = { waitUntil: 'networkidle0', timeout: number }

interface Page {
  isClosed?(): boolean
  close(): Promise<void>
  setViewport(view: Viewport): Promise<void>
  setContent(html: string, options: Navigation): Promise<unknown>
  goto(url: string, options: Navigation): Promise<unknown>
  evaluate(script: () => number): Promise<number>
  screenshot(options: { type: 'png', fullPage: true }): Promise<Uint8Array>
}

interface Browser extends BrowserHandle {
  newPage(): Promise<Page>
  process?: () => { kill?: (signal?: string) => unknown } | null
}

export interface PictureBrowserManager {
  browser?: Browser | null | false
  getBrowser(): Promise<Browser | false>
}

interface BrowserHost {
  manager(): Promise<PictureBrowserManager>
  timeout(): unknown
  closeRemoteBrowser(): boolean
  onRelease(event: ReturnType<typeof createBrowserReleaseLog>): void
}

type Local = Parameters<BrowserPicturePort['render']>[0]
type Remote = Parameters<RemotePageBrowserPort['capture']>[0]

function createBrowserOperationBoundary (timeoutMs: number, signal?: AbortSignal) {
  const controller = new AbortController()
  const forward = () => controller.abort(signal?.reason)
  if (signal?.aborted) forward()
  else signal?.addEventListener('abort', forward, { once: true })
  const timer = setTimeout(() => controller.abort(new DOMException('browser operation timed out', 'TimeoutError')), timeoutMs)
  timer.unref?.()
  return {
    signal: controller.signal,
    dispose () {
      clearTimeout(timer)
      signal?.removeEventListener('abort', forward)
    }
  }
}

// Each operation hands its result either to the caller or to late cleanup.
// Abort rejects immediately even if a Puppeteer method never settles.
async function step<T> (signal: AbortSignal, run: () => Promise<T>, late?: (value: T) => Promise<void>): Promise<T> {
  if (signal.aborted) throw signal.reason
  return await new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    const detach = () => signal.removeEventListener('abort', abort)
    try {
      Promise.resolve(run()).then(value => {
        detach()
        if (signal.aborted) {
          if (late) void late(value).catch(() => undefined)
        } else resolve(value)
      }, error => { detach(); reject(error) })
    } catch (error) {
      detach()
      reject(error)
    }
  })
}

async function bounded<T> (operation: Promise<T>, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([operation, new Promise<T>(resolve => {
      timer = setTimeout(() => resolve(fallback), BROWSER_RELEASE_TIMEOUT_MS)
      timer.unref?.()
    })])
  } finally {
    clearTimeout(timer)
  }
}

async function closePageWithinBoundary (page: Page): Promise<boolean> {
  let waiting = true
  const close = async () => {
    if (page.isClosed?.()) return true
    try {
      await page.close()
    } catch {
      // A rejection may arrive after a successful close. Retry only a page
      // that is demonstrably still open, within the original cleanup budget.
      const closed = page.isClosed?.()
      if (!waiting || closed !== false) return closed === true
      await page.close()
    }
    return true
  }
  try {
    return await bounded(close(), false)
  } catch {
    return false
  } finally {
    waiting = false
  }
}

function boundedScreenshotDpr (width: number, height: number, requested: number): number | null {
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(requested) ||
    !Number.isFinite(height) || height <= 0) return null
  const maximum = Math.sqrt(MAX_PICTURE_RASTER_BYTES / (width * height * 4))
  const bounded = Math.min(Math.max(requested, 0.5), 4, maximum)
  return bounded < 0.5 ? null : Math.floor(bounded * 100) / 100
}

export function createBrowserRenderPorts (host: BrowserHost): {
  readonly local: BrowserPicturePort
  readonly remote: RemotePageBrowserPort
} {
  // Concurrent captures share the manager's cached handle, never the page.
  const usage = new WeakMap<Browser, { active: number, release: boolean, closing: boolean }>()

  async function acquire (manager: PictureBrowserManager) {
    const browser = await manager.getBrowser()
    if (!browser) return
    const state = usage.get(browser) ?? { active: 0, release: false, closing: false }
    if (state.closing) return
    usage.set(browser, state)
    state.active++
    return {
      browser,
      async finish (release: boolean) {
        state.release ||= release
        if (--state.active > 0 || !state.release) return
        state.closing = true
        let waiting = true
        const operation = releaseBrowserAfterRender({ browser, canRetry: () => waiting, reportFailure: () => undefined }).then(result => {
          if (result === 'closed' || result === 'disconnected') {
            if (manager.browser === browser) manager.browser = null
          } else {
            state.closing = false
          }
          return result
        })
        const outcome = await bounded<BrowserReleaseResult>(operation, 'failed')
        waiting = false
        if (outcome === 'failed') {
          // Avoid permanent local_renderer_unavailable deadlock when browser close hangs past timeout.
          if (manager.browser === browser) manager.browser = null
          try { browser.process?.()?.kill?.('SIGKILL') } catch { /* best-effort force termination */ }
        }
        try { host.onRelease(createBrowserReleaseLog(outcome)) } catch { /* best-effort telemetry */ }
      }
    }
  }

  async function capture (input: Local | Remote, signal?: AbortSignal): Promise<PictureRenderResult> {
    if (signal?.aborted) return Object.freeze({ kind: 'not_rendered', code: 'render_failed' })
    const local = 'html' in input
    if (local && input.live2d !== null) return Object.freeze({ kind: 'not_rendered', code: 'live2d_unavailable' })
    const timeout = finiteInteger(host.timeout(), input.timeoutMs, 1_000, input.timeoutMs)
    const boundary = createBrowserOperationBoundary(timeout, signal)
    const active = boundary.signal
    let lease: Awaited<ReturnType<typeof acquire>>
    let page: Page | undefined
    try {
      const manager = await step(active, () => host.manager())
      lease = await step(active, () => acquire(manager), async late => await late?.finish(true))
      if (!lease) return Object.freeze({ kind: 'not_rendered', code: 'local_renderer_unavailable' })
      const { browser } = lease
      const current = await step(active, () => browser.newPage(), async late => { await closePageWithinBoundary(late) })
      page = current
      const { width, deviceScaleFactor } = local ? input.viewport : input
      const viewport = (scale: number) => current.setViewport({ width, height: 720, deviceScaleFactor: scale })
      await step(active, () => viewport(Math.min(deviceScaleFactor, 1)))
      const options = { waitUntil: 'networkidle0', timeout } as const
      await step(active, () => local ? current.setContent(input.html, options) : current.goto(input.pageUrl, options))
      const height = await step(active, () => current.evaluate(() => Math.max(
        document.documentElement?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0
      )))
      const dpr = boundedScreenshotDpr(width, height, deviceScaleFactor)
      if (dpr === null || height > input.maxContentHeightCssPx) {
        return Object.freeze({ kind: 'not_rendered', code: 'height_limit' })
      }
      await step(active, () => viewport(dpr))
      const png = await step(active, () => current.screenshot({ type: 'png', fullPage: true }))
      if (active.aborted || !png.byteLength || png.byteLength > MAX_IMAGE_BYTES) {
        return Object.freeze({ kind: 'not_rendered', code: 'render_failed' })
      }
      return Object.freeze({
        kind: 'rendered',
        source: local ? 'local' : 'remote_page_local_browser',
        resource: Object.freeze({
          kind: 'buffer', data: new Uint8Array(png), mimeType: 'image/png', byteLength: png.byteLength
        })
      })
    } catch {
      return Object.freeze({ kind: 'not_rendered', code: active.aborted ? 'render_timeout' : 'render_failed' })
    } finally {
      // Abort and normal completion converge here. Late results use the same cleanup functions.
      try {
        const pageClosed = !page || await closePageWithinBoundary(page)
        await lease?.finish(!pageClosed || active.aborted || (local ? input.closeBrowserAfterRender : host.closeRemoteBrowser()))
      } finally {
        boundary.dispose()
      }
    }
  }

  return Object.freeze({ local: Object.freeze({ render: capture }), remote: Object.freeze({ capture }) })
}
