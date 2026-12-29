import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createQueryUserinfoTool } from '../../src/tools/QueryUserinfoTool.js'
import type { AuthorizedToolContext, ToolRuntimeFacts } from '../../src/agent/tools/tool-context.js'
import { ToolRegistry } from '../../src/agent/tools/tool-registry.js'
import { parseToolResult } from '../../src/agent/tools/tool-result.js'
import type { PolicyTransportRequest, PolicyTransportResponse } from '../../src/runtime/tools/policy-fetch.js'
import { PolicyFetch } from '../../src/runtime/tools/policy-fetch.js'
import { NetworkPolicy } from '../../src/agent/tools/network-policy.js'
import { createQueryToolRuntime } from '../../src/runtime/tools/tool-runtime-factory.js'

const facts: ToolRuntimeFacts = {
  botId: '10000',
  actor: { userId: '7', role: 'member', isBotMaster: false },
  channel: { kind: 'group', botId: '10000', groupId: '9' },
  scope: { kind: 'group', groupId: '9' },
  botGroupRole: 'admin',
  actorGroupRole: 'member',
  targetRole: 'none',
  targetIsBotMaster: false,
  targetExists: true
}

const context: AuthorizedToolContext = {
  runId: 'run-1',
  callId: 'call-1',
  snapshotId: 'snapshot-1',
  facts,
  target: { kind: 'none' },
  signal: new AbortController().signal
}

function response (body: unknown, options: {
  status?: number
  contentType?: string
} = {}): PolicyTransportResponse {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    status: options.status ?? 200,
    statusText: options.status === undefined || options.status === 200 ? 'OK' : 'Upstream Error',
    headers: { 'content-type': options.contentType ?? 'application/json' },
    body: (async function * () { yield Buffer.from(text) })()
  }
}

function policyFetchFixture (
  handler: (request: PolicyTransportRequest) => PolicyTransportResponse | Promise<PolicyTransportResponse>
): { policyFetch: PolicyFetch; calls: PolicyTransportRequest[] } {
  const calls: PolicyTransportRequest[] = []
  return {
    calls,
    policyFetch: new PolicyFetch({
      networkPolicy: new NetworkPolicy({
        resolve: async () => [{ address: '93.184.216.34', family: 4 }]
      }),
      transport: {
        request: async request => {
          calls.push(request)
          return await handler(request)
        }
      }
    })
  }
}

function runtime (options: {
  policyFetch: PolicyFetch
  searchSource?: 'tavily' | 'bing' | 'public'
  tavilyApiKey?: string
  bingApiKey?: string
  amapKey?: string
  githubApiKey?: string
  imageSearchSource?: 'tavily' | 'brave' | 'public'
  braveSearchApiKey?: string
  extraUrl?: string
}): ReturnType<typeof createQueryToolRuntime> {
  return createQueryToolRuntime({
    policyFetch: options.policyFetch,
    config: {
      searchSource: options.searchSource ?? 'public',
      publicSearchSource: 'bing',
      tavilyApiKey: options.tavilyApiKey ?? '',
      bingApiKey: options.bingApiKey ?? '',
      amapKey: options.amapKey ?? 'amap-key',
      amapApiBaseUrl: 'https://restapi.amap.com',
      githubApiBaseUrl: 'https://api.github.com',
      githubApiKey: options.githubApiKey ?? '',
      imageSearchSource: options.imageSearchSource ?? 'public',
      braveSearchApiKey: options.braveSearchApiKey ?? '',
      extraUrl: options.extraUrl ?? 'https://caption.example.com'
    },
    currentGroupMembers: async () => new Map([
      ['7', { userId: '7', nickname: 'sender', role: 'member' }],
      ['8', { userId: '8', nickname: 'other', role: 'member' }]
    ]),
    queryGame: async () => ({
      kind: 'buffer', data: Buffer.from('game'), mimeType: 'image/png', byteLength: 4
    }),
    sendGameImage: async () => {}
  })
}

test('query and local utility runtime exposes sixteen unique canonical definitions', () => {
  const { policyFetch } = policyFetchFixture(() => response({ data: [] }))
  const created = runtime({ policyFetch })
  assert.deepEqual(created.definitions.map(tool => tool.name), [
    'search', 'randomChoice', 'dateTime', 'unitConvert', 'website', 'readDocument', 'weather', 'github', 'queryUserinfo', 'queryGenshin',
    'queryStarRail', 'searchImage', 'searchVideo', 'readBilibiliVideo', 'searchMusic', 'imageCaption'
  ])
  assert.equal(new Set(created.definitions.map(tool => tool.name)).size, 16)
  assert.ok(created.registry instanceof ToolRegistry)
  assert.equal(created.definitions.filter(tool => tool.name === 'search').length, 1)
  assert.equal(created.definitions.find(tool => tool.name === 'website')?.network, 'open_http')
  assert.equal(created.definitions.find(tool => tool.name === 'website')?.readOnly, true)
  for (const definition of created.definitions) {
    assert.equal(definition.executionClass, definition.effect)
    assert.equal(definition.retrySafe, !['queryGenshin', 'queryStarRail', 'imageCaption', 'randomChoice', 'searchVideo'].includes(definition.name))
  }
})

test('POST-backed search definitions are never marked retry safe', () => {
  const { policyFetch } = policyFetchFixture(() => response({ data: [] }))
  for (const definition of [
    runtime({ policyFetch, searchSource: 'tavily', tavilyApiKey: 'key' })
      .definitions.find(tool => tool.name === 'search'),
    runtime({ policyFetch, imageSearchSource: 'tavily', tavilyApiKey: 'key' })
      .definitions.find(tool => tool.name === 'searchImage')
  ]) {
    assert.ok(definition)
    assert.equal(definition.executionClass, 'read_only')
    assert.equal(definition.retrySafe, false)
  }
})

