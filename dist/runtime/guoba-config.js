import { isDeepStrictEqual, types as utilTypes } from 'node:util';
import { CONFIGURABLE_TOOL_NAMES } from './tools/tool-availability.js';
const CONTENT_LIST_FIELDS = new Set([
    'blockWords',
    'promptBlockWords',
    'bymFuckList'
]);
const IDENTIFIER_LIST_FIELDS = new Set([
    'initiativeChatGroups',
    'bymDisableGroup'
]);
const GROUP_IDENTIFIER_LIST_FIELDS = new Set([
    'semanticSummaryGroups'
]);
const QQ_SCOPE_FIELDS = new Set([
    'whitelist',
    'blacklist'
]);
const QQ_IDENTIFIER_FIELDS = new Set([
    'bymFuckBlacklist'
]);
const TOOL_POLICY_PROFILES = new Set(['compatible', 'safe', 'strict']);
const CROSS_CHANNEL_POLICIES = new Set(['disabled', 'master', 'everyone']);
const OPENAI_COMPATIBILITY_PROFILES = new Set(['standard', 'deepseek']);
const OBSERVABILITY_LEVELS = new Set(['off', 'basic', 'diagnostic']);
const GUOBA_SECRET_MAXIMUM_UTF8_BYTES = 16 * 1_024;
export const PERSONAL_MEMORY_CONFIG_DEFAULTS = Object.freeze({
    personalMemoryRecallMaxItems: 6,
    personalMemoryRecallMaxTokens: 1_200
});
export const GUOBA_MASKED_SECRET_FIELDS = Object.freeze([
    'apiKey',
    'tavilyApiKey',
    'deepseekToolsApiKey',
    'azSerpKey',
    'braveSearchApiKey',
    'amapKey',
    'githubAPIKey',
    'azureTTSKey',
    'sunoSessToken',
    'sunoClientToken'
]);
const GUOBA_MASKED_SECRET_FIELD_SET = new Set(GUOBA_MASKED_SECRET_FIELDS);
// Full-form clients post the displayed value back on every save. Reserve one
// visible marker for credentials and for service URLs that can contain credentials.
const MASK = '••••••••';
const HIDDEN_FIELDS = new Set([
    ...GUOBA_MASKED_SECRET_FIELDS,
    'model', 'openAiBaseUrl', 'deepseekToolsBaseUrl', 'proxy', 'cloudTranscode', 'ttsSpace', 'huggingFaceReverseProxy',
    'emojiBaseURL', 'serverHost', 'viewHost', 'voicevoxSpace', 'extraUrl', 'githubAPI', 'live2dModel'
]);
export function projectAdminConfig(current, supportedKeys) {
    const entries = [];
    for (const key of supportedKeys) {
        if (!Object.hasOwn(current, key))
            continue;
        const value = current[key];
        if (HIDDEN_FIELDS.has(key)) {
            entries.push([key, value ? MASK : '']);
        }
        else if (Array.isArray(value) && value.every(item => typeof item === 'string' || typeof item === 'number')) {
            entries.push([key, [...value]]);
        }
        else if (value === null || ['boolean', 'number', 'string'].includes(typeof value)) {
            entries.push([key, value]);
        }
    }
    return Object.freeze(Object.fromEntries(entries));
}
function keepSetting(key, value) {
    if (!HIDDEN_FIELDS.has(key))
        return false;
    if (value === null || value === undefined)
        return true;
    if (typeof value !== 'string')
        return false;
    return value.trim() === MASK || /^\*{6,}$/.test(value.trim()) ||
        (GUOBA_MASKED_SECRET_FIELD_SET.has(key) && !value.trim());
}
export const RESTART_REQUIRED_CONFIG_FIELDS = new Set([
    'toggleMode',
    'enableToolbox',
    'serverPort',
    'apiKey',
    'openAiBaseUrl',
    'openAiCompatibilityProfile',
    'apiContextWindowTokens',
    'apiMaxToken',
    'defaultTimeoutMs',
    'proxy',
    'headless',
    'chromePath',
    'diskLogEnabled',
    'semanticSummaryGroups',
    'helloInterval',
    'hostImageLinkRefresh',
    'lazyHistoryImages',
    'hostImageLinkProbeBudgetMs'
]);
const SAVED_MESSAGE = '保存成功~';
const RESTART_REQUIRED_MESSAGE = '保存成功；部分模型传输、运行入口、落盘日志或 Chromium 配置将在重启后生效~';
export function guobaConfigSaveMessage(changedFields, priorityMessage = null) {
    if (priorityMessage !== null)
        return priorityMessage;
    for (const field of changedFields) {
        if (RESTART_REQUIRED_CONFIG_FIELDS.has(field))
            return RESTART_REQUIRED_MESSAGE;
    }
    return SAVED_MESSAGE;
}
function splitList(value, separator) {
    const values = Array.isArray(value) ? value : String(value ?? '').split(separator);
    const seen = new Set();
    return values.reduce((result, item) => {
        const normalized = String(item).trim();
        if (normalized && !seen.has(normalized)) {
            seen.add(normalized);
            result.push(normalized);
        }
        return result;
    }, []);
}
function boundedPersonalMemoryInteger(value, maximum) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 ||
        value > maximum || Object.is(value, -0)) {
        throw new TypeError('长期记忆召回预算配置无效。');
    }
    return value;
}
function exactDataEntries(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value) ||
        utilTypes.isProxy(value)) {
        throw new TypeError('Guoba 配置数据无效。');
    }
    const entries = [];
    for (const key of Object.keys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor === undefined || !Object.hasOwn(descriptor, 'value')) {
            throw new TypeError('Guoba 配置数据无效。');
        }
        entries.push(Object.freeze([key, descriptor.value]));
    }
    return Object.freeze(entries);
}
export function buildGuobaConfigPatch(value, options) {
    if (options.current === null || typeof options.current !== 'object' ||
        Array.isArray(options.current))
        throw new TypeError('Guoba 配置数据无效。');
    const supported = new Set(options.supportedKeys);
    const virtual = new Set(options.virtualKeys ?? []);
    const patch = {};
    for (const [key, raw] of exactDataEntries(value)) {
        if (!supported.has(key) && !virtual.has(key))
            continue;
        if (keepSetting(key, raw))
            continue;
        if (HIDDEN_FIELDS.has(key)) {
            if (typeof raw !== 'string' || raw.includes('\0') ||
                Buffer.byteLength(raw, 'utf8') > GUOBA_SECRET_MAXIMUM_UTF8_BYTES) {
                throw new TypeError(GUOBA_MASKED_SECRET_FIELD_SET.has(key) ? 'Guoba 密钥配置无效。' : '服务地址或模型配置无效。');
            }
        }
        patch[key] = normalizeGuobaConfigValue(key, raw);
    }
    // When Guoba saves the unified single-enum reasoning effort without an explicit legacy mode,
    // reset the legacy ThinkingMode flag so an older "disabled" value never shadows the new choice.
    if (Object.hasOwn(patch, 'apiReasoningEffort') && !Object.hasOwn(patch, 'apiThinkingMode')) {
        patch.apiThinkingMode = 'default';
    }
    if (Object.hasOwn(patch, 'bymReasoningEffort') && !Object.hasOwn(patch, 'bymThinkingMode')) {
        patch.bymThinkingMode = 'default';
    }
    // The trigger and keep shares use different bases: the trigger is a share of
    // the available input budget (or an absolute token mark when configured), the
    // keep share is a share of the history present at the fold. A keep value at or
    // above the trigger is therefore a valid, deliberate choice and only the
    // per-field ranges are enforced here.
    return Object.freeze(patch);
}
// The legacy panel has single-field, grouped and whole-form clients. Ignore
// unknown keys without rewriting the ignored real configuration object.
export function buildWebConfigPatch(payload, current, supportedKeys) {
    const supported = new Set(supportedKeys);
    const changed = {};
    for (const [key, raw] of exactDataEntries(payload)) {
        if (!supported.has(key) || !Object.hasOwn(current, key) || key === 'version' ||
            /^live2d/i.test(key) || keepSetting(key, raw))
            continue;
        const previous = current[key];
        if (isDeepStrictEqual(previous, raw))
            continue;
        // Only the Guoba callback runs the trace purge and re-enable barrier.
        if (key === 'observabilityLevel')
            throw new TypeError('请通过锅巴切换可观测性级别。');
        let value = raw;
        if (typeof previous === 'number' && typeof raw === 'string' && raw.trim())
            value = Number(raw);
        if (typeof previous === 'boolean' && (raw === 'true' || raw === 'false'))
            value = raw === 'true';
        if (Array.isArray(previous)) {
            // 旧整表页把两个词表 join(',') 后原样提交。按原显示值比较，避免无关编辑拆开含分隔符的词条。
            if ((key === 'blockWords' || key === 'promptBlockWords') && typeof raw === 'string' &&
                previous.every(item => typeof item === 'string') && raw === previous.join(','))
                continue;
            const list = typeof value === 'string' && (CONTENT_LIST_FIELDS.has(key) || IDENTIFIER_LIST_FIELDS.has(key));
            if (!list && (!Array.isArray(value) || value.some(item => typeof item !== 'string' &&
                !(typeof item === 'number' && Number.isSafeInteger(item)))))
                throw new TypeError('列表设置无效。');
        }
        else if (typeof previous !== typeof value || value === null || typeof value === 'object' ||
            (typeof value === 'number' && !Number.isFinite(value))) {
            throw new TypeError('设置类型无效。');
        }
        if (key === 'serverPort' && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 65535)) {
            throw new TypeError('端口无效。');
        }
        changed[key] = value;
    }
    const patch = buildGuobaConfigPatch(changed, { current, supportedKeys });
    return Object.freeze(Object.fromEntries(Object.entries(patch).filter(([key, value]) => !isDeepStrictEqual(current[key], value))));
}
export function normalizeGuobaConfigValue(key, value) {
    if (key === 'disabledTools') {
        if (!Array.isArray(value) || value.length > CONFIGURABLE_TOOL_NAMES.length ||
            value.some(name => typeof name !== 'string' || !CONFIGURABLE_TOOL_NAMES.includes(name)) ||
            new Set(value).size !== value.length)
            throw new TypeError('隐藏工具列表无效，请选择工具的标准名称。');
        return Object.freeze([...value]);
    }
    if (key === 'participationMode') {
        if (value !== 'legacy' && value !== 'shadow' && value !== 'active')
            throw new TypeError('群参与模式配置无效。');
        return value;
    }
    if (key === 'participationActiveGroups' || key === 'semanticSummaryGroups') {
        if (!Array.isArray(value) || value.length > 64 || value.some(group => typeof group !== 'string' || !/^[1-9]\d{0,19}$/.test(group)) ||
            new Set(value).size !== value.length)
            throw new TypeError('受控参与群列表配置无效。');
        return Object.freeze([...value]);
    }
    if (key === 'aiHeavyFeatureWhitelistGroups' || key === 'cognitionWhitelistGroups' ||
        key === 'stickerWhitelistGroups' || key === 'groupReportWhitelistGroups' ||
        key === 'webPreviewDisableGroups') {
        if (!Array.isArray(value) || value.length > 128 || value.some(group => typeof group !== 'string' || !/^[1-9]\d{0,19}$/.test(group)) ||
            new Set(value).size !== value.length)
            throw new TypeError('高消耗 AI 功能群白名单配置无效，请填入有效群号且勿重复。');
        return Object.freeze([...value]);
    }
    if (key === 'webPreviewIgnoreDomains') {
        if (!Array.isArray(value) || value.length > 128) {
            throw new TypeError('自动预览忽略域名列表无效，最多支持 128 个域名。');
        }
        const normalized = [];
        for (const item of value) {
            if (typeof item !== 'string')
                throw new TypeError('自动预览忽略域名配置无效。');
            const clean = item.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
            if (clean === '' || clean.length > 253 || !/^[a-z0-9.-]+$/.test(clean) || !clean.includes('.')) {
                throw new TypeError('自动预览忽略域名格式无效。');
            }
            normalized.push(clean);
        }
        if (new Set(normalized).size !== normalized.length) {
            throw new TypeError('自动预览忽略域名存在重复项。');
        }
        return Object.freeze(normalized);
    }
    if (key === 'personalMemoryRecallMaxItems') {
        return boundedPersonalMemoryInteger(value, 12);
    }
    if (key === 'personalMemoryRecallMaxTokens') {
        return boundedPersonalMemoryInteger(value, 2_400);
    }
    if (key === 'conversationPreferencesEnabled') {
        if (typeof value !== 'boolean') {
            throw new TypeError('对话偏好开关配置无效。');
        }
        return value;
    }
    if (key === 'stickerLearningEnabled') {
        if (typeof value !== 'boolean') {
            throw new TypeError('群表情包学习开关配置无效。');
        }
        return value;
    }
    if (key === 'stickerPoolScope') {
        if (value !== 'global' && value !== 'group') {
            throw new TypeError('表情池共享范围配置无效。');
        }
        return value;
    }
    const stickerNumericBounds = {
        stickerMaxFileSizeMiB: [1, 32, '单张表情体积上限'],
        stickerMaxCount: [10, 50_000, '表情池最大张数'],
        stickerMaxDiskMiB: [16, 8_192, '表情池最大磁盘占用'],
        stickerPendingTtlDays: [1, 365, '低频待达标表情保留天数'],
        stickerTagMinSightings: [1, 50, '触发打标最少出现次数'],
        stickerTagBatchSize: [1, 64, '攒批触发打标张数'],
        stickerTagBatchIntervalSeconds: [60, 86_400, '未满批定时打标间隔'],
        stickerTagDailyLimit: [1, 10_000, '每日视觉打标上限'],
        stickerSendCooldownSeconds: [0, 86_400, '单群发表情冷却'],
        stickerSendDailyLimitPerGroup: [1, 500, '单群每日发表情上限'],
        stickerSearchLimit: [1, 10, '单次检索返回候选上限']
    };
    const stickerBound = stickerNumericBounds[key];
    if (stickerBound !== undefined) {
        const [min, max, label] = stickerBound;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
            throw new TypeError(`${label}配置无效。`);
        }
        return value;
    }
    if (key === 'cognitionDigestEnabled') {
        if (typeof value !== 'boolean') {
            throw new TypeError('群认知档案开关配置无效。');
        }
        return value;
    }
    const cognitionNumericBounds = {
        cognitionDigestMaxMessages: [20, 5_000, '单群安全分片归纳阈值'],
        cognitionDigestNightlyHour: [0, 23, '每日夜间归纳时间'],
        cognitionDigestMinMessages: [1, 200, '夜间归纳最少消息门槛'],
        cognitionGroupProfileMaxChars: [100, 1500, '单群认知档案字数上限'],
        cognitionMemberProfileMaxChars: [80, 600, '单人画像字数上限'],
        cognitionMaxNotesPerScope: [5, 200, '单作用域显式笔记上限']
    };
    const cognitionBound = cognitionNumericBounds[key];
    if (cognitionBound !== undefined) {
        const [min, max, label] = cognitionBound;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
            throw new TypeError(`${label}配置无效。`);
        }
        return value;
    }
    if (key === 'hostImageLinkRefresh') {
        if (typeof value !== 'boolean') {
            throw new TypeError('历史图片链接续签配置无效。');
        }
        return value;
    }
    if (key === 'preferDeepSeekFetch' || key === 'enableVoiceAsr' || key === 'enableDeepSeekOcr') {
        if (typeof value !== 'boolean') {
            throw new TypeError('DeepSeek 工具开关配置无效。');
        }
        return value;
    }
    if (key === 'deepseekTTSSpeaker') {
        if (value !== 'stella' && value !== 'tide') {
            throw new TypeError('DeepSeek 音色配置无效。');
        }
        return value;
    }
    if (key === 'lazyHistoryImages' || key === 'naturalBubbleSplit' || key === 'enablePokeReply' ||
        key === 'bymSmartGateEnabled' || key === 'groupReportEnabled' || key === 'atMeTrackerEnabled' ||
        key === 'webPreviewEnabled' || key === 'webPreviewAutoInGroup') {
        if (typeof value !== 'boolean') {
            throw new TypeError('聊天交互开关配置无效。');
        }
        return value;
    }
    if (key === 'apiReasoningEffort' || key === 'bymReasoningEffort' ||
        key === 'lightweightReasoningEffort' || key === 'digestReasoningEffort' ||
        key === 'visionReasoningEffort') {
        if (value !== 'none' && value !== 'low' && value !== 'high' && value !== 'max') {
            throw new TypeError('思考强度配置无效，应为 none / low / high / max。');
        }
        return value;
    }
    const interactionBounds = {
        maxVisionImageDimension: [512, 4_096, '视觉识别图片边长上限'],
        messageDebounceMs: [0, 8_000, '连续消息防抖聚合毫秒'],
        pokeCooldownSeconds: [5, 600, '戳一戳回应冷却'],
        pokeBackProbability: [0, 100, '戳一戳反戳概率'],
        bymCooldownSeconds: [0, 600, '随机参与礼貌冷却'],
        bymGateSampleRate: [0, 100, '智能门控预筛采样率'],
        groupReportAutoHour: [0, 23, '群聊日报自动推送小时'],
        webPreviewCooldownSeconds: [0, 600, '群内自动预览冷却']
    };
    const interactionBound = interactionBounds[key];
    if (interactionBound !== undefined) {
        const [min, max, label] = interactionBound;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
            throw new TypeError(`${label}配置无效。`);
        }
        return value;
    }
    if (key === 'hostImageLinkProbeBudgetMs') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) ||
            value < 0 || value > 3_000) {
            throw new TypeError('历史图片链接探测预算配置无效。');
        }
        return value;
    }
    if (key === 'apiContextWindowTokens') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) ||
            value < 0 || value > 16_777_216) {
            throw new TypeError('模型上下文窗口配置无效。');
        }
        return value;
    }
    if (key === 'contextCompactionEnabled') {
        if (typeof value !== 'boolean') {
            throw new TypeError('会话压缩开关配置无效。');
        }
        return value;
    }
    if (key === 'contextCompactionTriggerPercent') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) ||
            value < 1 || value > 99) {
            throw new TypeError('会话压缩触发比例配置无效，应为 1-99。');
        }
        return value;
    }
    if (key === 'contextCompactionTriggerTokens') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) ||
            value < 0 || value > 16_777_216) {
            throw new TypeError('会话压缩触发 Token 配置无效，应为 0-16777216。');
        }
        return value;
    }
    if (key === 'contextCompactionKeepPercent') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) ||
            value < 1 || value > 98) {
            throw new TypeError('会话压缩保留比例配置无效，应为 1-98。');
        }
        return value;
    }
    if (key === 'contextCompactionSummaryMaxChars') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) ||
            value < 200 || value > 20_000) {
            throw new TypeError('历史摘要字符上限配置无效，应为 200-20000。');
        }
        return value;
    }
    if (key === 'contextPrefixCacheIdleMinutes') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) ||
            value < 0 || value > 43_200) {
            throw new TypeError('前缀缓存空闲时间配置无效，应为 0-43200 分钟。');
        }
        return value;
    }
    if (key === 'contextCompactionMinReclaimTokens') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) ||
            value < 0 || value > 1_000_000) {
            throw new TypeError('提前压缩最小回收 Token 配置无效。');
        }
        return value;
    }
    if (key === 'observabilityLevel') {
        if (typeof value !== 'string' || !OBSERVABILITY_LEVELS.has(value)) {
            throw new TypeError('可观测性级别配置无效。');
        }
        return value;
    }
    if (key === 'observationSuccessSampleRate') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) ||
            value < 0 || value > 100) {
            throw new TypeError('成功轨迹采样率配置无效，应为 0-100。');
        }
        return value;
    }
    if (key === 'usageAggregationEnabled') {
        if (typeof value !== 'boolean') {
            throw new TypeError('用量聚合配置无效。');
        }
        return value;
    }
    if (key === 'turnConfirm') {
        if (typeof value !== 'boolean') {
            throw new TypeError('正在思考提示配置无效。');
        }
        return value;
    }
    if (key === 'openAiCompatibilityProfile') {
        if (typeof value !== 'string' || !OPENAI_COMPATIBILITY_PROFILES.has(value)) {
            throw new TypeError('OpenAI API 兼容配置无效。');
        }
        return value;
    }
    const enumBounds = {
        toggleMode: [['at', 'prefix'], '触发方式'],
        serpSource: [['deepseek', 'tavily', 'azure', 'ikechan8370'], '网页搜索来源'],
        imageSearchSource: [['auto', 'tavily', 'brave', 'ikechan8370'], '图片搜索来源'],
        ttsMode: [['deepseek', 'vits-uma-genshin-honkai', 'azure', 'voicevox'], '语音来源'],
        cloudMode: [['url', 'file'], '云端转码传输模式']
    };
    const enumBound = enumBounds[key];
    if (enumBound !== undefined) {
        const [allowed, label] = enumBound;
        if (typeof value !== 'string' || !allowed.includes(value)) {
            throw new TypeError(`${label}配置无效。`);
        }
        return value;
    }
    const schemaIntBounds = {
        defaultTimeoutMs: [1, 300_000, '默认请求超时毫秒'],
        apiMaxToken: [1, 393_216, '最大输出 Token'],
        groupContextLength: [0, 1_000, '群聊上下文条数'],
        conversationPreserveTime: [0, Number.MAX_SAFE_INTEGER, '会话保留秒数'],
        helloProbability: [0, 100, '主动聊天触发概率'],
        helloInterval: [1, 24, '主动聊天间隔小时'],
        greetingDailyPerGroup: [0, 8, '定时问候每群每日上限'],
        proactiveHourlyGlobal: [0, 30, '主动聊天每小时全局上限'],
        bymRate: [0, 100, '随机参与触发概率'],
        bymFuckRecallTime: [1, 3_600, '反击回复撤回秒数'],
        toolVideoMaxMB: [1, 8, '视频下载上限 MB'],
        autoUsePictureThreshold: [1, 1_000_000, '图片回复字数阈值'],
        chatViewWidth: [320, 4_096, '图片回复宽度'],
        chromeTimeoutMS: [1, 300_000, 'Chromium 超时毫秒'],
        ttsAutoFallbackThreshold: [1, 1_000_000, '语音转文字阈值']
    };
    const schemaIntBound = schemaIntBounds[key];
    if (schemaIntBound !== undefined) {
        const [min, max, label] = schemaIntBound;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
            throw new TypeError(`${label}配置无效。`);
        }
        return value;
    }
    const schemaFloatBounds = {
        temperature: [0, 2, '生成温度'],
        cloudDPR: [0.5, 4, '图片渲染 DPR'],
        noiseScale: [0, 1, 'VITS 情感变化'],
        noiseScaleW: [0, 1, 'VITS 音素长度变化'],
        lengthScale: [0.1, 2, 'VITS 语速']
    };
    const schemaFloatBound = schemaFloatBounds[key];
    if (schemaFloatBound !== undefined) {
        const [min, max, label] = schemaFloatBound;
        if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
            throw new TypeError(`${label}配置无效。`);
        }
        return value;
    }
    if (key === 'toolPrivateSendPolicy' || key === 'toolCrossGroupSendPolicy') {
        if (typeof value !== 'string' || !CROSS_CHANNEL_POLICIES.has(value)) {
            throw new TypeError('工具跨会话发送权限配置无效。');
        }
        return value;
    }
    if (key === 'toolPolicyProfile') {
        if (typeof value !== 'string' || !TOOL_POLICY_PROFILES.has(value)) {
            throw new TypeError('工具权限策略配置无效。');
        }
        return value;
    }
    if (key === 'toolApprovalTtlSeconds') {
        return typeof value === 'number' && Number.isFinite(value)
            ? Math.min(Math.max(Math.trunc(value), 30), 300)
            : 120;
    }
    if (CONTENT_LIST_FIELDS.has(key)) {
        return splitList(value, /[,，;；|]/);
    }
    if (IDENTIFIER_LIST_FIELDS.has(key)) {
        return splitList(value, /[,，;；|\s]/);
    }
    if (GROUP_IDENTIFIER_LIST_FIELDS.has(key)) {
        return splitList(value, /[,，;；|\s]/)
            .filter(item => /^[1-9]\d{4,19}$/.test(item));
    }
    if (QQ_SCOPE_FIELDS.has(key)) {
        return splitList(value, /[,，;；|\s]/)
            .filter(item => /^\^?[1-9]\d{4,19}(\^[1-9]\d{4,19})?$/.test(item));
    }
    if (QQ_IDENTIFIER_FIELDS.has(key)) {
        return splitList(value, /[,，;；|\s]/)
            .filter(item => /^[1-9]\d{4,19}$/.test(item));
    }
    return value;
}
