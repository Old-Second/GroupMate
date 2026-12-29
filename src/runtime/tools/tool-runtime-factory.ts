import type { ToolDefinition } from '../../agent/tools/tool-definition.js'
import type { ToolRuntimeFacts, ToolTarget } from '../../agent/tools/tool-context.js'
import { ToolRegistry } from '../../agent/tools/tool-registry.js'
import { createGithubTool } from '../../tools/GithubTool.js'
import { createImageCaptionTool } from '../../tools/ImageCaptionTool.js'
import { createQueryGenshinTool } from '../../tools/QueryGenshinTool.js'
import { createQueryStarRailTool } from '../../tools/QueryStarRailTool.js'
import {
  createQueryUserinfoTool,
  type GroupMemberSummary
} from '../../tools/QueryUserinfoTool.js'
import { createSearchImageTool, type ImageSearchBackend } from '../../tools/SearchImageTool.js'
import { createSearchMusicTool } from '../../tools/SearchMusicTool.js'
import {
  createSearchTool,
  type PublicSearchSource,
  type SearchBackend
} from '../../tools/SearchTool.js'
import { createSearchVideoTool } from '../../tools/SearchVideoTool.js'
import { createBilibiliVideoTool } from '../../tools/BilibiliVideoTool.js'
import { createReactMessageTool, type ReactMessageOptions } from '../../tools/ReactMessageTool.js'
import { createWeatherTool } from '../../tools/WeatherTool.js'
import { createWebsiteTool } from '../../tools/WebsiteTool.js'
import type { GameQueryInput } from '../../tools/game-query-support.js'
import { PolicyFetch } from './policy-fetch.js'
import { createDrawTool } from '../../tools/DrawTool.js'
import { createProcessPictureTool } from '../../tools/ProcessPictureTool.js'
import { createSendAudioMessageTool } from '../../tools/SendAudioMessageTool.js'
import { createSendAvatarTool } from '../../tools/SendAvatarTool.js'
import { createSendDiceTool } from '../../tools/SendDiceTool.js'
import { createSendMessageTool } from '../../tools/SendMessageTool.js'
import { createSendMusicTool } from '../../tools/SendMusicTool.js'
import { createSendPictureTool } from '../../tools/SendPictureTool.js'
import { createSendRPSTool } from '../../tools/SendRPSTool.js'
import { createSendVideoTool } from '../../tools/SendVideoTool.js'
import type { ToolResource, VisibleToolServices } from '../../tools/visible-tool-support.js'
import { createEditCardTool } from '../../tools/EditCardTool.js'
import { createHandleMessageTool } from '../../tools/HandleMessageTool.js'
import { createJinyanTool } from '../../tools/JinyanTool.js'
import { createKickOutTool } from '../../tools/KickOutTool.js'
import { createSetTitleTool } from '../../tools/SetTitleTool.js'
import { createRandomChoiceTool } from '../../tools/RandomChoiceTool.js'
import { createDateTimeTool } from '../../tools/DateTimeTool.js'
import { createUnitConvertTool } from '../../tools/UnitConvertTool.js'
import { createGroupPollTool, createScheduledTaskTool } from '../../tools/GroupActivityTool.js'
import { createSearchStickersTool, createSendStickerTool } from '../../tools/StickerTool.js'
import { createSaveNoteTool } from '../../tools/NoteTool.js'
import { createReadDocumentTool, type ReadDocumentToolOptions } from '../../tools/ReadDocumentTool.js'
import type { ImageCaptionVisionModelPort } from '../../tools/ImageCaptionTool.js'
import type { AnimatedStoryboardRenderFn } from '../animated-storyboard.js'
import type { BoundedImageDataUrlOptions } from '../image-dimensions.js'
import type { DeepSeekToolClient } from './deepseek-tool-client.js'
import type { ActivityRecipientLookup, GroupActivityService } from '../activities/GroupActivityService.js'
import type { StickerService } from '../stickers/sticker-service.js'
import type { CognitionService } from '../cognition/cognition-service.js'
import type { QqManagementCapabilities } from '../../tools/management-tool-support.js'

export interface QueryToolRuntimeConfig {
  readonly searchSource: SearchBackend
  readonly publicSearchSource: PublicSearchSource
  readonly tavilyApiKey: string
  readonly bingApiKey: string
  readonly amapKey: string
  readonly amapApiBaseUrl: string
  readonly githubApiBaseUrl: string
  readonly githubApiKey: string
  readonly imageSearchSource: ImageSearchBackend
  readonly braveSearchApiKey: string
  readonly extraUrl: string
  readonly preferDeepSeekFetch?: boolean
  readonly maxVisionImageDimension?: number
}

export interface QueryToolRuntimeOptions {
  readonly policyFetch: PolicyFetch
  readonly config: QueryToolRuntimeConfig
  readonly deepseekClient?: DeepSeekToolClient
  readonly resolveDocumentFileUrl?: ReadDocumentToolOptions['resolveFileUrl']
  readonly currentGroupMembers: (
    groupId: string,
    signal: AbortSignal
  ) => Promise<ReadonlyMap<string, GroupMemberSummary>>
  readonly queryGame: (input: GameQueryInput, signal: AbortSignal) => Promise<ToolResource>
  readonly sendGameImage: (
    resource: ToolResource,
    target: ToolTarget,
    signal: AbortSignal
  ) => Promise<void>
  readonly visionModel?: ImageCaptionVisionModelPort
  readonly resizeVisionImage?: BoundedImageDataUrlOptions['resizeWithBrowser']
  readonly renderAnimatedStoryboard?: AnimatedStoryboardRenderFn
  readonly resolveImageRef?: (ref: string) => string | null
}

