import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { createRuntimeMonitor, type RuntimeSample } from '../../src/verification/runtime-health.js'
import {
  dispatchRuntimeHealthAlerts,
  formatRuntimeAlertBody,
  projectRuntimeAlertPayload,
  validateAlertWebhookUrl,
  type RuntimeAlertFetch
} from '../../src/verification/runtime-health-alert.js'

const GiB = 2 ** 30
const at = (minute: number) => Date.parse('2026-12-22T00:00:00Z') + 60_000 * minute

const healthySample: RuntimeSample = Object.freeze({
  process: true,
  login: true,
  identity: true,
  channel: true,
  release: true,
  delivery: 'empty',
  freeBytes: 10 * GiB,
  memory: Object.freeze({
    availableBytes: GiB,
    swapFreeBytes: GiB,
    pagesIn: 0,
    pagesOut: 0,
    oomKills: 0
  })
})

test('validateAlertWebhookUrl enforces https or explicitly opted-in loopback http without credentials', () => {
  assert.equal(validateAlertWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc'), 'https://open.feishu.cn/open-apis/bot/v2/hook/abc')
  assert.equal(validateAlertWebhookUrl('http://example.com/hook'), null)
  assert.equal(validateAlertWebhookUrl('http://127.0.0.1:8080/hook'), null)
  assert.equal(validateAlertWebhookUrl('http://127.0.0.1:8080/hook', { allowLoopbackHttp: true }), 'http://127.0.0.1:8080/hook')
  assert.equal(validateAlertWebhookUrl('https://user:pass@example.com/hook'), null)
  assert.equal(validateAlertWebhookUrl('file:///etc/passwd'), null)
  assert.equal(validateAlertWebhookUrl('not-a-url'), null)
})

test('dispatchRuntimeHealthAlerts sends one alert on outage, throttles, sends one recovery, and ignores quiet ticks', async () => {
  const monitor = createRuntimeMonitor()
  const deliveries: Array<{ url: string, headers: Readonly<Record<string, string>>, body: string }> = []
  const fakeFetch: RuntimeAlertFetch = async (url, init) => {
    deliveries.push({ url, headers: init.headers, body: init.body })
    return { ok: true, status: 200 }
  }
  const hmacKey = ['fixture', 'hmac', 'value'].join('-')
  const sinkConfig = {
    url: 'https://alerts.example.invalid/groupmate',
    format: 'generic' as const,
    hostLabel: 'my-prod',
    secret: hmacKey
  }

  // Quiet ticks emit zero outbound webhook requests
  for (let m = 0; m < 5; m++) {
    const report = monitor(at(m), healthySample)
    const res = await dispatchRuntimeHealthAlerts(report, sinkConfig, fakeFetch)
    assert.deepEqual(res, [])
  }
  assert.equal(deliveries.length, 0)

  // Host completely unreachable (probe === null) for 10 consecutive minutes -> exactly 1 alert
  for (let m = 5; m < 15; m++) {
    const report = monitor(at(m), null)
    const res = await dispatchRuntimeHealthAlerts(report, sinkConfig, fakeFetch)
    if (m === 6) {
      assert.equal(res.length, 1)
      assert.equal(res[0]?.ok, true)
      assert.equal(res[0]?.signal, 'probe')
      assert.equal(res[0]?.kind, 'alert')
    } else {
      assert.deepEqual(res, [])
    }
  }
  assert.equal(deliveries.length, 1)

  // Verify HMAC-SHA256 signature and strict redaction
  const first = deliveries[0]!
  const expectedSig = 'sha256=' + createHmac('sha256', sinkConfig.secret).update(first.body).digest('hex')
  assert.equal(first.headers['x-groupmate-signature'], expectedSig)
  const parsed = JSON.parse(first.body)
  assert.equal(parsed.schemaVersion, 1)
  assert.equal(parsed.service, 'GroupMate')
  assert.equal(parsed.hostLabel, 'my-prod')
  assert.equal(parsed.kind, 'alert')
  assert.equal(parsed.signal, 'probe')
  assert.equal(parsed.readings.probe, 'unhealthy')

  // Two consecutive healthy ticks emit exactly 1 recovery event
  assert.deepEqual(await dispatchRuntimeHealthAlerts(monitor(at(15), healthySample), sinkConfig, fakeFetch), [])
  const recovery = await dispatchRuntimeHealthAlerts(monitor(at(16), healthySample), sinkConfig, fakeFetch)
  assert.equal(recovery.length, 1)
  assert.equal(recovery[0]?.ok, true)
  assert.equal(recovery[0]?.signal, 'probe')
  assert.equal(recovery[0]?.kind, 'recovered')
  assert.equal(deliveries.length, 2)
})

test('projectRuntimeAlertPayload and formatRuntimeAlertBody strip unexpected fields and support feishu/bark/telegram', () => {
  const monitor = createRuntimeMonitor()
  monitor(at(0), healthySample)
  monitor(at(1), { ...healthySample, login: false })
  const report = monitor(at(2), { ...healthySample, login: false })!
  assert.equal(report.events.length, 1)

  const poisonedMarker = ['fixture', 'redacted', 'marker'].join('-')
  const poisonedReport = {
    ...report,
    untrustedMarker: poisonedMarker,
    qqId: '1234567890',
    chatText: 'private group message'
  }
  const payload = projectRuntimeAlertPayload(poisonedReport, report.events[0]!, { hostLabel: 'prod\n1' })
  assert.equal(payload.hostLabel, 'prod 1')
  assert.doesNotMatch(JSON.stringify(payload), new RegExp(`${poisonedMarker}|1234567890|private group message`))

  const feishuKey = ['fixture', 'feishu', 'key'].join('-')
  const feishu = formatRuntimeAlertBody(payload, 'feishu', { secret: feishuKey, nowSec: 1_700_000_000 })
  assert.ok(feishu)
  assert.equal(feishu.msg_type, 'text')
  assert.equal(feishu.timestamp, '1700000000')
  assert.equal(typeof feishu.sign, 'string')

  const bark = formatRuntimeAlertBody(payload, 'bark')
  assert.ok(bark)
  assert.equal(bark.group, 'GroupMate')
  assert.equal(bark.level, 'timeSensitive')

  assert.equal(formatRuntimeAlertBody(payload, 'telegram'), null)
  const tg = formatRuntimeAlertBody(payload, 'telegram', { telegramChatId: '-100123' })
  assert.ok(tg)
  assert.equal(tg.chat_id, '-100123')
})

test('dispatchRuntimeHealthAlerts delivers to a real loopback HTTP receiver and handles HTTP errors/timeouts without throwing', async () => {
  const received: string[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      received.push(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(req.url === '/fail' ? 502 : 200)
      res.end('ok')
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  try {
    const monitor = createRuntimeMonitor()
    monitor(at(0), healthySample)
    monitor(at(1), { ...healthySample, channel: false })
    const alertReport = monitor(at(2), { ...healthySample, channel: false })!

    const okResult = await dispatchRuntimeHealthAlerts(alertReport, {
      url: `http://127.0.0.1:${port}/hook`,
      allowLoopbackHttp: true
    })
    assert.equal(okResult.length, 1)
    assert.equal(okResult[0]?.ok, true)
    assert.equal(okResult[0]?.status, 200)
    assert.equal(received.length, 1)

    const failResult = await dispatchRuntimeHealthAlerts(alertReport, {
      url: `http://127.0.0.1:${port}/fail`,
      allowLoopbackHttp: true
    })
    assert.equal(failResult[0]?.ok, false)
    assert.equal(failResult[0]?.status, 502)
    assert.equal(failResult[0]?.errorCode, 'http_error')

    const invalidUrlResult = await dispatchRuntimeHealthAlerts(alertReport, {
      url: `http://127.0.0.1:${port}/hook`,
      allowLoopbackHttp: false
    })
    assert.equal(invalidUrlResult[0]?.ok, false)
    assert.equal(invalidUrlResult[0]?.errorCode, 'invalid_url')

    const timeoutResult = await dispatchRuntimeHealthAlerts(
      alertReport,
      { url: 'https://alerts.example.invalid/slow', timeoutMs: 500 },
      async (_url, init) => await new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    )
    assert.equal(timeoutResult[0]?.ok, false)
    assert.equal(timeoutResult[0]?.errorCode, 'timeout')
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
