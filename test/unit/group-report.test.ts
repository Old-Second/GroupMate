import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { ModelRequest, ModelTurn } from '../../src/agent/model/model-adapter.js'
import {
  computeGroupReportStats,
  dedupeReportMessages,
  parseReportTargetDay
} from '../../src/runtime/report/group-report-stats.js'
import { analyzeGroupReport } from '../../src/runtime/report/group-report-analyzer.js'
import { createGroupReportCache } from '../../src/runtime/report/group-report-cache.js'
import {
  buildGroupReportHtml,
  escapeHtml,
  formatGroupReportText
} from '../../src/runtime/report/group-report-renderer.js'
import { GroupReportService } from '../../src/runtime/report/group-report-service.js'
import { createYunzaiReportController } from '../../src/runtime/yunzai-report-controller.js'

class MemoryRedis {
  readonly data = new Map<string, string>()
  async get (key: string): Promise<string | null> { return this.data.get(key) ?? null }
  async set (key: string, value: string): Promise<string> { this.data.set(key, value); return 'OK' }
  async del (key: string): Promise<number> { return this.data.delete(key) ? 1 : 0 }
}

test('group report date parsing and stats compute 24h distribution, peak hour, night owls, and keywords', () => {
  // Beijing 2026-12-21 15:00:00 => UTC 2026-12-21 07:00:00
  const nowMs = Date.parse('2026-12-21T07:00:00.000Z')
  assert.equal(parseReportTargetDay('', nowMs), '2026-12-21')
  assert.equal(parseReportTargetDay('今天', nowMs), '2026-12-21')
  assert.equal(parseReportTargetDay('昨天', nowMs), '2026-12-20')
  assert.equal(parseReportTargetDay('前天', nowMs), '2026-12-19')
  assert.equal(parseReportTargetDay('2026-02-30', nowMs), null)
  assert.equal(parseReportTargetDay('2026-12-18', nowMs), '2026-12-18')

  const base = Date.parse('2026-12-21T06:00:00.000Z') // Beijing 14:00
  const night = Date.parse('2026-12-20T18:00:00.000Z') // Beijing 02:00
  const messages = dedupeReportMessages([
    { userId: '101', speakerName: '小明', text: 'TypeScript 构建真快', timestampMs: base },
    { userId: '101', speakerName: '小明', text: 'TypeScript 构建真快', timestampMs: base + 1_000 }, // deduped
    { userId: '102', speakerName: '小红', text: '我也喜欢 TypeScript，准备装机', timestampMs: base + 60_000 },
    { userId: '101', speakerName: '小明', text: '凌晨还在折腾装机', timestampMs: night },
    { userId: '103', speakerName: '阿强', text: '#群聊日报', timestampMs: base + 120_000 } // command skipped
  ])
  const stats = computeGroupReportStats('2026-12-21', messages)
  assert.equal(stats.totalMessages, 3)
  assert.equal(stats.activeUsers, 2)
  assert.equal(stats.nightOwlCount, 1)
  assert.equal(stats.peakHour, 14)
  assert.equal(stats.peakHourCount, 2)
  assert.equal(stats.topSpeakers[0]?.userId, '101')
  assert.equal(stats.topSpeakers[0]?.count, 2)
  assert.ok(stats.topKeywords.some(k => k.word === 'typescript'))
  assert.ok(stats.topKeywords.some(k => k.word === '装机'))
})

