import { currentGroupMember } from '../CurrentGroupMember.js';
import { AgentError } from '../../agent/contracts/error.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { ToolExecutor } from '../../agent/tools/tool-executor.js';
import { intentActionForToolCapability, ToolPolicyEngine } from '../../agent/tools/policy-engine.js';
import { extractIntentEvidence } from './intent-evidence.js';
import { PolicyFetch } from './policy-fetch.js';
import { currentPictures, pictureSource } from './picture-source.js';
import { RedisIdempotencyStore } from './redis-idempotency-store.js';
import { resolveToolRuntimeFacts } from './runtime-facts.js';
import { resolveCrossChannelAccess } from './cross-channel-policy.js';
import { selectedTtsConfigured, toolAvailableInScene } from './tool-availability.js';
import { createManagementToolDefinitions, createGroupActivityDefinitions, createInteractionDefinitions, createNoteDefinitions, createQueryToolRuntime, createStickerDefinitions, createToolRuntimeRegistry, createVisibleToolDefinitions } from './tool-runtime-factory.js';
import { sessionAddressForTarget } from '../../tools/visible-tool-support.js';
import { createYunzaiOutboundPortFactory } from '../presentation/yunzai-outbound-port.js';
import { materializeYunzaiForwardMessage } from '../presentation/yunzai-forward-message.js';
import { materializeYunzaiMagicSegment } from '../presentation/yunzai-magic-segment.js';
import { materializeYunzaiMusicSegment } from '../presentation/yunzai-music-segment.js';
import { assertPreparedEvidence } from '../message-input.js';
export class ToolRuntimeConfigurationError extends Error {
    code = 'unknown_policy_profile';
    constructor() {
        super('工具权限策略配置无效。');
        this.name = 'ToolRuntimeConfigurationError';
    }
}
function policyProfile(value) {
    if (value !== 'compatible' && value !== 'safe' && value !== 'strict') {
        throw new ToolRuntimeConfigurationError();
    }
    return value;
}
function runtimeId() {
    return randomUUID().replace(/-/g, '');
}
function sha256Value(value) {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}
function identifier(value, label) {
    const text = typeof value === 'number' && Number.isSafeInteger(value)
        ? String(value)
        : typeof value === 'string' ? value : '';
    if (text === '' || text.length > 128 || /[\u0000-\u001f\u007f]/.test(text)) {
        throw new TypeError(`${label} is invalid`);
    }
    return text;
}
function finiteInteger(value, fallback, minimum, maximum) {
    return typeof value === 'number' && Number.isFinite(value)
        ? Math.min(Math.max(Math.trunc(value), minimum), maximum)
        : fallback;
}
function configText(config, key) {
    const value = config[key];
    return typeof value === 'string' ? value.trim() : '';
}
function configBoolean(config, key) {
    return config[key] === true;
}
function boundedIntentText(value) {
    const bytes = Buffer.from(value, 'utf8');
    if (bytes.byteLength <= 32 * 1024)
        return value;
    return bytes.subarray(0, 32 * 1024).toString('utf8').replace(/\uFFFD$/, '');
}
/**
 * Which message the manage tools may target, stated without naming it.
 *
 * The id itself changes every turn, and a system instruction that carries it
 * rewrites the first block of the prompt and costs the whole prefix cache. The
 * id therefore travels as session metadata, which is the last thing before the
 * current request, and this instruction stays byte-identical across turns.
 */