test('search tool selects one configured backend and never leaks its key', async () => {
  const fixture = policyFetchFixture(() => response({
    answer: 'answer', results: [{ title: 'one', url: 'https://example.com', content: 'result' }]
  }))
  const created = runtime({ policyFetch: fixture.policyFetch, searchSource: 'tavily', tavilyApiKey: 'top-secret' })
  const tool = created.definitions.find(item => item.name === 'search')
  assert.ok(tool)
  const result = await tool.execute({ q: 'GroupMate', num: 5 }, context)
  assert.equal(result.status, 'success')
  assert.equal(fixture.calls.length, 1)
  assert.equal(fixture.calls[0].url.href, 'https://api.tavily.com/search')
  assert.equal(fixture.calls[0].headers.authorization, 'Bearer top-secret')
  assert.doesNotMatch(JSON.stringify(result), /top-secret/)
})

test('search keeps valid Chinese and emoji results within the executor byte limit in one request', async () => {
  for (const body of [
    { answer: '摘要😀'.repeat(250), results: Array.from({ length: 8 }, (_, i) => ({
      title: `来源${i}：${'中文'.repeat(90)}`, url: `https://example.com/${i}`,
      content: '中文内容😀'.repeat(150)
    })) },
    { results: Array.from({ length: 8 }, (_, i) => ({
      title: `escaped-${i}`, url: `https://example.com/${i}`,
      content: '"\\\n😀'.repeat(150)
    })) }
  ]) {
    const fixture = policyFetchFixture(() => response(body))
    const tool = runtime({ policyFetch: fixture.policyFetch }).definitions.find(t => t.name === 'search')!
    const result = parseToolResult(await tool.execute({ q: '合成查询', num: 8 }, context), tool.maxOutputBytes)
    assert.equal(result.status, 'success')
    if (result.status !== 'success' || result.content[0]?.type !== 'text') assert.fail('expected search text')
    const output = JSON.parse(result.content[0].text)
    assert.equal(output.results.length, 8)
    assert.equal(output.truncated, true)
    assert.deepEqual(output.results.map((r: { url: string }) => r.url), body.results.map(r => r.url))
    assert.equal(fixture.calls.length, 1)
    assert.equal(Buffer.byteLength(JSON.stringify(result)) <= 16 * 1024, true)
    for (const row of output.results) {
      assert.equal(row.content.isWellFormed(), true)
      assert.equal(row.title.isWellFormed(), true)
    }
  }
})

test('search drops lower ranked rows only when complete citation URLs cannot fit', async () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({
    title: `来源${i}`, url: `https://example.com/${i}?q=${'a'.repeat(1950)}`, content: '摘要'.repeat(500)
  }))
  const fixture = policyFetchFixture(() => response({ results: rows }))
  const tool = runtime({ policyFetch: fixture.policyFetch }).definitions.find(t => t.name === 'search')!
  const result = parseToolResult(await tool.execute({ q: '合成查询', num: 8 }, context), tool.maxOutputBytes)
  if (result.status !== 'success' || result.content[0]?.type !== 'text') assert.fail('expected search text')
  const output = JSON.parse(result.content[0].text)
  assert.equal(output.truncated, true)
  assert.equal(output.results.length > 0 && output.results.length < 8, true)
  assert.deepEqual(output.results.map((r: { url: string }) => r.url), rows.slice(0, output.results.length).map(r => r.url))
  assert.equal(fixture.calls.length, 1)
})

test('search ignores malformed entries and unusable links without returning their raw payload', async () => {
  const fixture = policyFetchFixture(() => response({ results: [
    'private-payload'.repeat(1000), null, ['not-a-row'], { url: 'javascript:alert(1)' },
    { url: 'https://user:secret@example.com/' }, { url: `https://example.com/${'x'.repeat(2048)}` },
    { title: 'usable', url: 'https://example.com/intact', content: 'short' }
  ] }))
  const tool = runtime({ policyFetch: fixture.policyFetch }).definitions.find(t => t.name === 'search')!
  const result = parseToolResult(await tool.execute({ q: '合成查询', num: 8 }, context), tool.maxOutputBytes)
  if (result.status !== 'success' || result.content[0]?.type !== 'text') assert.fail('expected search text')
  const output = JSON.parse(result.content[0].text)
  assert.deepEqual(output.results, [{ title: 'usable', url: 'https://example.com/intact', content: 'short', publishedDate: '' }])
  assert.doesNotMatch(result.content[0].text, /private-payload|secret|javascript/)
  assert.equal(fixture.calls.length, 1)
})

test('missing query configuration returns a typed redacted failure', async () => {
  const fixture = policyFetchFixture(() => response({ results: [] }))
  const created = runtime({ policyFetch: fixture.policyFetch, searchSource: 'tavily' })
  const tool = created.definitions.find(item => item.name === 'search')
  assert.ok(tool)
  assert.deepEqual(await tool.execute({ q: 'test', num: 5 }, context), {
    status: 'failed', effect: 'none', errorCode: 'configuration_missing',
    userMessage: '搜索服务尚未配置。', retryable: false
  })
  assert.equal(fixture.calls.length, 0)
})

test('website uses bounded open HTTP text access without browser fallback', async () => {
  const fixture = policyFetchFixture(() => response(
    '<html><head><script>secret()</script></head><body><h1>Hello</h1><p>world</p></body></html>',
    { contentType: 'text/html' }
  ))
  const created = runtime({ policyFetch: fixture.policyFetch })
  const tool = created.definitions.find(item => item.name === 'website')
  assert.ok(tool)
  const result = await tool.execute({ url: 'https://example.com/short' }, context)
  assert.equal(result.status, 'success')
  assert.match(JSON.stringify(result), /Hello/)
  assert.doesNotMatch(JSON.stringify(result), /secret\(\)|ChatGPTPuppeteer|Chromium/)
  assert.equal(fixture.calls.length, 1)
})

test('weather performs only fixed Amap requests and normalizes the response', async () => {
  const fixture = policyFetchFixture(request => request.url.pathname.includes('/district')
    ? response({ districts: [{ adcode: '110000', name: '北京' }] })
    : response({ lives: [{ province: '北京', city: '北京', weather: '晴', temperature: '26' }] }))
  const created = runtime({ policyFetch: fixture.policyFetch })
  const tool = created.definitions.find(item => item.name === 'weather')
  assert.ok(tool)
  const result = await tool.execute({ city: '北京' }, context)
  assert.equal(result.status, 'success')
  assert.equal(fixture.calls.length, 2)
  assert.ok(fixture.calls.every(call => call.url.origin === 'https://restapi.amap.com'))
  assert.match(JSON.stringify(result), /北京/)
})

