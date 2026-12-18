import type { MemoryActivity } from './observability/memory-activity.js'
import type { MemoryDependency } from '../agent/context/ContextDependency.js'
import { types as utilTypes } from 'node:util'
import type { PersonalMemoryCommandPortV1 } from './personal-memory-command.js'
import type { MemoryCandidateModelV1 } from '../agent/memory/OpenAiMemoryCandidateExtractor.js'
import type { PostReplyMemoryCandidatePortV1, ShadowMemoryAdmissionDiagnosticV1 } from './ProductionShadowMemory.js'
import type { GroupMemoryObservationPortV1 } from './group-memory-observation.js'
import type { GroupMemoryLearningDiagnosticV1 } from './GroupMemoryLearning.js'
import type { CognitionService } from './cognition/cognition-service.js'

export type ProductionPersonalMemoryModeV1 = 'off' | 'explicit' | 'shadow' | 'automatic'

export interface ProductionPersonalMemoryRecallSourceV1 {
  readonly authority?: (input: unknown, refs: readonly MemoryDependency[], signal: AbortSignal) => Promise<string | null>
  readonly recall: (input: unknown, signal?: AbortSignal) => Promise<unknown>
}

export interface ProductionPersonalMemoryOperationsPortV1 {
  readonly inspect: (signal?: AbortSignal) => Promise<unknown>
  readonly execute: (request: unknown, signal?: AbortSignal) => Promise<unknown>
}

export interface ProductionPersonalMemoryRuntimeV1 {
  readonly memoryActivity?: MemoryActivity
  readonly recallSource: ProductionPersonalMemoryRecallSourceV1
  readonly operations: ProductionPersonalMemoryOperationsPortV1
  readonly commands: PersonalMemoryCommandPortV1
  readonly postReplyCandidate?: PostReplyMemoryCandidatePortV1
  readonly waitForCandidateIdle?: () => Promise<void>
  /** Present only when group learning is composed; it never replies or blocks the host. */
  readonly groupObservation?: GroupMemoryObservationPortV1
  readonly waitForGroupLearningIdle?: () => Promise<void>
  readonly cognition?: CognitionService
  readonly close: () => Promise<void>
}

export interface ProductionPersonalMemoryRuntimeOptionsV1 {
  readonly botInstanceId: string
  readonly storageDirectory: string
  readonly deploymentMode: () => ProductionPersonalMemoryModeV1
  readonly recallMaxItems: () => number
  readonly recallMaxTokens: () => number
  readonly recallTimeoutMs: () => number
  readonly candidateModel?: MemoryCandidateModelV1
  readonly candidateBot?: (accountId: string) => unknown
  readonly candidateAdmission?: (diagnostic: ShadowMemoryAdmissionDiagnosticV1) => void
  /** Reports a committed canonical write whose derived lexical projection could not be rebuilt. */
  readonly derivedIndexFailure?: (operation: string) => void
  /** Owner switch for automatic group memory candidates; administrators still review every one. */
  readonly groupLearningEnabled?: () => boolean
  /**
   * Owner switch for the public-notice window. On: an announced, conflict-free
   * automatic candidate is saved when no administrator acts within it. Off: every
   * candidate keeps requiring an administrator's explicit approval.
   */
  readonly groupLearningImplicitApproval?: () => boolean
  readonly groupLearningSilentApproval?: () => boolean
  readonly groupLearningDiagnostic?: (diagnostic: GroupMemoryLearningDiagnosticV1) => void
  readonly cognitionConfig?: () => Readonly<Record<string, unknown>>
  readonly cognitionDiagnostic?: (diagnostic: Readonly<Record<string, unknown>>) => void
  readonly getMasterIds?: () => Promise<readonly string[]>
}

export interface ProductionPersonalMemoryRuntimeModuleV1 {
  readonly createProductionPersonalMemoryRuntimeV1: (
    options: ProductionPersonalMemoryRuntimeOptionsV1
  ) => Promise<ProductionPersonalMemoryRuntimeV1>
}

interface InitializeProductionPersonalMemoryRuntimeOptionsV1 extends
ProductionPersonalMemoryRuntimeOptionsV1 {
  readonly loadModule?: () => Promise<ProductionPersonalMemoryRuntimeModuleV1>
}

const MODES = new Set<ProductionPersonalMemoryModeV1>([
  'off', 'explicit', 'shadow', 'automatic'
])

function currentMode (
  source: () => ProductionPersonalMemoryModeV1
): ProductionPersonalMemoryModeV1 | null {
  try {
    const value = Reflect.apply(source, undefined, []) as unknown
    return typeof value === 'string' && MODES.has(value as ProductionPersonalMemoryModeV1)
      ? value as ProductionPersonalMemoryModeV1
      : null
  } catch {
    return null
  }
}

function runtimeModule (
  value: ProductionPersonalMemoryRuntimeModuleV1
): ProductionPersonalMemoryRuntimeModuleV1 {
  if (value === null || typeof value !== 'object' || utilTypes.isProxy(value)) {
    throw new TypeError('production personal memory module is invalid')
  }
  const descriptor = Object.getOwnPropertyDescriptor(value, 'createProductionPersonalMemoryRuntimeV1')
  if (descriptor === undefined || !Object.hasOwn(descriptor, 'value') ||
    typeof descriptor.value !== 'function' || utilTypes.isProxy(descriptor.value)) {
    throw new TypeError('production personal memory module is invalid')
  }
  return value
}

export async function initializeProductionPersonalMemoryRuntimeV1 (
  options: InitializeProductionPersonalMemoryRuntimeOptionsV1
): Promise<ProductionPersonalMemoryRuntimeV1 | null> {
  const mode = currentMode(options.deploymentMode)
  if (mode === null || mode === 'off') return null
  const loadModule = options.loadModule ?? (async () => (
    await import('./production-personal-memory-runtime.js')
  ))
  const module = runtimeModule(await loadModule())
  return await module.createProductionPersonalMemoryRuntimeV1(Object.freeze({
    botInstanceId: options.botInstanceId,
    storageDirectory: options.storageDirectory,
    deploymentMode: options.deploymentMode,
    recallMaxItems: options.recallMaxItems,
    recallMaxTokens: options.recallMaxTokens,
    recallTimeoutMs: options.recallTimeoutMs,
    ...(options.candidateModel === undefined ? {} : { candidateModel: options.candidateModel }),
    ...(options.candidateBot === undefined ? {} : { candidateBot: options.candidateBot }),
    ...(options.candidateAdmission === undefined ? {} : { candidateAdmission: options.candidateAdmission }),
    ...(options.derivedIndexFailure === undefined ? {} : { derivedIndexFailure: options.derivedIndexFailure }),
    ...(options.groupLearningEnabled === undefined ? {} : { groupLearningEnabled: options.groupLearningEnabled }),
    ...(options.groupLearningImplicitApproval === undefined
      ? {}
      : { groupLearningImplicitApproval: options.groupLearningImplicitApproval }),
    ...(options.groupLearningSilentApproval === undefined
      ? {}
      : { groupLearningSilentApproval: options.groupLearningSilentApproval }),
    ...(options.groupLearningDiagnostic === undefined ? {} : { groupLearningDiagnostic: options.groupLearningDiagnostic }),
    ...(options.cognitionConfig === undefined ? {} : { cognitionConfig: options.cognitionConfig }),
    ...(options.cognitionDiagnostic === undefined ? {} : { cognitionDiagnostic: options.cognitionDiagnostic }),
    ...(options.getMasterIds === undefined ? {} : { getMasterIds: options.getMasterIds })
  }))
}
