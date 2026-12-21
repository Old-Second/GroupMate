import type { ToolDefinition } from '../agent/tools/tool-definition.js'
import { resourceKey } from '../agent/tools/resource-key.js'
import type { ActivityRecipientLookup, GroupActivityService } from '../runtime/activities/GroupActivityService.js'
import type { ToolRuntimeFacts } from '../agent/tools/tool-context.js'
import { boundedJson, configurationFailure, invalidArguments } from './query-tool-support.js'
import type { StrictToolSchema } from '../agent/tools/tool-schema.js'

export function createGroupActivityTool (kind: 'reminder' | 'poll', service?: GroupActivityService,
  recipientLookup?: (facts: ToolRuntimeFacts) => ActivityRecipientLookup): ToolDefinition {
  const name = kind === 'poll' ? 'groupPoll' : 'scheduledTask'
  const properties: Record<string, StrictToolSchema> = kind === 'poll' ? {
    operation: { type: 'string', enum: ['create', 'vote', 'retract', 'status', 'list', 'close', 'cancel'] },
    id: { type: 'string' }, title: { type: 'string' }, options: { type: 'array', items: { type: 'string' } },
    choices: { type: 'array', items: { type: 'integer' } }, closesAt: { type: 'string' }, timeZone: { type: 'string' }, multiple: { type: 'boolean' }
  } : {
    operation: { type: 'string', enum: ['create', 'status', 'list', 'cancel'] }, id: { type: 'string' }, text: { type: 'string' },
    fromPollId: { type: 'string' },
    notifyTargets: { type: 'array', items: { type: 'string' } },
    at: { type: 'string' }, timeZone: { type: 'string' }, delaySeconds: { type: 'integer' }, intervalSeconds: { type: 'integer' }, occurrences: { type: 'integer' }
  }
  properties.offset = { type: 'integer' }
  return Object.freeze<ToolDefinition>({
    name, version: 1, aliases: [],
    description: kind === 'poll'
      ? '当前群投票与匿名汇总。create给出2～10个options、title、multiple；closesAt为具体当地时间，空则90天后截止，timeZone默认用Asia/Shanghai。vote只能代表当前发言者投票，choices为1起编号，可改票；retract撤自己的票。status/list查询；close提前结算，cancel取消，后两者只限发起人/当前管理员。使用真实返回的id，不得猜，不接受其他群/代投票。list每页4项，offset从0开始、按返回nextOffset续页；其他操作offset填0。未用字段填空字符串、空数组、false。到期自动发汇总，无需额外建提醒。'
      : '当前群持久提醒/倒计时（create/status/list/cancel）。text填正文；若按本群已结算投票建提醒，fromPollId填该已完成投票编号（仅复用唯一胜出项，未结算/并列/无票须补问；否则填""）。notifyTargets指定到期艾特：提醒我填["self"]，其他人填当前请求里的QQ号/准确名片/昵称（最多8人，见mentionedUserIds，不从历史/引用/投票人猜，未指定或非create填[]，同名请给QQ号，禁艾特机器人/全体）。at与delaySeconds二选一，timeZone默认Asia/Shanghai，相对日期参考currentDate。一次intervalSeconds=0、occurrences=1；重复间隔≥60秒、最多30次/90天，不支持cron。list每页4项按nextOffset续页，其余offset=0，未用字段填空。cancel限发起人/管理员。仅发当前群文字。',
    inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
    effect: 'side_effect', risk: 'low', readOnly: false, destructive: false, idempotency: 'semantic',
    openWorld: false, timeoutMs: 8000, maxOutputBytes: 32 * 1024, network: 'none', permission: 'current_channel',
    executionClass: 'side_effect', retrySafe: false,
    resourceKeys: (_input, facts) => Object.freeze([resourceKey('group-activities', facts.botId, facts.channel.kind === 'group' ? facts.channel.groupId : 'private')]),
    resolveTarget: (_input, facts) => facts.channel.kind === 'group'
      ? { kind: 'group', groupId: facts.channel.groupId } : { kind: 'none' },
    execute: async (input, context) => {
      if (service === undefined) return configurationFailure('群活动服务尚未初始化。')
      try {
        const output = await service.perform(kind, input, context.facts, context.runId, context.signal, recipientLookup?.(context.facts))
        return { status: 'success', effect: ['list', 'status'].includes(String(input.operation)) ? 'none' : 'background',
          content: [{ type: 'text', text: boundedJson(output, 9000) }], retryable: false }
      } catch (error) {
        if (error instanceof TypeError) return invalidArguments(error.message)
        return { status: 'indeterminate', effect: 'possible', errorCode: 'tool_outcome_unknown',
          userMessage: '群活动存储回执未确认，请先查看当前群任务；不会自动重试创建。', retryable: false }
      }
    }
  })
}

export function createGroupPollTool (service?: GroupActivityService): ToolDefinition { return createGroupActivityTool('poll', service) }
export function createScheduledTaskTool (service?: GroupActivityService,
  recipientLookup?: (facts: ToolRuntimeFacts) => ActivityRecipientLookup): ToolDefinition { return createGroupActivityTool('reminder', service, recipientLookup) }
