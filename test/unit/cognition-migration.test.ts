import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { CognitionStore } from '../../src/runtime/cognition/cognition-store.js'
import {
  migrateLegacyPersonalMemoryToCognition,
  PERSONAL_MEMORY_V1_MIGRATION_META_KEY
} from '../../src/runtime/cognition/personal-memory-migrator.js'
import {
  createUnifiedMemoryCommandPort,
  RETIRED_MEMORY_REVIEW_NOTICE
} from '../../src/runtime/cognition/unified-memory-command.js'

const sha = (v: string): string => createHash('sha256').update(v).digest('hex')

function createLegacyDb (filePath: string): void {
  const db = new DatabaseSync(filePath)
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
  `)

  const nowMs = Date.parse('2026-12-25T00:00:00.000Z')
  const futureMs = nowMs + 30 * 86_400_000
  const pastMs = nowMs - 86_400_000

  const personalWire = JSON.stringify({
    schemaVersion: 1,
    botInstanceId: 'gm',
    adapter: 'qq',
    accountId: '10001',
    scope: { kind: 'personal', subjectUserId: '20001' }
  })
  const optedOutWire = JSON.stringify({
    schemaVersion: 1,
    botInstanceId: 'gm',
    adapter: 'qq',
    accountId: '10001',
    scope: { kind: 'personal', subjectUserId: '20002' }
  })
  const nsActive = sha('ns-active')
  const nsOptOut = sha('ns-optout')
  const insNs = db.prepare('INSERT INTO namespaces VALUES (?, ?, ?, 1, ?, ?)')
  insNs.run(nsActive, personalWire, Buffer.byteLength(personalWire), nowMs, nowMs)
  insNs.run(nsOptOut, optedOutWire, Buffer.byteLength(optedOutWire), nowMs, nowMs)

  const addHead = (nsRef: string, memoryId: string, text: string, validUntilMs: number, kind = 'preference'): void => {
    const revWire = JSON.stringify({
      record: {
        kind,
        text,
        createdAt: new Date(nowMs - 3600_000).toISOString(),
        validUntil: new Date(validUntilMs).toISOString()
      }
    })
    db.prepare('INSERT INTO revisions VALUES (?, 1, ?, 1, ?, ?, NULL, ?, ?)')
      .run(nsRef, memoryId, 'created', sha(memoryId), nowMs, Buffer.byteLength(revWire))
    db.prepare('INSERT INTO revision_payloads VALUES (?, 1, ?, 1, ?)')
      .run(nsRef, memoryId, revWire)
    db.prepare('INSERT INTO heads VALUES (?, 1, ?, 1, ?, ?, ?, ?, ?, ?)')
      .run(nsRef, memoryId, sha(memoryId), sha(text), sha(`c:${memoryId}`), nowMs, validUntilMs, validUntilMs)
  }

  addHead(nsActive, 'memory:live', '喜欢喝冰美式', futureMs)
  addHead(nsActive, 'memory:forgotten', '已遗忘条目', futureMs)
  addHead(nsActive, 'memory:expired', '已过期条目', pastMs)

  db.prepare('INSERT INTO tombstones VALUES (?, 1, ?, ?, 1, ?, ?, ?, ?, ?, ?)')
    .run(nsActive, 'tomb-1', 'memory:forgotten', 'memory_forgotten', nowMs, futureMs, sha('r1'), '{}', 2)

  const insPol = db.prepare('INSERT INTO personal_memory_policies VALUES (?, 1, ?, ?, 1, ?, ?, ?, ?, ?, ?)')
  insPol.run(nsActive, 'opted_in', 'off', sha('a'), sha('s'), sha('p1'), '{}', 2, nowMs)
  insPol.run(nsOptOut, 'opted_out', 'off', sha('a'), sha('s'), sha('p2'), '{}', 2, nowMs)
  db.close()
}

test('migrator transfers active notes, skips tombstoned/expired rows, preserves opt-outs, and renames backup idempotently', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gm-cognition-mig-'))
  try {
    const legacyPath = path.join(dir, 'personal-memory.sqlite')
    const cognitionPath = path.join(dir, 'cognition.sqlite')
    const groupPolicyPath = path.join(dir, 'group-memory-policy.sqlite')
    const lexicalPath = path.join(dir, 'personal-memory-lexical.sqlite')
    const extractionPath = path.join(dir, 'personal-memory-extraction.sqlite')
    const nowMs = Date.parse('2026-12-25T00:00:00.000Z')
    createLegacyDb(legacyPath)
    new DatabaseSync(lexicalPath).close()
    new DatabaseSync(extractionPath).close()

    // Insert a stale-generation head (generation 1) after bumping namespaces to generation 2
    const bumpDb = new DatabaseSync(legacyPath)
    const staleNs = sha('ns-stale')
    const staleWire = JSON.stringify({
      schemaVersion: 1,
      botInstanceId: 'gm',
      adapter: 'qq',
      accountId: '10001',
      scope: { kind: 'personal', subjectUserId: '20003' }
    })
    const staleRevWire = JSON.stringify({
      record: { kind: 'preference', text: '旧代次不应迁移', createdAt: new Date(nowMs).toISOString(), validUntil: new Date(nowMs + 86_400_000).toISOString() }
    })
    bumpDb.prepare('INSERT INTO namespaces VALUES (?, ?, ?, 2, ?, ?)').run(staleNs, staleWire, Buffer.byteLength(staleWire), nowMs, nowMs)
    bumpDb.prepare('INSERT INTO revisions VALUES (?, 1, ?, 1, ?, ?, NULL, ?, ?)').run(staleNs, 'memory:stale', 'created', sha('stale'), nowMs, Buffer.byteLength(staleRevWire))
    bumpDb.prepare('INSERT INTO revision_payloads VALUES (?, 1, ?, 1, ?)').run(staleNs, 'memory:stale', staleRevWire)
    bumpDb.prepare('INSERT INTO heads VALUES (?, 1, ?, 1, ?, ?, ?, ?, ?, ?)').run(staleNs, 'memory:stale', sha('stale'), sha('stale-t'), sha('c:stale'), nowMs, nowMs + 86_400_000, nowMs + 86_400_000)
    bumpDb.close()

    const gpDb = new DatabaseSync(groupPolicyPath)
    gpDb.exec(`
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
    `)
    gpDb.prepare('INSERT INTO group_memory_policies VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
      .run('gm', '10001', '30001', 'group_culture', 'disabled', sha('admin'), nowMs)
    gpDb.close()

    const store = new CognitionStore(cognitionPath)
    const first = migrateLegacyPersonalMemoryToCognition({
      legacyDbPath: legacyPath,
      groupPolicyDbPath: groupPolicyPath,
      extraLegacyPaths: [lexicalPath, extractionPath],
      store,
      nowMs,
      renameLegacyFiles: true
    })
    assert.equal(first.skippedAlreadyMigrated, false)
    assert.equal(first.migratedNotes, 1)
    assert.equal(first.skippedTombstoned, 1)
    assert.equal(first.skippedExpired, 1)
    assert.equal(first.migratedPolicies, 3)
    assert.ok(first.renamedBackupPath && existsSync(first.renamedBackupPath))
    assert.equal(existsSync(legacyPath), false)
    assert.equal(existsSync(lexicalPath), false)
    assert.equal(existsSync(extractionPath), false)
    assert.equal(store.listExplicitNotes({ scopeKind: 'personal', groupId: '', userId: '20003', nowMs }).length, 0)
    assert.ok(store.getMeta(PERSONAL_MEMORY_V1_MIGRATION_META_KEY))

    const notes = store.listExplicitNotes({ scopeKind: 'personal', groupId: '', userId: '20001', nowMs })
    assert.equal(notes.length, 1)
    assert.equal(notes[0]?.content, '喜欢喝冰美式')
    assert.equal(notes[0]?.category, 'preference')

    assert.deepEqual(
      { enabled: store.getMemoryPreference('personal', '20001')?.enabled, mode: store.getMemoryPreference('personal', '20001')?.mode },
      { enabled: true, mode: 'manual_only' }
    )
    assert.deepEqual(
      { enabled: store.getMemoryPreference('personal', '20002')?.enabled, mode: store.getMemoryPreference('personal', '20002')?.mode },
      { enabled: false, mode: 'off' }
    )
    assert.deepEqual(
      { enabled: store.getMemoryPreference('group_culture', '30001')?.enabled, mode: store.getMemoryPreference('group_culture', '30001')?.mode },
      { enabled: false, mode: 'off' }
    )

    const second = migrateLegacyPersonalMemoryToCognition({
      legacyDbPath: legacyPath,
      store,
      nowMs
    })
    assert.equal(second.skippedAlreadyMigrated, true)
    assert.equal(second.migratedNotes, 0)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CognitionStore supports explicit note update, renew, expiry filtering, and scoped FTS sync', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gm-cognition-store-'))
  try {
    const store = new CognitionStore(path.join(dir, 'cognition.sqlite'))
    const nowMs = Date.parse('2026-12-25T00:00:00.000Z')
    const saved = store.saveExplicitNote({
      scopeKind: 'personal',
      groupId: '',
      userId: '20001',
      content: '每周三打羽毛球',
      maxNotes: 20,
      nowMs
    })
    const updated = store.updateExplicitNoteContent({
      id: saved.record.id,
      scopeKind: 'personal',
      groupId: '',
      userId: '20001',
      content: '每周五去游泳',
      nowMs: nowMs + 1000
    })
    assert.equal(updated?.content, '每周五去游泳')
    assert.equal(store.searchExplicitNotes({
      scopeKind: 'personal', groupId: '', userId: '20001', query: '游泳', limit: 5, nowMs: nowMs + 1000
    })[0]?.content, '每周五去游泳')

    store.renewExplicitNote({
      id: saved.record.id,
      scopeKind: 'personal',
      groupId: '',
      userId: '20001',
      expiresAtMs: nowMs + 5_000,
      nowMs: nowMs + 2_000
    })
    assert.equal(store.listExplicitNotes({
      scopeKind: 'personal', groupId: '', userId: '20001', nowMs: nowMs + 6_000
    }).length, 0)
    assert.equal(store.clearExplicitNotesByScope('personal', '', '20001'), 1)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unified memory command preserves CRUD/export/opt-out and retires manual candidate approval commands', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gm-unified-cmd-'))
  try {
    const store = new CognitionStore(path.join(dir, 'cognition.sqlite'))
    const nowMs = Date.parse('2026-12-25T00:00:00.000Z')
    const port = createUnifiedMemoryCommandPort({
      store,
      now: () => nowMs,
      getMasterIds: async () => ['90001']
    })
    const replies: string[] = []
    let exportedJson = ''
    const send = async (text: string, event: Record<string, unknown>): Promise<string> => {
      replies.length = 0
      await port.handle({
        event,
        text,
        replyText: async msg => { replies.push(msg) },
        sendPrivateFile: async filePath => { exportedJson = readFileSync(filePath, 'utf8') }
      })
      return replies.join('\n')
    }

    assert.equal(await send('#群记忆 候选', { isGroup: true, group_id: '30001', user_id: '20001', sender: { role: 'admin' } }), RETIRED_MEMORY_REVIEW_NOTICE)
    assert.equal(await send('#群记忆 通过 1', { isGroup: true, group_id: '30001', user_id: '20001', sender: { role: 'admin' } }), RETIRED_MEMORY_REVIEW_NOTICE)
    assert.equal(await send('#群文化 提议 梗说明 测试梗', { isGroup: true, group_id: '30001', user_id: '20001', sender: { role: 'member' } }), RETIRED_MEMORY_REVIEW_NOTICE)
    assert.equal(await send('#群文化 拒绝 全部', { isGroup: true, group_id: '30001', user_id: '20001', sender: { role: 'admin' } }), RETIRED_MEMORY_REVIEW_NOTICE)

    assert.match(await send('#长期记忆 记住 不吃香菜', { isGroup: false, user_id: '20001' }), /#1/)
    assert.match(await send('#长期记忆 更正 1 不吃香菜和折耳根', { isGroup: false, user_id: '20001' }), /已更正/)
    assert.match(await send('#长期记忆 续期 1 90', { isGroup: false, user_id: '20001' }), /已续期/)
    assert.match(await send('#长期记忆 导出', { isGroup: true, group_id: '30001', user_id: '20001' }), /私聊/)
    assert.match(await send('#长期记忆 导出', { isGroup: false, user_id: '20001' }), /私发导出文件/)
    assert.match(exportedJson, /折耳根/)
    assert.match(await send('#长期记忆 关闭', { isGroup: false, user_id: '20001' }), /已关闭/)
    assert.equal(store.getMemoryPreference('personal', '20001')?.enabled, false)
    assert.match(await send('#群记忆 记住 规则 本群禁广告', { isGroup: true, group_id: '30001', user_id: '20001', sender: { role: 'member' } }), /只有当前群管理员/)
    assert.match(await send('#群记忆 记住 规则 本群禁广告', { isGroup: true, group_id: '30001', user_id: '20001', sender: { role: 'admin' } }), /已保存群记忆/)
    assert.match(await send('#群记忆 删除全部 确认', { isGroup: true, group_id: '30001', user_id: '20001', sender: { role: 'admin' } }), /只有当前群主/)
    assert.match(await send('#群记忆 删除全部 确认', { isGroup: true, group_id: '30001', user_id: '90001', sender: { role: 'member' } }), /已全部清空/)
    assert.match(await send('#长期记忆 删除全部 确认', { isGroup: false, user_id: '20001' }), /已全部删除/)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
