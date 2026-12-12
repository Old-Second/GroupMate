import { safeActorId } from './web-request-guards.js';
const MAX_USER_TOKENS = 8;
function usableToken(value) {
    return typeof value === 'string' && value !== 'unknown' && value.length > 0 && value.length <= 256 &&
        !/[\s\u0000-\u001f\u007f]/u.test(value);
}
function parseUser(input) {
    if (!input || typeof input !== 'object')
        return null;
    const { user, autho, token, label, tiem } = input;
    if (!safeActorId(user) || (autho !== 'admin' && autho !== 'user') || !Array.isArray(token))
        return null;
    const tokens = token.filter(usableToken);
    if (!tokens.length)
        return null;
    return { user: user, autho, token: tokens, label: typeof label === 'string' ? label : '',
        tiem: typeof tiem === 'string' || typeof tiem === 'number' ? tiem : new Date().toISOString() };
}
/** Merge old duplicate accounts by normalized identity, retaining the newest occurrence of each token. */
function reconcile(rows) {
    const users = new Map();
    for (const input of rows) {
        const next = parseUser(input);
        if (!next)
            continue;
        const key = String(next.user);
        const previous = users.get(key);
        // A new admin login must not turn the account's old ordinary sessions into admin sessions.
        const oldTokens = previous?.autho === 'user' && next.autho === 'admin' ? [] : previous?.token ?? [];
        const tokens = new Set();
        for (const token of [...oldTokens, ...next.token]) {
            tokens.delete(token);
            tokens.add(token);
        }
        users.set(key, { ...previous, user: previous?.user ?? next.user, autho: next.autho,
            token: [...tokens].slice(-MAX_USER_TOKENS), label: next.label || previous?.label || '',
            tiem: previous?.tiem ?? next.tiem });
    }
    return [...users.values()];
}
export function createWebSessionRegistry(store) {
    const users = { user: [] };
    let writes = Promise.resolve();
    function serialize(work) {
        const operation = writes.then(work);
        writes = operation.catch(() => { });
        return operation;
    }
    function userInfo(token) {
        if (!usableToken(token))
            return undefined;
        const match = users.user.find(item => item.token.includes(token));
        if (!match)
            return undefined;
        return { user: match.user, autho: match.autho, label: match.label };
    }
    function getUser(user) {
        if (!safeActorId(user))
            return undefined;
        return users.user.find(item => String(item.user) === String(user));
    }
    async function addUser(data) {
        const next = parseUser({ ...data, token: [data.token] });
        if (!next)
            throw new TypeError('invalid web session');
        return serialize(async () => {
            const merged = reconcile([...users.user, next]);
            await store.save(JSON.stringify({ user: merged }));
            users.user = merged;
        });
    }
    function replaceUsers() {
        return serialize(async () => {
            users.user = [];
            const stored = JSON.parse(await store.load() || '{"user":[]}');
            users.user = Array.isArray(stored?.user) ? reconcile(stored.user) : [];
        });
    }
    return { users, userInfo, getUser, addUser, replaceUsers };
}
/** Keep one socket per account. A session must still be valid when an action or a push takes place. */
export function createWebSocketSessions(lookup) {
    const bound = new Map();
    const active = new Map();
    function remove(socket) {
        const login = bound.get(socket);
        if (login && active.get(login.actor) === socket)
            active.delete(login.actor);
        bound.delete(socket);
    }
    function login(socket, token) {
        remove(socket);
        if (!usableToken(token))
            return false;
        const identity = lookup(token);
        if (!identity)
            return false;
        const actor = String(identity.user);
        const previous = active.get(actor);
        if (previous)
            remove(previous);
        bound.set(socket, { actor, token });
        active.set(actor, socket);
        return true;
    }
    function current(socket, token) {
        const session = bound.get(socket);
        if (!session || (token !== undefined && session.token !== token))
            return undefined;
        const user = lookup(session.token);
        if (!user || String(user.user) !== session.actor) {
            remove(socket);
            return undefined;
        }
        return user;
    }
    function* recipients(sender) {
        const actor = safeActorId(sender);
        for (const socket of bound.keys()) {
            const user = current(socket);
            if (user && (user.autho === 'admin' || String(user.user) === actor))
                yield socket;
        }
    }
    return { login, current, recipients, remove };
}
