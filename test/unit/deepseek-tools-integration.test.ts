import assert from 'node:assert/strict'
import test from 'node:test'
import type { AuthorizedToolContext } from '../../src/agent/tools/tool-context.js'
import type { ToolResult } from '../../src/agent/tools/tool-result.js'
import { createSearchTool } from '../../src/tools/SearchTool.js'
import { createWebsiteTool } from '../../src/tools/WebsiteTool.js'
import { createReadDocumentTool } from '../../src/tools/ReadDocumentTool.js'
import { selectToolVoice } from '../../src/runtime/tools/tool-voice-selection.js'
import type { PolicyFetch } from '../../src/runtime/tools/policy-fetch.js'

const context: AuthorizedToolContext = {
  runId: 'run-1',
  callId: 'call-1',
  snapshotId: 'snap-1',
  target: { kind: 'none' },
  facts: {
    botId: '10000',
    actor: { userId: '10001', role: 'member', isBotMaster: false },
    channel: { kind: 'group', botId: '10000', groupId: '20001' },
    scope: { kind: 'group', groupId: '20001' },
    actorGroupRole: 'member',
    botGroupRole: 'member',
    targetRole: 'none',
    targetExists: false,
    targetIsBotMaster: false
  },
  signal: new AbortController().signal
}

function firstText (result: ToolResult): string {
  assert.equal(result.status, 'success')
  const item = result.content[0]
  assert.ok(item !== undefined && item.type === 'text')
  return item.text
}

function mockFetch (fn: PolicyFetch['request']): PolicyFetch {
  return { request: fn } as unknown as PolicyFetch
}

test('SearchTool supports deepseek backend and fallback from failed primary backend', async () => {
  const ds = {
    isConfigured: () => true,
    search: async () => ({
      ok: true as const,
      data: {
        results: [
          { title: 'DeepSeek Result', url: 'https://example.com/ds', snippet: 'snip', summary: 'DS summary', content: '', rerankScore: 3 }
        ]
      }
    })
  }
  const direct = createSearchTool({
    policyFetch: mockFetch(async () => { throw new Error('should not hit') }),
    backend: 'deepseek',
    publicSource: 'bing',
    tavilyApiKey: '',
    bingApiKey: '',
    deepseekClient: ds
  })
  const directRes = await direct.execute({ q: 'hello', num: 3, topic: '', timeRange: '', searchDepth: '' }, context)
  assert.match(firstText(directRes), /DS summary/)

  // Fallback from tavily when tavily has no key / fails.
  const fb = createSearchTool({
    policyFetch: mockFetch(async () => { throw new Error('down') }),
    backend: 'tavily',
    publicSource: 'bing',
    tavilyApiKey: '',
    bingApiKey: '',
    deepseekClient: ds
  })
  const fbRes = await fb.execute({ q: 'hello', num: 3, topic: '', timeRange: '', searchDepth: '' }, context)
  assert.equal(fbRes.status, 'success')
})

test('WebsiteTool falls back to DeepSeek fetch on 403 or empty SPA shell', async () => {
  const ds = {
    isConfigured: () => true,
    fetchPage: async () => ({
      ok: true as const,
      data: { url: 'https://spa.example.com', title: 'SPA', content: 'Rendered markdown body text.' }
    })
  }
  const tool = createWebsiteTool({
    policyFetch: mockFetch(async () => ({
      status: 403,
      statusText: 'Forbidden',
      contentType: 'text/html',
      finalUrl: 'https://spa.example.com',
      body: Buffer.from('blocked', 'utf8')
    })),
    deepseekClient: ds
  })
  const res = await tool.execute({ url: 'https://spa.example.com' }, context)
  assert.match(firstText(res), /Rendered markdown body text/)

  const spaShell = createWebsiteTool({
    policyFetch: mockFetch(async () => ({
      status: 200,
      statusText: 'OK',
      contentType: 'text/html',
      finalUrl: 'https://spa.example.com',
      body: Buffer.from('<html><body><div id="root"></div><script></script></body></html>', 'utf8')
    })),
    deepseekClient: ds
  })
  const spaRes = await spaShell.execute({ url: 'https://spa.example.com' }, context)
  assert.match(firstText(spaRes), /Rendered markdown body text/)
})

test('ReadDocumentTool downloads file via host resolver and runs DeepSeek OCR', async () => {
  const tool = createReadDocumentTool({
    policyFetch: mockFetch(async () => ({
      status: 200,
      statusText: 'OK',
      contentType: 'application/pdf',
      finalUrl: 'https://files.example.com/report.pdf',
      body: Buffer.from('%PDF-1.4 sample', 'utf8')
    })),
    deepseekClient: {
      isConfigured: () => true,
      ocrDocument: async input => {
        assert.equal(input.filename, 'report.pdf')
        return { ok: true, data: { text: '季度总结正文', pageCount: 1 } }
      }
    },
    resolveFileUrl: async () => ({ url: 'https://files.example.com/report.pdf', filename: 'report.pdf' })
  })
  const res = await tool.execute({ url: '', fileId: 'file-123', filename: '' }, context)
  assert.equal(firstText(res), '季度总结正文')
})

test('selectToolVoice supports deepseek stella/tide aliases', () => {
  assert.equal(selectToolVoice({
    requested: '女声', mode: 'deepseek', activeVoice: 'stella', vits: [], azure: [], voicevox: []
  }), 'stella')
  assert.equal(selectToolVoice({
    requested: 'tide', mode: 'deepseek', activeVoice: 'stella', vits: [], azure: [], voicevox: []
  }), 'tide')
  assert.equal(selectToolVoice({
    requested: 'unknown', mode: 'deepseek', activeVoice: 'stella', vits: [], azure: [], voicevox: []
  }), null)
})
