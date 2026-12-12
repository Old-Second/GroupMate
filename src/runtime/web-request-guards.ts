import { randomBytes } from 'node:crypto'

/**
 * Request guards for the optional Fastify management surface under `server/`.
 *
 * That surface is legacy JavaScript inherited from the upstream plugin and its
 * browser bundle has no source in this repository, so the handlers cannot be
 * redesigned here. What they can do is route every request-controlled value
 * that becomes a filesystem path, a session credential or a proxied URL through
 * one typed guard before use. Each guard is total and fail-closed: it returns
 * `null` for anything it cannot prove safe, and the caller must reject instead
 * of falling through.
 *
 * Tokens come from `node:crypto`. The legacy `randomString` helper in
 * `utils/common.js` draws every character from `Math.random`, which is not a
 * CSPRNG and is measurably biased towards `0` and `1`; it stays in place for
 * non-credential callers but must not mint session or one-time codes.
 */

const BASE36_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'

/** Page and user cache file stems. Legitimate values are `randomString` output or a QQ id. */
export const WEB_CACHE_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
/** QQ identifiers used as user cache file stems. */
export const WEB_ACTOR_ID_PATTERN = /^[0-9]{5,15}$/
export const WEB_SESSION_TOKEN_LENGTH = 32
export const WEB_ONE_TIME_CODE_LENGTH = 6
/** The login DM promises one minute. The legacy call passed 60000 to a seconds field. */
export const WEB_ONE_TIME_CODE_TTL_SECONDS = 60
export const WEB_ONE_TIME_CODE_MIN_INTERVAL_MS = 60_000
export const WEB_PROMPT_NAME_MAX_LENGTH = 64
export const WEB_PROXY_PATH_MAX_LENGTH = 512

export interface OneTimeCodeGate {
  readonly allow: (now: number) => boolean
}

function nonEmptyString (value: unknown, maximumLength: number): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximumLength) return null
  return value
}

/**
 * A cache file stem that cannot traverse: no separator, no dot, bounded length.
 */
export function safeCacheKey (value: unknown): string | null {
  const text = nonEmptyString(value, 64)
  if (text === null || !WEB_CACHE_KEY_PATTERN.test(text)) return null
  return text
}

/** The trailing path segment of a stored cache URL, without its `.json` suffix. */
export function safeCacheKeyFromHref (value: unknown): string | null {
  const text = nonEmptyString(value, 2_048)
  if (text === null) return null
  return safeCacheKey(text.slice(text.lastIndexOf('/') + 1))
}

/**
 * A QQ identifier used as a cache file stem. The host hands these over as either
 * a number or a string, so both are accepted and normalised to text.
 */
export function safeActorId (value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return null
    return safeActorId(String(value))
  }
  const text = nonEmptyString(value, 15)
  if (text === null || !WEB_ACTOR_ID_PATTERN.test(text)) return null
  return text
}

/**
 * A prompt file stem. Prompt names are user-facing and routinely Chinese, so the
 * guard is a rejection list rather than an alphabet: path separators, drive
 * colons, control characters and any leading dot are refused, which is enough to
 * keep `path.join` inside the prompts directory.
 */
export function safePromptName (value: unknown): string | null {
  const text = nonEmptyString(value, WEB_PROMPT_NAME_MAX_LENGTH)
  if (text === null) return null
  const name = text.trim()
  if (name === '' || name.length > WEB_PROMPT_NAME_MAX_LENGTH) return null
  if (/[\u0000-\u001f\u007f/\\:]/.test(name)) return null
  if (name.startsWith('.')) return null
  return name
}

/**
 * A relative path forwarded to the sibling Guoba plugin's local address. Only a
 * contained relative path is accepted: no scheme, no authority, no absolute
 * path and no `..` segment, so the request cannot leave the address the sibling
 * plugin reported. An inline query string is preserved because the legacy panel
 * sends some endpoints that way; a fragment is not, because it never belongs in
 * a server-side fetch.
 */
export function safeProxyPath (value: unknown): string | null {
  const text = nonEmptyString(value, WEB_PROXY_PATH_MAX_LENGTH)
  if (text === null) return null
  if (/[\u0000- \u007f\\#]/.test(text)) return null
  if (text.startsWith('/') || text.includes('://') || text.includes('@')) return null
  const stem = text.split('?', 1)[0] ?? ''
  if (stem.split('/').some(segment => segment === '.' || segment === '..')) return null
  return text
}

/**
 * The Guoba endpoints the frozen panel actually calls, with the methods it uses.
 *
 * `safeProxyPath` keeps the relay inside the address the sibling plugin reports,
 * but it still leaves an authenticated administrator able to reach every Guoba
 * endpoint, including the ones that write other plugins' configuration. The
 * panel itself only needs three, and every call site passes a string literal, so
 * the reachable set is closed and can be enumerated here instead.
 *
 * This list is tied to the committed bundle under `server/static/`. Replacing
 * those assets means re-deriving it, because the repository has neither the
 * panel sources nor a source map to regenerate it from.
 */
export const GUOBA_RELAY_ALLOWED_ENDPOINTS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    'api/config/data': Object.freeze(['GET', 'POST']),
    'api/home/data': Object.freeze(['GET']),
    'api/plugin/list': Object.freeze(['GET'])
  })

