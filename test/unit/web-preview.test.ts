import assert from 'node:assert/strict'
import test from 'node:test'
import {
  detectBlockedWebPage,
  extractPublicHttpUrl,
  isSafeSubresourceUrl,
  normalizePreviewUrlKey,
  parseHtmlMetadata
} from '../../src/runtime/web-preview/web-preview-classifier.js'
import { buildWebPreviewCardHtml } from '../../src/runtime/web-preview/web-preview-renderer.js'
import { WebPreviewService } from '../../src/runtime/web-preview/web-preview-service.js'
import { FakeRedis } from '../helpers/fake-redis.js'

const SAMPLE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
])

function mockHtmlResponse (url: string, html: string, status = 200) {
  return {
    url: new URL(url),
    finalUrl: url,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    contentType: 'text/html',
    body: new Uint8Array(Buffer.from(html, 'utf8'))
  }
}

test('extractPublicHttpUrl accepts explicit public URLs and rejects bare text, private hosts, QQ CDNs, binaries, and ignored domains', () => {
  assert.equal(extractPublicHttpUrl('看看这个 https://example.com/post/123，很有意思！'), 'https://example.com/post/123')
  assert.equal(extractPublicHttpUrl('维基词条 https://en.wikipedia.org/wiki/Foo_(bar))'), 'https://en.wikipedia.org/wiki/Foo_(bar)')
  assert.equal(extractPublicHttpUrl('百度没开正常'), null)
  assert.equal(extractPublicHttpUrl('我改了 config.json 和 node.js'), null)
  assert.equal(extractPublicHttpUrl('http://127.0.0.1:8080/admin'), null)
  assert.equal(extractPublicHttpUrl('http://localhost/health'), null)
  assert.equal(extractPublicHttpUrl('http://192.168.1.1/index.html'), null)
  assert.equal(extractPublicHttpUrl('https://gchat.qpic.cn/gchatpic_new/abc'), null)
  assert.equal(extractPublicHttpUrl('https://example.com/photo.png'), null)
  assert.equal(extractPublicHttpUrl('https://example.com/archive.zip'), null)
  assert.equal(
    extractPublicHttpUrl('https://sub.bilibili.com/video/BV123', { ignoreDomains: ['bilibili.com'] }),
    null
  )
  assert.equal(
    extractPublicHttpUrl('https://sub.bilibili.com/video/BV123 https://github.com/Old-Second/GroupMate', { ignoreDomains: ['bilibili.com'] }),
    'https://github.com/Old-Second/GroupMate'
  )
  assert.equal(isSafeSubresourceUrl('http://169.254.169.254/latest/meta-data'), false)
  assert.equal(isSafeSubresourceUrl('https://cdn.example.com/style.css'), true)
  assert.equal(
    normalizePreviewUrlKey('https://example.com/article/?utm_source=qq&id=42#top'),
    'https://example.com/article?id=42'
  )
})

test('detectBlockedWebPage catches Baidu/Cloudflare CAPTCHAs and login walls while allowing normal pages', () => {
  assert.equal(detectBlockedWebPage({ title: '百度安全验证', textSample: '请完成安全验证' }).blocked, true)
  assert.equal(detectBlockedWebPage({ finalUrl: 'https://wappass.baidu.com/static/captcha/tuxing.html' }).blocked, true)
  assert.equal(detectBlockedWebPage({ title: 'Just a moment...', textSample: 'Checking your browser' }).blocked, true)
  assert.equal(detectBlockedWebPage({ hasCaptchaDom: true, title: '正常标题' }).blocked, true)
  assert.equal(detectBlockedWebPage({ status: 403, textSample: 'Forbidden' }).blocked, true)
  assert.equal(detectBlockedWebPage({ title: '登录 - 某网站', textSample: '请先登录后继续' }).blocked, true)
  assert.equal(
    detectBlockedWebPage({
      status: 200,
      finalUrl: 'https://example.com/news/1',
      title: '某科技新闻报道',
      textSample: '这是一篇正常的科技新闻正文内容，包含足够长的文字摘要，介绍了一项新的开源项目进展。'
    }).blocked,
    false
  )
})

