import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ModelRequest, ModelTurn } from '../../src/agent/model/model-adapter.js'
import {
  computeGroupReportStats,
  dedupeReportMessages,
  parseReportTargetDay
} from '../../src/runtime/report/group-report-stats.js'
import { analyzeGroupReport } from '../../src/runtime/report/group-report-analyzer.js'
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
    { userId: '102', speakerName: '小红', text: '我也喜欢 TypeScript 和装机', timestampMs: base + 60_000 },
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

test('GroupReportService handles per-group toggle, admin guard, cooldown, and idempotent 23:55 schedule', async () => {
  const redis = new MemoryRedis()
  // Beijing 2026-12-21 23:55:00 => UTC 2026-12-21 15:55:00
  let nowMs = Date.parse('2026-12-21T15:55:00.000Z')
  const sentTexts: string[] = []
  const service = new GroupReportService({
    redis,
    config: () => ({ groupReportEnabled: true, groupReportAutoHour: 23, groupReportWhitelistGroups: ['90001'] }),
    now: () => nowMs,
    cooldownMs: 60_000,
    enableScheduler: false,
    loadHistory: async () => Array.from({ length: 16 }, (_, idx) => ({
      user_id: 200 + (idx % 3),
      sender: { nickname: `群友${idx % 3}` },
      raw_message: `今天聊了第 ${idx} 个技术问题`,
      time: Math.floor((nowMs - idx * 60_000) / 1000)
    })),
    loadScheduledTarget: async groupId => ({
      groupName: `群${groupId}`,
      history: Array.from({ length: 16 }, (_, idx) => ({
        user_id: 200 + (idx % 3),
        sender: { nickname: `群友${idx % 3}` },
        raw_message: `今天聊了第 ${idx} 个技术问题`,
        time: Math.floor((nowMs - idx * 60_000) / 1000)
      })),
      sendImage: async () => { throw new Error('no browser') },
      sendText: async text => { sentTexts.push(text) }
    })
  })

  try {
    assert.equal(await service.isGroupEnabled('90001'), true)
    assert.equal(await service.isGroupEnabled('90002'), false)

    // Scheduled auto-report sends once per day
    assert.equal(await service.runScheduledIfDue(), 1)
    assert.equal(sentTexts.length, 1)
    assert.equal(await service.runScheduledIfDue(), 0)

    const controller = createYunzaiReportController(service)
    const memberReplies: string[] = []
    await controller.handle({
      event: { isGroup: true, group_id: '90001', user_id: '301', sender: { role: 'member' } },
      text: '#群聊日报 关闭',
      replyText: async t => { memberReplies.push(t) },
      replyImage: async () => undefined
    })
    assert.match(memberReplies[0] ?? '', /仅群管理员/)

    const adminReplies: string[] = []
    await controller.handle({
      event: { isGroup: true, group_id: '90001', user_id: '302', sender: { role: 'admin' } },
      text: '#群聊日报 关闭',
      replyText: async t => { adminReplies.push(t) },
      replyImage: async () => undefined
    })
    assert.equal(await service.isGroupEnabled('90001'), false)

    const manualReplies: string[] = []
    await controller.handle({
      event: { isGroup: true, group_id: '90001', user_id: '301', sender: { role: 'member' } },
      text: '#群聊日报',
      replyText: async t => { manualReplies.push(t) },
      replyImage: async () => undefined
    })
    assert.match(manualReplies[0] ?? '', /消息 16 条/)

    // Second manual run inside 60s hits cooldown
    const cooldownReplies: string[] = []
    await controller.handle({
      event: { isGroup: true, group_id: '90001', user_id: '301', sender: { role: 'member' } },
      text: '#群聊日报',
      replyText: async t => { cooldownReplies.push(t) },
      replyImage: async () => undefined
    })
    assert.match(cooldownReplies[0] ?? '', /冷却中/)
    nowMs += 61_000
    assert.equal(service.canRunManual('90001').ok, true)
  } finally {
    service.close()
  }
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
