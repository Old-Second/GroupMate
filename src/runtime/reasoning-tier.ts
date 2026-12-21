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

export function resolveReasoningOutputLimit (
  reasoning: ModelReasoningOptions,
  baseLimit: number,
  thinkingLimit: number
): number {
  return reasoning.enabled ? Math.max(baseLimit, thinkingLimit) : baseLimit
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