test('github rejects absolute or unrelated custom paths before transport', async () => {
  const fixture = policyFetchFixture(() => response({ items: [] }))
  const created = runtime({ policyFetch: fixture.policyFetch })
  const tool = created.definitions.find(item => item.name === 'github')
  assert.ok(tool)
  for (const path of [
    'https://evil.example/repos/a/b', '//evil.example/a', '/admin', '/search/code',
    '/repos/owner/repo/../../admin', '/repos/owner/repo/%2e%2e/admin'
  ]) {
    const result = await tool.execute({ q: '', type: 'custom', num: 5, path }, context)
    assert.equal(result.status, 'denied')
    if (result.status === 'denied') assert.equal(result.reasonCode, 'invalid_arguments')
  }
  assert.equal(fixture.calls.length, 0)
  await tool.execute({ q: '', type: 'custom', num: 5, path: '/repos/owner/repo/issues' }, context)
  assert.equal(fixture.calls[0].url.origin, 'https://api.github.com')
})

test('queryUserinfo can only read the current group member map', async () => {
  const fixture = policyFetchFixture(() => response({}))
  const created = runtime({ policyFetch: fixture.policyFetch })
  const tool = created.definitions.find(item => item.name === 'queryUserinfo')
  assert.ok(tool)
  const found = await tool.execute({ userId: '8' }, context)
  assert.equal(found.status, 'success')
  assert.match(JSON.stringify(found), /other/)
  const missing = await tool.execute({ userId: '999' }, context)
  assert.equal(missing.status, 'denied')
  if (missing.status === 'denied') assert.equal(missing.reasonCode, 'target_not_found')
})

test('public member lookup resolves self and one exact current-group name without exposing extra fields', async () => {
  let reads = 0
  const tool = createQueryUserinfoTool({ currentGroupMembers: async () => {
    reads++
    return new Map([
      ['7', { userId: '7', nickname: 'sender', role: 'member' as const }],
      ['8', { userId: '8', nickname: 'Cafe\u0301', card: '唯一名片', role: 'member' as const,
        privateEmail: 'private@example.com', token: 'private-token' }]
    ])
  } })
  for (const userId of ['self', '我', '', '7', '唯一名片', 'Café']) {
    const result = await tool.execute({ userId }, context)
    assert.equal(result.status, 'success', userId)
    if (result.status !== 'success' || result.content[0].type !== 'text') throw new Error('expected public profile')
    const profile = JSON.parse(result.content[0].text)
    assert.equal(profile.userId, ['唯一名片', 'Café'].includes(userId) ? '8' : '7')
    assert.doesNotMatch(JSON.stringify(result), /privateEmail|private-token|private@example/)
  }
  const fuzzy = await tool.execute({ userId: '唯一' }, context)
  assert.equal(fuzzy.status, 'denied')
  const privateContext = { ...context, facts: { ...facts,
    channel: { kind: 'private' as const, botId: '10000', userId: '7' }, scope: { kind: 'private' as const, userId: '7' } } }
  const before = reads
  assert.equal((await tool.execute({ userId: 'self' }, privateContext)).status, 'success')
  assert.equal((await tool.execute({ userId: '8' }, privateContext)).status, 'denied')
  assert.equal(reads, before)
})

test('member name lookup rejects ambiguity even when one member has the same nickname and card', async () => {
  const tool = createQueryUserinfoTool({ currentGroupMembers: async () => new Map([
    ['8', { userId: '8', card: '同名', nickname: '同名' }],
    ['9', { userId: '9', nickname: '同名' }]
  ]) })
  const ambiguous = await tool.execute({ userId: '同名' }, context)
  assert.equal(ambiguous.status, 'denied')
  if (ambiguous.status === 'denied') assert.equal(ambiguous.reasonCode, 'invalid_arguments')
  const exactId = await tool.execute({ userId: '8' }, context)
  assert.equal(exactId.status, 'success')
})

test('image search keeps usable complete candidates after invalid and duplicate leading rows', async () => {
  const fixture = policyFetchFixture(() => response({ images: [
    null, 'data:image/png;base64,unsafe', 'https://user:secret@image.example/a.png',
    'https://image.example/a.png?signature=abc', 'https://image.example/a.png?signature=abc#again',
    `https://image.example/${'x'.repeat(2048)}.png`,
    { url: 'https://image.example/b.png', title: '图片', thumbnail: 'file:///private/thumbnail', purl: 'javascript:bad' }
  ] }))
  const tool = runtime({ policyFetch: fixture.policyFetch, imageSearchSource: 'tavily', tavilyApiKey: 'key' })
    .definitions.find(item => item.name === 'searchImage')!
  const result = await tool.execute({ q: '照片', limit: 2 }, context)
  assert.equal(result.status, 'success')
  if (result.status !== 'success' || result.content[0].type !== 'text') throw new Error('expected images')
  const output = JSON.parse(result.content[0].text)
  assert.deepEqual(output.images.map((item: { url: string }) => item.url), [
    'https://image.example/a.png?signature=abc', 'https://image.example/b.png'
  ])
  assert.equal(output.images[1].thumbnail, output.images[1].url)
  assert.doesNotMatch(JSON.stringify(result), /secret|javascript|private\/thumbnail/)
  assert.equal(fixture.calls.length, 1)
})

