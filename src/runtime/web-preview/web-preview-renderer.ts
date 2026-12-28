import {
  createBrowserRenderPorts,
  type PictureBrowserManager
} from '../presentation/browser-render-ports.js'
import { escapeHtml } from '../report/group-report-renderer.js'

export interface WebPreviewCardData {
  readonly url: string
  readonly hostname: string
  readonly siteName: string
  readonly title: string
  readonly excerpt: string
  readonly coverDataUrl?: string | null
  readonly notice?: string | null
}

const SAFE_DATA_IMAGE_URI = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/

function truncateUrl (rawUrl: string, maxChars = 76): string {
  const clean = rawUrl.replace(/[\r\n\t]+/g, ' ').trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, maxChars - 1)}…`
}

export function buildWebPreviewCardHtml (card: WebPreviewCardData): string {
  const site = escapeHtml((card.siteName || card.hostname || '网页').slice(0, 48))
  const host = escapeHtml((card.hostname || '').slice(0, 64))
  const title = escapeHtml((card.title || card.hostname || '网页预览').slice(0, 140))
  const excerpt = escapeHtml((card.excerpt || '').slice(0, 320))
  const displayUrl = escapeHtml(truncateUrl(card.url))
  const coverSrc = typeof card.coverDataUrl === 'string' && SAFE_DATA_IMAGE_URI.test(card.coverDataUrl)
    ? card.coverDataUrl
    : null
  const noticeHtml = card.notice
    ? `<div class="notice">${escapeHtml(card.notice.slice(0, 80))}</div>`
    : ''
  const coverHtml = coverSrc !== null
    ? `<div class="cover"><img src="${coverSrc}" alt="" /></div>`
    : ''
  const excerptHtml = excerpt !== ''
    ? `<p class="excerpt">${excerpt}</p>`
    : ''

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 720px;
    padding: 20px;
    background: linear-gradient(135deg, #f8fafc 0%, #eef2ff 100%);
    font-family: "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", system-ui, sans-serif;
    color: #0f172a;
    line-height: 1.55;
  }
  .card {
    background: #ffffff;
    border-radius: 18px;
    overflow: hidden;
    box-shadow: 0 8px 24px rgba(15, 23, 42, 0.08);
    border: 1px solid #e2e8f0;
  }
  .cover {
    width: 100%;
    max-height: 300px;
    overflow: hidden;
    background: #f1f5f9;
    border-bottom: 1px solid #e2e8f0;
  }
  .cover img {
    width: 100%;
    max-height: 300px;
    object-fit: cover;
    display: block;
  }
  .body {
    padding: 20px 24px 18px;
  }
  .meta {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 10px;
    font-size: 12.5px;
    color: #64748b;
  }
  .badge {
    display: inline-block;
    padding: 2px 10px;
    border-radius: 999px;
    background: #eef2ff;
    color: #4338ca;
    font-weight: 600;
    font-size: 12px;
  }
  .host {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  h1 {
    font-size: 20px;
    font-weight: 700;
    color: #0f172a;
    line-height: 1.4;
    margin-bottom: 10px;
    word-break: break-word;
  }
  .excerpt {
    font-size: 14px;
    color: #334155;
    line-height: 1.65;
    margin-bottom: 14px;
    display: -webkit-box;
    -webkit-line-clamp: 5;
    -webkit-box-orient: vertical;
    overflow: hidden;
    word-break: break-word;
  }
  .notice {
    display: inline-block;
    margin-bottom: 12px;
    padding: 4px 10px;
    border-radius: 8px;
    background: #fef3c7;
    color: #92400e;
    font-size: 12px;
    font-weight: 600;
  }
  .footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-top: 12px;
    border-top: 1px solid #f1f5f9;
    font-size: 12px;
    color: #94a3b8;
  }
  .url {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 440px;
  }
  .brand {
    white-space: nowrap;
    color: #64748b;
  }
</style>
</head>
<body>
  <article class="card">
    ${coverHtml}
    <div class="body">
      <div class="meta">
        <span class="badge">${site}</span>
        ${host && host !== site ? `<span class="host">${host}</span>` : ''}
      </div>
      <h1>${title}</h1>
      ${noticeHtml}
      ${excerptHtml}
      <div class="footer">
        <span class="url">${displayUrl}</span>
        <span class="brand">GroupMate 安全网页预览</span>
      </div>
    </div>
  </article>
</body>
</html>`
}

export function formatWebPreviewText (card: WebPreviewCardData): string {
  const lines: string[] = []
  const header = card.siteName && card.siteName !== card.hostname
    ? `【${card.siteName}】${card.title || card.hostname}`
    : (card.title || card.hostname)
  if (header) lines.push(header.slice(0, 140))
  if (card.notice) lines.push(`（${card.notice.slice(0, 80)}）`)
  if (card.excerpt) lines.push(card.excerpt.slice(0, 220))
  lines.push(truncateUrl(card.url, 120))
  return lines.join('\n')
}

export interface WebPreviewCardRendererOptions {
  readonly manager: () => Promise<PictureBrowserManager>
  readonly sharedLocalPort?: ReturnType<typeof createBrowserRenderPorts>['local']
  readonly timeoutMs?: () => unknown
  readonly closeBrowserAfterRender?: () => boolean
  readonly onRelease?: (event: unknown) => void
}

export async function renderWebPreviewCardImage (
  html: string,
  options: WebPreviewCardRendererOptions
): Promise<Buffer | null> {
  const closeAfter = options.closeBrowserAfterRender ?? (() => true)
  const rawTimeout = options.timeoutMs?.()
  const timeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 1_000
    ? Math.min(Math.trunc(rawTimeout), 30_000)
    : 20_000
  const localPort = options.sharedLocalPort ?? createBrowserRenderPorts({
    manager: options.manager,
    timeout: () => timeoutMs,
    closeRemoteBrowser: closeAfter,
    onRelease: event => options.onRelease?.(event)
  }).local
  try {
    const result = await localPort.render({
      html,
      viewport: { width: 720, deviceScaleFactor: 1.5 },
      live2d: null,
      live2dReadinessFlag: '__GROUPMATE_LIVE2D_READY__',
      timeoutMs: timeoutMs as 120_000,
      maxContentHeightCssPx: 4_096,
      closeBrowserAfterRender: closeAfter()
    })
    if (result.kind === 'rendered' && result.resource.kind === 'buffer' && result.resource.data.byteLength > 0) {
      return Buffer.from(result.resource.data)
    }
    return null
  } catch {
    return null
  }
}