test('group report analyzer filters secrets and falls back cleanly on errors or <8 messages', async () => {
  const base = Date.parse('2026-12-21T06:00:00.000Z')
  const msgs = Array.from({ length: 10 }, (_, idx) => ({
    userId: idx % 2 === 0 ? '101' : '102',
    speakerName: idx % 2 === 0 ? '小明' : '小红',
    text: `讨论第 ${idx + 1} 个显卡参数`,
    timestampMs: base + idx * 60_000
  }))

  const syntheticSecret = ['sk', '1234567890abcdef1234567890'].join('-')
  const calls: ModelRequest[] = []
  const ok = await analyzeGroupReport(msgs, {
    model: () => 'report-model',
    adapter: {
      async complete (req: ModelRequest): Promise<ModelTurn> {
        calls.push(req)
        return {
          text: JSON.stringify({
            summary: '大家今天热烈讨论了显卡参数和装机预算。',
            topics: [{ title: '显卡讨论', summary: '对比了性能与功耗' }],
            quotes: [
              { alias: 'u1', quote: '性价比才是王道' },
              { alias: 'u2', quote: `泄露测试 ${syntheticSecret}` }
            ],
            titles: [{ alias: 'u1', title: '硬件达人', reason: '热心分析参数' }]
          }),
          toolCalls: [],
          finishReason: 'stop'
        }
      }
    }
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.reasoning?.enabled, false)
  assert.ok(ok !== null)
  assert.equal(ok.quotes.length, 1)
  assert.equal(ok.quotes[0]!.quote, '性价比才是王道')
  assert.equal(ok.titles[0]!.name, '小明')

  assert.equal(await analyzeGroupReport(msgs.slice(0, 4), {
    model: () => 'report-model',
    adapter: { async complete () { throw new Error('must not be called') } }
  }), null)

  assert.equal(await analyzeGroupReport(msgs, {
    model: () => 'report-model',
    adapter: { async complete () { throw new Error('boom') } }
  }), null)
})

test('group report HTML escapes untrusted input, renders inline SVG, and falls back to plain text', () => {
  const base = Date.parse('2026-12-21T06:00:00.000Z')
  const stats = computeGroupReportStats('2026-12-21', [
    { userId: '1', speakerName: '<script>alert(1)</script>', text: '测试 <b>XSS</b>', timestampMs: base }
  ])
  const html = buildGroupReportHtml({ groupName: '<b>测试群</b>', stats, analysis: null })
  assert.equal(escapeHtml('<script>'), '&lt;script&gt;')
  assert.ok(html.includes('<svg'))
  assert.ok(!html.includes('<script>alert(1)</script>'))
  assert.ok(!html.includes('https://'))
  const text = formatGroupReportText({ groupName: '测试群', stats, analysis: null })
  assert.match(text, /消息 1 条/)
})

test('GroupReportService handles per-group toggle, admin guard, master-only today, cooldown, and 00:05 yesterday schedule', async t => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'groupmate-report-cache-'))
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
  const redis = new MemoryRedis()
  // Beijing 2026-12-22 00:04:00 => UTC 2026-12-21 16:04:00 (must skip)
  let nowMs = Date.parse('2026-12-21T16:04:00.000Z')
  const yesterdayBaseMs = Date.parse('2026-12-21T06:00:00.000Z') // Beijing 2026-12-21 14:00
  const sentTexts: string[] = []
  let historyCalls = 0
  let scheduledHistoryCalls = 0
  let analyzerCalls = 0
  let renderCalls = 0
  const makeHistory = (baseMs: number) => Array.from({ length: 16 }, (_, idx) => ({
    user_id: 200 + (idx % 3),
    sender: { nickname: `群友${idx % 3}` },
    raw_message: `聊了第 ${idx} 个技术问题`,
    time: Math.floor((baseMs + idx * 60_000) / 1000)
  }))
  const okAnalyzer = {
    model: () => 'report-model',
    adapter: {
      async complete (): Promise<ModelTurn> {
        analyzerCalls += 1
        return {
          text: JSON.stringify({
            summary: '全天围绕技术问题展开讨论。',
            topics: [{ title: '技术话题', summary: '热烈交流' }],
            quotes: [],
            titles: []
          }),
          toolCalls: [],
          finishReason: 'stop'
        }
      }
    }
  }
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const createService = () => new GroupReportService({
    redis,
    cacheDir,
    config: () => ({ groupReportEnabled: true, groupReportWhitelistGroups: ['90001'] }),
    now: () => nowMs,
    cooldownMs: 60_000,
    enableScheduler: false,
    analyzer: okAnalyzer,
    renderImage: async () => {
      renderCalls += 1
      return fakePng
    },
    loadHistory: async (_ev, targetDay) => {
      historyCalls += 1
      return makeHistory(targetDay === '2026-12-21' ? yesterdayBaseMs : nowMs)
    },
    loadScheduledTarget: async (groupId, targetDay, opts) => {
      if (opts?.skipHistory !== true) scheduledHistoryCalls += 1
      return {
        groupName: `群${groupId}`,
        history: opts?.skipHistory === true ? [] : makeHistory(targetDay === '2026-12-21' ? yesterdayBaseMs : nowMs),
        sendImage: async () => { throw new Error('no browser') },
        sendText: async text => { sentTexts.push(text) }
      }
    }
  })

  const service = createService()
  try {
    assert.equal(await service.isGroupEnabled('90001'), true)
    assert.equal(await service.isGroupEnabled('90002'), false)

    // 00:04 must NOT trigger scheduled push
    assert.equal(await service.runScheduledIfDue(), 0)
    assert.equal(sentTexts.length, 0)

    // 00:05 triggers once for yesterday (2026-12-21) and persists finalized cache
    nowMs = Date.parse('2026-12-21T16:05:00.000Z')
    assert.equal(await service.runScheduledIfDue(), 1)
    assert.equal(sentTexts.length, 1)
    assert.match(sentTexts[0] ?? '', /2026-12-21/)
    assert.equal(scheduledHistoryCalls, 1)
    assert.equal(analyzerCalls, 1)
    assert.equal(renderCalls, 1)
    assert.equal(await service.runScheduledIfDue(), 0)
    assert.ok(existsSync(path.join(cacheDir, '90001', '2026-12-21.json')))
    assert.ok(existsSync(path.join(cacheDir, '90001', '2026-12-21.png')))

    // Reconstruct service on same cacheDir: member asking for yesterday hits finalized cache directly
    const restarted = createService()
    const controller = createYunzaiReportController(restarted)
    try {
      const memberImages: Buffer[] = []
      await controller.handle({
        event: { isGroup: true, group_id: '90001', user_id: '301', sender: { role: 'member' } },
        text: '#群聊日报 昨天',
        replyText: async () => undefined,
        replyImage: async buf => { memberImages.push(buf) }
      })
      assert.equal(memberImages.length, 1)
      assert.deepEqual(memberImages[0], fakePng)
      assert.equal(historyCalls, 0)
      assert.equal(analyzerCalls, 1)
      assert.equal(renderCalls, 1)

      // Replay anti-spam cooldown is <= 5s, not 60s
      const replayCooldown: string[] = []
      await controller.handle({
        event: { isGroup: true, group_id: '90001', user_id: '302', sender: { role: 'member' } },
        text: '#群聊日报 昨天',
        replyText: async text => { replayCooldown.push(text) },
        replyImage: async () => undefined
      })
      assert.match(replayCooldown[0] ?? '', /冷却中/)

      // After 6s another member replays from cache without regeneration
      nowMs += 6_000
      const memberImages2: Buffer[] = []
      await controller.handle({
        event: { isGroup: true, group_id: '90001', user_id: '302', sender: { role: 'member' } },
        text: '#群聊日报 昨天',
        replyText: async () => undefined,
        replyImage: async buf => { memberImages2.push(buf) }
      })
      assert.equal(memberImages2.length, 1)
      assert.equal(historyCalls, 0)
      assert.equal(analyzerCalls, 1)
      assert.equal(renderCalls, 1)

      // Non-master cannot force refresh
      const refreshDenied: string[] = []
      await controller.handle({
        event: { isGroup: true, group_id: '90001', user_id: '301', sender: { role: 'member' } },
        text: '#群聊日报 昨天 刷新',
        replyText: async text => { refreshDenied.push(text) },
        replyImage: async () => undefined
      })
      assert.match(refreshDenied[0] ?? '', /仅机器人主人/)

      // Master can force refresh finalized cache
      const refreshed: Buffer[] = []
      await controller.handle({
        event: { isGroup: true, group_id: '90001', user_id: '100', isMaster: true, sender: { role: 'owner' } },
        text: '#群聊日报 昨天 刷新',
        replyText: async () => undefined,
        replyImage: async buf => { refreshed.push(buf) }
      })
      assert.equal(refreshed.length, 1)
      assert.equal(historyCalls, 1)
      assert.equal(analyzerCalls, 2)
      assert.equal(renderCalls, 2)

      // Future date rejected
      const futureReplies: string[] = []
      await controller.handle({
        event: { isGroup: true, group_id: '90001', user_id: '100', isMaster: true, sender: { role: 'owner' } },
        text: '#群聊日报 2026-12-23',
        replyText: async text => { futureReplies.push(text) },
        replyImage: async () => undefined
      })
      assert.match(futureReplies[0] ?? '', /尚未到来/)

      // Non-master blocked for today (unfinished day)
      const todayDenied: string[] = []
      await controller.handle({
        event: { isGroup: true, group_id: '90001', user_id: '301', sender: { role: 'member' } },
        text: '#群聊日报',
        replyText: async text => { todayDenied.push(text) },
        replyImage: async () => undefined
      })
      assert.match(todayDenied[0] ?? '', /仅限机器人主人/)

      // Master succeeds for today after generation cooldown and does NOT write finalized cache for today
      nowMs += 61_000
      const todayImages: Buffer[] = []
      await controller.handle({
        event: { isGroup: true, group_id: '90001', user_id: '100', isMaster: true, sender: { role: 'owner' } },
        text: '#群聊日报 今天',
        replyText: async () => undefined,
        replyImage: async buf => { todayImages.push(buf) }
      })
      assert.equal(todayImages.length, 1)
      assert.equal(existsSync(path.join(cacheDir, '90001', '2026-12-22.json')), false)

      // Second master call for today inside 60s hits cooldown
      const cooldownReplies: string[] = []
      await controller.handle({
        event: { isGroup: true, group_id: '90001', user_id: '100', isMaster: true, sender: { role: 'owner' } },
        text: '#群聊日报 今天',
        replyText: async text => { cooldownReplies.push(text) },
        replyImage: async () => undefined
      })
      assert.match(cooldownReplies[0] ?? '', /冷却中/)

      // Toggle guard still enforces admin/owner/master
      const memberReplies: string[] = []
      await controller.handle({
        event: { isGroup: true, group_id: '90001', user_id: '301', sender: { role: 'member' } },
        text: '#群聊日报 关闭',
        replyText: async t => { memberReplies.push(t) },
        replyImage: async () => undefined
      })
      assert.match(memberReplies[0] ?? '', /仅群管理员/)

      await controller.handle({
        event: { isGroup: true, group_id: '90001', user_id: '302', sender: { role: 'admin' } },
        text: '#群聊日报 关闭',
        replyText: async () => undefined,
        replyImage: async () => undefined
      })
      assert.equal(await restarted.isGroupEnabled('90001'), false)
    } finally {
      restarted.close()
    }
  } finally {
    service.close()
  }
})

