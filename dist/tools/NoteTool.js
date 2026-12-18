import { currentChannelResourceKeys } from '../agent/tools/resource-key.js';
import { invalidArguments, textResult } from './query-tool-support.js';
import { currentChannelTarget } from './visible-tool-support.js';
const saveNoteSchema = {
    type: 'object',
    properties: {
        scope: { type: 'string', enum: ['personal', 'group'] },
        content: { type: 'string' }
    },
    required: ['scope', 'content'],
    additionalProperties: false
};
export function createSaveNoteTool(cognitionService) {
    return Object.freeze({
        name: 'saveNote',
        version: 1,
        aliases: Object.freeze([]),
        description: '记录当前发言人明确要求记住的长期备忘或偏好（scope="personal" 仅存该用户个人笔记；scope="group" 存当前群共同约定或记事）。禁止记录密码、手机号、证件号或第三方隐私。',
        inputSchema: saveNoteSchema,
        effect: 'side_effect',
        risk: 'low',
        readOnly: false,
        destructive: false,
        idempotency: 'semantic',
        openWorld: false,
        timeoutMs: 5_000,
        maxOutputBytes: 4 * 1_024,
        network: 'none',
        permission: 'current_channel',
        executionClass: 'side_effect',
        retrySafe: false,
        resourceKeys: currentChannelResourceKeys,
        resolveTarget: (_input, facts) => currentChannelTarget(facts),
        execute: async (input, context) => {
            if (cognitionService === undefined) {
                return invalidArguments('笔记服务当前未启用。');
            }
            const scope = input.scope === 'group' ? 'group' : (input.scope === 'personal' ? 'personal' : null);
            if (scope === null) {
                return invalidArguments('scope 必须是 personal 或 group。');
            }
            const content = typeof input.content === 'string' ? input.content.trim() : '';
            if (content === '') {
                return invalidArguments('请提供要记住的内容。');
            }
            const groupId = context.facts.channel.kind === 'group' ? context.facts.channel.groupId : '';
            const userId = context.facts.actor.userId;
            const result = cognitionService.saveNote({
                scope,
                accountId: context.facts.botId,
                groupId,
                userId,
                content
            });
            if (!result.ok) {
                return Object.freeze({
                    status: 'denied',
                    effect: 'none',
                    reasonCode: 'permission_denied',
                    userMessage: result.message,
                    retryable: false
                });
            }
            return textResult(result.message);
        }
    });
}