const MANAGE_TARGET_SYSTEM_ADDITION = '\nThe only message you may manage is the one whose id is `replyTargetMessageId` in the session metadata, and only when explicitly requested; when that field is absent there is no such message.\nNever manage the current request message itself.\n';
function legacyImageUrls(value) {
    if (!Array.isArray(value))
        return Object.freeze([]);
    return Object.freeze(value
        .filter((item) => typeof item === 'string' && item.length > 0 && item.length <= 4_096)
        .slice(0, 8));
}
function eventRecord(event) {
    if (event === null || typeof event !== 'object')
        throw new TypeError('Yunzai event is invalid');
    return event;
}
function role(value) {
    return value === 'owner' || value === 'admin' ? value : 'member';
}
function memberFromMap(members, userId) {
    return members.get(userId) ?? members.get(Number(userId));
}
function hostIdentifier(value) {
    if (!/^\d+$/.test(value))
        return value;
    const numeric = Number(value);
    return Number.isSafeInteger(numeric) ? numeric : value;
}
function collectionHasIdentifier(collection, targetId, propertyNames) {
    if (collection instanceof Map) {
        return collection.has(targetId) || collection.has(hostIdentifier(targetId));
    }
    if (!Array.isArray(collection))
        return false;
    return collection.some(item => {
        if ((typeof item === 'string' || typeof item === 'number' || typeof item === 'bigint') &&
            String(item) === targetId)
            return true;
        return item !== null && typeof item === 'object' &&
            propertyNames.some(property => String(item[property] ?? '') === targetId);
    });
}
async function groupFor(event, groupId) {
    if (String(event.group_id ?? '') === groupId && event.group !== undefined)
        return event.group;
    const group = await event.bot?.pickGroup?.(hostIdentifier(groupId));
    if (group === undefined || group === null)
        throw new Error('group unavailable');
    return group;
}
async function memberMap(event, groupId) {
    const group = await groupFor(event, groupId);
    const members = await group.getMemberMap?.();
    if (!(members instanceof Map))
        throw new Error('member map unavailable');
    return members;
}
async function sourceFor(options, event, masters, trustedIdentity, boundarySignal, lookupOptions) {
    const botId = trustedIdentity?.botId ?? identifier(options.getBotId(event), 'bot ID');
    const actorId = trustedIdentity?.actorId ?? identifier(event.sender?.user_id ?? event.user_id, 'actor ID');
    const groupId = trustedIdentity === undefined
        ? event.isGroup === true ? identifier(event.group_id, 'group ID') : null
        : trustedIdentity.scope.kind === 'private' ? null : trustedIdentity.scope.groupId;
    let members = null;
    if (groupId !== null && boundarySignal === undefined) {
        try {
            members = await memberMap(event, groupId);
        }
        catch { }
    }
    const [actorMember, botMember] = boundarySignal !== undefined && groupId !== null
        ? await Promise.all([
            currentGroupMember(event.bot, groupId, actorId, boundarySignal, lookupOptions),
            currentGroupMember(event.bot, groupId, botId, boundarySignal, lookupOptions)
        ])
        : [members === null ? undefined : memberFromMap(members, actorId),
            members === null ? undefined : memberFromMap(members, botId)];
    if (boundarySignal !== undefined && groupId !== null && (actorMember == null || botMember == null)) {
        throw new AgentError({ code: 'authorization_changed', stage: 'tool.authority', retryable: false,
            userMessage: '当前群成员权限无法核实，请重新发起。' });
    }
    const actorRole = role(actorMember?.role ?? event.sender?.role);
    const botRole = groupId === null ? 'none' : role(botMember?.role);
    const displayName = [event.sender?.card, event.sender?.nickname]
        .map(value => typeof value === 'string' ? value : '')
        .find(value => value.trim().length > 0) ?? '';
    return {
        botId,
        actor: {
            userId: actorId,
            displayName: displayName.slice(0, 100),
            role: actorRole
        },
        channel: groupId === null
            ? { kind: 'private', botId, userId: actorId }
            : { kind: 'group', botId, groupId },
        scope: trustedIdentity?.scope ?? (groupId === null
            ? { kind: 'private', userId: actorId }
            : configBoolean(options.config, 'groupMerge')
                ? { kind: 'group', groupId }
                : { kind: 'group_user', groupId, userId: actorId }),
        botMasterIds: masters,
        botGroupRole: botRole,
        actorGroupRole: groupId === null ? 'none' : actorRole,
        lookupTarget: async (target, signal) => {
            if (signal.aborted)
                throw new DOMException('operation was aborted', 'AbortError');
            if (target.kind === 'none')
                return { exists: true, role: 'none' };
            if (target.kind === 'message') {
                if (target.groupId !== groupId || target.messageId === '') {
                    return { exists: false, role: 'none' };
                }
                const messageIdArg = hostIdentifier(target.messageId);
                const hasGetMsg = typeof event.bot?.sendApi === 'function' || typeof event.bot?.getMsg === 'function';
                if (!hasGetMsg) {
                    return { exists: false, role: 'none' };
                }
                try {
                    const timeoutSignal = AbortSignal.timeout(5_000);
                    const combined = AbortSignal.any([signal, timeoutSignal]);
                    const rawMsg = await Promise.race([
                        (async () => {
                            if (typeof event.bot?.sendApi === 'function') {
                                return await event.bot.sendApi('get_msg', { message_id: messageIdArg });
                            }
                            return await event.bot.getMsg(messageIdArg);
                        })().catch(() => null),
                        new Promise(resolve => {
                            if (combined.aborted) {
                                resolve(null);
                                return;
                            }
                            combined.addEventListener('abort', () => resolve(null), { once: true });
                        })
                    ]);
                    if (signal.aborted)
                        throw new DOMException('operation was aborted', 'AbortError');
                    if (rawMsg === null || typeof rawMsg !== 'object')
                        return { exists: false, role: 'none' };
                    if ((rawMsg.retcode !== undefined && rawMsg.retcode !== 0) ||
                        (rawMsg.status !== undefined && rawMsg.status !== 'ok')) {
                        return { exists: false, role: 'none' };
                    }
                    const data = (rawMsg.data !== null && typeof rawMsg.data === 'object' ? rawMsg.data : rawMsg);
                    if (data.message_type !== undefined && data.message_type !== 'group') {
                        return { exists: false, role: 'none' };
                    }
                    if (data.group_id !== undefined && String(data.group_id) !== target.groupId) {
                        return { exists: false, role: 'none' };
                    }
                    const authorIdRaw = data.sender?.user_id ?? data.user_id;
                    const authorId = authorIdRaw !== undefined && authorIdRaw !== null && String(authorIdRaw).trim() !== ''
                        ? String(authorIdRaw).trim()
                        : '';
                    if (authorId === '')
                        return { exists: true, role: 'none' };
                    if (boundarySignal !== undefined) {
                        const authorMember = await currentGroupMember(event.bot, target.groupId, authorId, signal);
                        return {
                            exists: true,
                            role: authorMember?.role ?? 'none',
                            userId: authorId
                        };
                    }
                    const targetMembers = await memberMap(event, target.groupId).catch(() => null);
                    const authorMember = targetMembers === null ? undefined : memberFromMap(targetMembers, authorId);
                    return {
                        exists: true,
                        role: authorMember === undefined ? 'none' : role(authorMember.role),
                        userId: authorId
                    };
                }
                catch (error) {
                    if (signal.aborted)
                        throw error;
                    return { exists: false, role: 'none' };
                }
            }
            if (target.kind === 'group') {
                if (target.groupId === groupId)
                    return { exists: true, role: 'none' };
                try {
                    const groups = await event.bot?.getGroupList?.() ?? event.bot?.gl;
                    const exists = collectionHasIdentifier(groups, target.groupId, ['group_id', 'groupId']);
                    return { exists, role: 'none' };
                }
                catch {
                    return { exists: false, role: 'none' };
                }
            }
            if (target.kind === 'private') {
                if (target.userId === actorId && groupId === null)
                    return { exists: true, role: 'none' };
                try {
                    const friends = await event.bot?.getFriendList?.() ?? event.bot?.fl;
                    const exists = collectionHasIdentifier(friends, target.userId, ['user_id', 'userId']);
                    return { exists, role: 'none' };
                }
                catch {
                    return { exists: false, role: 'none' };
                }
            }
            try {
                if (boundarySignal !== undefined) {
                    const member = await currentGroupMember(event.bot, target.groupId, target.userId, signal);
                    return { exists: member !== null, role: member?.role ?? 'none' };
                }
                const targetMembers = await memberMap(event, target.groupId);
                const member = memberFromMap(targetMembers, target.userId);
                return { exists: member !== undefined, role: member?.role ?? 'none' };
            }
            catch {
                return { exists: false, role: 'none' };
            }
        }
    };
}
async function eligibleApprovers(options, event, signal) {
    const actors = new Map();
    for (const value of await options.getMasterIds()) {
        actors.set(identifier(value, 'master ID'), 'bot_master');
    }
    const actorId = identifier(event.sender?.user_id ?? event.user_id, 'actor ID');
    if (event.isGroup === true) {
        const groupId = identifier(event.group_id, 'group ID');
        const lookupSignal = signal ?? AbortSignal.timeout(5_000);
        const hasLiveMemberLookup = typeof event.bot?.sendApi === 'function' ||
            typeof event.bot?.getGroupMemberInfo === 'function' ||
            typeof event.bot?.pickMember === 'function';
        if (hasLiveMemberLookup) {
            const liveActor = await currentGroupMember(event.bot, groupId, actorId, lookupSignal).catch(() => null);
            if (liveActor !== null && !actors.has(actorId)) {
                if (liveActor.role === 'owner')
                    actors.set(actorId, 'group_owner');
                else if (liveActor.role === 'admin')
                    actors.set(actorId, 'group_admin');
            }
        }
        else {
            const actorGroupRole = role(event.sender?.role);
            if (actorGroupRole === 'owner' && !actors.has(actorId))
                actors.set(actorId, 'group_owner');
            if (actorGroupRole === 'admin' && !actors.has(actorId))
                actors.set(actorId, 'group_admin');
        }
        try {
            const members = await memberMap(event, groupId);
            const candidates = [];
            for (const [key, value] of members) {
                if (candidates.length >= 32)
                    break;
                const userId = identifier(value.user_id ?? key, 'member ID');
                if (actors.has(userId))
                    continue;
                const memberRole = role(value.role);
                if (memberRole === 'owner' || memberRole === 'admin') {
                    candidates.push({ userId, cachedRole: memberRole });
                }
            }
            if (hasLiveMemberLookup && candidates.length > 0) {
                const verified = await Promise.all(candidates.map(async (candidate) => ({
                    userId: candidate.userId,
                    live: await currentGroupMember(event.bot, groupId, candidate.userId, lookupSignal).catch(() => null)
                })));
                for (const item of verified) {
                    if (actors.size >= 32)
                        break;
                    if (item.live?.role === 'owner' && !actors.has(item.userId))
                        actors.set(item.userId, 'group_owner');
                    else if (item.live?.role === 'admin' && !actors.has(item.userId))
                        actors.set(item.userId, 'group_admin');
                }
            }
            else {
                for (const candidate of candidates) {
                    if (actors.size >= 32)
                        break;
                    if (!actors.has(candidate.userId)) {
                        actors.set(candidate.userId, candidate.cachedRole === 'owner' ? 'group_owner' : 'group_admin');
                    }
                }
            }
        }
        catch { /* group member list unavailable; keep already verified masters/actor */ }
    }
    else {
        const actorGroupRole = role(event.sender?.role);
        if (actorGroupRole === 'owner' && !actors.has(actorId))
            actors.set(actorId, 'group_owner');
        if (actorGroupRole === 'admin' && !actors.has(actorId))
            actors.set(actorId, 'group_admin');
    }
    return Object.freeze([...actors.entries()].slice(0, 32).map(([userId, actorRole]) => (Object.freeze({ userId, role: actorRole }))));
}
async function replyMessageId(event) {
    const direct = event.source?.message_id;
    if (direct !== undefined && direct !== null && String(direct) !== '')
        return String(direct);
    if (event.source?.seq === undefined || event.group?.getChatHistory === undefined)
        return null;
    try {
        const history = await event.group.getChatHistory(event.source.seq, 1);
        const message = Array.isArray(history) ? history.at(-1) : undefined;
        return message?.message_id === undefined ? null : String(message.message_id);
    }
    catch {
        return null;
    }
}
function mentions(event) {
    const values = [];
    const segments = Array.isArray(event.message) ? event.message : [];
    for (const segment of segments) {
        if (segment?.type !== 'at')
            continue;
        const value = segment.qq ?? segment.data?.qq;
        if ((typeof value === 'string' || typeof value === 'number') && String(value) !== 'all')
            values.push(value);
    }
    if (values.length === 0 && (typeof event.at === 'string' || typeof event.at === 'number'))
        values.push(event.at);
    return values.slice(0, 32);
}
function imageBackend(config) {
    const source = configText(config, 'imageSearchSource');
    if (source === 'tavily' || source === 'brave')
        return source;
    if (source === 'ikechan8370')
        return 'public';
    if (configText(config, 'tavilyApiKey') !== '')
        return 'tavily';
    if (configText(config, 'braveSearchApiKey') !== '')
        return 'brave';
    return 'public';
}
function searchBackend(config) {
    const source = configText(config, 'serpSource');
    if (source === 'deepseek')
        return 'deepseek';
    if (source === 'tavily')
        return 'tavily';
    if (source === 'azure')
        return 'bing';
    return 'public';
}
function queryConfig(config) {
    return {
        searchSource: searchBackend(config), publicSearchSource: 'bing',
        tavilyApiKey: configText(config, 'tavilyApiKey'),
        bingApiKey: configText(config, 'azSerpKey'),
        amapKey: configText(config, 'amapKey'),
        amapApiBaseUrl: 'https://restapi.amap.com',
        githubApiBaseUrl: 'https://api.github.com',
        githubApiKey: configText(config, 'githubAPIKey'),
        imageSearchSource: imageBackend(config),
        braveSearchApiKey: configText(config, 'braveSearchApiKey'),
        extraUrl: configText(config, 'extraUrl'),
        preferDeepSeekFetch: configBoolean(config, 'preferDeepSeekFetch'),
        maxVisionImageDimension: finiteInteger(config.maxVisionImageDimension, 2_048, 512, 4_096)
    };
}
function throwIfAborted(signal) {
    if (signal.aborted)
        throw new DOMException('operation was aborted', 'AbortError');
}
function requireHostSuccess(value) {
    if (value === false)
        throw new Error('host capability reported failure');
}
async function messageTarget(event, target) {
    if (target.scope.kind === 'group')
        return await event.bot.pickGroup(hostIdentifier(target.scope.groupId));
    if (target.scope.kind === 'private')
        return await event.bot.pickFriend(hostIdentifier(target.scope.userId));
    throw new TypeError('message target is invalid');
}
function resourceValue(resource) {
    if (resource.kind === 'buffer') {
        return Buffer.isBuffer(resource.data)
            ? resource.data
            : Buffer.from(resource.data.buffer, resource.data.byteOffset, resource.data.byteLength);
    }
    return resource.kind === 'remote_url' ? resource.url : resource.path;
}
function safeTextAtomValue(segment, atom) {
    if (atom.kind === 'text')
        return atom.text;
    if (atom.kind === 'at') {
        const value = atom.target === 'all' ? 'all' : hostIdentifier(atom.target.userId);
        return typeof segment.at === 'function' ? Reflect.apply(segment.at, segment, [value]) : { type: 'at', qq: value };
    }
    if (atom.kind === 'face') {
        return typeof segment.face === 'function'
            ? Reflect.apply(segment.face, segment, [atom.faceId])
            : { type: 'face', id: atom.faceId };
    }
    return typeof segment.markdown === 'function'
        ? Reflect.apply(segment.markdown, segment, [atom.markdown])
        : { type: 'markdown', data: { content: atom.markdown } };
}
async function outboundMessage(receiver, segment, part) {
    if (part.media === 'text') {
        const atoms = part.atoms.map(atom => safeTextAtomValue(segment, atom));
        if (part.buttons !== undefined)
            atoms.push({ type: 'button', content: part.buttons });
        return atoms.length === 1 ? atoms[0] : atoms;
    }
    if (part.media === 'picture') {
        const file = resourceValue(part.resource);
        const isSticker = part.resource.kind === 'local_path' && part.resource.asface === true;
        if (isSticker) {
            const seg = typeof segment.image === 'function' ? segment.image(file) : null;
            if (seg !== null && typeof seg === 'object') {
                return { ...seg, asface: true, sub_type: 1, summary: '[动画表情]' };
            }
            return { type: 'image', file, asface: true, sub_type: 1, summary: '[动画表情]' };
        }
        return segment.image(file);
    }
    if (part.media === 'voice')
        return segment.record(part.hostRecord ?? resourceValue(part.resource));
    if (part.media === 'video')
        return segment.video(resourceValue(part.resource));
    if (part.media === 'music')
        return materializeYunzaiMusicSegment(segment, part.provider, part.id);
    if (part.media === 'dice')
        return materializeYunzaiMagicSegment(segment, 'dice');
    if (part.media === 'rps')
        return materializeYunzaiMagicSegment(segment, 'rps', part.value);
    return await materializeYunzaiForwardMessage(receiver, part);
}
function qqCapabilities(event, segment, botId, selectedFactory) {
    const factory = selectedFactory ?? createYunzaiOutboundPortFactory(Object.freeze({
        async forTarget(target) {
            if (target.botId !== botId)
                return null;
            const receiver = await messageTarget(event, target);
            const sendMethod = Reflect.get(receiver, 'sendMsg', receiver);
            const recallMethod = Reflect.get(receiver, 'recallMsg', receiver);
            if (typeof sendMethod !== 'function')
                return null;
            return Object.freeze({
                dispatch: async (part) => await Reflect.apply(sendMethod, receiver, [await outboundMessage(receiver, segment, part)]),
                recall: async (messageId) => {
                    if (typeof recallMethod !== 'function')
                        return false;
                    return await Reflect.apply(recallMethod, receiver, [messageId]);
                }
            });
        }
    }));
    const deliver = async (target, part, signal) => await (await factory.forTarget(target)).deliver(part, 1, { signal });
    return {
        sendText: async (target, text, signal) => await deliver(target, {
            media: 'text', atoms: Object.freeze([{ kind: 'text', text }])
        }, signal),
        sendImage: async (target, resource, signal) => await deliver(target, { media: 'picture', resource }, signal),
        sendAudio: async (target, resource, signal) => await deliver(target, { media: 'voice', resource }, signal),
        sendVideo: async (target, resource, signal) => await deliver(target, { media: 'video', resource }, signal),
        sendMusic: async (target, music, signal) => await deliver(target, {
            media: 'music', provider: music.provider, id: music.id
        }, signal),
        sendDice: async (target, signal) => await deliver(target, { media: 'dice' }, signal),
        sendRps: async (target, value, signal) => await deliver(target, { media: 'rps', value }, signal)
    };
}
function legacyMediaResource(value, mimeType) {
    const record = value !== null && typeof value === 'object' ? value : {};
    const file = record.file ?? record.data?.file ?? value;
    if (file instanceof Uint8Array) {
        return Object.freeze({ kind: 'buffer', data: file, mimeType, byteLength: file.byteLength });
    }
    if (typeof file !== 'string' || file === '' || file.length > 12 * 1024 * 1024) {
        throw new TypeError('legacy media segment is invalid');
    }
    if (file.startsWith('base64://')) {
        const data = Buffer.from(file.slice('base64://'.length), 'base64');
        return Object.freeze({ kind: 'buffer', data, mimeType, byteLength: data.byteLength });
    }
    const dataUrl = /^data:([^;,]{1,128});base64,([A-Za-z0-9+/=]+)$/i.exec(file);
    if (dataUrl !== null) {
        const data = Buffer.from(dataUrl[2], 'base64');
        return Object.freeze({ kind: 'buffer', data, mimeType: dataUrl[1], byteLength: data.byteLength });
    }
    if (/^https?:\/\//i.test(file)) {
        if (file.length > 4_096)
            throw new TypeError('legacy media URL is invalid');
        return Object.freeze({ kind: 'remote_url', url: file, mimeType, byteLength: 0 });
    }
    const path = file.replace(/^file:\/\//, '');
    if (path === '' || path.length > 4_096 || /^[a-z][a-z0-9+.-]*:/i.test(path)) {
        throw new TypeError('legacy media path is invalid');
    }
    return Object.freeze({ kind: 'local_path', path, mimeType, byteLength: 0 });
}
function capturedImageResource(messages) {
    const queue = [...messages];
    const visited = new Set();
    let inspected = 0;
    while (queue.length > 0 && inspected < 256) {
        inspected += 1;
        const value = queue.shift();
        if (Array.isArray(value)) {
            queue.push(...value.slice(0, 64));
            continue;
        }
        if (value === null || typeof value !== 'object')
            continue;
        if (visited.has(value))
            continue;
        visited.add(value);
        const record = value;
        const data = record.data !== null && typeof record.data === 'object' ? record.data : {};
        if (record.type === 'image' || data.type === 'image') {
            return legacyMediaResource(record.file === undefined ? data.file : record.file, 'image/png');
        }
        if (record.message !== undefined)
            queue.push(record.message);
        if (record.data !== undefined)
            queue.push(record.data);
    }
    throw new Error('external plugin did not return a captured image');
}
const blockedExternalCapability = /send|recall|delete|remove|set|mute|kick|ban|leave|add|upload|forward|share|poke|like/i;
function captureExternalMessage(messages, message) {
    if (messages.length >= 32)
        throw new Error('external plugin output limit exceeded');
    messages.push(message);
    return Object.freeze({ message_id: `groupmate-captured-${messages.length}` });
}
function isPromiseLike(value) {
    return value !== null && typeof value === 'object' &&
        typeof value.then === 'function';
}
function externalReceiverFacade(receiver, messages) {
    if (receiver === null || typeof receiver !== 'object')
        return receiver;
    return new Proxy(receiver, {
        get(target, property) {
            const name = String(property);
            const value = Reflect.get(target, property, target);
            if (name === 'sendMsg' || name === 'sendMessage') {
                return async (message) => captureExternalMessage(messages, message);
            }
            if (name === 'pickMember' && typeof value === 'function') {
                return (...args) => {
                    const selected = Reflect.apply(value, target, args);
                    return isPromiseLike(selected)
                        ? selected.then(item => externalReceiverFacade(item, messages))
                        : externalReceiverFacade(selected, messages);
                };
            }
            if (typeof value === 'function' && blockedExternalCapability.test(name)) {
                return async () => { throw new Error('external plugin capability is blocked'); };
            }
            return typeof value === 'function' ? value.bind(target) : value;
        },
        set() {
            throw new Error('external plugin capability is blocked');
        }
    });
}
function externalBotFacade(bot, messages) {
    if (bot === null || typeof bot !== 'object')
        return bot;
    return new Proxy(bot, {
        get(target, property) {
            const name = String(property);
            const value = Reflect.get(target, property, target);
            if (name === 'sendGroupMsg' || name === 'sendPrivateMsg') {
                return async (...args) => captureExternalMessage(messages, args[1]);
            }
            if (name === 'sendMsg' || name === 'sendMessage') {
                return async (message) => captureExternalMessage(messages, message);
            }
            if (['pickGroup', 'pickFriend', 'pickMember'].includes(name) && typeof value === 'function') {
                return (...args) => {
                    const selected = Reflect.apply(value, target, args);
                    return isPromiseLike(selected)
                        ? selected.then(item => externalReceiverFacade(item, messages))
                        : externalReceiverFacade(selected, messages);
                };
            }
            if (typeof value === 'function' && blockedExternalCapability.test(name)) {
                return async () => { throw new Error('external plugin capability is blocked'); };
            }
            return typeof value === 'function' ? value.bind(target) : value;
        },
        set() {
            throw new Error('external plugin capability is blocked');
        }
    });
}
export function createExternalPluginEventFacade(input) {
    const event = eventRecord(input);
    const messages = [];
    const captured = Object.assign(Object.create(Object.getPrototypeOf(event)), event);
    captured.bot = externalBotFacade(event.bot, messages);
    captured.group = externalReceiverFacade(event.group, messages);
    captured.friend = externalReceiverFacade(event.friend, messages);
    captured.member = externalReceiverFacade(event.member, messages);
    captured.reply = async (message) => captureExternalMessage(messages, message);
    return Object.freeze({ event: captured, messages });
}
async function importFirst(specifiers) {
    for (const specifier of specifiers) {
        try {
            return await import(specifier);
        }
        catch { }
    }
    throw new Error('external plugin is unavailable');
}
const paintingDirectory = new URL('../../../../ap-plugin/apps/', import.meta.url);
const gameEntries = [
    new URL('../../../../miao-plugin/apps/profile/ProfileDetail.js', import.meta.url).href,
    new URL('../../../../miao-plugin/apps/profile/ProfileList.js', import.meta.url).href
];
async function generateWithApPlugin(event, prompt, signal) {
    throwIfAborted(signal);
    const captured = createExternalPluginEventFacade(event);
    if (captured.event.at === captured.event.bot?.uin)
        captured.event.at = null;
    captured.event.atBot = false;
    captured.event.msg = `#绘图${prompt}`;
    // Keep the import allowlist literal for the production dependency audit.
    const module = await importFirst([
        new URL('../../../../ap-plugin/apps/aiPainting.js', import.meta.url).href,
        new URL('../../../../ap-plugin/apps/ai_painting.js', import.meta.url).href
    ]);
    const Painting = module.Ai_Painting;
    if (typeof Painting !== 'function')
        throw new Error('ap-plugin entry is invalid');
    const painting = new Painting(captured.event);
    if (typeof painting.aiPainting !== 'function')
        throw new Error('ap-plugin capability is invalid');
    await painting.aiPainting(captured.event);
    throwIfAborted(signal);
    return capturedImageResource(captured.messages);
}
async function queryWithMiaoPlugin(event, input, signal) {
    throwIfAborted(signal);
    const captured = createExternalPluginEventFacade(event);
    if (captured.event.at === captured.event.bot?.uin)
        captured.event.at = null;
    captured.event.atBot = false;
    captured.event.user_id = hostIdentifier(input.userId);
    captured.event.isSr = input.game === 'star_rail';
    const prefix = input.game === 'star_rail' ? '*' : '#';
    if (input.character !== '') {
        captured.event.original_msg = `${prefix}${input.character}面板${input.uid}`;
        const module = await importFirst([
            new URL('../../../../miao-plugin/apps/profile/ProfileDetail.js', import.meta.url).href
        ]);
        if (typeof module.default?.detail !== 'function')
            throw new Error('miao-plugin detail capability is invalid');
        await module.default.detail(captured.event);
    }
    else {
        captured.event.msg = `${prefix}面板${input.uid}`;
        const module = await importFirst([
            new URL('../../../../miao-plugin/apps/profile/ProfileList.js', import.meta.url).href
        ]);
        if (typeof module.default?.render !== 'function')
            throw new Error('miao-plugin list capability is invalid');
        await module.default.render(captured.event);
    }
    throwIfAborted(signal);
    return capturedImageResource(captured.messages);
}
function pictureProcessor(policyFetch, configuredBaseUrl) {
    if (configuredBaseUrl === '')
        return undefined;
    let baseUrl;
    try {
        baseUrl = new URL(configuredBaseUrl);
    }
    catch {
        return undefined;
    }
    if (baseUrl.protocol !== 'https:' || baseUrl.username !== '' || baseUrl.password !== '' ||
        baseUrl.search !== '' || baseUrl.hash !== '' || (baseUrl.pathname !== '' && baseUrl.pathname !== '/')) {
        return undefined;
    }
    const port = baseUrl.port === '' ? 443 : Number(baseUrl.port);
    const policy = Object.freeze({
        kind: 'fixed_hosts',
        hosts: Object.freeze([Object.freeze({
                hostname: baseUrl.hostname,
                port,
                pathPrefixes: Object.freeze(['/image2hed', '/image2Scribble'])
            })]),
        maxBytes: 8 * 1024 * 1024,
        allowedContentTypes: Object.freeze(['image/*', 'text/plain', 'application/json'])
    });
    return async (resource, type, signal) => {
        if (resource.kind !== 'buffer')
            throw new TypeError('picture processor requires buffered input');
        const boundary = `groupmate-${randomBytes(8).toString('hex')}`;
        const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="image"\r\n` +
            `Content-Type: ${resource.mimeType}\r\n\r\n`);
        const body = Buffer.concat([
            prefix, Buffer.from(resource.data), Buffer.from(`\r\n--${boundary}--\r\n`)
        ]);
        const endpoint = type === 'scribble' ? '/image2Scribble' : '/image2hed';
        const response = await policyFetch.request({
            url: `${baseUrl.origin}${endpoint}`, policy, timeoutMs: 20_000, signal,
            method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body
        });
        if (response.status < 200 || response.status >= 300)
            throw new Error('picture processing failed');
        if (response.contentType.startsWith('image/')) {
            return Object.freeze({
                kind: 'buffer', data: response.body,
                mimeType: response.contentType, byteLength: response.body.byteLength
            });
        }
        const text = Buffer.from(response.body).toString('utf8').trim();
        let candidate = text;
        if (response.contentType === 'application/json') {
            const parsed = JSON.parse(text);
            candidate = typeof parsed === 'string' ? parsed : parsed.url ?? parsed.path ?? parsed.result;
        }
        if (typeof candidate !== 'string' || candidate === '' || candidate.length > 4_096) {
            throw new Error('picture processing result is invalid');
        }
        const outputUrl = new URL(candidate, `${baseUrl.origin}/`);
        if (outputUrl.origin !== baseUrl.origin || outputUrl.protocol !== 'https:') {
            throw new Error('picture processing result origin is invalid');
        }
        return Object.freeze({
            kind: 'remote_url', url: outputUrl.href,
            mimeType: 'image/png', byteLength: 0
        });
    };
}
function managementCapabilities(event) {
    return {
        muteMember: async (target, seconds, signal) => {
            throwIfAborted(signal);
            requireHostSuccess(await (await groupFor(event, target.groupId)).muteMember(hostIdentifier(target.userId), seconds));
        },
        kickMember: async (target, signal) => {
            throwIfAborted(signal);
            requireHostSuccess(await (await groupFor(event, target.groupId)).kickMember(hostIdentifier(target.userId)));
        },
        setCard: async (target, card, signal) => {
            throwIfAborted(signal);
            requireHostSuccess(await (await groupFor(event, target.groupId)).setCard(hostIdentifier(target.userId), card));
        },
        setTitle: async (target, title, signal) => {
            throwIfAborted(signal);
            requireHostSuccess(await (await groupFor(event, target.groupId)).setTitle(hostIdentifier(target.userId), title));
        },
        recallMessage: async (target, signal) => {
            throwIfAborted(signal);
            requireHostSuccess(await (await groupFor(event, target.groupId)).recallMsg(target.messageId));
        },
        setEssence: async (target, enabled, signal) => {
            throwIfAborted(signal);
            if (enabled)
                requireHostSuccess(await event.bot.setEssenceMessage(target.messageId));
            else
                requireHostSuccess(await event.bot.removeEssenceMessage(target.messageId));
        }
    };
}
async function resolveBilibiliVideo(policyFetch, id, download, signal) {
    const policy = {
        kind: 'fixed_hosts',
        hosts: [{ hostname: 'api.bilibili.com', port: 443, pathPrefixes: ['/x/web-interface/view', '/x/player/playurl'] }],
        maxBytes: 256 * 1024,
        allowedContentTypes: ['application/json']
    };
    const browserUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    let parsed;
    try {
        const view = await policyFetch.request({
            url: `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(id)}`,
            policy, timeoutMs: 5_000, signal,
            headers: { referer: 'https://www.bilibili.com', 'user-agent': browserUa }
        });
        parsed = JSON.parse(Buffer.from(view.body).toString('utf8'));
        if (view.status < 200 || view.status >= 300 || parsed.code !== 0 || parsed.data === null || typeof parsed.data !== 'object') {
            throw new Error('video unavailable');
        }
    }
    catch {
        throwIfAborted(signal);
        return Object.freeze({ id, shareText: `视频链接（标题和简介暂时无法读取）\nhttps://www.bilibili.com/video/${id}` });
    }
    const data = parsed.data;
    const title = String(data.title ?? '').replace(/<[^>]+>/g, '').slice(0, 300);
    const author = String(data.owner?.name ?? '').slice(0, 100);
    const stat = data.stat !== null && typeof data.stat === 'object' ? data.stat : undefined;
    const statParts = [];
    if (typeof stat?.view === 'number' && Number.isFinite(stat.view))
        statParts.push(`播放 ${stat.view}`);
    if (typeof stat?.like === 'number' && Number.isFinite(stat.like))
        statParts.push(`点赞 ${stat.like}`);
    const url = `https://www.bilibili.com/video/${encodeURIComponent(id)}`;
    const metaLine = statParts.length > 0 ? `UP主：${author}（${statParts.join('｜')}）` : `UP主：${author}`;
    const shareText = `${title}\n${metaLine}\n${url}\n${String(data.desc ?? '').slice(0, 1_000)}`.trim();
    if (!download)
        return Object.freeze({ id, shareText });
    let videoUrl;
    try {
        const play = await policyFetch.request({
            url: `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(id)}&cid=${encodeURIComponent(String(data.cid ?? ''))}`,
            policy, timeoutMs: 10_000, signal,
            headers: { referer: 'https://www.bilibili.com', 'user-agent': browserUa }
        });
        const playData = JSON.parse(Buffer.from(play.body).toString('utf8'));
        videoUrl = playData.data?.durl?.[0]?.url;
    }
    catch {
        // Fall back to shareText when playurl is unavailable or denied.
    }
    return typeof videoUrl === 'string' && videoUrl !== ''
        ? Object.freeze({ id, shareText, videoUrl })
        : Object.freeze({ id, shareText });
}
async function currentMembers(event, groupId, signal) {
    throwIfAborted(signal);
    const members = await memberMap(event, groupId);
    const result = new Map();
    for (const [key, value] of members) {
        const userId = String(value.user_id ?? key);
        result.set(userId, {
            userId,
            ...(value.nickname === undefined ? {} : { nickname: String(value.nickname) }),
            ...(value.card === undefined ? {} : { card: String(value.card) }),
            role: role(value.role),
            ...(value.title === undefined ? {} : { title: String(value.title) })
        });
    }
    return result;
}
function visibleServices(options, event, policyFetch, botId) {
    const downloadVideo = configBoolean(options.config, 'enableToolVideoDownload');
    const ttsAvailable = options.synthesizeAudio !== undefined && selectedTtsConfigured(options.config);
    const processImage = options.processImage ?? pictureProcessor(policyFetch, configText(options.config, 'extraUrl'));
    const crossChannelAccess = resolveCrossChannelAccess(options.config);
    return {
        policyFetch,
        qq: qqCapabilities(event, options.segment(), botId, options.outboundFactory),
        generateImage: async (prompt, signal) => {
            return options.generateImage === undefined
                ? generateWithApPlugin(event, prompt, signal)
                : options.generateImage(event, prompt, signal);
        },
        processImage: processImage ?? (async () => { throw new Error('picture processing unavailable'); }),
        synthesizeAudio: async (text, voice, signal) => {
            if (options.synthesizeAudio === undefined)
                throw new Error('TTS unavailable');
            return options.synthesizeAudio(event, text, voice, signal);
        },
        resolveVideo: async (id, signal) => resolveBilibiliVideo(policyFetch, id, downloadVideo, signal),
        drawingAvailable: options.generateImage !== undefined || ['aiPainting.js', 'ai_painting.js']
            .some(file => existsSync(new URL(file, paintingDirectory))),
        pictureProcessingAvailable: processImage !== undefined,
        ttsAvailable,
        videoDownloadEnabled: downloadVideo,
        videoMaxBytes: finiteInteger(options.config.toolVideoMaxMB, 8, 1, 8) * 1024 * 1024,
        crossChannelAccess
    };
}
function safeAudit(logger) {
    return {
        emit(event) {
            logger?.info?.(Object.freeze({ event: 'groupmate.tool.audit', ...event }));
        }
    };
}
/** Keeps a lost idempotency write visible in the journal; behavior is unchanged. */
function safeControlFailures(logger) {
    return {
        emit(event) {
            logger?.info?.(Object.freeze({ event: 'groupmate.tool.control_failure', ...event }));
        }
    };
}
function sameJson(left, right) {
    try {
        return JSON.stringify(left) === JSON.stringify(right);
    }
    catch {
        return false;
    }
}
function persistedCapability(checkpoint, supplied) {
    if (checkpoint.preparedBatch === null) {
        throw new TypeError('recovered prepared batch is unavailable');
    }
    const interruption = checkpoint.interruption;
    const candidate = supplied ?? (() => {
        if (interruption === null)
            throw new TypeError('recovered approval is unavailable');
        const call = checkpoint.preparedBatch.calls.find(item => (item.kind === 'approval_required' &&
            item.capability.callId === interruption.callId));
        if (call?.kind !== 'approval_required') {
            throw new TypeError('recovered approval capability is unavailable');
        }
        return call.capability;
    })();
    const persisted = checkpoint.preparedBatch.calls.find(item => (item.kind !== 'completed' && item.capability.callId === candidate.callId));
    if (persisted === undefined || persisted.kind === 'completed' ||
        !sameJson(persisted.capability, candidate) ||
        candidate.snapshotId !== checkpoint.toolSnapshot.id) {
        throw new TypeError('recovered capability does not match checkpoint');
    }
    if (interruption !== null && candidate.callId === interruption.callId) {
        if (candidate.argumentHash !== interruption.argumentHash ||
            checkpoint.toolSnapshot.fingerprint !== interruption.toolFingerprint) {
            throw new TypeError('recovered approval capability identity is invalid');
        }
        return candidate;
    }
    const approved = checkpoint.approvalHistory.some(item => (item.callId === candidate.callId &&
        item.argumentHash === candidate.argumentHash &&
        item.toolFingerprint === checkpoint.toolSnapshot.fingerprint &&
        item.decision?.kind === 'approved'));
    if (!approved)
        throw new TypeError('recovered capability is not approved');
    return candidate;
}
function intentForPersistedCapability(checkpoint, supplied) {
    const capability = persistedCapability(checkpoint, supplied);
    const action = intentActionForToolCapability(capability.toolName, capability.canonicalArguments);
    const selfAuthorizedTool = capability.toolName === 'sendSticker' ||
        capability.toolName === 'saveNote' ||
        capability.toolName === 'reactToMessage';
    if (action === null && !selfAuthorizedTool)
        throw new TypeError('recovered capability has no intent mapping');
    const target = capability.target;
    return Object.freeze({
        trustedSources: Object.freeze(['current_request']),
        actions: Object.freeze(action === null ? [] : [action]),
        mentionUserIds: Object.freeze(target.kind === 'member' || target.kind === 'private' ? [target.userId] : []),
        explicitTargetIds: Object.freeze(target.kind === 'group'
            ? [target.groupId]
            : target.kind === 'member' || target.kind === 'private'
                ? [target.userId]
                : target.kind === 'message' ? [target.messageId] : []),
        replyMessageId: target.kind === 'message' ? target.messageId : null,
        currentMessageId: null
    });
}
function recoveryIdentity(checkpoint) {
    const scope = checkpoint.sessionAddress.scope;
    const requesterId = checkpoint.interruption?.requester.userId;
    const routeActorId = checkpoint.presentationRoute?.actorId;
    const scopeActorId = scope.kind === 'private' || scope.kind === 'group_user'
        ? scope.userId
        : undefined;
    const identities = [requesterId, routeActorId, scopeActorId]
        .filter((value) => value !== undefined);
    if (identities.length === 0 || identities.some(value => value !== identities[0])) {
        throw new TypeError('recovered actor identity is inconsistent');
    }
    const actorId = identities[0];
    return Object.freeze({
        botId: identifier(checkpoint.sessionAddress.botId, 'recovered bot ID'),
        actorId: identifier(actorId, 'recovered actor ID'),
        scope: Object.freeze({ ...scope })
    });
}
function recoveryEvent(checkpoint, bot) {
    if (bot === null || typeof bot !== 'object')
        throw new TypeError('recovered bot is unavailable');
    const identity = recoveryIdentity(checkpoint);
    const isGroup = identity.scope.kind !== 'private';
    const event = {
        isGroup,
        isPrivate: !isGroup,
        self_id: identity.botId,
        user_id: identity.actorId,
        sender: { user_id: identity.actorId },
        message: [],
        bot
    };
    if (isGroup)
        event.group_id = identity.scope.groupId;
    return Object.freeze({ event, identity });
}
export function toolResourceFromLegacySegment(value) {
    return legacyMediaResource(value, 'audio/mpeg');
}
export function createYunzaiToolRuntimeBridge(options) {
    const policyFetch = options.policyFetch ?? new PolicyFetch();
    const controls = new Map();
    const ensureControl = (botId) => {
        const existing = controls.get(botId);
        if (existing !== undefined)
            return existing;
        const botIdHash = sha256Value(botId);
        const executor = new ToolExecutor({
            policy: new ToolPolicyEngine(),
            idempotencyStore: new RedisIdempotencyStore({ client: options.redis, botIdHash }),
            audit: safeAudit(options.logger),
            controlFailures: safeControlFailures(options.logger),
            generateId: runtimeId,
            hash: sha256Value,
            now: () => new Date()
        });
        const created = Object.freeze({ executor });
        controls.set(botId, created);
        return created;
    };
    const runtime = Object.freeze({
        prepare: async (call, context, snapshot) => await ensureControl(context.facts.botId).executor.prepare(call, context, snapshot),
        executePrepared: async (capability, context, snapshot, signal) => await ensureControl(context.facts.botId).executor.executePrepared(capability, context, snapshot, signal)
    });
    const capture = async (input, trustedIdentity) => {
        if (typeof input.prompt !== 'string' || Buffer.byteLength(input.prompt, 'utf8') > 128 * 1024) {
            throw new TypeError('tool run input is invalid');
        }
        const event = eventRecord(input.event);
        const masters = await options.getMasterIds();
        const source = await sourceFor(options, event, masters, trustedIdentity);
        const initialFacts = await resolveToolRuntimeFacts(source, { kind: 'none' });
        ensureControl(initialFacts.botId);
        const memberFreshnessMs = Number.isFinite(options.memberFreshnessMs) && (options.memberFreshnessMs ?? 0) > 0
            ? Math.trunc(options.memberFreshnessMs)
            : 0;
        const refreshFacts = async (target, signal, strictLive = true) => {
            const lookupOptions = (!strictLive && memberFreshnessMs > 0) ? { maxAgeMs: memberFreshnessMs } : undefined;
            const currentSource = await sourceFor(options, event, await options.getMasterIds(), trustedIdentity, signal, lookupOptions);
            return resolveToolRuntimeFacts(currentSource, target, signal);
        };
        const visibleToolServices = visibleServices(options, event, policyFetch, initialFacts.botId);
        const query = createQueryToolRuntime({
            policyFetch,
            config: queryConfig(options.config),
            currentGroupMembers: async (groupId, signal) => currentMembers(event, groupId, signal),
            queryGame: async (gameInput, signal) => {
                return options.queryGame === undefined
                    ? queryWithMiaoPlugin(event, gameInput, signal)
                    : options.queryGame(event, gameInput, signal);
            },
            sendGameImage: async (resource, target, signal) => {
                const address = sessionAddressForTarget(initialFacts.botId, target);
                if (address === null)
                    throw new TypeError('game image target is invalid');
                const delivery = await visibleToolServices.qq.sendImage(address, resource, signal);
                if (delivery.kind !== 'sent')
                    throw new Error('game image delivery was not confirmed');
            },
            ...(options.visionModel === undefined ? {} : { visionModel: options.visionModel }),
            ...(options.resizeVisionImage === undefined ? {} : { resizeVisionImage: options.resizeVisionImage }),
            ...(options.renderAnimatedStoryboard === undefined ? {} : { renderAnimatedStoryboard: options.renderAnimatedStoryboard }),
            ...(options.deepseekClient === undefined ? {} : { deepseekClient: options.deepseekClient }),
            resolveDocumentFileUrl: async ({ fileId, groupId }, signal) => {
                const bot = event.bot;
                const sendApi = typeof bot?.sendApi === 'function'
                    ? bot.sendApi
                    : undefined;
                if (sendApi === undefined)
                    return null;
                // Never fall back to unscoped `get_file` across groups/chats.
                const attempt = groupId !== undefined
                    ? { api: 'get_group_file_url', params: { group_id: hostIdentifier(groupId), file_id: fileId } }
                    : { api: 'get_private_file_url', params: { file_id: fileId } };
                try {
                    const timeout = AbortSignal.timeout(10_000);
                    const combined = signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout;
                    const resp = await Promise.race([
                        sendApi.call(bot, attempt.api, attempt.params).catch(() => null),
                        new Promise(resolve => {
                            if (combined.aborted) {
                                resolve(null);
                                return;
                            }
                            combined.addEventListener('abort', () => resolve(null), { once: true });
                        })
                    ]);
                    if (signal?.aborted)
                        throw new DOMException('operation was aborted', 'AbortError');
                    const data = resp?.data !== null && typeof resp?.data === 'object' ? resp.data : resp;
                    const url = typeof data?.url === 'string' && /^https?:\/\//i.test(data.url) ? data.url : '';
                    if (url !== '') {
                        const filename = typeof data?.file_name === 'string' ? data.file_name : (typeof data?.name === 'string' ? data.name : '');
                        return { url, filename };
                    }
                }
                catch (error) {
                    if (signal?.aborted)
                        throw error;
                }
                return null;
            },
            ...(input.resolveImageRef === undefined ? {} : { resolveImageRef: input.resolveImageRef })
        });
        const visible = createVisibleToolDefinitions(visibleToolServices);
        const captionAvailable = pictureProcessor(policyFetch, configText(options.config, 'extraUrl')) !== undefined ||
            (options.visionModel !== undefined && options.visionModel.model().trim() !== '');
        const management = createManagementToolDefinitions(managementCapabilities(event));
        const { definitions, registry } = createToolRuntimeRegistry(query.definitions, visible, management, createGroupActivityDefinitions(options.groupActivities, facts => ({
            members: async (signal) => facts.channel.kind === 'group'
                ? await currentMembers(event, facts.channel.groupId, signal) : new Map(),
            current: async (userId, signal) => facts.channel.kind === 'group'
                ? await currentGroupMember(event.bot, facts.channel.groupId, userId, signal) : null
        })), createStickerDefinitions(visibleToolServices, options.stickerService), createNoteDefinitions(options.cognitionService), createInteractionDefinitions(async ({ target, emojiId }) => {
            const bot = event.bot;
            const sendApi = typeof bot?.sendApi === 'function'
                ? bot.sendApi
                : undefined;
            if (sendApi === undefined)
                return false;
            const targetId = target === 'quoted'
                ? ((input.messageEvidence !== undefined ? input.messageEvidence.quotedMessageId : await replyMessageId(event)) ?? '')
                : String(event.message_id ?? '');
            if (targetId === '')
                return false;
            try {
                const callPromise = Promise.resolve(sendApi.call(bot, 'set_msg_emoji_like', {
                    message_id: Number(targetId) || targetId,
                    emoji_id: Number(emojiId) || emojiId
                }));
                callPromise.catch(() => undefined);
                let timer;
                const raw = await (async () => {
                    try {
                        return await Promise.race([
                            callPromise,
                            new Promise(resolve => {
                                timer = setTimeout(() => resolve(Symbol.for('timeout')), 5_000);
                            })
                        ]);
                    }
                    finally {
                        if (timer !== undefined)
                            clearTimeout(timer);
                    }
                })();
                if (typeof raw === 'symbol')
                    return false;
                if (raw !== null && typeof raw === 'object') {
                    const rec = raw;
                    if ((rec.retcode !== undefined && rec.retcode !== 0) ||
                        (rec.status !== undefined && rec.status !== 'ok')) {
                        return false;
                    }
                }
                return true;
            }
            catch {
                return false;
            }
        }));
        const enabledTools = definitions
            .filter(definition => {
            if (!toolAvailableInScene(definition, initialFacts, options.config.disabledTools))
                return false;
            if (definition.name === 'groupPoll' || definition.name === 'scheduledTask')
                return options.groupActivities !== undefined;
            if (definition.name === 'searchStickers' || definition.name === 'sendSticker') {
                return options.stickerService !== undefined &&
                    initialFacts.channel.kind === 'group' &&
                    options.stickerService.isAvailableForGroup(initialFacts.channel.groupId) &&
                    options.stickerService.getStats(initialFacts.channel.groupId).readyCount > 0;
            }
            if (definition.name === 'saveNote') {
                return options.cognitionService !== undefined &&
                    options.cognitionService.currentConfig().enabled;
            }
            if (definition.name === 'draw')
                return visibleToolServices.drawingAvailable;
            if (definition.name === 'processPicture')
                return visibleToolServices.pictureProcessingAvailable;
            if (definition.name === 'imageCaption') {
                return captionAvailable;
            }
            if (definition.name === 'readDocument') {
                return options.config.enableDeepSeekOcr !== false &&
                    options.deepseekClient !== undefined &&
                    options.deepseekClient.isConfigured();
            }
            if (definition.name === 'queryGenshin' || definition.name === 'queryStarRail') {
                return options.queryGame !== undefined || gameEntries.every(path => existsSync(new URL(path)));
            }
            if (definition.name === 'sendAudioMessage') {
                return visibleToolServices.ttsAvailable;
            }
            return true;
        })
            .map(definition => definition.name);
        if (trustedIdentity !== undefined) {
            return {
                profile: options.config.toolPolicyProfile ?? 'compatible',
                registry,
                enabledTools,
                initialFacts,
                refreshFacts,
                intent: extractIntentEvidence({ text: '', mentions: [], reply: null }),
                promptAddition: '',
                systemAddition: MANAGE_TARGET_SYSTEM_ADDITION
            };
        }
        const evidence = input.messageEvidence === undefined ? undefined : assertPreparedEvidence(input.messageEvidence);
        const replyId = evidence === undefined
            ? await replyMessageId(event)
            : evidence.quotedMessageId;
        const images = evidence === undefined
            ? legacyImageUrls(options.getImages === undefined ? undefined : await options.getImages(event))
            : legacyImageUrls(evidence.imageUrls);
        const intentText = evidence === undefined
            ? boundedIntentText(typeof event.groupmateCurrentRequestText === 'string'
                ? event.groupmateCurrentRequestText
                : input.prompt)
            : boundedIntentText(evidence.currentRequestText);
        const currentMessageId = evidence === undefined
            ? event.message_id
            : evidence.currentMessageId;
        return {
            profile: options.config.toolPolicyProfile ?? 'compatible',
            registry,
            enabledTools,
            initialFacts,
            refreshFacts,
            pictures: currentPictures(evidence?.currentRequestText ?? (typeof event.groupmateCurrentRequestText === 'string' ? event.groupmateCurrentRequestText : ''), evidence?.currentImageUrls ?? [], initialFacts.actor.userId, evidence?.mentionedUserIds ?? []),
            intent: extractIntentEvidence({
                text: intentText,
                mentions: evidence === undefined ? mentions(event) : evidence.mentionedUserIds ?? [],
                reply: replyId === null ? null : { messageId: replyId },
                ...(currentMessageId === undefined || currentMessageId === null
                    ? {}
                    : { currentMessageId })
            }),
            promptAddition: images.length === 0 ? '' : `\nthe url of the picture(s) above: ${images.join(', ')}`,
            systemAddition: MANAGE_TARGET_SYSTEM_ADDITION
        };
    };
    const buildRun = (captured, snapshot, event, recoveredIntent) => {
        const profile = policyProfile(captured.profile);
        const binding = Object.freeze({
            snapshot,
            prepareToolContext: async (checkpoint, signal) => Object.freeze({
                runId: checkpoint.runId,
                runRef: checkpoint.runRef,
                profile,
                facts: await captured.refreshFacts(Object.freeze({ kind: 'none' }), signal, false),
                intent: recoveredIntent ?? captured.intent,
                pictureSource: pictureSource(checkpoint, snapshot.id, captured.pictures, persistedCapability),
                now: new Date().toISOString()
            }),
            contextFor: async (capability, checkpoint, signal) => Object.freeze({
                runId: checkpoint.runId,
                runRef: checkpoint.runRef,
                profile,
                facts: await captured.refreshFacts(capability.target, signal, capability.executionClass === 'side_effect'),
                intent: recoveredIntent ?? captured.intent,
                pictureSource: pictureSource(checkpoint, snapshot.id, captured.pictures, persistedCapability),
                now: new Date().toISOString()
            }),
            approvalControlContext: async (_checkpoint, _context, signal) => Object.freeze({
                eligibleApprovers: await eligibleApprovers(options, event, signal)
            })
        });
        return Object.freeze({
            profile,
            snapshot,
            promptAddition: captured.promptAddition,
            systemAddition: captured.systemAddition,
            binding
        });
    };
    return Object.freeze({
        runtime,
        async prepareAgentRun(input) {
            const event = eventRecord(input.event);
            const captured = await capture(input);
            const snapshot = captured.registry.createSnapshot({
                id: runtimeId(),
                facts: captured.initialFacts,
                enabledTools: captured.enabledTools
            });
            return buildRun(captured, snapshot, event);
        },
        async recoverAgentRun(input) {
            const recovered = recoveryEvent(input.checkpoint, input.bot);
            const captured = await capture({
                event: recovered.event,
                prompt: ''
            }, recovered.identity);
            const snapshot = captured.registry.createSnapshot({
                id: input.checkpoint.toolSnapshot.id,
                facts: captured.initialFacts,
                enabledTools: captured.enabledTools
            });
            if (snapshot.fingerprint !== input.checkpoint.toolSnapshot.fingerprint ||
                !sameJson(snapshot.manifest, input.checkpoint.toolSnapshot.manifest)) {
                throw new TypeError('recovered tool snapshot does not match checkpoint');
            }
            // Validate once and retain only this bounded capability-derived proof.
            // Later read-only turns can continue, while any new side effect still
            // has to pass its own policy and approval checks against this narrow
            // action/target evidence.
            const recoveredIntent = intentForPersistedCapability(input.checkpoint);
            return buildRun(captured, snapshot, recovered.event, recoveredIntent);
        }
    });
}
