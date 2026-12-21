import plugin from '../../../lib/plugins/plugin.js'
import { productionGroupReportGatewayV1 } from '../dist/runtime/report/report-ports.js'

const reportGateway = productionGroupReportGatewayV1()

export class groupMateReport extends plugin {
  constructor () {
    super({
      name: 'GroupMate 群聊日报',
      dsc: '生成本群每日活跃统计与 AI 话题总结日报',
      event: 'message',
      priority: 493,
      rule: [
        { reg: '^#群聊(?:日报|总结|报告)(?:\\s*.*)?$', fnc: 'handleReport' }
      ]
    })
  }

  async handleReport (event) {
    return await reportGateway.handle(Object.freeze({
      event,
      text: typeof event?.msg === 'string' ? event.msg : '',
      replyText: async text => {
        if (typeof event?.reply !== 'function') throw new TypeError('report reply is unavailable')
        await event.reply(text, true)
      },
      replyImage: async buffer => {
        if (typeof event?.reply !== 'function' || typeof segment?.image !== 'function') {
          throw new TypeError('report image reply is unavailable')
        }
        await event.reply(segment.image(buffer), true)
      }
    }))
  }
}
