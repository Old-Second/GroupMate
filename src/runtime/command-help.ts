interface HelpPlugin {
  readonly name: string
  readonly dsc?: string
  readonly rule?: readonly { readonly fnc?: string, readonly reg?: unknown }[]
}

interface Registration {
  readonly name?: string
  readonly plugin?: HelpPlugin
  readonly class?: new () => HelpPlugin
}

const categories = ['对话', '管理', '娱乐', '人物设定']
const visible = categories.join('|')
const helpRule = (choices: string) => `^#?(chatgpt)(${choices})?指令表(帮助|搜索(.+))?`
export const commandHelpRule = helpRule('对话|管理|娱乐|绘图|人物设定|聊天记录')

type CommandHelp =
  | { kind: 'notice', text: string }
  | { kind: 'search', title: string, lines: string[] }
  | { kind: 'list', title: string, lines: string[] }

function visiblePlugin (name: string): boolean {
  return (/^chatgpt/i.test(name) && name !== 'ChatGPT-Plugin 聊天记录') ||
    /^GroupMate (?:工具审批|对话偏好|主人诊断|长期记忆|群表情包管理|群聊日报|艾特记录|帮助)$/.test(name)
}

// TRSS already holds the initialized plugin. Older loaders exposed only the constructor.
function registeredPlugin (entry: Registration): HelpPlugin | undefined {
  if (entry.plugin) return entry.plugin
  if (!entry.class || (entry.name && !visiblePlugin(entry.name))) return
  try {
    return new entry.class()
  } catch {
    // A missing host facility in another command must not disable the whole catalogue.
    return undefined
  }
}

/** Render both views from the same registered rules without changing dispatch or permissions. */
export function buildCommandHelp (registrations: readonly Registration[], message: string): CommandHelp {
  const input = message.trim().replace(/^#?chatgpt/i, '')
  const title = 'chatgpt' + input
  if (input.startsWith('聊天记录指令表')) {
    return { kind: 'notice', text: '当前暂不支持导出 OpenAI-compatible 聊天记录' }
  }
  if (input.startsWith('绘图指令表')) {
    return { kind: 'notice', text: '绘图分类已停用，请发送 #chatgpt指令表帮助 查看可用分类。' }
  }
  const category = categories.find(name => input.startsWith(`${name}指令表`))
  const query = input.slice((category?.length ?? 0) + '指令表'.length)
  if (query === '帮助') {
    return { kind: 'notice', text: [
      '#chatgpt指令表 查看本插件的可用指令',
      `#chatgpt(${visible})指令表 查看对应分类的指令`,
      '#chatgpt指令表搜索关键词 在指令中查找关键词'
    ].join('\n') }
  }
  const keyword = /^搜索(.+)/.exec(query)?.[1]?.toLowerCase()
  const lines: string[] = []
  for (const entry of registrations) {
    const plugin = registeredPlugin(entry)
    if (!plugin?.rule?.length || !visiblePlugin(plugin.name)) continue
    if (category && !plugin.name.includes(category)) continue
    const patterns = plugin.rule.map(rule => {
      if (plugin.name === 'ChatGPT-Plugin 管理' && rule.fnc === 'commandHelp') return helpRule(visible)
      return String(rule.reg ?? '')
    }).filter(Boolean)
    if (keyword) {
      lines.push(...patterns.filter(pattern => pattern.toLowerCase().includes(keyword)))
    } else if (patterns.length) {
      const name = (category ? '功能名称: ' : '') + plugin.name
      const commands = patterns.map(pattern => pattern.includes('[#*0-9]')
        ? '表情合成功能只需要发送两个emoji表情即可'
        : pattern)
      lines.push(`${name}\n功能介绍：${plugin.dsc ?? ''}\n正则指令:\n${commands.join('\n')}\n`)
    }
  }
  return { kind: keyword ? 'search' : 'list', title, lines }
}
