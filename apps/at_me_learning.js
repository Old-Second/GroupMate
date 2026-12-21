import plugin from '../../../lib/plugins/plugin.js'
import { productionAtMeGatewayV1 } from '../dist/runtime/at-me-tracker.js'

const atMeGateway = productionAtMeGatewayV1()

export class groupMateAtMeObserver extends plugin {
  constructor () {
    super({
      name: 'GroupMate 艾特监听',
      dsc: '被动记录群内 @ 提及以便后续查询谁艾特了我',
      event: 'message.group',
      priority: 487
    })
  }

  async accept (event) {
    atMeGateway.observe(event)
    return false
  }
}