test('GroupReportService skips caching empty or failed AI fallback reports and prunes expired or oversized cache entries', async t => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'groupmate-report-prune-'))
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
  const redis = new MemoryRedis()
  const nowMs = Date.parse('2026-12-21T16:10:00.000Z') // Beijing 2026-12-22 00:10
  const yMs = Date.parse('2026-12-21T06:00:00.000Z')

  const service = new GroupReportService({
    redis,
    cacheDir,
    config: () => ({ groupReportEnabled: true }),
    now: () => nowMs,
    cooldownMs: 0,
    enableScheduler: false,
    analyzer: {
      model: () => 'report-model',
      adapter: { async complete () { throw new Error('temporary outage') } }
    },
    loadHistory: async (_ev, targetDay) => targetDay === '2026-12-20'
      ? []
      : Array.from({ length: 10 }, (_, idx) => ({
          user_id: 200 + (idx % 2),
          sender: { nickname: `U${idx % 2}` },
          raw_message: `msg-${idx}`,
          time: Math.floor((yMs + idx * 60_000) / 1000)
        }))
  })
  try {
    await service.runManual({ event: {}, groupId: '90001', groupName: 'G1', targetDay: '2026-12-20' })
    await service.runManual({ event: {}, groupId: '90001', groupName: 'G1', targetDay: '2026-12-21' })
    assert.equal(existsSync(path.join(cacheDir, '90001', '2026-12-20.json')), false)
    assert.equal(existsSync(path.join(cacheDir, '90001', '2026-12-21.json')), false)
  } finally {
    service.close()
  }

  const cache = createGroupReportCache(cacheDir, { maxAgeDays: 30, maxTotalBytes: 2_048, cleanupIntervalMs: 0 })
  const makeReport = (day: string, size: number) => ({
    stats: computeGroupReportStats(day, []),
    analysis: null,
    html: '',
    text: `report-${day}`,
    image: Buffer.alloc(size, 1)
  })
  cache.write('90001', '2026-11-01', 'G1', makeReport('2026-11-01', 200), nowMs)
  assert.equal(cache.read('90001', '2026-11-01'), null) // expired >30 days

  cache.write('90001', '2026-12-18', 'G1', makeReport('2026-12-18', 1_200), nowMs)
  const oldTime = new Date(nowMs - 10_000)
  utimesSync(path.join(cacheDir, '90001', '2026-12-18.json'), oldTime, oldTime)
  utimesSync(path.join(cacheDir, '90001', '2026-12-18.png'), oldTime, oldTime)
  cache.write('90001', '2026-12-19', 'G1', makeReport('2026-12-19', 1_200), nowMs)
  // Byte cap (2048) prunes older 2026-12-18 entry while preserving newest 2026-12-19
  assert.equal(cache.read('90001', '2026-12-18'), null)
  assert.equal(cache.read('90001', '2026-12-19')?.text, 'report-2026-12-19')
})

test('fetchFullDayGroupHistory pulls >200 messages past midnight without cap and falls back to undefined cursor', async () => {
  const { fetchFullDayGroupHistory } = await import('../../src/runtime/report/group-report-history.js')
  // Target day: Beijing 2026-12-21 (UTC 2026-12-20T16:00:00Z .. 2026-12-21T16:00:00Z)
  const dayStart = Date.parse('2026-12-20T16:00:00.000Z')
  const totalDay = 320
  const allMsgs = Array.from({ length: totalDay + 40 }, (_, i) => ({
    message_id: 10_000 + i,
    message_seq: 5_000 + i,
    user_id: 200 + (i % 4),
    sender: { nickname: `U${i % 4}` },
    raw_message: `msg-${i}`,
    time: Math.floor((dayStart - 20 * 60_000 + i * 3 * 60_000) / 1_000)
  }))

  const cursors: Array<string | number | undefined> = []
  const pulled = await fetchFullDayGroupHistory({
    targetDay: '2026-12-21',
    pageSize: 100,
    getChatHistory: async (cursor, count) => {
      cursors.push(cursor)
      if (cursor === 0) return [] // force undefined fallback
      if (cursor === undefined) return allMsgs.slice(-count)
      const num = Number(cursor)
      const idx = allMsgs.findIndex(m => m.message_seq === num)
      if (idx <= 0) return []
      return allMsgs.slice(Math.max(0, idx - count), idx)
    }
  })
  assert.equal(cursors[0], 0)
  assert.equal(cursors[1], undefined)
  assert.ok(pulled.length > 250)
})

