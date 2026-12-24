import { configureProductionAtMePortV1, createAtMeTracker, createYunzaiAtMePort } from '../at-me-tracker.js'
import { resolveYunzaiGroupHistoryCursor } from '../agent-service-bridge.js'
import { configureAuxiliaryCompletionService } from '../auxiliary-completion-service.js'
import { fetchPaginatedGroupHistory } from '../cognition/cognition-service.js'
import { MODEL_TASK_POLICIES, resolveTierReasoningOptions } from '../reasoning-tier.js'
import { fetchFullDayGroupHistory } from '../report/group-report-history.js'
import { renderGroupReportImage } from '../report/group-report-renderer.js'
import { GroupReportService } from '../report/group-report-service.js'
import { configureProductionGroupReportPortV1 } from '../report/report-ports.js'
import { createYunzaiReportController } from '../yunzai-report-controller.js'
import { configureProductionGroupMemoryObservationPortV1 } from '../group-memory-observation.js'
import { resolveOpenAICompatibleModelRuntimeConfig } from '../model-runtime-config.js'
import { configureProductionPersonalMemoryCommandPortV1 } from '../personal-memory-command.js'
import { configureProductionPersonalMemoryOperationsPortV1 } from '../personal-memory-operations.js'
import {
  pluginDisplayName,
  repositoryUrl,
  resolvePluginPath
} from '../plugin-context.js'
import { createPendingIndicatorConfigPort } from '../presentation/pending-indicator-config.js'
import { createPresentationSettingsPort } from '../presentation/presentation-settings.js'
import {
  initializeProductionPersonalMemoryRuntimeV1,
  type ProductionPersonalMemoryRuntimeV1
} from '../production-personal-memory-loader.js'
import {
  initializeProductionYunzaiAgent,
  type ProductionYunzaiAgent
} from '../production-yunzai-agent.js'
import {
  configureProductionStickerCommandPortV1,
  configureProductionStickerObservationPortV1
} from '../stickers/sticker-ports.js'
import { StickerService } from '../stickers/sticker-service.js'
import { StickerStore } from '../stickers/sticker-store.js'
import { resolveToolVoice } from '../tools/tool-voice-selection.js'
import { createDeepSeekToolClient, type DeepSeekToolClient } from '../tools/deepseek-tool-client.js'
import { PolicyFetch } from '../tools/policy-fetch.js'
import { configureTranslationService, translate } from '../translation-service.js'
import { createHostBilling, type HostBillingDependencies } from './host-billing.js'
import { createHostBotRegistry } from './host-bot-registry.js'
import { createHostBrowserRenderPorts, createHostPictureRenderer, type HostPictureRendererDependencies } from './host-browser-picture.js'
import { collectEventImageUrls, createHostChatPolicy } from './host-chat-policy.js'
import {
  projectBymPolicySnapshot,
  projectButtonPolicySnapshot,
  projectPresentationSafeConfig,
  resolveTtsMode
} from './host-config-projection.js'
import { finiteInteger, normalizedText, type HostConfigSource } from './host-config-values.js'
import { createHostModelPort, type HostModelPortDependencies } from './host-model-port.js'
import { createHostOutbound } from './host-outbound.js'
import { createHostChatPreferences } from './host-preferences.js'
import { createHostPresentationHooks } from './host-presentation-hooks.js'
import { createHostTtsAdministration } from './host-tts-administration.js'
import { createHostTtsPort, type HostTtsBackendDependencies } from './host-tts-backend.js'
import type { HostAzureVoice, HostVoiceVoxVoice } from './host-voice-tables.js'
import { groupMateRelease } from './loaded-release.js'

export interface HostCompositionLogger {
  info(message: unknown): void
  warn(message: unknown): void
  error(message: unknown): void
  debug(message: unknown): void
}

export interface HostCompositionRedis {
  get(key: string): Promise<string | null>
  set(key: string, value: string, options?: unknown): Promise<unknown>
  del(key: string): Promise<unknown>
  eval?(script: string, options?: unknown): Promise<unknown>
  [key: string]: unknown
}

