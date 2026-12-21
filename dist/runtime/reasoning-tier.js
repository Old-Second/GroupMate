export const REASONING_TIER_EFFORTS = Object.freeze([
    'none', 'low', 'high', 'max'
]);
export const DEFAULT_REASONING_TIER_EFFORTS = Object.freeze({
    chat: 'high',
    bym: 'low',
    lightweight: 'none',
    digest: 'low',
    vision: 'low'
});
export function isReasoningTierEffort(value) {
    return value === 'none' || value === 'low' || value === 'high' || value === 'max';
}
export function normalizeReasoningTierEffort(value, fallback) {
    switch (value) {
        case 'none': return 'none';
        case 'low': return 'low';
        case 'medium':
        case 'high':
        case 'xhigh': return 'high';
        case 'max':
        case 'ultra': return 'max';
        default: return fallback;
    }
}
export function toModelReasoningOptions(effort) {
    if (effort === 'none')
        return Object.freeze({ enabled: false });
    return Object.freeze({ enabled: true, effort: effort });
}
export function resolveReasoningOutputLimit(reasoning, baseLimit, thinkingLimit) {
    return reasoning.enabled ? Math.max(baseLimit, thinkingLimit) : baseLimit;
}
export function resolveLegacyTierReasoning(mode, effort, fallback) {
    if (mode === 'disabled')
        return Object.freeze({ enabled: false });
    if (effort === 'none')
        return Object.freeze({ enabled: false });
    if (mode === 'enabled') {
        const resolved = normalizeReasoningTierEffort(effort, fallback === 'none' ? 'high' : fallback);
        return toModelReasoningOptions(resolved);
    }
    if (effort !== undefined && effort !== null && effort !== '' && effort !== 'default') {
        return toModelReasoningOptions(normalizeReasoningTierEffort(effort, fallback));
    }
    return toModelReasoningOptions(fallback);
}
export function resolveTierReasoningOptions(config, tier) {
    const cfg = config ?? {};
    switch (tier) {
        case 'chat':
            return resolveLegacyTierReasoning(cfg.apiThinkingMode, cfg.apiReasoningEffort, DEFAULT_REASONING_TIER_EFFORTS.chat);
        case 'bym':
            return resolveLegacyTierReasoning(cfg.bymThinkingMode, cfg.bymReasoningEffort, DEFAULT_REASONING_TIER_EFFORTS.bym);
        case 'lightweight':
            return toModelReasoningOptions(normalizeReasoningTierEffort(cfg.lightweightReasoningEffort, DEFAULT_REASONING_TIER_EFFORTS.lightweight));
        case 'digest':
            return toModelReasoningOptions(normalizeReasoningTierEffort(cfg.digestReasoningEffort, DEFAULT_REASONING_TIER_EFFORTS.digest));
        case 'vision':
            return toModelReasoningOptions(normalizeReasoningTierEffort(cfg.visionReasoningEffort, DEFAULT_REASONING_TIER_EFFORTS.vision));
    }
}
