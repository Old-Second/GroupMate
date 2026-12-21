import { access, readFile } from 'node:fs/promises'
import path from 'node:path'

/**
 * Phase 12 web surface security audit.
 *
 * The legacy Fastify management panel (sessions, admin config forms, Guoba
 * relay, prompt proxy, and WebSocket message bridge) has been permanently
 * retired. Only the bounded GroupMate remote picture rendering route under
 * `server/modules/groupmate_reply_route.js` remains.
 *
 * This audit enforces both halves of that invariant:
 * 1. Retired legacy admin modules must stay absent and retired routes/plugins
 *    must not reappear in `server/index.js`.
 * 2. Remaining active surfaces (remote picture rendering, shared prompt/actor
 *    path guards, and default-off `enableToolbox`) must keep their reviewed
 *    security boundaries intact.
 */

export interface Phase12WebSecurityAuditResult {
  /** Request or command fields that become filesystem paths must pass a typed guard. */
  readonly unguardedPathSinks: readonly string[]
  /** Retired unauthenticated or admin-panel effects must not reappear. */
  readonly unauthenticatedEffects: readonly string[]
  /** Weak credential helpers must not reappear on the web surface. */
  readonly weakCredentialMinting: readonly string[]
  /** Retired session registry defects must not reappear. */
  readonly sessionRegistryDefects: readonly string[]
  /** Prompt names become filenames on the QQ command and helper path. */
  readonly unvalidatedPromptNames: readonly string[]
  /** Retired outbound relays and proxies must not reappear. */
  readonly unboundedOutboundProxy: readonly string[]
  /** Missing rejection returns must not reappear. */
  readonly missingRejectionReturns: readonly string[]
  /** Invariants the surface relies on: retired admin modules, default-off toolbox, bounded render route. */
  readonly webSurfaceEdges: readonly string[]
  readonly passed: boolean
}