/**
 * A relay path that is both contained and on the allow list. The lookup uses
 * `Object.hasOwn` so an inherited member such as `__proto__` cannot pass as an
 * endpoint, and the path must match exactly: an inline query string, which
 * `safeProxyPath` tolerates for other callers, has no allowed endpoint here.
 */
export function safeGuobaRelayPath (value: unknown, method: unknown): string | null {
  const path = safeProxyPath(value)
  if (path === null) return null
  if (method !== 'GET' && method !== 'POST') return null
  if (!Object.hasOwn(GUOBA_RELAY_ALLOWED_ENDPOINTS, path)) return null
  return GUOBA_RELAY_ALLOWED_ENDPOINTS[path]?.includes(method) === true ? path : null
}

/**
 * `api/config/data` names a Guoba configuration section through its `key`
 * parameter, and Guoba's `getConfigData()` hands back a whole plugin's
 * configuration object — credentials included. Allow-listing the endpoint alone
 * would therefore still leave a read-everything path open, so the sections the
 * panel asks for are pinned as well: its own view definitions fix `key` to
 * `system.bot`, `system.redis` or `system.other`. The other two endpoints take
 * no parameters at all.
 */
export const GUOBA_RELAY_CONFIG_ENDPOINT = 'api/config/data'
export const GUOBA_RELAY_ALLOWED_CONFIG_KEYS: readonly string[] =
  Object.freeze(['system.bot', 'system.redis', 'system.other'])

export function safeGuobaRelayPayload (path: unknown, data: unknown): boolean {
  if (typeof path !== 'string') return false
  if (path !== GUOBA_RELAY_CONFIG_ENDPOINT) return data === null || data === undefined
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false
  if (!Object.hasOwn(data, 'key')) return false
  const key = (data as Record<string, unknown>).key
  return typeof key === 'string' && GUOBA_RELAY_ALLOWED_CONFIG_KEYS.includes(key)
}

/** `application/x-www-form-urlencoded` pairs built from a validated flat record. */
export function safeProxyQuery (value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const parameters = new URLSearchParams()
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) return null
    if (entry === null || entry === undefined) continue
    if (typeof entry === 'object') return null
    parameters.append(key, String(entry))
  }
  const query = parameters.toString()
  return query.length > WEB_PROXY_PATH_MAX_LENGTH ? null : query
}

function csprngToken (length: number): string {
  const limit = Math.floor(256 / BASE36_ALPHABET.length) * BASE36_ALPHABET.length
  let token = ''
  while (token.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte >= limit) continue
      token += BASE36_ALPHABET[byte % BASE36_ALPHABET.length]
      if (token.length === length) break
    }
  }
  return token
}

/** A session token with the same shape as the legacy one, from a CSPRNG. */
export function webSessionToken (): string {
  return csprngToken(WEB_SESSION_TOKEN_LENGTH)
}

export function webOneTimeCode (): string {
  return csprngToken(WEB_ONE_TIME_CODE_LENGTH)
}

/**
 * Minimum interval between one-time login codes. `/quick` is unauthenticated and
 * makes the bot send the master a direct message, so without this an outsider
 * can both flood that account and keep a guessable admin code alive.
 */
export function createOneTimeCodeGate (
  minimumIntervalMs: number = WEB_ONE_TIME_CODE_MIN_INTERVAL_MS
): OneTimeCodeGate {
  if (!Number.isFinite(minimumIntervalMs) || minimumIntervalMs < 0) {
    throw new TypeError('one-time code interval is invalid')
  }
  let previous: number | null = null
  return Object.freeze({
    allow (now: number): boolean {
      if (!Number.isFinite(now)) return false
      if (previous !== null && now - previous < minimumIntervalMs) return false
      previous = now
      return true
    }
  })
}

/** Check and consume the exact current code in one Redis operation. A failed guess leaves it intact. */
const CONSUME_QUICK = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`

export async function consumeQuickLogin (redis: {
  eval(script: string, options: { keys: string[], arguments: string[] }): Promise<unknown>
}, code: unknown): Promise<boolean> {
  if (typeof code !== 'string' || !/^[a-z0-9]{6}$/.test(code)) return false
  try {
    const used = await redis.eval(CONSUME_QUICK, { keys: ['CHATGPT:SERVER_QUICK'], arguments: [code] })
    return used === 1
  } catch { return false }
}