test('host-composition awaits async botPicker.pick and pickGroup, and GroupReportService emits redacted schedule diagnostics', async () => {
  const { readFileSync } = await import('node:fs')
  const compSource = readFileSync(path.join(process.cwd(), 'src/runtime/host/host-composition.ts'), 'utf8')
  const scheduledStart = compSource.indexOf('loadScheduledTarget:')
  assert.ok(scheduledStart >= 0)
  const scheduledBlock = compSource.slice(scheduledStart, scheduledStart + 2_000)
  assert.match(scheduledBlock, /await botPicker\.pick\(/)
  assert.match(scheduledBlock, /await bot\.pickGroup\(/)

  const redis = new MemoryRedis()
  const nowMs = Date.parse('2026-12-21T16:05:00.000Z') // Beijing 2026-12-22 00:05
  const yMs = Date.parse('2026-12-21T06:00:00.000Z')
  const diagnostics: Array<Readonly<Record<string, unknown>>> = []
  const service = new GroupReportService({
    redis,
    config: () => ({ groupReportEnabled: true, groupReportWhitelistGroups: ['90001', '90002'] }),
    now: () => nowMs,
    enableScheduler: false,
    onDiagnostic: entry => diagnostics.push(entry),
    loadScheduledTarget: async groupId => {
      if (groupId === '90002') return null
      return {
        groupName: `Group-${groupId}`,
        history: Array.from({ length: 16 }, (_, idx) => ({
          user_id: 200 + (idx % 2),
          sender: { nickname: `U${idx % 2}` },
          raw_message: `secret-chat-${idx}`,
          time: Math.floor((yMs + idx * 60_000) / 1000)
        })),
        sendImage: async () => undefined,
        sendText: async () => undefined
      }
    }
  })
  try {
    assert.equal(await service.runScheduledIfDue(), 1)
    assert.deepEqual(diagnostics, [
      { action: 'scheduled_sent', targetDay: '2026-12-21', fromCache: false, totalMessages: 16, hasImage: false, hasAnalysis: false },
      { action: 'scheduled_no_target', targetDay: '2026-12-21', fromCache: false }
    ])
    const serialized = JSON.stringify(diagnostics)
    assert.ok(!serialized.includes('90001') && !serialized.includes('90002') && !serialized.includes('secret-chat'))
  } finally {
    service.close()
  }
})

test('scheduled report below MIN_SCHEDULED_MESSAGES skips AI, Chromium render, and final cache persistence', async t => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'groupmate-report-below-min-'))
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
  const redis = new MemoryRedis()
  const nowMs = Date.parse('2026-12-21T16:05:00.000Z') // Beijing 2026-12-22 00:05
  const yMs = Date.parse('2026-12-21T06:00:00.000Z')
  const diagnostics: Array<Readonly<Record<string, unknown>>> = []
  let analyzerCalls = 0
  let renderCalls = 0

  const service = new GroupReportService({
    redis,
    cacheDir,
    config: () => ({ groupReportEnabled: true, groupReportWhitelistGroups: ['90001'] }),
    now: () => nowMs,
    cooldownMs: 0,
    enableScheduler: false,
    onDiagnostic: entry => diagnostics.push(entry),
    analyzer: {
      model: () => 'report-model',
      adapter: {
        async complete (): Promise<ModelTurn> {
          analyzerCalls += 1
          return {
            text: JSON.stringify({ summary: 'ok', topics: [], quotes: [], titles: [] }),
            toolCalls: [],
            finishReason: 'stop'
          }
        }
      }
    },
    renderImage: async () => {
      renderCalls += 1
      return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    },
    loadScheduledTarget: async () => ({
      groupName: 'G1',
      history: Array.from({ length: 4 }, (_, idx) => ({
        user_id: 200 + (idx % 2),
        sender: { nickname: `U${idx % 2}` },
        raw_message: `short-${idx}`,
        time: Math.floor((yMs + idx * 60_000) / 1000)
      })),
      sendImage: async () => undefined,
      sendText: async () => undefined
    }),
    cognitionStore: {
      listGroupsWithBuffer: () => [],
      takeBufferedMessages: (groupId: string) => groupId === '90002'
        ? Array.from({ length: 10 }, (_, idx) => ({
            id: idx + 1,
            groupId: '90002',
            userId: String(300 + (idx % 2)),
            speakerName: `U${idx % 2}`,
            text: `buffer-only-${idx}`,
            observedAtMs: yMs + idx * 60_000
          }))
        : []
    },
    loadHistory: async () => []
  })
  try {
    assert.equal(await service.runScheduledIfDue(), 0)
    assert.equal(analyzerCalls, 0)
    assert.equal(renderCalls, 0)
    assert.equal(existsSync(path.join(cacheDir, '90001', '2026-12-21.json')), false)
    assert.equal(existsSync(path.join(cacheDir, '90001', '2026-12-21.png')), false)
    assert.deepEqual(diagnostics, [
      { action: 'scheduled_below_min', targetDay: '2026-12-21', fromCache: false, totalMessages: 4 }
    ])

    // Manual report with history=[] + 10 buffered messages still returns report but does NOT persist final cache
    const res = await service.runManual({
      event: {},
      groupId: '90002',
      groupName: 'G2',
      targetDay: '2026-12-21'
    })
    assert.equal(res.kind, 'ok')
    if (res.kind === 'ok') {
      assert.equal(res.report.stats.totalMessages, 10)
      assert.equal(res.fromCache, false)
    }
    assert.equal(existsSync(path.join(cacheDir, '90002', '2026-12-21.json')), false)
    assert.equal(existsSync(path.join(cacheDir, '90002', '2026-12-21.png')), false)
  } finally {
    service.close()
  }
})

test('GroupReportService strips nested QQ JSON cards, ignores polluted buffer fragments, filters filler stopwords, and rejects schemaVersion 2 caches', async t => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'groupmate-report-json-'))
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
  const yMs = Date.parse('2026-12-21T06:00:00.000Z')
  const rawJsonCq = '[CQ:json,data={"app":"com.tencent.miniapp_01","ver":"1.0","prompt":"[QQ小程序]分享","config":{"autosize":1,"ctime":123,"forward":1,"height":100,"token":"abc","type":"normal","width":200}}]'

  // 1. Structured non-text json segment must not fall through to raw_message
  const history = [
    { user_id: 101, sender: { nickname: '甲' }, message: [{ type: 'json', data: { data: '{"app":"x"}' } }], raw_message: rawJsonCq, time: Math.floor(yMs / 1000) },
    { user_id: 102, sender: { nickname: '乙' }, message: [], raw_message: rawJsonCq, time: Math.floor((yMs + 1000) / 1000) },
    { user_id: 101, sender: { nickname: '甲' }, raw_message: '今天食堂饭菜真不错', time: Math.floor((yMs + 2000) / 1000) },
    { user_id: 102, sender: { nickname: '乙' }, raw_message: '今天食堂饭菜确实不错，都是热的', time: Math.floor((yMs + 3000) / 1000) },
    { user_id: 101, sender: { nickname: '甲' }, raw_message: '都是热的挺好吃', time: Math.floor((yMs + 4000) / 1000) }
  ]
  const service = new GroupReportService({
    redis: new MemoryRedis(),
    cacheDir,
    config: () => ({ groupReportEnabled: true }),
    now: () => Date.parse('2026-12-21T16:10:00.000Z'),
    cooldownMs: 0,
    enableScheduler: false,
    renderImage: async () => null
  })
  const generated = await service.generateReport({ groupId: '90002', groupName: '测试群', targetDay: '2026-12-21', history })
  assert.ok(generated !== null)
  const kwList = generated.stats.topKeywords.map(k => k.word)
  for (const polluted of ['prompt', 'autosize', 'forward', 'config', 'height', 'normal', 'token', 'width', 'type', 'ver', 'ctime', '都是']) {
    assert.equal(kwList.includes(polluted), false, `unexpected keyword leaked: ${polluted}`)
  }
  assert.equal(generated.stats.totalMessages, 3)

  // 2. Retroactive dirty buffer fragments are skipped by extractReportKeywords
  const dirtyStats = computeGroupReportStats('2026-12-21', [
    { userId: '1', speakerName: '甲', text: '分享","config":{"autosize":1,"ctime":123,"forward":1,"token":"abc","width":200}}', timestampMs: yMs },
    { userId: '2', speakerName: '乙', text: '分享","config":{"autosize":1,"ctime":123,"forward":1,"token":"abc","width":200}}', timestampMs: yMs + 1000 },
    { userId: '1', speakerName: '甲', text: '晚上打 羽毛球', timestampMs: yMs + 2000 },
    { userId: '2', speakerName: '乙', text: '我也打 羽毛球', timestampMs: yMs + 3000 }
  ])
  const dirtyKw = dirtyStats.topKeywords.map(k => k.word)
  assert.equal(dirtyKw.includes('autosize'), false)
  assert.equal(dirtyKw.includes('config'), false)
  assert.ok(dirtyKw.includes('羽毛球'))

  // 3. schemaVersion 2 cache is rejected in favor of schemaVersion 3
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const legacyDir = path.join(cacheDir, '90003')
  mkdirSync(legacyDir, { recursive: true })
  writeFileSync(path.join(legacyDir, '2026-12-21.json'), JSON.stringify({
    schemaVersion: 2,
    groupId: '90003',
    groupName: 'test',
    day: '2026-12-21',
    createdAtMs: yMs,
    stats: dirtyStats,
    analysis: null,
    text: 'old-v2',
    hasImage: false
  }))
  assert.equal(createGroupReportCache(cacheDir).read('90003', '2026-12-21'), null)
})

