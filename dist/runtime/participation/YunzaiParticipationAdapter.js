import { createHash } from 'node:crypto';
import { hostParticipationEvent } from '../../agent/participation/ParticipationContract.js';
const ref = (parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
function scalar(value, signed = false) {
    return (typeof value === 'string' && value.length > 0 && value.length <= 128) ||
        (typeof value === 'number' && Number.isSafeInteger(value) && (signed ? value !== 0 : value > 0)) ? String(value) : null;
}
/** Only top-level protocol at segments count. Never coerce arrays, quotes or image text to identifiers. */
export function mentionsCurrentBot(event, botId) {
    const bot = scalar(botId);
    return bot !== null && Array.isArray(event.message) && event.message.slice(0, 128).some(segment => segment !== null && typeof segment === 'object' && segment.type === 'at' &&
        scalar(segment.qq ?? segment.data?.qq) === bot);
}
export function projectYunzaiParticipation(input) {
    const event = input.event;
    const bot = scalar(input.botId);
    const group = scalar(event.group_id);
    const actor = scalar(event.sender?.user_id ?? event.user_id);
    const message = scalar(event.message_id, true);
    if (bot === null || group === null || actor === null || message === null || event.isGroup !== true || actor === bot)
        return null;
    const msg = typeof event.msg === 'string' ? event.msg : '';
    return hostParticipationEvent({ schemaVersion: 1, scopeRef: ref([bot, 'group', group]), actorRef: ref([bot, actor]),
        messageRef: ref([bot, group, message]), at: input.now, origin: 'current',
        addressed: input.explicitlyAddressed || mentionsCurrentBot(event, bot),
        acknowledgement: /^(?:好[的吧]?|嗯+|哈+|收到|谢谢|ok)[!！。\s]*$/iu.test(msg.trim().slice(0, 128)) && msg.length <= 128,
        eligible: input.eligible });
}
