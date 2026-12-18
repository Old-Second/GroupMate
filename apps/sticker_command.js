import plugin from '../../../lib/plugins/plugin.js'
import { productionStickerCommandGatewayV1 } from '../dist/runtime/stickers/sticker-ports.js'

const stickerCommands = productionStickerCommandGatewayV1()

export class stickerCommand extends plugin {
  constructor () {
    super({
      name: 'GroupMate 群表情包管理',
      dsc: '管理群表情包采集开关、统计与停用',
      event: 'message',
      priority: 491,
      rule: [
        { reg: '^#群表情(?:\\s*.*)?$', fnc: 'manageStickers' }
      ]
    })
  }

  async manageStickers (event) {
    return await stickerCommands.handle(Object.freeze({
      event,
      text: typeof event?.msg === 'string' ? event.msg : '',
      replyText: async text => {
        if (typeof event?.reply !== 'function') throw new TypeError('sticker command reply is unavailable')
        await event.reply(text, true)
      }
    }))
  }
}
