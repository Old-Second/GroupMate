import plugin from '../../../lib/plugins/plugin.js'
import { productionAtMeGatewayV1 } from '../dist/runtime/at-me-tracker.js'

const atMeGateway = productionAtMeGatewayV1()

export class groupMateAtMe extends plugin {
  constructor () {
    super({
      name: 'GroupMate 艾特记录',
      dsc: '查询或清除最近 7 天在群里谁艾特了我',
      event: 'message.group',
      priority: 492,
      rule: [
        { reg: '^#?(?:谁|哪个)(?:艾特|@|at)(?:我|他|她|它)(?:\\s*(?:\\[CQ:at[^\\]]*\\]|@\\S+))?\\s*$', fnc: 'queryAtMe' },
        { reg: '^#?清除(?:艾特|at)数据$', fnc: 'clearSelf' },
        { reg: '^#?清除全部(?:艾特|at)数据$', fnc: 'clearAll' }
      ]
    })
  }

  async queryAtMe (event) {
    return await atMeGateway.handleQuery(Object.freeze({
      event,
      text: typeof event?.msg === 'string' ? event.msg : '',
      replyText: async text => {
        if (typeof event?.reply !== 'function') throw new TypeError('at-me reply is unavailable')
        await event.reply(text, true)
      }
    }))
  }

  async clearSelf (event) {
    return await atMeGateway.handleClearSelf(Object.freeze({
      event,
      replyText: async text => {
        if (typeof event?.reply !== 'function') throw new TypeError('at-me reply is unavailable')
        await event.reply(text, true)
      }
    }))
  }

  async clearAll (event) {
    return await atMeGateway.handleClearAll(Object.freeze({
      event,
      replyText: async text => {
        if (typeof event?.reply !== 'function') throw new TypeError('at-me reply is unavailable')
        await event.reply(text, true)
      }
    }))
  }
}
