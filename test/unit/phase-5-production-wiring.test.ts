import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import ts from 'typescript'

const root = process.cwd()
const localImport = /(?:import\s+(?:[^'";]+?\s+from\s+)?|import\s*\()(['"])(\.{1,2}\/[^'"]+)\1/g

async function source (file: string): Promise<string> {
  return await readFile(path.join(root, file), 'utf8')
}

async function exists (file: string): Promise<boolean> {
  try {
    await access(path.join(root, file))
    return true
  } catch {
    return false
  }
}

async function resolveImport (from: string, specifier: string): Promise<string | null> {
  const candidate = path.normalize(path.join(path.dirname(from), specifier))
  for (const file of [candidate, `${candidate}.js`, path.join(candidate, 'index.js')]) {
    if (await exists(file)) return file
  }
  return null
}

async function productionGraph (): Promise<ReadonlyMap<string, string>> {
  const sources = new Map<string, string>()
  const queue = ['index.js']
  while (queue.length > 0) {
    const file = queue.shift() as string
    if (sources.has(file)) continue
    const contents = await source(file)
    sources.set(file, contents)
    localImport.lastIndex = 0
    for (const match of contents.matchAll(localImport)) {
      const resolved = await resolveImport(file, match[2] as string)
      if (resolved !== null && !sources.has(resolved)) queue.push(resolved)
    }
  }
  return sources
}

test('Phase 5 production entries reach one run engine and one OpenAI-compatible transport', async () => {
  const graph = await productionGraph()
  const files = [...graph.keys()].sort()
  assert.deepEqual(
    files.filter(file => file === 'dist/agent/run/run-engine.js'),
    ['dist/agent/run/run-engine.js']
  )
  assert.deepEqual(
    files.filter(file => file === 'dist/agent/model/openai-compatible-adapter.js'),
    ['dist/agent/model/openai-compatible-adapter.js']
  )
  assert.equal(files.includes('model/core.js'), false)
  assert.equal(files.includes('utils/openai/chatgpt-api.js'), false)
  assert.equal(files.includes('dist/runtime/completion-facade.js'), false)
  const combined = [...graph.values()].join('\n')
  assert.doesNotMatch(
    combined,
    /agentRuntimeMode|legacyRuntime|newRuntime|catch\s*\([^)]*\)\s*\{[^}]*model\/core\.js/s
  )
})

