import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSensitiveCognitionText } from './cognition-digester.js';
const DAY_MS = 24 * 60 * 60 * 1_000;
const PAGE_SIZE = 8;
const MAX_RENEW_DAYS = 1_825;
const DEFAULT_PERSONAL_RENEW_DAYS = 365;
const DEFAULT_GROUP_RENEW_DAYS = 30;
const DEFAULT_MAX_NOTES = 40;
const MAX_NOTE_CHARS = 200;
const MAX_NOTE_UTF8_BYTES = 800;
const GROUP_CATEGORY_MAP = Object.freeze({
    规则: 'group_rule',
    共同偏好: 'group_preference',
    文化: 'group_culture',
    群体事实: 'group_fact'
});
function validateNoteContent(content) {
    if (content === '')
        return '要记住的内容不能为空。';
    if ([...content].length > MAX_NOTE_CHARS)
        return `单条记忆不能超过 ${MAX_NOTE_CHARS} 字，请精简后再保存。`;
    if (Buffer.byteLength(content, 'utf8') > MAX_NOTE_UTF8_BYTES)
        return '单条记忆内容过长，请精简后再保存。';
    if (isSensitiveCognitionText(content))
        return '包含密钥、密码或验证码等敏感凭据，已拒绝保存。';
    return null;
}
export const RETIRED_MEMORY_REVIEW_NOTICE = '旧版手动候选/审核流程已收敛，群档案、群文化与成员画像现由系统自动归纳并更新；发送「#群记忆 档案」查看当前档案，或用「#群记忆 记住 / 删笔记 / 关闭」直接管理。';
const PERSONAL_HELP = [
    '长期记忆命令：',
    '#长期记忆 状态 / 开启 / 开启 仅手动 / 关闭',
    '#长期记忆 档案（查看跨群与本群画像及个人笔记）',
    '#长期记忆 记住 <内容>',
    '#长期记忆 列表 [1-8]',
    '#长期记忆 更正 <编号> <新内容>',
    '#长期记忆 续期 <编号> [天数]',
    '#长期记忆 遗忘 <编号> / 删笔记 <编号>',
    '#长期记忆 导出（仅私聊）',
    '#长期记忆 删除全部 确认'
].join('\n');
const GROUP_HELP = [
    '群记忆命令：',
    '#群记忆 状态 / 档案',
    '#群记忆 开启 / 关闭（群管理员；默认开启）',
    '#群记忆 列表 [页码]',
    '#群记忆 记住 <规则|共同偏好|文化|群体事实> <内容>（群管理员）',
    '#群记忆 更正 <编号> <新内容>（群管理员）',
    '#群记忆 续期 <编号> [天数]（群管理员）',
    '#群记忆 遗忘 <编号> / 删笔记 <编号>（群管理员）',
    '#群记忆 导出（群主，私发文件）',
    '#群记忆 删除全部 确认（群主）',
    '（群档案与文化已改为自动归纳，旧版手动候选/审核命令已收敛。）'
].join('\n');
const CULTURE_HELP = [
    '群文化命令：',
    '#群文化 状态',
    '#群文化 开启 / 关闭（群管理员；默认开启）',
    '#群文化 档案 / 列表 [页码]',
    '（群文化与热梗现由系统自动归纳，无需手动提议或审核。）'
].join('\n');
function scalarId(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
        return String(value);
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (/^\d{1,32}$/.test(trimmed))
            return trimmed;
    }
    return '';
}
function parseNoteId(raw) {
    const cleaned = raw.trim().replace(/^[@#]/u, '');
    if (!/^[1-9]\d{0,9}$/.test(cleaned))
        return null;
    const num = Number(cleaned);
    return Number.isSafeInteger(num) && num > 0 ? num : null;
}
function formatNoteLine(note) {
    const cat = note.category ? `[${note.category}] ` : '';
    const exp = note.expiresAtMs ? `（有效期至 ${new Date(note.expiresAtMs).toISOString().slice(0, 10)}）` : '';
    return `#${note.id} ${cat}${note.content}${exp}`;
}
async function resolveRole(event, groupId, options) {
    const userId = scalarId(event.user_id ?? event.sender?.user_id);
    const masterIds = options.getMasterIds ? await options.getMasterIds() : [];
    const isMaster = event.isMaster === true || (userId !== '' && masterIds.includes(userId));
    if (isMaster)
        return { isAdmin: true, isOwner: true };
    const role = options.resolveGroupRole !== undefined && groupId !== '' && userId !== ''
        ? await options.resolveGroupRole(event, groupId, userId).catch(() => null)
        : (typeof event.sender?.role === 'string' ? event.sender.role : null);
    const isOwner = role === 'owner';
    const isAdmin = role === 'admin' || isOwner;
    return { isAdmin, isOwner };
}
function buildExportFile(prefix, notes, extra) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'groupmate-memory-export-'));
    const fileName = `${prefix}-${new Date().toISOString().slice(0, 10)}.json`;
    const filePath = path.join(dir, fileName);
    const payload = JSON.stringify({
        schemaVersion: 2,
        exportedAt: new Date().toISOString(),
        notes: notes.map(n => ({
            id: n.id,
            scope: n.scopeKind,
            category: n.category ?? '',
            content: n.content,
            createdAt: new Date(n.createdAtMs).toISOString(),
            updatedAt: new Date(n.updatedAtMs).toISOString(),
            expiresAt: n.expiresAtMs ? new Date(n.expiresAtMs).toISOString() : null
        })),
        ...(extra ?? {})
    }, null, 2);
    writeFileSync(filePath, payload, { mode: 0o600 });
    return { dir, filePath, fileName };
}
async function sendExport(request, prefix, notes, extra) {
    const exported = buildExportFile(prefix, notes, extra);
    try {
        await request.sendPrivateFile(exported.filePath, exported.fileName);
        await request.replyText(`已私发导出文件（共 ${notes.length} 条）。`);
    }
    finally {
        rmSync(exported.dir, { recursive: true, force: true });
    }
}
function listPage(store, scopeKind, groupId, userId, page, nowMs, category) {
    return store.listExplicitNotes({
        scopeKind,
        groupId,
        userId,
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
        nowMs,
        ...(category === undefined ? {} : { category })
    });
}
export function createUnifiedMemoryCommandPort(options) {
    const now = options.now ?? (() => Date.now());
    const getMaxNotes = () => typeof options.maxNotesPerScope === 'function'
        ? options.maxNotesPerScope()
        : (options.maxNotesPerScope ?? DEFAULT_MAX_NOTES);
    async function handlePersonal(request, event, body) {
        const userId = scalarId(event.user_id ?? event.sender?.user_id);
        const groupId = event.isGroup === true ? scalarId(event.group_id) : '';
        if (userId === '') {
            await request.replyText('无法确认当前用户身份，操作未执行。');
            return true;
        }
        const ts = now();
        if (body === '' || body === '状态') {
            const pref = options.store.getMemoryPreference('personal', userId);
            const label = pref === null
                ? '默认自动记录'
                : !pref.enabled
                    ? '已关闭'
                    : pref.mode === 'manual_only'
                        ? '已开启（仅手动）'
                        : '已开启（自动）';
            await request.replyText(`个人长期记忆：${label}。\n发送「#长期记忆 帮助」查看可用命令。`);
            return true;
        }
        if (body === '帮助') {
            await request.replyText(PERSONAL_HELP);
            return true;
        }
        if (body === '档案') {
            const text = options.formatPersonalProfile
                ? options.formatPersonalProfile(groupId, userId)
                : (() => {
                    const notes = listPage(options.store, 'personal', '', userId, 1, ts);
                    return notes.length === 0 ? '暂无个人笔记。' : `你的个人笔记：\n${notes.map(formatNoteLine).join('\n')}`;
                })();
            await request.replyText(text);
            return true;
        }
        if (body === '开启' || body === '开启 仅手动') {
            const mode = body === '开启 仅手动' ? 'manual_only' : 'auto';
            options.store.setMemoryPreference({
                scopeKind: 'personal',
                scopeId: userId,
                enabled: true,
                mode,
                updatedAtMs: ts
            });
            await request.replyText(mode === 'manual_only' ? '已开启个人长期记忆（仅手动保存模式）。' : '已开启个人长期记忆。');
            return true;
        }
        if (body === '关闭') {
            options.store.setMemoryPreference({
                scopeKind: 'personal',
                scopeId: userId,
                enabled: false,
                mode: 'off',
                updatedAtMs: ts
            });
            await request.replyText('已关闭个人长期记忆，不再自动记录或注入。');
            return true;
        }
        let match = /^记住\s+([\s\S]+)$/u.exec(body);
        if (match !== null) {
            const pref = options.store.getMemoryPreference('personal', userId);
            if (pref !== null && !pref.enabled) {
                await request.replyText('你已关闭个人长期记忆，请先发送「#长期记忆 开启」或「#长期记忆 开启 仅手动」。');
                return true;
            }
            const content = (match[1] ?? '').trim();
            const err = validateNoteContent(content);
            if (err !== null) {
                await request.replyText(err);
                return true;
            }
            const saved = options.store.saveExplicitNote({
                scopeKind: 'personal',
                groupId: '',
                userId,
                content,
                source: 'explicit_command',
                maxNotes: getMaxNotes(),
                nowMs: ts
            });
            await request.replyText(`已保存个人记忆 #${saved.record.id}。`);
            return true;
        }
        match = /^列表(?:\s+([1-8]))?$/u.exec(body);
        if (match !== null) {
            const page = Number(match[1] ?? 1);
            const notes = listPage(options.store, 'personal', '', userId, page, ts);
            await request.replyText(notes.length === 0
                ? (page === 1 ? '暂无个人记忆。' : '这一页没有个人记忆。')
                : `个人记忆（第 ${page} 页）：\n${notes.map(formatNoteLine).join('\n')}`);
            return true;
        }
        match = /^更正\s+(\S+)\s+([\s\S]+)$/u.exec(body);
        if (match !== null) {
            const pref = options.store.getMemoryPreference('personal', userId);
            if (pref !== null && !pref.enabled) {
                await request.replyText('你已关闭个人长期记忆，请先发送「#长期记忆 开启」或「#长期记忆 开启 仅手动」。');
                return true;
            }
            const id = parseNoteId(match[1] ?? '');
            const content = (match[2] ?? '').trim();
            if (id === null || content === '') {
                await request.replyText('用法：#长期记忆 更正 <编号> <新内容>');
                return true;
            }
            const err = validateNoteContent(content);
            if (err !== null) {
                await request.replyText(err);
                return true;
            }
            const updated = options.store.updateExplicitNoteContent({
                id,
                scopeKind: 'personal',
                groupId: '',
                userId,
                content,
                nowMs: ts
            });
            await request.replyText(updated !== null ? `已更正个人记忆 #${id}。` : `未找到可更正的个人记忆 #${id}。`);
            return true;
        }
        match = /^续期\s+(\S+)(?:\s+(\d+))?$/u.exec(body);
        if (match !== null) {
            const pref = options.store.getMemoryPreference('personal', userId);
            if (pref !== null && !pref.enabled) {
                await request.replyText('你已关闭个人长期记忆，请先发送「#长期记忆 开启」或「#长期记忆 开启 仅手动」。');
                return true;
            }
            const id = parseNoteId(match[1] ?? '');
            const days = match[2] === undefined ? DEFAULT_PERSONAL_RENEW_DAYS : Number(match[2]);
            if (id === null || !Number.isSafeInteger(days) || days < 1 || days > MAX_RENEW_DAYS) {
                await request.replyText(`用法：#长期记忆 续期 <编号> [1-${MAX_RENEW_DAYS}]`);
                return true;
            }
            const renewed = options.store.renewExplicitNote({
                id,
                scopeKind: 'personal',
                groupId: '',
                userId,
                expiresAtMs: ts + days * DAY_MS,
                nowMs: ts
            });
            await request.replyText(renewed !== null
                ? `个人记忆 #${id} 已续期至 ${new Date(ts + days * DAY_MS).toISOString().slice(0, 10)}。`
                : `未找到可续期的个人记忆 #${id}。`);
            return true;
        }
        match = /^(?:遗忘|删笔记)\s+(\S+)$/u.exec(body);
        if (match !== null) {
            const id = parseNoteId(match[1] ?? '');
            if (id === null) {
                await request.replyText('请提供有效的记忆编号（见「#长期记忆 列表」或「#长期记忆 档案」）。');
                return true;
            }
            const deleted = options.store.deleteExplicitNote(id, 'personal', '', userId);
            await request.replyText(deleted ? `已遗忘个人记忆 #${id}。` : `未找到个人记忆 #${id}。`);
            return true;
        }
        if (body === '导出') {
            if (event.isGroup !== false) {
                await request.replyText('为避免在群内公开个人记忆，请私聊发送「#长期记忆 导出」。');
                return true;
            }
            const notes = options.store.listExplicitNotes({
                scopeKind: 'personal',
                groupId: '',
                userId,
                limit: 500,
                nowMs: ts
            });
            const personalProfile = options.store.getMemberProfile('private', userId);
            await sendExport(request, 'personal-memory', notes, {
                profiles: personalProfile === null
                    ? []
                    : [{ scope: 'private', displayName: personalProfile.displayName, summary: personalProfile.summary, updatedAt: new Date(personalProfile.updatedAtMs).toISOString() }]
            });
            return true;
        }
        if (body === '删除全部') {
            await request.replyText('这是不可逆操作。确认删除时请发送「#长期记忆 删除全部 确认」。');
            return true;
        }
        if (body === '删除全部 确认') {
            if (options.clearUser !== undefined)
                options.clearUser(userId);
            else
                options.store.deleteAllUserData(userId);
            await request.replyText('个人长期记忆与认知画像已全部删除。');
            return true;
        }
        await request.replyText(PERSONAL_HELP);
        return true;
    }
    async function handleGroup(request, event, isCulture, body) {
        if (event.isGroup !== true) {
            await request.replyText('请在群里发送此命令。');
            return true;
        }
        const groupId = scalarId(event.group_id);
        const userId = scalarId(event.user_id ?? event.sender?.user_id);
        if (groupId === '') {
            await request.replyText('无法确认当前群号，操作未执行。');
            return true;
        }
        const ts = now();
        const prefKind = isCulture ? 'group_culture' : 'group';
        const label = isCulture ? '群文化' : '群记忆';
        if (isCulture && /^(?:提议|候选|通过|拒绝)(?:\s|$)/u.test(body)) {
            await request.replyText(RETIRED_MEMORY_REVIEW_NOTICE);
            return true;
        }
        if (!isCulture && /^(?:候选|通过|拒绝)(?:\s|$)/u.test(body)) {
            await request.replyText(RETIRED_MEMORY_REVIEW_NOTICE);
            return true;
        }
        if (body === '状态') {
            const pref = options.store.getMemoryPreference(prefKind, groupId);
            const enabledText = pref === null || pref.enabled ? '已开启（默认）' : '已关闭';
            const stats = options.store.getGroupStats(groupId);
            await request.replyText(`${label}：${enabledText}；成员画像 ${stats.memberProfileCount} 人，群记事 ${stats.groupNoteCount} 条。`);
            return true;
        }
        if (body === '' || body === '帮助') {
            await request.replyText(isCulture ? CULTURE_HELP : GROUP_HELP);
            return true;
        }
        if (body === '档案') {
            const text = options.formatGroupProfile
                ? options.formatGroupProfile(groupId, userId)
                : (() => {
                    const notes = listPage(options.store, 'group', groupId, '', 1, ts);
                    return notes.length === 0 ? '暂无群记事。' : `本群记事：\n${notes.map(formatNoteLine).join('\n')}`;
                })();
            await request.replyText(text);
            return true;
        }
        const manualDigestMatch = /^(?:立即|立刻)归纳(?:\s+(\d+))?$/u.exec(body);
        if (manualDigestMatch !== null && options.onManualDigest !== undefined) {
            const accountId = scalarId(event.self_id ?? event.bot?.uin);
            const requestedCount = manualDigestMatch[1] !== undefined
                ? Math.max(1, Math.min(2_000, Number(manualDigestMatch[1])))
                : null;
            await options.onManualDigest({
                event: request.event,
                groupId,
                userId,
                accountId,
                requestedCount,
                replyText: request.replyText
            });
            return true;
        }
        if (body === '开启' || body === '关闭') {
            const { isAdmin } = await resolveRole(event, groupId, options);
            if (!isAdmin) {
                await request.replyText(`只有当前群管理员可以${body}${label}。`);
                return true;
            }
            const enabled = body === '开启';
            options.store.setMemoryPreference({
                scopeKind: prefKind,
                scopeId: groupId,
                enabled,
                mode: enabled ? 'auto' : 'off',
                updatedAtMs: ts
            });
            await request.replyText(enabled ? `已开启本群${label}。` : `已关闭本群${label}，不再自动归纳或注入。`);
            return true;
        }
        let match = /^列表(?:\s+([1-9]\d{0,2}))?$/u.exec(body);
        if (match !== null) {
            const page = Number(match[1] ?? 1);
            const notes = listPage(options.store, 'group', groupId, '', page, ts, isCulture ? 'group_culture' : undefined);
            await request.replyText(notes.length === 0
                ? (page === 1 ? `当前群还没有${label}。` : `这一页没有${label}。`)
                : `${label}（第 ${page} 页）：\n${notes.map(formatNoteLine).join('\n')}`);
            return true;
        }
        match = /^记住\s+(规则|共同偏好|文化|群体事实)\s+([\s\S]+)$/u.exec(body);
        if (match !== null && !isCulture) {
            const { isAdmin } = await resolveRole(event, groupId, options);
            if (!isAdmin) {
                await request.replyText('只有当前群管理员可以保存群记忆。');
                return true;
            }
            const pref = options.store.getMemoryPreference('group', groupId);
            if (pref !== null && !pref.enabled) {
                await request.replyText('当前群已关闭群记忆，群管理员可先发送「#群记忆 开启」。');
                return true;
            }
            const content = (match[2] ?? '').trim();
            const err = validateNoteContent(content);
            if (err !== null) {
                await request.replyText(err);
                return true;
            }
            const category = GROUP_CATEGORY_MAP[match[1] ?? ''] ?? 'group_rule';
            const saved = options.store.saveExplicitNote({
                scopeKind: 'group',
                groupId,
                userId: '',
                content,
                category,
                source: 'explicit_command',
                maxNotes: getMaxNotes(),
                nowMs: ts
            });
            await request.replyText(`已保存群记忆 #${saved.record.id}。`);
            return true;
        }
        match = /^更正\s+(\S+)\s+([\s\S]+)$/u.exec(body);
        if (match !== null && !isCulture) {
            const { isAdmin } = await resolveRole(event, groupId, options);
            if (!isAdmin) {
                await request.replyText('只有当前群管理员可以更正群记忆。');
                return true;
            }
            const pref = options.store.getMemoryPreference('group', groupId);
            if (pref !== null && !pref.enabled) {
                await request.replyText('当前群已关闭群记忆，群管理员可先发送「#群记忆 开启」。');
                return true;
            }
            const id = parseNoteId(match[1] ?? '');
            const content = (match[2] ?? '').trim();
            if (id === null || content === '') {
                await request.replyText('用法：#群记忆 更正 <编号> <新内容>');
                return true;
            }
            const err = validateNoteContent(content);
            if (err !== null) {
                await request.replyText(err);
                return true;
            }
            const updated = options.store.updateExplicitNoteContent({
                id,
                scopeKind: 'group',
                groupId,
                userId: '',
                content,
                nowMs: ts
            });
            await request.replyText(updated !== null ? `已更正群记忆 #${id}。` : `未找到可更正的群记忆 #${id}。`);
            return true;
        }
        match = /^续期\s+(\S+)(?:\s+(\d+))?$/u.exec(body);
        if (match !== null && !isCulture) {
            const { isAdmin } = await resolveRole(event, groupId, options);
            if (!isAdmin) {
                await request.replyText('只有当前群管理员可以续期群记忆。');
                return true;
            }
            const pref = options.store.getMemoryPreference('group', groupId);
            if (pref !== null && !pref.enabled) {
                await request.replyText('当前群已关闭群记忆，群管理员可先发送「#群记忆 开启」。');
                return true;
            }
            const id = parseNoteId(match[1] ?? '');
            const days = match[2] === undefined ? DEFAULT_GROUP_RENEW_DAYS : Number(match[2]);
            if (id === null || !Number.isSafeInteger(days) || days < 1 || days > MAX_RENEW_DAYS) {
                await request.replyText(`用法：#群记忆 续期 <编号> [1-${MAX_RENEW_DAYS}]`);
                return true;
            }
            const renewed = options.store.renewExplicitNote({
                id,
                scopeKind: 'group',
                groupId,
                userId: '',
                expiresAtMs: ts + days * DAY_MS,
                nowMs: ts
            });
            await request.replyText(renewed !== null
                ? `群记忆 #${id} 已续期至 ${new Date(ts + days * DAY_MS).toISOString().slice(0, 10)}。`
                : `未找到可续期的群记忆 #${id}。`);
            return true;
        }
        match = /^(?:遗忘|删笔记)\s+(\S+)$/u.exec(body);
        if (match !== null && !isCulture) {
            const { isAdmin } = await resolveRole(event, groupId, options);
            if (!isAdmin) {
                await request.replyText('只有当前群管理员可以删除群记忆。');
                return true;
            }
            const id = parseNoteId(match[1] ?? '');
            if (id === null) {
                await request.replyText('请提供有效的群记事编号（见「#群记忆 档案」）。');
                return true;
            }
            const deleted = options.store.deleteExplicitNote(id, 'group', groupId, '');
            await request.replyText(deleted ? `已删除群记忆 #${id}。` : `未找到群记忆 #${id}。`);
            return true;
        }
        if (body === '导出' && !isCulture) {
            const { isOwner } = await resolveRole(event, groupId, options);
            if (!isOwner) {
                await request.replyText('只有当前群主可以导出群记忆。');
                return true;
            }
            const notes = options.store.listExplicitNotes({
                scopeKind: 'group',
                groupId,
                userId: '',
                limit: 500,
                nowMs: ts
            });
            const groupProfile = options.store.getGroupProfile(groupId);
            const memberProfiles = options.store.listMemberProfiles(groupId, 100);
            await sendExport(request, 'group-memory', notes, {
                groupProfile: groupProfile === null
                    ? null
                    : {
                        summary: groupProfile.summary,
                        culture: groupProfile.culture,
                        topics: groupProfile.topics,
                        styleNotes: groupProfile.styleNotes,
                        updatedAt: new Date(groupProfile.updatedAtMs).toISOString()
                    },
                memberProfiles: memberProfiles.map(p => ({
                    userId: p.userId,
                    displayName: p.displayName,
                    summary: p.summary,
                    updatedAt: new Date(p.updatedAtMs).toISOString()
                }))
            });
            return true;
        }
        if (body === '删除全部' && !isCulture) {
            await request.replyText('这是不可逆操作。群主确认清空时请发送「#群记忆 删除全部 确认」。');
            return true;
        }
        if (body === '删除全部 确认' && !isCulture) {
            const { isOwner } = await resolveRole(event, groupId, options);
            if (!isOwner) {
                await request.replyText('只有当前群主可以清空全部群记忆。');
                return true;
            }
            if (options.clearGroup !== undefined)
                options.clearGroup(groupId);
            else
                options.store.deleteGroupData(groupId);
            await request.replyText('本群记忆与认知档案已全部清空。');
            return true;
        }
        await request.replyText(isCulture ? CULTURE_HELP : GROUP_HELP);
        return true;
    }
    return Object.freeze({
        async handle(request) {
            const text = request.text.normalize('NFC').trim();
            const event = (request.event ?? {});
            if (/^#长期记忆(?:\s|$)/u.test(text)) {
                return await handlePersonal(request, event, text.replace(/^#长期记忆\s*/u, '').trim());
            }
            if (/^#群记忆(?:\s|$)/u.test(text)) {
                return await handleGroup(request, event, false, text.replace(/^#群记忆\s*/u, '').trim());
            }
            if (/^#群文化(?:\s|$)/u.test(text)) {
                return await handleGroup(request, event, true, text.replace(/^#群文化\s*/u, '').trim());
            }
            return false;
        }
    });
}
