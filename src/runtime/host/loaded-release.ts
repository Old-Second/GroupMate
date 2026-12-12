import { createHash } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, writeFileSync
} from 'node:fs'
import { join } from 'node:path'

/** Supplied once by the deployer after checking the branch, full commit and clean tree. */
export interface ReleaseTicket {
  readonly schemaVersion: 1
  readonly version: string
  readonly commit: string
  readonly issuedAt: number
  readonly nonce: string
  readonly entryDigest: string
}
export type LoadedRelease = Readonly<{ version: string, commit: string, loadedAt: number }>
interface LaunchEnvironment {
  readonly startedAt: number
  now(): number
  instance(): string
}

const START_WINDOW = 120_000
const hash = (input: string | Buffer) => createHash('sha256').update(input).digest('hex')

/** Bind the private receipt to the process generation, including PID reuse after a reboot. */
export function processGeneration (pid: number): string {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('process unavailable')
  const stat = readFileSync('/proc/' + pid + '/stat', 'utf8')
  // The comm field may itself contain spaces or right parentheses. starttime is field 22.
  const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  if (!ticks || !/^\d+$/.test(ticks)) throw new Error('process unavailable')
  return hash([readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(), pid, ticks].join(':'))
}

function privateDirectory (root: string) {
  const data = join(root, 'data')
  const dir = join(data, 'release-v1')
  const st = lstatSync(dir)
  if (!lstatSync(data).isDirectory() || !st.isDirectory() || st.uid !== process.getuid?.() ||
    (st.mode & 0o777) !== 0o700) throw new Error('invalid release directory')
  return { dir, ino: st.ino, dev: st.dev }
}

function readPrivate (file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    const bytes = Buffer.alloc(1025)
    if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o777) !== 0o600 ||
      st.nlink !== 1 || st.size > 1024 || readSync(fd, bytes) !== st.size) throw new Error('invalid release evidence')
    return JSON.parse(bytes.toString('utf8', 0, st.size))
  } finally { closeSync(fd) }
}

function valid (ticket: ReleaseTicket): boolean {
  return ticket !== null && ticket.schemaVersion === 1 && Number.isSafeInteger(ticket.issuedAt) && ticket.issuedAt > 0 &&
    typeof ticket.nonce === 'string' && /^[a-f0-9]{32}$/.test(ticket.nonce) &&
    typeof ticket.entryDigest === 'string' && /^[a-f0-9]{64}$/.test(ticket.entryDigest) &&
    typeof ticket.commit === 'string' && /^[a-f0-9]{40}$/.test(ticket.commit) &&
    typeof ticket.version === 'string' && ticket.version.length <= 64 && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(ticket.version)
}

function matchesWindow (ticket: ReleaseTicket, startedAt: number, loadedAt: number): boolean {
  return Number.isSafeInteger(startedAt) && Number.isSafeInteger(loadedAt) &&
    ticket.issuedAt <= startedAt && startedAt <= loadedAt && loadedAt - ticket.issuedAt <= START_WINDOW
}

export function readLoadReceipt (root: string, ticket: ReleaseTicket, instance: string): LoadedRelease | null {
  try {
    const data = readPrivate(join(privateDirectory(root).dir, 'loaded.json'))
    if (!valid(ticket) || !/^[a-f0-9]{64}$/.test(instance) || data.instance !== instance ||
        data.nonce !== ticket.nonce || data.commit !== ticket.commit || data.version !== ticket.version ||
        data.entryDigest !== ticket.entryDigest || data.issuedAt !== ticket.issuedAt ||
        data.schemaVersion !== 1 || !matchesWindow(ticket, data.startedAt, data.loadedAt)) return null
    return Object.freeze({ version: ticket.version, commit: ticket.commit, loadedAt: data.loadedAt })
  } catch { return null }
}

type FinishLoad = (expected: number, apps: Record<string, unknown>) => 'verified' | 'unknown'

/** A ticket is scoped to one supervised process start. Failed starts are never retried with the same ticket. */
export function createLoadTracker (env: LaunchEnvironment) {
  let loaded: LoadedRelease | null = null
  let generation = 0

  function begin (root: string): FinishLoad {
    loaded = null
    const attempt = ++generation
    const unknown = () => 'unknown' as const
    try {
      const { dir, ino, dev } = privateDirectory(root)
      const ticket: ReleaseTicket = readPrivate(join(dir, 'pending.json'))
      const digest = () => hash(readFileSync(join(root, 'index.js')))
      if (!valid(ticket) || !matchesWindow(ticket, env.startedAt, env.now()) ||
          ticket.entryDigest !== digest()) return unknown
      const instance = env.instance()
      if (!/^[a-f0-9]{64}$/.test(instance)) return unknown
      const { schemaVersion, version, commit, issuedAt, nonce, entryDigest } = ticket
      const exclusive = { flag: 'wx', mode: 0o600 }
      writeFileSync(join(dir, 'claimed'), nonce, exclusive)

      return (expected, apps) => {
        if (attempt !== generation) return 'unknown'
        generation++
        try {
          const exports = Object.values(apps)
          const loadedAt = env.now()
          const current = privateDirectory(root)
          if (!Number.isSafeInteger(expected) || expected <= 0 || exports.length !== expected ||
              exports.some(app => typeof app !== 'function') || !matchesWindow(ticket, env.startedAt, loadedAt) ||
              current.dev !== dev || current.ino !== ino || entryDigest !== digest()) return 'unknown'
          const receipt = { schemaVersion, version, commit, issuedAt, nonce, entryDigest,
            startedAt: env.startedAt, loadedAt, instance }
          writeFileSync(join(dir, 'loaded.json'), JSON.stringify(receipt), exclusive)
          loaded = readLoadReceipt(root, ticket, instance)
          return loaded ? 'verified' : 'unknown'
        } catch { return 'unknown' }
      }
    } catch { return unknown }
  }

  return Object.freeze({ begin, read: () => loaded })
}

export const groupMateRelease = createLoadTracker({
  startedAt: Math.floor(performance.timeOrigin),
  now: Date.now,
  instance: () => processGeneration(process.pid)
})