test('parseHtmlMetadata extracts og fields and buildWebPreviewCardHtml escapes XSS and rejects remote cover URLs', () => {
  const html = `<!doctype html><html><head>
    <title>Fallback</title>
    <meta property="og:site_name" content="Example &amp; Co" />
    <meta property="og:title" content="Safe &lt;script&gt;alert(1)&lt;/script&gt;" />
    <meta property="og:description" content="A concise description." />
    <meta property="og:image" content="https://cdn.example.com/cover.png" />
  </head><body><p>Body</p></body></html>`
  const meta = parseHtmlMetadata(html, 'https://example.com/post')
  assert.equal(meta.siteName, 'Example & Co')
  assert.equal(meta.title, 'Safe <script>alert(1)</script>')
  assert.equal(meta.imageUrl, 'https://cdn.example.com/cover.png')

  const renderedBadCover = buildWebPreviewCardHtml({
    url: 'https://example.com/post',
    hostname: 'example.com',
    siteName: meta.siteName,
    title: meta.title,
    excerpt: meta.excerpt,
    coverDataUrl: 'https://evil.example.com/track.png'
  })
  assert.doesNotMatch(renderedBadCover, /<script>/)
  assert.match(renderedBadCover, /&lt;script&gt;/)
  assert.doesNotMatch(renderedBadCover, /evil\.example\.com/)

  const renderedGoodCover = buildWebPreviewCardHtml({
    url: 'https://example.com/post',
    hostname: 'example.com',
    siteName: meta.siteName,
    title: meta.title,
    excerpt: meta.excerpt,
    coverDataUrl: `data:image/png;base64,${SAMPLE_PNG.toString('base64')}`
  })
  assert.match(renderedGoodCover, /data:image\/png;base64,/)
})

test('WebPreviewService auto mode previews normal pages, skips CAPTCHAs silently, uses DeepSeek fallback, and honors cooldowns/toggles', async () => {
  let nowMs = 1_700_000_000_000
  const redis = new FakeRedis()
  const config: Record<string, unknown> = {
    webPreviewEnabled: true,
    webPreviewAutoInGroup: true,
    webPreviewCooldownSeconds: 30,
    webPreviewDisableGroups: [],
    webPreviewIgnoreDomains: []
  }
  const responses = new Map<string, () => ReturnType<typeof mockHtmlResponse>>([
    ['https://example.com/ok', () => mockHtmlResponse(
      'https://example.com/ok',
      '<html><head><title>正常文章</title><meta name="description" content="这是一段清晰的网页摘要内容。"/></head><body>正文内容很长很完整。</body></html>'
    )],
    ['https://example.com/captcha', () => mockHtmlResponse(
      'https://example.com/captcha',
      '<html><head><title>百度安全验证</title></head><body>请完成安全验证</body></html>'
    )],
    ['https://example.com/shell', () => mockHtmlResponse(
      'https://example.com/shell',
      '<html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>',
      403
    )]
  ])
  const dsEnabled = { value: false }
  const service = new WebPreviewService({
    config: () => config,
    redis,
    now: () => nowMs,
    authorizeUrl: async () => true,
    policyFetch: {
      async request (opts) {
        const gen = responses.get(opts.url)
        if (!gen) throw new Error('missing mock')
        return gen()
      }
    },
    deepseekClient: {
      isConfigured: () => dsEnabled.value,
      async fetchPage (input) {
        return {
          ok: true as const,
          data: { url: input.url, title: 'DeepSeek 兜底标题', content: '这是通过 DeepSeek fetch 获取到的纯净正文摘要。' }
        }
      }
    },
    renderCard: async () => SAMPLE_PNG,
    getMasterIds: async () => ['99999']
  })

  const sentImages: Buffer[] = []
  const sentTexts: string[] = []
  const sendAuto = async (text: string, overrides: Record<string, unknown> = {}) => {
    await service.observeGroupMessage({
      event: { isGroup: true, group_id: '30001', user_id: '10001', self_id: '88888', raw_message: text, ...overrides },
      text,
      replyImage: async buf => { sentImages.push(buf) },
      replyText: async msg => { sentTexts.push(msg) }
    })
  }

  // Normal URL renders card image
  await sendAuto('看这个 https://example.com/ok')
  assert.equal(sentImages.length, 1)

  // Duplicate URL within 10 min is skipped
  nowMs += 40_000
  await sendAuto('再发一次 https://example.com/ok?utm_source=qq')
  assert.equal(sentImages.length, 1)

  // @bot and #commands are skipped
  nowMs += 40_000
  await sendAuto('https://example.com/ok', { atme: true })
  await sendAuto('#chat https://example.com/ok')
  assert.equal(sentImages.length, 1)

  // CAPTCHA page with no fallback is silently skipped (zero image, zero text)
  await sendAuto('https://example.com/captcha')
  assert.equal(sentImages.length, 1)
  assert.equal(sentTexts.length, 0)

  // Blocked page succeeds via DeepSeek fetch fallback after group cooldown expires
  nowMs += 40_000
  dsEnabled.value = true
  await sendAuto('https://example.com/shell')
  assert.equal(sentImages.length, 2)

  // Admin toggle off disables auto preview; plain member is rejected
  const replies: string[] = []
  await service.handleCommand({
    event: { isGroup: true, group_id: '30001', user_id: '10001', sender: { role: 'member' } },
    text: '#网页预览 关闭',
    replyText: async msg => { replies.push(msg) },
    replyImage: async () => undefined
  })
  assert.match(replies[0] ?? '', /只有当前群管理员/)

  await service.handleCommand({
    event: { isGroup: true, group_id: '30001', user_id: '99999', sender: { role: 'member' } },
    text: '#网页预览 关闭',
    replyText: async msg => { replies.push(msg) },
    replyImage: async () => undefined
  })
  assert.match(replies[1] ?? '', /已关闭/)

  nowMs += 40_000
  await sendAuto('https://example.com/shell')
  assert.equal(sentImages.length, 2)
})

