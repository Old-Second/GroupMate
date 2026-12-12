import { safeActorId } from './web-request-guards.js'

interface WebUser {
  user: string | number
  autho: 'admin' | 'user'
  token: string[]
  label: string
  tiem: string | number
}

interface SessionStore {
  load(): Promise<string | null>
  save(data: string): Promise<unknown>
}

const MAX_USER_TOKENS = 8
function usableToken (value: unknown): value is string {
  return typeof value === 'string' && value !== 'unknown' && value.length > 0 && value.length <= 256 &&
    !/[\s\u0000-\u001f\u007f]/u.test(value)
}

function parseUser (input: unknown): WebUser | null {
  if (!input || typeof input !== 'object') return null
  const { user, autho, token, label, tiem } = input as Partial<WebUser>
  if (!safeActorId(user) || (autho !== 'admin' && autho !== 'user') || !Array.isArray(token)) return null
  const tokens = token.filter(usableToken)
  if (!tokens.length) return null
  return { user: user!, autho, token: tokens, label: typeof label === 'string' ? label : '',
    tiem: typeof tiem === 'string' || typeof tiem === 'number' ? tiem : new Date().toISOString() }
}

/** Merge old duplicate accounts by normalized identity, retaining the newest occurrence of each token. */
function reconcile (rows: readonly unknown[]): WebUser[] {
  const users = new Map<string, WebUser>()
  for (const input of rows) {
    const next = parseUser(input)
    if (!next) continue
    const key = String(next.user)
    const previous = users.get(key)
    // A new admin login must not turn the account's old ordinary sessions into admin sessions.
    const oldTokens = previous?.autho === 'user' && next.autho === 'admin' ? [] : previous?.token ?? []
    const tokens = new Set<string>()
    for (const token of [...oldTokens, ...next.token]) {
      tokens.delete(token)
      tokens.add(token)
    }
    users.set(key, { ...previous, user: previous?.user ?? next.user, autho: next.autho,
      token: [...tokens].slice(-MAX_USER_TOKENS), label: next.label || previous?.label || '',
      tiem: previous?.tiem ?? next.tiem })
  }
  return [...users.values()]
}

export function createWebSessionRegistry (store: SessionStore) {
  const users = { user: [] as WebUser[] }
  let writes: Promise<void> = Promise.resolve()
  function serialize (work: () => Promise<void>) {
    const operation = writes.then(work)
    writes = operation.catch(() => { /* The caller receives the error. Later logins can retry. */ })
    return operation
  }
  function userInfo (token: unknown) {
    if (!usableToken(token)) return undefined
    const match = users.user.find(item => item.token.includes(token))
    if (!match) return undefined
    return { user: match.user, autho: match.autho, label: match.label }
  }
  function getUser (user: unknown) {
    if (!safeActorId(user)) return undefined
    return users.user.find(item => String(item.user) === String(user))
  }
  async function addUser (data: { user: string | number, token: string, autho: WebUser['autho'], label?: string }) {
    const next = parseUser({ ...data, token: [data.token] })
    if (!next) throw new TypeError('invalid web session')
    return serialize(async () => {
      const merged = reconcile([...users.user, next])
      await store.save(JSON.stringify({ user: merged }))
      users.user = merged
    })
  }
  function replaceUsers () {
    return serialize(async () => {
      users.user = []
      const stored = JSON.parse(await store.load() || '{"user":[]}')
      users.user = Array.isArray(stored?.user) ? reconcile(stored.user) : []
    })
  }
  return { users, userInfo, getUser, addUser, replaceUsers }
}

type WebIdentity = Pick<WebUser, 'user' | 'autho' | 'label'>

/** Keep one socket per account. A session must still be valid when an action or a push takes place. */
export function createWebSocketSessions<S extends object> (lookup: (token: string) => WebIdentity | undefined) {
  const bound = new Map<S, { actor: string, token: string }>()
  const active = new Map<string, S>()
  function remove (socket: S) {
    const login = bound.get(socket)
    if (login && active.get(login.actor) === socket) active.delete(login.actor)
    bound.delete(socket)
  }
  function login (socket: S, token: unknown) {
    remove(socket)
    if (!usableToken(token)) return false
    const identity = lookup(token)
    if (!identity) return false
    const actor = String(identity.user)
    const previous = active.get(actor)
    if (previous) remove(previous)
    bound.set(socket, { actor, token })
    active.set(actor, socket)
    return true
  }
  function current (socket: S, token?: unknown) {
    const session = bound.get(socket)
    if (!session || (token !== undefined && session.token !== token)) return undefined
    const user = lookup(session.token)
    if (!user || String(user.user) !== session.actor) {
      remove(socket)
      return undefined
    }
    return user
  }
  function * recipients (sender?: unknown) {
    const actor = safeActorId(sender)
    for (const socket of bound.keys()) {
      const user = current(socket)
      if (user && (user.autho === 'admin' || String(user.user) === actor)) yield socket
    }
  }
  return { login, current, recipients, remove }
}
