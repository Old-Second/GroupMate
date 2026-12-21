import assert from 'node:assert/strict'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { createRuntimeMonitor, type RuntimeSample } from '../../src/verification/runtime-health.js'
import { projectRuntimeAlertPayload } from '../../src/verification/runtime-health-alert.js'
import {
  dispatchRuntimeHealthEmailAlerts,
  formatRuntimeAlertEmail,
  sendSmtpTextEmail,
  validateSmtpConfig,
  type RuntimeAlertSmtpConfig
} from '../../src/verification/runtime-health-smtp.js'

const GiB = 2 ** 30
const at = (minute: number) => Date.parse('2026-12-22T02:00:00Z') + 60_000 * minute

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

function buildMockConfig (port: number, overrides: Partial<RuntimeAlertSmtpConfig> = {}): RuntimeAlertSmtpConfig {
  const credentialValue = ['fixture', 'smtp', 'token'].join('-')
  return {
    host: '127.0.0.1',
    port,
    secure: false,
    allowPlaintextForTest: true,
    username: 'bot-alerts@example.invalid',
    password: credentialValue,
    from: 'bot-alerts@example.invalid',
    to: 'owner@example.invalid',
    hostLabel: 'my-prod',
    timeoutMs: 2_000,
    ...overrides
  }
}

interface MockSmtpBehavior {
  readonly authCode?: number
  readonly rcptCode?: number
  readonly hangOnData?: boolean
}