export interface Phase12WebSecurityAuditOptions {
  readonly sourceOverrides?: Readonly<Record<string, string>>
  readonly absentOverrides?: Readonly<Record<string, boolean>>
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

function validateAbsentOverrides (
  value: Readonly<Record<string, boolean>> | undefined
): Readonly<Record<string, boolean>> {
  if (value === undefined) return Object.freeze({})
  const entries = Object.entries(value).map(([key, present]) => {
    if (typeof present !== 'boolean') throw new TypeError('Phase 12 web audit absent override is invalid')
    return [normalizeRelativePath(key), present] as const
  })
  return Object.freeze(Object.fromEntries(entries))
}

function finding (target: FindingSet, relativePath: string, code: string): void {
  target.add(`${relativePath}:${code}`)
}

function flat (source: string): string {
  return source.replace(/\s+/g, ' ')
}

export type Phase12WebFindingCategory =
  keyof Omit<Phase12WebSecurityAuditResult, 'passed'>

type Probe = readonly [Phase12WebFindingCategory, string, string]

function probes (...value: readonly Probe[]): readonly Probe[] {
  return Object.freeze(value)
}

const RETIRED_MODULES: readonly string[] = Object.freeze([
  'server/modules/web_route.js',
  'server/modules/user.js',
  'server/modules/prompts.js',
  'server/modules/guoba.js',
  'server/modules/setting_view.js',
  'server/modules/user_data.js',
  'src/runtime/web-session-registry.ts'
])

const REQUIRED: Readonly<Record<string, readonly Probe[]>> = Object.freeze({
  'server/index.js': probes(
    ['webSurfaceEdges', 'render_route_registered', 'await server.register(groupMateReplyRoute)']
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
  'src/runtime/web-request-guards.ts': probes(
    ['unboundedOutboundProxy', 'relay_allow_list_closed', "Object.freeze({ 'api/config/data': Object.freeze(['GET', 'POST']), 'api/home/data': Object.freeze(['GET']), 'api/plugin/list': Object.freeze(['GET']) })"],
    ['unboundedOutboundProxy', 'relay_allow_list_own_property', 'if (!Object.hasOwn(GUOBA_RELAY_ALLOWED_ENDPOINTS, path)) return null'],
    ['unboundedOutboundProxy', 'relay_config_keys_closed', "Object.freeze(['system.bot', 'system.redis', 'system.other'])"],
    ['unboundedOutboundProxy', 'relay_config_key_own_property', "if (!Object.hasOwn(data, 'key')) return false"]
  )
})

type Forbidden = readonly [Phase12WebFindingCategory, string, RegExp]

function forbidden (...value: readonly Forbidden[]): readonly Forbidden[] {
  return Object.freeze(value)
}

const FORBIDDEN: Readonly<Record<string, readonly Forbidden[]>> = Object.freeze({
  'server/index.js': forbidden(
    ['webSurfaceEdges', 'legacy_credentials', /CHATGPT:(?:BING_TOKENS|TOKEN)\b/],
    ['webSurfaceEdges', 'raw_config_response', /chatConfig:\s*(?:Config\b|\{\s*\.\.\.Config\b)/],
    ['webSurfaceEdges', 'raw_config_change', /\b(?:old|new):\s*(?:Config\[|value\b)/],
    ['webSurfaceEdges', 'media_relay_entry', /\bmediaLink\b/],
    ['webSurfaceEdges', 'media_relay_command', /\bpost_(?:login|command)\b/],
    ['webSurfaceEdges', 'media_relay_client', /(?:\bfrom\s*|\b(?:import|require)\s*\(\s*)['"]ws['"]/],
    ['unauthenticatedEffects', 'retired_admin_route', /server\.(?:post|get)\(\s*['"]\/(?:sysconfig|saveconfig|cache|cleanCache|page|help|ws|serverTest|login|quick|guobaApi|guobaLogin|addPrompt|deletePrompt|usePrompt|getPromptList|settingView|userData|deleteUser|changePassword)['"]/],
    ['webSurfaceEdges', 'retired_fastify_plugin', /@fastify\/(?:cookie|cors|static|websocket)/],
    ['unguardedPathSinks', 'raw_body_entry_path', /path\.join\([^)]*body\.(entry|code)/],
    ['unguardedPathSinks', 'raw_body_qq_cache', /(getUserData|setUserData)\(body\.qq/],
    ['sessionRegistryDefects', 'retired_bot_broadcast', /Bot\.on\(\s*['"]message['"]/]
  ),
  'utils/prompts.js': forbidden(
    ['unvalidatedPromptNames', 'raw_name_path', /path\.join\(promptsDirectory, `\$\{name\}\.txt`\)/]
  )
})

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
  const absentOverrides = validateAbsentOverrides(options.absentOverrides)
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

  for (const retiredPath of RETIRED_MODULES) {
    let present = false
    if (Object.hasOwn(absentOverrides, retiredPath)) {
      present = absentOverrides[retiredPath] === true
    } else if (Object.hasOwn(overrides, retiredPath)) {
      present = true
    } else {
      try {
        await access(path.join(root, retiredPath))
        present = true
      } catch {
        present = false
      }
    }
    if (present) {
      finding(webSurfaceEdges, retiredPath, 'retired_module_present')
    }
  }

  for (const [relativePath, requiredProbes] of Object.entries(REQUIRED)) {
    const source = await readSource(relativePath)
    if (source === null) {
      finding(unguardedPathSinks, relativePath, 'missing')
      continue
    }
    const collapsed = flat(source)
    for (const [category, code, expected] of requiredProbes) {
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

  for (const [relativePath, edgeProbes] of Object.entries(EDGES)) {
    const source = await readSource(relativePath)
    if (source === null) {
      finding(webSurfaceEdges, relativePath, 'missing')
      continue
    }
    const collapsed = flat(source)
    for (const [category, code, expected] of edgeProbes) {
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