test('image search compresses complete JSON by bytes without cutting signed URLs or Unicode pairs', async () => {
  const urls = Array.from({ length: 6 }, (_, i) => `https://image.example/${i}.png?signature=${'a'.repeat(1800)}`)
  const fixture = policyFetchFixture(() => response({ data: urls.map(url => ({
    url, thumbnail: url, purl: `https://source.example/?q=${'b'.repeat(1800)}`,
    title: '中😀"\\'.repeat(80), description: '中😀"\\'.repeat(200)
  })) }))
  const tool = runtime({ policyFetch: fixture.policyFetch }).definitions.find(item => item.name === 'searchImage')!
  const result = await tool.execute({ q: '风景', limit: 6 }, context)
  assert.equal(result.status, 'success')
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= tool.maxOutputBytes)
  if (result.status !== 'success' || result.content[0].type !== 'text') throw new Error('expected images')
  const output = JSON.parse(result.content[0].text)
  assert.equal(output.truncated, true)
  assert.deepEqual(output.images.map((item: { url: string }) => item.url), urls)
  for (const image of output.images) {
    assert.doesNotMatch(image.title + image.description, /[\ud800-\udbff](?![\udc00-\udfff])/)
  }
})

test('web search fills requested distinct sources after invalid or duplicated leading entries', async () => {
  const fixture = policyFetchFixture(() => response({ results: [
    null, { url: 'file:///private' }, { url: 'https://example.com/a', title: 'A' },
    { url: 'https://example.com/a#again', title: 'A repeated' }, { url: 'https://example.com/b', title: 'B' }
  ] }))
  const tool = runtime({ policyFetch: fixture.policyFetch }).definitions.find(item => item.name === 'search')!
  const result = await tool.execute({ q: '公开资料', num: 2 }, context)
  assert.equal(result.status, 'success')
  if (result.status !== 'success' || result.content[0].type !== 'text') throw new Error('expected search results')
  assert.deepEqual(JSON.parse(result.content[0].text).results.map((row: { url: string }) => row.url), [
    'https://example.com/a', 'https://example.com/b'
  ])
  assert.equal(fixture.calls.length, 1)
})

test('fixed query tools surface upstream status and invalid JSON as safe typed failures', async () => {
  const statusFixture = policyFetchFixture(() => response('provider token=secret', { status: 503, contentType: 'application/json' }))
  const statusRuntime = runtime({ policyFetch: statusFixture.policyFetch })
  const video = statusRuntime.definitions.find(item => item.name === 'searchVideo')
  assert.ok(video)
  const statusResult = await video.execute({ keyword: 'test', limit: 5 }, context)
  assert.equal(statusResult.status, 'failed')
  assert.doesNotMatch(JSON.stringify(statusResult), /provider|token|secret|503/)

  const jsonFixture = policyFetchFixture(() => response('{not json', { contentType: 'application/json' }))
  const jsonRuntime = runtime({ policyFetch: jsonFixture.policyFetch })
  const music = jsonRuntime.definitions.find(item => item.name === 'searchMusic')
  assert.ok(music)
  const jsonResult = await music.execute({ keyword: 'test', limit: 5 }, context)
  assert.equal(jsonResult.status, 'failed')
  assert.doesNotMatch(JSON.stringify(jsonResult), /not json/)
})

test('all query tool schemas are closed and require every declared property', () => {
  const fixture = policyFetchFixture(() => response({ data: [] }))
  const created = runtime({ policyFetch: fixture.policyFetch })
  for (const definition of created.definitions) {
    assert.equal('type' in definition.inputSchema && definition.inputSchema.type, 'object')
    if ('type' in definition.inputSchema && definition.inputSchema.type === 'object') {
      assert.equal(definition.inputSchema.additionalProperties, false)
      assert.deepEqual(
        [...definition.inputSchema.required].sort(),
        Object.keys(definition.inputSchema.properties).sort(),
        definition.name
      )
    }
  }
})

test('image search uses only the selected fixed backend and returns bounded candidates', async () => {
  const fixture = policyFetchFixture(() => response({
    results: [{ title: 'image', properties: { url: 'https://cdn.example/image.jpg' } }]
  }))
  const created = runtime({
    policyFetch: fixture.policyFetch,
    imageSearchSource: 'brave',
    braveSearchApiKey: 'brave-secret'
  })
  const tool = created.definitions.find(item => item.name === 'searchImage')
  assert.ok(tool)
  const result = await tool.execute({ q: 'cat', limit: 2 }, context)
  assert.equal(result.status, 'success')
  assert.equal(fixture.calls[0].url.origin, 'https://api.search.brave.com')
  assert.equal(fixture.calls[0].headers['x-subscription-token'], 'brave-secret')
  assert.doesNotMatch(JSON.stringify(result), /brave-secret/)

  const missing = runtime({
    policyFetch: fixture.policyFetch, imageSearchSource: 'brave'
  }).definitions.find(item => item.name === 'searchImage')
  assert.ok(missing)
  const missingResult = await missing.execute({ q: 'cat', limit: 2 }, context)
  assert.equal(missingResult.status, 'failed')
  if (missingResult.status === 'failed') assert.equal(missingResult.errorCode, 'configuration_missing')
})

test('Brave image search hands off the original image and keeps its source page separately', async () => {
  const fixture = policyFetchFixture(() => response({ results: [{
    url: 'https://page.example/cats', title: '猫咪',
    properties: { url: 'https://cdn.example/cat.png?signature=original' },
    thumbnail: { src: 'https://cdn.example/thumbnail.png' }
  }] }))
  const tool = runtime({ policyFetch: fixture.policyFetch, imageSearchSource: 'brave', braveSearchApiKey: 'key' })
    .definitions.find(item => item.name === 'searchImage')!
  const result = await tool.execute({ q: '猫咪', limit: 1 }, context)
  assert.equal(result.status, 'success')
  if (result.status !== 'success' || result.content[0].type !== 'text') throw new Error('expected image candidate')
  const image = JSON.parse(result.content[0].text).images[0]
  assert.equal(image.url, 'https://cdn.example/cat.png?signature=original')
  assert.equal(image.source, 'https://page.example/cats')
  assert.equal(image.thumbnail, 'https://cdn.example/thumbnail.png')
})

