/** Bridge configuration only. Tool policy readers intentionally use different defaults. */
export type RuntimeConfig = Readonly<Record<string, unknown>>

export function configText (config: RuntimeConfig, key: string): string {
  const value = config[key]
  return typeof value === 'string' ? value.trim() : ''
}

export function configBoolean (config: RuntimeConfig, key: string, fallback = false): boolean {
  return typeof config[key] === 'boolean' ? config[key] === true : fallback
}

export function configInteger (
  config: RuntimeConfig,
  key: string,
  fallback: number,
  minimum: number,
  maximum: number
): number {
  const value = config[key]
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(Math.max(Math.trunc(value), minimum), maximum)
    : fallback
}

export function configNumber (
  config: RuntimeConfig,
  key: string,
  minimum: number,
  maximum: number
): number | undefined {
  const value = config[key]
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(Math.max(value, minimum), maximum)
    : undefined
}

export function configStringList (config: RuntimeConfig, key: string): readonly string[] {
  const value = config[key]
  return Object.freeze(Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [])
}
