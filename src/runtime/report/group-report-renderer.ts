import {
  createBrowserRenderPorts,
  type PictureBrowserManager
} from '../presentation/browser-render-ports.js'
import type { GroupReportAnalysis } from './group-report-analyzer.js'
import type { GroupReportStats } from './group-report-stats.js'

export interface GroupReportRenderInput {
  readonly groupName: string
  readonly stats: GroupReportStats
  readonly analysis: GroupReportAnalysis | null
}

export function escapeHtml (value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function buildHourlySvg (counts: readonly number[]): string {
  const width = 760
  const height = 160
  const padX = 24
  const padTop = 18
  const padBottom = 26
  const chartW = width - padX * 2
  const chartH = height - padTop - padBottom
  const maxVal = Math.max(1, ...counts)
  const step = chartW / 24
  const barW = Math.max(10, Math.floor(step * 0.62))

  const bars: string[] = []
  for (let h = 0; h < 24; h += 1) {
    const val = counts[h] ?? 0
    const bh = val === 0 ? 2 : Math.max(4, Math.round((val / maxVal) * chartH))
    const x = Math.round(padX + h * step + (step - barW) / 2)
    const y = padTop + chartH - bh
    const fill = val === maxVal && val > 0 ? '#4f46e5' : (val > 0 ? '#818cf8' : '#e2e8f0')
    bars.push(`<rect x="${x}" y="${y}" width="${barW}" height="${bh}" rx="4" fill="${fill}" />`)
    if (h % 3 === 0 || h === 23) {
      bars.push(
        `<text x="${x + barW / 2}" y="${height - 8}" text-anchor="middle" font-size="11" fill="#64748b">${String(h).padStart(2, '0')}</text>`
      )
    }
    if (val > 0 && val === maxVal) {
      bars.push(
        `<text x="${x + barW / 2}" y="${Math.max(12, y - 5)}" text-anchor="middle" font-size="11" font-weight="600" fill="#312e81">${val}</text>`
      )
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="24小时消息分布">${bars.join('')}</svg>`
}

export function buildGroupReportHtml (input: GroupReportRenderInput): string {
  const { stats, analysis } = input
  const title = escapeHtml(input.groupName.trim() || '本群')
  const maxSpeakerCount = Math.max(1, stats.topSpeakers[0]?.count ?? 1)

  const speakerRows = stats.topSpeakers.map((s, idx) => {
    const pct = Math.max(6, Math.round((s.count / maxSpeakerCount) * 100))
    return `<div class="speaker-row">
      <div class="rank">${idx + 1}</div>
      <div class="speaker-name">${escapeHtml(s.name)}</div>
      <div class="bar-wrap"><div class="bar" style="width:${pct}%"></div></div>
      <div class="speaker-meta">${s.count} 条 · ${s.sharePercent}%</div>
    </div>`
  }).join('')

  const keywordChips = stats.topKeywords.length > 0
    ? stats.topKeywords.map(k => `<span class="chip">${escapeHtml(k.word)}<em>${k.count}</em></span>`).join('')
    : '<span class="muted">暂无高频词</span>'

  const summarySection = analysis?.summary
    ? `<section class="card"><h2>今日综述</h2><p class="summary">${escapeHtml(analysis.summary)}</p></section>`
    : ''

  const topicsSection = analysis && analysis.topics.length > 0
    ? `<section class="card"><h2>热门话题</h2><div class="grid-2">${analysis.topics.map(t => `<div class="subcard"><h3>${escapeHtml(t.title)}</h3><p>${escapeHtml(t.summary)}</p></div>`).join('')}</div></section>`
    : ''

  const quotesSection = analysis && analysis.quotes.length > 0
    ? `<section class="card"><h2>今日金句</h2><div class="quotes">${analysis.quotes.map(q => `<blockquote>“${escapeHtml(q.quote)}”<cite>— ${escapeHtml(q.speaker)}</cite></blockquote>`).join('')}</div></section>`
    : ''

  const titlesSection = analysis && analysis.titles.length > 0
    ? `<section class="card"><h2>趣味称号</h2><div class="titles">${analysis.titles.map(t => `<div class="title-item"><span class="badge">${escapeHtml(t.title)}</span><strong>${escapeHtml(t.name)}</strong><span class="muted">${escapeHtml(t.reason)}</span></div>`).join('')}</div></section>`
    : ''

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 860px;
    padding: 28px;
    background: linear-gradient(135deg, #f8fafc 0%, #eef2ff 100%);
    font-family: "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", system-ui, sans-serif;
    color: #0f172a;
    line-height: 1.5;
  }
  header {
    background: linear-gradient(120deg, #312e81 0%, #4f46e5 100%);
    color: #ffffff;
    border-radius: 18px;
    padding: 24px 28px;
    margin-bottom: 18px;
  }
  header .eyebrow { font-size: 13px; opacity: 0.85; letter-spacing: 0.08em; }
  header h1 { font-size: 28px; font-weight: 700; margin-top: 6px; }
  header .date { font-size: 14px; opacity: 0.9; margin-top: 6px; }
  .kpis {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 12px;
    margin-bottom: 18px;
  }
  .kpi {
    background: #ffffff;
    border-radius: 14px;
    padding: 16px;
    box-shadow: 0 4px 14px rgba(15, 23, 42, 0.06);
  }
  .kpi .label { font-size: 12px; color: #64748b; }
  .kpi .value { font-size: 24px; font-weight: 700; color: #1e293b; margin-top: 4px; }
  .kpi .sub { font-size: 11px; color: #94a3b8; margin-top: 3px; }
  .card {
    background: #ffffff;
    border-radius: 16px;
    padding: 20px 22px;
    margin-bottom: 14px;
    box-shadow: 0 4px 14px rgba(15, 23, 42, 0.06);
  }
  .card h2 { font-size: 16px; font-weight: 700; color: #312e81; margin-bottom: 12px; }
  .summary { font-size: 14.5px; color: #334155; }
  .speaker-row { display: grid; grid-template-columns: 28px 140px 1fr minmax(110px, auto); align-items: center; gap: 10px; margin-bottom: 8px; font-size: 13px; }
  .rank { width: 22px; height: 22px; border-radius: 50%; background: #eef2ff; color: #4338ca; font-weight: 700; font-size: 12px; display: flex; align-items: center; justify-content: center; }
  .speaker-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
  .bar-wrap { height: 10px; background: #f1f5f9; border-radius: 999px; overflow: hidden; }
  .bar { height: 100%; background: linear-gradient(90deg, #6366f1, #818cf8); border-radius: 999px; }
  .speaker-meta { text-align: right; color: #64748b; font-size: 12px; white-space: nowrap; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; }
  .chip { display: inline-flex; align-items: center; gap: 6px; padding: 5px 12px; background: #eef2ff; color: #3730a3; border-radius: 999px; font-size: 13px; font-weight: 600; }
  .chip em { font-style: normal; font-size: 11px; color: #6366f1; }
  .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .subcard { background: #f8fafc; border-radius: 12px; padding: 12px 14px; border: 1px solid #e2e8f0; }
  .subcard h3 { font-size: 14px; color: #1e293b; margin-bottom: 4px; }
  .subcard p { font-size: 13px; color: #475569; }
  .quotes blockquote { border-left: 3px solid #6366f1; padding: 6px 12px; margin-bottom: 8px; background: #f8fafc; border-radius: 0 10px 10px 0; font-size: 13.5px; color: #334155; }
  .quotes cite { display: block; margin-top: 3px; font-size: 12px; color: #64748b; font-style: normal; }
  .titles { display: flex; flex-direction: column; gap: 8px; }
  .title-item { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; font-size: 13.5px; }
  .badge { background: #fef3c7; color: #92400e; padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; }
  .muted { color: #64748b; font-size: 12.5px; }
  footer { text-align: center; font-size: 12px; color: #94a3b8; margin-top: 8px; }
</style>
</head>
<body>
  <header>
    <div class="eyebrow">GROUPMATE · 群聊日报</div>
    <h1>${title}</h1>
    <div class="date">${escapeHtml(stats.day)}（北京时间） · 峰值 ${String(stats.peakHour).padStart(2, '0')}:00（${stats.peakHourCount} 条）</div>
  </header>
  <section class="kpis">
    <div class="kpi"><div class="label">消息总数</div><div class="value">${stats.totalMessages}</div><div class="sub">当日发言条数</div></div>
    <div class="kpi"><div class="label">活跃人数</div><div class="value">${stats.activeUsers}</div><div class="sub">发言去重人数</div></div>
    <div class="kpi"><div class="label">平均字数</div><div class="value">${stats.avgChars}</div><div class="sub">纯文本均值（字/条）</div></div>
    <div class="kpi"><div class="label">凌晨夜猫子</div><div class="value">${stats.nightOwlCount}</div><div class="sub">00:00–06:00 消息条数</div></div>
  </section>
  ${summarySection}
  <section class="card">
    <h2>24 小时活跃分布</h2>
    ${buildHourlySvg(stats.hourlyCounts)}
  </section>
  <section class="card">
    <h2>活跃榜 Top ${stats.topSpeakers.length}</h2>
    ${speakerRows || '<div class="muted">今日暂无发言统计</div>'}
  </section>
  <section class="card">
    <h2>高频热词</h2>
    <div class="chips">${keywordChips}</div>
  </section>
  ${topicsSection}
  ${quotesSection}
  ${titlesSection}
  <footer>由 GroupMate 原生生成 · ${escapeHtml(stats.day)}</footer>
</body>
</html>`
}

export function formatGroupReportText (input: GroupReportRenderInput): string {
  const { stats, analysis } = input
  const lines = [
    `【${input.groupName.trim() || '本群'} · 群聊日报】${stats.day}`,
    `消息 ${stats.totalMessages} 条 · 活跃 ${stats.activeUsers} 人 · 均长 ${stats.avgChars} 字 · 凌晨 ${stats.nightOwlCount} 条`,
    `活跃峰值：${String(stats.peakHour).padStart(2, '0')}:00（${stats.peakHourCount} 条）`
  ]
  if (analysis?.summary) {
    lines.push('', `综述：${analysis.summary}`)
  }
  if (stats.topSpeakers.length > 0) {
    lines.push('', '活跃榜：')
    stats.topSpeakers.slice(0, 5).forEach((s, idx) => {
      lines.push(`${idx + 1}. ${s.name}：${s.count} 条（${s.sharePercent}%）`)
    })
  }
  if (stats.topKeywords.length > 0) {
    lines.push('', `热词：${stats.topKeywords.slice(0, 8).map(k => `${k.word}(${k.count})`).join('、')}`)
  }
  if (analysis && analysis.topics.length > 0) {
    lines.push('', '热门话题：')
    for (const t of analysis.topics) lines.push(`- ${t.title}：${t.summary}`)
  }
  if (analysis && analysis.quotes.length > 0) {
    lines.push('', '今日金句：')
    for (const q of analysis.quotes) lines.push(`- “${q.quote}” —— ${q.speaker}`)
  }
  if (analysis && analysis.titles.length > 0) {
    lines.push('', '趣味称号：')
    for (const t of analysis.titles) lines.push(`- ${t.name}【${t.title}】${t.reason ? `（${t.reason}）` : ''}`)
  }
  return lines.join('\n')
}

export interface ReportImageRendererOptions {
  readonly manager: () => Promise<PictureBrowserManager>
  readonly sharedLocalPort?: ReturnType<typeof createBrowserRenderPorts>['local']
  readonly timeoutMs?: () => unknown
  readonly closeBrowserAfterRender?: () => boolean
  readonly dpr?: () => number
  readonly onRelease?: (event: unknown) => void
}

export async function renderGroupReportImage (
  html: string,
  options: ReportImageRendererOptions
): Promise<Buffer | null> {
  const closeAfter = options.closeBrowserAfterRender ?? (() => true)
  const rawTimeout = options.timeoutMs?.()
  const timeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 1_000
    ? Math.min(Math.trunc(rawTimeout), 120_000)
    : 120_000
  const localPort = options.sharedLocalPort ?? createBrowserRenderPorts({
    manager: options.manager,
    timeout: () => timeoutMs,
    closeRemoteBrowser: closeAfter,
    onRelease: event => options.onRelease?.(event)
  }).local
  try {
    const result = await localPort.render({
      html,
      viewport: { width: 860, deviceScaleFactor: options.dpr?.() ?? 1.5 },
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
