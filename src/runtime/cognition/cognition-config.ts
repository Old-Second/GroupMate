export interface CognitionRuntimeConfig {
  readonly enabled: boolean
  readonly maxMessages: number
  readonly nightlyHour: number
  readonly minMessages: number
  readonly groupProfileMaxChars: number
  readonly memberProfileMaxChars: number
  readonly maxNotesPerScope: number
}

export const DEFAULT_COGNITION_RUNTIME_CONFIG: CognitionRuntimeConfig = Object.freeze({
  enabled: true,
  maxMessages: 2_000,
  nightlyHour: 3,
  minMessages: 15,
  groupProfileMaxChars: 600,
  memberProfileMaxChars: 280,
  maxNotesPerScope: 40
})

export const COGNITION_CONFIG_BOUNDS = Object.freeze({
  maxMessages: Object.freeze({ min: 20, max: 5_000 }),
  nightlyHour: Object.freeze({ min: 0, max: 23 }),
  minMessages: Object.freeze({ min: 1, max: 200 }),
  groupProfileMaxChars: Object.freeze({ min: 100, max: 1_500 }),
  memberProfileMaxChars: Object.freeze({ min: 80, max: 600 }),
  maxNotesPerScope: Object.freeze({ min: 5, max: 200 })
})

function boundedInt (value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return fallback
  const int = Math.floor(num)
  if (int < min) return min
  if (int > max) return max
  return int
}

export function resolveCognitionRuntimeConfig (
  source: Readonly<Record<string, unknown>> | null | undefined
): CognitionRuntimeConfig {
  const cfg = source ?? {}
  return Object.freeze({
    enabled: cfg.cognitionDigestEnabled !== false,
    maxMessages: boundedInt(
      cfg.cognitionDigestMaxMessages,
      DEFAULT_COGNITION_RUNTIME_CONFIG.maxMessages,
      COGNITION_CONFIG_BOUNDS.maxMessages.min,
      COGNITION_CONFIG_BOUNDS.maxMessages.max
    ),
    nightlyHour: boundedInt(
      cfg.cognitionDigestNightlyHour,
      DEFAULT_COGNITION_RUNTIME_CONFIG.nightlyHour,
      COGNITION_CONFIG_BOUNDS.nightlyHour.min,
      COGNITION_CONFIG_BOUNDS.nightlyHour.max
    ),
    minMessages: boundedInt(
      cfg.cognitionDigestMinMessages,
      DEFAULT_COGNITION_RUNTIME_CONFIG.minMessages,
      COGNITION_CONFIG_BOUNDS.minMessages.min,
      COGNITION_CONFIG_BOUNDS.minMessages.max
    ),
    groupProfileMaxChars: boundedInt(
      cfg.cognitionGroupProfileMaxChars,
      DEFAULT_COGNITION_RUNTIME_CONFIG.groupProfileMaxChars,
      COGNITION_CONFIG_BOUNDS.groupProfileMaxChars.min,
      COGNITION_CONFIG_BOUNDS.groupProfileMaxChars.max
    ),
    memberProfileMaxChars: boundedInt(
      cfg.cognitionMemberProfileMaxChars,
      DEFAULT_COGNITION_RUNTIME_CONFIG.memberProfileMaxChars,
      COGNITION_CONFIG_BOUNDS.memberProfileMaxChars.min,
      COGNITION_CONFIG_BOUNDS.memberProfileMaxChars.max
    ),
    maxNotesPerScope: boundedInt(
      cfg.cognitionMaxNotesPerScope,
      DEFAULT_COGNITION_RUNTIME_CONFIG.maxNotesPerScope,
      COGNITION_CONFIG_BOUNDS.maxNotesPerScope.min,
      COGNITION_CONFIG_BOUNDS.maxNotesPerScope.max
    )
  })
}