export interface HostCompositionDependencies {
  readonly config: HostConfigSource
  readonly setTtsMode: (mode: string) => void
  readonly redis: HostCompositionRedis | null | undefined
  readonly logger?: Partial<HostCompositionLogger>
  readonly hostBot: () => unknown
  readonly loadHostConfig: () => Promise<unknown>
  readonly ensureSegment: () => Promise<unknown>
  readonly segment: () => unknown
  readonly setGlobalNamespace: (value: Record<string, unknown>) => void
  readonly fetch: HostModelPortDependencies['fetch'] &
  HostBillingDependencies['fetch'] &
  HostPictureRendererDependencies['fetch'] &
  HostTtsBackendDependencies['fetch']
  readonly readTextFileSync: (filePath: string) => string
  readonly readTextFile: (filePath: string) => Promise<string>
  readonly statFile: HostTtsBackendDependencies['statFile']
  readonly readFile: HostTtsBackendDependencies['readFile']
  readonly unlinkFile: HostTtsBackendDependencies['unlinkFile']
  readonly listAppFiles: (directory: string) => readonly string[]
  readonly importAppModule: (file: string) => Promise<Readonly<Record<string, unknown>>>
  readonly loadPostprocessors: () => Promise<readonly unknown[]>
  readonly convertFaces: (text: string, enableRobotAt: boolean, event: unknown) => Promise<unknown>
  readonly loadBrowserManager: HostPictureRendererDependencies['manager']
  readonly loadUploadRecord: HostTtsBackendDependencies['loadUploadRecord']
  readonly vitsSpeakers: readonly string[]
  readonly convertSpeaker: (speaker: string) => string
  readonly generateVitsAudio: HostTtsBackendDependencies['generateVitsAudio']
  readonly azureVoices: readonly HostAzureVoice[]
  readonly azureTts: HostTtsBackendDependencies['azureTts']
  readonly voiceVoxVoices: readonly HostVoiceVoxVoice[]
  readonly voiceVoxTts: HostTtsBackendDependencies['voiceVoxTts']
}

export interface HostAppLoadResult {
  readonly files: readonly string[]
  readonly apps: Record<string, unknown>
}

export interface HostBootstrapResult {
  readonly apps: Record<string, unknown>
  readonly productionAgent: ProductionYunzaiAgent
  readonly releaseStatus: ReturnType<ReturnType<typeof groupMateRelease.begin>>
}

let activeHostDeepSeekTools: DeepSeekToolClient | null = null
let activeHostPolicyFetch: PolicyFetch | null = null

export function getHostDeepSeekTools (): DeepSeekToolClient | null {
  return activeHostDeepSeekTools
}

export function getHostPolicyFetch (): PolicyFetch | null {
  return activeHostPolicyFetch
}

function normalizeLogger (logger?: Partial<HostCompositionLogger>): HostCompositionLogger {
  return Object.freeze<HostCompositionLogger>({
    info: message => logger?.info?.(message),
    warn: message => logger?.warn?.(message),
    error: message => logger?.error?.(message),
    debug: message => logger?.debug?.(message)
  })
}

export async function loadHostGroupHistory (event: unknown, limit: unknown): Promise<readonly unknown[]> {
  const record = event !== null && typeof event === 'object'
    ? event as Readonly<Record<string, unknown>>
    : {}
  const group = record.group !== null && typeof record.group === 'object'
    ? record.group as Readonly<Record<string, unknown>>
    : undefined
  if (record.isGroup !== true || typeof group?.getChatHistory !== 'function') {
    return Object.freeze([])
  }
  const getChatHistory = group.getChatHistory as (cursor: unknown, count: number) => Promise<unknown>
  const targetCount = Math.max(1, Math.min(200, Number(limit) || 20))
  try {
    const history = await fetchPaginatedGroupHistory({
      getChatHistory: async (cursor, count) => await getChatHistory.call(group, cursor, count),
      initialCursor: resolveYunzaiGroupHistoryCursor(event as never),
      targetCount,
      pageSize: Math.min(100, targetCount),
      maxPages: Math.min(8, Math.max(1, Math.ceil(targetCount / 20) + 1))
    })
    return Object.freeze(Array.isArray(history) ? history.slice(-targetCount) : [])
  } catch {
    return Object.freeze([])
  }
}

