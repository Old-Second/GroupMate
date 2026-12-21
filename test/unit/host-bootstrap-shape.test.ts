import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  HOST_BOOTSTRAP_MAX_LINES,
  auditHostBootstrapShape
} from '../../src/verification/host-bootstrap-shape.js'
import { loadHostApps } from '../../src/runtime/host/host-composition.js'
import { createHostModelPort } from '../../src/runtime/host/host-model-port.js'
import { safeTextAtoms } from '../../src/runtime/host/host-presentation-hooks.js'
import {
  MAX_AUDIO_BYTES,
  boundedAudioBytes,
  boundedResponseBytes,
  createHostTtsPort,
  decodeBoundedAudioBase64
} from '../../src/runtime/host/host-tts-backend.js'

test('G10-H0 host bootstrap shape gate passes: thin wiring-only index.js and inward-only src/ dependencies', async () => {
  const result = await auditHostBootstrapShape(process.cwd())
  assert.equal(result.passed, true, JSON.stringify(result, null, 2))
  assert.ok(result.indexLineCount <= HOST_BOOTSTRAP_MAX_LINES)
  assert.equal(result.functionDeclarations, 0)
  assert.deepEqual(result.disallowedTopLevelStatements, [])
  assert.deepEqual(result.forbiddenSrcLegacyImports, [])
  assert.deepEqual(result.forbiddenSrcConfigIdentifiers, [])
})

test('loadHostApps preserves single-export keys and never drops additional exports from a multi-export app module', async () => {
  class AlphaApp {}
  class BetaFirstApp {}
  class BetaSecondApp {}
  const errors: unknown[] = []
  const loaded = await loadHostApps({
    files: ['alpha.js', 'beta.js', 'broken.js', 'README.md'],
    importAppModule: async file => {
      if (file === 'alpha.js') return { AlphaApp }
      if (file === 'beta.js') return { BetaFirstApp, BetaSecondApp }
      throw new Error('synthetic load failure')
    },
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: message => errors.push(message),
      debug: () => undefined
    }
  })

  assert.deepEqual(loaded.files, ['alpha.js', 'beta.js', 'broken.js'])
  assert.equal(loaded.apps.alpha, AlphaApp)
  assert.equal(loaded.apps.beta, BetaFirstApp)
  assert.equal(loaded.apps.BetaSecondApp, BetaSecondApp)
  assert.equal(Object.keys(loaded.apps).length, 3)
  assert.ok(errors.some(entry => String(entry).includes('broken')))
})

test('safeTextAtoms normalizes text, mentions, faces, markdown, and empty fallbacks', () => {
  const atoms = safeTextAtoms([
    'hello',
    { type: 'at', qq: 'all' },
    { type: 'at', data: { qq: 12345 } },
    { type: 'face', id: 7 },
    { type: 'face', id: -1 },
    { type: 'markdown', content: '**bold**' }
  ], 'fallback')
  assert.deepEqual(atoms, [
    { kind: 'text', text: 'hello' },
    { kind: 'at', target: 'all' },
    { kind: 'at', target: { userId: '12345' } },
    { kind: 'face', faceId: 7 },
    { kind: 'markdown', markdown: '**bold**' }
  ])
  assert.deepEqual(safeTextAtoms([], 'fallback-only'), [{ kind: 'text', text: 'fallback-only' }])
})

test('createHostModelPort fails closed when endpoint, apiKey, or compatibility profile drifts at runtime', async () => {
  const liveConfig: Record<string, unknown> = {
    openAiCompatibilityProfile: 'standard',
    openAiBaseUrl: 'https://fixture.invalid/v1',
    apiKey: 'initial-key',
    model: 'fixture-model'
  }
  const port = createHostModelPort({
    config: liveConfig,
    fetch: async () => new Response(JSON.stringify({
      id: 'cmpl-1',
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  })

  liveConfig.apiKey = 'mutated-key'
  await assert.rejects(
    () => port.complete({
      model: 'fixture-model',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      toolMode: 'disabled',
      streaming: false,
      maxOutputTokens: 32,
      reasoning: { enabled: false }
    }, new AbortController().signal),
    /API 配置已变更/
  )
})

test('host TTS helpers enforce MAX_AUDIO_BYTES and read temporary files before unlinking', async () => {
  assert.throws(() => boundedAudioBytes(new Uint8Array(0)), /invalid/)
  assert.throws(() => decodeBoundedAudioBase64(''), /invalid/)
  assert.equal(boundedAudioBytes(new Uint8Array([1, 2, 3])).byteLength, 3)

  await assert.rejects(
    () => boundedResponseBytes({
      ok: true,
      headers: { get: () => String(MAX_AUDIO_BYTES + 1) },
      body: (async function * () { yield new Uint8Array([1]) })()
    }, MAX_AUDIO_BYTES),
    /invalid/
  )

  const order: string[] = []
  const port = createHostTtsPort({
    botPicker: { pick: async () => ({ adapter: { name: 'OneBotv11' } }) as never },
    ttsConfigured: () => true,
    azureVoices: [{ code: 'zh-CN-XiaoxiaoNeural', name: '晓晓', languageDetail: '' }],
    generateVitsAudio: async () => new Uint8Array([1, 2, 3]),
    azureTts: {
      generateSsml: async () => '<speak/>',
      generateAudio: async () => '/tmp/synthetic-tts.wav'
    },
    voiceVoxTts: { generateAudio: async () => new Uint8Array([1]) },
    translate: async text => text,
    loadUploadRecord: async () => async () => null,
    segment: () => ({ record: (raw: unknown) => ({ file: raw }) }),
    fetch: async () => ({ ok: false }),
    statFile: async () => ({ isFile: () => true, size: 4 }),
    readFile: async localPath => {
      order.push(`read:${localPath}`)
      return new Uint8Array([9, 8, 7, 6])
    },
    unlinkFile: async localPath => {
      order.push(`unlink:${localPath}`)
    }
  })

  const result = await port.synthesize({
    target: { botId: '10000', scope: { kind: 'group', groupId: '9' } },
    text: '测试语音',
    mode: 'azure',
    voice: '晓晓'
  })
  assert.equal(result.kind, 'ready')
  assert.deepEqual(order, ['read:/tmp/synthetic-tts.wav', 'unlink:/tmp/synthetic-tts.wav'])
})
