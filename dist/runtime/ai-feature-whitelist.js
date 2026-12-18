export const AI_HEAVY_WHITELIST_CONFIG_KEYS = Object.freeze({
    shared: 'aiHeavyFeatureWhitelistGroups',
    cognition: 'cognitionWhitelistGroups',
    stickers: 'stickerWhitelistGroups',
    groupLearning: 'groupLearningWhitelistGroups'
});
export const AI_HEAVY_WHITELIST_MAX_GROUPS = 128;
const GROUP_ID_PATTERN = /^[1-9]\d{0,19}$/;
function normalizeGroupId(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
        return String(value);
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (GROUP_ID_PATTERN.test(trimmed))
            return trimmed;
    }
    return '';
}
export function normalizeWhitelistGroups(raw) {
    const items = Array.isArray(raw)
        ? raw
        : (typeof raw === 'string'
            ? raw.split(/[\s,，;；]+/u).filter(Boolean)
            : []);
    const out = [];
    const seen = new Set();
    for (const item of items) {
        const id = normalizeGroupId(item);
        if (id === '' || seen.has(id))
            continue;
        seen.add(id);
        out.push(id);
        if (out.length >= AI_HEAVY_WHITELIST_MAX_GROUPS)
            break;
    }
    return Object.freeze(out);
}
/**
 * Resolves the effective group whitelist for an AI-heavy feature:
 * 1. If the feature-specific whitelist is non-empty, it takes precedence (separate control).
 * 2. Else if `aiHeavyFeatureWhitelistGroups` is non-empty, it applies (combined control).
 * 3. Else all groups are allowed (default backward-compatible behavior).
 */
export function resolveEffectiveFeatureWhitelist(config, feature) {
    const cfg = config ?? {};
    const featureKey = AI_HEAVY_WHITELIST_CONFIG_KEYS[feature];
    const featureGroups = normalizeWhitelistGroups(cfg[featureKey]);
    if (featureGroups.length > 0) {
        return Object.freeze({ mode: 'feature', groups: featureGroups });
    }
    const sharedGroups = normalizeWhitelistGroups(cfg[AI_HEAVY_WHITELIST_CONFIG_KEYS.shared]);
    if (sharedGroups.length > 0) {
        return Object.freeze({ mode: 'shared', groups: sharedGroups });
    }
    return Object.freeze({ mode: 'all', groups: Object.freeze([]) });
}
export function isGroupAllowedForAiFeature(config, feature, groupId) {
    const normalized = normalizeGroupId(groupId);
    if (normalized === '')
        return false;
    const resolved = resolveEffectiveFeatureWhitelist(config, feature);
    if (resolved.mode === 'all')
        return true;
    return resolved.groups.includes(normalized);
}
export function formatGroupWhitelistStatus(config, feature, groupId) {
    const resolved = resolveEffectiveFeatureWhitelist(config, feature);
    if (resolved.mode === 'all')
        return '不限群';
    const normalized = normalizeGroupId(groupId);
    const inList = normalized !== '' && resolved.groups.includes(normalized);
    const scopeLabel = resolved.mode === 'feature' ? '独立白名单' : '通用白名单';
    return inList ? `${scopeLabel}内` : `未在${scopeLabel}内`;
}
