import type { NetworkRequestPolicy } from '../../agent/tools/network-policy.js'
import type { PolicyFetch, PolicyResponse } from './policy-fetch.js'

export const BILIBILI_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
export const BUVID_TTL_MS = 6 * 60 * 60 * 1_000

export interface BuvidCookieCache {
  get(signal?: AbortSignal): Promise<string>
  refresh(signal?: AbortSignal): Promise<string>
}

export function bilibiliHeaders (cookie = ''): Readonly<Record<string, string>> {
  return {
    referer: 'https://www.bilibili.com',
    'user-agent': BILIBILI_BROWSER_UA,
    accept: 'application/json, text/plain, */*',
    ...(cookie !== '' ? { cookie } : {})
  }
}

export function createBuvidCookieCache (
  policyFetch: Pick<PolicyFetch, 'request'>,
  apiOrigin: string,
  apiPolicy: NetworkRequestPolicy
): BuvidCookieCache {
  let cachedCookie = ''
  let cachedExpiresAt = 0

  const fetchCookie = async (signal?: AbortSignal): Promise<string> => {
    try {
      const response: PolicyResponse = await policyFetch.request({
        url: `${apiOrigin}/x/frontend/finger/spi`,
        policy: apiPolicy,
        timeoutMs: 4_000,
        ...(signal === undefined ? {} : { signal }),
        headers: bilibiliHeaders()
      })
      if (response.status < 200 || response.status >= 300) return ''
      const parsed = JSON.parse(Buffer.from(response.body).toString('utf8')) as Record<string, unknown>
      const data = parsed?.data
      if (data === null || typeof data !== 'object') return ''
      const rec = data as Record<string, unknown>
      const b3 = typeof rec.b_3 === 'string' ? rec.b_3 : ''
      const b4 = typeof rec.b_4 === 'string' ? rec.b_4 : ''
      const parts: string[] = []
      if (b3 !== '' && /^[\w.~=-]{8,256}$/.test(b3)) parts.push(`buvid3=${b3}`)
      if (b4 !== '' && /^[\w.~=-]{8,256}$/.test(b4)) parts.push(`buvid4=${b4}`)
      const cookie = parts.join('; ')
      if (cookie !== '') {
        cachedCookie = cookie
        cachedExpiresAt = Date.now() + BUVID_TTL_MS
      }
      return cookie
    } catch {
      return ''
    }
  }

  return Object.freeze({
    async get () {
      return Date.now() < cachedExpiresAt ? cachedCookie : ''
    },
    refresh: fetchCookie
  })
}
