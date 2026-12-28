import { types as utilTypes } from 'node:util'

export interface WebPreviewCommandInput {
  readonly event: unknown
  readonly text: string
  readonly replyText: (text: string) => Promise<void>
  readonly replyImage: (buffer: Buffer) => Promise<void>
}

export interface WebPreviewAutoInput {
  readonly event: unknown
  readonly text: string
  readonly replyText: (text: string) => Promise<void>
  readonly replyImage: (buffer: Buffer) => Promise<void>
}

export interface WebPreviewPortV1 {
  readonly handleCommand: (input: WebPreviewCommandInput) => Promise<boolean>
  readonly observeGroupMessage: (input: WebPreviewAutoInput) => Promise<void>
}

let configuredPort: WebPreviewPortV1 | null = null

function hasFunctionProp (value: unknown, key: string): boolean {
  if (value === null || typeof value !== 'object' || utilTypes.isProxy(value)) return false
  const desc = Object.getOwnPropertyDescriptor(value, key)
  return desc !== undefined && Object.hasOwn(desc, 'value') &&
    typeof desc.value === 'function' && !utilTypes.isProxy(desc.value)
}

export function configureProductionWebPreviewPortV1 (port: WebPreviewPortV1): void {
  if (configuredPort !== null || !hasFunctionProp(port, 'handleCommand') || !hasFunctionProp(port, 'observeGroupMessage')) {
    throw new Error('安全网页预览端口已配置或无效。')
  }
  configuredPort = port
}

export function productionWebPreviewGatewayV1 (): WebPreviewPortV1 {
  return Object.freeze({
    async handleCommand (input: WebPreviewCommandInput): Promise<boolean> {
      if (configuredPort === null) {
        await input.replyText('网页预览服务尚未初始化。')
        return true
      }
      return await configuredPort.handleCommand(input)
    },
    async observeGroupMessage (input: WebPreviewAutoInput): Promise<void> {
      if (configuredPort === null) return
      await configuredPort.observeGroupMessage(input)
    }
  })
}
