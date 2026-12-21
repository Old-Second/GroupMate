import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createLoadTracker, readLoadReceipt } from '../../src/runtime/host/loaded-release.js'

const issuedAt = Date.parse('2026-12-13T00:00:00Z')
const commit = 'a'.repeat(40)
const instance = 'c'.repeat(64)
const entry = 'export const apps = {}'
const successfulApps = { chat: class Chat {} }

function fixture (t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'groupmate-start-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'data', 'release-v1')
  mkdirSync(dir, { mode: 0o700, recursive: true })
  writeFileSync(join(root, 'index.js'), entry)
  const ticket = { schemaVersion: 1 as const, commit, version: '0.1.0', issuedAt,
    nonce: 'b'.repeat(32), entryDigest: createHash('sha256').update(entry).digest('hex') }
  const pending = join(dir, 'pending.json')
  const arm = (data: unknown = ticket) => writeFileSync(pending, JSON.stringify(data), { mode: 0o600 })
  const env = { startedAt: issuedAt + 1000, now: () => issuedAt + 2000, instance: () => instance }
  return { root, dir, ticket, pending, arm, env }
}

test('only a complete successful load may publish the pre-verified release, independently of subsequent disk changes', t => {
  const { root, dir, arm, ticket, env } = fixture(t)
  const tracker = createLoadTracker(env)
  arm()
  const finish = tracker.begin(root)
  assert.equal(tracker.read(), null)
  assert.equal(readLoadReceipt(root, ticket, instance), null)
  assert.equal(finish(1, successfulApps), 'verified')
  const actual = tracker.read()
  assert.deepEqual(actual, { commit, version: '0.1.0', loadedAt: env.now() })
  assert.ok(Object.isFrozen(actual))
  assert.deepEqual(readLoadReceipt(root, ticket, instance), actual)
  assert.equal(statSync(join(dir, 'loaded.json')).mode & 0o777, 0o600)
  assert.equal(readLoadReceipt(root, ticket, 'd'.repeat(64)), null)
  assert.equal(readLoadReceipt(root, { ...ticket, nonce: 'e'.repeat(32) }, instance), null)
  assert.equal(readLoadReceipt(root, { ...ticket, commit: 'e'.repeat(40) }, instance), null)
  writeFileSync(join(root, 'index.js'), 'changed after launch')
  assert.deepEqual(tracker.read(), actual)
  assert.deepEqual(readLoadReceipt(root, ticket, instance), actual)
  assert.equal(createLoadTracker(env).begin(root)(1, successfulApps), 'unknown')
})

test('no ticket, stale, malformed, insecure, tampered or previously consumed evidence never supplies a version', t => {
  for (const invalid of ['missing', 'insecure', 'ancestor', 'symlink', 'short', 'future', 'stale', 'drift', 'partial', 'empty', 'export', 'aborted', 'malformed', 'duplicate']) {
    const { root, dir, ticket, pending, arm, env } = fixture(t)
    const tracker = createLoadTracker(env)
    arm(invalid === 'future' ? { ...ticket, issuedAt: env.startedAt + 1 }
      : invalid === 'stale' ? { ...ticket, issuedAt: issuedAt - 120_000 }
        : invalid === 'short' ? { ...ticket, commit: 'abcdef0' } : ticket)
    if (invalid === 'missing') rmSync(pending)
    if (invalid === 'insecure') chmodSync(pending, 0o644)
    if (invalid === 'ancestor') chmodSync(dir, 0o755)
    if (invalid === 'duplicate') writeFileSync(join(dir, 'loaded.json'), 'preserve')
    if (invalid === 'malformed') writeFileSync(pending, '{')
    if (invalid === 'symlink') {
      rmSync(pending)
      const target = join(root, 'target')
      writeFileSync(target, JSON.stringify(ticket), { mode: 0o600 })
      symlinkSync(target, pending)
    }
    const finish = tracker.begin(root)
    if (invalid === 'drift') writeFileSync(join(root, 'index.js'), 'tampered')
    if (invalid === 'aborted') {
      assert.equal(createLoadTracker(env).begin(root)(1, successfulApps), 'unknown')
    } else {
      assert.equal(finish(invalid === 'partial' ? 2 : invalid === 'empty' ? 0 : 1,
        invalid === 'export' ? { chat: undefined } : successfulApps), 'unknown', invalid)
    }
    assert.equal(tracker.read(), null, invalid)
    if (invalid === 'duplicate') assert.equal(readFileSync(join(dir, 'loaded.json'), 'utf8'), 'preserve')
    else assert.equal(existsSync(join(dir, 'loaded.json')), false, invalid)
  }
})

test('a partial, delayed or superseded startup cannot later claim success', t => {
  for (const reason of ['partial', 'late', 'newer', 'identity', 'extra']) {
    const { root, dir, arm, ticket, env } = fixture(t)
    arm({ ...ticket, untrusted: 'private field' })
    if (reason === 'identity') env.instance = () => { throw new Error('no /proc') }
    const tracker = createLoadTracker(env)
    const finish = tracker.begin(root)
    if (reason === 'newer') tracker.begin(root)
    if (reason === 'late') env.now = () => issuedAt + 120_001
    const status = finish(reason === 'partial' ? 2 : 1, successfulApps)
    if (reason === 'extra') {
      assert.equal(status, 'verified')
      assert.doesNotMatch(readFileSync(join(dir, 'loaded.json'), 'utf8'), /private field/)
      continue
    }
    assert.equal(status, 'unknown')
    env.now = () => issuedAt + 2000
    assert.equal(finish(1, successfulApps), 'unknown')
    assert.equal(tracker.read(), null)
    assert.equal(readLoadReceipt(root, ticket, instance), null)
  }
})

test('the host finalizes a release only after agent setup and app discovery without starting retired toolbox', () => {
  const index = readFileSync('index.js', 'utf8')
  const composition = readFileSync('src/runtime/host/host-composition.ts', 'utf8')
  let previous = -1
  for (const marker of ['groupMateRelease.begin(resolvePluginPath())', 'await productionAgent.inspectStartupInventory()',
    'await loadHostApps(', 'finishReleaseLoad(files.length, apps)']) {
    const position = composition.indexOf(marker)
    assert.ok(position > previous, marker)
    previous = position
  }
  assert.match(composition, /await Promise\.allSettled\(files\.map\(/)
  assert.ok(index.indexOf('await bootstrapGroupMateHost(') >= 0)
  assert.ok(index.indexOf('export { apps }') > index.indexOf('await bootstrapGroupMateHost('))
  assert.doesNotMatch(index + composition, /runServer\s*\(/)
  assert.doesNotMatch(index + composition, /当前版本.*Config\.version/)
})
