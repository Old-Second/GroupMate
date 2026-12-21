export const DEFAULT_STICKER_RUNTIME_CONFIG = Object.freeze({
    enabled: true,
    poolScope: 'global',
    maxFileSizeMiB: 10,
    maxCount: 5_000,
    maxDiskMiB: 1_536,
    pendingTtlDays: 14,
    tagMinSightings: 3,
    tagBatchSize: 32,
    tagBatchIntervalSeconds: 3_600,
    tagDailyLimit: 1_000,
    sendCooldownSeconds: 180,
    sendDailyLimitPerGroup: 50,
    searchLimit: 5
});
export const STICKER_CONFIG_BOUNDS = Object.freeze({
    maxFileSizeMiB: Object.freeze({ min: 1, max: 32 }),
    maxCount: Object.freeze({ min: 10, max: 50_000 }),
    maxDiskMiB: Object.freeze({ min: 16, max: 8_192 }),
    pendingTtlDays: Object.freeze({ min: 1, max: 365 }),
    tagMinSightings: Object.freeze({ min: 1, max: 50 }),
    tagBatchSize: Object.freeze({ min: 1, max: 64 }),
    tagBatchIntervalSeconds: Object.freeze({ min: 60, max: 86_400 }),
    tagDailyLimit: Object.freeze({ min: 1, max: 10_000 }),
    sendCooldownSeconds: Object.freeze({ min: 0, max: 86_400 }),
    sendDailyLimitPerGroup: Object.freeze({ min: 1, max: 500 }),
    searchLimit: Object.freeze({ min: 1, max: 10 })
});
function boundedInt(value, fallback, min, max) {
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num))
        return fallback;
    const int = Math.floor(num);
    if (int < min)
        return min;
    if (int > max)
        return max;
    return int;
}
export function resolveStickerRuntimeConfig(source) {
    const cfg = source ?? {};
    const scopeRaw = cfg.stickerPoolScope;
    const poolScope = scopeRaw === 'group' ? 'group' : 'global';
    return Object.freeze({
        enabled: cfg.stickerLearningEnabled !== false,
        poolScope,
        maxFileSizeMiB: boundedInt(cfg.stickerMaxFileSizeMiB, DEFAULT_STICKER_RUNTIME_CONFIG.maxFileSizeMiB, STICKER_CONFIG_BOUNDS.maxFileSizeMiB.min, STICKER_CONFIG_BOUNDS.maxFileSizeMiB.max),
        maxCount: boundedInt(cfg.stickerMaxCount, DEFAULT_STICKER_RUNTIME_CONFIG.maxCount, STICKER_CONFIG_BOUNDS.maxCount.min, STICKER_CONFIG_BOUNDS.maxCount.max),
        maxDiskMiB: boundedInt(cfg.stickerMaxDiskMiB, DEFAULT_STICKER_RUNTIME_CONFIG.maxDiskMiB, STICKER_CONFIG_BOUNDS.maxDiskMiB.min, STICKER_CONFIG_BOUNDS.maxDiskMiB.max),
        pendingTtlDays: boundedInt(cfg.stickerPendingTtlDays, DEFAULT_STICKER_RUNTIME_CONFIG.pendingTtlDays, STICKER_CONFIG_BOUNDS.pendingTtlDays.min, STICKER_CONFIG_BOUNDS.pendingTtlDays.max),
        tagMinSightings: boundedInt(cfg.stickerTagMinSightings, DEFAULT_STICKER_RUNTIME_CONFIG.tagMinSightings, STICKER_CONFIG_BOUNDS.tagMinSightings.min, STICKER_CONFIG_BOUNDS.tagMinSightings.max),
        tagBatchSize: boundedInt(cfg.stickerTagBatchSize, DEFAULT_STICKER_RUNTIME_CONFIG.tagBatchSize, STICKER_CONFIG_BOUNDS.tagBatchSize.min, STICKER_CONFIG_BOUNDS.tagBatchSize.max),
        tagBatchIntervalSeconds: boundedInt(cfg.stickerTagBatchIntervalSeconds, DEFAULT_STICKER_RUNTIME_CONFIG.tagBatchIntervalSeconds, STICKER_CONFIG_BOUNDS.tagBatchIntervalSeconds.min, STICKER_CONFIG_BOUNDS.tagBatchIntervalSeconds.max),
        tagDailyLimit: boundedInt(cfg.stickerTagDailyLimit, DEFAULT_STICKER_RUNTIME_CONFIG.tagDailyLimit, STICKER_CONFIG_BOUNDS.tagDailyLimit.min, STICKER_CONFIG_BOUNDS.tagDailyLimit.max),
        sendCooldownSeconds: boundedInt(cfg.stickerSendCooldownSeconds, DEFAULT_STICKER_RUNTIME_CONFIG.sendCooldownSeconds, STICKER_CONFIG_BOUNDS.sendCooldownSeconds.min, STICKER_CONFIG_BOUNDS.sendCooldownSeconds.max),
        sendDailyLimitPerGroup: boundedInt(cfg.stickerSendDailyLimitPerGroup, DEFAULT_STICKER_RUNTIME_CONFIG.sendDailyLimitPerGroup, STICKER_CONFIG_BOUNDS.sendDailyLimitPerGroup.min, STICKER_CONFIG_BOUNDS.sendDailyLimitPerGroup.max),
        searchLimit: boundedInt(cfg.stickerSearchLimit, DEFAULT_STICKER_RUNTIME_CONFIG.searchLimit, STICKER_CONFIG_BOUNDS.searchLimit.min, STICKER_CONFIG_BOUNDS.searchLimit.max)
    });
}
