import plugin from '../../../lib/plugins/plugin.js'
import { Config } from '../utils/config.js'
import { render } from '../utils/common.js'
import { pluginDirectoryName } from '../dist/runtime/plugin-context.js'
import { buildHelpPanelData } from '../dist/runtime/help-panel.js'

export class help extends plugin {
  constructor () {
    super({
      name: 'GroupMate 帮助',
      dsc: 'GroupMate 帮助面板',
      event: 'message',
      priority: 500,
      rule: [
        {
          reg: '^#(chatgpt|ChatGPT|GroupMate|groupmate)(命令|帮助|菜单|help|说明|功能|指令|使用说明)$',
          fnc: 'help'
        }
      ]
    })
  }

  async help (e) {
    await render(e, pluginDirectoryName, 'help/index', {
      helpData: buildHelpPanelData(Config.toggleMode),
      version: Config.version
    })
  }
}