test('video and music query tools normalize successful fixture responses', async () => {
  const fixture = policyFetchFixture(request => request.url.hostname === 'api.bilibili.com'
    ? response({ code: 0, data: { result: [{ bvid: 'BV1xx411c7mD', title: '<em>title</em>', author: 'up', play: 10, pubdate: 1 }] } })
    : response({ result: { songs: [{ id: 1, name: 'song', artists: [{ name: 'artist' }], alias: [] }] } }))
  const created = runtime({ policyFetch: fixture.policyFetch })
  const video = created.definitions.find(item => item.name === 'searchVideo')
  const music = created.definitions.find(item => item.name === 'searchMusic')
  assert.ok(video)
  assert.ok(music)
  assert.equal((await video.execute({ keyword: 'title', limit: 5 }, context)).status, 'success')
  assert.equal((await music.execute({ keyword: 'song', limit: 5 }, context)).status, 'success')
  assert.deepEqual(fixture.calls.map(call => call.url.origin), [
    'https://api.bilibili.com', 'https://music.163.com'
  ])
})

test('video search falls back to configured search and only accepts exact Bilibili video URLs', async () => {
  const fixture = policyFetchFixture(request => request.url.hostname === 'api.bilibili.com'
    ? response('<html>unavailable</html>', { contentType: 'text/html' })
    : response({ results: [
      { url: 'https://www.bilibili.com.evil.example/video/BV1xx411c7mD', title: 'spoof' },
      { url: 'https://www.bilibili.com/video/BV1xx411c7mD?from=search', title: '<em>公开视频</em>' },
      { url: 'https://www.bilibili.com/video/BV1xx411c7mD', title: 'duplicate' },
      { url: 'https://user:password@www.bilibili.com/video/BV1xx411c7mD', title: 'credentials' }
    ] }))
  const tool = runtime({ policyFetch: fixture.policyFetch }).definitions.find(item => item.name === 'searchVideo')!
  const result = await tool.execute({ keyword: '公开视频', limit: 2 }, context)
  assert.equal(result.status, 'success')
  if (result.status !== 'success' || result.content[0].type !== 'text') assert.fail('missing result')
  assert.deepEqual(JSON.parse(result.content[0].text), [{
    id: 'BV1xx411c7mD', title: '公开视频', url: 'https://www.bilibili.com/video/BV1xx411c7mD', source: 'web_search'
  }])
  assert.equal(fixture.calls.length, 2)
  assert.match(fixture.calls[1].url.searchParams.get('q') ?? '', /^site:bilibili\.com\/video\//)
  assert.equal(tool.retrySafe, false)
})

test('cancelled video search never starts a fallback request', async () => {
  const fixture = policyFetchFixture(() => response({ results: [] }))
  const signal = AbortSignal.abort()
  const tool = runtime({ policyFetch: fixture.policyFetch }).definitions.find(item => item.name === 'searchVideo')!
  assert.equal((await tool.execute({ keyword: 'video', limit: 1 }, { ...context, signal })).status, 'failed')
  assert.equal(fixture.calls.length, 0)
})

test('game query tools pass only normalized input and trusted current actor defaults', async () => {
  const fixture = policyFetchFixture(() => response({}))
  const calls: unknown[] = []
  const sent: unknown[] = []
  const created = createQueryToolRuntime({
    ...runtimeOptions(fixture.policyFetch),
    queryGame: async input => {
      calls.push(input)
      return { kind: 'buffer', data: Buffer.from('game'), mimeType: 'image/png', byteLength: 4 }
    },
    sendGameImage: async (resource, target) => { sent.push({ resource, target }) }
  })
  const genshin = created.definitions.find(item => item.name === 'queryGenshin')
  const starRail = created.definitions.find(item => item.name === 'queryStarRail')
  assert.ok(genshin)
  assert.ok(starRail)
  const gameContext = { ...context, target: { kind: 'group' as const, groupId: '9' } }
  assert.equal((await genshin.execute({ userId: '', uid: '123', character: '胡桃' }, gameContext)).status, 'success')
  assert.equal((await starRail.execute({ userId: '8', uid: '', character: '' }, gameContext)).status, 'success')
  assert.deepEqual(calls, [
    { game: 'genshin', userId: '7', uid: '123', character: '胡桃' },
    { game: 'star_rail', userId: '8', uid: '', character: '' }
  ])
  assert.equal(sent.length, 2)
  assert.deepEqual((sent[0] as { target: unknown }).target, { kind: 'group', groupId: '9' })
})

test('music search accepts endpoint JSON labelled text/plain and rejects plain error pages', async () => {
  for (const [body, expected] of [
    [JSON.stringify({ code: 200, result: { songs: [{ id: 1, name: 'song', artists: [{ name: 'artist' }] }] } }), 'success'],
    ['upstream-error-with-private-details', 'failed']
  ] as const) {
    const fixture = policyFetchFixture(() => response(body, { contentType: 'text/plain' }))
    const tool = runtime({ policyFetch: fixture.policyFetch }).definitions.find(item => item.name === 'searchMusic')!
    const result = await tool.execute({ keyword: 'song', limit: 1 }, context)
    assert.equal(result.status, expected)
    assert.doesNotMatch(JSON.stringify(result), /private-details/)
    assert.equal(fixture.calls.length, 1)
  }
})

test('image search requests URL candidates and normalizes the description-free response', async () => {
  const fixture = policyFetchFixture(() => response({ images: ['https://image.example/one.png', 'https://image.example/two.png'] }))
  const tool = runtime({ policyFetch: fixture.policyFetch, imageSearchSource: 'tavily', tavilyApiKey: 'fixture-key' })
    .definitions.find(item => item.name === 'searchImage')!
  const result = await tool.execute({ q: '蓝天照片', limit: 1 }, context)
  assert.equal(result.status, 'success')
  if (result.status === 'success') assert.match(JSON.stringify(result.content), /one\.png/)
  assert.doesNotMatch(JSON.stringify(result), /two\.png|fixture-key/)
  const body = JSON.parse(String(fixture.calls[0]?.body))
  assert.equal(body.include_images, true)
  assert.equal(body.include_image_descriptions, false)
  assert.equal(tool.retrySafe, false)
  assert.equal(fixture.calls.length, 1)
})

test('game image dispatch exceptions remain unknown while query failures stay definite', async () => {
  const fixture = policyFetchFixture(() => response({}))
  let attempts = 0
  const created = createQueryToolRuntime({ ...runtimeOptions(fixture.policyFetch),
    queryGame: async () => ({ kind: 'buffer', data: Buffer.from('game'), mimeType: 'image/png', byteLength: 4 }),
    sendGameImage: async () => { attempts++; throw new Error('acknowledgement lost') }
  })
  const tool = created.definitions.find(item => item.name === 'queryGenshin')!
  const result = await tool.execute({ userId: '', uid: '123', character: '' }, { ...context, target: { kind: 'group', groupId: '9' } })
  assert.equal(result.status, 'indeterminate')
  assert.equal(result.retryable, false)
  assert.equal(attempts, 1)
})

test('image caption reads a public image then calls only the configured fixed origin', async () => {
  const fixture = policyFetchFixture(request => request.url.hostname === 'image.example'
    ? response('image-bytes', { contentType: 'image/png' })
    : response('a small cat', { contentType: 'text/plain' }))
  const created = runtime({ policyFetch: fixture.policyFetch, extraUrl: 'https://caption.example.com' })
  const tool = created.definitions.find(item => item.name === 'imageCaption')
  assert.ok(tool)
  const result = await tool.execute({
    imageUrl: 'https://image.example/cat.png', userId: '', question: 'what is this?'
  }, context)
  assert.equal(result.status, 'success')
  assert.deepEqual(fixture.calls.map(call => `${call.url.origin}${call.url.pathname}`), [
    'https://image.example/cat.png', 'https://caption.example.com/visual-qa'
  ])
  assert.match(JSON.stringify(result), /small cat/)

  const missing = runtime({ policyFetch: fixture.policyFetch, extraUrl: '' })
    .definitions.find(item => item.name === 'imageCaption')
  assert.ok(missing)
  const missingResult = await missing.execute({ imageUrl: '', userId: '7', question: '' }, context)
  assert.equal(missingResult.status, 'failed')
  if (missingResult.status === 'failed') assert.equal(missingResult.errorCode, 'configuration_missing')
})

test('query tool abort is returned as a typed cancellation without upstream details', async () => {
  const fixture = policyFetchFixture(() => response('unused', { contentType: 'text/plain' }))
  const created = runtime({ policyFetch: fixture.policyFetch })
  const tool = created.definitions.find(item => item.name === 'website')
  assert.ok(tool)
  const controller = new AbortController()
  controller.abort()
  const result = await tool.execute({ url: 'https://secret.example/?token=value' }, {
    ...context, signal: controller.signal
  })
  assert.equal(result.status, 'failed')
  if (result.status === 'failed') assert.equal(result.errorCode, 'tool_cancelled')
  assert.doesNotMatch(JSON.stringify(result), /secret|token|value/)
})

test('invalid optional image service configuration does not disable unrelated tools', async () => {
  const fixture = policyFetchFixture(() => response('ok', { contentType: 'text/plain' }))
  for (const extraUrl of ['not-a-url', 'http://127.0.0.1:8080', 'https://caption.example.com/path']) {
    const created = runtime({ policyFetch: fixture.policyFetch, extraUrl })
    const caption = created.definitions.find(tool => tool.name === 'imageCaption')!
    const result = await caption.execute({ imageUrl: '', userId: '7', question: '' }, context)
    assert.equal(result.status, 'failed')
    if (result.status === 'failed') assert.equal(result.errorCode, 'configuration_missing')
    const website = created.definitions.find(tool => tool.name === 'website')!
    assert.equal((await website.execute({ url: 'https://example.com' }, context)).status, 'success')
  }
  assert.equal(fixture.calls.length, 3)
})

test('empty query strings are denied before any network request', async () => {
  const fixture = policyFetchFixture(() => response({}))
  const created = runtime({ policyFetch: fixture.policyFetch })
  const inputs: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
    search: { q: '', num: 5 },
    weather: { city: '' },
    searchImage: { q: '', limit: 2 },
    searchVideo: { keyword: '', limit: 5 },
    searchMusic: { keyword: '', limit: 5 }
  }
  for (const [name, input] of Object.entries(inputs)) {
    const tool = created.definitions.find(item => item.name === name)
    assert.ok(tool)
    const result = await tool.execute(input, context)
    assert.equal(result.status, 'denied', name)
    if (result.status === 'denied') assert.equal(result.reasonCode, 'invalid_arguments', name)
  }
  assert.equal(fixture.calls.length, 0)
})

