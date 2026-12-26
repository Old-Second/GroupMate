import type { ToolDefinition } from '../agent/tools/tool-definition.js'
import { currentChannelResourceKeys } from '../agent/tools/resource-key.js'
import { invalidArguments, upstreamFailure } from './query-tool-support.js'
import { visibleDefinition, visibleResult } from './visible-tool-support.js'

export interface ReactMessageOptions {
  readonly react?: (input: Readonly<{
    readonly target: 'current' | 'quoted'
    readonly emojiId: string
    readonly signal: AbortSignal
  }>) => Promise<boolean>
}

const EMOJI_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  赞: '76',
  点赞: '76',
  笑哭: '182',
  旺柴: '277',
  狗头: '277',
  爱心: '66',
  惊讶: '0',
  无语: '174',
  吃瓜: '271',
  流汗: '27',
  牛: '299',
  比心: '319',
  裂开: '357',
  鼓掌: '99',
  ok: '124',
  OK: '124'
})

export function resolveEmojiLikeId (raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (Object.hasOwn(EMOJI_ALIASES, trimmed)) return EMOJI_ALIASES[trimmed]!
  const lower = trimmed.toLowerCase()
  if (Object.hasOwn(EMOJI_ALIASES, lower)) return EMOJI_ALIASES[lower]!
  if (/^\d{1,5}$/.test(trimmed)) return trimmed
  return null
}

const inputSchema = {
  type: 'object',
  properties: {
    emoji: { type: 'string' },
    target: { type: 'string', enum: ['current', 'quoted'] }
  },
  required: ['emoji', 'target'],
  additionalProperties: false
} as const

export function createReactMessageTool (options: ReactMessageOptions): ToolDefinition {
  return visibleDefinition({
    name: 'reactToMessage',
    description: '在群聊中给当前或被引用的消息贴一个 QQ 表情回应（如 赞、笑哭、旺柴、爱心、吃瓜、鼓掌或表情 ID），适合轻互动而不刷屏。',
    inputSchema,
    resourceKeys: currentChannelResourceKeys,
    execute: async (input, context) => {
      if (context.facts.channel.kind !== 'group') {
        return invalidArguments('仅群聊支持给消息贴表情回应。')
      }
      if (options.react === undefined) {
        return upstreamFailure('当前宿主暂不支持贴表情回应。', false)
      }
      const emojiId = resolveEmojiLikeId(String(input.emoji ?? ''))
      if (emojiId === null) {
        return invalidArguments('表情名称或 ID 无效，可选：赞、笑哭、旺柴、爱心、惊讶、无语、吃瓜、流汗、鼓掌、比心、裂开。')
      }
      const target = input.target === 'quoted' ? 'quoted' : 'current'
      const ok = await options.react({ target, emojiId, signal: context.signal })
      return ok
        ? visibleResult(`已给消息贴上表情回应（${emojiId}）。`)
        : upstreamFailure(target === 'quoted' ? '当前没有可贴表情的引用消息或贴表情失败。' : '贴表情回应失败。', false)
    }
  })
}