test('GroupReportService resolves empty card fallback, upgrades 群友 placeholders, backfills cognition display names, and rejects schemaVersion 1 caches', async t => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'groupmate-report-names-'))
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
  const redis = new MemoryRedis()
  const nowMs = Date.parse('2026-12-21T16:10:00.000Z') // Beijing 2026-12-22 00:10
  const yMs = Date.parse('2026-12-21T06:00:00.000Z')
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  // Empty card falls back to nickname; placeholder "群友" never overwrites a real name.
  const deduped = dedupeReportMessages([
    { userId: '101', speakerName: '群友', text: '第一句', timestampMs: yMs },
    { userId: '101', speakerName: '小明', text: '第二句', timestampMs: yMs + 1_000 },
    { userId: '101', speakerName: '群友', text: '第三句', timestampMs: yMs + 2_000 },
    { userId: '102', speakerName: '群友', text: '回填测试', timestampMs: yMs + 3_000 }
  ])
  const stats = computeGroupReportStats('2026-12-21', deduped)
  assert.equal(stats.topSpeakers.find(s => s.userId === '101')?.name, '小明')

  // Write a legacy schemaVersion 1 cache entry and verify cache.read() ignores it.
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const legacyDir = path.join(cacheDir, '90001')
  mkdirSync(legacyDir, { recursive: true })
  writeFileSync(path.join(legacyDir, '2026-12-21.json'), JSON.stringify({
    schemaVersion: 1,
    groupId: '90001',
    targetDay: '2026-12-21',
    groupName: '群90001',
    stats,
    analysis: null,
    html: '',
    text: 'old-v1',
    generatedAtMs: nowMs
  }))
  writeFileSync(path.join(legacyDir, '2026-12-21.png'), fakePng)
  const cache = createGroupReportCache(cacheDir)
  assert.equal(cache.read('90001', '2026-12-21'), null)

  let loadHistoryCalls = 0
  let releaseHistory: (() => void) | undefined
  const historyGate = new Promise<void>(resolve => { releaseHistory = resolve })
  const service = new GroupReportService({
    redis,
    cacheDir,
    config: () => ({ groupReportEnabled: true }),
    now: () => nowMs,
    cooldownMs: 0,
    enableScheduler: false,
    cognitionStore: {
      listGroupsWithBuffer: () => [],
      takeBufferedMessages: () => [],
      listMemberDisplayNames: () => new Map([['102', '阿华']])
    },
    renderImage: async () => fakePng,
    loadHistory: async () => {
      loadHistoryCalls += 1
      if (loadHistoryCalls === 1) await historyGate
      return [
        // card is "" (empty string) -> must fall through to nickname "小红"
        { user_id: 101, sender: { card: '', nickname: '小红' }, raw_message: '你好呀', time: Math.floor(yMs / 1000) },
        // no card/nickname -> backfilled from cognitionStore as "阿华"
        { user_id: 102, sender: { card: '', nickname: '' }, raw_message: '晚上好', time: Math.floor((yMs + 1_000) / 1000) },
        // timeless record -> excluded
        { user_id: 103, sender: { card: '幽灵' }, raw_message: '无时间戳', time: 0 }
      ]
    }
  })
  try {
    const firstPromise = service.runManual({ event: {}, groupId: '90001', groupName: '实测群', targetDay: '2026-12-21' })
    const secondRes = await service.runManual({ event: {}, groupId: '90001', groupName: '实测群', targetDay: '2026-12-21' })
    assert.equal(secondRes.kind, 'busy')
    releaseHistory?.()
    const firstRes = await firstPromise
    assert.equal(firstRes.kind, 'ok')
    if (firstRes.kind === 'ok') {
      assert.equal(firstRes.report.stats.totalMessages, 2)
      assert.equal(firstRes.report.stats.topSpeakers.find(s => s.userId === '101')?.name, '小红')
      assert.equal(firstRes.report.stats.topSpeakers.find(s => s.userId === '102')?.name, '阿华')
    }
    assert.equal(loadHistoryCalls, 1)

    // Controller resolves group_name / info.group_name / bot.gl.get(gid).group_name and fails closed on admin check
    const controller = createYunzaiReportController(service)
    const deniedReplies: string[] = []
    await controller.handle({
      event: {
        isGroup: true,
        group_id: '90001',
        user_id: '301',
        sender: { role: 'member' },
        group: { getMemberMap: async () => { throw new Error('lookup failed') } }
      },
      text: '#群聊日报 关闭',
      replyText: async text => { deniedReplies.push(text) },
      replyImage: async () => undefined
    })
    assert.match(deniedReplies[0] ?? '', /仅群管理员/)
    assert.equal(await service.isGroupEnabled('90001'), true)

    let capturedName = ''
    const nameService = new GroupReportService({
      redis,
      cacheDir,
      config: () => ({ groupReportEnabled: true }),
      now: () => nowMs,
      cooldownMs: 0,
      enableScheduler: false,
      loadHistory: async () => [
        { user_id: 101, sender: { nickname: '小红' }, raw_message: 'hi', time: Math.floor(yMs / 1000) }
      ],
      renderImage: async html => {
        capturedName = html
        return fakePng
      }
    })
    try {
      const nameController = createYunzaiReportController(nameService)
      await nameController.handle({
        event: {
          isGroup: true,
          group_id: '90009',
          user_id: '100',
          isMaster: true,
          bot: { gl: new Map([[90009, { group_name: 'GL真实群名' }]]) }
        },
        text: '#群聊日报 昨天',
        replyText: async () => undefined,
        replyImage: async () => undefined
      })
      assert.match(capturedName, /GL真实群名/)
    } finally {
      nameService.close()
    }
  } finally {
    service.close()
  }
})