export async function loadHostApps (input: Readonly<{
  readonly files: readonly string[]
  readonly importAppModule: (file: string) => Promise<Readonly<Record<string, unknown>>>
  readonly logger: HostCompositionLogger
}>): Promise<HostAppLoadResult> {
  const files = input.files.filter(file => file.endsWith('.js'))
  const loaded = await Promise.allSettled(files.map(async file => await input.importAppModule(file)))
  const apps: Record<string, unknown> = {}
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]!
    const name = file.replace(/\.js$/, '')
    const result = loaded[index]!
    if (result.status !== 'fulfilled') {
      input.logger.error(`载入插件错误：${name}`)
      input.logger.error(result.reason)
      continue
    }
    const exportedEntries = Object.entries(result.value).filter(([, value]) => value !== undefined)
    if (exportedEntries.length === 0) continue
    apps[name] = exportedEntries[0]![1]
    for (let exportIndex = 1; exportIndex < exportedEntries.length; exportIndex += 1) {
      const [exportKey, exportedValue] = exportedEntries[exportIndex]!
      const appKey = Object.hasOwn(apps, exportKey) ? `${name}_${exportKey}` : exportKey
      apps[appKey] = exportedValue
    }
  }
  return Object.freeze({ files: Object.freeze(files), apps })
}

