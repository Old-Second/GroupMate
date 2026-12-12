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

/** Remove a reviewed guard the way a careless edit would, and read the finding. */
async function withoutGuard (
  relativePath: string, find: string, replace = ''
): Promise<Awaited<ReturnType<typeof auditPhase12WebSecurity>>> {
  const current = await source(relativePath)
  assert.ok(current.includes(find), `probe text absent from ${relativePath}: ${find}`)
  // Replace every occurrence: several guards appear more than once per file, and
  // leaving one behind would make the probe keep matching.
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

test('dropping a cache path guard is reported as an unguarded path sink', async () => {
  const removed = await withoutGuard('server/index.js', 'const entry = safeCacheKey(body.entry)')
  assert.deepEqual(removed.unguardedPathSinks, ['server/index.js:cache_entry_guard'])
  assert.equal(removed.passed, false)

  const restored = await withoutGuard(
    'server/index.js',
    'const actor = safeActorId(qq)\n    if (!actor) throw new TypeError(\'user cache id is invalid\')'
  )
  assert.deepEqual(restored.unguardedPathSinks, ['server/index.js:set_user_data_guard'])

  const reverted = await withoutGuard(
    'server/index.js',
    'const filename = entry + \'.json\'',
    'const filename = body.entry + \'.json\'\n      path.join(dir, body.entry)'
  )
  assert.ok(reverted.unguardedPathSinks.includes('server/index.js:raw_body_entry_path'))
})

test('reverting an authentication check is reported as an unauthenticated effect', async () => {
  const cache = await withoutGuard('server/index.js', 'if (!session || !actor || !entry) {',
    'if (!entry) {')
  assert.deepEqual(cache.unauthenticatedEffects, ['server/index.js:cache_reject'])

  const clean = await withoutGuard(
    'server/index.js',
    'if (!user || !actor) {\n      reply.send({ state: false, error: \'未登录\' })',
    'if (!user) user = { user: \'\' }\n    if (false) {\n      reply.send({ state: false })'
  )
  assert.deepEqual(clean.unauthenticatedEffects, [
    'server/index.js:clean_cache_session_guard',
    'server/index.js:empty_account_degradation'
  ])

  const websocket = await withoutGuard('server/index.js', "if (user?.autho !== 'admin') {",
    'if (false) {')
  assert.deepEqual(websocket.unauthenticatedEffects, ['server/index.js:ws_send_admin_guard'])

  const proxy = await withoutGuard('server/modules/web_route.js', 'if (!UserInfo(request.cookies.token || request.body?.token)) {',
    'if (false) {')
  assert.deepEqual(proxy.unauthenticatedEffects, ['server/modules/web_route.js:prompt_proxy_session_guard'])
})

test('returning to Math.random credentials or a millisecond TTL is reported', async () => {
  const token = await withoutGuard('server/modules/user.js', 'const token = webSessionToken()',
    'const token = randomString(32)')
  assert.deepEqual(token.weakCredentialMinting, [
    'server/modules/user.js:math_random_credentials',
    'server/modules/user.js:session_token_csprng'
  ])

  const ttl = await withoutGuard('server/modules/user.js', '{ EX: WEB_ONE_TIME_CODE_TTL_SECONDS }',
    '{ EX: 60000 }')
  assert.deepEqual(ttl.weakCredentialMinting, [
    'server/modules/user.js:milliseconds_as_seconds_ttl',
    'server/modules/user.js:one_time_code_ttl'
  ])

  const gate = await withoutGuard('server/modules/user.js', 'if (!quickLoginGate.allow(Date.now())) {',
    'if (false) {')
  assert.deepEqual(gate.weakCredentialMinting, ['server/modules/user.js:one_time_code_rate_gate'])

  const password = await withoutGuard(
    'server/modules/user.js', 'if (!current || body.passwd !== current) {',
    'if (body.passwd && body.passwd != userData.passwd) {'
  )
  assert.deepEqual(password.weakCredentialMinting, [
    'server/modules/user.js:optional_current_password',
    'server/modules/user.js:password_change_requires_current'
  ])

  const cookie = await withoutGuard('server/modules/user.js',
    "const SESSION_COOKIE = { path: '/', httpOnly: true, sameSite: 'lax' }",
    "const SESSION_COOKIE = { path: '/', sameSite: 'lax' }")
  assert.deepEqual(cookie.weakCredentialMinting, ['server/modules/user.js:cookie_http_only'])
})

test('restoring the always-true session predicate is reported as a registry defect', async () => {
  const predicate = await withoutGuard(
    'src/runtime/web-session-registry.ts',
    'users.user.find(item => String(item.user) === String(user))',
    'users.user.find(user => user === user)'
  )
  assert.deepEqual(predicate.sessionRegistryDefects, [
    'src/runtime/web-session-registry.ts:always_true_predicate',
    'src/runtime/web-session-registry.ts:get_user_identity_compare'
  ])
  assert.equal(predicate.passed, false)

  const unbounded = await withoutGuard('src/runtime/web-session-registry.ts',
    'token: [...tokens].slice(-MAX_USER_TOKENS)', 'token: [...tokens]')
  assert.deepEqual(unbounded.sessionRegistryDefects, ['src/runtime/web-session-registry.ts:token_list_bound'])

  const role = await withoutGuard('src/runtime/web-session-registry.ts', 'autho: next.autho', 'autho: previous.autho')
  assert.deepEqual(role.sessionRegistryDefects, ['src/runtime/web-session-registry.ts:fresh_authority'])
  const broadcast = await withoutGuard('server/index.js', 'clients.recipients(e.user_id)', 'clients.recipients()')
  assert.deepEqual(broadcast.sessionRegistryDefects, ['server/index.js:ws_broadcast_guard'])
})

test('unvalidated prompt names are reported on both the web and the command path', async () => {
  const route = await withoutGuard('server/modules/prompts.js',
    'const name = safePromptName(body.prompt)', 'const name = body.prompt')
  assert.deepEqual(route.unvalidatedPromptNames, ['server/modules/prompts.js:add_prompt_guard'])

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
})

test('concatenating a proxy path again is reported as an unbounded outbound proxy', async () => {
  const guoba = await withoutGuard(
    'server/modules/guoba.js',
    'const proxyPath = safeGuobaRelayPath(body.path, method)',
    'const proxyPath = body.path\n            body.path += \'\''
  )
  assert.deepEqual(guoba.unboundedOutboundProxy, [
    'server/modules/guoba.js:path_concatenation',
    'server/modules/guoba.js:relay_allow_list_guard'
  ])

  // Containment without the allow list is the pre-BETE-51 state of this relay:
  // it cannot leave Guoba's address but still reaches every Guoba endpoint.
  const unlisted = await withoutGuard(
    'server/modules/guoba.js',
    'const proxyPath = safeGuobaRelayPath(body.path, method)',
    'const proxyPath = safeProxyPath(body.path)'
  )
  assert.deepEqual(unlisted.unboundedOutboundProxy, [
    'server/modules/guoba.js:relay_allow_list_guard',
    'server/modules/guoba.js:relay_without_allow_list'
  ])

  const widened = await withoutGuard(
    'src/runtime/web-request-guards.ts',
    "'api/plugin/list': Object.freeze(['GET'])",
    "'api/plugin/list': Object.freeze(['GET', 'POST'])"
  )
  assert.deepEqual(widened.unboundedOutboundProxy, [
    'src/runtime/web-request-guards.ts:relay_allow_list_closed'
  ])

  const inherited = await withoutGuard(
    'src/runtime/web-request-guards.ts',
    'if (!Object.hasOwn(GUOBA_RELAY_ALLOWED_ENDPOINTS, path)) return null'
  )
  assert.deepEqual(inherited.unboundedOutboundProxy, [
    'src/runtime/web-request-guards.ts:relay_allow_list_own_property'
  ])

  // Allow-listing the endpoint without pinning the section would leave
  // api/config/data able to read any plugin's configuration whole.
  const section = await withoutGuard(
    'server/modules/guoba.js', 'if (!safeGuobaRelayPayload(proxyPath, body.data)) {',
    'if (false) {')
  assert.deepEqual(section.unboundedOutboundProxy, [
    'server/modules/guoba.js:relay_payload_guard'
  ])

  const sections = await withoutGuard(
    'src/runtime/web-request-guards.ts',
    "Object.freeze(['system.bot', 'system.redis', 'system.other'])",
    'Object.freeze([])'
  )
  assert.deepEqual(sections.unboundedOutboundProxy, [
    'src/runtime/web-request-guards.ts:relay_config_keys_closed'
  ])

  const query = await withoutGuard('server/modules/guoba.js', 'const query = safeProxyQuery(body.data)',
    'const query = \'\'')
  assert.deepEqual(query.unboundedOutboundProxy, ['server/modules/guoba.js:proxy_query_guard'])

  const bound = await withoutGuard('server/modules/web_route.js',
    "if (rest === null || (rest !== '' && safeProxyPath(rest) === null)) {", 'if (false) {')
  assert.deepEqual(bound.unboundedOutboundProxy, ['server/modules/web_route.js:prompt_proxy_path_bound'])
})

test('a handler that replies and falls through is reported as a missing rejection return', async () => {
  const page = await withoutGuard(
    'server/index.js',
    "if (!code) {\n      reply.send({ error: 'bad request' })\n      return reply\n    }",
    "if (!code) {\n        reply.send({ error: 'bad request' })\n      }"
  )
  assert.deepEqual(page.missingRejectionReturns, ['server/index.js:page_code_reject_returns'])

  const redirect = await withoutGuard('server/modules/web_route.js',
    'return reply.redirect(301, \'/auth/login\')', 'reply.redirect(301, \'/auth/login\')')
  assert.deepEqual(redirect.missingRejectionReturns, ['server/modules/web_route.js:redirect_without_return'])

  const unlink = await withoutGuard('server/index.js',
    'for (const item of userData.chat || []) {', 'userData.chat.forEach(function (item, index) {')
  assert.ok(unlink.missingRejectionReturns.includes('server/index.js:unlink_without_exists'))

  const referer = await withoutGuard('server/modules/user.js',
    'if (fs.existsSync(filepath)) {\n      fs.unlinkSync(filepath)\n    }', 'fs.unlinkSync(filepath)')
  assert.deepEqual(referer.missingRejectionReturns, ['server/modules/user.js:delete_user_exists_guard'])

  // The legacy relay only replied on 2xx, so a non-2xx Guoba response left the
  // request without any response at all.
  const relay = await withoutGuard(
    'server/modules/guoba.js',
    "if (!response.ok) {\n                        reply.send({ state: false, error: '锅巴接口异常' })\n                        return reply\n                    }\n                    const json = await response.json()\n                    reply.send(json)",
    'if (response.ok) {\n                        reply.send(await response.json())\n                    }'
  )
  assert.deepEqual(relay.missingRejectionReturns, ['server/modules/guoba.js:relay_non_ok_reply'])
})

test('the removed media relay cannot return as a definition, call, callback or renamed client', async () => {
  const file = 'server/index.js'
  const current = await source(file)
  for (const [fragment, finding] of [
    ['async function mediaLink () {}', 'media_relay_entry'],
    ['// mediaLink()', 'media_relay_entry'],
    ['await mediaLink ()', 'media_relay_entry'],
    ["server.addHook('onReady', mediaLink)", 'media_relay_entry'],
    ["const command = 'post_login'", 'media_relay_command'],
    ["const command = 'post_command'", 'media_relay_command'],
    ["import Client from 'ws'", 'media_relay_client'],
    ['const client = await import("ws")', 'media_relay_client']
  ]) {
    const result = await auditPhase12WebSecurity(root, fixture(file, current + '\n' + fragment))
    assert.equal(result.passed, false, fragment)
    assert.deepEqual(result.webSurfaceEdges, [file + ':' + finding], fragment)
  }
})

test('surface edges are pinned: default-off toolbox and bounded render route', async () => {
  const toolbox = await withoutGuard('utils/config.js', 'enableToolbox: false',
    'enableToolbox: true')
  assert.deepEqual(toolbox.webSurfaceEdges, ['utils/config.js:toolbox_default_off'])

  const render = await withoutGuard('server/modules/groupmate_reply_route.js',
    "'Content-Security-Policy',", "'X-Nothing',")
  assert.deepEqual(render.webSurfaceEdges, ['server/modules/groupmate_reply_route.js:render_route_csp'])
})

test('a missing audited file fails closed and overrides are validated', async () => {
  const absent = await auditPhase12WebSecurity(root, fixture('server/index.js', 'x'.repeat(4)))
  assert.equal(absent.passed, false)
  assert.ok(absent.unguardedPathSinks.length > 0)
  await assert.rejects(
    auditPhase12WebSecurity(root, { sourceOverrides: { '../escape.js': '' } }), /path is invalid/)
  await assert.rejects(
    auditPhase12WebSecurity(root, { sourceOverrides: { '/abs.js': '' } }), /path is invalid/)
  await assert.rejects(auditPhase12WebSecurity(''), /root is invalid/)
})

test('admin reads and writes must retain projection, masked patches and value-free changes', async () => {
  const file = 'server/index.js'
  const current = await source(file)
  const read = await withoutGuard(file, 'chatConfig: projectAdminConfig(Config, supportedConfigKeys)', 'chatConfig: {}')
  assert.deepEqual(read.webSurfaceEdges, [file + ':admin_read_projection'])
  const save = await withoutGuard(file, 'patch = buildWebConfigPatch(body.chatConfig ?? {}, Config, supportedConfigKeys)',
    'patch = body.chatConfig')
  assert.deepEqual(save.webSurfaceEdges, [file + ':admin_write_patch'])
  for (const [fragment, finding] of [
    ["redis.get('CHATGPT:BING_TOKENS')", 'legacy_credentials'],
    ["redis.set('CHATGPT:TOKEN', v)", 'legacy_credentials'],
    ['reply.send({ chatConfig: Config })', 'raw_config_response'],
    ['change.push({ item: key, old: Config[key], new: value })', 'raw_config_change']
  ]) {
    const result = await auditPhase12WebSecurity(root, fixture(file, current + '\n' + fragment))
    assert.equal(result.passed, false)
    assert.deepEqual(result.webSurfaceEdges, [file + ':' + finding])
  }
})
