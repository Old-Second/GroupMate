import { createAnimatedRequestImageTransformer } from '../animated-request-images.js';
import { configureProductionAtMePortV1, createAtMeTracker, createYunzaiAtMePort } from '../at-me-tracker.js';
import { resolveYunzaiGroupHistoryCursor } from '../agent-service-bridge.js';
import { configureAuxiliaryCompletionService } from '../auxiliary-completion-service.js';
import { fetchPaginatedGroupHistory } from '../cognition/cognition-service.js';
import { MODEL_TASK_POLICIES, resolveStickerTagReasoningOptions, resolveTierReasoningOptions } from '../reasoning-tier.js';
import { fetchFullDayGroupHistory } from '../report/group-report-history.js';
import { renderGroupReportImage } from '../report/group-report-renderer.js';
import { GroupReportService } from '../report/group-report-service.js';
import { configureProductionGroupReportPortV1 } from '../report/report-ports.js';
import { createYunzaiReportController } from '../yunzai-report-controller.js';
import { NetworkPolicy } from '../../agent/tools/network-policy.js';
import { openWebPolicy } from '../../tools/query-tool-support.js';
import { configureProductionWebPreviewPortV1 } from '../web-preview/web-preview-ports.js';
import { renderWebPreviewCardImage } from '../web-preview/web-preview-renderer.js';
import { WebPreviewService } from '../web-preview/web-preview-service.js';
import { configureProductionCognitionObservationPort } from '../cognition/cognition-observation.js';
import { createCognitionMemoryRuntime } from '../cognition/cognition-memory-runtime.js';
import { resolveOpenAICompatibleModelRuntimeConfig } from '../model-runtime-config.js';
import { configureProductionPersonalMemoryCommandPortV1 } from '../personal-memory-command.js';
import { pluginDisplayName, repositoryUrl, resolvePluginPath } from '../plugin-context.js';
import { createPendingIndicatorConfigPort } from '../presentation/pending-indicator-config.js';
import { createPresentationSettingsPort } from '../presentation/presentation-settings.js';
import { initializeProductionYunzaiAgent } from '../production-yunzai-agent.js';
import { configureProductionStickerCommandPortV1, configureProductionStickerObservationPortV1 } from '../stickers/sticker-ports.js';
import { StickerService } from '../stickers/sticker-service.js';
import { StickerStore } from '../stickers/sticker-store.js';
import { resolveToolVoice } from '../tools/tool-voice-selection.js';
import { createDeepSeekToolClient } from '../tools/deepseek-tool-client.js';
import { PolicyFetch } from '../tools/policy-fetch.js';
import { configureTranslationService, translate } from '../translation-service.js';
import { createHostBilling } from './host-billing.js';
import { createHostBotRegistry } from './host-bot-registry.js';
import { createHostBrowserRenderPorts, createHostPictureRenderer } from './host-browser-picture.js';
import { createGroupMessageObserverHub } from './group-message-observer.js';
import { invalidateYunzaiGroupNotice } from '../SceneBoundary.js';
import { collectEventImageUrls, createHostChatPolicy } from './host-chat-policy.js';
import { projectBymPolicySnapshot, projectButtonPolicySnapshot, projectPresentationSafeConfig, resolveTtsMode } from './host-config-projection.js';
import { finiteInteger, normalizedText } from './host-config-values.js';
import { createHostModelPort } from './host-model-port.js';
import { createHostOutbound } from './host-outbound.js';
import { createHostChatPreferences } from './host-preferences.js';
import { createHostPresentationHooks } from './host-presentation-hooks.js';
import { createHostTtsAdministration } from './host-tts-administration.js';
import { createHostTtsPort } from './host-tts-backend.js';
import { groupMateRelease } from './loaded-release.js';
import { sanitizeReadinessErrorCode, writePluginReadinessStatus } from './plugin-readiness.js';
import { adaptHostRedisClient } from './redis-client-compat.js';
let activeHostDeepSeekTools = null;
let activeHostPolicyFetch = null;
export function getHostDeepSeekTools() {
    return activeHostDeepSeekTools;
}
export function getHostPolicyFetch() {
    return activeHostPolicyFetch;
}
function normalizeLogger(logger) {
    return Object.freeze({
        info: message => logger?.info?.(message),
        warn: message => logger?.warn?.(message),
        error: message => logger?.error?.(message),
        debug: message => logger?.debug?.(message)
    });
}
export async function loadHostGroupHistory(event, limit) {
    const record = event !== null && typeof event === 'object'
        ? event
        : {};
    const group = record.group !== null && typeof record.group === 'object'
        ? record.group
        : undefined;
    if (record.isGroup !== true || typeof group?.getChatHistory !== 'function') {
        return Object.freeze([]);
    }
    const getChatHistory = group.getChatHistory;
    const targetCount = Math.max(1, Math.min(200, Number(limit) || 20));
    const fallbackCursor = resolveYunzaiGroupHistoryCursor(event);
    try {
        let history = await fetchPaginatedGroupHistory({
            getChatHistory: async (cursor, count) => await getChatHistory.call(group, cursor, count),
            initialCursor: 0,
            targetCount,
            pageSize: Math.min(100, targetCount),
            maxPages: Math.min(8, Math.max(1, Math.ceil(targetCount / 20) + 1))
        });
        if (history.length === 0 && fallbackCursor !== 0) {
            history = await fetchPaginatedGroupHistory({
                getChatHistory: async (cursor, count) => await getChatHistory.call(group, cursor, count),
                initialCursor: fallbackCursor,
                targetCount,
                pageSize: Math.min(100, targetCount),
                maxPages: Math.min(8, Math.max(1, Math.ceil(targetCount / 20) + 1))
            });
        }
        return Object.freeze(Array.isArray(history) ? history.slice(-targetCount) : []);
    }
    catch {
        return Object.freeze([]);
    }
}
export async function loadHostApps(input) {
    const files = input.files.filter(file => file.endsWith('.js'));
    const loaded = await Promise.allSettled(files.map(async (file) => await input.importAppModule(file)));
    const apps = {};
    for (let index = 0; index < files.length; index += 1) {
        const file = files[index];
        const name = file.replace(/\.js$/, '');
        const result = loaded[index];
        if (result.status !== 'fulfilled') {
            input.logger.error(`载入插件错误：${name}`);
            input.logger.error(result.reason);
            continue;
        }
        const exportedEntries = Object.entries(result.value).filter(([, value]) => value !== undefined);
        if (exportedEntries.length === 0)
            continue;
        apps[name] = exportedEntries[0][1];
        for (let exportIndex = 1; exportIndex < exportedEntries.length; exportIndex += 1) {
            const [exportKey, exportedValue] = exportedEntries[exportIndex];
            const appKey = Object.hasOwn(apps, exportKey) ? `${name}_${exportKey}` : exportKey;
            apps[appKey] = exportedValue;
        }
    }
    return Object.freeze({ files: Object.freeze(files), apps });
}
export async function bootstrapGroupMateHost(dependencies) {
    const runtimeLogger = normalizeLogger(dependencies.logger);
    const runtimeStatusPath = typeof dependencies.runtimeStatusPath === 'string' &&
        dependencies.runtimeStatusPath.trim() !== ''
        ? dependencies.runtimeStatusPath.trim()
        : null;
    const recordStatus = (state, extra = {}) => {
        if (runtimeStatusPath === null)
            return;
        writePluginReadinessStatus(runtimeStatusPath, { state, ...extra });
    };
    recordStatus('loading');
    try {
        const rawRedisClient = dependencies.redis;
        if (rawRedisClient === undefined || rawRedisClient === null) {
            throw new Error('GroupMate requires the Yunzai Redis runtime');
        }
        const redisClient = adaptHostRedisClient(rawRedisClient);
        const config = dependencies.config;
        runtimeLogger.info('**************************************');
        runtimeLogger.info(`${pluginDisplayName}加载中`);
        const finishReleaseLoad = groupMateRelease.begin(resolvePluginPath());
        await dependencies.ensureSegment();
        const ttsMode = () => resolveTtsMode(config);
        const { botPicker, configuredBotId, eventActorId, eventTarget, masterIds } = createHostBotRegistry({
            config,
            hostBot: dependencies.hostBot,
            loadHostConfig: dependencies.loadHostConfig
        });
        const buttonPolicy = Object.freeze({
            snapshot: () => projectButtonPolicySnapshot(config)
        });
        const { outboundHost } = createHostOutbound({
            segment: dependencies.segment,
            botPicker,
            buttonPolicy
        });
        const presentationSettings = createPresentationSettingsPort({
            loadUserJson: async (actorId) => await redisClient.get(`CHATGPT:USER:${actorId}`),
            // Live2D has no auditable independent renderer; force live2d off at runtime while keeping saved config untouched.
            currentSafeConfig: () => Object.freeze({
                ...projectPresentationSafeConfig(config),
                live2d: false
            })
        });
        const pendingConfig = createPendingIndicatorConfigPort(redisClient);
        const chatPreferences = createHostChatPreferences({ redis: redisClient, config });
        let networkDiagnosticSink;
        const policyFetch = new PolicyFetch({
            onDiagnostic: event => networkDiagnosticSink?.(event)
        });
        const deepseekClient = createDeepSeekToolClient({
            policyFetch,
            config: () => config
        });
        activeHostPolicyFetch = policyFetch;
        activeHostDeepSeekTools = deepseekClient;
        const chatPolicy = createHostChatPolicy({
            config,
            redis: redisClient,
            readTextFile: dependencies.readTextFile,
            eventActorId,
            azureVoices: dependencies.azureVoices,
            deepseekClient,
            policyFetch
        });
        const ttsAdministration = createHostTtsAdministration({
            config,
            setTtsMode: dependencies.setTtsMode,
            vitsSpeakers: dependencies.vitsSpeakers,
            convertSpeaker: dependencies.convertSpeaker,
            azureVoices: dependencies.azureVoices,
            voiceVoxVoices: dependencies.voiceVoxVoices
        });
        const billing = createHostBilling({ config, fetch: dependencies.fetch });
        const bymPolicy = Object.freeze({
            snapshot: () => projectBymPolicySnapshot(config)
        });
        const hooks = createHostPresentationHooks({
            config,
            redis: redisClient,
            eventActorId,
            chatPreferences,
            azureVoices: dependencies.azureVoices,
            loadPostprocessors: dependencies.loadPostprocessors,
            convertFaces: dependencies.convertFaces
        });
        const browserPorts = createHostBrowserRenderPorts({
            config,
            manager: dependencies.loadBrowserManager,
            logger: runtimeLogger
        });
        const animatedImageTransformer = createAnimatedRequestImageTransformer({
            policyFetch,
            renderAnimatedStoryboard: (bytes, mimeType, options, signal) => browserPorts.renderAnimatedStoryboard(bytes, mimeType, options, signal),
            resizeImage: (bytes, mimeType, maxDim, maxBytes, signal) => browserPorts.resizeImage(bytes, mimeType, maxDim, maxBytes, signal),
            maxVisionImageDimension: () => {
                const raw = Number(config.maxVisionImageDimension);
                return Number.isFinite(raw) ? Math.min(4_096, Math.max(512, Math.floor(raw))) : 1_280;
            }
        });
        const modelPort = createHostModelPort({
            config,
            fetch: dependencies.fetch,
            transformRequest: animatedImageTransformer
        });
        const pictureRenderer = createHostPictureRenderer({
            config,
            manager: dependencies.loadBrowserManager,
            fetch: dependencies.fetch,
            template: dependencies.readTextFileSync(resolvePluginPath('resources/reply/groupmate.html')),
            live2dDirectory: '',
            logger: runtimeLogger,
            browserPorts
        });
        const tts = createHostTtsPort({
            botPicker,
            ttsConfigured: ttsAdministration.isConfigured,
            azureVoices: dependencies.azureVoices,
            generateVitsAudio: dependencies.generateVitsAudio,
            azureTts: dependencies.azureTts,
            voiceVoxTts: dependencies.voiceVoxTts,
            deepseekTts: async (text, voice, signal) => {
                const result = await deepseekClient.synthesizeSpeech({
                    text,
                    voiceId: voice === 'tide' ? 'tide' : 'stella',
                    format: 'wav',
                    filterMarkdown: true
                }, signal);
                if (!result.ok)
                    throw new Error(result.message);
                return result.data;
            },
            translate,
            loadUploadRecord: dependencies.loadUploadRecord,
            segment: dependencies.segment,
            fetch: dependencies.fetch,
            statFile: dependencies.statFile,
            readFile: dependencies.readFile,
            unlinkFile: dependencies.unlinkFile
        });
        configureAuxiliaryCompletionService({
            model: () => normalizedText(config.model, 256),
            adapter: modelPort,
            timeoutMs: () => finiteInteger(config.defaultTimeoutMs, 120_000, 1, 120_000),
            reasoning: () => resolveTierReasoningOptions(config, 'lightweight')
        });
        configureTranslationService({
            model: {
                model: () => normalizedText(config.model, 256),
                adapter: modelPort,
                timeoutMs: () => finiteInteger(config.defaultTimeoutMs, 120_000, 1, 120_000),
                temperature: MODEL_TASK_POLICIES.translation.temperature,
                reasoning: () => resolveTierReasoningOptions(config, 'lightweight')
            },
            fetch: dependencies.fetch,
            logger: runtimeLogger
        });
        let cognitionMemoryRuntime = null;
        let stickerService = null;
        let stickerStore = null;
        let atMePort = null;
        let webPreviewService = null;
        const groupObserverHub = createGroupMessageObserverHub({
            hostBot: dependencies.hostBot,
            segment: dependencies.segment,
            onSticker: event => stickerService?.observeGroupEvent(event),
            onCognition: event => cognitionMemoryRuntime?.groupObservation.observe(event),
            onAtMe: event => atMePort?.observe(event),
            onWebPreview: async (input) => {
                await webPreviewService?.observeGroupMessage(input);
            },
            onGroupNotice: event => invalidateYunzaiGroupNotice(event),
            logger: runtimeLogger
        });
        try {
            cognitionMemoryRuntime = createCognitionMemoryRuntime({
                storageDirectory: resolvePluginPath('data', 'memory'),
                recallMaxItems: () => finiteInteger(config.personalMemoryRecallMaxItems, 6, 1, 12),
                recallMaxTokens: () => finiteInteger(config.personalMemoryRecallMaxTokens, 1_200, 1, 2_400),
                cognitionConfig: () => config,
                cognitionDiagnostic: diagnostic => runtimeLogger.info(Object.freeze({
                    event: 'groupmate.cognition', ...diagnostic
                })),
                getMasterIds: async () => (await masterIds()).map(id => String(id)),
                digestModel: {
                    adapter: modelPort,
                    model: () => normalizedText(config.model, 128),
                    reasoning: () => resolveTierReasoningOptions(config, 'digest'),
                    onUsage: (usage, messageCount, finishReason) => {
                        const price = resolveOpenAICompatibleModelRuntimeConfig({
                            openAiCompatibilityProfile: config.openAiCompatibilityProfile
                        }).profile.resolveModelPrice(normalizedText(config.model, 128), new Date());
                        runtimeLogger.info(Object.freeze({
                            event: 'groupmate.cognition.digest_usage',
                            messageCount,
                            finishReason: finishReason ?? null,
                            inputTokens: usage?.inputTokens ?? null,
                            outputTokens: usage?.outputTokens ?? null,
                            cacheHitTokens: usage?.inputCache?.hitTokens ?? null,
                            cacheMissTokens: usage?.inputCache?.missTokens ?? null,
                            priceAvailable: price !== undefined
                        }));
                    }
                }
            });
            configureProductionPersonalMemoryCommandPortV1(cognitionMemoryRuntime.commands);
            configureProductionCognitionObservationPort({
                observe: event => groupObserverHub.observeChannel('cognition', event)
            });
        }
        catch {
            const failedRuntime = cognitionMemoryRuntime;
            cognitionMemoryRuntime = null;
            await failedRuntime?.close().catch(() => undefined);
            runtimeLogger.error(Object.freeze({
                event: 'groupmate.cognition.initialization_failure',
                code: 'construction_failed'
            }));
        }
        try {
            stickerStore = new StickerStore(resolvePluginPath('data', 'stickers', 'stickers.sqlite'), resolvePluginPath('data', 'stickers', 'blobs'));
            stickerService = new StickerService({
                store: stickerStore,
                config: () => config,
                fetchFn: async (url, init) => {
                    const rawCap = Number(config.stickerMaxFileSizeMiB);
                    const maxMiB = Number.isFinite(rawCap) ? Math.min(Math.max(Math.trunc(rawCap), 1), 16) : 16;
                    const headers = {};
                    if (init?.headers !== undefined) {
                        for (const [k, v] of new Headers(init.headers).entries())
                            headers[k] = v;
                    }
                    const resp = await policyFetch.request({
                        url,
                        method: init?.method ?? 'GET',
                        headers,
                        signal: init?.signal ?? undefined,
                        timeoutMs: 15_000,
                        policy: {
                            kind: 'open_http',
                            maxBytes: maxMiB * 1024 * 1024,
                            allowedContentTypes: ['image/*', 'application/octet-stream']
                        }
                    });
                    return new Response(Buffer.from(resp.body), {
                        status: resp.status,
                        statusText: resp.statusText,
                        headers: resp.contentType ? { 'content-type': resp.contentType } : {}
                    });
                },
                fingerprintImage: (bytes, mimeType, signal) => browserPorts.computeImageFingerprint(bytes, mimeType, signal),
                getMasterIds: async () => (await masterIds()).map(id => String(id)),
                tagModel: {
                    adapter: modelPort,
                    model: () => normalizedText(config.model, 128),
                    reasoning: () => resolveStickerTagReasoningOptions(config),
                    resizeImage: (bytes, mimeType, maxDim, maxBytes) => browserPorts.resizeImage(bytes, mimeType, maxDim, maxBytes),
                    renderAnimatedStoryboard: (bytes, mimeType, options, signal) => browserPorts.renderAnimatedStoryboard(bytes, mimeType, options, signal),
                    onUsage: (usage, batchCount) => runtimeLogger.info(Object.freeze({
                        event: 'groupmate.stickers.tag_usage',
                        batchCount,
                        inputTokens: usage?.inputTokens ?? null,
                        outputTokens: usage?.outputTokens ?? null
                    }))
                },
                onDiagnostic: diagnostic => runtimeLogger.info(Object.freeze({
                    event: 'groupmate.stickers', ...diagnostic
                }))
            });
            configureProductionStickerObservationPortV1({
                observe: event => groupObserverHub.observeChannel('sticker', event)
            });
            configureProductionStickerCommandPortV1({
                handle: async (input) => stickerService !== null ? await stickerService.handleCommand(input) : false
            });
        }
        catch {
            const failedStickers = stickerService;
            const failedStore = stickerStore;
            stickerService = null;
            stickerStore = null;
            try {
                if (failedStickers !== null)
                    failedStickers.close();
                else
                    failedStore?.close();
            }
            catch { /* ignore cleanup error after sticker init failure */ }
            runtimeLogger.error(Object.freeze({
                event: 'groupmate.stickers.initialization_failure',
                code: 'construction_failed'
            }));
        }
        let groupReportService;
        let productionAgent;
        try {
            productionAgent = initializeProductionYunzaiAgent({
                bridge: {
                    config,
                    defaultSessionTtlSeconds: 30 * 86_400,
                    redis: redisClient,
                    policyFetch,
                    deepseekClient,
                    ...(stickerService === null ? {} : { stickerService }),
                    ...(cognitionMemoryRuntime === null ? {} : { cognitionService: cognitionMemoryRuntime.cognition }),
                    getMasterIds: masterIds,
                    getBotId: configuredBotId,
                    getImages: async (event) => collectEventImageUrls(event),
                    synthesizeAudio: async (event, text, voice, signal) => {
                        const mode = ttsMode();
                        const selectedVoice = await resolveToolVoice({
                            requested: voice,
                            mode,
                            actorId: eventActorId(event),
                            settings: presentationSettings,
                            vits: dependencies.vitsSpeakers,
                            azure: dependencies.azureVoices,
                            voicevox: dependencies.voiceVoxVoices
                        });
                        if (selectedVoice === null)
                            throw new Error('unsupported tool voice');
                        const result = await tts.synthesize({
                            target: eventTarget(event),
                            text,
                            mode,
                            voice: selectedVoice
                        }, signal);
                        if (result.kind !== 'ready')
                            throw new Error(`tool audio unavailable: ${result.code}`);
                        return result.audio;
                    },
                    loadGroupHistory: loadHostGroupHistory,
                    resizeVisionImage: (bytes, mimeType, maxDim, maxBytes) => browserPorts.resizeImage(bytes, mimeType, maxDim, maxBytes),
                    renderAnimatedStoryboard: (bytes, mimeType, options, signal) => browserPorts.renderAnimatedStoryboard(bytes, mimeType, options, signal),
                    segment: dependencies.segment,
                    logger: runtimeLogger
                },
                botPicker,
                outboundHost,
                presentationSettings,
                pendingConfig,
                hooks,
                chatPolicy,
                chatPreferences,
                ttsAdministration,
                billing,
                bymPolicy,
                buttonPolicy,
                pictureRenderer,
                tts,
                modelFactory: () => modelPort,
                onShutdown: () => {
                    try {
                        groupObserverHub.detach();
                    }
                    catch { /* best-effort shutdown cleanup */ }
                    try {
                        groupReportService?.close();
                    }
                    catch { /* best-effort shutdown cleanup */ }
                },
                ...(cognitionMemoryRuntime === null ? {} : {
                    personalMemoryRuntime: cognitionMemoryRuntime,
                    memoryActivity: cognitionMemoryRuntime.memoryActivity
                })
            });
        }
        catch (error) {
            try {
                groupObserverHub.detach();
            }
            catch { /* best-effort startup rollback cleanup */ }
            try {
                await cognitionMemoryRuntime?.close();
            }
            catch { /* best-effort startup rollback cleanup */ }
            try {
                stickerService?.close();
            }
            catch { /* best-effort startup rollback cleanup */ }
            throw error;
        }
        networkDiagnosticSink = event => {
            try {
                productionAgent.recordNetworkDiagnostic?.(event);
            }
            catch { /* best-effort network diagnostic forwarding */ }
        };
        const startupInventory = await productionAgent.inspectStartupInventory();
        runtimeLogger.info(Object.freeze({ event: 'groupmate.run.startup_inventory', ...startupInventory }));
        try {
            const atMeTracker = createAtMeTracker({
                redis: redisClient,
                enabled: () => config.atMeTrackerEnabled !== false
            });
            const createdAtMePort = createYunzaiAtMePort(atMeTracker);
            atMePort = createdAtMePort;
            configureProductionAtMePortV1(Object.freeze({
                observe: event => groupObserverHub.observeChannel('at_me', event),
                handleQuery: input => createdAtMePort.handleQuery(input),
                handleClearSelf: input => createdAtMePort.handleClearSelf(input),
                handleClearAll: input => createdAtMePort.handleClearAll(input)
            }));
        }
        catch {
            runtimeLogger.error(Object.freeze({
                event: 'groupmate.at_me.initialization_failure',
                code: 'construction_failed'
            }));
        }
        try {
            groupReportService = new GroupReportService({
                redis: redisClient,
                config: () => config,
                cognitionStore: cognitionMemoryRuntime?.store,
                loadHistory: async (event, targetDay) => {
                    const record = event !== null && typeof event === 'object'
                        ? event
                        : {};
                    const group = record.group !== null && typeof record.group === 'object'
                        ? record.group
                        : undefined;
                    if (record.isGroup !== true || typeof group?.getChatHistory !== 'function') {
                        return Object.freeze([]);
                    }
                    const getChatHistory = group.getChatHistory;
                    return await fetchFullDayGroupHistory({
                        getChatHistory: async (cursor, count) => await getChatHistory.call(group, cursor, count),
                        targetDay
                    }).catch(() => Object.freeze([]));
                },
                loadScheduledTarget: async (groupId, targetDay, opts) => {
                    const gidArg = Number(groupId) || groupId;
                    const candidateAccounts = [];
                    try {
                        candidateAccounts.push(configuredBotId({}));
                    }
                    catch { /* fall back to hostBot uin list */ }
                    const hostBotRaw = dependencies.hostBot();
                    const uinList = Array.isArray(hostBotRaw?.uin) ? hostBotRaw.uin : (hostBotRaw?.uin !== undefined ? [hostBotRaw.uin] : []);
                    for (const uin of uinList) {
                        const text = String(uin ?? '').trim();
                        if (text !== '' && text !== 'stdin' && !candidateAccounts.includes(text)) {
                            candidateAccounts.push(text);
                        }
                    }
                    let group;
                    let pickedBot;
                    for (const accountId of candidateAccounts) {
                        const bot = await botPicker.pick(accountId);
                        if (typeof bot?.pickGroup !== 'function')
                            continue;
                        const picked = await bot.pickGroup(gidArg);
                        if (picked !== null && picked !== undefined && typeof picked.sendMsg === 'function') {
                            group = picked;
                            pickedBot = bot;
                            break;
                        }
                    }
                    if (group === null || group === undefined || typeof group.sendMsg !== 'function')
                        return null;
                    const history = opts?.skipHistory !== true && typeof group.getChatHistory === 'function'
                        ? await fetchFullDayGroupHistory({
                            getChatHistory: async (cursor, count) => await group.getChatHistory(cursor, count),
                            targetDay
                        }).catch(() => Object.freeze([]))
                        : Object.freeze([]);
                    const seg = dependencies.segment();
                    const glEntry = pickedBot?.gl instanceof Map
                        ? (pickedBot.gl.get(gidArg) ?? pickedBot.gl.get(groupId))
                        : undefined;
                    const fallbackGroupName = `群${groupId}`;
                    const resolvedGroupName = [
                        group.group_name,
                        group.name,
                        group.info?.group_name,
                        group.info?.name,
                        glEntry?.group_name,
                        glEntry?.name
                    ].find((v) => typeof v === 'string' && v.trim() !== '' && v.trim() !== fallbackGroupName)?.trim() ?? fallbackGroupName;
                    return {
                        groupName: resolvedGroupName,
                        history,
                        sendImage: async (buf) => {
                            if (typeof seg?.image !== 'function')
                                throw new Error('segment.image unavailable');
                            await group.sendMsg(seg.image(buf));
                        },
                        sendText: async (text) => {
                            await group.sendMsg(text);
                        }
                    };
                },
                cacheDir: resolvePluginPath('data', 'reports'),
                onDiagnostic: entry => runtimeLogger.info(Object.freeze({
                    event: 'groupmate.report', ...entry
                })),
                analyzer: {
                    adapter: modelPort,
                    model: () => normalizedText(config.model, 128),
                    reasoning: () => resolveTierReasoningOptions(config, 'digest'),
                    onUsage: (usage, messageCount) => runtimeLogger.info(Object.freeze({
                        event: 'groupmate.report.usage',
                        messageCount,
                        inputTokens: usage?.inputTokens ?? null,
                        outputTokens: usage?.outputTokens ?? null
                    })),
                    onFailure: (reason, detail) => runtimeLogger.info(Object.freeze({
                        event: 'groupmate.report.analysis_failure',
                        reason,
                        ...detail
                    }))
                },
                renderImage: async (html) => await renderGroupReportImage(html, {
                    manager: dependencies.loadBrowserManager,
                    sharedLocalPort: browserPorts.local,
                    timeoutMs: () => config.chromeTimeoutMS,
                    closeBrowserAfterRender: () => config.closeBrowserAfterRender !== false,
                    onRelease: event => runtimeLogger.info(event)
                })
            });
            const reportController = createYunzaiReportController(groupReportService);
            configureProductionGroupReportPortV1(reportController);
        }
        catch {
            runtimeLogger.error(Object.freeze({
                event: 'groupmate.report.initialization_failure',
                code: 'construction_failed'
            }));
        }
        try {
            const webPreviewNetworkPolicy = new NetworkPolicy();
            const createdWebPreviewService = new WebPreviewService({
                config: () => config,
                redis: redisClient,
                policyFetch,
                deepseekClient,
                getMasterIds: async () => (await masterIds()).map(id => String(id)),
                authorizeUrl: async (url, signal) => {
                    try {
                        await webPreviewNetworkPolicy.authorize(url, openWebPolicy, signal);
                        return true;
                    }
                    catch {
                        return false;
                    }
                },
                renderCard: async (html, signal) => await renderWebPreviewCardImage(html, {
                    manager: dependencies.loadBrowserManager,
                    sharedLocalPort: browserPorts.local,
                    timeoutMs: () => config.chromeTimeoutMS,
                    closeBrowserAfterRender: () => config.closeBrowserAfterRender !== false,
                    onRelease: event => runtimeLogger.info(event)
                }).then(buf => signal?.aborted ? null : buf),
                captureWebPage: async (input, signal) => await browserPorts.captureWebPage(input, signal),
                onDiagnostic: entry => runtimeLogger.info(Object.freeze({
                    event: 'groupmate.web_preview', ...entry
                }))
            });
            webPreviewService = createdWebPreviewService;
            configureProductionWebPreviewPortV1({
                handleCommand: async (input) => await createdWebPreviewService.handleCommand(input),
                observeGroupMessage: async (input) => await groupObserverHub.observeWebPreview(input)
            });
        }
        catch {
            runtimeLogger.error(Object.freeze({
                event: 'groupmate.web_preview.initialization_failure',
                code: 'construction_failed'
            }));
        }
        const groupObserverAttached = groupObserverHub.attach();
        if (!groupObserverAttached) {
            runtimeLogger.info(Object.freeze({ event: 'groupmate.host.group_observer', attached: false }));
        }
        const { files, apps } = await loadHostApps({
            files: dependencies.listAppFiles(resolvePluginPath('apps')),
            importAppModule: dependencies.importAppModule,
            logger: runtimeLogger
        });
        dependencies.setGlobalNamespace({});
        if (config.enableToolbox) {
            runtimeLogger.info('提示：旧版 Fastify Web 管理面板（工具箱）已退役，不再自动启动；请改用原生锅巴管理配置');
        }
        const releaseStatus = finishReleaseLoad(files.length, apps);
        recordStatus('ready', { appCount: Object.keys(apps).length });
        runtimeLogger.info(`${pluginDisplayName}加载成功`);
        runtimeLogger.info(Object.freeze({ event: 'groupmate.release', status: releaseStatus }));
        runtimeLogger.info(`仓库地址 ${repositoryUrl}`);
        runtimeLogger.info('命令清单 docs/commands.md；发送 #chatgpt帮助 查看常用命令');
        runtimeLogger.info('**************************************');
        const rawShutdown = productionAgent.shutdown.bind(productionAgent);
        const wrappedAgent = Object.freeze({
            ...productionAgent,
            shutdown: async () => {
                try {
                    groupObserverHub.detach();
                }
                catch { /* best effort cleanup */ }
                try {
                    groupReportService?.close();
                }
                catch { /* best effort cleanup */ }
                return await rawShutdown();
            }
        });
        return Object.freeze({ apps, productionAgent: wrappedAgent, releaseStatus });
    }
    catch (error) {
        recordStatus('failed', { errorCode: sanitizeReadinessErrorCode(error) });
        throw error;
    }
}