export async function bootstrapGroupMateHost (
  dependencies: HostCompositionDependencies
): Promise<HostBootstrapResult> {
  const runtimeLogger = normalizeLogger(dependencies.logger)
  const redisClient = dependencies.redis
  if (redisClient === undefined || redisClient === null) {
    throw new Error('GroupMate requires the Yunzai Redis runtime')
  }

  const config = dependencies.config
  runtimeLogger.info('**************************************')
  runtimeLogger.info(`${pluginDisplayName}加载中`)
  const finishReleaseLoad = groupMateRelease.begin(resolvePluginPath())

  await dependencies.ensureSegment()

  const ttsMode = () => resolveTtsMode(config)

  const {
    botPicker,
    configuredBotId,
    eventActorId,
    eventTarget,
    masterIds
  } = createHostBotRegistry({
    config,
    hostBot: dependencies.hostBot,
    loadHostConfig: dependencies.loadHostConfig as never
  })

  const buttonPolicy = Object.freeze({
    snapshot: () => projectButtonPolicySnapshot(config)
  })

  const { outboundHost } = createHostOutbound({
    segment: dependencies.segment as never,
    botPicker,
    buttonPolicy
  })

  const presentationSettings = createPresentationSettingsPort({
    loadUserJson: async actorId => await redisClient.get(`CHATGPT:USER:${actorId}`),
    // Live2D has no auditable independent renderer; force live2d off at runtime while keeping saved config untouched.
    currentSafeConfig: () => Object.freeze({
      ...projectPresentationSafeConfig(config),
      live2d: false
    })
  })
  const pendingConfig = createPendingIndicatorConfigPort(redisClient as never)

  const chatPreferences = createHostChatPreferences({ redis: redisClient, config })

  const policyFetch = new PolicyFetch()
  const deepseekClient = createDeepSeekToolClient({
    policyFetch,
    config: () => config
  })
  activeHostPolicyFetch = policyFetch
  activeHostDeepSeekTools = deepseekClient

  const chatPolicy = createHostChatPolicy({
    config,
    redis: redisClient,
    readTextFile: dependencies.readTextFile,
    eventActorId,
    azureVoices: dependencies.azureVoices,
    deepseekClient,
    policyFetch
  })

  const ttsAdministration = createHostTtsAdministration({
    config,
    setTtsMode: dependencies.setTtsMode,
    vitsSpeakers: dependencies.vitsSpeakers,
    convertSpeaker: dependencies.convertSpeaker,
    azureVoices: dependencies.azureVoices,
    voiceVoxVoices: dependencies.voiceVoxVoices
  })

  const billing = createHostBilling({ config, fetch: dependencies.fetch })

  const bymPolicy = Object.freeze({
    snapshot: () => projectBymPolicySnapshot(config)
  })

  const hooks = createHostPresentationHooks({
    config,
    redis: redisClient,
    eventActorId,
    chatPreferences,
    azureVoices: dependencies.azureVoices,
    loadPostprocessors: dependencies.loadPostprocessors,
    convertFaces: dependencies.convertFaces
  })

  const modelPort = createHostModelPort({ config, fetch: dependencies.fetch })

  const browserPorts = createHostBrowserRenderPorts({
    config,
    manager: dependencies.loadBrowserManager,
    logger: runtimeLogger
  })

  const pictureRenderer = createHostPictureRenderer({
    config,
    manager: dependencies.loadBrowserManager,
    fetch: dependencies.fetch,
    template: dependencies.readTextFileSync(resolvePluginPath('resources/reply/groupmate.html')),
    live2dDirectory: resolvePluginPath('server/static/live2d'),
    logger: runtimeLogger,
    browserPorts
  })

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
      }, signal)
      if (!result.ok) throw new Error(result.message)
      return result.data
    },
    translate,
    loadUploadRecord: dependencies.loadUploadRecord,
    segment: dependencies.segment as never,
    fetch: dependencies.fetch,
    statFile: dependencies.statFile,
    readFile: dependencies.readFile,
    unlinkFile: dependencies.unlinkFile
  })

  configureAuxiliaryCompletionService({
    model: () => normalizedText(config.model, 256),
    adapter: modelPort,
    timeoutMs: () => finiteInteger(config.defaultTimeoutMs, 120_000, 1, 120_000),
    reasoning: () => resolveTierReasoningOptions(config, 'lightweight')
  })
  configureTranslationService({
    model: {
      model: () => normalizedText(config.model, 256),
      adapter: modelPort,
      timeoutMs: () => finiteInteger(config.defaultTimeoutMs, 120_000, 1, 120_000),
      temperature: MODEL_TASK_POLICIES.translation.temperature,
      reasoning: () => resolveTierReasoningOptions(config, 'lightweight')
    },
    fetch: dependencies.fetch as never,
    logger: runtimeLogger
  })

  let personalMemoryRuntime: ProductionPersonalMemoryRuntimeV1 | null = null
  try {
    personalMemoryRuntime = await initializeProductionPersonalMemoryRuntimeV1({
      botInstanceId: 'groupmate-production-v1',
      storageDirectory: resolvePluginPath('data', 'memory'),
      deploymentMode: () => config.personalMemoryMode as never,
      recallMaxItems: () => config.personalMemoryRecallMaxItems as never,
      recallMaxTokens: () => config.personalMemoryRecallMaxTokens as never,
      recallTimeoutMs: () => config.personalMemoryRecallTimeoutMs as never,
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
    })
    if (personalMemoryRuntime !== null) {
      configureProductionPersonalMemoryOperationsPortV1(personalMemoryRuntime.operations)
      configureProductionPersonalMemoryCommandPortV1(personalMemoryRuntime.commands)
      if (personalMemoryRuntime.groupObservation !== undefined) {
        configureProductionGroupMemoryObservationPortV1(personalMemoryRuntime.groupObservation)
      }
    }
  } catch {
    const failedRuntime = personalMemoryRuntime
    personalMemoryRuntime = null
    await failedRuntime?.close().catch(() => undefined)
    runtimeLogger.error(Object.freeze({
      event: 'groupmate.personal_memory.initialization_failure',
      code: 'construction_failed'
    }))
  }

  let stickerService: StickerService | null = null
  try {
    const stickerStore = new StickerStore(
      resolvePluginPath('data', 'stickers', 'stickers.sqlite'),
      resolvePluginPath('data', 'stickers', 'blobs')
    )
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
    })
    configureProductionStickerObservationPortV1({
      observe: event => stickerService?.observeGroupEvent(event)
    })
    configureProductionStickerCommandPortV1({
      handle: async input => stickerService !== null ? await stickerService.handleCommand(input) : false
    })
  } catch {
    const failedStickers = stickerService
    stickerService = null
    try { failedStickers?.close() } catch { /* ignore cleanup error after sticker init failure */ }
    runtimeLogger.error(Object.freeze({
      event: 'groupmate.stickers.initialization_failure',
      code: 'construction_failed'
    }))
  }

  const productionAgent = initializeProductionYunzaiAgent({
    bridge: {
      config,
      redis: redisClient as never,
      policyFetch,
      deepseekClient,
      ...(stickerService === null ? {} : { stickerService }),
      ...(personalMemoryRuntime?.cognition === undefined ? {} : { cognitionService: personalMemoryRuntime.cognition }),
      getMasterIds: masterIds,
      getBotId: configuredBotId,
      getImages: async event => collectEventImageUrls(event),
      synthesizeAudio: async (event, text, voice, signal) => {
        const mode = ttsMode()
        const selectedVoice = await resolveToolVoice({
          requested: voice,
          mode,
          actorId: eventActorId(event),
          settings: presentationSettings,
          vits: dependencies.vitsSpeakers,
          azure: dependencies.azureVoices,
          voicevox: dependencies.voiceVoxVoices
        })
        if (selectedVoice === null) throw new Error('unsupported tool voice')
        const result = await tts.synthesize({
          target: eventTarget(event),
          text,
          mode,
          voice: selectedVoice
        }, signal)
        if (result.kind !== 'ready') throw new Error(`tool audio unavailable: ${result.code}`)
        return result.audio
      },
      loadGroupHistory: loadHostGroupHistory,
      segment: dependencies.segment as never,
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
  })

  const startupInventory = await productionAgent.inspectStartupInventory()
  runtimeLogger.info(Object.freeze({ event: 'groupmate.run.startup_inventory', ...startupInventory }))

  try {
    const atMeTracker = createAtMeTracker({
      redis: redisClient,
      enabled: () => config.atMeTrackerEnabled !== false
    })
    configureProductionAtMePortV1(createYunzaiAtMePort(atMeTracker))
  } catch {
    runtimeLogger.error(Object.freeze({
      event: 'groupmate.at_me.initialization_failure',
      code: 'construction_failed'
    }))
  }

  let groupReportService: GroupReportService | undefined
  try {
    groupReportService = new GroupReportService({
      redis: redisClient,
      config: () => config,
      cognitionStore: personalMemoryRuntime?.cognition?.store,
      loadHistory: async (event, targetDay) => {
        const record = event !== null && typeof event === 'object'
          ? event as Readonly<Record<string, unknown>>
          : {}
        const group = record.group !== null && typeof record.group === 'object'
          ? record.group as Readonly<Record<string, unknown>>
          : undefined
        if (record.isGroup !== true || typeof group?.getChatHistory !== 'function') {
          return Object.freeze([])
        }
        const getChatHistory = group.getChatHistory as (cursor: string | number | undefined, count: number) => Promise<unknown>
        return await fetchFullDayGroupHistory({
          getChatHistory: async (cursor, count) => await getChatHistory.call(group, cursor, count),
          targetDay
        }).catch(() => Object.freeze([]))
      },
      loadScheduledTarget: async (groupId, targetDay, opts) => {
        type ScheduledGroupLike = {
          name?: string
          getChatHistory?: (cursor: string | number | undefined, count: number) => Promise<unknown>
          sendMsg?: (msg: unknown) => Promise<unknown>
        }
        type ScheduledBotLike = {
          pickGroup?: (gid: number | string) => ScheduledGroupLike | Promise<ScheduledGroupLike | null | undefined>
        }
        const gidArg = Number(groupId) || groupId
        const candidateAccounts: string[] = []
        try {
          candidateAccounts.push(configuredBotId({}))
        } catch { /* fall back to hostBot uin list */ }
        const hostBotRaw = dependencies.hostBot() as { uin?: unknown } | null | undefined
        const uinList = Array.isArray(hostBotRaw?.uin) ? hostBotRaw.uin : (hostBotRaw?.uin !== undefined ? [hostBotRaw.uin] : [])
        for (const uin of uinList) {
          const text = String(uin ?? '').trim()
          if (text !== '' && text !== 'stdin' && !candidateAccounts.includes(text)) {
            candidateAccounts.push(text)
          }
        }
        let group: ScheduledGroupLike | null | undefined
        for (const accountId of candidateAccounts) {
          const bot = await botPicker.pick(accountId) as ScheduledBotLike | null | undefined
          if (typeof bot?.pickGroup !== 'function') continue
          const picked = await bot.pickGroup(gidArg)
          if (picked !== null && picked !== undefined && typeof picked.sendMsg === 'function') {
            group = picked
            break
          }
        }
        if (group === null || group === undefined || typeof group.sendMsg !== 'function') return null
        const history = opts?.skipHistory !== true && typeof group.getChatHistory === 'function'
          ? await fetchFullDayGroupHistory({
              getChatHistory: async (cursor, count) => await group.getChatHistory!(cursor, count),
              targetDay
            }).catch(() => Object.freeze([]))
          : Object.freeze([])
        const seg = dependencies.segment() as { image?: (buf: Buffer) => unknown } | undefined
        return {
          groupName: typeof group.name === 'string' && group.name.trim() !== '' ? group.name.trim() : `群${groupId}`,
          history,
          sendImage: async buf => {
            if (typeof seg?.image !== 'function') throw new Error('segment.image unavailable')
            await group.sendMsg!(seg.image(buf))
          },
          sendText: async text => {
            await group.sendMsg!(text)
          }
        }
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
      renderImage: async html => await renderGroupReportImage(html, {
        manager: dependencies.loadBrowserManager,
        sharedLocalPort: browserPorts.local,
        timeoutMs: () => config.chromeTimeoutMS,
        closeBrowserAfterRender: () => config.closeBrowserAfterRender !== false,
        onRelease: event => runtimeLogger.info(event)
      })
    })
    const reportController = createYunzaiReportController(groupReportService)
    configureProductionGroupReportPortV1(reportController)
  } catch {
    runtimeLogger.error(Object.freeze({
      event: 'groupmate.report.initialization_failure',
      code: 'construction_failed'
    }))
  }

  const { files, apps } = await loadHostApps({
    files: dependencies.listAppFiles(resolvePluginPath('apps')),
    importAppModule: dependencies.importAppModule,
    logger: runtimeLogger
  })

  dependencies.setGlobalNamespace({})

  if (config.enableToolbox) {
    runtimeLogger.info('提示：旧版 Fastify Web 管理面板（工具箱）已退役，不再自动启动；请改用原生锅巴管理配置')
  }

  const releaseStatus = finishReleaseLoad(files.length, apps)
  runtimeLogger.info(`${pluginDisplayName}加载成功`)
  runtimeLogger.info(Object.freeze({ event: 'groupmate.release', status: releaseStatus }))
  runtimeLogger.info(`仓库地址 ${repositoryUrl}`)
  runtimeLogger.info('命令清单 docs/commands.md；发送 #chatgpt帮助 查看常用命令')
  runtimeLogger.info('**************************************')

  const rawShutdown = productionAgent.shutdown.bind(productionAgent)
  const wrappedAgent = Object.freeze({
    ...productionAgent,
    shutdown: async () => {
      try { groupReportService?.close() } catch { /* best effort cleanup */ }
      return await rawShutdown()
    }
  })
  return Object.freeze({ apps, productionAgent: wrappedAgent, releaseStatus })
}
