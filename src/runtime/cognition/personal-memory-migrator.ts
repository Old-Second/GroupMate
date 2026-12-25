import { existsSync, renameSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type {
  CognitionStore,
  ExplicitNoteScope,
  MemoryPreferenceMode,
  MemoryPreferenceScope
} from './cognition-store.js'

export const PERSONAL_MEMORY_V1_MIGRATION_META_KEY = 'personal_memory_v1_migrated_at'

export interface LegacyPersonalMemoryMigrationOptions {
  readonly legacyDbPath: string
  readonly groupPolicyDbPath?: string
  readonly extraLegacyPaths?: readonly string[]
  readonly store: CognitionStore
  readonly nowMs?: number
  readonly renameLegacyFiles?: boolean
}

export interface LegacyPersonalMemoryMigrationResult {
  readonly skippedAlreadyMigrated: boolean
  readonly legacyDbMissing: boolean
  readonly migratedNotes: number
  readonly skippedTombstoned: number
  readonly skippedExpired: number
  readonly skippedInvalid: number
  readonly migratedPolicies: number
  readonly renamedBackupPath: string | null
}

interface ParsedNamespaceScope {
  readonly scopeKind: ExplicitNoteScope
  readonly groupId: string
  readonly userId: string
  readonly preferenceScopeKind: MemoryPreferenceScope
  readonly preferenceScopeId: string
}

function parseNamespaceWire (raw: string): ParsedNamespaceScope | null {
  try {
    const parsed = JSON.parse(raw) as {
      scope?: { kind?: unknown; subjectUserId?: unknown; groupId?: unknown }
    }
    const scope = parsed?.scope
    if (scope === null || typeof scope !== 'object') return null
    if (scope.kind === 'personal' && typeof scope.subjectUserId === 'string' && /^\d{1,32}$/.test(scope.subjectUserId)) {
      return {
        scopeKind: 'personal',
        groupId: '',
        userId: scope.subjectUserId,
        preferenceScopeKind: 'personal',
        preferenceScopeId: scope.subjectUserId
      }
    }
    if (scope.kind === 'group' && typeof scope.groupId === 'string' && /^\d{1,32}$/.test(scope.groupId)) {
      return {
        scopeKind: 'group',
        groupId: scope.groupId,
        userId: '',
        preferenceScopeKind: 'group',
        preferenceScopeId: scope.groupId
      }
    }
    return null
  } catch {
    return null
  }
}

function parseRevisionWire (raw: string): {
  readonly text: string
  readonly category: string
  readonly createdAtMs: number | null
  readonly expiresAtMs: number | null
} | null {
  try {
    const parsed = JSON.parse(raw) as {
      record?: {
        text?: unknown
        kind?: unknown
        createdAt?: unknown
        validUntil?: unknown
      }
    }
    const rec = parsed?.record
    if (rec === null || typeof rec !== 'object') return null
    if (typeof rec.text !== 'string' || rec.text.trim() === '') return null
    const createdAtMs = typeof rec.createdAt === 'string' && Number.isFinite(Date.parse(rec.createdAt))
      ? Date.parse(rec.createdAt)
      : null
    const expiresAtMs = typeof rec.validUntil === 'string' && Number.isFinite(Date.parse(rec.validUntil))
      ? Date.parse(rec.validUntil)
      : null
    return {
      text: rec.text.trim(),
      category: typeof rec.kind === 'string' ? rec.kind.slice(0, 64) : '',
      createdAtMs,
      expiresAtMs
    }
  } catch {
    return null
  }
}

function renameWithSidecars (basePath: string, backupPath: string): void {
  renameSync(basePath, backupPath)
  for (const suffix of ['-wal', '-shm']) {
    const src = `${basePath}${suffix}`
    if (existsSync(src)) {
      renameSync(src, `${backupPath}${suffix}`)
    }
  }
}

function backupSuffix (nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/[-:.]/g, '').replace('Z', 'Z')
}

