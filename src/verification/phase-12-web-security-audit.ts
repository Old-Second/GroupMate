import { readFile } from 'node:fs/promises'
import path from 'node:path'

/**
 * Phase 12 web surface security audit.
 *
 * The optional Fastify management surface under `server/` is legacy JavaScript
 * whose browser bundle has no source in this repository, so it cannot be
 * rebuilt or covered by the TypeScript gates that protect the agent kernel.
 * This audit is the standing replacement: for every defect class that BETE-51
 * fixed, it asserts both halves of the fix — the guard is present at the sink,
 * and the unsafe construct that made the defect reachable is gone.
 *
 * It is a source-text audit on purpose. The behavioural half of the gate lives
 * in `test/characterization/web-entry-authorization.test.js`, which drives the
 * real handlers through `fastify.inject()` with synthetic sentinels and asserts
 * zero unauthorized effect. A text audit cannot prove a handler is safe; what it
 * can do is fail the moment a reviewed guard is edited away, which is exactly
 * how the Suno and update sentinels (G8A-00a / G8A-00b) are built.
 */

export interface Phase12WebSecurityAuditResult {
  /** Request fields that become filesystem paths must pass a typed guard. */
  readonly unguardedPathSinks: readonly string[]
  /** State-changing and outbound entries must require a session first. */
  readonly unauthenticatedEffects: readonly string[]
  /** Session tokens and one-time codes must come from a CSPRNG with a real TTL. */
  readonly weakCredentialMinting: readonly string[]
  /** The session registry decides who receives relayed QQ messages. */
  readonly sessionRegistryDefects: readonly string[]
  /** Prompt names become filenames on both the web and the QQ command path. */
  readonly unvalidatedPromptNames: readonly string[]
  /** Server-originated outbound requests must stay on their intended host. */
  readonly unboundedOutboundProxy: readonly string[]
  /** A rejected request must stop; the legacy handlers fell through after replying. */
  readonly missingRejectionReturns: readonly string[]
  /** Invariants the surface relies on: default-off, no media relay, bounded render route. */
  readonly webSurfaceEdges: readonly string[]
  readonly passed: boolean
}

export interface Phase12WebSecurityAuditOptions {
  readonly sourceOverrides?: Readonly<Record<string, string>>
}

const MAX_AUDIT_FILE_BYTES = 2 * 1_024 * 1_024

type FindingSet = Set<string>

function normalizeRelativePath (value: string): string {
  if (typeof value !== 'string' || value === '' || path.isAbsolute(value) ||
    value.split('/').includes('..') || value.includes('\u0000')) {
    throw new TypeError('Phase 12 web audit path is invalid')
  }
  return value
}

function validateRoot (value: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new TypeError('Phase 12 web audit root is invalid')
  }
  return path.resolve(value)
}

function validateOverrides (
  value: Readonly<Record<string, string>> | undefined
): Readonly<Record<string, string>> {
  if (value === undefined) return Object.freeze({})
  const entries = Object.entries(value).map(([key, source]) => {
    if (typeof source !== 'string') throw new TypeError('Phase 12 web audit override is invalid')
    return [normalizeRelativePath(key), source] as const
  })
  return Object.freeze(Object.fromEntries(entries))
}

function finding (target: FindingSet, relativePath: string, code: string): void {
  target.add(`${relativePath}:${code}`)
}

/** Collapse whitespace so a reformatted guard still matches its single-line probe. */
function flat (source: string): string {
  return source.replace(/\s+/g, ' ')
}

export type Phase12WebFindingCategory =
  keyof Omit<Phase12WebSecurityAuditResult, 'passed'>

/**
 * Every probe is `[category, code, mustContain]`; absence of the text is the
 * finding. The category is written out rather than derived from the code so that
 * adding a probe cannot silently move an existing finding to another bucket.
 */
type Probe = readonly [Phase12WebFindingCategory, string, string]

function probes (...value: readonly Probe[]): readonly Probe[] {
  return Object.freeze(value)
}