test('weather falls back to keyless Open-Meteo when amapKey is empty or Amap has no district match', async () => {
  const fixture = policyFetchFixture(req => {
    if (req.url.hostname === 'restapi.amap.com') return response({ districts: [] })
    if (req.url.hostname === 'geocoding-api.open-meteo.com') {
      return response({ results: [{ name: 'Tokyo', admin1: 'Tokyo', country: 'Japan', latitude: 35.68, longitude: 139.69 }] })
    }
    return response({
      current: { temperature_2m: 14.5, relative_humidity_2m: 55, wind_speed_10m: 8.2 },
      current_units: { temperature_2m: '°C' }
    })
  })
  const keyless = runtime({ policyFetch: fixture.policyFetch, amapKey: '' }).definitions.find(t => t.name === 'weather')!
  const res1 = await keyless.execute({ city: 'Tokyo' }, context)
  assert.equal(res1.status, 'success')
  assert.match(JSON.stringify(res1), /open-meteo/)
  assert.equal(fixture.calls.every(c => c.url.hostname.endsWith('open-meteo.com')), true)

  fixture.calls.length = 0
  const overseas = runtime({ policyFetch: fixture.policyFetch, amapKey: 'amap-key' }).definitions.find(t => t.name === 'weather')!
  const res2 = await overseas.execute({ city: 'Tokyo' }, context)
  assert.equal(res2.status, 'success')
  assert.deepEqual(fixture.calls.map(c => c.url.hostname), [
    'restapi.amap.com', 'geocoding-api.open-meteo.com', 'api.open-meteo.com'
  ])
})

