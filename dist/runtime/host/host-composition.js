import { configureProductionAtMePortV1, createAtMeTracker, createYunzaiAtMePort } from '../at-me-tracker.js';
import { resolveYunzaiGroupHistoryCursor } from '../agent-service-bridge.js';
import { configureAuxiliaryCompletionService } from '../auxiliary-completion-service.js';
import { fetchPaginatedGroupHistory } from '../cognition/cognition-service.js';
import { MODEL_TASK_POLICIES, resolveTierReasoningOptions } from '../reasoning-tier.js';
import { fetchFullDayGroupHistory } from '../report/group-report-history.js';
import { renderGroupReportImage } from '../report/group-report-renderer.js';
import { GroupReportService } from '../report/group-report-service.js';
import { configureProductionGroupReportPortV1 } from '../report/report-ports.js';
import { createYunzaiReportController } from '../yunzai-report-controller.js';
import { configureProductionGroupMemoryObservationPortV1 } from '../group-memory-observation.js';
import { resolveOpenAICompatibleModelRuntimeConfig } from '../model-runtime-config.js';
import { configureProductionPersonalMemoryCommandPortV1 } from '../personal-memory-command.js';
import { configureProductionPersonalMemoryOperationsPortV1 } from '../personal-memory-operations.js';
import { pluginDisplayName, repositoryUrl, resolvePluginPath } from '../plugin-context.js';
import { createPendingIndicatorConfigPort } from '../presentation/pending-indicator-config.js';
import { createPresentationSettingsPort } from '../presentation/presentation-settings.js';
import { initializeProductionPersonalMemoryRuntimeV1 } from '../production-personal-memory-loader.js';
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
    try {
        const history = await fetchPaginatedGroupHistory({
            getChatHistory: async (cursor, count) => await getChatHistory.call(group, cursor, count),
            initialCursor: resolveYunzaiGroupHistoryCursor(event),
            targetCount,
            pageSize: Math.min(100, targetCount),
            maxPages: Math.min(8, Math.max(1, Math.ceil(targetCount / 20) + 1))
        });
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
    const redisClient = dependencies.redis;
    if (redisClient === undefined || redisClient === null) {
        throw new Error('GroupMate requires the Yunzai Redis runtime');
    }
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
    const policyFetch = new PolicyFetch();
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
    const modelPort = createHostModelPort({ config, fetch: dependencies.fetch });
    const browserPorts = createHostBrowserRenderPorts({
        config,
        manager: dependencies.loadBrowserManager,
        logger: runtimeLogger
    });
    const pictureRenderer = createHostPictureRenderer({
        config,
        manager: dependencies.loadBrowserManager,
        fetch: dependencies.fetch,
        template: dependencies.readTextFileSync(resolvePluginPath('resources/reply/groupmate.html')),
        live2dDirectory: resolvePluginPath('server/static/live2d'),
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
    let personalMemoryRuntime = null;
    try {
        personalMemoryRuntime = await initializeProductionPersonalMemoryRuntimeV1({
            botInstanceId: 'groupmate-production-v1',
            storageDirectory: resolvePluginPath('data', 'memory'),
            deploymentMode: () => config.personalMemoryMode,
            recallMaxItems: () => config.personalMemoryRecallMaxItems,
            recallMaxTokens: () => config.personalMemoryRecallMaxTokens,
            recallTimeoutMs: () => config.personalMemoryRecallTimeoutMs,
            candidateBot: accountId => botPicker.pick(accountId),
            candidateAdmission: diagnostic => runtimeLogger.info(Object.freeze({
                event: 'groupmate.personal_memory.shadow_admission', ...diagnostic
            })),
            derivedIndexFailure: operation => runtimeLogger.error(Object.freeze({
                event: 'groupmate.personal_memory.lexical_rebuild_failure', operation
            })),
            groupLearningEnabled: () => config.groupMemoryLearningEnabled !== false,
            groupLearningImplicitApproval: () => config.groupMemoryAutoApprovalEnabled !== false,
            groupLearningSilentApproval: () => config.groupMemoryAutoApprovalEnabled !== false,
            groupLearningDiagnostic: diagnostic => runtimeLogger.info(Object.freeze({
                event: 'groupmate.group_memory.learning', ...diagnostic
            })),
            cognitionConfig: () => config,
            cognitionDiagnostic: diagnostic => runtimeLogger.info(Object.freeze({
                event: 'groupmate.cognition', ...diagnostic
            })),
            getMasterIds: async () => (await masterIds()).map(id => String(id)),
            candidateModel: {
                adapter: modelPort,
                model: () => normalizedText(config.model, 128),
                reasoning: () => resolveTierReasoningOptions(config, 'digest'),
                resolveModelPrice: (model, now) => resolveOpenAICompatibleModelRuntimeConfig({
                    openAiCompatibilityProfile: config.openAiCompatibilityProfile
                }).profile.resolveModelPrice(model, now),
                onUsage: (usage, cost) => runtimeLogger.info(Object.freeze({
                    event: 'groupmate.personal_memory.extraction_usage',
                    purpose: 'shadow_candidate',
                    inputTokens: usage?.inputTokens ?? null,
                    outputTokens: usage?.outputTokens ?? null,
                    cacheHitTokens: usage?.inputCache?.hitTokens ?? null,
                    cacheMissTokens: usage?.inputCache?.missTokens ?? null,
                    referenceCostKind: cost.kind,
                    referenceCostPicoYuan: cost.kind === 'unavailable' ? null : cost.picoYuan.toString(),
                    catalogVersion: cost.catalogVersion
                }))
            }
        });
        if (personalMemoryRuntime !== null) {
            configureProductionPersonalMemoryOperationsPortV1(personalMemoryRuntime.operations);
            configureProductionPersonalMemoryCommandPortV1(personalMemoryRuntime.commands);
            if (personalMemoryRuntime.groupObservation !== undefined) {
                configureProductionGroupMemoryObservationPortV1(personalMemoryRuntime.groupObservation);
            }
        }
    }
    catch {
        const failedRuntime = personalMemoryRuntime;
        personalMemoryRuntime = null;
        await failedRuntime?.close().catch(() => undefined);
        runtimeLogger.error(Object.freeze({
            event: 'groupmate.personal_memory.initialization_failure',
            code: 'construction_failed'
        }));
    }
    let stickerService = null;
    try {
        const stickerStore = new StickerStore(resolvePluginPath('data', 'stickers', 'stickers.sqlite'), resolvePluginPath('data', 'stickers', 'blobs'));
        stickerService = new StickerService({
            store: stickerStore,
            config: () => config,
            getMasterIds: async () => (await masterIds()).map(id => String(id)),
            tagModel: {
                adapter: modelPort,
                model: () => normalizedText(config.model, 128),
                reasoning: () => resolveTierReasoningOptions(config, 'vision'),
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
            observe: event => stickerService?.observeGroupEvent(event)
        });
        configureProductionStickerCommandPortV1({
            handle: async (input) => stickerService !== null ? await stickerService.handleCommand(input) : false
        });
    }
    catch {
        const failedStickers = stickerService;
        stickerService = null;
        try {
            failedStickers?.close();
        }
        catch { /* ignore cleanup error after sticker init failure */ }
        runtimeLogger.error(Object.freeze({
            event: 'groupmate.stickers.initialization_failure',
            code: 'construction_failed'
        }));
    }
    const productionAgent = initializeProductionYunzaiAgent({
        bridge: {
            config,
            redis: redisClient,
            policyFetch,
            deepseekClient,
            ...(stickerService === null ? {} : { stickerService }),
            ...(personalMemoryRuntime?.cognition === undefined ? {} : { cognitionService: personalMemoryRuntime.cognition }),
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
        ...(personalMemoryRuntime === null ? {} : {
            personalMemoryRuntime,
            memoryActivity: personalMemoryRuntime.memoryActivity
        })
    });
    const startupInventory = await productionAgent.inspectStartupInventory();
    runtimeLogger.info(Object.freeze({ event: 'groupmate.run.startup_inventory', ...startupInventory }));
    try {
        const atMeTracker = createAtMeTracker({
            redis: redisClient,
            enabled: () => config.atMeTrackerEnabled !== false
        });
        configureProductionAtMePortV1(createYunzaiAtMePort(atMeTracker));
    }
    catch {
        runtimeLogger.error(Object.freeze({
            event: 'groupmate.at_me.initialization_failure',
            code: 'construction_failed'
        }));
    }
    let groupReportService;
    try {
        groupReportService = new GroupReportService({
            redis: redisClient,
            config: () => config,
            cognitionStore: personalMemoryRuntime?.cognition?.store,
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
                for (const accountId of candidateAccounts) {
                    const bot = await botPicker.pick(accountId);
                    if (typeof bot?.pickGroup !== 'function')
                        continue;
                    const picked = await bot.pickGroup(gidArg);
                    if (picked !== null && picked !== undefined && typeof picked.sendMsg === 'function') {
                        group = picked;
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
                return {
                    groupName: typeof group.name === 'string' && group.name.trim() !== '' ? group.name.trim() : `群${groupId}`,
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
                reasoning: () => resolveTierReasoningOptions(config, 'digest')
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
                groupReportService?.close();
            }
            catch { /* best effort cleanup */ }
            return await rawShutdown();
        }
    });
    return Object.freeze({ apps, productionAgent: wrappedAgent, releaseStatus });
}
