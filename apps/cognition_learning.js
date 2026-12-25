// Yunzai loads JavaScript plugin classes; eligibility, bounds and cognition live in TypeScript.
import plugin from '../../../lib/plugins/plugin.js'
import { observeProductionCognitionGroupMessage } from '../dist/runtime/cognition/cognition-observation.js'

export class cognitionLearning extends plugin {
  constructor () {
    super({ name: 'GroupMate 群认知采集', dsc: '被动缓冲群聊消息供自动归纳群档案与成员画像', event: 'message.group', priority: 489 })
  }

  async accept (event) {
    observeProductionCognitionGroupMessage(event)
    return false
  }
}
