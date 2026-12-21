import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createDeepSeekToolClient,
  isDeepSeekHostname,
  resolveDeepSeekToolsAuth
} from '../../src/runtime/tools/deepseek-tool-client.js'
import type { PolicyRequest, PolicyResponse } from '../../src/runtime/tools/policy-fetch.js'

const dummyKey = ['fixture', 'ds', 'secret'].join('-')
const proxyKey = ['fixture', 'proxy', 'secret'].join('-')

function mockPolicyFetch (handler: (req: PolicyRequest) => Promise<PolicyResponse> | PolicyResponse) {
  const seen: PolicyRequest[] = []
  return {
    seen,
    policyFetch: {
      request: async (req: PolicyRequest) => {
        seen.push(req)
        return await handler(req)
      }
    }
  }
}

function jsonResponse (data: unknown, status = 200): PolicyResponse {
  return {
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    contentType: 'application/json',
    finalUrl: 'https://api.deepseek.com/v1/tools/mock',
    body: Buffer.from(JSON.stringify(data), 'utf8')
  }
}

test('resolveDeepSeekToolsAuth enforces strict host isolation', () => {
  assert.equal(isDeepSeekHostname('api.deepseek.com'), true)
  assert.equal(isDeepSeekHostname('sub.deepseek.com'), true)
  assert.equal(isDeepSeekHostname('deepseek.com.evil.example'), false)

  // Non-DeepSeek OpenAI proxy key must NEVER be forwarded to api.deepseek.com.
  assert.equal(resolveDeepSeekToolsAuth({
    apiKey: proxyKey,
    openAiBaseUrl: 'https://proxy.example.com/v1'
  }), null)

  // DeepSeek OpenAI-compatible host reuses apiKey.
  const reused = resolveDeepSeekToolsAuth({
    apiKey: dummyKey,
    openAiBaseUrl: 'https://api.deepseek.com/v1'
  })
  assert.deepEqual(reused, {
    origin: 'https://api.deepseek.com',
    apiKey: dummyKey,
    source: 'openai_compatible'
  })

  // Dedicated key overrides even with non-DeepSeek main proxy.
  const dedicated = resolveDeepSeekToolsAuth({
    apiKey: proxyKey,
    openAiBaseUrl: 'https://proxy.example.com/v1',
    deepseekToolsApiKey: dummyKey,
    deepseekToolsBaseUrl: 'https://api.deepseek.com/v1'
  })
  assert.deepEqual(dedicated, {
    origin: 'https://api.deepseek.com',
    apiKey: dummyKey,
    source: 'dedicated'
  })

  // Reject insecure HTTP override.
  assert.equal(resolveDeepSeekToolsAuth({
    deepseekToolsApiKey: dummyKey,
    deepseekToolsBaseUrl: 'http://api.deepseek.com'
  }), null)
})

test('DeepSeekToolClient handles search, fetchPage, asr, tts, and ocr', async () => {
  const { seen, policyFetch } = mockPolicyFetch(req => {
    if (req.url.endsWith('/v1/tools/search')) {
      return jsonResponse({
        results: [
          { title: 'Result A', url: 'https://example.com/a', snippet: 's', summary: 'long summary', content: '', rerank_score: 2.5 }
        ]
      })
    }
    if (req.url.endsWith('/v1/tools/fetch')) {
      return jsonResponse({ title: 'Hello', markdown: '# Hello\n\nRendered content.' })
    }
    if (req.url.endsWith('/v1/tools/asr')) {
      return jsonResponse({ text: '你好世界', duration_ms: 1500 })
    }
    if (req.url.endsWith('/v1/tools/tts')) {
      return {
        status: 200,
        statusText: 'OK',
        contentType: 'audio/wav',
        finalUrl: req.url,
        body: Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary')
      }
    }
    if (req.url.endsWith('/v1/tools/ocr')) {
      return jsonResponse({ pages: [{ markdown: 'Page 1' }, { text: 'Page 2' }] })
    }
    return jsonResponse({}, 404)
  })

  const client = createDeepSeekToolClient({
    policyFetch,
    config: () => ({ apiKey: dummyKey, openAiBaseUrl: 'https://api.deepseek.com' })
  })
  assert.equal(client.isConfigured(), true)

  const searchRes = await client.search({ query: 'test', count: 3, oriQuestion: 'what is test' })
  assert.equal(searchRes.ok, true)
  if (searchRes.ok) {
    assert.equal(searchRes.data.results.length, 1)
    assert.equal(searchRes.data.results[0]?.summary, 'long summary')
  }

  const fetchRes = await client.fetchPage({ url: 'https://example.com/page' })
  assert.equal(fetchRes.ok, true)
  if (fetchRes.ok) {
    assert.equal(fetchRes.data.title, 'Hello')
    assert.match(fetchRes.data.content, /Rendered content/)
  }

  const asrRes = await client.transcribeAudio({
    bytes: Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary'),
    filename: 'voice.wav',
    mimeType: 'audio/wav'
  })
  assert.equal(asrRes.ok, true)
  if (asrRes.ok) {
    assert.equal(asrRes.data.text, '你好世界')
    assert.equal(asrRes.data.durationMs, 1500)
  }

  const ttsRes = await client.synthesizeSpeech({ text: '测试语音', voiceId: 'tide' })
  assert.equal(ttsRes.ok, true)
  if (ttsRes.ok) assert.ok(ttsRes.data.byteLength > 8)

  const ocrRes = await client.ocrDocument({
    bytes: Buffer.from('%PDF-1.4', 'utf8'),
    filename: 'doc.pdf',
    mimeType: 'application/pdf'
  })
  assert.equal(ocrRes.ok, true)
  if (ocrRes.ok) {
    assert.equal(ocrRes.data.text, 'Page 1\n\nPage 2')
    assert.equal(ocrRes.data.pageCount, 2)
  }

  assert.equal(seen.length, 5)
  assert.ok(seen.every(r => r.headers?.authorization === `Bearer ${dummyKey}`))
  assert.equal(JSON.parse(String(seen[3]?.body)).voice_id, 'tide')
})

test('DeepSeekToolClient rejects unconfigured, oversized, and HTTP error responses safely', async () => {
  const unconfigured = createDeepSeekToolClient({
    policyFetch: mockPolicyFetch(() => jsonResponse({})).policyFetch,
    config: () => ({ apiKey: proxyKey, openAiBaseUrl: 'https://other.example.com/v1' })
  })
  assert.equal(unconfigured.isConfigured(), false)
  const res = await unconfigured.search({ query: 'hello' })
  assert.equal(res.ok, false)
  if (!res.ok) assert.equal(res.code, 'not_configured')

  const failing = createDeepSeekToolClient({
    policyFetch: mockPolicyFetch(() => jsonResponse({ error: dummyKey }, 429)).policyFetch,
    config: () => ({ deepseekToolsApiKey: dummyKey })
  })
  const errRes = await failing.search({ query: 'hello' })
  assert.equal(errRes.ok, false)
  if (!errRes.ok) {
    assert.equal(errRes.code, 'http_error')
    assert.equal(errRes.status, 429)
    assert.ok(!errRes.message.includes(dummyKey))
  }

  const tooLarge = await failing.transcribeAudio({
    bytes: new Uint8Array(8 * 1024 * 1024 + 1),
    filename: 'big.wav'
  })
  assert.equal(tooLarge.ok, false)
  if (!tooLarge.ok) assert.equal(tooLarge.code, 'invalid_input')
})
