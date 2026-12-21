import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
const MAX_AUDIT_FILE_BYTES = 2 * 1_024 * 1_024;
function normalizeRelativePath(value) {
    if (typeof value !== 'string' || value === '' || path.isAbsolute(value) ||
        value.split('/').includes('..') || value.includes('\u0000')) {
        throw new TypeError('Phase 12 web audit path is invalid');
    }
    return value;
}
function validateRoot(value) {
    if (typeof value !== 'string' || value === '') {
        throw new TypeError('Phase 12 web audit root is invalid');
    }
    return path.resolve(value);
}
function validateOverrides(value) {
    if (value === undefined)
        return Object.freeze({});
    const entries = Object.entries(value).map(([key, source]) => {
        if (typeof source !== 'string')
            throw new TypeError('Phase 12 web audit override is invalid');
        return [normalizeRelativePath(key), source];
    });
    return Object.freeze(Object.fromEntries(entries));
}
function validateAbsentOverrides(value) {
    if (value === undefined)
        return Object.freeze({});
    const entries = Object.entries(value).map(([key, present]) => {
        if (typeof present !== 'boolean')
            throw new TypeError('Phase 12 web audit absent override is invalid');
        return [normalizeRelativePath(key), present];
    });
    return Object.freeze(Object.fromEntries(entries));
}
function finding(target, relativePath, code) {
    target.add(`${relativePath}:${code}`);
}
function flat(source) {
    return source.replace(/\s+/g, ' ');
}
function probes(...value) {
    return Object.freeze(value);
}
const RETIRED_MODULES = Object.freeze([
    'server/modules/web_route.js',
    'server/modules/user.js',
    'server/modules/prompts.js',
    'server/modules/guoba.js',
    'server/modules/setting_view.js',
    'server/modules/user_data.js',
    'src/runtime/web-session-registry.ts'
]);
const REQUIRED = Object.freeze({
    'server/index.js': probes(['webSurfaceEdges', 'render_route_registered', 'await server.register(groupMateReplyRoute)']),
    'utils/prompts.js': probes(['unvalidatedPromptNames', 'sink_guard', 'const safe = safePromptName(name) if (!safe) throw new TypeError'], ['unvalidatedPromptNames', 'save_uses_stem', 'const stem = promptFileStem(name)']),
    'apps/prompts.js': probes(['unvalidatedPromptNames', 'shared_title_guard', 'if (!safePromptName(title)) {']),
    'utils/common.js': probes(['unguardedPathSinks', 'user_cache_actor_guard', "const actor = safeActorId(user) if (!actor) throw new TypeError('user cache id is invalid')"]),
    'src/runtime/web-request-guards.ts': probes(['unboundedOutboundProxy', 'relay_allow_list_closed', "Object.freeze({ 'api/config/data': Object.freeze(['GET', 'POST']), 'api/home/data': Object.freeze(['GET']), 'api/plugin/list': Object.freeze(['GET']) })"], ['unboundedOutboundProxy', 'relay_allow_list_own_property', 'if (!Object.hasOwn(GUOBA_RELAY_ALLOWED_ENDPOINTS, path)) return null'], ['unboundedOutboundProxy', 'relay_config_keys_closed', "Object.freeze(['system.bot', 'system.redis', 'system.other'])"], ['unboundedOutboundProxy', 'relay_config_key_own_property', "if (!Object.hasOwn(data, 'key')) return false"])
});
function forbidden(...value) {
    return Object.freeze(value);
}
const FORBIDDEN = Object.freeze({
    'server/index.js': forbidden(['webSurfaceEdges', 'legacy_credentials', /CHATGPT:(?:BING_TOKENS|TOKEN)\b/], ['webSurfaceEdges', 'raw_config_response', /chatConfig:\s*(?:Config\b|\{\s*\.\.\.Config\b)/], ['webSurfaceEdges', 'raw_config_change', /\b(?:old|new):\s*(?:Config\[|value\b)/], ['webSurfaceEdges', 'media_relay_entry', /\bmediaLink\b/], ['webSurfaceEdges', 'media_relay_command', /\bpost_(?:login|command)\b/], ['webSurfaceEdges', 'media_relay_client', /(?:\bfrom\s*|\b(?:import|require)\s*\(\s*)['"]ws['"]/], ['unauthenticatedEffects', 'retired_admin_route', /server\.(?:post|get)\(\s*['"]\/(?:sysconfig|saveconfig|cache|cleanCache|page|help|ws|serverTest|login|quick|guobaApi|guobaLogin|addPrompt|deletePrompt|usePrompt|getPromptList|settingView|userData|deleteUser|changePassword)['"]/], ['webSurfaceEdges', 'retired_fastify_plugin', /@fastify\/(?:cookie|cors|static|websocket)/], ['unguardedPathSinks', 'raw_body_entry_path', /path\.join\([^)]*body\.(entry|code)/], ['unguardedPathSinks', 'raw_body_qq_cache', /(getUserData|setUserData)\(body\.qq/], ['sessionRegistryDefects', 'retired_bot_broadcast', /Bot\.on\(\s*['"]message['"]/]),
    'utils/prompts.js': forbidden(['unvalidatedPromptNames', 'raw_name_path', /path\.join\(promptsDirectory, `\$\{name\}\.txt`\)/])
});
const EDGES = Object.freeze({
    'utils/config.js': probes(['webSurfaceEdges', 'toolbox_default_off', 'enableToolbox: false']),
    'server/modules/groupmate_reply_route.js': probes(['webSurfaceEdges', 'render_route_no_store', "'Cache-Control', 'no-store'"], ['webSurfaceEdges', 'render_route_csp', "'Content-Security-Policy',"], ['webSurfaceEdges', 'render_route_csprng_token', 'const bytes = randomBytes(16)'])
});
export async function auditPhase12WebSecurity(projectRoot, options = {}) {
    const root = validateRoot(projectRoot);
    const overrides = validateOverrides(options.sourceOverrides);
    const absentOverrides = validateAbsentOverrides(options.absentOverrides);
    const unguardedPathSinks = new Set();
    const unauthenticatedEffects = new Set();
    const weakCredentialMinting = new Set();
    const sessionRegistryDefects = new Set();
    const unvalidatedPromptNames = new Set();
    const unboundedOutboundProxy = new Set();
    const missingRejectionReturns = new Set();
    const webSurfaceEdges = new Set();
    const sources = new Map();
    const readSource = async (relativePath) => {
        if (sources.has(relativePath))
            return sources.get(relativePath) ?? null;
        const override = overrides[relativePath];
        if (override !== undefined) {
            sources.set(relativePath, override);
            return override;
        }
        try {
            const source = await readFile(path.join(root, relativePath), 'utf8');
            const value = Buffer.byteLength(source, 'utf8') > MAX_AUDIT_FILE_BYTES ? null : source;
            sources.set(relativePath, value);
            return value;
        }
        catch {
            sources.set(relativePath, null);
            return null;
        }
    };
    const buckets = Object.freeze({
        unguardedPathSinks,
        unauthenticatedEffects,
        weakCredentialMinting,
        sessionRegistryDefects,
        unvalidatedPromptNames,
        unboundedOutboundProxy,
        missingRejectionReturns,
        webSurfaceEdges
    });
    for (const retiredPath of RETIRED_MODULES) {
        let present = false;
        if (Object.hasOwn(absentOverrides, retiredPath)) {
            present = absentOverrides[retiredPath] === true;
        }
        else if (Object.hasOwn(overrides, retiredPath)) {
            present = true;
        }
        else {
            try {
                await access(path.join(root, retiredPath));
                present = true;
            }
            catch {
                present = false;
            }
        }
        if (present) {
            finding(webSurfaceEdges, retiredPath, 'retired_module_present');
        }
    }
    for (const [relativePath, requiredProbes] of Object.entries(REQUIRED)) {
        const source = await readSource(relativePath);
        if (source === null) {
            finding(unguardedPathSinks, relativePath, 'missing');
            continue;
        }
        const collapsed = flat(source);
        for (const [category, code, expected] of requiredProbes) {
            if (collapsed.includes(flat(expected)))
                continue;
            finding(buckets[category], relativePath, code);
        }
    }
    for (const [relativePath, patterns] of Object.entries(FORBIDDEN)) {
        const source = await readSource(relativePath);
        if (source === null)
            continue;
        for (const [category, code, pattern] of patterns) {
            if (!pattern.test(source))
                continue;
            finding(buckets[category], relativePath, code);
        }
    }
    for (const [relativePath, edgeProbes] of Object.entries(EDGES)) {
        const source = await readSource(relativePath);
        if (source === null) {
            finding(webSurfaceEdges, relativePath, 'missing');
            continue;
        }
        const collapsed = flat(source);
        for (const [category, code, expected] of edgeProbes) {
            if (collapsed.includes(flat(expected)))
                continue;
            finding(buckets[category], relativePath, code);
        }
    }
    const freeze = (value) => Object.freeze([...value].sort());
    const result = {
        unguardedPathSinks: freeze(unguardedPathSinks),
        unauthenticatedEffects: freeze(unauthenticatedEffects),
        weakCredentialMinting: freeze(weakCredentialMinting),
        sessionRegistryDefects: freeze(sessionRegistryDefects),
        unvalidatedPromptNames: freeze(unvalidatedPromptNames),
        unboundedOutboundProxy: freeze(unboundedOutboundProxy),
        missingRejectionReturns: freeze(missingRejectionReturns),
        webSurfaceEdges: freeze(webSurfaceEdges)
    };
    return Object.freeze({
        ...result,
        passed: Object.values(result).every(values => values.length === 0)
    });
}
