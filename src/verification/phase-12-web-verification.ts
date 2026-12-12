import { spawnSync } from 'node:child_process'
import path from 'node:path'
import {
  auditPhase12WebSecurity,
  type Phase12WebSecurityAuditResult
} from './phase-12-web-security-audit.js'

/**
 * Phase 12 web surface gate.
 *
 * Four checks, all offline: the project build, the test typecheck, the G12-00a
 * behavioural sentinel plus its guard tests, and the static web security audit.
 * The sentinel and the audit are deliberately separate — the sentinel executes
 * the handlers that load without the Yunzai host, and the audit pins the guards
 * on the handlers that do not.
 */

export const PHASE_12_WEB_VERIFICATION_CHECKS = Object.freeze([
  'build',
  'typecheck',
  'sentinel',
  'security'
] as const)

export type Phase12WebVerificationCheckName =
  typeof PHASE_12_WEB_VERIFICATION_CHECKS[number]

export interface Phase12WebVerificationCommand {
  readonly name: Exclude<Phase12WebVerificationCheckName, 'security'>
  readonly file: string
  readonly arguments: readonly string[]
}

export interface Phase12WebVerificationCheck {
  readonly name: Phase12WebVerificationCheckName
  readonly mandatory: true
  readonly status: 'passed' | 'failed'
  readonly code: 'ok' | 'command_failed'
}

export interface Phase12WebVerificationResult {
  readonly checks: readonly Phase12WebVerificationCheck[]
  readonly findingCount: number
  readonly passed: boolean
}

export interface Phase12WebVerificationOptions {
  readonly runCommand?: (command: Phase12WebVerificationCommand) => Promise<number>
  readonly securityAudit?: (projectRoot: string) => Promise<Phase12WebSecurityAuditResult>
}

const COMMAND_TIMEOUT_MS = 10 * 60_000

const SENTINEL_TESTS = Object.freeze([
  'test/characterization/web-entry-authorization.test.js',
  'test/characterization/groupmate-picture-route.test.js',
  'test/characterization/server-user-data.test.js',
  '.test-dist/test/unit/web-session-registry.test.js',
  '.test-dist/test/unit/web-host-gates.test.js',
  '.test-dist/test/unit/web-request-guards.test.js',
  '.test-dist/test/unit/phase-12-web-security-audit.test.js'
])

function command (
  name: Phase12WebVerificationCommand['name'],
  file: string,
  arguments_: readonly string[]
): Phase12WebVerificationCommand {
  return Object.freeze({
    name,
    file,
    arguments: Object.freeze([...arguments_])
  })
}

const COMMANDS: Readonly<Record<
Exclude<Phase12WebVerificationCheckName, 'security'>,
Phase12WebVerificationCommand
>> = Object.freeze({
  build: command('build', 'pnpm', ['run', 'build']),
  typecheck: command('typecheck', 'pnpm', ['exec', 'tsc', '-p', 'tsconfig.test.json']),
  sentinel: command('sentinel', process.execPath, [
    '--test', '--test-concurrency=1', ...SENTINEL_TESTS
  ])
})

function projectRoot (value: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new TypeError('Phase 12 web verification root is invalid')
  }
  return path.resolve(value)
}

function defaultRunner (
  root: string
): (command: Phase12WebVerificationCommand) => Promise<number> {
  return async (current: Phase12WebVerificationCommand): Promise<number> => {
    const result = spawnSync(current.file, [...current.arguments], {
      cwd: root,
      stdio: 'inherit',
      timeout: COMMAND_TIMEOUT_MS
    })
    if (result.error !== undefined || result.status === null) return 1
    return result.status
  }
}

function result (
  name: Phase12WebVerificationCheckName,
  passed: boolean
): Phase12WebVerificationCheck {
  return Object.freeze({
    name,
    mandatory: true as const,
    status: passed ? 'passed' : 'failed',
    code: passed ? 'ok' : 'command_failed'
  })
}

function findingCount (value: Phase12WebSecurityAuditResult): number {
  return Object.entries(value).reduce((total, [key, current]) => (
    key === 'passed' || !Array.isArray(current) ? total : total + current.length
  ), 0)
}

export async function verifyPhase12Web (
  value: string,
  options: Phase12WebVerificationOptions = {}
): Promise<Phase12WebVerificationResult> {
  const root = projectRoot(value)
  const runCommand = options.runCommand ?? defaultRunner(root)
  const securityAudit = options.securityAudit ?? auditPhase12WebSecurity
  const checks: Phase12WebVerificationCheck[] = []
  let findings = 0

  for (const name of PHASE_12_WEB_VERIFICATION_CHECKS) {
    if (name === 'security') {
      try {
        const audit = await securityAudit(root)
        findings = findingCount(audit)
        checks.push(result(name, audit.passed))
      } catch {
        checks.push(result(name, false))
      }
      continue
    }
    try {
      checks.push(result(name, await runCommand(COMMANDS[name]) === 0))
    } catch {
      checks.push(result(name, false))
    }
  }

  const ordered = Object.freeze(PHASE_12_WEB_VERIFICATION_CHECKS.map(name => {
    const check = checks.find(current => current.name === name)
    if (check === undefined) throw new Error(`Phase 12 web verification check missing: ${name}`)
    return check
  }))
  return Object.freeze({
    checks: ordered,
    findingCount: findings,
    passed: ordered.every(check => check.status === 'passed')
  })
}

export async function main (): Promise<void> {
  const verification = await verifyPhase12Web(process.cwd())
  process.stdout.write(`${JSON.stringify(verification, null, 2)}\n`)
  if (!verification.passed) process.exitCode = 1
}
