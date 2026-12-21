import { currentChannelResourceKeys } from '../agent/tools/resource-key.js';
import { invalidArguments } from './query-tool-support.js';
import { cancelledResult, dispatchVisible, executionFailure, indeterminateResult, sessionAddressForTarget, visibleDefinition, visibleResult } from './visible-tool-support.js';
const inputSchema = {
    type: 'object', properties: { id: { type: 'string' } },
    required: ['id'], additionalProperties: false
};
export function createSendMusicTool(services) {
    return visibleDefinition({
        name: 'sendMusic', description: '向当前会话分享已搜索到的网易云音乐；音乐卡片不可用时自动降级发送直链。', inputSchema,
        resourceKeys: currentChannelResourceKeys,
        execute: async (input, context) => {
            const id = String(input.id ?? '').trim();
            if (!/^\d{1,32}$/.test(id))
                return invalidArguments('音乐标识无效。');
            try {
                const target = sessionAddressForTarget(context.facts.botId, context.target);
                if (target === null)
                    return executionFailure('音乐发送失败。');
                let delivery;
                try {
                    delivery = await services.qq.sendMusic(target, { provider: '163', id }, context.signal);
                }
                catch {
                    return indeterminateResult();
                }
                if (delivery.kind === 'sent')
                    return visibleResult('音乐已发送。');
                if (delivery.kind === 'outcome_unknown')
                    return indeterminateResult();
                if (context.signal.aborted)
                    return executionFailure('音乐发送失败。');
                return await dispatchVisible(() => services.qq.sendText(target, `网易云音乐：https://music.163.com/#/song?id=${id}`, context.signal), '音乐卡片不可用，已改为发送网易云音乐链接。', '音乐发送失败。');
            }
            catch {
                return context.signal.aborted ? cancelledResult() : executionFailure('音乐发送失败。');
            }
        }
    });
}
