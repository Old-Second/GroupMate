// Yunzai loads JavaScript plugin classes; animated sticker ingestion & tagging live in TypeScript.
import plugin from '../../../lib/plugins/plugin.js'
import { observeProductionStickerEventV1 } from '../dist/runtime/stickers/sticker-ports.js'

export class stickerLearning extends plugin {
  constructor () {
    super({ name: 'GroupMate 群表情包学习', dsc: '被动采集群聊动画表情并按频次异步打标', event: 'message.group', priority: 488 })
  }

  async accept (event) {
    observeProductionStickerEventV1(event)
    return false
  }
}