test('analyzeGroupReport forbids u1/u2 aliases in prompt, restores aliases in narrative fields without duplicating names, and rejects schemaVersion 3 caches', async t => {
  const baseMs = Date.parse('2026-12-30T08:00:00.000Z')
  const names = ['Alice', 'Bob', 'User3', 'User4', 'User5', 'User6', 'User7', 'User8', 'User9', 'Zoe']
  const msgs = names.map((speakerName, idx) => ({
    userId: String(200 + idx),
    speakerName,
    text: `讨论主题第 ${idx + 1} 条消息`,
    timestampMs: baseMs + idx * 1_000
  }))

  let capturedSystemPrompt = ''
  const analysis = await analyzeGroupReport(msgs, {
    model: () => 'fixture-model',
    adapter: {
      complete: async (request: { messages: readonly { content?: unknown }[] }) => {
        capturedSystemPrompt = String(request.messages[0]?.content ?? '')
        return {
          text: JSON.stringify({
            summary: 'Alice(u1) 和 Alice（u1）聊起工具，u1、u2 以及 u10 参与了讨论；保留 u99、cpu1 与 U2 不误伤。',
            topics: [
              { title: 'u1与u10的工具推荐', summary: 'Bob（u2）回应了 u1，还提到 u99 和 cpu1。' }
            ],
            quotes: [
              { alias: 'u1', quote: '原话里保留 u1 和 U2 不改写' }
            ],
            titles: [
              { alias: 'u10', title: 'u10先锋', reason: 'Alice(u1) 称赞 u10 和 u2 的 cpu1 对比' }
            ]
          }),
          finishReason: 'stop',
          toolCalls: []
        }
      }
    } as never
  })

  assert.match(capturedSystemPrompt, /仅用于 JSON 的 quotes\.alias 和 titles\.alias/)
  assert.match(capturedSystemPrompt, /严禁输出 u1、u2 等内部代号/)
  assert.ok(analysis)
  assert.equal(
    analysis.summary,
    'Alice 和 Alice聊起工具，Alice、Bob 以及 Zoe 参与了讨论；保留 u99、cpu1 与 U2 不误伤。'
  )
  assert.equal(analysis.topics[0]?.title, 'Alice与Zoe的工具推荐')
  assert.equal(analysis.topics[0]?.summary, 'Bob回应了 Alice，还提到 u99 和 cpu1。')
  assert.equal(analysis.quotes[0]?.speaker, 'Alice')
  assert.equal(analysis.quotes[0]?.quote, '原话里保留 u1 和 U2 不改写')
  assert.equal(analysis.titles[0]?.name, 'Zoe')
  assert.equal(analysis.titles[0]?.title, 'Zoe先锋')
  assert.equal(analysis.titles[0]?.reason, 'Alice 称赞 Zoe 和 Bob 的 cpu1 对比')

  const cacheDir = mkdtempSync(path.join(tmpdir(), 'groupmate-report-v3-'))
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const legacyDir = path.join(cacheDir, '90010')
  mkdirSync(legacyDir, { recursive: true })
  const stats = computeGroupReportStats('2026-12-30', dedupeReportMessages(msgs))
  writeFileSync(path.join(legacyDir, '2026-12-30.json'), JSON.stringify({
    schemaVersion: 3,
    groupId: '90010',
    groupName: 'test',
    day: '2026-12-30',
    createdAtMs: baseMs,
    stats,
    analysis,
    text: 'old-v3',
    hasImage: false
  }))
  assert.equal(createGroupReportCache(cacheDir).read('90010', '2026-12-30'), null)
})

