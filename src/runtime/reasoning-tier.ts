import type { ModelReasoningEffort, ModelReasoningOptions } from '../agent/model/model-adapter.js'

export type ReasoningTierEffort = 'none' | 'low' | 'high' | 'max'
export type ReasoningTier = 'chat' | 'bym' | 'lightweight' | 'digest' | 'vision'

export const REASONING_TIER_EFFORTS: readonly ReasoningTierEffort[] = Object.freeze([
  'none', 'low', 'high', 'max'
])

export const DEFAULT_REASONING_TIER_EFFORTS: Readonly<Record<ReasoningTier, ReasoningTierEffort>> = Object.freeze({
  chat: 'high',
  bym: 'low',
  lightweight: 'none',
  digest: 'low',
  vision: 'low'
})

export function isReasoningTierEffort (value: unknown): value is ReasoningTierEffort {
  return value === 'none' || value === 'low' || value === 'high' || value === 'max'
}

export function normalizeReasoningTierEffort (
  value: unknown,
  fallback: ReasoningTierEffort
): ReasoningTierEffort {
  switch (value) {
    case 'none': return 'none'
    case 'low': return 'low'
    case 'medium':
    case 'high':
    case 'xhigh': return 'high'
    case 'max':
    case 'ultra': return 'max'
    default: return fallback
  }
}

export function toModelReasoningOptions (effort: ReasoningTierEffort): ModelReasoningOptions {
  if (effort === 'none') return Object.freeze({ enabled: false })
  return Object.freeze({ enabled: true, effort: effort as ModelReasoningEffort })
}

export type ModelTaskKind =
  | 'greeting'
  | 'poke_reply'
  | 'suggestion'
  | 'bym_gate'
  | 'translation'
  | 'personal_memory'
  | 'group_memory'
  | 'private_cognition'
  | 'group_cognition'
  | 'group_report'
  | 'sticker_tag'
  | 'image_caption'

export interface ModelTaskPolicy {
  readonly temperature: number
  readonly baseLimit: number
  readonly lowThinkingLimit: number
  readonly maxCeiling: number
}

export const MODEL_TASK_POLICIES: Readonly<Record<ModelTaskKind, ModelTaskPolicy>> = Object.freeze({
  greeting: Object.freeze({ temperature: 0.8, baseLimit: 128, lowThinkingLimit: 1_024, maxCeiling: 16_384 }),
  poke_reply: Object.freeze({ temperature: 0.8, baseLimit: 64, lowThinkingLimit: 1_024, maxCeiling: 16_384 }),
  suggestion: Object.freeze({ temperature: 0.7, baseLimit: 512, lowThinkingLimit: 1_024, maxCeiling: 16_384 }),
  bym_gate: Object.freeze({ temperature: 0.1, baseLimit: 256, lowThinkingLimit: 1_024, maxCeiling: 16_384 }),
  translation: Object.freeze({ temperature: 0.2, baseLimit: 2_048, lowThinkingLimit: 4_096, maxCeiling: 16_384 }),
  personal_memory: Object.freeze({ temperature: 0.2, baseLimit: 1_024, lowThinkingLimit: 2_048, maxCeiling: 16_384 }),
  group_memory: Object.freeze({ temperature: 0.2, baseLimit: 512, lowThinkingLimit: 2_048, maxCeiling: 16_384 }),
  private_cognition: Object.freeze({ temperature: 0.2, baseLimit: 2_048, lowThinkingLimit: 8_192, maxCeiling: 32_768 }),
  group_cognition: Object.freeze({ temperature: 0.2, baseLimit: 8_192, lowThinkingLimit: 32_768, maxCeiling: 131_072 }),
  group_report: Object.freeze({ temperature: 0.3, baseLimit: 2_048, lowThinkingLimit: 8_192, maxCeiling: 32_768 }),
  sticker_tag: Object.freeze({ temperature: 0.2, baseLimit: 2_048, lowThinkingLimit: 4_096, maxCeiling: 16_384 }),
  image_caption: Object.freeze({ temperature: 0.2, baseLimit: 1_024, lowThinkingLimit: 2_048, maxCeiling: 16_384 })
})

export function resolveReasoningOutputLimit (
  reasoning: ModelReasoningOptions,
  baseLimit: number,
  lowThinkingLimit: number,
  maxCeiling = 16_384
): number {
  if (!reasoning.enabled) return baseLimit
  switch (reasoning.effort) {
    case 'low':
      return Math.min(maxCeiling, Math.max(baseLimit, lowThinkingLimit))
    case 'max':
    case 'ultra':
      return Math.min(maxCeiling, Math.max(baseLimit, lowThinkingLimit * 4))
    case 'medium':
    case 'high':
    case 'xhigh':
    case undefined:
      return Math.min(maxCeiling, Math.max(baseLimit, lowThinkingLimit * 2))
  }
}

export function resolveTaskOutputLimit (
  task: ModelTaskKind,
  reasoning: ModelReasoningOptions,
  baseOverride?: number
): number {
  const policy = MODEL_TASK_POLICIES[task]
  return resolveReasoningOutputLimit(
    reasoning,
    baseOverride ?? policy.baseLimit,
    policy.lowThinkingLimit,
    policy.maxCeiling
  )
}

export function resolveLegacyTierReasoning (
  mode: unknown,
  effort: unknown,
  fallback: ReasoningTierEffort
): ModelReasoningOptions {
  if (mode === 'disabled') return Object.freeze({ enabled: false })
  if (effort === 'none') return Object.freeze({ enabled: false })
  if (mode === 'enabled') {
    const resolved = normalizeReasoningTierEffort(effort, fallback === 'none' ? 'high' : fallback)
    return toModelReasoningOptions(resolved)
  }
  if (effort !== undefined && effort !== null && effort !== '' && effort !== 'default') {
    return toModelReasoningOptions(normalizeReasoningTierEffort(effort, fallback))
  }
  return toModelReasoningOptions(fallback)
}

export function resolveTierReasoningOptions (
  config: Readonly<Record<string, unknown>> | null | undefined,
  tier: ReasoningTier
): ModelReasoningOptions {
  const cfg = config ?? {}
  switch (tier) {
    case 'chat':
      return resolveLegacyTierReasoning(
        cfg.apiThinkingMode,
        cfg.apiReasoningEffort,
        DEFAULT_REASONING_TIER_EFFORTS.chat
      )
    case 'bym':
      return resolveLegacyTierReasoning(
        cfg.bymThinkingMode,
        cfg.bymReasoningEffort,
        DEFAULT_REASONING_TIER_EFFORTS.bym
      )
    case 'lightweight':
      return toModelReasoningOptions(
        normalizeReasoningTierEffort(cfg.lightweightReasoningEffort, DEFAULT_REASONING_TIER_EFFORTS.lightweight)
      )
    case 'digest':
      return toModelReasoningOptions(
        normalizeReasoningTierEffort(cfg.digestReasoningEffort, DEFAULT_REASONING_TIER_EFFORTS.digest)
      )
    case 'vision':
      return toModelReasoningOptions(
        normalizeReasoningTierEffort(cfg.visionReasoningEffort, DEFAULT_REASONING_TIER_EFFORTS.vision)
      )
  }
}

export function resolveStickerTagReasoningOptions (
  config: Readonly<Record<string, unknown>> | null | undefined
): ModelReasoningOptions {
  const vision = resolveTierReasoningOptions(config, 'vision')
  if (!vision.enabled) return vision
  if (vision.effort === 'max' || vision.effort === 'ultra') return vision
  return Object.freeze({ enabled: true, effort: 'high' })
}
