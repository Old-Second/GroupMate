import { isDeepStrictEqual } from 'node:util'

type Configuration = Record<string, unknown>

export function resolveForwardToolDetailsSetting (
  value: unknown,
  forwardReasoning: boolean
): boolean {
  return typeof value === 'boolean' ? value : forwardReasoning
}

export function selectPersistedConfig (
  configuration: Readonly<Configuration>,
  defaults: Readonly<Configuration>
): Configuration {
  const persisted: Configuration = {}
  for (const [key, value] of Object.entries(configuration)) {
    if (!isDeepStrictEqual(value, defaults[key])) {
      persisted[key] = value
    }
  }
  return persisted
}

export function selectImportableConfig (
  candidate: Readonly<Configuration>,
  supportedKeys: readonly string[]
): Configuration {
  const supported = new Set(supportedKeys)
  return Object.fromEntries(
    Object.entries(candidate).filter(([key]) => supported.has(key))
  )
}

// A close/reopen may happen entirely between two group messages. A generation
// invalidates in-memory permissions even when the final setting looks unchanged.
let learningGeneration = 0

export function groupLearningGeneration (): number { return learningGeneration }

export function observeGroupLearningSetting (field: PropertyKey, previous: unknown, current: unknown): void {
  if (previous !== current && (field === 'groupMemoryLearningEnabled' ||
    field === 'groupMemoryAutoApprovalEnabled' || field === 'personalMemoryMode')) learningGeneration++
}
