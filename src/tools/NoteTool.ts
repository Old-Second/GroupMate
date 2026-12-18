import type { ToolDefinition } from '../agent/tools/tool-definition.js'
import type { AuthorizedToolContext, ToolRuntimeFacts } from '../agent/tools/tool-context.js'
import type { ToolResult } from '../agent/tools/tool-result.js'
import { currentChannelResourceKeys } from '../agent/tools/resource-key.js'
import type { CognitionService } from '../runtime/cognition/cognition-service.js'
import { invalidArguments, textResult } from './query-tool-support.js'
import { currentChannelTarget } from './visible-tool-support.js'

const saveNoteSchema = {
  type: 'object',
  properties: {
    scope: { type: 'string', enum: ['personal', 'group'] as const },
    content: { type: 'string' }
  },
  required: ['scope', 'content'] as const,
  additionalProperties: false
} as const

export function createSaveNoteTool (cognitionService?: CognitionService): ToolDefinition {
  return Object.freeze({
    name: 'saveNote',
    version: 1 as const,
    aliases: Object.freeze([]),
    description: '记录当前发言人明确要求记住的长期备忘或偏好（scope="personal" 仅存该用户个人笔记；scope="group" 存当前群共同约定或记事）。禁止记录密码、手机号、证件号或第三方隐私。',
    inputSchema: saveNoteSchema,
    effect: 'side_effect' as const,
    risk: 'low' as const,
    readOnly: false,
    destructive: false,
    idempotency: 'semantic' as const,
    openWorld: false,
    timeoutMs: 5_000,
    maxOutputBytes: 4 * 1_024,
    network: 'none' as const,
    permission: 'current_channel' as const,
    executionClass: 'side_effect' as const,
    retrySafe: false,
    resourceKeys: currentChannelResourceKeys,
    resolveTarget: (_input: Readonly<Record<string, unknown>>, facts: ToolRuntimeFacts) => currentChannelTarget(facts),
    execute: async (input: Readonly<Record<string, unknown>>, context: AuthorizedToolContext): Promise<ToolResult> => {
      if (cognitionService === undefined) {
        return invalidArguments('笔记服务当前未启用。')
      }
      const scope = input.scope === 'group' ? 'group' : (input.scope === 'personal' ? 'personal' : null)
      if (scope === null) {
        return invalidArguments('scope 必须是 personal 或 group。')
      }
      const content = typeof input.content === 'string' ? input.content.trim() : ''
      if (content === '') {
        return invalidArguments('请提供要记住的内容。')
      }
      const groupId = context.facts.channel.kind === 'group' ? context.facts.channel.groupId : ''
      const userId = context.facts.actor.userId
      const result = cognitionService.saveNote({
        scope,
        accountId: context.facts.botId,
        groupId,
        userId,
        content
      })
      if (!result.ok) {
        return Object.freeze({
          status: 'denied' as const,
          effect: 'none' as const,
          reasonCode: 'permission_denied' as const,
          userMessage: result.message,
          retryable: false as const
        })
      }
      return textResult(result.message)
    }
  })
}
