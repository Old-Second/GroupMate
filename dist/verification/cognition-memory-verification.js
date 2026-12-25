import { createHash } from 'node:crypto';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { projectMemoryRetrievalContextOutcomeV2 } from '../agent/memory/memory-context-projection.js';
import { parseMemoryRetrievalResultV2 } from '../agent/memory/memory-retrieval.js';
import { createCognitionMemoryRuntime } from '../runtime/cognition/cognition-memory-runtime.js';
import { CognitionStore } from '../runtime/cognition/cognition-store.js';
import { RETIRED_MEMORY_REVIEW_NOTICE } from '../runtime/cognition/unified-memory-command.js';
const RETIRED_DUAL_STORE_PATHS = Object.freeze([
    'apps/group_memory_learning.js',
    'src/runtime/ProductionShadowMemory.ts',
    'src/runtime/GroupMemoryLearning.ts',
    'src/runtime/production-personal-memory-runtime.ts',
    'src/runtime/personal-memory-operations.ts'
]);
const sha = (value) => createHash('sha256').update(value).digest('hex');
function seedLegacyDatabases(dir, nowMs) {
    const legacyPath = path.join(dir, 'personal-memory.sqlite');
    const groupPolicyPath = path.join(dir, 'group-memory-policy.sqlite');
    const lexicalPath = path.join(dir, 'personal-memory-lexical.sqlite');
    const extractionPath = path.join(dir, 'personal-memory-extraction.sqlite');
    new DatabaseSync(lexicalPath).close();
    new DatabaseSync(extractionPath).close();
    const db = new DatabaseSync(legacyPath);
    db.exec(`
    CREATE TABLE namespaces(
      namespace_ref TEXT PRIMARY KEY,
      namespace_wire TEXT NOT NULL,
      namespace_wire_bytes INTEGER NOT NULL,
      namespace_generation INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE revisions(
      namespace_ref TEXT NOT NULL,
      namespace_generation INTEGER NOT NULL,
      memory_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      operation TEXT NOT NULL,
      revision_hash TEXT NOT NULL,
      previous_revision_hash TEXT,
      changed_at_ms INTEGER NOT NULL,
      revision_wire_bytes INTEGER NOT NULL,
      PRIMARY KEY(namespace_ref, namespace_generation, memory_id, revision)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE revision_payloads(
      namespace_ref TEXT NOT NULL,
      namespace_generation INTEGER NOT NULL,
      memory_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      revision_wire TEXT NOT NULL,
      PRIMARY KEY(namespace_ref, namespace_generation, memory_id, revision)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE heads(
      namespace_ref TEXT NOT NULL,
      namespace_generation INTEGER NOT NULL,
      memory_id TEXT NOT NULL,
      current_revision INTEGER NOT NULL,
      current_revision_hash TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      cursor_ref TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      valid_until_ms INTEGER NOT NULL,
      purge_at_ms INTEGER NOT NULL,
      PRIMARY KEY(namespace_ref, namespace_generation, memory_id)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE tombstones(
      namespace_ref TEXT NOT NULL,
      namespace_generation INTEGER NOT NULL,
      tombstone_id TEXT NOT NULL,
      memory_id TEXT,
      deleted_revision INTEGER,
      deletion_kind TEXT NOT NULL,
      deleted_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      receipt_hash TEXT NOT NULL,
      tombstone_wire TEXT NOT NULL,
      tombstone_wire_bytes INTEGER NOT NULL,
      PRIMARY KEY(namespace_ref, namespace_generation, tombstone_id)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE personal_memory_policies(
      namespace_ref TEXT PRIMARY KEY,
      namespace_generation INTEGER NOT NULL,
      state TEXT NOT NULL,
      candidate_mode TEXT NOT NULL,
      policy_generation INTEGER NOT NULL,
      decided_by_actor_ref_hash TEXT NOT NULL,
      decision_source_ref_hash TEXT NOT NULL,
      policy_hash TEXT NOT NULL,
      policy_wire TEXT NOT NULL,
      policy_wire_bytes INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID;
  `);
    const futureMs = nowMs + 30 * 86_400_000;
    const pastMs = nowMs - 86_400_000;
    const nsLive = sha('verify-ns-live');
    const nsOptOut = sha('verify-ns-optout');
    const nsStale = sha('verify-ns-stale');
    const wireFor = (userId) => JSON.stringify({
        schemaVersion: 1,
        botInstanceId: 'verify',
        adapter: 'qq',
        accountId: '10001',
        scope: { kind: 'personal', subjectUserId: userId }
    });
    const insNs = db.prepare('INSERT INTO namespaces VALUES (?, ?, ?, ?, ?, ?)');
    insNs.run(nsLive, wireFor('20001'), Buffer.byteLength(wireFor('20001')), 1, nowMs, nowMs);
    insNs.run(nsOptOut, wireFor('20002'), Buffer.byteLength(wireFor('20002')), 1, nowMs, nowMs);
    insNs.run(nsStale, wireFor('20003'), Buffer.byteLength(wireFor('20003')), 2, nowMs, nowMs);
    const addHead = (nsRef, memoryId, text, validUntilMs) => {
        const revWire = JSON.stringify({
            record: {
                kind: 'preference',
                text,
                createdAt: new Date(nowMs - 3_600_000).toISOString(),
                validUntil: new Date(validUntilMs).toISOString()
            }
        });
        db.prepare('INSERT INTO revisions VALUES (?, 1, ?, 1, ?, ?, NULL, ?, ?)')
            .run(nsRef, memoryId, 'created', sha(memoryId), nowMs, Buffer.byteLength(revWire));
        db.prepare('INSERT INTO revision_payloads VALUES (?, 1, ?, 1, ?)')
            .run(nsRef, memoryId, revWire);
        db.prepare('INSERT INTO heads VALUES (?, 1, ?, 1, ?, ?, ?, ?, ?, ?)')
            .run(nsRef, memoryId, sha(memoryId), sha(text), sha(`c:${memoryId}`), nowMs, validUntilMs, validUntilMs);
    };
    addHead(nsLive, 'memory:live', '喜欢乌龙茶', futureMs);
    addHead(nsLive, 'memory:gone', '已遗忘内容', futureMs);
    addHead(nsLive, 'memory:expired', '已过期内容', pastMs);
    addHead(nsStale, 'memory:stale', '旧代次内容', futureMs);
    db.prepare('INSERT INTO tombstones VALUES (?, 1, ?, ?, 1, ?, ?, ?, ?, ?, ?)')
        .run(nsLive, 't-1', 'memory:gone', 'memory_forgotten', nowMs, futureMs, sha('r'), '{}', 2);
    const insPol = db.prepare('INSERT INTO personal_memory_policies VALUES (?, 1, ?, ?, 1, ?, ?, ?, ?, ?, ?)');
    insPol.run(nsLive, 'opted_in', 'off', sha('a'), sha('s'), sha('p1'), '{}', 2, nowMs);
    insPol.run(nsOptOut, 'opted_out', 'off', sha('a'), sha('s'), sha('p2'), '{}', 2, nowMs);
    db.close();
    const gp = new DatabaseSync(groupPolicyPath);
    gp.exec(`
    CREATE TABLE group_memory_policies(
      bot_instance_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      feature TEXT NOT NULL,
      state TEXT NOT NULL,
      policy_generation INTEGER NOT NULL,
      decided_by_actor_ref_hash TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY(bot_instance_id, account_id, group_id, feature)
    ) STRICT, WITHOUT ROWID;
  `);
    gp.prepare('INSERT INTO group_memory_policies VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
        .run('verify', '10001', '30001', 'group_culture', 'disabled', sha('admin'), nowMs);
    gp.close();
}
function makeCheck(name, findings) {
    const frozen = Object.freeze([...findings]);
    return Object.freeze({
        name,
        status: frozen.length === 0 ? 'passed' : 'failed',
        findings: frozen
    });
}
export async function runCognitionMemoryVerification(projectRoot, options = {}) {
    const root = path.resolve(projectRoot);
    const nowMs = Date.parse('2026-12-25T10:00:00.000Z');
    const checks = [];
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'groupmate-verify-memory-'));
    try {
        // 1. Single-store SQLite WAL + FTS5 trigram + quick_check
        const storeFindings = [];
        const dbPath = path.join(tempDir, 'store', 'cognition.sqlite');
        const store = new CognitionStore(dbPath);
        try {
            store.saveExplicitNote({
                scopeKind: 'personal',
                groupId: '',
                userId: '20001',
                content: '偏爱夜间喝岩茶写代码',
                source: 'explicit_command',
                maxNotes: 20,
                nowMs
            });
            const hits = store.searchExplicitNotes({
                scopeKind: 'personal',
                groupId: '',
                userId: '20001',
                query: '岩茶',
                limit: 3,
                nowMs
            });
            if (hits.length !== 1 || hits[0]?.content !== '偏爱夜间喝岩茶写代码') {
                storeFindings.push('fts_search_mismatch');
            }
            store.close();
            const ro = new DatabaseSync(dbPath, { readOnly: true });
            const qc = ro.prepare('PRAGMA quick_check').get();
            const jm = ro.prepare('PRAGMA journal_mode').get();
            const fts = ro.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'explicit_notes_fts'").get();
            ro.close();
            if (qc?.quick_check !== 'ok')
                storeFindings.push('quick_check_failed');
            if (jm?.journal_mode?.toLowerCase() !== 'wal')
                storeFindings.push('wal_mode_missing');
            if (typeof fts?.sql !== 'string' || !fts.sql.includes('trigram'))
                storeFindings.push('fts_trigram_missing');
        }
        catch (error) {
            storeFindings.push(`exception:${error instanceof Error ? error.message : String(error)}`);
            store.close();
        }
        checks.push(makeCheck('store_fts_wal', storeFindings));
        // 2. End-to-end legacy migration + idempotency + sidecar backup
        const migFindings = [];
        const migDir = path.join(tempDir, 'migrate');
        await mkdtemp(path.join(tempDir, 'm-')).then(async (d) => {
            await rm(d, { recursive: true, force: true });
        });
        const { mkdirSync, readdirSync } = await import('node:fs');
        mkdirSync(migDir, { recursive: true });
        seedLegacyDatabases(migDir, nowMs);
        const runtime1 = createCognitionMemoryRuntime({
            storageDirectory: migDir,
            enableNightlyTimer: false,
            renameLegacyFiles: true,
            now: () => nowMs
        });
        try {
            const m1 = runtime1.migrationResult;
            if (m1.migratedNotes !== 1)
                migFindings.push(`migrated_notes:${m1.migratedNotes}`);
            if (m1.skippedTombstoned !== 1)
                migFindings.push(`skipped_tombstoned:${m1.skippedTombstoned}`);
            if (m1.skippedExpired !== 1)
                migFindings.push(`skipped_expired:${m1.skippedExpired}`);
            if (m1.migratedPolicies !== 3)
                migFindings.push(`migrated_policies:${m1.migratedPolicies}`);
            if (runtime1.store.getMemoryPreference('personal', '20001')?.mode !== 'manual_only') {
                migFindings.push('manual_only_lost');
            }
            if (runtime1.store.getMemoryPreference('personal', '20002')?.enabled !== false) {
                migFindings.push('personal_opt_out_lost');
            }
            if (runtime1.store.getMemoryPreference('group_culture', '30001')?.enabled !== false) {
                migFindings.push('group_culture_disabled_lost');
            }
            const files = readdirSync(migDir);
            for (const prefix of [
                'personal-memory.sqlite',
                'group-memory-policy.sqlite',
                'personal-memory-lexical.sqlite',
                'personal-memory-extraction.sqlite'
            ]) {
                if (files.includes(prefix))
                    migFindings.push(`legacy_file_not_renamed:${prefix}`);
                if (!files.some(f => f.startsWith(`${prefix}.migrated-`) && f.endsWith('.bak'))) {
                    migFindings.push(`backup_missing:${prefix}`);
                }
            }
        }
        finally {
            await runtime1.close();
        }
        const runtime2 = createCognitionMemoryRuntime({
            storageDirectory: migDir,
            enableNightlyTimer: false,
            renameLegacyFiles: true,
            now: () => nowMs + 1_000
        });
        try {
            if (!runtime2.migrationResult.skippedAlreadyMigrated)
                migFindings.push('migration_not_idempotent');
        }
        finally {
            await runtime2.close();
        }
        checks.push(makeCheck('legacy_migration', migFindings));
        // 3. Unified commands + fresh role + retired manual review convergence
        const cmdFindings = [];
        const recallFindings = [];
        const liveDir = path.join(tempDir, 'live');
        const live = createCognitionMemoryRuntime({
            storageDirectory: liveDir,
            cognitionConfig: () => ({ cognitionDigestEnabled: true }),
            enableNightlyTimer: false,
            renameLegacyFiles: false,
            getMasterIds: async () => ['90001'],
            now: () => nowMs
        });
        try {
            const send = async (text, event) => {
                const replies = [];
                await live.commands.handle({
                    event,
                    text,
                    replyText: async (msg) => { replies.push(msg); },
                    sendPrivateFile: async () => undefined
                });
                return replies.join('\n');
            };
            const admin = { isGroup: true, group_id: '30001', user_id: '20001', self_id: '10001', sender: { role: 'admin', user_id: '20001' } };
            const member = { isGroup: true, group_id: '30001', user_id: '20002', self_id: '10001', sender: { role: 'member', user_id: '20002' } };
            const dm = { isGroup: false, user_id: '20001', self_id: '10001', sender: { user_id: '20001' } };
            if (await send('#群记忆 候选', admin) !== RETIRED_MEMORY_REVIEW_NOTICE)
                cmdFindings.push('group_candidates_not_retired');
            if (await send('#群文化 提议 梗说明 测试', member) !== RETIRED_MEMORY_REVIEW_NOTICE)
                cmdFindings.push('culture_propose_not_retired');
            if (!(await send('#群记忆 记住 规则 本群禁广告', member)).includes('只有当前群管理员'))
                cmdFindings.push('member_write_not_blocked');
            if (!(await send('#群记忆 记住 规则 本群禁广告', admin)).includes('已保存群记忆'))
                cmdFindings.push('admin_write_failed');
            if (!(await send('#群记忆 删除全部 确认', admin)).includes('只有当前群主'))
                cmdFindings.push('admin_delete_all_not_blocked');
            if (!(await send('#长期记忆 记住 喜欢简洁回答', dm)).includes('#'))
                cmdFindings.push('personal_save_failed');
            const noteId = live.store.listExplicitNotes({ scopeKind: 'personal', groupId: '', userId: '20001' })[0]?.id;
            if (noteId === undefined) {
                recallFindings.push('missing_saved_note');
            }
            else {
                const recallInput = {
                    request: { createdAt: new Date(nowMs).toISOString(), sessionAddress: { botId: '10001' } },
                    event: dm,
                    queryText: '简洁回答',
                    messageEvidence: { currentRequestText: '简洁回答' }
                };
                const recalled = parseMemoryRetrievalResultV2(await live.recallSource.recall(recallInput));
                if (recalled.status !== 'completed' || recalled.candidates.length !== 1) {
                    recallFindings.push('recall_failed');
                }
                else {
                    const projected = projectMemoryRetrievalContextOutcomeV2(recalled);
                    const raw = projected.items[0]?.message.parts[0]?.type === 'text'
                        ? projected.items[0].message.parts[0].text
                        : '';
                    const payload = JSON.parse(raw.slice(raw.indexOf('{')));
                    if (payload.dataOnly !== true)
                        recallFindings.push('missing_data_only');
                    if (Object.hasOwn(payload, 'identity') || Object.hasOwn(payload, 'sources') || Object.hasOwn(payload, 'timestamps')) {
                        recallFindings.push('payload_not_compacted');
                    }
                    const refs = recalled.candidates.map(c => ({
                        namespaceRef: c.namespaceRef, memoryId: c.memoryId, revision: c.revision, revisionHash: c.revisionHash
                    }));
                    const stamp = await live.recallSource.authority(recallInput, refs, new AbortController().signal);
                    if (stamp === null || !/^[0-9a-f]{64}$/.test(stamp))
                        recallFindings.push('authority_stamp_invalid');
                    await send(`#长期记忆 更正 ${noteId} 喜欢超简回答`, dm);
                    if (await live.recallSource.authority(recallInput, refs, new AbortController().signal) !== null) {
                        recallFindings.push('authority_not_invalidated_on_edit');
                    }
                }
            }
            await send('#长期记忆 关闭', dm);
            const offResult = parseMemoryRetrievalResultV2(await live.recallSource.recall({
                request: { createdAt: new Date(nowMs).toISOString(), sessionAddress: { botId: '10001' } },
                event: dm,
                queryText: '超简回答',
                messageEvidence: { currentRequestText: '超简回答' }
            }));
            if (offResult.status !== 'unavailable' || offResult.reason !== 'not_opted_in') {
                recallFindings.push('opt_out_recall_not_blocked');
            }
        }
        finally {
            await live.close();
        }
        checks.push(makeCheck('unified_commands', cmdFindings));
        checks.push(makeCheck('recall_projection_authority', recallFindings));
        // 4. Retired dual-store surface stays absent
        const surfaceFindings = [];
        const overrides = options.presentOverrides ?? {};
        for (const rel of RETIRED_DUAL_STORE_PATHS) {
            let present = false;
            if (Object.hasOwn(overrides, rel)) {
                present = overrides[rel] === true;
            }
            else {
                try {
                    await access(path.join(root, rel));
                    present = true;
                }
                catch {
                    present = false;
                }
            }
            if (present)
                surfaceFindings.push(`${rel}:retired_path_present`);
        }
        checks.push(makeCheck('retired_surface_absent', surfaceFindings));
    }
    finally {
        await rm(tempDir, { recursive: true, force: true });
    }
    const findingCount = checks.reduce((sum, item) => sum + item.findings.length, 0);
    return Object.freeze({
        checks: Object.freeze(checks),
        findingCount,
        passed: findingCount === 0
    });
}