export function migrateLegacyPersonalMemoryToCognition (
  options: LegacyPersonalMemoryMigrationOptions
): LegacyPersonalMemoryMigrationResult {
  const nowMs = options.nowMs ?? Date.now()
  if (options.store.getMeta(PERSONAL_MEMORY_V1_MIGRATION_META_KEY) !== null) {
    return Object.freeze({
      skippedAlreadyMigrated: true,
      legacyDbMissing: false,
      migratedNotes: 0,
      skippedTombstoned: 0,
      skippedExpired: 0,
      skippedInvalid: 0,
      migratedPolicies: 0,
      renamedBackupPath: null
    })
  }
  const hasLegacyDb = existsSync(options.legacyDbPath)
  const hasGroupPolicyDb = options.groupPolicyDbPath !== undefined && existsSync(options.groupPolicyDbPath)
  if (!hasLegacyDb && !hasGroupPolicyDb) {
    return Object.freeze({
      skippedAlreadyMigrated: false,
      legacyDbMissing: true,
      migratedNotes: 0,
      skippedTombstoned: 0,
      skippedExpired: 0,
      skippedInvalid: 0,
      migratedPolicies: 0,
      renamedBackupPath: null
    })
  }

  let migratedNotes = 0
  let skippedTombstoned = 0
  let skippedExpired = 0
  let skippedInvalid = 0
  let migratedPolicies = 0

  const legacyDb = hasLegacyDb ? new DatabaseSync(options.legacyDbPath, { readOnly: true }) : null
  const groupPolicyDb = hasGroupPolicyDb
    ? new DatabaseSync(options.groupPolicyDbPath!, { readOnly: true })
    : null

  try {
    options.store.runInTransaction(() => {
      if (legacyDb !== null) {
        const namespaces = new Map<string, ParsedNamespaceScope>()
        const nsRows = legacyDb.prepare(
          'SELECT namespace_ref, namespace_wire FROM namespaces'
        ).all() as Array<{ namespace_ref: string; namespace_wire: string }>
        for (const row of nsRows) {
          const parsed = parseNamespaceWire(row.namespace_wire)
          if (parsed !== null) namespaces.set(row.namespace_ref, parsed)
        }

        const deletedNamespaces = new Set<string>()
        const deletedMemories = new Set<string>()
        const tombstoneRows = legacyDb.prepare(
          'SELECT namespace_ref, namespace_generation, memory_id, deletion_kind FROM tombstones'
        ).all() as Array<{
          namespace_ref: string
          namespace_generation: number
          memory_id: string | null
          deletion_kind: string
        }>
        for (const row of tombstoneRows) {
          if (row.deletion_kind === 'namespace_deleted') {
            deletedNamespaces.add(`${row.namespace_ref}:${row.namespace_generation}`)
          } else if (row.deletion_kind === 'memory_forgotten' && row.memory_id !== null) {
            deletedMemories.add(`${row.namespace_ref}:${row.namespace_generation}:${row.memory_id}`)
          }
        }

        const headRows = legacyDb.prepare(`
          SELECT h.namespace_ref, h.namespace_generation, h.memory_id,
                 h.updated_at_ms, h.valid_until_ms, p.revision_wire
          FROM heads h
          JOIN namespaces n
            ON n.namespace_ref = h.namespace_ref
           AND n.namespace_generation = h.namespace_generation
          JOIN revision_payloads p
            ON p.namespace_ref = h.namespace_ref
           AND p.namespace_generation = h.namespace_generation
           AND p.memory_id = h.memory_id
           AND p.revision = h.current_revision
          ORDER BY h.updated_at_ms ASC, h.memory_id ASC
        `).all() as Array<{
          namespace_ref: string
          namespace_generation: number
          memory_id: string
          updated_at_ms: number
          valid_until_ms: number
          revision_wire: string
        }>
        for (const row of headRows) {
          const nsKey = `${row.namespace_ref}:${row.namespace_generation}`
          const memKey = `${nsKey}:${row.memory_id}`
          if (deletedNamespaces.has(nsKey) || deletedMemories.has(memKey)) {
            skippedTombstoned += 1
            continue
          }
          if (row.valid_until_ms <= nowMs) {
            skippedExpired += 1
            continue
          }
          const ns = namespaces.get(row.namespace_ref)
          const parsedRev = parseRevisionWire(row.revision_wire)
          if (ns === undefined || parsedRev === null) {
            skippedInvalid += 1
            continue
          }
          const inserted = options.store.importLegacyNote({
            scopeKind: ns.scopeKind,
            groupId: ns.groupId,
            userId: ns.userId,
            content: parsedRev.text,
            category: parsedRev.category,
            source: 'legacy_pmv1',
            createdAtMs: parsedRev.createdAtMs ?? row.updated_at_ms,
            updatedAtMs: row.updated_at_ms,
            expiresAtMs: parsedRev.expiresAtMs ?? row.valid_until_ms,
            legacyKey: `pmv1:${memKey}`
          })
          if (inserted) migratedNotes += 1
        }

        const policyRows = legacyDb.prepare(
          'SELECT namespace_ref, state, candidate_mode, updated_at_ms FROM personal_memory_policies'
        ).all() as Array<{
          namespace_ref: string
          state: string
          candidate_mode: string
          updated_at_ms: number
        }>
        for (const row of policyRows) {
          const ns = namespaces.get(row.namespace_ref)
          if (ns === undefined) continue
          const enabled = row.state === 'opted_in'
          const mode: MemoryPreferenceMode = !enabled
            ? 'off'
            : row.candidate_mode === 'off'
              ? 'manual_only'
              : 'auto'
          options.store.setMemoryPreference({
            scopeKind: ns.preferenceScopeKind,
            scopeId: ns.preferenceScopeId,
            enabled,
            mode,
            updatedAtMs: row.updated_at_ms
          })
          migratedPolicies += 1
        }
      }

      if (groupPolicyDb !== null) {
        const gpRows = groupPolicyDb.prepare(
          'SELECT group_id, feature, state, updated_at_ms FROM group_memory_policies'
        ).all() as Array<{
          group_id: string
          feature: string
          state: string
          updated_at_ms: number
        }>
        for (const row of gpRows) {
          if (row.feature !== 'group_memory' && row.feature !== 'group_culture') continue
          const enabled = row.state === 'enabled'
          const mode: MemoryPreferenceMode = enabled ? 'auto' : 'off'
          options.store.setMemoryPreference({
            scopeKind: row.feature === 'group_culture' ? 'group_culture' : 'group',
            scopeId: row.group_id,
            enabled,
            mode,
            updatedAtMs: row.updated_at_ms
          })
          migratedPolicies += 1
        }
      }

      options.store.setMeta(PERSONAL_MEMORY_V1_MIGRATION_META_KEY, new Date(nowMs).toISOString(), nowMs)
    })
  } finally {
    try { legacyDb?.close() } catch { /* ignore read-only close error */ }
    try { groupPolicyDb?.close() } catch { /* ignore read-only close error */ }
  }

  let renamedBackupPath: string | null = null
  if (options.renameLegacyFiles === true) {
    const stamp = backupSuffix(nowMs)
    if (hasLegacyDb) {
      const target = `${options.legacyDbPath}.migrated-${stamp}.bak`
      renameWithSidecars(options.legacyDbPath, target)
      renamedBackupPath = target
    }
    if (hasGroupPolicyDb && options.groupPolicyDbPath !== undefined) {
      const target = `${options.groupPolicyDbPath}.migrated-${stamp}.bak`
      renameWithSidecars(options.groupPolicyDbPath, target)
    }
    if (options.extraLegacyPaths !== undefined) {
      for (const extraPath of options.extraLegacyPaths) {
        if (existsSync(extraPath)) {
          const target = `${extraPath}.migrated-${stamp}.bak`
          renameWithSidecars(extraPath, target)
        }
      }
    }
  }

  return Object.freeze({
    skippedAlreadyMigrated: false,
    legacyDbMissing: false,
    migratedNotes,
    skippedTombstoned,
    skippedExpired,
    skippedInvalid,
    migratedPolicies,
    renamedBackupPath
  })
}