test('extractPlainChatText and GroupReport stats normalize QQ red packets to [QQ红包], drop non-red-packet fallbacks, and use Intl.Segmenter compounds', async t => {
  const {
    QQ_RED_PACKET_PLACEHOLDER,
    extractPlainChatText,
    isQqClientFallbackText,
    isQqRedPacketFallbackText,
    normalizeQqClientFallbackText,
    sanitizeGroupHistoryRawText
  } = await import('../../src/runtime/common-text-helpers.js')
  const { extractReportKeywords } = await import('../../src/runtime/report/group-report-stats.js')
  const yMs = Date.parse('2027-01-01T06:00:00.000Z') // Beijing 14:00
  const midnightMs = Date.parse('2026-12-31T16:01:00.000Z') // Beijing 2027-01-01 00:01

  for (const redPacketRaw of [
    '[QQ红包]请使用新版手机QQ查收红包。',
    '&#91;QQ红包&#93;请使用新版手机QQ查收红包。',
    '[QQ红包]你收到一个专属红包，请在新版手机QQ查看。',
    '&#91;QQ红包&#93;你收到一个语音口令红包，请在新版手机QQ查看。',
    '你的QQ暂不支持查看[红包]',
    '[QQ红包]'
  ]) {
    assert.equal(isQqRedPacketFallbackText(redPacketRaw), true, redPacketRaw)
    assert.equal(isQqClientFallbackText(redPacketRaw), true, redPacketRaw)
    assert.equal(normalizeQqClientFallbackText(redPacketRaw), QQ_RED_PACKET_PLACEHOLDER, redPacketRaw)
  }

  for (const genericFallback of [
    '当前版本暂不支持查看',
    '请升级新版QQ查看该消息',
    '你的QQ暂不支持查看此消息'
  ]) {
    assert.equal(isQqRedPacketFallbackText(genericFallback), false, genericFallback)
    assert.equal(isQqClientFallbackText(genericFallback), true, genericFallback)
    assert.equal(normalizeQqClientFallbackText(genericFallback), '', genericFallback)
  }

  for (const normalText of [
    '今天发了好多红包大家新年快乐',
    '我手机QQ更新到新版了',
    '[QQ红包] 刚才手慢没抢到',
    '[有新文件]'
  ]) {
    assert.equal(isQqRedPacketFallbackText(normalText), false, normalText)
    assert.equal(isQqClientFallbackText(normalText), false, normalText)
    assert.equal(normalizeQqClientFallbackText(normalText), null, normalText)
  }

  assert.equal(extractPlainChatText({ message: [{ type: 'text', text: '[QQ红包]请使用新版手机QQ查收红包。' }] }), '[QQ红包]')
  assert.equal(extractPlainChatText({ raw_message: '&#91;QQ红包&#93;请使用新版手机QQ查收红包。' }), '[QQ红包]')
  assert.equal(extractPlainChatText({ raw_message: '&#91;QQ红包&#93;你收到一个语音口令红包，请在新版手机QQ查看。' }), '[QQ红包]')
  assert.equal(extractPlainChatText({ message: [{ type: 'wallet', data: { title: '新年快乐' } }] }), '[QQ红包]')
  assert.equal(extractPlainChatText({ message: [{ type: 'redbag', data: {} }] }), '[QQ红包]')
  assert.equal(extractPlainChatText({ raw_message: '[CQ:redbag,title=新年快乐]' }), '[QQ红包]')
  assert.equal(extractPlainChatText({ raw_message: '[CQ:wallet,data=abc]' }), '[QQ红包]')
  assert.equal(extractPlainChatText({ msg: '你的QQ暂不支持查看此消息' }), '')
  assert.equal(extractPlainChatText({ msg: '今天抢到红包真开心' }), '今天抢到红包真开心')
  assert.equal(extractPlainChatText({ msg: '[QQ红包] 刚才手慢没抢到' }), '[QQ红包] 刚才手慢没抢到')

  assert.equal(sanitizeGroupHistoryRawText('&#91;QQ红包&#93;请使用新版手机QQ查收红包。'), '[QQ红包]')
  assert.equal(sanitizeGroupHistoryRawText('&#91;QQ红包&#93;你收到一个语音口令红包，请在新版手机QQ查看。'), '[QQ红包]')
  assert.equal(sanitizeGroupHistoryRawText('[CQ:redbag,title=新年快乐]'), '[QQ红包]')
  assert.equal(sanitizeGroupHistoryRawText('[CQ:wallet,data=abc]'), '[QQ红包]')
  assert.equal(sanitizeGroupHistoryRawText('今天抢到红包真开心'), '今天抢到红包真开心')

  const deduped = dedupeReportMessages([
    // Raw boilerplate buffer row + normalized history row within 10s bucket deduplicate into 1 red packet
    { userId: '9', speakerName: '夜猫', text: '[QQ红包]你收到一个专属红包，请在新版手机QQ查看。', timestampMs: midnightMs },
    { userId: '9', speakerName: '夜猫', text: '[QQ红包]', timestampMs: midnightMs + 2_000 },
    // Non-red-packet unsupported fallback is still dropped
    { userId: '10', speakerName: '旧版', text: '你的QQ暂不支持查看此消息', timestampMs: yMs },
    { userId: '1', speakerName: '[有新文件]', text: '[QQ红包]请使用新版手机QQ查收红包。', timestampMs: yMs },
    { userId: '2', speakerName: '乙', text: '&#91;QQ红包&#93;请使用新版手机QQ查收红包。', timestampMs: yMs + 1_000 },
    { userId: '1', speakerName: '[有新文件]', text: '新年快乐！蛋挞真好吃，去光谷买蛋挞', timestampMs: yMs + 2_000 },
    { userId: '2', speakerName: '乙', text: '新年快乐！光谷那家蛋挞确实不错，顺便聊 C++ 和 TypeScript', timestampMs: yMs + 3_000 },
    { userId: '3', speakerName: '丙', text: '这群没救了，戴森球计划和国产大模型配 TypeScript 与 C++', timestampMs: yMs + 4_000 },
    { userId: '4', speakerName: '丁', text: '戴森球和装机，今年装机好贵', timestampMs: yMs + 5_000 },
    { userId: '5', speakerName: '戊', text: '我也打算装机玩戴森球', timestampMs: yMs + 6_000 },
    { userId: '1', speakerName: '[有新文件]', text: '今天抢到红包了', timestampMs: yMs + 7_000 },
    { userId: '2', speakerName: '乙', text: '我也抢到红包啦', timestampMs: yMs + 8_000 }
  ])
  assert.equal(deduped.length, 10)
  assert.equal(deduped.filter(m => m.text === '[QQ红包]').length, 3)
  assert.equal(deduped.find(m => m.userId === '1')?.speakerName, '[有新文件]')

  const stats = computeGroupReportStats('2027-01-01', deduped)
  assert.equal(stats.totalMessages, 10)
  assert.equal(stats.activeUsers, 6) // includes red-packet-only sender userId=9
  assert.equal(stats.nightOwlCount, 1) // midnight red packet preserved
  assert.equal(stats.topSpeakers.find(s => s.userId === '9')?.count, 1)
  assert.equal(stats.topSpeakers.find(s => s.userId === '9')?.chars, 0)
  const expectedTextMessages = deduped.filter(m => m.text !== '[QQ红包]')
  const expectedAvgChars = Math.round((expectedTextMessages.reduce((sum, m) => sum + [...m.text].length, 0) / expectedTextMessages.length) * 10) / 10
  assert.equal(stats.avgChars, expectedAvgChars)

  const kw = extractReportKeywords(deduped, 20)
  const kwWords = kw.map(k => k.word)
  for (const expected of ['新年快乐', '蛋挞', '光谷', '装机', '戴森球', 'typescript', 'c++']) {
    assert.ok(kwWords.includes(expected), `expected keyword missing: ${expected} (got ${kwWords.join(', ')})`)
  }
  assert.equal(kw.find(k => k.word === '红包')?.count, 2)
  for (const banned of ['版手', '请使', '使用', '新版', '用新', '查收红包', '专属', '语音', '口令', '年快', '群没', '救了', '产大', '大模']) {
    assert.equal(kwWords.includes(banned), false, `unexpected fragment leaked: ${banned}`)
  }

  const html = buildGroupReportHtml({ groupName: '测试群', stats, analysis: null })
  assert.ok(html.includes('凌晨夜猫子'))
  assert.ok(html.includes('00:00–06:00 消息条数'))
  assert.ok(html.includes('当日发言条数'))
  assert.ok(html.includes('发言去重人数'))
  assert.ok(html.includes('纯文本均值（字/条）'))
  assert.equal(html.includes('凌晨消息（0–6点）'), false)

  // analyzer transcript preserves [QQ红包] while quotes parser rejects [QQ红包]
  let capturedUserPrompt = ''
  const analyzed = await analyzeGroupReport(deduped, {
    model: () => 'fixture-model',
    adapter: {
      async complete (req: ModelRequest): Promise<ModelTurn> {
        capturedUserPrompt = String(req.messages[1]?.content ?? '')
        return {
          text: JSON.stringify({
            summary: '大家新年互发红包并热聊蛋挞和戴森球。',
            topics: [{ title: '新年红包', summary: '群里发了多个红包' }],
            quotes: [
              { alias: 'u1', quote: '[QQ红包]' },
              { alias: 'u2', quote: '新年快乐！' }
            ],
            titles: [{ alias: 'u1', title: '财神爷', reason: '凌晨发了新年红包' }]
          }),
          toolCalls: [],
          finishReason: 'stop'
        }
      }
    }
  })
  assert.ok(capturedUserPrompt.includes('[QQ红包]'))
  assert.ok(analyzed !== null)
  assert.equal(analyzed.quotes.length, 1)
  assert.equal(analyzed.quotes[0]?.quote, '新年快乐！')

  // schemaVersion 6 is rejected and write persists schemaVersion 7
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'groupmate-report-v7-'))
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs')
  const legacyDir = path.join(cacheDir, '90011')
  mkdirSync(legacyDir, { recursive: true })
  writeFileSync(path.join(legacyDir, '2027-01-01.json'), JSON.stringify({
    schemaVersion: 6,
    groupId: '90011',
    groupName: 'test',
    day: '2027-01-01',
    createdAtMs: yMs,
    stats,
    analysis: null,
    text: 'old-v6',
    hasImage: false
  }))
  const cache = createGroupReportCache(cacheDir)
  assert.equal(cache.read('90011', '2027-01-01'), null)
  cache.write('90011', '2027-01-01', 'test', { stats, analysis: null, html: '', text: 'new-v7', image: null }, yMs)
  const stored = JSON.parse(readFileSync(path.join(legacyDir, '2027-01-01.json'), 'utf8')) as { schemaVersion: number }
  assert.equal(stored.schemaVersion, 7)
  assert.equal(cache.read('90011', '2027-01-01')?.text, 'new-v7')
})

