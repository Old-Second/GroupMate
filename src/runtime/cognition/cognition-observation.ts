import { types as utilTypes } from 'node:util'

/**
 * Passive group message observation side channel feeding the single-store
 * cognition buffer. Observation never replies, throws, or blocks the host.
 */
export interface CognitionGroupObservationPort {
  readonly observe: (event: unknown) => void
}

let configuredPort: CognitionGroupObservationPort | null = null

function validPort (value: unknown): value is CognitionGroupObservationPort {
  if (value === null || typeof value !== 'object' || utilTypes.isProxy(value)) return false
  const descriptor = Object.getOwnPropertyDescriptor(value, 'observe')
  return descriptor !== undefined && Object.hasOwn(descriptor, 'value') &&
    typeof descriptor.value === 'function' && !utilTypes.isProxy(descriptor.value)
}

export function configureProductionCognitionObservationPort (
  port: CognitionGroupObservationPort
): void {
  if (configuredPort !== null || !validPort(port)) {
    throw new Error('群认知观察端口已配置或无效。')
  }
  configuredPort = port
}

export function observeProductionCognitionGroupMessage (event: unknown): void {
  try { configuredPort?.observe(event) } catch { /* observation is a side channel: never throw into host */ }
}
