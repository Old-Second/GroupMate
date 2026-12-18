import { types as utilTypes } from 'node:util'
import type { StickerCommandInput } from './sticker-service.js'

export interface StickerObservationPortV1 {
  readonly observe: (event: unknown) => void
}

export interface StickerCommandPortV1 {
  readonly handle: (input: StickerCommandInput) => Promise<boolean>
}

let configuredObservationPort: StickerObservationPortV1 | null = null
let configuredCommandPort: StickerCommandPortV1 | null = null

function hasFunctionProp (value: unknown, key: string): boolean {
  if (value === null || typeof value !== 'object' || utilTypes.isProxy(value)) return false
  const desc = Object.getOwnPropertyDescriptor(value, key)
  return desc !== undefined && Object.hasOwn(desc, 'value') &&
    typeof desc.value === 'function' && !utilTypes.isProxy(desc.value)
}

export function configureProductionStickerObservationPortV1 (port: StickerObservationPortV1): void {
  if (configuredObservationPort !== null || !hasFunctionProp(port, 'observe')) {
    throw new Error('群表情观察端口已配置或无效。')
  }
  configuredObservationPort = port
}

export function observeProductionStickerEventV1 (event: unknown): void {
  try {
    configuredObservationPort?.observe(event)
  } catch { /* passive side channel must never throw to host */ }
}

export function configureProductionStickerCommandPortV1 (port: StickerCommandPortV1): void {
  if (configuredCommandPort !== null || !hasFunctionProp(port, 'handle')) {
    throw new Error('群表情命令端口已配置或无效。')
  }
  configuredCommandPort = port
}

export function productionStickerCommandGatewayV1 (): StickerCommandPortV1 {
  return Object.freeze({
    async handle (input: StickerCommandInput): Promise<boolean> {
      if (configuredCommandPort === null) {
        await input.replyText('群表情包服务尚未初始化。')
        return true
      }
      return await configuredCommandPort.handle(input)
    }
  })
}
