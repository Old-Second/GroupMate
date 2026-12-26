import { currentGroupMember } from './CurrentGroupMember.js';
import { firstNonEmptyText } from './common-text-helpers.js';
import { beijingDayString, parseReportTargetDay } from './report/group-report-stats.js';
function normalizeId(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
        return String(value);
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (/^[1-9]\d{0,19}$/.test(trimmed))
            return trimmed;
    }
    return '';
}
function resolveReportGroupName(ev, groupId) {
    const group = ev.group !== null && typeof ev.group === 'object' ? ev.group : {};
    const info = group.info !== null && typeof group.info === 'object' ? group.info : {};
    const bot = ev.bot !== null && typeof ev.bot === 'object' ? ev.bot : {};
    const gl = bot.gl;
    let glName = '';
    if (gl instanceof Map) {
        const entry = (gl.get(Number(groupId)) ?? gl.get(groupId));
        glName = firstNonEmptyText(entry?.group_name, entry?.name);
    }
    const fallback = `群${groupId}`;
    for (const candidate of [ev.group_name, group.group_name, group.name, info.group_name, glName]) {
        const text = firstNonEmptyText(candidate);
        if (text !== '' && text !== fallback)
            return text;
    }
    return fallback;
}
async function isAdminOrOwnerOrMaster(event, groupId, userId) {
    if (event.isMaster === true)
        return true;
    const bot = event.bot !== null && typeof event.bot === 'object' ? event.bot : undefined;
    const hasLiveLookup = bot !== undefined && (typeof bot.sendApi === 'function' ||
        typeof bot.getGroupMemberInfo === 'function' ||
        typeof bot.pickMember === 'function');
    if (hasLiveLookup) {
        try {
            const member = await currentGroupMember(bot, groupId, userId, AbortSignal.timeout(5_000));
            if (member === null)
                return false;
            return member.role === 'admin' || member.role === 'owner';
        }
        catch {
            return false;
        }
    }
    const sender = event.sender !== null && typeof event.sender === 'object'
        ? event.sender
        : {};
    return sender.role === 'admin' || sender.role === 'owner';
}
export function createYunzaiReportController(service) {
    return Object.freeze({
        async handle(input) {
            const ev = input.event !== null && typeof input.event === 'object'
                ? input.event
                : null;
            if (ev === null || ev.isGroup !== true) {
                await input.replyText('请在群聊中使用群聊日报命令。');
                return true;
            }
            const groupId = normalizeId(ev.group_id);
            const userId = normalizeId(ev.user_id ?? ev.sender?.user_id);
            if (groupId === '' || userId === '') {
                await input.replyText('无法识别当前群或成员身份。');
                return true;
            }
            const rawArg = input.text.replace(/^#群聊(?:日报|总结|报告)/, '').trim();
            if (rawArg === '状态') {
                await input.replyText(await service.getGroupStatusText(groupId));
                return true;
            }
            if (rawArg === '开启' || rawArg === '关闭') {
                const allowed = await isAdminOrOwnerOrMaster(ev, groupId, userId);
                if (!allowed) {
                    await input.replyText('仅群管理员、群主或机器人主人可以开关本群群聊日报。');
                    return true;
                }
                const enable = rawArg === '开启';
                await service.setGroupEnabled(groupId, enable);
                await input.replyText(enable ? '已开启本群群聊日报（含每日自动推送）。' : '已关闭本群群聊日报。');
                return true;
            }
            const parts = rawArg.split(/\s+/).filter(Boolean);
            let forceRefresh = false;
            let dayArg = rawArg;
            if (parts.length === 2 && (parts[1] === '刷新' || parts[1] === '重算')) {
                forceRefresh = true;
                dayArg = parts[0];
            }
            else if (parts.length === 1 && (parts[0] === '刷新' || parts[0] === '重算')) {
                forceRefresh = true;
                dayArg = '';
            }
            if (forceRefresh && ev.isMaster !== true) {
                await input.replyText('仅机器人主人可以强制刷新已缓存的群聊日报。');
                return true;
            }
            const targetDay = parseReportTargetDay(dayArg, service.nowMs());
            if (targetDay === null) {
                await input.replyText('日期格式无效，支持：今天、昨天、前天 或 YYYY-MM-DD（也支持 开启/关闭/状态）。');
                return true;
            }
            const today = beijingDayString(service.nowMs());
            if (targetDay > today) {
                await input.replyText('该日期尚未到来，暂无法生成群聊日报。');
                return true;
            }
            if (targetDay === today && ev.isMaster !== true) {
                await input.replyText('今日群聊尚未结束，当天日报仅限机器人主人提前查看；可发送 #群聊日报 昨天 查看昨天的完整日报。');
                return true;
            }
            const groupEnabled = await service.isGroupEnabled(groupId);
            if (!groupEnabled && ev.isMaster !== true) {
                await input.replyText('本群未开启群聊日报（管理员可发送 #群聊日报 开启）。');
                return true;
            }
            const groupName = resolveReportGroupName(ev, groupId);
            const outcome = await service.runManual({
                event: ev,
                groupId,
                groupName,
                targetDay,
                ...(forceRefresh ? { forceRefresh: true } : {})
            });
            if (outcome.kind === 'too_old') {
                await input.replyText('未找到该日期的缓存日报，暂仅支持回查最近 30 天内的历史日报。');
                return true;
            }
            if (outcome.kind === 'cooldown') {
                await input.replyText(`群聊日报生成冷却中，请 ${outcome.waitSeconds} 秒后再试。`);
                return true;
            }
            if (outcome.kind === 'busy') {
                await input.replyText('本群正在生成群聊日报，请稍候再试。');
                return true;
            }
            const { report } = outcome;
            if (report.stats.totalMessages === 0) {
                await input.replyText(`${targetDay} 暂无可用的群聊消息记录。`);
                return true;
            }
            if (report.image !== null) {
                try {
                    await input.replyImage(report.image);
                    return true;
                }
                catch { /* fall back to text */ }
            }
            await input.replyText(report.text);
            return true;
        }
    });
}
