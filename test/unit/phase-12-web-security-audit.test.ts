import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import {
  auditPhase12WebSecurity,
  type Phase12WebSecurityAuditOptions
} from '../../src/verification/phase-12-web-security-audit.js'

const root = process.cwd()

async function source (relativePath: string): Promise<string> {
  return await readFile(path.join(root, relativePath), 'utf8')
}

function fixture (relativePath: string, value: string): Phase12WebSecurityAuditOptions {
  return { sourceOverrides: Object.freeze({ [relativePath]: value }) }
}

async function withoutGuard (
  relativePath: string, find: string, replace = ''
): Promise<Awaited<ReturnType<typeof auditPhase12WebSecurity>>> {
  const current = await source(relativePath)
  assert.ok(current.includes(find), `probe text absent from ${relativePath}: ${find}`)
  return await auditPhase12WebSecurity(
    root, fixture(relativePath, current.split(find).join(replace)))
}

test('the Phase 12 web audit passes on the current tree with no findings at all', async () => {
  assert.deepEqual(await auditPhase12WebSecurity(root), {
    unguardedPathSinks: [],
    unauthenticatedEffects: [],
    weakCredentialMinting: [],
    sessionRegistryDefects: [],
    unvalidatedPromptNames: [],
    unboundedOutboundProxy: [],
    missingRejectionReturns: [],
    webSurfaceEdges: [],
    passed: true
  })
})

test('reintroducing any retired legacy web module or static tree is reported', async () => {
  for (const retiredPath of [
    'server/index.js',
    'server/modules/groupmate_reply_route.js',
    'server/modules/web_route.js',
    'server/modules/user.js',
    'server/modules/prompts.js',
    'server/modules/guoba.js',
    'server/modules/setting_view.js',
    'server/modules/user_data.js',
    'server/static',
    'src/runtime/web-session-registry.ts'
  ]) {
    const result = await auditPhase12WebSecurity(root, {
      absentOverrides: Object.freeze({ [retiredPath]: true })
    })
    assert.equal(result.passed, false, retiredPath)
    assert.deepEqual(result.webSurfaceEdges, [`${retiredPath}:retired_module_present`], retiredPath)
  }
})

test('unvalidated prompt names and actor cache guards remain enforced on active QQ paths', async () => {
  const sink = await withoutGuard(
    'utils/prompts.js',
    'const stem = promptFileStem(name)\n  mkdirs(promptsDirectory)\n  let filePath = path.join(promptsDirectory, `${stem}.txt`)',
    'mkdirs(promptsDirectory)\n  let filePath = path.join(promptsDirectory, `${name}.txt`)'
  )
  assert.deepEqual(sink.unvalidatedPromptNames, [
    'utils/prompts.js:raw_name_path',
    'utils/prompts.js:save_uses_stem'
  ])

  const shared = await withoutGuard('apps/prompts.js', 'if (!safePromptName(title)) {', 'if (false) {')
  assert.deepEqual(shared.unvalidatedPromptNames, ['apps/prompts.js:shared_title_guard'])

  const actor = await withoutGuard(
    'utils/common.js',
    "const actor = safeActorId(user)\n    if (!actor) throw new TypeError('user cache id is invalid')",
    'const actor = user'
  )
  assert.deepEqual(actor.unguardedPathSinks, ['utils/common.js:user_cache_actor_guard'])
})

test('surface edges remain pinned to default-off toolbox', async () => {
  const toolbox = await withoutGuard('utils/config.js', 'enableToolbox: false', 'enableToolbox: true')
  assert.deepEqual(toolbox.webSurfaceEdges, ['utils/config.js:toolbox_default_off'])
})

test('a missing audited file fails closed and overrides are validated', async () => {
  const absent = await auditPhase12WebSecurity(root, fixture('apps/prompts.js', 'x'.repeat(4)))
  assert.equal(absent.passed, false)
  assert.deepEqual(absent.unvalidatedPromptNames, ['apps/prompts.js:shared_title_guard'])
  await assert.rejects(
    auditPhase12WebSecurity(root, { sourceOverrides: { '../escape.js': '' } }), /path is invalid/)
  await assert.rejects(
    auditPhase12WebSecurity(root, { sourceOverrides: { '/abs.js': '' } }), /path is invalid/)
  await assert.rejects(auditPhase12WebSecurity(''), /root is invalid/)
})
