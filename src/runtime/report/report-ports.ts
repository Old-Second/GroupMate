import { types as utilTypes } from 'node:util'

export interface GroupReportCommandInput {
  readonly event: unknown
  readonly text: string
  readonly replyText: (text: string) => Promise<void>
  readonly replyImage: (buffer: Buffer) => Promise<void>
}

export interface GroupReportPortV1 {
  readonly handle: (input: GroupReportCommandInput) => Promise<boolean>
}

let configuredPort: GroupReportPortV1 | null = null

function hasFunctionProp (value: unknown, key: string): boolean {
  if (value === null || typeof value !== 'object' || utilTypes.isProxy(value)) return false
  const desc = Object.getOwnPropertyDescriptor(value, key)
  return desc !== undefined && Object.hasOwn(desc, 'value') &&
    typeof desc.value === 'function' && !utilTypes.isProxy(desc.value)
}

export function configureProductionGroupReportPortV1 (port: GroupReportPortV1): void {
  if (configuredPort !== null || !hasFunctionProp(port, 'handle')) {
    throw new Error('群聊日报端口已配置或无效。')
  }
  configuredPort = port
}

export function productionGroupReportGatewayV1 (): GroupReportPortV1 {
  return Object.freeze({
    async handle (input: GroupReportCommandInput): Promise<boolean> {
      if (configuredPort === null) {
        await input.replyText('群聊日报服务尚未初始化。')
        return true
      }
      return await configuredPort.handle(input)
    }
  })
}
