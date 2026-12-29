import { configText, configBoolean, configInteger, configNumber, configStringList } from './yunzai-bridge-config.js';
import { resolveTierReasoningOptions } from './reasoning-tier.js';
import { GROUP_CONTEXT_FETCH_BUFFER, MAX_GROUP_CONTEXT_FETCH_ITEMS, MAX_GROUP_CONTEXT_ITEMS, projectGroupContext, runtimeIdentityItem } from './yunzai-context-projection.js';
import { MAX_CONFIGURED_OUTPUT_TOKENS, compatibilityConfig, effectiveModelCapabilityOverride, projectYunzaiRequest, providerConfigurationError } from './yunzai-request-projection.js';
import { observeMemoryTurn } from './observability/memory-turn.js';
import { noteMemoryActivity } from './observability/memory-activity.js';
import { captureSceneDependency, sceneBoundary, combineBoundaries } from './SceneBoundary.js';
import { memoryContextBoundary, changedContextError, captureMemoryContextProof, provenMemoryContextBoundary } from './MemoryContextBoundary.js';
import { randomUUID } from 'node:crypto';
import { AgentError, serializeAgentError } from '../agent/contracts/error.js';
import { ContextEngine } from '../agent/context/context-engine.js';
import { projectMemoryRetrievalContextOutcomeV2 } from '../agent/memory/memory-context-projection.js';
import { RedisContextArtifactStore } from '../agent/context/redis-context-artifact-store.js';
import { ModelProviderError, parseProviderRequestMetadata } from '../agent/model/model-adapter.js';
import { RunAdmission } from '../agent/run/run-admission.js';
import { createDefaultRunBudget } from '../agent/run/run-budget.js';
import { RunEngine } from '../agent/run/run-engine.js';
import { detachedRunContentSnapshot } from '../agent/run/run-content-journal.js';
import { DEFAULT_SUCCESS_SAMPLE_RATE_PERCENT, MAXIMUM_SUCCESS_SAMPLE_RATE_PERCENT } from '../agent/run/run-observation.js';
import { RUN_RESOURCE_LIMITS } from '../agent/run/run-limits.js';
import { createRequestRef } from '../agent/run/run-reference.js';
import { RedisRunStore } from '../agent/run/redis-run-store.js';
import { ToolScheduler } from '../agent/run/tool-scheduler.js';
import { RedisAgentSessionStore } from '../agent/session/redis-agent-session-store.js';
import { AgentService } from './agent-service.js';
import { HostImageLinkService } from './host-image-link-service.js';
import { HostImageLinkFetchProbe, YunzaiHostImageLinkKeySource } from './yunzai-host-image-link-adapter.js';
import { beginRequestObservation, createRequestObservationDraft } from './request-observation.js';
import { GroupHistoryReadCoordinator } from './group-history-read-coordinator.js';
import { createAgentRunLog } from './safe-chat-logging.js';
import { resolveForwardToolDetailsSetting } from './config-persistence.js';
import { TerminalFactCollector } from './terminal-fact-collector.js';
import { conversationPreferenceContextItem, conversationPreferencesEnabled, createRedisConversationPreferenceStore } from './conversation-preferences.js';
import { RedisApprovalReferenceIndex, RunApprovalRouter, projectYunzaiApprovalReply } from './run-approval-router.js';
import { ordinaryProfile, proactiveProfile, RECOVERED_LEGACY_PROFILE } from './presentation/presentation-profile.js';
import { createPendingIndicatorConfigPort } from './presentation/pending-indicator-config.js';
import { PendingIndicatorPresenter } from './presentation/pending-indicator-presenter.js';
import { createPresentationSettingsPort } from './presentation/presentation-settings.js';
import { createYunzaiOutboundPortFactory, deliverWithDefiniteRetry } from './presentation/yunzai-outbound-port.js';
import { materializeYunzaiForwardMessage } from './presentation/yunzai-forward-message.js';
import { materializeYunzaiMagicSegment } from './presentation/yunzai-magic-segment.js';
import { plainTextPart } from './presentation/text-presentation.js';
import { PLAIN_TEXT_PRESENTATION_HOOKS } from './runtime-presentation-hooks.js';
import { createRunPresentationLifecycle } from './run-presentation-lifecycle.js';
import { formatTurnStickerCandidates } from './stickers/sticker-service.js';
import { createYunzaiToolRuntimeBridge } from './tools/yunzai-tool-runtime.js';
import { PolicyFetch } from './tools/policy-fetch.js';
import { adaptYunzaiRequest } from './yunzai-request-adapter.js';
export { resolveConfiguredModelCapabilityOverride } from './yunzai-request-projection.js';
const DEFAULT_BRIDGE_MEMBER_FRESHNESS_MS = 30_000;
const DEFAULT_BRIDGE_TOOL_MEMBER_FRESHNESS_MS = 15_000;
export class AgentServiceBridge {
    #service;
    constructor(service) {
        this.#service = service;
    }
    get conversations() {
        return this.#service.conversations;
    }
    async handle(request, options = {}) {
        return await this.#service.handle(request, options);
    }
    async handleEphemeral(request, options = {}) {
        return await this.#service.handleEphemeral(request, options);
    }
    async resume(runId, options = {}) {
        return await this.#service.resume(runId, options);
    }
    async cancel(runId, reason = 'user_cancelled') {
        return await this.#service.cancel(runId, reason);
    }
    shutdown(reason = 'process_shutdown') {
        return this.#service.shutdown(reason);
    }
    async pendingApproval(runId, approvalId) {
        return await this.#service.pendingApproval(runId, approvalId);
    }
    async displayApproval(input) {
        return await this.#service.displayApproval(input);
    }
    async presentationContext(runId) {
        return await this.#service.presentationContext(runId);
    }
    async decideApproval(input, options = {}) {
        return await this.#service.decideApproval(input, options);
    }
}
export function resolveYunzaiGroupHistoryCursor(event) {
    const seqCandidate = event.message_seq ?? event.seq;
    if (seqCandidate !== undefined && seqCandidate !== null) {
        if (typeof seqCandidate === 'number') {
            return Number.isSafeInteger(seqCandidate) && seqCandidate >= 0 ? seqCandidate : 0;
        }
        if (typeof seqCandidate === 'string') {
            const normalized = seqCandidate.trim();
            if (normalized === '' || /^-\d+$/.test(normalized))
                return 0;
            return normalized;
        }
        return 0;
    }
    const messageId = event.message_id;
    if (typeof messageId === 'string') {
        const normalized = messageId.trim();
        // OneBot v11 / NapCat numeric message_id values are signed 32-bit hashes, not message_seq cursors.
        if (normalized === '' || /^-?\d+$/.test(normalized))
            return 0;
        return normalized;
    }
    return 0;
}
function groupHistoryIdentifier(value) {
    if (typeof value !== 'string' && typeof value !== 'number')
        return null;
    const normalized = String(value);
    return normalized.length > 0 && !normalized.includes('\0') &&
        Buffer.byteLength(normalized, 'utf8') <= 128
        ? normalized
        : null;
}
function groupHistoryReadKey(options, event) {
    const botId = groupHistoryIdentifier(options.getBotId(event));
    const groupId = groupHistoryIdentifier(event.group_id);
    return botId === null || groupId === null ? null : `${botId}\0${groupId}`;
}
const GROUP_HISTORY_DIAGNOSTIC_EVENT = 'groupmate.group_history.fail_open';
const PERSONAL_MEMORY_DIAGNOSTIC_EVENT = 'groupmate.personal_memory.recall';
function reportGroupHistoryDiagnostic(options, code) {
    try {
        options.logger?.info?.(Object.freeze({
            event: GROUP_HISTORY_DIAGNOSTIC_EVENT,
            code
        }));
    }
    catch {
        // Diagnostics must not alter group history fail-open behavior.
    }
}
function reportPersonalMemoryDiagnostic(options, code) {
    try {
        options.logger?.info?.(Object.freeze({
            event: PERSONAL_MEMORY_DIAGNOSTIC_EVENT,
            code
        }));
    }
    catch {
        // Memory diagnostics cannot alter ordinary reply fail-open behavior.
    }
}
async function loadPersonalMemoryContext(source, options, request, runtime, signal, freshAuthority = false) {
    if (runtime.messageEvidence.currentRequestText === '')
        return Object.freeze([]);
    if (!source && !freshAuthority) {
        const disabled = options.config.cognitionDigestEnabled === false || options.config.personalMemoryMode === 'off';
        const outcome = disabled ? 'recallOff' : 'recallFailed';
        noteMemoryActivity(options.memoryActivity?.record, 'personal', outcome);
        if (runtime.event.isGroup === true)
            noteMemoryActivity(options.memoryActivity?.record, 'group', outcome);
    }
    return await resolveYunzaiPersonalMemoryContextV1(Object.freeze({
        source,
        recallInput: Object.freeze({
            request,
            event: runtime.event,
            messageEvidence: runtime.messageEvidence,
            queryText: runtime.messageEvidence.currentRequestText,
            ...(freshAuthority ? { freshAuthority: true } : {})
        }),
        onDiagnostic: code => { reportPersonalMemoryDiagnostic(options, code); }
    }), signal);
}
export async function resolveYunzaiPersonalMemoryContextV1(input, signal) {
    if (signal.aborted)
        throw new DOMException('operation was aborted', 'AbortError');
    if (input.source === undefined)
        return Object.freeze([]);
    const diagnose = (code) => {
        try {
            input.onDiagnostic?.(code);
        }
        catch { }
    };
    let raw;
    try {
        raw = await input.source.recall(input.recallInput, signal);
    }
    catch {
        if (signal.aborted)
            throw new DOMException('operation was aborted', 'AbortError');
        diagnose('source_unavailable');
        return Object.freeze([]);
    }
    if (signal.aborted)
        throw new DOMException('operation was aborted', 'AbortError');
    try {
        const projection = projectMemoryRetrievalContextOutcomeV2(raw);
        if (projection.result.status !== 'completed') {
            diagnose(`${projection.result.status}_${projection.result.reason}`);
        }
        return projection.items;
    }
    catch {
        diagnose('result_invalid');
        return Object.freeze([]);
    }
}
const RECOVERED_LEGACY_SETTINGS = Object.freeze({
    schemaVersion: 1,
    quoteReply: false,
    enableRobotAt: false,
    enableMarkdown: false,
    enableSuggestedResponses: false,
    forwardReasoning: false,
    forwardToolDetails: false,
    blockWords: Object.freeze([]),
    promptBlockWords: Object.freeze([]),
    tts: Object.freeze({
        enabled: false,
        mode: 'vits-uma-genshin-honkai',
        activeVoice: 'default',
        alsoSendText: false,
        autoFallbackThreshold: 299,
        filter: null,
        azureEmotionEnabled: false
    }),
    picture: Object.freeze({
        userEnabled: false,
        autoEnabled: false,
        autoThreshold: 1_200,
        deviceScaleFactor: 1,
        closeBrowserAfterRender: true,
        showQRCode: false,
        live2d: null
    })
});
function presentationProfile(route, settings) {
    if (route.requestKind === 'ordinary_chat') {
        return ordinaryProfile({
            forcePicture: route.presentationIntent.forcePicture,
            quoteCurrentRequest: settings.quoteReply && route.requestMessageId !== undefined &&
                route.sessionAddress.scope.kind !== 'private'
        });
    }
    if (route.requestKind === 'proactive_chat') {
        return proactiveProfile({ recallAfterMs: route.presentationIntent.recallAfterMs });
    }
    return RECOVERED_LEGACY_PROFILE;
}
export async function buildApprovalPresentationInput(input) {
    if (input.context.runRef !== input.result.runRef) {
        throw new TypeError('approval presentation run reference is invalid');
    }
    const route = input.context.route;
    const settings = route.requestKind === 'legacy_unknown'
        ? RECOVERED_LEGACY_SETTINGS
        : await input.settings.load(route.actorId);
    const common = {
        result: input.result,
        sessionPersistence: input.result.sessionPersistence,
        settings,
        citationForwards: Object.freeze([]),
        suggestions: Object.freeze([]),
        hooks: PLAIN_TEXT_PRESENTATION_HOOKS
    };
    if (route.requestKind === 'ordinary_chat') {
        return Object.freeze({
            ...common,
            route,
            profile: presentationProfile(route, settings)
        });
    }
    if (route.requestKind === 'proactive_chat') {
        return Object.freeze({
            ...common,
            route,
            profile: presentationProfile(route, settings)
        });
    }
    return Object.freeze({
        ...common,
        route,
        profile: RECOVERED_LEGACY_PROFILE
    });
}
function outboundResource(resource) {
    if (resource.kind === 'buffer') {
        return `base64://${Buffer.from(resource.data).toString('base64')}`;
    }
    return resource.kind === 'remote_url' ? resource.url : resource.path;
}
function outboundAtom(segment, atom) {
    if (atom.kind === 'text')
        return atom.text;
    if (atom.kind === 'at') {
        const target = atom.target === 'all' ? 'all' : atom.target.userId;
        return typeof segment.at === 'function'
            ? Reflect.apply(segment.at, segment, [target])
            : { type: 'at', qq: target };
    }
    if (atom.kind === 'face') {
        return typeof segment.face === 'function'
            ? Reflect.apply(segment.face, segment, [atom.faceId])
            : { type: 'face', id: atom.faceId };
    }
    return typeof segment.markdown === 'function'
        ? Reflect.apply(segment.markdown, segment, [atom.markdown])
        : { type: 'markdown', data: { content: atom.markdown } };
}
async function outboundValue(receiver, segment, part) {
    if (part.media === 'text') {
        const values = part.atoms.map(atom => outboundAtom(segment, atom));
        if (part.buttons !== undefined)
            values.push({ type: 'button', content: part.buttons });
        return values.length === 1 ? values[0] : values;
    }
    if (part.media === 'picture') {
        const file = outboundResource(part.resource);
        const isSticker = part.resource.kind === 'local_path' && part.resource.asface === true;
        if (isSticker) {
            if (typeof segment.image === 'function') {
                const seg = Reflect.apply(segment.image, segment, [file]);
                if (seg !== null && typeof seg === 'object') {
                    return { ...seg, asface: true, sub_type: 1, summary: '[动画表情]' };
                }
            }
            return { type: 'image', file, asface: true, sub_type: 1, summary: '[动画表情]' };
        }
        return typeof segment.image === 'function'
            ? Reflect.apply(segment.image, segment, [file])
            : { type: 'image', file };
    }
    if (part.media === 'voice') {
        return typeof segment.record === 'function'
            ? Reflect.apply(segment.record, segment, [part.hostRecord ?? outboundResource(part.resource)])
            : { type: 'record', file: part.hostRecord ?? outboundResource(part.resource) };
    }
    if (part.media === 'video') {
        return typeof segment.video === 'function'
            ? Reflect.apply(segment.video, segment, [outboundResource(part.resource)])
            : { type: 'video', file: outboundResource(part.resource) };
    }
    if (part.media === 'music') {
        return typeof segment.music === 'function'
            ? Reflect.apply(segment.music, segment, [part.provider, part.id])
            : { type: 'music', platform: part.provider, id: part.id };
    }
    if (part.media === 'dice')
        return materializeYunzaiMagicSegment(segment, 'dice');
    if (part.media === 'rps')
        return materializeYunzaiMagicSegment(segment, 'rps', part.value);
    return await materializeYunzaiForwardMessage(receiver, part);
}
export function createApprovalOutboundPortFactory(input) {
    const host = Object.freeze({
        async forTarget(target) {
            const bot = await input.botPicker.pick(target.botId);
            if (bot === null)
                return null;
            const receiver = target.scope.kind === 'group'
                ? await bot.pickGroup?.(target.scope.groupId)
                : await bot.pickFriend?.(target.scope.userId);
            if (receiver === null || typeof receiver !== 'object')
                return null;
            const record = receiver;
            if (typeof record.sendMsg !== 'function')
                return null;
            return Object.freeze({
                dispatch: async (part) => await Reflect.apply(record.sendMsg, receiver, [await outboundValue(receiver, input.segment(), part)]),
                recall: async (messageId) => typeof record.recallMsg === 'function'
                    ? await Reflect.apply(record.recallMsg, receiver, [messageId])
                    : false
            });
        }
    });
    return createYunzaiOutboundPortFactory(host);
}
function presentationTraceSettings(config) {
    const forwardReasoning = configBoolean(config, 'forwardReasoning', true);
    return Object.freeze({
        forwardReasoning,
        forwardToolDetails: resolveForwardToolDetailsSetting(config.forwardToolDetails, forwardReasoning)
    });
}
function presentationSettingsSource(options) {
    return Object.freeze({
        loadUserJson: async (actorId) => await options.redis.get(`CHATGPT:USER:${actorId}`),
        currentSafeConfig: () => Object.freeze({
            quoteReply: configBoolean(options.config, 'quoteReply', true),
            enableRobotAt: configBoolean(options.config, 'enableRobotAt', true),
            enableMd: configBoolean(options.config, 'enableMd', false),
            enableSuggestedResponses: configBoolean(options.config, 'enableSuggestedResponses', false),
            ...presentationTraceSettings(options.config),
            blockWords: configStringList(options.config, 'blockWords'),
            promptBlockWords: configStringList(options.config, 'promptBlockWords'),
            defaultUsePicture: configBoolean(options.config, 'defaultUsePicture', false),
            defaultUseTTS: configBoolean(options.config, 'defaultUseTTS', false),
            defaultTTSRole: configText(options.config, 'defaultTTSRole'),
            azureTTSSpeaker: configText(options.config, 'azureTTSSpeaker'),
            voicevoxTTSSpeaker: configText(options.config, 'voicevoxTTSSpeaker'),
            deepseekTTSSpeaker: configText(options.config, 'deepseekTTSSpeaker') || 'stella',
            ttsMode: options.config.ttsMode === 'azure' || options.config.ttsMode === 'voicevox' || options.config.ttsMode === 'deepseek'
                ? options.config.ttsMode
                : 'vits-uma-genshin-honkai',
            alsoSendText: configBoolean(options.config, 'alsoSendText', false),
            ttsAutoFallbackThreshold: configInteger(options.config, 'ttsAutoFallbackThreshold', 299, 1, 24_000),
            ttsRegex: configText(options.config, 'ttsRegex'),
            enhanceAzureTTSEmotion: configBoolean(options.config, 'enhanceAzureTTSEmotion', false),
            autoUsePicture: configBoolean(options.config, 'autoUsePicture', true),
            autoUsePictureThreshold: configInteger(options.config, 'autoUsePictureThreshold', 1_200, 1, 24_000),
            cloudDPR: configNumber(options.config, 'cloudDPR', 0.5, 4) ?? 1,
            closeBrowserAfterRender: configBoolean(options.config, 'closeBrowserAfterRender', true),
            showQRCode: configBoolean(options.config, 'showQRCode', true),
            // Live2D decorator is unavailable; stop forwarding active live2d flags while preserving saved keys.
            live2d: false,
            live2dModel: configText(options.config, 'live2dModel'),
            live2dOption_scale: configNumber(options.config, 'live2dOption_scale', 0, 10) ?? 0.1,
            live2dOption_positionX: configNumber(options.config, 'live2dOption_positionX', -4_096, 4_096) ?? 0,
            live2dOption_positionY: configNumber(options.config, 'live2dOption_positionY', -4_096, 4_096) ?? 0,
            live2dOption_rotation: configNumber(options.config, 'live2dOption_rotation', -360, 360) ?? 0,
            live2dOption_alpha: configNumber(options.config, 'live2dOption_alpha', 0, 1) ?? 1
        })
    });
}
async function loadGroupContext(options, event, requestId, createdAt, enabled, references, readGroupHistory) {
    if (!enabled || event.isGroup !== true || readGroupHistory === undefined) {
        return Object.freeze([]);
    }
    const limit = configInteger(options.config, 'groupContextLength', 50, 1, MAX_GROUP_CONTEXT_ITEMS);
    try {
        const fetchLimit = Math.min(MAX_GROUP_CONTEXT_FETCH_ITEMS, Math.max(MAX_GROUP_CONTEXT_ITEMS, limit + GROUP_CONTEXT_FETCH_BUFFER));
        const history = await readGroupHistory(event, fetchLimit);
        return projectGroupContext(history, limit, requestId, createdAt, references);
    }
    catch {
        options.logger?.warn?.('获取群聊上下文失败，本次运行不携带群聊历史。');
        return Object.freeze([]);
    }
}
function failedEnvelope(runId, error, context) {
    const normalized = error instanceof AgentError
        ? error
        : error instanceof ModelProviderError
            ? error
            : new AgentError({
                code: 'internal_error',
                stage: 'agent.bridge',
                retryable: false,
                userMessage: '处理请求时出现异常，请稍后重试。',
                cause: error
            });
    return Object.freeze({
        kind: 'failed',
        runId,
        runRef: 'unavailable',
        error: serializeAgentError(normalized),
        terminal: null,
        requestObservationDraft: createRequestObservationDraft({
            context,
            runRef: 'unavailable',
            outcome: 'failed_request_validation',
            admissionRejectionReason: 'not_applicable',
            queueDurationMs: 'not_attempted',
            sessionLoadDurationMs: 'not_attempted',
            sessionSaveDurationMs: 'not_attempted',
            terminalObservationId: 'not_attempted'
        }),
        sessionPersistence: 'not_attempted'
    });
}
function shutdownEnvelope(runId, context) {
    return Object.freeze({
        kind: 'cancelled',
        runId,
        runRef: 'unavailable',
        reason: 'process_shutdown',
        terminal: null,
        requestObservationDraft: createRequestObservationDraft({
            context,
            runRef: 'unavailable',
            outcome: 'rejected_admission',
            admissionRejectionReason: 'queue_aborted',
            queueDurationMs: 'unavailable',
            sessionLoadDurationMs: 'not_attempted',
            sessionSaveDurationMs: 'not_attempted',
            terminalObservationId: 'not_attempted'
        }),
        sessionPersistence: 'not_attempted'
    });
}
function safeMonotonicNow(clock) {
    try {
        const value = clock();
        return value === 'unavailable' ||
            (Number.isSafeInteger(value) && Number(value) >= 0)
            ? value
            : 'unavailable';
    }
    catch {
        return 'unavailable';
    }
}
function approvalText(interruption, ttlSeconds) {
    const parameters = interruption.keyParameters.length === 0
        ? '无'
        : interruption.keyParameters.join('；');
    return [
        '此操作需要确认：',
        `动作：${interruption.action}`,
        `目标：${interruption.target}`,
        `关键参数：${parameters}`,
        `请在 ${ttlSeconds} 秒内引用本消息回复“确认”或“拒绝”。`
    ].join('\n');
}
export class YunzaiAgentServiceBridge {
    #options;
    #bridge;
    #router;
    #toolRuntime;
    #prepared;
    #approvalTimers = new Map();
    #outboundFactory;
    #onApprovalOutcome;
    #rememberBot;
    #now;
    #generateId;
    #createRequestRef;
    #monotonicNow;
    #requestJournal;
    #groupHistory;
    #preferences;
    #approvalDisplays = 0;
    #approvalDisplaysIdle;
    #resolveApprovalDisplaysIdle;
    #shuttingDown = false;
    #shutdownPromise;
    constructor(input) {
        this.#options = input.options;
        this.#bridge = input.bridge;
        this.#router = input.router;
        this.#toolRuntime = input.toolRuntime;
        this.#prepared = input.prepared;
        this.#outboundFactory = input.outboundFactory;
        this.#onApprovalOutcome = input.onApprovalOutcome;
        this.#rememberBot = input.rememberBot;
        this.#now = input.options.now ?? (() => new Date());
        this.#generateId = input.options.generateId ?? randomUUID;
        this.#createRequestRef = input.options.createRequestRef ?? createRequestRef;
        this.#monotonicNow = input.options.monotonicNow ?? (() => Math.trunc(performance.now()));
        this.#requestJournal = input.requestJournal;
        this.#groupHistory = new GroupHistoryReadCoordinator({
            timeoutMs: input.options.groupHistoryTimeoutMs,
            onDiagnostic: code => { reportGroupHistoryDiagnostic(input.options, code); }
        });
        this.#preferences = createRedisConversationPreferenceStore(input.options.redis);
    }
    get conversations() {
        return this.#bridge.conversations;
    }
    get approvalRouter() {
        return this.#router;
    }
    async projectApprovalReply(event) {
        const masters = await this.#options.getMasterIds();
        return await projectYunzaiApprovalReply(event, {
            botId: this.#options.getBotId(event),
            masterIds: masters,
            now: this.#now
        });
    }
    async consumeApprovalReply(projection, onResult = this.#onApprovalOutcome) {
        return await this.#router.route(projection, async (result, reference, context) => {
            if (result.kind !== 'approval_deferred') {
                this.#clearApprovalTimer(reference.runId);
            }
            await onResult(result, reference, context);
        });
    }
    shutdown(reason = 'process_shutdown') {
        if (this.#shutdownPromise !== undefined)
            return this.#shutdownPromise;
        this.#shuttingDown = true;
        const approvalDisplaysIdle = this.#approvalDisplaysIdle;
        const shutdown = approvalDisplaysIdle === undefined
            ? this.#bridge.shutdown(reason)
            : approvalDisplaysIdle.then(async () => await this.#bridge.shutdown(reason));
        this.#clearApprovalTimers();
        this.#prepared.clear();
        this.#shutdownPromise = shutdown.finally(() => {
            this.#clearApprovalTimers();
            this.#prepared.clear();
        });
        return this.#shutdownPromise;
    }
    async handle(event, messageEvidence, options) {
        this.#rememberBot(event);
        return await this.#execute(event, messageEvidence, options, 'ordinary_chat');
    }
    async handleEphemeral(event, messageEvidence, options) {
        this.#rememberBot(event);
        return await this.#execute(event, messageEvidence, options, 'proactive_chat');
    }
    async #execute(event, messageEvidence, options, requestKind) {
        const requestRef = this.#createRequestRef();
        const requestObservationContext = beginRequestObservation({
            requestRef,
            requestKind,
            startedAtMonotonicMs: safeMonotonicNow(this.#monotonicNow)
        });
        const requestId = this.#generateId();
        if (this.#shuttingDown) {
            return shutdownEnvelope(requestId, requestObservationContext);
        }
        let request;
        const memoryTurn = observeMemoryTurn(this.#options.memoryActivity);
        let reply = 'unanswered';
        try {
            if (messageEvidence === null || typeof messageEvidence !== 'object' ||
                typeof messageEvidence.prompt !== 'string' || messageEvidence.prompt.trim() === '') {
                throw new AgentError({
                    code: 'invalid_request', stage: 'agent.bridge.input', retryable: false,
                    userMessage: '请求内容为空。'
                });
            }
            const createdAt = this.#now().toISOString();
            if (options.presentationRoute.requestKind !== requestKind) {
                throw new AgentError({
                    code: 'invalid_request', stage: 'agent.bridge.route', retryable: false,
                    userMessage: '请求格式不正确，请联系机器人主人'
                });
            }
            const sessionImageRefs = new Map();
            const toolRun = await this.#toolRuntime.prepareAgentRun({
                event,
                prompt: messageEvidence.prompt,
                messageEvidence,
                resolveImageRef: ref => sessionImageRefs.get(ref.replace(/^#/, '')) ?? null
            });
            const groupContext = await loadGroupContext(this.#options, event, requestId, createdAt, options.enableGroupContext === true, messageEvidence, this.#options.loadGroupHistory === undefined
                ? undefined
                : async (historyEvent, limit) => await this.#readGroupHistory(historyEvent, limit));
            request = await adaptYunzaiRequest(projectYunzaiRequest({ event, messageEvidence, requestId, requestRef, createdAt }, this.#options.config, options, toolRun));
            try {
                this.#requestJournal?.recordRequest(detachedRunContentSnapshot(request, RUN_RESOURCE_LIMITS.requestBytes));
            }
            catch {
                // Request journaling must not alter adaptation or run admission.
            }
            const preferenceFacts = requestKind === 'ordinary_chat'
                ? await this.#preferenceFacts(request)
                : Object.freeze([]);
            memoryTurn?.expect(preferenceFacts);
            const extraFacts = (options.extraRuntimeFacts ?? [])
                .map(text => text.trim())
                .filter(Boolean)
                .slice(0, 8)
                .map((text, index) => {
                const id = `runtime-extra:${requestId}:${index}`;
                return Object.freeze({
                    id,
                    source: 'runtime_fact',
                    message: Object.freeze({
                        id,
                        role: 'user',
                        parts: Object.freeze([{ type: 'text', text }]),
                        createdAt: request.createdAt,
                        provenance: Object.freeze({
                            source: 'qq_runtime_metadata',
                            trust: 'untrusted',
                            sensitivity: 'private',
                            sourceId: id,
                            createdAt: request.createdAt
                        })
                    })
                });
            });
            const stickerFacts = (() => {
                const stickerService = this.#options.stickerService;
                if (stickerService === undefined || request.channel.kind !== 'group')
                    return Object.freeze([]);
                if (!toolRun.snapshot.manifest.some(entry => entry.name === 'sendSticker'))
                    return Object.freeze([]);
                try {
                    const hits = stickerService.suggestForTurn(request.channel.groupId, messageEvidence.prompt, 4);
                    const text = formatTurnStickerCandidates(hits);
                    if (text === '')
                        return Object.freeze([]);
                    const id = `runtime-stickers:${requestId}`;
                    return Object.freeze([Object.freeze({
                            id,
                            source: 'runtime_fact',
                            message: Object.freeze({
                                id,
                                role: 'user',
                                parts: Object.freeze([{ type: 'text', text }]),
                                createdAt: request.createdAt,
                                provenance: Object.freeze({
                                    source: 'qq_runtime_metadata',
                                    trust: 'untrusted',
                                    sensitivity: 'group',
                                    sourceId: id,
                                    createdAt: request.createdAt
                                })
                            })
                        })]);
                }
                catch {
                    // Best-effort sticker suggestions must never fail a turn.
                    return Object.freeze([]);
                }
            })();
            this.#prepared.set(requestId, Object.freeze({
                memoryTurn,
                run: toolRun,
                runtimeFacts: Object.freeze([
                    ...preferenceFacts,
                    ...extraFacts,
                    ...stickerFacts,
                    runtimeIdentityItem(request, event, messageEvidence)
                ]),
                groupContext,
                event,
                messageEvidence,
                sessionImageRefs,
                ...(options.progress === undefined ? {} : { progress: options.progress })
            }));
        }
        catch (error) {
            return failedEnvelope(requestId, error, requestObservationContext);
        }
        try {
            if (this.#shuttingDown) {
                return shutdownEnvelope(requestId, requestObservationContext);
            }
            const result = requestKind === 'proactive_chat'
                ? await this.#bridge.handleEphemeral(request, {
                    ...(options.reserveProactive === undefined ? {} : { reserveProactive: options.reserveProactive }),
                    ...(options.participation === undefined ? {} : { participation: options.participation }),
                    requestObservationContext,
                    ...(options.presentationLifecycle === undefined
                        ? {}
                        : { presentationLifecycle: options.presentationLifecycle })
                })
                : await this.#bridge.handle(request, {
                    ...(options.participation === undefined ? {} : { participation: options.participation }),
                    requestObservationContext,
                    ...(options.presentationLifecycle === undefined
                        ? {}
                        : { presentationLifecycle: options.presentationLifecycle })
                });
            if (result.kind === 'paused') {
                const displayed = await this.displayApprovalOrCancel(result);
                if (displayed.kind === 'paused')
                    reply = 'deferred';
                return displayed;
            }
            if (result.kind === 'completed' && result.completion.kind === 'reply_text')
                reply = 'answered';
            return result;
        }
        finally {
            memoryTurn?.finish(reply);
            this.#prepared.delete(requestId);
        }
    }
    /**
     * The requester's own conversation preferences, as an untrusted runtime item
     * placed with the per-turn metadata. Only the person asking is looked up, so
     * in a shared group session one member's preferences never reach another's
     * turn. A read failure answers without preferences.
     */
    async #preferenceFacts(request) {
        const sink = this.#options.memoryActivity?.capture();
        if (!conversationPreferencesEnabled(this.#options.config)) {
            noteMemoryActivity(sink, 'preference', 'recallOff');
            return Object.freeze([]);
        }
        try {
            const preferences = await this.#preferences.load(request.actor.userId);
            const item = conversationPreferenceContextItem({
                requestId: request.requestId,
                createdAt: request.createdAt,
                sensitivity: request.channel.kind === 'group' ? 'group' : 'private',
                preferences,
                blockWords: Object.freeze([
                    ...configStringList(this.#options.config, 'promptBlockWords'),
                    ...configStringList(this.#options.config, 'blockWords')
                ])
            });
            noteMemoryActivity(sink, 'preference', item !== null ? 'recallHit' :
                preferences === null ? 'recallEmpty' : 'recallDenied');
            return Object.freeze(item === null ? [] : [item]);
        }
        catch {
            noteMemoryActivity(sink, 'preference', 'recallFailed');
            return Object.freeze([]);
        }
    }
    async #readGroupHistory(event, limit) {
        const load = this.#options.loadGroupHistory;
        if (load === undefined)
            return Object.freeze([]);
        const key = groupHistoryReadKey(this.#options, event);
        if (key === null)
            return Object.freeze([]);
        return await this.#groupHistory.read({
            key,
            limit,
            load: async () => await load(event, limit)
        });
    }
    async displayApprovalOrCancel(result) {
        try {
            await this.#displayApproval(result.interruption);
            return result;
        }
        catch (error) {
            this.#clearApprovalTimer(result.runId);
            const cancelled = await this.#bridge.cancel(result.runId, 'approval_delivery_failed');
            if (cancelled === null)
                throw error;
            return cancelled;
        }
    }
    async #displayApproval(interruption) {
        const finishDisplay = this.#beginApprovalDisplay();
        if (finishDisplay === null)
            throw new Error('approval display is shutting down');
        try {
            const ttlSeconds = configInteger(this.#options.config, 'toolApprovalTtlSeconds', 120, 30, 300);
            const outbound = await this.#outboundFactory.forTarget(interruption.approvalAddress);
            const attempts = await deliverWithDefiniteRetry(outbound, plainTextPart(approvalText(interruption, ttlSeconds)));
            const delivery = attempts.at(-1);
            const messageId = delivery?.kind === 'sent'
                ? delivery.receipt.messageId ?? null
                : null;
            if (messageId === null)
                throw new Error('approval message ID is unavailable');
            const displayedAt = this.#now().toISOString();
            const displayed = await this.#router.registerDisplayed({
                runId: interruption.runId,
                approvalId: interruption.approvalId,
                messageId,
                displayedAt,
                ttlSeconds
            });
            if (displayed === null)
                throw new Error('approval registration failed');
            if (this.#shuttingDown)
                return;
            this.#clearApprovalTimer(displayed.runId);
            const timer = setTimeout(() => {
                this.#approvalTimers.delete(displayed.runId);
                void this.#router.expire(displayed.approvalAddress, messageId, this.#now().toISOString(), async (result, reference, context) => {
                    if (result.kind !== 'approval_deferred') {
                        this.#clearApprovalTimer(reference.runId);
                    }
                    await this.#onApprovalOutcome(result, reference, context);
                }).catch(() => undefined);
            }, ttlSeconds * 1_000);
            timer.unref?.();
            this.#approvalTimers.set(displayed.runId, timer);
        }
        finally {
            finishDisplay();
        }
    }
    #clearApprovalTimer(runId) {
        const timer = this.#approvalTimers.get(runId);
        if (timer !== undefined)
            clearTimeout(timer);
        this.#approvalTimers.delete(runId);
    }
    #clearApprovalTimers() {
        for (const timer of this.#approvalTimers.values())
            clearTimeout(timer);
        this.#approvalTimers.clear();
    }
    #beginApprovalDisplay() {
        if (this.#shuttingDown)
            return null;
        if (this.#approvalDisplays === 0) {
            this.#approvalDisplaysIdle = new Promise(resolve => {
                this.#resolveApprovalDisplaysIdle = resolve;
            });
        }
        this.#approvalDisplays += 1;
        let active = true;
        return () => {
            if (!active)
                return;
            active = false;
            this.#approvalDisplays -= 1;
            if (this.#approvalDisplays > 0)
                return;
            this.#approvalDisplays = 0;
            const resolve = this.#resolveApprovalDisplaysIdle;
            this.#approvalDisplaysIdle = undefined;
            this.#resolveApprovalDisplaysIdle = undefined;
            resolve?.();
        };
    }
}
const shutdownProcessPort = Object.freeze({
    pid: process.pid,
    listenerCount: (signal) => process.listenerCount(signal),
    once: (signal, listener) => (process.once(signal, listener)),
    removeListener: (signal, listener) => (process.removeListener(signal, listener)),
    kill: (pid, signal) => process.kill(pid, signal)
});
export function bindYunzaiShutdownSignals(target, port = shutdownProcessPort, graceMs = 1_000) {
    if (!Number.isSafeInteger(graceMs) || graceMs < 1 || graceMs > 30_000) {
        throw new TypeError('shutdown grace period is invalid');
    }
    const signals = Object.freeze(['SIGINT', 'SIGTERM']);
    const listeners = new Map();
    let closing = false;
    let finished = false;
    let timer;
    let termination;
    const detach = () => {
        for (const [signal, listener] of listeners) {
            port.removeListener(signal, listener);
        }
        listeners.clear();
    };
    const finish = () => {
        if (finished)
            return;
        finished = true;
        if (timer !== undefined)
            clearTimeout(timer);
        detach();
        if (termination?.restoreDefault === true) {
            try {
                port.kill(port.pid, termination.signal);
            }
            catch {
                // The host may already be terminating; shutdown cancellation is complete.
            }
        }
    };
    const begin = (signal) => {
        if (closing)
            return;
        closing = true;
        termination = Object.freeze({
            signal,
            // A once-listener removes itself before invocation, so any listener
            // remaining here belongs to the Yunzai host lifecycle.
            restoreDefault: port.listenerCount(signal) === 0
        });
        timer = setTimeout(finish, graceMs);
        timer.unref?.();
        try {
            void target.shutdown('process_shutdown').then(finish, finish);
        }
        catch {
            finish();
        }
    };
    for (const signal of signals) {
        const listener = () => begin(signal);
        listeners.set(signal, listener);
        port.once(signal, listener);
    }
    return () => {
        if (timer !== undefined)
            clearTimeout(timer);
        detach();
    };
}
function createBotAccess(options) {
    const remembered = new Map();
    const remember = (event) => {
        if (event.bot === undefined || event.bot === null)
            return;
        let botId;
        try {
            botId = String(options.getBotId(event));
        }
        catch {
            return;
        }
        if (botId.length === 0 || botId.length > 128)
            return;
        remembered.delete(botId);
        remembered.set(botId, event.bot);
        while (remembered.size > 8) {
            const oldest = remembered.keys().next().value;
            if (oldest === undefined)
                break;
            remembered.delete(oldest);
        }
    };
    const picker = Object.freeze({
        async pick(botId) {
            const known = remembered.get(botId);
            if (known !== undefined)
                return known;
            try {
                const selected = await options.botPicker?.pick(botId);
                if (selected !== undefined && selected !== null)
                    return selected;
            }
            catch { }
            try {
                const globalBot = Reflect.get(globalThis, 'Bot');
                if (globalBot === undefined || globalBot === null)
                    return null;
                const indexed = Reflect.get(globalBot, botId);
                if (indexed !== undefined && indexed !== null)
                    return indexed;
                const uin = Reflect.get(globalBot, 'uin');
                return String(uin) === botId ? globalBot : null;
            }
            catch {
                return null;
            }
        }
    });
    return Object.freeze({ picker, remember });
}
export function createYunzaiAgentServiceBridge(options, dependencies) {
    const selected = compatibilityConfig(options.config);
    const modelCapabilityOverride = effectiveModelCapabilityOverride(options.config);
    let providerIsolationIdSource = null;
    if (selected.profile.cacheIsolation === 'conversation_required') {
        try {
            providerIsolationIdSource = dependencies.providerIsolationIdSourceFactory?.() ?? null;
        }
        catch {
            providerIsolationIdSource = null;
        }
    }
    const providerMetadataFor = async (address) => {
        if (selected.profile.cacheIsolation !== 'conversation_required')
            return undefined;
        if (providerIsolationIdSource === null) {
            throw providerConfigurationError('provider_isolation_unavailable');
        }
        try {
            const state = await providerIsolationIdSource.resolve(address);
            if (state.kind !== 'ready') {
                throw providerConfigurationError('provider_isolation_unavailable');
            }
            return parseProviderRequestMetadata({ cacheIsolationId: state.cacheIsolationId });
        }
        catch (error) {
            if (error instanceof ModelProviderError)
                throw error;
            throw providerConfigurationError('provider_isolation_unavailable');
        }
    };
    const memoryRecall = dependencies.personalMemoryRecallSource;
    const now = options.now ?? (() => new Date());
    const memberFreshnessMs = Number.isFinite(options.memberFreshnessMs) && (options.memberFreshnessMs ?? -1) >= 0
        ? Math.trunc(options.memberFreshnessMs)
        : DEFAULT_BRIDGE_MEMBER_FRESHNESS_MS;
    const toolMemberFreshnessMs = Math.min(memberFreshnessMs, DEFAULT_BRIDGE_TOOL_MEMBER_FRESHNESS_MS);
    const generateId = options.generateId ?? randomUUID;
    const prepared = new Map();
    const botAccess = createBotAccess(options);
    const fallbackPresentation = () => {
        const outboundFactory = createApprovalOutboundPortFactory({
            botPicker: botAccess.picker,
            segment: options.segment
        });
        return Object.freeze({
            outboundFactory,
            settings: createPresentationSettingsPort(presentationSettingsSource(options)),
            pendingConfig: createPendingIndicatorConfigPort(options.redis),
            pendingIndicator: new PendingIndicatorPresenter({
                onDeliveryFailure: failure => options.logger?.warn?.(`运行提示发送失败：${failure.resultCode}`)
            })
        });
    };
    const presentation = options.presentationRuntime ?? Object.freeze({
        ...fallbackPresentation(),
        onApprovalOutcome: async () => undefined
    });
    const { outboundFactory, settings, pendingConfig, pendingIndicator } = presentation;
    const toolRuntime = createYunzaiToolRuntimeBridge({
        ...options,
        policyFetch: options.policyFetch ?? new PolicyFetch({
            onDiagnostic: event => dependencies.contentJournal?.recordNetworkDiagnostic?.(event)
        }),
        config: options.config,
        redis: options.redis,
        outboundFactory,
        memberFreshnessMs: toolMemberFreshnessMs,
        logger: options.logger,
        visionModel: Object.freeze({
            adapter: dependencies.modelAdapter,
            model: () => typeof options.config.model === 'string' ? options.config.model.trim() : '',
            reasoning: () => resolveTierReasoningOptions(options.config, 'vision')
        }),
        ...(options.resizeVisionImage === undefined ? {} : { resizeVisionImage: options.resizeVisionImage }),
        ...(options.renderAnimatedStoryboard === undefined ? {} : { renderAnimatedStoryboard: options.renderAnimatedStoryboard })
    });
    const runStore = dependencies.runStore ?? new RedisRunStore({ client: options.redis });
    const admission = dependencies.admission ?? new RunAdmission({
        client: options.redis,
        generateId
    });
    const contextArtifactStore = dependencies.contextArtifactStore ??
        new RedisContextArtifactStore({ client: options.redis });
    const sessions = new RedisAgentSessionStore({
        redis: options.redis,
        now,
        generateId
    });
    const progressPresenter = dependencies.progressPresenter;
    const scheduler = new ToolScheduler({
        runtime: toolRuntime.runtime,
        maxPerRunConcurrency: 2,
        maxGlobalConcurrency: 2
    });
    const terminalFacts = new TerminalFactCollector({
        onCommitted: (snapshot, receipt) => {
            try {
                options.logger?.info?.(createAgentRunLog(snapshot, receipt));
            }
            catch {
                // Safe logging is independent from the terminal observation publishers.
            }
        }
    });
    const contentJournal = dependencies.contentJournal;
    const journalObservations = dependencies.observations;
    const runContentJournal = contentJournal === undefined &&
        journalObservations?.acceptRunJournalEvent === undefined
        ? undefined
        : Object.freeze({
            record: (event) => {
                contentJournal?.recordRunEvent(event);
                try {
                    journalObservations?.acceptRunJournalEvent?.(event);
                }
                catch {
                    // Usage aggregation cannot affect a committed terminal run.
                }
            }
        });
    const hostImageLinks = configBoolean(options.config, 'hostImageLinkRefresh', true)
        ? new HostImageLinkService({
            keySource: new YunzaiHostImageLinkKeySource(),
            probe: new HostImageLinkFetchProbe(),
            probeBudgetMs: configInteger(options.config, 'hostImageLinkProbeBudgetMs', 500, 0, 3_000)
        })
        : undefined;
    const service = new AgentService({
        sessions,
        runStore,
        admission,
        ...(options.defaultSessionTtlSeconds === undefined
            ? {}
            : { defaultSessionTtlSeconds: options.defaultSessionTtlSeconds }),
        contextEngine: new ContextEngine({
            lazyHistoryImages: configBoolean(options.config, 'lazyHistoryImages', true),
            estimator: {
                estimate: message => Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(message), 'utf8') / 4)),
                estimateModelMessage: message => Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(message), 'utf8') / 4))
            }
        }),
        contextArtifactStore,
        ...(modelCapabilityOverride === undefined ? {} : { modelCapabilityOverride }),
        ...(hostImageLinks === undefined ? {} : { hostImageLinks }),
        progressPresenter,
        createEngine: observer => new RunEngine({
            adapter: dependencies.modelAdapter,
            profile: selected.profile,
            scheduler,
            store: runStore,
            budget: createDefaultRunBudget({
                providerTimeoutMs: configInteger(options.config, 'defaultTimeoutMs', 120_000, 1, 120_000),
                outputTokens: configInteger(options.config, 'apiMaxToken', 4_096, 1, MAX_CONFIGURED_OUTPUT_TOKENS)
            }),
            now,
            generateId,
            observer,
            ...(runContentJournal === undefined ? {} : { contentJournal: runContentJournal }),
            onCommittedTraceCandidate: candidate => {
                try {
                    dependencies.observations?.acceptCommittedTraceCandidate(candidate);
                }
                catch {
                    // Observation projection cannot affect a committed terminal run.
                }
            },
            onTraceCandidateProjectionFailure: code => {
                try {
                    dependencies.observations?.acceptTraceProjectionFailure(code);
                }
                catch {
                    // A fixed diagnostic signal cannot affect the engine.
                }
            }
        }),
        createRuntime: async (request, signal, inherited, legacyHistory) => {
            const providerRequestMetadata = await providerMetadataFor(request.sessionAddress);
            const runtime = prepared.get(request.requestId);
            if (runtime === undefined) {
                throw new AgentError({
                    code: 'internal_error', stage: 'agent.bridge.runtime', retryable: false,
                    userMessage: '运行环境已失效，请重新发起。'
                });
            }
            const memoryContext = await loadPersonalMemoryContext(memoryRecall, options, request, runtime, signal);
            runtime.memoryTurn?.expect(memoryContext);
            const authorityInput = { request, event: runtime.event, messageEvidence: runtime.messageEvidence,
                queryText: runtime.messageEvidence.currentRequestText, freshAuthority: true };
            const authority = memoryRecall?.authority === undefined ? undefined : async (refs, boundarySignal) => await memoryRecall.authority(authorityInput, refs, boundarySignal);
            let retained = inherited;
            let discardSessionHistory = legacyHistory === true && memoryRecall !== undefined;
            const scope = request.sessionAddress.scope;
            const nowMs = () => now().getTime();
            const sceneLookupOptions = memberFreshnessMs > 0 ? { maxAgeMs: memberFreshnessMs, now: nowMs } : undefined;
            const scene = scope.kind === 'private' ? undefined : await captureSceneDependency(runtime.event.bot ?? {}, request.sessionAddress.botId, scope.groupId, request.actor.userId, signal, sceneLookupOptions);
            if (retained !== undefined) {
                try {
                    if (retained.scene !== undefined) {
                        if (scene !== undefined &&
                            retained.scene.botId === scene.botId &&
                            retained.scene.groupId === scene.groupId &&
                            retained.scene.actorId === scene.actorId) {
                            if (retained.scene.botJoinedAt !== scene.botJoinedAt ||
                                retained.scene.actorJoinedAt !== scene.actorJoinedAt) {
                                throw changedContextError();
                            }
                        }
                        else {
                            await sceneBoundary(runtime.event.bot ?? {}, retained.scene, { now: nowMs, memberFreshnessMs })('provider', signal);
                        }
                    }
                    await provenMemoryContextBoundary(retained, authority)('provider', signal);
                }
                catch {
                    retained = undefined;
                    discardSessionHistory = true;
                }
            }
            let proof;
            if (authority !== undefined || memoryContext.length === 0) {
                try {
                    proof = await captureMemoryContextProof(memoryContext, authority, signal, retained);
                }
                catch {
                    if (retained === undefined)
                        throw changedContextError();
                    discardSessionHistory = true;
                    proof = await captureMemoryContextProof(memoryContext, authority, signal);
                }
            }
            if (proof !== undefined && scene !== undefined)
                proof = Object.freeze({ ...proof, scene });
            const membershipGuard = scene === undefined ? undefined : sceneBoundary(runtime.event.bot ?? {}, scene, {
                now: nowMs,
                memberFreshnessMs,
                toolMemberFreshnessMs
            });
            const value = Object.freeze({
                discardSessionHistory,
                binding: Object.freeze({
                    ...runtime.run.binding,
                    ...(runtime.memoryTurn === undefined ? {} : { onContextDispatch: runtime.memoryTurn.onContextDispatch }),
                    semanticSummaryAllowed: () => {
                        const groups = options.config.semanticSummaryGroups;
                        const scope = request.sessionAddress.scope;
                        return scope.kind === 'group_user' && Array.isArray(groups) && groups.length <= 64 &&
                            groups.every(value => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value)) &&
                            groups.includes(scope.groupId);
                    },
                    ...(proof === undefined ? { checkBoundary: combineBoundaries(membershipGuard, memoryContextBoundary(memoryContext, async (boundarySignal) => await loadPersonalMemoryContext(memoryRecall, options, request, runtime, boundarySignal, true))) } : {
                        contextDependencies: proof, checkBoundary: combineBoundaries(membershipGuard, provenMemoryContextBoundary(proof, authority))
                    }),
                    ...(providerRequestMetadata === undefined ? {} : { providerRequestMetadata })
                }),
                runtimeFacts: runtime.runtimeFacts,
                groupContext: runtime.groupContext,
                memoryContext,
                onSessionImageRefs: (refs) => {
                    runtime.sessionImageRefs.clear();
                    for (const [k, v] of refs)
                        runtime.sessionImageRefs.set(k, v);
                },
                ...(runtime.progress === undefined ? {} : { progress: runtime.progress })
            });
            return value;
        },
        recoverRuntime: async (checkpoint) => {
            const providerRequestMetadata = await providerMetadataFor(checkpoint.sessionAddress);
            const bot = await botAccess.picker.pick(checkpoint.sessionAddress.botId);
            if (bot === null) {
                throw new AgentError({
                    code: 'checkpoint_invalid',
                    stage: 'agent.bridge.runtime_recovery',
                    retryable: false,
                    userMessage: '任务运行环境已失效，请重新发起。'
                });
            }
            const recovered = await toolRuntime.recoverAgentRun({ checkpoint, bot });
            return Object.freeze({
                binding: Object.freeze({
                    ...recovered.binding,
                    ...(checkpoint.schemaVersion === 7 ? {
                        contextDependencies: checkpoint.contextDependencies,
                        checkBoundary: combineBoundaries(checkpoint.contextDependencies.scene === undefined ? undefined : sceneBoundary(bot, checkpoint.contextDependencies.scene), provenMemoryContextBoundary(checkpoint.contextDependencies, memoryRecall?.authority === undefined ? undefined : async (refs, signal) => {
                            const actorId = checkpoint.presentationRoute?.actorId ??
                                (checkpoint.sessionAddress.scope.kind === 'group' ? '' : checkpoint.sessionAddress.scope.userId);
                            const scope = checkpoint.sessionAddress.scope;
                            const event = { bot, self_id: checkpoint.sessionAddress.botId, user_id: actorId, sender: { user_id: actorId },
                                isGroup: scope.kind !== 'private', ...(scope.kind === 'private' ? {} : { group_id: scope.groupId }) };
                            const messageEvidence = { schemaVersion: 1, prompt: '恢复任务', currentMessageId: 'recovery',
                                hasReply: false, quotedMessageId: null, imageUrls: [], ocrTexts: [] };
                            return await memoryRecall.authority({ request: { sessionAddress: checkpoint.sessionAddress },
                                event, messageEvidence, queryText: '恢复任务', freshAuthority: true }, refs, signal);
                        }))
                    } : {
                        checkBoundary: async () => {
                            // Old ordinary text is recoverable; unproven memory/artifact derivatives are not.
                            if (checkpoint.messages.some(message => message.content?.includes('memory_record')) ||
                                (memoryRecall !== undefined && (checkpoint.budgetCounters.modelTurns > 0 || checkpoint.contextArtifactRefs.length > 0)))
                                throw changedContextError();
                        }
                    }),
                    ...(providerRequestMetadata === undefined ? {} : { providerRequestMetadata })
                })
            });
        },
        createPresentationLifecycle: async (route) => {
            const routeSettings = route.requestKind === 'legacy_unknown'
                ? RECOVERED_LEGACY_SETTINGS
                : await settings.load(route.actorId);
            const pendingEnabled = await pendingConfig.getEnabled().catch(() => false);
            return createRunPresentationLifecycle({
                route,
                profile: presentationProfile(route, routeSettings),
                pendingEnabled,
                outboundFactory,
                pending: pendingIndicator,
                progress: progressPresenter
            });
        },
        now,
        generateId,
        observationLevel: () => options.config.observabilityLevel,
        observationSuccessSampleRate: () => configInteger(options.config, 'observationSuccessSampleRate', DEFAULT_SUCCESS_SAMPLE_RATE_PERCENT, 0, MAXIMUM_SUCCESS_SAMPLE_RATE_PERCENT),
        monotonicNow: options.monotonicNow,
        onTerminalSnapshot: snapshot => {
            try {
                terminalFacts.acceptSnapshot(snapshot);
            }
            catch { }
            try {
                dependencies.observations?.publish(Object.freeze({
                    schemaVersion: 1,
                    type: 'terminal_snapshot',
                    value: snapshot
                }));
            }
            catch { }
        },
        onTerminalCommitReceipt: receipt => {
            try {
                terminalFacts.acceptCommitReceipt(receipt);
            }
            catch { }
            try {
                dependencies.observations?.publish(Object.freeze({
                    schemaVersion: 1,
                    type: 'terminal_commit',
                    value: receipt
                }));
            }
            catch { }
        },
        onObserverFailure: entry => options.logger?.error?.(entry)
    });
    const bridge = new AgentServiceBridge(service);
    const router = new RunApprovalRouter({
        control: {
            pendingApproval: async (runId, approvalId) => await bridge.pendingApproval(runId, approvalId),
            displayApproval: async (input) => await bridge.displayApproval(input),
            presentationContext: async (runId) => await bridge.presentationContext(runId),
            decideApproval: async (input) => await bridge.decideApproval(input)
        },
        index: new RedisApprovalReferenceIndex(options.redis)
    });
    return new YunzaiAgentServiceBridge({
        options,
        bridge,
        router,
        toolRuntime,
        prepared,
        outboundFactory,
        onApprovalOutcome: presentation.onApprovalOutcome,
        rememberBot: botAccess.remember,
        ...(contentJournal === undefined
            ? {}
            : { requestJournal: contentJournal })
    });
}