test('searchVideo performs Bilibili buvid3 spi handshake on -412 and returns enriched fields', async () => {
  let searchAttempts = 0
  const fixture = policyFetchFixture(req => {
    if (req.url.pathname === '/x/frontend/finger/spi') {
      return response({ code: 0, data: { b_3: 'BUVID3_TEST_TOKEN_1234', b_4: 'BUVID4_TEST_TOKEN_5678' } })
    }
    searchAttempts += 1
    if (searchAttempts === 1) {
      return response({ code: -412, message: 'risk control' })
    }
    assert.match(req.headers.cookie ?? '', /buvid3=BUVID3_TEST_TOKEN_1234/)
    return response({
      code: 0,
      data: {
        result: [{
          bvid: 'BV1xx411c7mD', title: '<em>B站实测</em>', author: 'UP',
          play: 1234, like: 88, duration: '03:45', pic: '//i0.hdslb.com/bfs/cover.jpg', pubdate: 1
        }]
      }
    })
  })
  const tool = runtime({ policyFetch: fixture.policyFetch }).definitions.find(t => t.name === 'searchVideo')!
  const res = await tool.execute({ keyword: '实测', limit: 2 }, context)
  assert.equal(res.status, 'success')
  if (res.status !== 'success' || res.content[0]?.type !== 'text') assert.fail('expected video list')
  const items = JSON.parse(res.content[0].text)
  assert.equal(items[0].duration, '03:45')
  assert.equal(items[0].like, 88)
  assert.equal(items[0].cover, 'https://i0.hdslb.com/bfs/cover.jpg')
})

test('search forwards Tavily topic, timeRange and searchDepth and searchImage falls back from Tavily to Brave', async () => {
  const fixture = policyFetchFixture(req => {
    if (req.url.hostname === 'api.tavily.com') {
      const body = JSON.parse(String(req.body))
      if (body.include_images === true) {
        return response({ images: [], results: [] })
      }
      return response({ answer: 'ok', results: [{ title: 'News', url: 'https://news.example/1', content: 'fresh' }] })
    }
    return response({
      results: [{ title: 'Fallback Cat', properties: { url: 'https://cdn.example/brave-cat.jpg' } }]
    })
  })
  const rt = runtime({
    policyFetch: fixture.policyFetch,
    searchSource: 'tavily',
    imageSearchSource: 'tavily',
    tavilyApiKey: 't-key',
    braveSearchApiKey: 'b-key'
  })
  const search = rt.definitions.find(t => t.name === 'search')!
  const sRes = await search.execute({ q: 'AI', num: 3, topic: 'news', timeRange: 'week', searchDepth: 'advanced' }, context)
  assert.equal(sRes.status, 'success')
  const sentBody = JSON.parse(String(fixture.calls[0]?.body))
  assert.equal(sentBody.topic, 'news')
  assert.equal(sentBody.time_range, 'week')
  assert.equal(sentBody.search_depth, 'advanced')

  const img = rt.definitions.find(t => t.name === 'searchImage')!
  const iRes = await img.execute({ q: 'cat', limit: 1 }, context)
  assert.equal(iRes.status, 'success')
  assert.match(JSON.stringify(iRes), /brave-cat\.jpg/)

  // Also test nested results[].images extraction in Tavily
  const nestedFixture = policyFetchFixture(() => response({
    results: [{ url: 'https://page.example/post', title: 'Post', images: ['https://cdn.example/nested.png'] }]
  }))
  const nestedImg = runtime({
    policyFetch: nestedFixture.policyFetch, imageSearchSource: 'tavily', tavilyApiKey: 't-key'
  }).definitions.find(t => t.name === 'searchImage')!
  const nestedRes = await nestedImg.execute({ q: 'nested', limit: 1 }, context)
  assert.equal(nestedRes.status, 'success')
  assert.match(JSON.stringify(nestedRes), /nested\.png/)
})

test('website preserves semantic links and public images while filtering unsafe URIs and using browser UA', async () => {
  const fixture = policyFetchFixture(() => response(
    '<html><body><h1>标题</h1><p>查看<a href="/docs">文档</a>和<a href="javascript:alert(1)">脚本</a></p>' +
    '<img src="/pic.png" alt="示例"><img src="data:image/png;base64,AAA"></body></html>',
    { contentType: 'text/html' }
  ))
  const website = runtime({ policyFetch: fixture.policyFetch }).definitions.find(t => t.name === 'website')!
  const res = await website.execute({ url: 'https://example.com/page' }, context)
  assert.equal(res.status, 'success')
  if (res.status !== 'success' || res.content[0]?.type !== 'text') assert.fail('expected website text')
  assert.match(fixture.calls[0]?.headers['user-agent'] ?? '', /Mozilla\/5\.0/)
  assert.match(res.content[0].text, /文档 \(https:\/\/example\.com\/docs\)/)
  assert.match(res.content[0].text, /\[图: 示例\]\(https:\/\/example\.com\/pic\.png\)/)
  assert.doesNotMatch(res.content[0].text, /javascript:|data:image/)
})

test('imageCaption falls back to built-in visionModel with inline base64 data URL when extraUrl is unset', async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
  const fixture = policyFetchFixture(() => ({
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'image/png' },
    body: (async function * () { yield pngBytes })()
  }))
  let capturedDataUrls: readonly string[] = []
  const created = createQueryToolRuntime({
    ...runtimeOptions(fixture.policyFetch),
    config: { ...runtimeOptions(fixture.policyFetch).config, extraUrl: '' },
    visionModel: {
      model: () => 'vision-test-model',
      adapter: {
        complete: async req => {
          const user = req.messages.find(m => m.role === 'user')
          capturedDataUrls = user && 'imageDataUrls' in user ? (user.imageDataUrls ?? []) : []
          return { text: '一只橘猫趴在键盘上', finishReason: 'stop', toolCalls: [] }
        }
      }
    }
  })
  const tool = created.definitions.find(t => t.name === 'imageCaption')!
  const result = await tool.execute({ imageUrl: 'https://cdn.example/cat.png', userId: '', question: '图里有什么？' }, context)
  assert.equal(result.status, 'success')
  assert.equal(capturedDataUrls.length, 1)
  assert.match(capturedDataUrls[0] ?? '', /^data:image\/png;base64,/)
  assert.match(JSON.stringify(result), /一只橘猫趴在键盘上/)
})