const REQUIRED: Readonly<Record<string, readonly Probe[]>> = Object.freeze({
  'server/index.js': probes(
    ['unguardedPathSinks', 'guard_import', "from '../dist/runtime/web-request-guards.js'"],
    ['unguardedPathSinks', 'page_code_guard', 'const code = safeCacheKey(body.code)'],
    ['missingRejectionReturns', 'page_code_reject_returns', 'if (!code) { reply.send({ error: \'bad request\' }) return reply }'],
    ['unguardedPathSinks', 'cache_entry_guard', 'const entry = safeCacheKey(body.entry)'],
    ['unauthenticatedEffects', 'cache_session_guard', 'const session = UserInfo(request.cookies.token || body.token)'],
    ['unauthenticatedEffects', 'cache_reject', 'if (!session || !actor || !entry) {'],
    ['unauthenticatedEffects', 'clean_cache_session_guard', 'if (!user || !actor) { reply.send({ state: false, error: \'未登录\' })'],
    ['unguardedPathSinks', 'clean_cache_href_guard', 'const code = safeCacheKeyFromHref(item?.herf)'],
    ['unguardedPathSinks', 'set_user_data_guard', 'const actor = safeActorId(qq) if (!actor) throw new TypeError'],
    ['unguardedPathSinks', 'help_own_property_guard', 'Object.hasOwn(data, body.use)'],
    ['sessionRegistryDefects', 'ws_broadcast_guard', 'for (const socket of clients.recipients(e.user_id))'],
    ['sessionRegistryDefects', 'ws_recheck', 'const user = clients.current(connection.socket, data.token)'],
    ['unauthenticatedEffects', 'ws_send_admin_guard', "if (user?.autho !== 'admin') {"],
    ['missingRejectionReturns', 'referer_null_safe', 'typeof referer === \'string\' ? referer.match(/(https?:\\/\\/[^/]+)/)?.[1] : undefined'],
    ['webSurfaceEdges', 'admin_read_projection', 'chatConfig: projectAdminConfig(Config, supportedConfigKeys)'],
    ['webSurfaceEdges', 'admin_write_patch', 'patch = buildWebConfigPatch(body.chatConfig ?? {}, Config, supportedConfigKeys)'],
    ['webSurfaceEdges', 'sysconfig_no_store', "reply.header('Cache-Control', 'no-store')"]
  ),
  'server/modules/user_data.js': probes(
    ['sessionRegistryDefects', 'session_registry', 'const sessions = createWebSessionRegistry({'],
    ['sessionRegistryDefects', 'session_identity', 'export const UserInfo = sessions.userInfo']
  ),
  'src/runtime/web-session-registry.ts': probes(
    ['sessionRegistryDefects', 'get_user_identity_compare', 'users.user.find(item => String(item.user) === String(user))'],
    ['sessionRegistryDefects', 'add_user_identity_compare', 'const key = String(next.user)'],
    ['sessionRegistryDefects', 'token_list_bound', 'token: [...tokens].slice(-MAX_USER_TOKENS)'],
    ['sessionRegistryDefects', 'token_type_guard', "typeof value === 'string' && value !== 'unknown'"],
    ['sessionRegistryDefects', 'replace_users_in_place', 'users.user = Array.isArray(stored?.user) ? reconcile(stored.user) : []'],
    ['sessionRegistryDefects', 'fresh_authority', 'autho: next.autho'],
    ['sessionRegistryDefects', 'socket_bound', 'session.token !== token']
  ),
  'server/modules/user.js': probes(
    ['unguardedPathSinks', 'guard_import', "from '../../dist/runtime/web-request-guards.js'"],
    ['unguardedPathSinks', 'login_actor_guard', 'const qq = safeActorId(body.qq)'],
    ['weakCredentialMinting', 'session_token_csprng', 'const token = webSessionToken()'],
    ['weakCredentialMinting', 'one_time_code_csprng', 'const otp = webOneTimeCode()'],
    ['weakCredentialMinting', 'one_time_code_ttl', '{ EX: WEB_ONE_TIME_CODE_TTL_SECONDS }'],
    ['weakCredentialMinting', 'one_time_code_rate_gate', 'if (!quickLoginGate.allow(Date.now())) {'],
    ['weakCredentialMinting', 'one_time_code_single_use', "if (await consumeQuickLogin(redis, body.otp)) {"],
    ['weakCredentialMinting', 'cookie_http_only', "const SESSION_COOKIE = { path: '/', httpOnly: true, sameSite: 'lax' }"],
    ['weakCredentialMinting', 'password_change_requires_current', 'if (!current || body.passwd !== current) {'],
    ['missingRejectionReturns', 'delete_user_exists_guard', 'if (fs.existsSync(filepath)) { fs.unlinkSync(filepath) }']
  ),
  'server/modules/prompts.js': probes(
    ['unguardedPathSinks', 'guard_import', "from '../../dist/runtime/web-request-guards.js'"],
    ['unvalidatedPromptNames', 'add_prompt_guard', 'const name = safePromptName(body.prompt)'],
    ['unvalidatedPromptNames', 'use_prompt_guard', 'const promptName = safePromptName(body.prompt)']
  ),
  'utils/prompts.js': probes(
    ['unvalidatedPromptNames', 'sink_guard', 'const safe = safePromptName(name) if (!safe) throw new TypeError'],
    ['unvalidatedPromptNames', 'save_uses_stem', 'const stem = promptFileStem(name)']
  ),
  'apps/prompts.js': probes(
    ['unvalidatedPromptNames', 'shared_title_guard', 'if (!safePromptName(title)) {']
  ),
  'utils/common.js': probes(
    ['unguardedPathSinks', 'user_cache_actor_guard', "const actor = safeActorId(user) if (!actor) throw new TypeError('user cache id is invalid')"]
  ),
  'server/modules/guoba.js': probes(
    ['unboundedOutboundProxy', 'relay_no_redirect', "redirect: 'error'"],
    ['unboundedOutboundProxy', 'relay_allow_list_guard', 'const proxyPath = safeGuobaRelayPath(body.path, method)'],
    ['unboundedOutboundProxy', 'relay_payload_guard', 'if (!safeGuobaRelayPayload(proxyPath, body.data)) {'],
    ['unboundedOutboundProxy', 'proxy_query_guard', 'const query = safeProxyQuery(body.data)'],
    ['missingRejectionReturns', 'relay_non_ok_reply', "if (!response.ok) { reply.send({ state: false, error: '锅巴接口异常' }) return reply }"]
  ),
  'src/runtime/web-request-guards.ts': probes(
    ['unboundedOutboundProxy', 'relay_allow_list_closed', "Object.freeze({ 'api/config/data': Object.freeze(['GET', 'POST']), 'api/home/data': Object.freeze(['GET']), 'api/plugin/list': Object.freeze(['GET']) })"],
    ['unboundedOutboundProxy', 'relay_allow_list_own_property', 'if (!Object.hasOwn(GUOBA_RELAY_ALLOWED_ENDPOINTS, path)) return null'],
    ['unboundedOutboundProxy', 'relay_config_keys_closed', "Object.freeze(['system.bot', 'system.redis', 'system.other'])"],
    ['unboundedOutboundProxy', 'relay_config_key_own_property', "if (!Object.hasOwn(data, 'key')) return false"]
  ),
  'server/modules/web_route.js': probes(
    ['unboundedOutboundProxy', 'prompt_proxy_no_redirect', "redirect: 'error'"],
    ['unauthenticatedEffects', 'prompt_proxy_session_guard', 'if (!UserInfo(request.cookies.token || request.body?.token)) {'],
    ['unboundedOutboundProxy', 'prompt_proxy_path_bound', "if (rest === null || (rest !== '' && safeProxyPath(rest) === null)) {"]
  )
})