test('analyzeGroupReport repairs malformed JSON, retries once on transient failures, skips retry on refusal/402, and emits redacted onFailure', async () => {
  const baseMs = Date.parse('2027-01-01T08:00:00.000Z')
  const msgs = Array.from({ length: 10 }, (_, idx) => ({
    userId: String(200 + (idx % 2)),
    speakerName: idx % 2 === 0 ? '甲' : '乙',
    text: `聊了第 ${idx + 1} 个话题`,
    timestampMs: baseMs + idx * 1_000
  }))

  // 1. JSON repair: prose around fenced JSON + trailing comma + raw newline inside string
  const repaired = await analyzeGroupReport(msgs, {
    model: () => 'fixture-model',
    adapter: {
      async complete (): Promise<ModelTurn> {
        return {
          text: '以下是总结：\n```json\n{"summary":"第一行\n第二行","topics":[{"title":"测试","summary":"说明",},],"quotes":[],"titles":[],}\n```\n希望喜欢',
          toolCalls: [],
          finishReason: 'stop'
        }
      }
    }
  })
  assert.ok(repaired !== null)
  assert.equal(repaired.summary, '第一行 第二行')
  assert.equal(repaired.topics.length, 1)

  // 2. Retry once after invalid_json and emit redacted onFailure for attempt 1
  const failures: Array<{ reason: string; detail: Record<string, unknown> }> = []
  let attempts = 0
  const retried = await analyzeGroupReport(msgs, {
    model: () => 'fixture-model',
    onFailure: (reason, detail) => failures.push({ reason, detail: { ...detail } }),
    adapter: {
      async complete (): Promise<ModelTurn> {
        attempts += 1
        if (attempts === 1) {
          return { text: 'not json at all', toolCalls: [], finishReason: 'stop', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }
        }
        return {
          text: JSON.stringify({ summary: '第二次成功', topics: [], quotes: [], titles: [] }),
          toolCalls: [],
          finishReason: 'stop'
        }
      }
    }
  })
  assert.equal(attempts, 2)
  assert.equal(retried?.summary, '第二次成功')
  assert.equal(failures.length, 1)
  assert.equal(failures[0]?.reason, 'invalid_json')
  assert.equal(failures[0]?.detail.attempt, 1)
  assert.equal(failures[0]?.detail.maxAttempts, 2)
  assert.equal(failures[0]?.detail.inputTokens, 100)
  assert.equal(failures[0]?.detail.outputTokens, 20)

  // 3. Refusal does NOT retry
  let refusalAttempts = 0
  const refusalFailures: string[] = []
  const refused = await analyzeGroupReport(msgs, {
    model: () => 'fixture-model',
    onFailure: reason => refusalFailures.push(reason),
    adapter: {
      async complete (): Promise<ModelTurn> {
        refusalAttempts += 1
        return { text: '', refusal: 'policy', toolCalls: [], finishReason: 'stop' }
      }
    }
  })
  assert.equal(refused, null)
  assert.equal(refusalAttempts, 1)
  assert.deepEqual(refusalFailures, ['refusal'])

  // 4. Non-retryable 402 insufficient_balance does NOT retry
  let billingAttempts = 0
  const billingFailures: string[] = []
  const billing = await analyzeGroupReport(msgs, {
    model: () => 'fixture-model',
    onFailure: reason => billingFailures.push(reason),
    adapter: {
      async complete (): Promise<ModelTurn> {
        billingAttempts += 1
        const err = new Error('quota') as Error & { status: number; code: string }
        err.status = 402
        err.code = 'insufficient_balance'
        throw err
      }
    }
  })
  assert.equal(billing, null)
  assert.equal(billingAttempts, 1)
  assert.deepEqual(billingFailures, ['provider_error'])
})

test('GroupReportService marks below_min per day and consumes .regen-queue.json safely without delivering when deliver=false', async t => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'groupmate-report-regen-'))
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
  const { readFileSync, writeFileSync } = await import('node:fs')
  const redis = new MemoryRedis()
  const nowMs = Date.parse('2027-01-01T16:05:00.000Z') // Beijing 2027-01-02 00:05
  const yMs = Date.parse('2027-01-01T06:00:00.000Z')
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const diagnostics: Array<Readonly<Record<string, unknown>>> = []
  let quietLoads = 0
  let regenTargetAvailable = false
  let deliveredCount = 0

  const service = new GroupReportService({
    redis,
    cacheDir,
    config: () => ({ groupReportEnabled: true, groupReportWhitelistGroups: ['90001'] }),
    now: () => nowMs,
    cooldownMs: 0,
    enableScheduler: false,
    onDiagnostic: entry => diagnostics.push(entry),
    analyzer: {
      model: () => 'report-model',
      adapter: {
        async complete (): Promise<ModelTurn> {
          return {
            text: JSON.stringify({
              summary: '全天讨论氛围轻松。',
              topics: [{ title: '新年问候', summary: '大家互道新年快乐' }],
              quotes: [],
              titles: []
            }),
            toolCalls: [],
            finishReason: 'stop'
          }
        }
      }
    },
    renderImage: async () => fakePng,
    loadScheduledTarget: async groupId => {
      if (groupId === '90001') {
        quietLoads += 1
        return {
          groupName: 'Quiet',
          history: Array.from({ length: 3 }, (_, idx) => ({
            user_id: 100 + idx,
            sender: { nickname: `U${idx}` },
            raw_message: `msg-${idx}`,
            time: Math.floor((yMs + idx * 1_000) / 1_000)
          })),
          sendImage: async () => { deliveredCount += 1 },
          sendText: async () => { deliveredCount += 1 }
        }
      }
      if (!regenTargetAvailable) return null
      return {
        groupName: 'Target',
        history: Array.from({ length: 10 }, (_, idx) => ({
          user_id: 200 + (idx % 2),
          sender: { nickname: `M${idx % 2}` },
          raw_message: `新年快乐 聊了第 ${idx} 条`,
          time: Math.floor((yMs + idx * 60_000) / 1_000)
        })),
        sendImage: async () => { deliveredCount += 1 },
        sendText: async () => { deliveredCount += 1 }
      }
    }
  })
  try {
    // 1. scheduled_below_min persists marker so second poll skips fetch and diagnostic
    assert.equal(await service.runScheduledIfDue(), 0)
    assert.equal(await service.runScheduledIfDue(), 0)
    assert.equal(quietLoads, 1)
    assert.equal(diagnostics.filter(d => d.action === 'scheduled_below_min').length, 1)
    assert.equal(await redis.get('GROUPMATE:REPORT:SENT:90001:2027-01-01'), 'below_min')

    const queuePath = path.join(cacheDir, '.regen-queue.json')

    // 2. Expired queue file is unlinked cleanly
    writeFileSync(queuePath, JSON.stringify({
      createdAtMs: nowMs - 31 * 60_000,
      items: [{ groupId: '90002', targetDay: '2027-01-01', deliver: false }]
    }))
    assert.equal(await service.runPendingRegenerations(), 0)
    assert.equal(existsSync(queuePath), false)

    // 3. no_target defers once, then regenerates & caches v5 when target appears without sending message
    writeFileSync(queuePath, JSON.stringify({
      createdAtMs: nowMs,
      items: [
        { groupId: '90002', targetDay: '2027-01-01', deliver: false },
        { groupId: '90003', targetDay: '2027-01-02', deliver: true } // future day ignored
      ]
    }))
    assert.equal(await service.runPendingRegenerations(), 0)
    assert.equal(existsSync(queuePath), true)
    const deferred = JSON.parse(readFileSync(queuePath, 'utf8')) as { items: Array<{ attempts: number; groupId: string }> }
    assert.equal(deferred.items.length, 1)
    assert.equal(deferred.items[0]?.attempts, 1)

    regenTargetAvailable = true
    assert.equal(await service.runPendingRegenerations(), 1)
    assert.equal(existsSync(queuePath), false)
    assert.equal(deliveredCount, 0)
    const cached = JSON.parse(readFileSync(path.join(cacheDir, '90002', '2027-01-01.json'), 'utf8')) as {
      schemaVersion: number
      hasImage: boolean
      analysis: { summary: string } | null
    }
    assert.equal(cached.schemaVersion, 7)
    assert.equal(cached.hasImage, true)
    assert.equal(cached.analysis?.summary, '全天讨论氛围轻松。')
    assert.ok(existsSync(path.join(cacheDir, '90002', '2027-01-01.png')))
  } finally {
    service.close()
  }
})