export interface QueryToolRuntime {
  readonly definitions: readonly ToolDefinition[]
  readonly registry: ToolRegistry
}

export function createToolRuntimeRegistry (
  ...definitionGroups: readonly (readonly ToolDefinition[])[]
): QueryToolRuntime {
  const definitions = Object.freeze(definitionGroups.flatMap(group => [...group]))
  return Object.freeze({ definitions, registry: new ToolRegistry(definitions) })
}

export function createVisibleToolDefinitions (services: VisibleToolServices): readonly ToolDefinition[] {
  return Object.freeze([
    createDrawTool(services),
    createProcessPictureTool(services),
    createSendPictureTool(services),
    createSendVideoTool(services),
    createSendAvatarTool(services),
    createSendMusicTool(services),
    createSendAudioMessageTool(services),
    createSendDiceTool(services),
    createSendRPSTool(services),
    createSendMessageTool(services)
  ])
}

export function createManagementToolDefinitions (
  capabilities: QqManagementCapabilities
): readonly ToolDefinition[] {
  return Object.freeze([
    createEditCardTool(capabilities),
    createJinyanTool(capabilities),
    createKickOutTool(capabilities),
    createSetTitleTool(capabilities),
    createHandleMessageTool(capabilities)
  ])
}

export function createGroupActivityDefinitions (service?: GroupActivityService,
  recipientLookup?: (facts: ToolRuntimeFacts) => ActivityRecipientLookup): readonly ToolDefinition[] {
  return Object.freeze([createGroupPollTool(service), createScheduledTaskTool(service, recipientLookup)])
}

export function createStickerDefinitions (
  services: VisibleToolServices,
  stickerService?: StickerService
): readonly ToolDefinition[] {
  return Object.freeze([
    createSearchStickersTool(stickerService),
    createSendStickerTool(services, stickerService)
  ])
}

export function createNoteDefinitions (
  cognitionService?: CognitionService
): readonly ToolDefinition[] {
  return Object.freeze([
    createSaveNoteTool(cognitionService)
  ])
}

export function createInteractionDefinitions (
  reactToMessage?: ReactMessageOptions['react']
): readonly ToolDefinition[] {
  return Object.freeze([
    createReactMessageTool(reactToMessage === undefined ? {} : { react: reactToMessage })
  ])
}

export function createQueryToolRuntime (options: QueryToolRuntimeOptions): QueryToolRuntime {
  const common = { policyFetch: options.policyFetch }
  const search = createSearchTool({
    ...common, backend: options.config.searchSource,
    publicSource: options.config.publicSearchSource,
    ...(options.deepseekClient === undefined ? {} : { deepseekClient: options.deepseekClient }),
    tavilyApiKey: options.config.tavilyApiKey,
    bingApiKey: options.config.bingApiKey
  })
  const definitions: readonly ToolDefinition[] = Object.freeze([
    search,
    createRandomChoiceTool(),
    createDateTimeTool(),
    createUnitConvertTool(),
    createWebsiteTool({
      ...common,
      ...(options.deepseekClient === undefined ? {} : { deepseekClient: options.deepseekClient }),
      ...(options.config.preferDeepSeekFetch === undefined ? {} : { preferDeepSeekFetch: options.config.preferDeepSeekFetch })
    }),
    createReadDocumentTool({
      ...common,
      ...(options.deepseekClient === undefined ? {} : { deepseekClient: options.deepseekClient }),
      ...(options.resolveDocumentFileUrl === undefined ? {} : { resolveFileUrl: options.resolveDocumentFileUrl })
    }),
    createWeatherTool({
      ...common, apiKey: options.config.amapKey, apiBaseUrl: options.config.amapApiBaseUrl
    }),
    createGithubTool({
      ...common, apiBaseUrl: options.config.githubApiBaseUrl, apiKey: options.config.githubApiKey
    }),
    createQueryUserinfoTool({ currentGroupMembers: options.currentGroupMembers }),
    createQueryGenshinTool({ queryGame: options.queryGame, sendImage: options.sendGameImage }),
    createQueryStarRailTool({ queryGame: options.queryGame, sendImage: options.sendGameImage }),
    createSearchImageTool({
      ...common, backend: options.config.imageSearchSource,
      tavilyApiKey: options.config.tavilyApiKey,
      braveApiKey: options.config.braveSearchApiKey
    }),
    createSearchVideoTool({ ...common, fallbackSearch: search }),
    createBilibiliVideoTool(common),
    createSearchMusicTool(common),
    createImageCaptionTool({
      ...common,
      apiBaseUrl: options.config.extraUrl,
      ...(options.config.maxVisionImageDimension === undefined ? {} : { maxVisionImageDimension: options.config.maxVisionImageDimension }),
      ...(options.visionModel === undefined ? {} : { visionModel: options.visionModel }),
      ...(options.resizeVisionImage === undefined ? {} : { resizeWithBrowser: options.resizeVisionImage }),
      ...(options.renderAnimatedStoryboard === undefined ? {} : { renderAnimatedStoryboard: options.renderAnimatedStoryboard }),
      ...(options.resolveImageRef === undefined ? {} : { resolveImageRef: options.resolveImageRef })
    })
  ])
  return createToolRuntimeRegistry(definitions)
}