/** Every probe is `[category, code, mustNotMatch]`; a match is the finding. */
type Forbidden = readonly [Phase12WebFindingCategory, string, RegExp]

function forbidden (...value: readonly Forbidden[]): readonly Forbidden[] {
  return Object.freeze(value)
}

const FORBIDDEN: Readonly<Record<string, readonly Forbidden[]>> = Object.freeze({
  'server/index.js': forbidden(
    // The retired outbound relay must stay absent, including its old commented call.
    // The local Fastify WebSocket route and cloud transcode checks remain in service.
    ['webSurfaceEdges', 'legacy_credentials', /CHATGPT:(?:BING_TOKENS|TOKEN)\b/],
    ['webSurfaceEdges', 'raw_config_response', /chatConfig:\s*(?:Config\b|\{\s*\.\.\.Config\b)/],
    ['webSurfaceEdges', 'raw_config_change', /\b(?:old|new):\s*(?:Config\[|value\b)/],
    ['webSurfaceEdges', 'media_relay_entry', /\bmediaLink\b/],
    ['webSurfaceEdges', 'media_relay_command', /\bpost_(?:login|command)\b/],
    ['webSurfaceEdges', 'media_relay_client', /(?:\bfrom\s*|\b(?:import|require)\s*\(\s*)['"]ws['"]/],
    ['unguardedPathSinks', 'raw_body_entry_path', /path\.join\([^)]*body\.(entry|code)/],
    ['unguardedPathSinks', 'raw_body_qq_cache', /(getUserData|setUserData)\(body\.qq/],
    ['unauthenticatedEffects', 'empty_account_degradation', /if \(!user\) user = \{ user: '' \}/],
    ['missingRejectionReturns', 'unlink_without_exists', /userData\.chat\.forEach/]
  ),
  'src/runtime/web-session-registry.ts': forbidden(
    ['sessionRegistryDefects', 'always_true_predicate', /find\(user => user === user\)/],
    ['sessionRegistryDefects', 'object_to_string_compare', /findIndex\(user => user === data\.user\)/]
  ),
  'server/modules/user.js': forbidden(
    ['weakCredentialMinting', 'math_random_credentials', /randomString\(/],
    ['weakCredentialMinting', 'milliseconds_as_seconds_ttl', /EX: 60000/],
    ['weakCredentialMinting', 'optional_current_password', /if \(body\.passwd && body\.passwd != userData\.passwd\)/]
  ),
  'utils/prompts.js': forbidden(
    // readPrompts legitimately joins `${name}_example.json` from a directory
    // listing; only the write and unlink sinks must go through the guarded stem.
    ['unvalidatedPromptNames', 'raw_name_path', /path\.join\(promptsDirectory, `\$\{name\}\.txt`\)/]
  ),
  // `relay_without_allow_list`: safeProxyPath alone contains the relay but still
  // reaches every Guoba endpoint, so the relay must use the allow-listed guard.
  'server/modules/guoba.js': forbidden(
    ['unboundedOutboundProxy', 'path_concatenation', /body\.path \+=/],
    ['unboundedOutboundProxy', 'raw_path_fetch', /fetch\(`\$\{local\[0\]\}\/\$\{body\.path\}`/],
    ['unboundedOutboundProxy', 'relay_without_allow_list', /safeProxyPath\(body\.path\)/]
  ),
  'server/modules/web_route.js': forbidden(
    ['missingRejectionReturns', 'redirect_without_return', /^\s+reply\.redirect\(/m]
  )
})

/**
 * Invariants that are not fixes but assumptions the fixes rest on. If any of
 * them changes, the audit's risk model has to be revisited rather than the
 * finding silenced.
 */
const EDGES: Readonly<Record<string, readonly Probe[]>> = Object.freeze({
  'utils/config.js': probes(
    ['webSurfaceEdges', 'toolbox_default_off', 'enableToolbox: false']
  ),
  'server/modules/groupmate_reply_route.js': probes(
    ['webSurfaceEdges', 'render_route_no_store', "'Cache-Control', 'no-store'"],
    ['webSurfaceEdges', 'render_route_csp', "'Content-Security-Policy',"],
    ['webSurfaceEdges', 'render_route_csprng_token', 'const bytes = randomBytes(16)']
  )
})

export async function auditPhase12WebSecurity (
  projectRoot: string,
  options: Phase12WebSecurityAuditOptions = {}
): Promise<Phase12WebSecurityAuditResult> {
  const root = validateRoot(projectRoot)
  const overrides = validateOverrides(options.sourceOverrides)
  const unguardedPathSinks: FindingSet = new Set()
  const unauthenticatedEffects: FindingSet = new Set()
  const weakCredentialMinting: FindingSet = new Set()
  const sessionRegistryDefects: FindingSet = new Set()
  const unvalidatedPromptNames: FindingSet = new Set()
  const unboundedOutboundProxy: FindingSet = new Set()
  const missingRejectionReturns: FindingSet = new Set()
  const webSurfaceEdges: FindingSet = new Set()

  const sources = new Map<string, string | null>()
  const readSource = async (relativePath: string): Promise<string | null> => {
    if (sources.has(relativePath)) return sources.get(relativePath) ?? null
    const override = overrides[relativePath]
    if (override !== undefined) {
      sources.set(relativePath, override)
      return override
    }
    try {
      const source = await readFile(path.join(root, relativePath), 'utf8')
      const value = Buffer.byteLength(source, 'utf8') > MAX_AUDIT_FILE_BYTES ? null : source
      sources.set(relativePath, value)
      return value
    } catch {
      sources.set(relativePath, null)
      return null
    }
  }

  const buckets: Readonly<Record<Phase12WebFindingCategory, FindingSet>> = Object.freeze({
    unguardedPathSinks,
    unauthenticatedEffects,
    weakCredentialMinting,
    sessionRegistryDefects,
    unvalidatedPromptNames,
    unboundedOutboundProxy,
    missingRejectionReturns,
    webSurfaceEdges
  })

  for (const [relativePath, probes] of Object.entries(REQUIRED)) {
    const source = await readSource(relativePath)
    if (source === null) {
      finding(unguardedPathSinks, relativePath, 'missing')
      continue
    }
    const collapsed = flat(source)
    for (const [category, code, expected] of probes) {
      if (collapsed.includes(flat(expected))) continue
      finding(buckets[category], relativePath, code)
    }
  }

  for (const [relativePath, patterns] of Object.entries(FORBIDDEN)) {
    const source = await readSource(relativePath)
    if (source === null) continue
    for (const [category, code, pattern] of patterns) {
      if (!pattern.test(source)) continue
      finding(buckets[category], relativePath, code)
    }
  }

  for (const [relativePath, probes] of Object.entries(EDGES)) {
    const source = await readSource(relativePath)
    if (source === null) {
      finding(webSurfaceEdges, relativePath, 'missing')
      continue
    }
    const collapsed = flat(source)
    for (const [category, code, expected] of probes) {
      if (collapsed.includes(flat(expected))) continue
      finding(buckets[category], relativePath, code)
    }
  }

  const freeze = (value: FindingSet): readonly string[] => Object.freeze([...value].sort())
  const result = {
    unguardedPathSinks: freeze(unguardedPathSinks),
    unauthenticatedEffects: freeze(unauthenticatedEffects),
    weakCredentialMinting: freeze(weakCredentialMinting),
    sessionRegistryDefects: freeze(sessionRegistryDefects),
    unvalidatedPromptNames: freeze(unvalidatedPromptNames),
    unboundedOutboundProxy: freeze(unboundedOutboundProxy),
    missingRejectionReturns: freeze(missingRejectionReturns),
    webSurfaceEdges: freeze(webSurfaceEdges)
  }
  return Object.freeze({
    ...result,
    passed: Object.values(result).every(values => values.length === 0)
  })
}