test('Phase 5 approval app accepts only an exact quoted decision', async () => {
  const approval = await source('apps/approval.js')
  assert.match(approval, /\^\(确认\|拒绝\)\$/)
  assert.doesNotMatch(approval, /#确认|#拒绝|token|finalize/i)
  assert.match(approval, /priority:\s*1143/)
  assert.match(
    approval,
    /getProductionYunzaiAgent\(\)\.approvalController\.confirmToolOperation\(event\)/
  )
})

test('Task 2 host entries hand off one exact presentation intent scalar', async () => {
  const [chat, bym, bridge] = await Promise.all([
    source('src/runtime/yunzai-chat-controller.ts'),
    source('src/runtime/yunzai-bym-controller.ts'),
    source('src/runtime/agent-service-bridge.ts')
  ])
  assert.match(chat, /kind:\s*'ordinary'/)
  assert.match(chat, /forcePicture/)
  assert.match(chat, /presentationRoute:\s*prepared\.route/)
  assert.match(bym, /kind:\s*'proactive'/)
  assert.match(bym, /recallAfterMs/)
  assert.match(bym, /Math\.min\(\s*Math\.max\(Math\.trunc\(/)
  assert.doesNotMatch(bridge, /bymFuckRecallTime|forcePictureMode/)
  assert.match(
    bridge,
    /onTerminalSnapshot:\s*snapshot\s*=>\s*\{[\s\S]*?terminalFacts\.acceptSnapshot\(snapshot\)[\s\S]*?type:\s*'terminal_snapshot'/
  )
  assert.match(
    bridge,
    /onTerminalCommitReceipt:\s*receipt\s*=>\s*\{[\s\S]*?terminalFacts\.acceptCommitReceipt\(receipt\)[\s\S]*?type:\s*'terminal_commit'/
  )
})

test('Task 5 contracts have one canonical owner and consumers import those types', async () => {
  const [completion, observation, service, bridge, router, routerTest] = await Promise.all([
    source('src/agent/contracts/completion.ts'),
    source('src/runtime/request-observation.ts'),
    source('src/runtime/agent-service.ts'),
    source('src/runtime/agent-service-bridge.ts'),
    source('src/runtime/run-approval-router.ts'),
    source('test/unit/approval-reference-router.test.ts')
  ])
  assert.match(completion, /export type SessionPersistenceOutcome\s*=/)
  assert.doesNotMatch(observation, /(?:export\s+)?type SessionPersistenceOutcome\s*=/)
  assert.match(observation, /export type \{ SessionPersistenceOutcome \} from '\.\.\/agent\/contracts\/completion\.js'/)
  assert.match(service, /import type \{ SessionPersistenceOutcome \} from '\.\.\/agent\/contracts\/completion\.js'/)
  assert.match(observation, /export interface ApprovalRecoveryDeferred/)
  assert.doesNotMatch(service, /export interface ApprovalRecoveryDeferred/)
  assert.equal(
    [observation, service, bridge, router]
      .flatMap(value => value.match(/export interface ApprovalRecoveryDeferred/g) ?? [])
      .length,
    1
  )
  for (const [value, modulePath] of [
    [service, "from './request-observation.js'"],
    [bridge, "from './request-observation.js'"],
    [router, "from './request-observation.js'"],
    [routerTest, "from '../../src/runtime/request-observation.js'"]
  ]) {
    assert.equal(value.includes('ApprovalRecoveryDeferred'), true)
    assert.equal(value.includes(modulePath), true)
  }
})

test('index initializes the graph before importing apps', async () => {
  const [index, composition] = await Promise.all([
    source('index.js'),
    source('src/runtime/host/host-composition.ts')
  ])
  assert.match(index, /from '\.\/dist\/runtime\/host\/host-composition\.js'/)
  assert.match(index, /await bootstrapGroupMateHost\(/)
  const initialize = composition.indexOf('initializeProductionYunzaiAgent({')
  const discover = composition.indexOf("resolvePluginPath('apps')")
  const importApps = index.indexOf('import(`./apps/${file}`)')
  assert.ok(initialize >= 0)
  assert.ok(discover > initialize)
  assert.ok(importApps >= 0)
  assert.doesNotMatch(composition.slice(0, initialize), /loadHostApps\(/)
  assert.equal((composition.match(/initializeProductionYunzaiAgent\(/g) ?? []).length, 1)
})

test('Phase 6 bootstrap removes the Plan 2 discard edge and gates request facts', async () => {
  const [index, composition, production] = await Promise.all([
    source('index.js'),
    source('src/runtime/host/host-composition.ts'),
    source('src/runtime/production-yunzai-agent.ts')
  ])
  for (const value of [index, composition, production]) {
    assert.doesNotMatch(value, /createPlan2DiscardingRequestObservationPublisher/)
  }
  assert.doesNotMatch(index + composition, /parseRequestObservation|requestObservations/)
  assert.match(production, /publisher:\s*Object\.freeze\(\{[\s\S]*?observability\.publish\(Object\.freeze\(\{[\s\S]*?type:\s*'request'/)
  assert.match(production, /new RunObservationPolicyGate/)
})

function inspectProductionTtsSource (file: string, contents: string): void {
  const scriptKind = file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS
  const ast = ts.createSourceFile(file, contents, ts.ScriptTarget.Latest, true, scriptKind)
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) &&
      /utils\/common\.js$/.test(node.moduleSpecifier.text)) {
      const clause = node.importClause
      assert.equal(clause?.namedBindings !== undefined, false)
      assert.equal(clause?.name?.text === 'generateAudio', false)
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      assert.notEqual(node.expression.text, 'generateAudio')
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
}

test('production bootstrap constructs the TTS port without the legacy event audio adapter', async () => {
  const [index, ttsBackend, composition] = await Promise.all([
    source('index.js'),
    source('src/runtime/host/host-tts-backend.ts'),
    source('src/runtime/host/host-composition.ts')
  ])
  assert.match(ttsBackend, /createYunzaiTtsReplyPort\(\{ targets: ttsTargets, backend: ttsBackend \}\)/)
  assert.match(composition, /synthesizeAudio:\s*async \(event, text, voice, signal\)/)
  assert.match(composition, /const result = await tts\.synthesize\(/)
  assert.doesNotMatch(index, /from ['"]\.\/utils\/common\.js['"]/)
  assert.doesNotMatch(ttsBackend + composition, /utils\/common\.js/)
})

test('production browser release follows the shared-process low-memory policy', async () => {
  const [index, browserPicture] = await Promise.all([
    source('index.js'),
    source('src/runtime/host/host-browser-picture.ts')
  ])
  assert.match(browserPicture, /createBrowserRenderPorts\(\{/)
  assert.match(browserPicture, /browser: browserPorts\.local/)
  assert.match(browserPicture, /localBrowser: browserPorts\.remote/)
  assert.match(browserPicture, /config\.chromeTimeoutMS/)
  assert.match(browserPicture, /closeRemoteBrowser: \(\) => config\.closeBrowserAfterRender !== false/)
  const port = await source('src/runtime/presentation/browser-render-ports.ts')
  assert.match(port, /releaseBrowserAfterRender\(\{ browser,/)
  assert.match(port, /createBrowserReleaseLog\(outcome\)/)
  assert.match(port, /result === 'closed' \|\| result === 'disconnected'/)
  assert.match(port, /BROWSER_RELEASE_TIMEOUT_MS/)
  assert.match(port, /MAX_PICTURE_RASTER_BYTES/)
  assert.match(port, /boundedScreenshotDpr/)
  assert.match(port, /createBrowserOperationBoundary/)
  assert.match(port, /closePageWithinBoundary/)
  assert.doesNotMatch(index + browserPicture + port, /manager\??\.close\(\)/)
})

test('production model transport is graph-stable and fails closed on configuration drift', async () => {
  const [modelHost, composition] = await Promise.all([
    source('src/runtime/host/host-model-port.ts'),
    source('src/runtime/host/host-composition.ts')
  ])
  const port = /export function createHostModelPort \([\s\S]*?\)[\s\S]*?\{([\s\S]*?)\n\}/.exec(modelHost)?.[1] ?? ''
  assert.match(port, /const selected = resolveOpenAICompatibleModelRuntimeConfig/)
  assert.match(port, /const endpoint = normalizedText\(config\.openAiBaseUrl/)
  assert.match(port, /const apiKey = normalizedText\(config\.apiKey/)
  assert.match(port, /const getAdapter = \(\) => \{/)
  assert.match(port, /const current = resolveOpenAICompatibleModelRuntimeConfig\(\{/)
  assert.match(port, /openAiCompatibilityProfile:\s*config\.openAiCompatibilityProfile/)
  assert.match(port, /current\.configuredProfile !== selected\.configuredProfile/)
  assert.match(port, /normalizedText\(config\.openAiBaseUrl[^\n]*!== endpoint/)
  assert.match(port, /normalizedText\(config\.apiKey[^\n]*!== apiKey/)
  assert.match(port, /throw new ModelProviderError/)
  assert.match(port, /new OpenAICompatibleAdapter\(\{/)
  assert.match(port, /endpoint,\s*\n\s*apiKey,/)
  assert.match(port, /profile:\s*selected\.profile/)
  assert.doesNotMatch(port, /if \(adapter !== undefined\) return adapter/)
  assert.match(composition, /model:\s*\(\) => normalizedText\(config\.model/)
})

test('Task 6 has one lazy Agent-only isolation source and re-derives recovery from checkpoint address', async () => {
  const [production, bridge, service, engine, journal, checkpoint] = await Promise.all([
    source('src/runtime/production-yunzai-agent.ts'),
    source('src/runtime/agent-service-bridge.ts'),
    source('src/runtime/agent-service.ts'),
    source('src/agent/run/run-engine.ts'),
    source('src/agent/run/run-content-journal.ts'),
    source('src/agent/run/run-checkpoint.ts')
  ])
  assert.match(production, /createProviderIsolationIdSource/)
  assert.match(
    production,
    /resolvePluginPath\('data',\s*'identity'\)/
  )
  assert.match(production, /providerIsolationIdSourceFactory/)
  assert.match(
    bridge,
    /selected\.profile\.cacheIsolation\s*===\s*'conversation_required'/
  )
  assert.match(
    bridge,
    /createRuntime:\s*async\s*(?:request|\(request,\s*signal,\s*inherited,\s*legacyHistory\))[\s\S]*?request\.sessionAddress[\s\S]*?providerRequestMetadata/
  )
  assert.match(
    bridge,
    /recoverRuntime:\s*async\s*(?:checkpoint|\(checkpoint,\s*signal\))[\s\S]*?checkpoint\.sessionAddress[\s\S]*?providerRequestMetadata/
  )
  assert.match(service, /providerRequestMetadata:\s*runtime\.binding\.providerRequestMetadata/)
  assert.match(engine, /metadata:\s*runtime\.providerRequestMetadata/)
  assert.match(journal, /snapshotModelRequestForJournal[\s\S]*?model:[\s\S]*?reasoning:/)
  assert.doesNotMatch(checkpoint, /cacheIsolationId|ProviderRequestMetadata/)
  const graph = await productionGraph()
  assert.deepEqual(
    [...graph.keys()].filter(file => file === 'dist/runtime/provider-isolation-id.js'),
    ['dist/runtime/provider-isolation-id.js']
  )
  assert.equal([...graph.keys()].some(file => file === 'dist/runtime/completion-facade.js'), false)
})

test('production TTS materializes bounded audio before deleting temporary files', async () => {
  const ttsBackend = await source('src/runtime/host/host-tts-backend.ts')
  assert.match(ttsBackend, /boundedResponseBytes\(response, MAX_AUDIO_BYTES\)/)
  assert.match(ttsBackend, /await dependencies\.readFile\(localPath\)/)
  assert.match(ttsBackend, /kind:\s*'buffer', data/)
  assert.match(ttsBackend, /runLowMemoryTts/)
  assert.match(ttsBackend, /MAX_AUDIO_BYTES/)
  assert.match(ttsBackend, /generateVitsAudio\([^)]*signal/s)
  assert.match(ttsBackend, /azureTts\.generateAudio\([^)]*signal/s)
  assert.match(ttsBackend, /voiceVoxTts\.generateAudio\([^)]*signal/s)
  assert.match(ttsBackend, /uploadRecord\([^)]*signal/s)
  assert.ok(
    ttsBackend.indexOf('await dependencies.readFile(localPath)') <
      ttsBackend.indexOf('await dependencies.unlinkFile(temporaryFile)')
  )
})

test('production TTS imports reject the common event adapter but allow lower-level backend methods', async () => {
  const files = [
    'index.js',
    'apps/chat.js',
    'apps/bym.js',
    'src/runtime/host/host-tts-backend.ts',
    'src/runtime/host/host-composition.ts',
    'src/runtime/runtime-presentation-hooks.ts',
    'src/runtime/production-yunzai-agent.ts',
    'src/runtime/presentation/yunzai-tts-reply-port.ts'
  ]
  for (const file of files) inspectProductionTtsSource(file, await source(file))
  const ttsBackend = await source('src/runtime/host/host-tts-backend.ts')
  assert.match(ttsBackend, /azureTts\.generateAudio\(/)
  assert.match(ttsBackend, /voiceVoxTts\.generateAudio\(/)
})

test('Presenter modules import no observation contracts and coordinator publishes safe facts only', async () => {
  const presentationFiles = [
    'src/runtime/presentation/reply-presenter.ts',
    'src/runtime/presentation/yunzai-outbound-port.ts',
    'src/runtime/presentation/tts-reply-presentation.ts',
    'src/runtime/picture-reply.ts'
  ]
  for (const file of presentationFiles) {
    const contents = await source(file)
    assert.doesNotMatch(contents, /request-observation|run-observation/)
  }
  const coordinator = await source('src/runtime/request-observation-completion.ts')
  assert.match(coordinator, /finalizeRequestObservation/)
  assert.match(coordinator, /input\.publisher\.publish\(observation\)/)
  assert.doesNotMatch(coordinator, /messageId|targetId|prompt|settings|receipts/)
})
