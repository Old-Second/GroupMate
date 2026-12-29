import type { ToolDefinition } from '../agent/tools/tool-definition.js'
import type { ToolResult } from '../agent/tools/tool-result.js'
import { currentChannelResourceKeys } from '../agent/tools/resource-key.js'
import type { StickerService } from '../runtime/stickers/sticker-service.js'
import { invalidArguments, readOnlyDefinition, textResult } from './query-tool-support.js'
import {
  currentChannelTarget,
  sessionAddressForTarget,
  visibleDefinition,
  visibleResult,
  type VisibleToolServices
} from './visible-tool-support.js'

const searchInputSchema = {
  type: 'object',
  properties: {
    query: { type: 'string', description: '画面或文字关键词，可传空串 ""' },
    emotion: { type: 'string', description: '情绪标签如 无语、开心、笑哭，可传空串 ""' },
    limit: { type: 'integer', description: '返回条数，传 0 使用默认值' }
  },
  required: ['query', 'emotion', 'limit'] as const,
  additionalProperties: false
} as const

const sendInputSchema = {
  type: 'object',
  properties: {
    stickerId: { type: 'integer', description: '本轮可选表情包摘要或 searchStickers 返回的可用表情编号' }
  },
  required: ['stickerId'] as const,
  additionalProperties: false
} as const

export function createSearchStickersTool (stickerService?: StickerService): ToolDefinition {
  return readOnlyDefinition({
    name: 'searchStickers',
    description: '在本地表情包库里按语境、画面或情绪检索更多已打标的合规表情包（优先展示本群常见表情，也可复用跨群池）。若本轮上下文给出的可选表情里没有合适项，可先搜再调用 sendSticker 发送。',
    inputSchema: searchInputSchema,
    network: 'none',
    retrySafe: true,
    resourceKeys: currentChannelResourceKeys,
    execute: async (input, context) => {
      if (stickerService === undefined) {
        return textResult('表情包库当前未启用。')
      }
      if (context.facts.channel.kind !== 'group') {
        return textResult('当前不在群聊中，表情包库仅用于群聊。')
      }
      const groupId = context.facts.channel.groupId
      if (!stickerService.isAvailableForGroup(groupId)) {
        return textResult('本群已关闭表情包功能。')
      }
      const query = typeof input.query === 'string' ? input.query.trim() : ''
      const emotion = typeof input.emotion === 'string' ? input.emotion.trim() : ''
      const limit = typeof input.limit === 'number' && Number.isSafeInteger(input.limit) && input.limit > 0
        ? input.limit
        : undefined
      const hits = stickerService.searchForGroup(groupId, query, emotion, limit)
      if (hits.length === 0) {
        return textResult('未检索到匹配的可用表情包，直接用文字自然回复即可。')
      }
      const lines = hits.map(hit => {
        const parts = [`编号 #${hit.id}`]
        if (hit.summary !== '') parts.push(`画面：${hit.summary}`)
        if (hit.textInImage !== '') parts.push(`图内文字：${hit.textInImage}`)
        if (hit.emotions.length > 0) parts.push(`情绪：${hit.emotions.join('、')}`)
        if (hit.usageHint !== '') parts.push(`适用：${hit.usageHint}`)
        parts.push(hit.inCurrentGroup ? '本群常见' : '全局共享')
        return `- ${parts.join(' | ')}`
      })
      return textResult(`检索到 ${hits.length} 张可用表情包：\n${lines.join('\n')}`)
    }
  })
}

export function createSendStickerTool (
  services: VisibleToolServices,
  stickerService?: StickerService
): ToolDefinition {
  return visibleDefinition({
    name: 'sendSticker',
    description: '向当前群发送一张本地表情包（动画表情形式）。可直接发送本轮上下文给出的可选表情编号，也可使用之前 searchStickers 返回的编号（但不可与 searchStickers 同一批调用）；受群冷却与单日上限约束。如需配简短文字，请在同一轮调用本工具的同时直接写出回复正文；单独用表情回应则无需额外文字。',
    inputSchema: sendInputSchema,
    network: 'none',
    resourceKeys: currentChannelResourceKeys,
    batchDependencies: Object.freeze(['searchStickers']),
    execute: async (input, context): Promise<ToolResult> => {
      if (stickerService === undefined) {
        return invalidArguments('表情包库当前未启用。')
      }
      if (context.facts.channel.kind !== 'group') {
        return invalidArguments('表情包发送仅支持当前群聊。')
      }
      const stickerId = typeof input.stickerId === 'number' ? input.stickerId : Number(input.stickerId)
      if (!Number.isSafeInteger(stickerId) || stickerId <= 0) {
        return invalidArguments('请提供有效的表情包编号（正整数）。')
      }
      const groupId = context.facts.channel.groupId
      const prepared = stickerService.prepareSend(groupId, stickerId)
      if (!prepared.ok) {
        const reasonCode = prepared.code === 'not_found'
          ? 'target_not_found' as const
          : prepared.code === 'blocked'
            ? 'permission_denied' as const
            : 'tool_unavailable' as const
        return Object.freeze({
          status: 'denied' as const,
          effect: 'none' as const,
          reasonCode,
          userMessage: prepared.message,
          retryable: false as const
        })
      }
      const target = currentChannelTarget(context.facts)
      const address = sessionAddressForTarget(context.facts.botId, target)
      if (address === null) return invalidArguments('当前群聊目标无效。')

      const delivery = await services.qq.sendImage(address, Object.freeze({
        kind: 'local_path' as const,
        path: prepared.filePath,
        mimeType: prepared.record.mimeType,
        byteLength: prepared.record.byteSize,
        asface: true
      }), context.signal)

      if (delivery.kind === 'sent') {
        stickerService.recordSend(groupId, stickerId)
        return visibleResult(`已发送表情包 #${stickerId}（${prepared.record.summary || '动画表情'}）。`)
      }
      if (delivery.kind === 'outcome_unknown') {
        return Object.freeze({
          status: 'indeterminate' as const,
          effect: 'possible' as const,
          errorCode: 'tool_outcome_unknown' as const,
          userMessage: '表情包发送结果未知，请勿重复发送。',
          retryable: false as const
        })
      }
      return Object.freeze({
        status: 'failed' as const,
        effect: 'none' as const,
        errorCode: 'tool_execution_failed' as const,
        userMessage: '表情包发送失败，请改用文字回复。',
        retryable: false as const
      })
    }
  })
}
