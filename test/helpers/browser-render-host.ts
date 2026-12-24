import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { createRequire } from 'node:module'
import { createBrowserRenderPorts, type PictureBrowserManager } from '../../src/runtime/presentation/browser-render-ports.js'
import * as release from '../../src/runtime/browser-release.js'
import { findProjectRoot } from './project-root.js'

const root = findProjectRoot(import.meta.url)
const requireFromEntry = createRequire(join(root, 'index.js'))

// Run the real legacy launcher without booting the host. Its dynamic Puppeteer import
// must always resolve inside the per-test fake, including after a timed-out launch.
const source = readFileSync(join(root, 'utils/browser.js'), 'utf8')
const code = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
}).outputText
const loadManager = new Function('require', 'exports', 'logger', code)

export function browserRenderHost (puppeteer: { connect?: () => Promise<unknown>, launch(): Promise<unknown> }) {
  const logs: unknown[] = []
  const logger = { mark: () => undefined, error: () => undefined, info: (event: unknown) => logs.push(event) }
  const Config = { chromeTimeoutMS: 120_000, closeBrowserAfterRender: true }
  const mod = {} as { default: PictureBrowserManager & { close(): Promise<void> } }
  function resolve (name: string): unknown {
    if (name === './config.js') return { Config }
    if (name === 'puppeteer') return puppeteer
    if (name === '../dist/runtime/browser-release.js') return release
    if (name === 'lodash') return requireFromEntry(name)
    throw new Error('Unexpected render dependency: ' + name)
  }
  loadManager(resolve, mod, logger)
  const manager = mod.default
  const ports = createBrowserRenderPorts({
    manager: async () => manager,
    timeout: () => Config.chromeTimeoutMS,
    closeRemoteBrowser: () => Config.closeBrowserAfterRender !== false,
    onRelease: logger.info
  })
  return { ...ports, manager, logs, Config }
}
