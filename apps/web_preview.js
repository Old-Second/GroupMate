import plugin from '../../../lib/plugins/plugin.js'
import { productionWebPreviewGatewayV1 } from '../dist/runtime/web-preview/web-preview-ports.js'

const webPreviewGateway = productionWebPreviewGatewayV1()

export class groupMateWebPreview extends plugin {
  constructor () {
    super({
      name: 'GroupMate 安全网页预览',
      dsc: '群内公网 http(s) 链接自动预览卡片与显式 #预览 / #截图 命令（自动拦截人机验证）',
      event: 'message',
      priority: 494,
      rule: [
        { reg: '^#(?:网页预览|预览|网页截图|截图)(?:\\s+[\\s\\S]+|\\s*)$', fnc: 'handlePreview' }
      ]
    })
  }

  async accept (event) {
    if (event?.isGroup !== true) return false
    const text = typeof event?.msg === 'string' ? event.msg : (typeof event?.raw_message === 'string' ? event.raw_message : '')
    if (!/https?:\/\//i.test(text)) return false
    void webPreviewGateway.observeGroupMessage(Object.freeze({
      event,
      text,
      replyText: async reply => {
        if (typeof event?.reply !== 'function') return
        await event.reply(reply, true)
      },
      replyImage: async buffer => {
        if (typeof event?.reply !== 'function' || typeof segment?.image !== 'function') return
        await event.reply(segment.image(buffer), true)
      }
    })).catch(() => undefined)
    return false
  }

  async handlePreview (event) {
    return await webPreviewGateway.handleCommand(Object.freeze({
      event,
      text: typeof event?.msg === 'string' ? event.msg : '',
      replyText: async reply => {
        if (typeof event?.reply !== 'function') throw new TypeError('web preview reply is unavailable')
        await event.reply(reply, true)
      },
      replyImage: async buffer => {
        if (typeof event?.reply !== 'function' || typeof segment?.image !== 'function') {
          throw new TypeError('web preview image reply is unavailable')
        }
        await event.reply(segment.image(buffer), true)
      }
    }))
  }
}