test('imageCaption downscales oversized static images via resizeWithBrowser instead of failing resolution', async () => {
  // Minimal PNG header declaring 4096x2160 resolution
  const bigPng = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bigPng, 0)
  bigPng.writeUInt32BE(13, 8)
  bigPng.write('IHDR', 12, 'ascii')
  bigPng.writeUInt32BE(4096, 16)
  bigPng.writeUInt32BE(2160, 20)
  const smallPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
  const fixture = policyFetchFixture(() => ({
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'image/png' },
    body: (async function * () { yield bigPng })()
  }))
  let resizeCalledWith: { maxDim: number; maxBytes: number | undefined } | null = null
  const created = createQueryToolRuntime({
    ...runtimeOptions(fixture.policyFetch),
    config: { ...runtimeOptions(fixture.policyFetch).config, extraUrl: '', maxVisionImageDimension: 2048 },
    resizeVisionImage: async (_bytes, _mime, maxDim, maxBytes) => {
      resizeCalledWith = { maxDim, maxBytes }
      return { bytes: smallPng, mimeType: 'image/png' }
    },
    visionModel: {
      model: () => 'vision-test-model',
      adapter: {
        complete: async () => ({ text: '缩放后的高清截图描述', finishReason: 'stop', toolCalls: [] })
      }
    }
  })
  const tool = created.definitions.find(t => t.name === 'imageCaption')!
  const result = await tool.execute({ imageUrl: 'https://cdn.example/4k.png', userId: '', question: '是什么图' }, context)
  assert.equal(result.status, 'success')
  assert.deepEqual(resizeCalledWith, { maxDim: 2048, maxBytes: 6 * 1024 * 1024 })
  assert.match(JSON.stringify(result), /缩放后的高清截图描述/)
})

test('imageCaption renders adaptive multi-frame storyboard for animated GIFs and adds reading hint', async () => {
  const animGif = Buffer.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00,
    0x3b
  ])
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
  const fixture = policyFetchFixture(() => ({
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'image/gif' },
    body: (async function * () { yield animGif })()
  }))
  let capturedPrompt = ''
  let capturedDataUrls: readonly string[] = []
  const created = createQueryToolRuntime({
    ...runtimeOptions(fixture.policyFetch),
    config: { ...runtimeOptions(fixture.policyFetch).config, extraUrl: '' },
    renderAnimatedStoryboard: async () => ({
      bytes: fakeJpeg,
      mimeType: 'image/jpeg',
      meta: { frameCount: 9, totalSourceFrames: 51, durationMs: 4_260, cols: 3, rows: 3 }
    }),
    visionModel: {
      model: () => 'vision-test-model',
      adapter: {
        complete: async req => {
          const user = req.messages.find(m => m.role === 'user')
          capturedPrompt = user?.content ?? ''
          capturedDataUrls = user && 'imageDataUrls' in user ? (user.imageDataUrls ?? []) : []
          return { text: '猫猫先眨眼然后笑喷', finishReason: 'stop', toolCalls: [] }
        }
      }
    }
  })
  const tool = created.definitions.find(t => t.name === 'imageCaption')!
  const result = await tool.execute({ imageUrl: 'https://cdn.example/meme.gif', userId: '', question: '动图里发生了什么' }, context)
  assert.equal(result.status, 'success')
  assert.equal(capturedDataUrls.length, 1)
  assert.match(capturedDataUrls[0] ?? '', /^data:image\/jpeg;base64,/)
  assert.match(capturedPrompt, /3×3 网格共 9 帧/)
  assert.match(JSON.stringify(result), /猫猫先眨眼然后笑喷/)
})

test('imageCaption resolves historical session image #ref labels and rejects unknown refs', async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
  const fixture = policyFetchFixture(() => ({
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'image/png' },
    body: (async function * () { yield pngBytes })()
  }))
  const created = createQueryToolRuntime({
    ...runtimeOptions(fixture.policyFetch),
    config: { ...runtimeOptions(fixture.policyFetch).config, extraUrl: '' },
    resolveImageRef: ref => ref === 'a1b2c3d4' ? 'https://cdn.example/history-cat.png' : null,
    visionModel: {
      model: () => 'vision-test-model',
      adapter: {
        complete: async () => ({ text: '历史图片是一只猫', finishReason: 'stop', toolCalls: [] })
      }
    }
  })
  const tool = created.definitions.find(t => t.name === 'imageCaption')!
  const ok1 = await tool.execute({ imageUrl: '#a1b2c3d4', userId: '', question: '是什么' }, context)
  assert.equal(ok1.status, 'success')
  assert.equal(fixture.calls[0]?.url.href, 'https://cdn.example/history-cat.png')
  const ok2 = await tool.execute({ imageUrl: '[image: #a1b2c3d4]', userId: '', question: '是什么' }, context)
  assert.equal(ok2.status, 'success')
  const missing = await tool.execute({ imageUrl: '#deadbeef', userId: '', question: '是什么' }, context)
  assert.equal(missing.status, 'failed')
})

function runtimeOptions (policyFetch: PolicyFetch): Parameters<typeof createQueryToolRuntime>[0] {
  return {
    policyFetch,
    config: {
      searchSource: 'public', publicSearchSource: 'bing', tavilyApiKey: '', bingApiKey: '',
      amapKey: 'amap-key', amapApiBaseUrl: 'https://restapi.amap.com',
      githubApiBaseUrl: 'https://api.github.com', githubApiKey: '',
      imageSearchSource: 'public', braveSearchApiKey: '',
      extraUrl: 'https://caption.example.com'
    },
    currentGroupMembers: async () => new Map(),
    queryGame: async () => ({
      kind: 'buffer', data: Buffer.from('game'), mimeType: 'image/png', byteLength: 4
    }),
    sendGameImage: async () => {}
  }
}