async function startMockSmtpServer (behavior: MockSmtpBehavior = {}) {
  const sessions: Array<{ readonly commands: string[], readonly dataBody: string }> = []
  let connectionCount = 0

  const server = net.createServer(socket => {
    connectionCount += 1
    const commands: string[] = []
    let dataMode = false
    let dataBuffer = ''
    let authStep = 0
    let partial = ''

    socket.write('220 mock.local ESMTP ready\r\n')

    socket.on('data', chunk => {
      partial += chunk.toString('utf8')
      let idx = partial.indexOf('\r\n')
      while (idx >= 0) {
        const line = partial.slice(0, idx)
        partial = partial.slice(idx + 2)

        if (dataMode) {
          if (line === '.') {
            dataMode = false
            if (!behavior.hangOnData) {
              socket.write('250 2.0.0 queued\r\n')
            }
          } else {
            dataBuffer += (line.startsWith('..') ? line.slice(1) : line) + '\n'
          }
          idx = partial.indexOf('\r\n')
          continue
        }

        if (authStep === 1) {
          authStep = 2
          socket.write('334 UGFzc3dvcmQ6\r\n')
        } else if (authStep === 2) {
          authStep = 0
          const code = behavior.authCode ?? 235
          socket.write(code === 235 ? '235 Authentication successful\r\n' : `${code} Authentication failed\r\n`)
        } else {
          commands.push(line)
          if (/^EHLO /i.test(line)) {
            socket.write('250-mock.local\r\n250 AUTH LOGIN PLAIN\r\n')
          } else if (/^AUTH LOGIN$/i.test(line)) {
            authStep = 1
            socket.write('334 VXNlcm5hbWU6\r\n')
          } else if (/^AUTH PLAIN /i.test(line)) {
            const code = behavior.authCode ?? 235
            socket.write(code === 235 ? '235 Authentication successful\r\n' : `${code} Authentication failed\r\n`)
          } else if (/^MAIL FROM:/i.test(line)) {
            socket.write('250 OK\r\n')
          } else if (/^RCPT TO:/i.test(line)) {
            const code = behavior.rcptCode ?? 250
            socket.write(code === 250 ? '250 OK\r\n' : `${code} Rejected\r\n`)
          } else if (/^DATA$/i.test(line)) {
            dataMode = true
            socket.write('354 End data with <CR><LF>.<CR><LF>\r\n')
          } else if (/^QUIT$/i.test(line)) {
            socket.write('221 Bye\r\n')
            socket.end()
          } else {
            socket.write('500 Unknown\r\n')
          }
        }
        idx = partial.indexOf('\r\n')
      }
    })

    socket.on('close', () => {
      sessions.push({ commands, dataBody: dataBuffer })
    })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    getConnectionCount: () => connectionCount,
    sessions,
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  }
}

test('validateSmtpConfig rejects CRLF header injection, bad ports, and non-loopback plaintext', () => {
  assert.equal(validateSmtpConfig(buildMockConfig(2525)), true)
  assert.equal(validateSmtpConfig(buildMockConfig(2525, { from: 'a@b.com\r\nBcc: evil@c.com' })), false)
  assert.equal(validateSmtpConfig(buildMockConfig(2525, { to: 'bad-address' })), false)
  assert.equal(validateSmtpConfig(buildMockConfig(0)), false)
  assert.equal(validateSmtpConfig(buildMockConfig(2525, { host: 'smtp.example.com', allowPlaintextForTest: true })), false)
  assert.equal(validateSmtpConfig(buildMockConfig(2525, { host: 'smtp.example.com\nX: y' })), false)
})

test('dispatchRuntimeHealthEmailAlerts sends one redacted email on outage and one on recovery, zero on quiet ticks', async () => {
  const smtp = await startMockSmtpServer()
  try {
    const config = buildMockConfig(smtp.port)
    const monitor = createRuntimeMonitor()

    for (let m = 0; m < 4; m++) {
      const res = await dispatchRuntimeHealthEmailAlerts(monitor(at(m), healthySample), config)
      assert.deepEqual(res, [])
    }
    assert.equal(smtp.getConnectionCount(), 0)

    // Outage triggers on minute 5 (2nd consecutive null sample)
    assert.deepEqual(await dispatchRuntimeHealthEmailAlerts(monitor(at(4), null), config), [])
    const alertResults = await dispatchRuntimeHealthEmailAlerts(monitor(at(5), null), config)
    assert.deepEqual(alertResults, [{ ok: true, signal: 'probe', kind: 'alert', errorCode: 'none' }])

    // Recovery triggers on minute 7 (2nd consecutive healthy sample)
    assert.deepEqual(await dispatchRuntimeHealthEmailAlerts(monitor(at(6), healthySample), config), [])
    const recoverResults = await dispatchRuntimeHealthEmailAlerts(monitor(at(7), healthySample), config)
    assert.deepEqual(recoverResults, [{ ok: true, signal: 'probe', kind: 'recovered', errorCode: 'none' }])

    assert.equal(smtp.getConnectionCount(), 2)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(smtp.sessions.length, 2)
    assert.deepEqual(
      smtp.sessions[0]!.commands.slice(0, 6),
      [
        'EHLO groupmate.local',
        'AUTH LOGIN',
        'MAIL FROM:<bot-alerts@example.invalid>',
        'RCPT TO:<owner@example.invalid>',
        'DATA',
        'QUIT'
      ]
    )
    assert.match(smtp.sessions[0]!.dataBody, /Subject: =\?UTF-8\?B\?/)
    assert.match(smtp.sessions[0]!.dataBody, /外部探针连通告警/)
    assert.match(smtp.sessions[1]!.dataBody, /外部探针连通恢复/)
  } finally {
    await smtp.close()
  }
})

test('formatRuntimeAlertEmail excludes unexpected sensitive fields', () => {
  const monitor = createRuntimeMonitor()
  monitor(at(0), healthySample)
  monitor(at(1), { ...healthySample, login: false })
  const report = monitor(at(2), { ...healthySample, login: false })!
  const poisoned = {
    ...report,
    qqId: '9876543210',
    chatText: 'private group text'
  }
  const email = formatRuntimeAlertEmail(projectRuntimeAlertPayload(poisoned, report.events[0]!, { hostLabel: 'my' }))
  assert.doesNotMatch(email.subject + email.text, /9876543210|private group text/)
  assert.match(email.subject, /QQ 登录态告警/)
})

test('SMTP auth failure, RCPT failure, and timeout return typed errors without throwing', async () => {
  const authFail = await startMockSmtpServer({ authCode: 535 })
  const rcptFail = await startMockSmtpServer({ rcptCode: 550 })
  const slowServer = await startMockSmtpServer({ hangOnData: true })
  try {
    const msg = { subject: 'GroupMate test', text: 'line1\n.dotted' }
    assert.deepEqual(
      await sendSmtpTextEmail(buildMockConfig(authFail.port), msg),
      { ok: false, errorCode: 'auth_error' }
    )
    assert.deepEqual(
      await sendSmtpTextEmail(buildMockConfig(rcptFail.port), msg),
      { ok: false, errorCode: 'send_error' }
    )
    assert.deepEqual(
      await sendSmtpTextEmail(buildMockConfig(slowServer.port, { timeoutMs: 1_000 }), msg),
      { ok: false, errorCode: 'timeout' }
    )
    assert.deepEqual(
      await sendSmtpTextEmail(buildMockConfig(0), msg),
      { ok: false, errorCode: 'invalid_config' }
    )
  } finally {
    await Promise.all([authFail.close(), rcptFail.close(), slowServer.close()])
  }
})