test('WebPreviewService explicit #截图 intercepts CAPTCHA page and falls back to clean card instead of posting CAPTCHA screenshot', async () => {
  const redis = new FakeRedis()
  let cardHtmlSeen = ''
  const service = new WebPreviewService({
    config: () => ({ webPreviewEnabled: true, webPreviewAutoInGroup: true }),
    redis,
    authorizeUrl: async () => true,
    policyFetch: {
      async request () {
        return mockHtmlResponse(
          'https://example.com/article',
          '<html><head><title>真实文章标题</title><meta name="description" content="正常摘要。"/></head><body>足够长的正文摘要。</body></html>'
        )
      }
    },
    renderCard: async html => {
      cardHtmlSeen = html
      return SAMPLE_PNG
    },
    captureWebPage: async () => ({
      kind: 'blocked_page',
      finalUrl: 'https://wappass.baidu.com/captcha',
      status: 200,
      title: '百度安全验证',
      textSample: '请完成安全验证',
      hasCaptchaDom: true
    })
  })

  const images: Buffer[] = []
  const texts: string[] = []
  const handled = await service.handleCommand({
    event: { isGroup: true, group_id: '30001', user_id: '10001' },
    text: '#截图 https://example.com/article',
    replyImage: async buf => { images.push(buf) },
    replyText: async msg => { texts.push(msg) }
  })
  assert.equal(handled, true)
  assert.equal(images.length, 1)
  assert.equal(texts.length, 0)
  assert.match(cardHtmlSeen, /原页面触发人机验证，已自动改用摘要卡片/)
  assert.match(cardHtmlSeen, /真实文章标题/)
})

test('WebPreviewService observeGroupMessage accepts raw message_type=group events and skips muted groups and atBot mentions', async () => {
  const redis = new FakeRedis()
  const service = new WebPreviewService({
    config: () => ({
      webPreviewEnabled: true,
      webPreviewAutoInGroup: true,
      webPreviewCooldownSeconds: 0,
      webPreviewDisableGroups: [],
      webPreviewIgnoreDomains: []
    }),
    redis,
    authorizeUrl: async () => true,
    policyFetch: {
      async request (opts) {
        return mockHtmlResponse(
          opts.url,
          '<html><head><title>原生监听测试页</title><meta name="description" content="来自底层事件的链接预览测试。"/></head><body>正文内容很长很完整。</body></html>'
        )
      }
    },
    renderCard: async () => SAMPLE_PNG
  })

  const sentImages: Buffer[] = []
  const observeRaw = async (url: string, overrides: Record<string, unknown> = {}) => {
    const text = `分享 ${url}`
    await service.observeGroupMessage({
      event: {
        post_type: 'message',
        message_type: 'group',
        group_id: 30009,
        user_id: 10002,
        self_id: 88888,
        message: [{ type: 'text', text }],
        ...overrides
      },
      text,
      replyImage: async buf => { sentImages.push(buf) },
      replyText: async () => undefined
    })
  }

  // Raw event without isGroup succeeds
  await observeRaw('https://example.com/raw-ok')
  assert.equal(sentImages.length, 1)

  // Muted bot or all-muted non-admin group is skipped
  await observeRaw('https://example.com/raw-muted-1', { group: { mute_left: 60 } })
  await observeRaw('https://example.com/raw-muted-2', { group: { all_muted: true, is_admin: false, is_owner: false } })
  assert.equal(sentImages.length, 1)

  // atBot flag and nested segment data.qq mention are skipped
  await observeRaw('https://example.com/raw-at-1', { atBot: true })
  await observeRaw('https://example.com/raw-at-2', {
    message: [{ type: 'at', data: { qq: '88888' } }, { type: 'text', text: 'https://example.com/raw-at-2' }]
  })
  assert.equal(sentImages.length, 1)

  // All-muted group where bot IS admin still previews
  await observeRaw('https://example.com/raw-admin-ok', { group: { all_muted: true, is_admin: true } })
  assert.equal(sentImages.length, 2)
})
