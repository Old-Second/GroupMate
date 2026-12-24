import { MemoryActivity, noteMemoryActivity, recallOutcome } from './observability/memory-activity.js';
import { canonicalMemoryAuthorityStamp, validateCanonicalMemoryDependencies } from './CanonicalMemoryBoundary.js';
import { parseContextDependencyProof } from '../agent/context/ContextDependency.js';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { decodeCanonicalMemoryRevisionV1 } from '../agent/memory/memory-canonical-wire.js';
import { createLexicalMemoryRetrieverV2 } from '../agent/memory/memory-lexical-retriever.js';
import { createMemoryControlRepositoryPortV1 } from '../agent/memory/memory-control-repository.js';
import { consumeMemoryExportDeliveryHandleV1, createMemoryExportPortV1, MEMORY_EXPORT_MAX_CHUNK_BYTES_V1, MEMORY_EXPORT_MAX_WIRE_BYTES_V1 } from '../agent/memory/memory-export-port.js';
import { createMemoryLifecyclePortV1 } from '../agent/memory/memory-lifecycle-port.js';
import { createPersonalMemoryEnrollmentPortV1 } from '../agent/memory/personal-memory-enrollment.js';
import { createPersonalMemoryLifecycleFacadeV1 } from '../agent/memory/personal-memory-lifecycle-facade.js';
import { createPersonalMemoryRecallSourceV1 } from '../agent/memory/personal-memory-recall.js';
import { openSqliteMemoryDatabaseV3 } from '../agent/memory/sqlite-memory-database.js';
import { openSqliteMemoryLexicalDatabaseV1, MEMORY_LEXICAL_SQLITE_SCHEMA_FINGERPRINT_V1 } from '../agent/memory/sqlite-memory-lexical-database.js';
import { createSqliteMemoryLexicalIndexV1, MEMORY_LEXICAL_PROJECTION_BATCH_RECORDS_V1 } from '../agent/memory/sqlite-memory-lexical-index.js';
import { createSqliteMemoryControlRepositoryV1 } from '../agent/memory/sqlite-memory-control-repository.js';
import { createSqliteMemoryExportAdapterV1 } from '../agent/memory/sqlite-memory-export.js';
import { createSqliteMemoryLifecycleAdapterV1 } from '../agent/memory/sqlite-memory-lifecycle.js';
import { createSqlitePersonalMemoryEnrollmentAdapterV1 } from '../agent/memory/sqlite-personal-memory-enrollment.js';
import { createSqliteMemoryCanonicalRehydratorV1 } from '../agent/memory/sqlite-memory-canonical-rehydrator.js';
import { bindYunzaiPersonalMemoryRecallSourceV1, createYunzaiSceneParticipantDirectoryV1 } from './yunzai-scene-participant-directory.js';
import { createYunzaiPersonalMemoryControllerV1 } from './yunzai-personal-memory-controller.js';
import { createSqlitePersonalMemoryDeletionCleanupV1 } from '../agent/memory/sqlite-personal-memory-deletion.js';
import { createProductionShadowMemoryV1 } from './ProductionShadowMemory.js';
import { createGroupMemoryV1 } from './GroupMemory.js';
import { createGroupMemoryLearningV1 } from './GroupMemoryLearning.js';
import { sendYunzaiGroupMessage } from './yunzai-bot-registry.js';
import { openGroupMemoryPolicyStoreV1 } from './GroupMemoryPolicy.js';
import { parseMemoryRetrievalResultV2 } from '../agent/memory/memory-retrieval.js';
import { createProductionMemoryRetentionV1 } from './ProductionMemoryRetention.js';
import { memoryNamespaceRefV1, parseMemoryNamespaceV1 } from '../agent/memory/memory-namespace.js';
import { isGroupAllowedForAiFeature } from './ai-feature-whitelist.js';
import { CognitionStore } from './cognition/cognition-store.js';
import { CognitionService, fetchPaginatedGroupHistory } from './cognition/cognition-service.js';
import { currentGroupMember } from './CurrentGroupMember.js';
const CANONICAL_FILE = 'personal-memory.sqlite';
const LEXICAL_FILE = 'personal-memory-lexical.sqlite';
const GROUP_POLICY_FILE = 'group-memory-policy.sqlite';
const EXPORT_DIRECTORY = 'exports';
const EXPORT_DELIVERY_DIRECTORY = 'export-delivery';
const MAX_RECALL_ITEMS = 12;
const MAX_RECALL_TOKENS = 2_400;
const MAX_RECALL_TIMEOUT_MS = 500;
const DEFAULT_RECALL_ITEMS = 6;
const DEFAULT_RECALL_TOKENS = 1_200;
const DEFAULT_RECALL_TIMEOUT_MS = 150;
function nowIso() {
    return new Date().toISOString();
}
function abortError() {
    return new DOMException('operation was aborted', 'AbortError');
}
function throwIfAborted(signal) {
    if (signal?.aborted === true)
        throw abortError();
}
function boundedInteger(source, fallback, maximum) {
    try {
        const value = Reflect.apply(source, undefined, []);
        return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
            ? Math.min(value, maximum)
            : fallback;
    }
    catch {
        return fallback;
    }
}
function integerRow(value) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new TypeError('personal memory SQLite counter is invalid');
    }
    return value;
}
function stringRow(value) {
    if (typeof value !== 'string') {
        throw new TypeError('personal memory SQLite identity is invalid');
    }
    return value;
}
function fileBytes(location) {
    const size = statSync(location).size;
    if (!Number.isSafeInteger(size) || size < 0) {
        throw new TypeError('personal memory SQLite file size is invalid');
    }
    return size;
}
function sourceLastSequence(database) {
    const row = database.prepare(`
    SELECT coalesce(max(sequence), 0) AS sequence
    FROM memory_derivative_jobs
  `).get();
    return integerRow(row?.sequence);
}
function beginCanonicalProjection(database, updatedAt) {
    database.exec('BEGIN IMMEDIATE');
    try {
        const row = database.prepare(`
      SELECT projection_generation
      FROM memory_derivative_projectors
      WHERE projector_kind = 'lexical'
    `).get();
        const projectionGeneration = integerRow(row?.projection_generation) + 1;
        const lastSequence = sourceLastSequence(database);
        const changed = database.prepare(`
      UPDATE memory_derivative_projectors
      SET status = 'rebuilding', projection_generation = ?, index_fingerprint = ?,
        rebuild_after_sequence = ?, scan_namespace_ref = NULL, scan_memory_id = NULL,
        updated_at_ms = ?
      WHERE projector_kind = 'lexical'
    `).run(projectionGeneration, MEMORY_LEXICAL_SQLITE_SCHEMA_FINGERPRINT_V1, lastSequence, Date.parse(updatedAt)).changes;
        if (changed !== 1)
            throw new TypeError('personal memory projector state is unavailable');
        database.exec('COMMIT');
        return Object.freeze({ projectionGeneration, sourceLastSequence: lastSequence });
    }
    catch (error) {
        try {
            database.exec('ROLLBACK');
        }
        catch { }
        throw error;
    }
}
function completeCanonicalProjection(database, projectionGeneration, lastSequence, updatedAt) {
    database.exec('BEGIN IMMEDIATE');
    try {
        const changed = database.prepare(`
      UPDATE memory_derivative_projectors
      SET status = 'ready', last_applied_sequence = ?, rebuild_after_sequence = ?,
        scan_namespace_ref = NULL, scan_memory_id = NULL, updated_at_ms = ?
      WHERE projector_kind = 'lexical' AND status = 'rebuilding'
        AND projection_generation = ? AND index_fingerprint = ?
    `).run(lastSequence, lastSequence, Date.parse(updatedAt), projectionGeneration, MEMORY_LEXICAL_SQLITE_SCHEMA_FINGERPRINT_V1).changes;
        if (changed !== 1)
            throw new TypeError('personal memory projector state is unavailable');
        database.prepare('DELETE FROM memory_derivative_jobs WHERE sequence <= ?').run(lastSequence);
        database.exec('COMMIT');
    }
    catch (error) {
        try {
            database.exec('ROLLBACK');
        }
        catch { }
        throw error;
    }
}
function projectionRows(database, cursor) {
    const predicate = cursor === null
        ? ''
        : `AND (h.namespace_ref > ? OR
      (h.namespace_ref = ? AND h.memory_id > ?))`;
    const statement = database.prepare(`
    SELECT h.namespace_ref, h.namespace_generation, h.memory_id,
      h.current_revision, h.current_revision_hash, h.content_hash,
      p.revision_wire
    FROM heads AS h
    JOIN namespaces AS n
      ON n.namespace_ref = h.namespace_ref
     AND n.namespace_generation = h.namespace_generation
    JOIN revision_payloads AS p
      ON p.namespace_ref = h.namespace_ref
     AND p.namespace_generation = h.namespace_generation
     AND p.memory_id = h.memory_id
     AND p.revision = h.current_revision
    WHERE 1 = 1 ${predicate}
    ORDER BY h.namespace_ref ASC, h.memory_id ASC
    LIMIT ${MEMORY_LEXICAL_PROJECTION_BATCH_RECORDS_V1}
  `);
    return cursor === null
        ? statement.all()
        : statement.all(cursor.namespaceRef, cursor.namespaceRef, cursor.memoryId);
}
function parseProjectionRow(row) {
    const wire = stringRow(row.revision_wire);
    const revision = decodeCanonicalMemoryRevisionV1(wire);
    const record = revision.record;
    const namespaceRef = stringRow(row.namespace_ref);
    const namespaceGeneration = integerRow(row.namespace_generation);
    const memoryId = stringRow(row.memory_id);
    const memoryRevision = integerRow(row.current_revision);
    const revisionHash = stringRow(row.current_revision_hash);
    const contentHash = stringRow(row.content_hash);
    if (record.namespaceRef !== namespaceRef ||
        record.namespaceGeneration !== namespaceGeneration ||
        record.memoryId !== memoryId || record.revision !== memoryRevision ||
        record.contentHash !== contentHash || revision.revisionHash !== revisionHash) {
        throw new TypeError('personal memory canonical projection row is invalid');
    }
    return Object.freeze({ record, revisionHash });
}
function lastCursor(rows) {
    const row = rows.at(-1);
    if (row === undefined)
        throw new TypeError('personal memory projection cursor is unavailable');
    return Object.freeze({
        namespaceRef: stringRow(row.namespace_ref),
        memoryId: stringRow(row.memory_id)
    });
}
function createLexicalProjector(options) {
    let active = null;
    let rerunRequested = false;
    const rebuild = async (signal) => {
        if (active !== null) {
            rerunRequested = true;
            return await active;
        }
        active = (async () => {
            let projected = 0;
            do {
                rerunRequested = false;
                throwIfAborted(signal);
                const startedAt = options.now();
                const state = beginCanonicalProjection(options.canonical, startedAt);
                options.lexical.beginProjection({
                    projectionGeneration: state.projectionGeneration,
                    sourceLastSequence: 0,
                    updatedAt: startedAt
                });
                let cursor = null;
                let currentProjected = 0;
                while (true) {
                    throwIfAborted(signal);
                    const rows = projectionRows(options.canonical, cursor);
                    if (rows.length === 0)
                        break;
                    const documents = rows.map(parseProjectionRow);
                    options.lexical.applyProjectionBatch({
                        projectionGeneration: state.projectionGeneration,
                        sourceLastSequence: state.sourceLastSequence,
                        updatedAt: options.now(),
                        documents
                    });
                    currentProjected += documents.length;
                    cursor = lastCursor(rows);
                    if (rows.length < MEMORY_LEXICAL_PROJECTION_BATCH_RECORDS_V1)
                        break;
                    await new Promise(resolve => setImmediate(resolve));
                }
                const completedAt = options.now();
                options.lexical.completeProjection({
                    projectionGeneration: state.projectionGeneration,
                    sourceLastSequence: state.sourceLastSequence,
                    updatedAt: completedAt
                });
                completeCanonicalProjection(options.canonical, state.projectionGeneration, state.sourceLastSequence, completedAt);
                projected = currentProjected;
            } while (rerunRequested);
            return projected;
        })().finally(() => { active = null; });
        return await active;
    };
    return Object.freeze({
        rebuild,
        waitForIdle: async () => { if (active !== null)
            await active; }
    });
}
function exactMaintenanceRequest(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('personal memory maintenance request is invalid');
    }
    const keys = Object.keys(value);
    if (keys.length !== 2 || !keys.includes('schemaVersion') || !keys.includes('action')) {
        throw new TypeError('personal memory maintenance request is invalid');
    }
    const input = value;
    if (input.schemaVersion !== 1 ||
        (input.action !== 'verify' && input.action !== 'rebuild_lexical')) {
        throw new TypeError('personal memory maintenance request is invalid');
    }
    return Object.freeze({ schemaVersion: 1, action: input.action });
}
function createOperationsPort(options) {
    const inspect = async (signal) => {
        throwIfAborted(signal);
        const canonical = options.canonical.prepare(`
      SELECT g.namespace_records, g.canonical_logical_bytes,
        (SELECT count(*)
         FROM heads AS h
         JOIN namespaces AS n
           ON n.namespace_ref = h.namespace_ref
          AND n.namespace_generation = h.namespace_generation
        ) AS active_memory_records
      FROM global_usage AS g WHERE g.singleton = 1
    `).get();
        const lexical = options.lexical.prepare(`
      SELECT status, indexed_records, indexed_logical_bytes
      FROM lexical_index_state WHERE singleton = 1
    `).get();
        const extraction = options.canonical.prepare(`
      SELECT queued_records, queued_logical_bytes
      FROM memory_derivative_usage WHERE singleton = 1
    `).get();
        const namespaces = integerRow(canonical?.namespace_records);
        const activeRecords = integerRow(canonical?.active_memory_records);
        const lexicalRecords = integerRow(lexical?.indexed_records);
        const lexicalStatus = lexical?.status === 'ready'
            ? (lexicalRecords === activeRecords ? 'ready' : 'lagging')
            : lexical?.status === 'rebuilding' ? 'rebuilding' : 'lagging';
        const pendingRecords = integerRow(extraction?.queued_records);
        return Object.freeze({
            schemaVersion: 1,
            status: lexicalStatus === 'ready' ? 'ready' : 'degraded',
            canonical: Object.freeze({
                namespaces,
                activeRecords,
                logicalBytes: integerRow(canonical?.canonical_logical_bytes),
                sqliteFileBytes: fileBytes(options.canonicalLocation)
            }),
            lexical: Object.freeze({
                status: lexicalStatus,
                records: lexicalRecords,
                logicalBytes: integerRow(lexical?.indexed_logical_bytes),
                sqliteFileBytes: fileBytes(options.lexicalLocation),
                lagRecords: Math.max(0, activeRecords - lexicalRecords)
            }),
            extraction: Object.freeze(options.shadow === undefined ? {
                status: pendingRecords === 0 ? 'idle' : 'paused',
                pendingRecords,
                deadLetterRecords: 0,
                logicalBytes: integerRow(extraction?.queued_logical_bytes)
            } : await options.shadow.inspect()),
            hotCache: Object.freeze({ status: 'disabled', records: 0, logicalBytes: 0 }),
            semantic: Object.freeze({
                embedding: 'disabled', vector: 'disabled', rerank: 'disabled'
            })
        });
    };
    return Object.freeze({
        inspect,
        async execute(value, signal) {
            const request = exactMaintenanceRequest(value);
            throwIfAborted(signal);
            const affectedRecords = request.action === 'rebuild_lexical'
                ? await options.projector.rebuild(signal)
                : 0;
            if (request.action === 'verify')
                await inspect(signal);
            return Object.freeze({
                schemaVersion: 1,
                status: 'completed',
                action: request.action,
                affectedRecords
            });
        }
    });
}
function createExportDeliveryRuntime(storageDirectory) {
    const directory = path.join(storageDirectory, EXPORT_DELIVERY_DIRECTORY);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const senders = new Map();
    let persistentDelivery = null;
    const removeQuietly = async (location) => {
        try {
            await unlink(location);
        }
        catch { }
    };
    const consumeArtifact = async (source, manifest) => {
        const sender = senders.get(manifest.exportId);
        if (sender === undefined)
            throw new TypeError('personal memory export sender is unavailable');
        const suffix = randomBytes(8).toString('hex');
        const partial = path.join(directory, `memory-export-${suffix}.part`);
        const complete = path.join(directory, `memory-export-${suffix}.jsonl`);
        const file = await open(partial, 'wx', 0o600);
        let closed = false;
        let bytes = 0;
        try {
            const sink = Object.freeze({
                maximumWireBytes: MEMORY_EXPORT_MAX_WIRE_BYTES_V1,
                maximumChunkBytes: MEMORY_EXPORT_MAX_CHUNK_BYTES_V1,
                write: async (chunk) => {
                    if (chunk.byteLength > MEMORY_EXPORT_MAX_CHUNK_BYTES_V1 ||
                        bytes + chunk.byteLength > MEMORY_EXPORT_MAX_WIRE_BYTES_V1) {
                        throw new TypeError('personal memory export exceeds delivery limits');
                    }
                    let offset = 0;
                    while (offset < chunk.byteLength) {
                        const written = await file.write(chunk, offset, chunk.byteLength - offset, null);
                        if (written.bytesWritten <= 0) {
                            throw new TypeError('personal memory export delivery write failed');
                        }
                        offset += written.bytesWritten;
                    }
                    bytes += chunk.byteLength;
                },
                commit: async () => undefined,
                abort: async () => undefined
            });
            await source.streamInto(sink);
            await file.sync();
            await file.close();
            closed = true;
            await rename(partial, complete);
            await sender(complete, `GroupMate Personal Memory ${new Date().toISOString().slice(0, 10)}.jsonl`);
        }
        finally {
            if (!closed) {
                try {
                    await file.close();
                }
                catch { }
            }
            await removeQuietly(partial);
            await removeQuietly(complete);
        }
    };
    const delivery = Object.freeze({
        async redeemAndSend(handle, sendFile) {
            const persistent = persistentDelivery;
            if (persistent === null)
                return 'unavailable';
            const consumed = consumeMemoryExportDeliveryHandleV1(handle);
            if (senders.has(consumed.exportId))
                return 'unavailable';
            senders.set(consumed.exportId, sendFile);
            try {
                const result = await persistent.redeemOnce(consumed);
                return result.status;
            }
            finally {
                senders.delete(consumed.exportId);
            }
        }
    });
    return Object.freeze({
        consumeArtifact,
        delivery,
        bind: (value) => {
            if (persistentDelivery !== null) {
                throw new TypeError('personal memory export delivery is already bound');
            }
            persistentDelivery = value;
        },
        close: () => { senders.clear(); }
    });
}
export async function createProductionPersonalMemoryRuntimeV1(options) {
    const memoryActivity = new MemoryActivity();
    mkdirSync(options.storageDirectory, { recursive: true, mode: 0o700 });
    const canonicalLocation = path.join(options.storageDirectory, CANONICAL_FILE);
    const lexicalLocation = path.join(options.storageDirectory, LEXICAL_FILE);
    let canonical = null;
    let lexical = null;
    let shadow;
    let retention;
    let groupPolicy = null;
    let groupLearning;
    let cognition;
    try {
        canonical = openSqliteMemoryDatabaseV3({
            location: canonicalLocation,
            now: nowIso,
            manifests: []
        });
        lexical = openSqliteMemoryLexicalDatabaseV1({
            location: lexicalLocation,
            now: nowIso
        });
        groupPolicy = openGroupMemoryPolicyStoreV1(path.join(options.storageDirectory, GROUP_POLICY_FILE));
        const lexicalIndex = createSqliteMemoryLexicalIndexV1({ database: lexical.database });
        const projector = createLexicalProjector({
            canonical: canonical.database,
            lexical: lexicalIndex,
            now: nowIso
        });
        const deletionCleanup = createSqlitePersonalMemoryDeletionCleanupV1({
            database: canonical.database, botInstanceId: options.botInstanceId,
            now: nowIso, rebuildLexical: async () => await projector.rebuild()
        });
        if (!deletionCleanup.hasPending() || !await deletionCleanup.resume())
            await projector.rebuild();
        retention = createProductionMemoryRetentionV1({ database: canonical.database,
            botInstanceId: options.botInstanceId, now: nowIso,
            rebuildLexical: async () => await projector.rebuild(), resumeDeletion: deletionCleanup.resume });
        await retention.run();
        const enrollmentAdapter = createSqlitePersonalMemoryEnrollmentAdapterV1({
            database: canonical.database,
            now: nowIso
        });
        const enrollment = createPersonalMemoryEnrollmentPortV1({
            now: nowIso,
            read: enrollmentAdapter.read,
            decide: enrollmentAdapter.decide
        });
        const lifecycleAdapter = createSqliteMemoryLifecycleAdapterV1({
            database: canonical.database,
            now: nowIso
        });
        const lifecycle = createMemoryLifecyclePortV1({
            now: nowIso,
            execute: lifecycleAdapter.execute
        });
        const controlAdapter = createSqliteMemoryControlRepositoryV1({
            database: canonical.database,
            now: nowIso
        });
        const control = createMemoryControlRepositoryPortV1({
            now: nowIso,
            execute: controlAdapter.execute
        });
        const exportDeliveryRuntime = createExportDeliveryRuntime(options.storageDirectory);
        const exportAdapter = createSqliteMemoryExportAdapterV1({
            database: canonical.database,
            now: nowIso,
            artifactDirectory: path.join(options.storageDirectory, EXPORT_DIRECTORY),
            leaseOwnerId: 'groupmate-production-memory-export',
            consumeArtifact: exportDeliveryRuntime.consumeArtifact
        });
        exportDeliveryRuntime.bind(exportAdapter.persistentDelivery);
        const exportPort = createMemoryExportPortV1({
            now: nowIso,
            execute: exportAdapter.execute,
            cleanupPartial: exportAdapter.cleanupPartial,
            finalizeGenerate: exportAdapter.finalizeGenerate
        });
        const facade = createPersonalMemoryLifecycleFacadeV1({
            enrollment,
            lifecycle,
            control,
            export: exportPort
        });
        const boundaryDatabase = canonical.database;
        const source = createPersonalMemoryRecallSourceV1({
            deploymentMode: options.deploymentMode,
            participants: createYunzaiSceneParticipantDirectoryV1(),
            validateDependencies: async (request, refs, signal) => await validateCanonicalMemoryDependencies(boundaryDatabase, request, refs, signal),
            enrollment,
            retriever: createLexicalMemoryRetrieverV2({
                index: lexicalIndex,
                canonical: createSqliteMemoryCanonicalRehydratorV1({
                    database: canonical.database,
                    now: nowIso
                }),
                now: nowIso
            }),
            timeoutMs: boundedInteger(options.recallTimeoutMs, DEFAULT_RECALL_TIMEOUT_MS, MAX_RECALL_TIMEOUT_MS),
            limits: Object.freeze({
                maxCandidates: boundedInteger(options.recallMaxItems, DEFAULT_RECALL_ITEMS, MAX_RECALL_ITEMS),
                maxTokens: boundedInteger(options.recallMaxTokens, DEFAULT_RECALL_TOKENS, MAX_RECALL_TOKENS),
                maxBytes: 32 * 1_024
            })
        });
        const recallSource = bindYunzaiPersonalMemoryRecallSourceV1({
            botInstanceId: options.botInstanceId,
            source
        });
        shadow = options.candidateModel === undefined ? undefined : createProductionShadowMemoryV1({
            activity: memoryActivity.record,
            database: canonical.database,
            queueLocation: path.join(options.storageDirectory, 'personal-memory-extraction.sqlite'),
            botInstanceId: options.botInstanceId, mode: options.deploymentMode,
            enrollment, lifecycle, model: options.candidateModel, now: nowIso,
            onApproved: async () => { await projector.rebuild(); },
            ...(options.candidateBot === undefined ? {} : { bot: options.candidateBot }),
            ...(options.candidateAdmission === undefined ? {} : { onAdmission: options.candidateAdmission }),
            ...(options.derivedIndexFailure === undefined ? {} : { onDerivedIndexFailure: options.derivedIndexFailure })
        });
        await shadow?.resume();
        const operations = createOperationsPort({
            canonical: canonical.database,
            canonicalLocation,
            lexical: lexical.database,
            lexicalLocation,
            projector,
            ...(shadow === undefined ? {} : { shadow })
        });
        const commands = createYunzaiPersonalMemoryControllerV1({
            botInstanceId: options.botInstanceId,
            database: canonical.database,
            mode: options.deploymentMode,
            now: nowIso,
            facade,
            control,
            exportDelivery: exportDeliveryRuntime.delivery,
            rebuildLexical: async () => await projector.rebuild(),
            completeNamespaceDeletion: async (namespace) => {
                if (namespace !== undefined)
                    await shadow?.clearNamespace(namespace);
                return await deletionCleanup.resume(namespace);
            },
            ...(shadow === undefined ? {} : { clearCandidateJobs: shadow.clearNamespace }),
            onUserDeleted: deletedUserId => { cognition?.clearUser(deletedUserId); }
        });
        const groupMemory = createGroupMemoryV1({
            activity: memoryActivity.record,
            botInstanceId: options.botInstanceId, database: canonical.database,
            enabled: () => ['explicit', 'shadow', 'automatic'].includes(options.deploymentMode()),
            policy: groupPolicy, now: nowIso,
            lifecycle, control, export: exportPort, exportDelivery: exportDeliveryRuntime.delivery,
            retriever: createLexicalMemoryRetrieverV2({ index: lexicalIndex,
                canonical: createSqliteMemoryCanonicalRehydratorV1({ database: canonical.database, now: nowIso }), now: nowIso }),
            rebuildLexical: async () => await projector.rebuild(),
            completeNamespaceDeletion: deletionCleanup.resume,
            onGroupDeleted: deletedGroupId => { cognition?.clearGroup(deletedGroupId); },
            ...(options.derivedIndexFailure === undefined ? {} : { onDerivedIndexFailure: options.derivedIndexFailure }),
            recallLimits: () => ({
                maxCandidates: boundedInteger(options.recallMaxItems, DEFAULT_RECALL_ITEMS, MAX_RECALL_ITEMS),
                maxTokens: boundedInteger(options.recallMaxTokens, DEFAULT_RECALL_TOKENS, MAX_RECALL_TOKENS), maxBytes: 32768
            }),
            recallTimeoutMs: () => boundedInteger(options.recallTimeoutMs, DEFAULT_RECALL_TIMEOUT_MS, MAX_RECALL_TIMEOUT_MS),
            hasConfirmedNotice: (accountId, groupId, target) => groupLearning?.hasNotice(accountId, groupId, target) ?? false,
            // Resolved at call time; the learner is composed below and may be absent.
            discardObservedMessages: (accountId, groupId) => { groupLearning?.discard(accountId, groupId); }
        });
        // The learner can offer a review window only with a confirmed group receipt.
        groupLearning = options.candidateModel === undefined || options.candidateBot === undefined ? undefined
            : createGroupMemoryLearningV1({ botInstanceId: options.botInstanceId, database: canonical.database,
                activity: memoryActivity.record,
                policy: groupPolicy, lifecycle, model: options.candidateModel, bot: options.candidateBot, now: nowIso,
                isGroupAllowed: groupId => isGroupAllowedForAiFeature(options.cognitionConfig?.(), 'groupLearning', groupId),
                enabled: () => ['shadow', 'automatic'].includes(options.deploymentMode()) &&
                    (options.groupLearningEnabled?.() ?? true),
                implicitApprovalEnabled: () => (options.groupLearningImplicitApproval?.() ?? true),
                silentAutoApproval: () => (options.groupLearningSilentApproval?.() ?? false),
                rebuildLexical: async () => await projector.rebuild(),
                ...(options.derivedIndexFailure === undefined ? {} : { onDerivedIndexFailure: options.derivedIndexFailure }),
                notify: async (bot, groupId, text) => await sendYunzaiGroupMessage(bot, groupId, text),
                ...(options.groupLearningDiagnostic === undefined ? {} : { onDiagnostic: options.groupLearningDiagnostic }) });
        const isGroupMemoryEnabled = (accountId, groupId) => {
            if (groupId === '' || accountId === '')
                return false;
            try {
                return groupPolicy.read({ botInstanceId: options.botInstanceId, accountId, groupId }).group_memory.enabled === true;
            }
            catch {
                return false;
            }
        };
        const isUserOptedOut = (accountId, userId) => {
            if (accountId === '' || userId === '')
                return true;
            try {
                const ns = parseMemoryNamespaceV1({
                    schemaVersion: 1,
                    botInstanceId: options.botInstanceId,
                    adapter: 'qq',
                    accountId,
                    scope: { kind: 'personal', subjectUserId: userId }
                });
                const nsRef = memoryNamespaceRefV1(ns);
                const row = boundaryDatabase.prepare('SELECT state FROM personal_memory_policies WHERE namespace_ref = ? ORDER BY namespace_generation DESC LIMIT 1').get(nsRef);
                return row?.state === 'opted_out';
            }
            catch {
                return true;
            }
        };
        const cognitionStore = new CognitionStore(path.join(options.storageDirectory, 'cognition.sqlite'));
        cognition = new CognitionService({
            store: cognitionStore,
            config: options.cognitionConfig ?? (() => ({})),
            ...(options.candidateModel === undefined
                ? {}
                : {
                    digestModel: Object.freeze({
                        adapter: options.candidateModel.adapter,
                        model: options.candidateModel.model,
                        ...(options.candidateModel.reasoning === undefined ? {} : { reasoning: options.candidateModel.reasoning })
                    })
                }),
            isGroupMemoryEnabled,
            isUserOptedOut,
            enableNightlyTimer: options.cognitionConfig !== undefined,
            ...(options.cognitionDiagnostic === undefined ? {} : { onDiagnostic: options.cognitionDiagnostic })
        });
        let closed = false;
        retention.start();
        return Object.freeze({
            memoryActivity,
            recallSource: Object.freeze({
                authority: async (input, refs, signal) => {
                    try {
                        if (closed || signal.aborted || refs.length > 12)
                            return null;
                        parseContextDependencyProof({ schemaVersion: 1, memories: refs, authorityStamp: null });
                        const typed = input;
                        const personalRefs = [];
                        const groupRefs = [];
                        const cognitionRefs = [];
                        const targets = new Set();
                        const cognitionAccountId = String(typed.event?.self_id ?? typed.event?.bot?.uin ?? '');
                        const cognitionGroupId = typed.event?.isGroup === true ? String(typed.event?.group_id ?? '') : '';
                        const cognitionUserId = String(typed.event?.user_id ?? '');
                        for (const ref of refs) {
                            const row = boundaryDatabase.prepare('SELECT namespace_wire FROM namespaces WHERE namespace_ref = ?').get(ref.namespaceRef);
                            if (typeof row?.namespace_wire !== 'string') {
                                // Only treat refs explicitly matching live cognition namespaces as cognition refs;
                                // missing/deleted canonical namespaces must fail closed (return null).
                                const knownGroupNs = cognitionGroupId !== '' && (ref.namespaceRef === createHash('sha256').update(`cognition:group:${cognitionGroupId}`).digest('hex') ||
                                    ref.namespaceRef === createHash('sha256').update(`cognition:member:${cognitionGroupId}:${cognitionUserId}`).digest('hex'));
                                const knownPersonalNs = cognitionUserId !== '' &&
                                    ref.namespaceRef === createHash('sha256').update(`cognition:personal:${cognitionUserId}`).digest('hex');
                                if (!knownGroupNs && !knownPersonalNs)
                                    return null;
                                cognitionRefs.push(ref);
                                continue;
                            }
                            const namespace = JSON.parse(row.namespace_wire);
                            if (namespace.scope.kind === 'personal') {
                                personalRefs.push(ref);
                                targets.add(namespace.scope.subjectUserId);
                            }
                            else if (namespace.scope.kind === 'group')
                                groupRefs.push(ref);
                            else
                                return null;
                        }
                        if (targets.size > 4)
                            return null;
                        if (cognitionRefs.length > 0) {
                            if (cognition === undefined || !cognition.currentConfig().enabled)
                                return null;
                            const livePersonalOptedOut = isUserOptedOut(cognitionAccountId, cognitionUserId);
                            const liveGroupEnabled = typed.event?.isGroup === true
                                ? isGroupMemoryEnabled(cognitionAccountId, cognitionGroupId)
                                : false;
                            const liveCandidates = cognition.buildRetrievalCandidates({
                                accountId: cognitionAccountId,
                                isGroup: typed.event?.isGroup === true,
                                groupId: cognitionGroupId,
                                groupName: null,
                                userId: cognitionUserId,
                                displayName: null,
                                queryText: '',
                                groupEnabled: liveGroupEnabled,
                                personalOptedOut: livePersonalOptedOut
                            });
                            const liveById = new Map(liveCandidates.map(c => [`${c.namespaceRef}:${c.memoryId}`, c.revisionHash]));
                            for (const ref of cognitionRefs) {
                                if (liveById.get(`${ref.namespaceRef}:${ref.memoryId}`) !== ref.revisionHash)
                                    return null;
                            }
                        }
                        const fresh = { ...typed, freshAuthority: true, strictTargetUserIds: [...targets] };
                        if (personalRefs.length > 0) {
                            const result = parseMemoryRetrievalResultV2(await recallSource.recall({ ...fresh, dependencyCheck: personalRefs }, signal));
                            if (result.status !== 'completed')
                                return null;
                        }
                        if (groupRefs.length > 0) {
                            const result = await groupMemory.recall({ ...fresh, dependencyCheck: groupRefs }, signal);
                            if (result.status !== 'completed')
                                return null;
                        }
                        const canonicalRefs = [...personalRefs, ...groupRefs];
                        const policy = groupRefs.length === 0 ? null : groupMemory.policy(typed.event);
                        if (groupRefs.length > 0 && policy === null)
                            return null;
                        const canonicalStamp = canonicalRefs.length === 0 && cognitionRefs.length > 0
                            ? 'cognition-only'
                            : canonicalMemoryAuthorityStamp(boundaryDatabase, canonicalRefs, {
                                mode: options.deploymentMode(), groupPolicy: policy
                            });
                        if (canonicalStamp === null)
                            return null;
                        if (cognitionRefs.length === 0)
                            return canonicalStamp;
                        return createHash('sha256')
                            .update('groupmate.cognition.authority.v1\0')
                            .update(JSON.stringify({
                            canonicalStamp,
                            cognitionRefs: cognitionRefs.map(r => `${r.namespaceRef}:${r.memoryId}:${r.revisionHash}`)
                        }))
                            .digest('hex');
                    }
                    catch {
                        return null;
                    }
                },
                recall: async (input, signal) => {
                    const typed = input;
                    // Revalidation and dependency checks are not new searches.
                    const sink = typed.freshAuthority || typed.dependencyCheck ? undefined : memoryActivity.capture();
                    let personal;
                    try {
                        personal = parseMemoryRetrievalResultV2(await recallSource.recall(typed, signal));
                    }
                    catch (error) {
                        noteMemoryActivity(sink, 'personal', 'recallFailed');
                        throw error;
                    }
                    noteMemoryActivity(sink, 'personal', recallOutcome(personal));
                    const isGroup = typed.event?.isGroup === true;
                    const group = isGroup ? await groupMemory.recall(typed, signal, sink) : null;
                    const accountId = String(typed.event?.self_id ?? typed.event?.bot?.uin ?? '');
                    const groupId = isGroup ? String(typed.event?.group_id ?? '') : '';
                    const userId = String(typed.event?.user_id ?? '');
                    const personalOptedOut = isUserOptedOut(accountId, userId);
                    const groupEnabled = isGroup ? isGroupMemoryEnabled(accountId, groupId) : false;
                    const rawEvent = typed.event;
                    const rawGroupName = rawEvent?.group_name;
                    const cognitionCandidates = (typed.dependencyCheck || cognition === undefined || options.deploymentMode() === 'off')
                        ? []
                        : cognition.buildRetrievalCandidates({
                            accountId,
                            isGroup,
                            groupId,
                            groupName: typeof rawGroupName === 'string' ? rawGroupName : null,
                            userId,
                            displayName: typeof typed.event?.sender?.card === 'string' && typed.event.sender.card.trim() !== ''
                                ? typed.event.sender.card.trim()
                                : (typeof typed.event?.sender?.nickname === 'string' ? typed.event.sender.nickname.trim() : null),
                            queryText: typeof typed.queryText === 'string' ? typed.queryText : '',
                            groupEnabled,
                            personalOptedOut
                        });
                    const groupCandidates = group !== null && group.status === 'completed' ? group.candidates : [];
                    const personalCandidates = personal.status === 'completed' ? personal.candidates : [];
                    if (cognitionCandidates.length === 0 && groupCandidates.length === 0) {
                        if (personal.status === 'unavailable' && personal.reason === 'not_opted_in' &&
                            options.deploymentMode() === 'automatic' && !personalOptedOut &&
                            typed.dependencyCheck === undefined && isGroup && groupEnabled) {
                            return parseMemoryRetrievalResultV2({
                                schemaVersion: 2,
                                status: 'completed',
                                mode: 'lexical',
                                candidates: [],
                                index: { lexical: 'fresh', vector: 'disabled', watermark: null }
                            });
                        }
                        return personal;
                    }
                    const candidates = [];
                    const seenTexts = new Set();
                    let tokens = 0;
                    let bytes = 0;
                    const maxItems = boundedInteger(options.recallMaxItems, DEFAULT_RECALL_ITEMS, MAX_RECALL_ITEMS);
                    const maxTokens = boundedInteger(options.recallMaxTokens, DEFAULT_RECALL_TOKENS, MAX_RECALL_TOKENS);
                    const tryAdd = (candidate, tokenCap) => {
                        const normalizedText = candidate.text.replace(/\s+/gu, ' ').trim();
                        if (normalizedText === '' || seenTexts.has(normalizedText))
                            return false;
                        const size = Buffer.byteLength(JSON.stringify(candidate));
                        if (candidates.length >= maxItems || tokens + candidate.estimatedTokens > tokenCap || bytes + size > 32768) {
                            return false;
                        }
                        seenTexts.add(normalizedText);
                        candidates.push(candidate);
                        tokens += candidate.estimatedTokens;
                        bytes += size;
                        return true;
                    };
                    // Reserve budget when canonical memory or explicit notes exist so group cognition profiles cannot starve them.
                    const hasCanonicalOrNotes = groupCandidates.length > 0 || personalCandidates.length > 0;
                    const cognitionBudgetCap = hasCanonicalOrNotes ? Math.floor(maxTokens * 0.6) : maxTokens;
                    const cognitionProfiles = cognitionCandidates.filter(c => !c.text.startsWith('【用户明确交代】') && !c.text.startsWith('【本群明确记事】'));
                    const explicitNotes = cognitionCandidates.filter(c => c.text.startsWith('【用户明确交代】') || c.text.startsWith('【本群明确记事】'));
                    for (const candidate of explicitNotes)
                        tryAdd(candidate, maxTokens);
                    for (const candidate of groupCandidates)
                        tryAdd(candidate, maxTokens);
                    for (const candidate of personalCandidates)
                        tryAdd(candidate, maxTokens);
                    for (const candidate of cognitionProfiles)
                        tryAdd(candidate, hasCanonicalOrNotes ? Math.max(tokens, cognitionBudgetCap) : maxTokens);
                    if (sink) {
                        if (personalCandidates.length && !candidates.some(item => personalCandidates.includes(item))) {
                            noteMemoryActivity(sink, 'personal', 'omitted');
                        }
                        if (groupCandidates.length && !candidates.some(item => groupCandidates.includes(item))) {
                            noteMemoryActivity(sink, 'group', 'omitted');
                        }
                    }
                    return parseMemoryRetrievalResultV2({
                        schemaVersion: 2,
                        status: 'completed',
                        mode: 'lexical',
                        candidates,
                        index: { lexical: 'fresh', vector: 'disabled', watermark: null }
                    });
                }
            }),
            operations: Object.freeze({
                inspect: async (signal) => {
                    const status = await operations.inspect(signal);
                    const observed = status.status === 'ready' && deletionCleanup.hasPending()
                        ? Object.freeze({ ...status, status: 'maintenance' })
                        : status;
                    return Object.freeze({ ...observed, retention: retention?.inspect() });
                },
                execute: async (request, signal) => await operations.execute(request, signal)
            }),
            commands: Object.freeze({
                handle: async (request) => {
                    const raw = request.text.trim();
                    const ev = (request.event !== null && typeof request.event === 'object' ? request.event : {});
                    const groupId = ev.isGroup === true ? String(ev.group_id ?? '') : '';
                    const userId = String(ev.user_id ?? '');
                    const accountId = String(ev.self_id ?? ev.bot?.uin ?? '');
                    if (cognition !== undefined && /^#群(?:记忆|文化)\s+档案$/u.test(raw)) {
                        if (groupId === '') {
                            await request.replyText('请在群聊中查看群认知档案。');
                            return true;
                        }
                        await request.replyText(cognition.formatGroupProfileSummary(groupId, userId));
                        return true;
                    }
                    const manualDigestMatch = cognition !== undefined ? /^#群(?:记忆|文化)\s+(?:立即|立刻)归纳(?:\s+(\d+))?$/u.exec(raw) : null;
                    if (cognition !== undefined && manualDigestMatch !== null) {
                        if (groupId === '') {
                            await request.replyText('请在群聊中使用该命令。');
                            return true;
                        }
                        const masters = options.getMasterIds !== undefined ? await options.getMasterIds() : [];
                        const isMaster = ev.isMaster === true || (userId !== '' && masters.includes(userId));
                        if (!isMaster) {
                            await request.replyText('仅机器人主人可手动触发群认知归纳，日常将由系统自动归纳。');
                            return true;
                        }
                        if (!cognition.isGroupAllowedByWhitelist(groupId)) {
                            await request.replyText('本群未在群认知白名单内（可在锅巴面板配置「AI 高消耗功能通用白名单群」或「群认知档案白名单群」）。');
                            return true;
                        }
                        const cfg = cognition.currentConfig();
                        const requestedCount = manualDigestMatch[1] !== undefined
                            ? Math.max(1, Math.min(2_000, Number(manualDigestMatch[1])))
                            : null;
                        const bufferedBefore = cognition.store.countNewBuffered(groupId);
                        const hasExistingProfile = cognition.store.getGroupProfile(groupId) !== null;
                        let historyFetched = 0;
                        let bootstrapped = 0;
                        const shouldPullHistory = requestedCount !== null ||
                            !hasExistingProfile ||
                            bufferedBefore < Math.max(cfg.minMessages, 50);
                        if (shouldPullHistory && typeof ev.group?.getChatHistory === 'function') {
                            try {
                                const targetCount = requestedCount ?? Math.min(cfg.maxMessages, 2_000);
                                // OneBot v11 (LLBot / NapCat / go-cqhttp) treats message_seq = 0 as "start from latest".
                                // Never pass ev.message_id (32-bit hash) as message_seq, which causes empty history.
                                let history = await fetchPaginatedGroupHistory({
                                    getChatHistory: async (c, n) => await ev.group.getChatHistory(c, n),
                                    initialCursor: 0,
                                    targetCount
                                });
                                if (history.length === 0) {
                                    const explicitSeq = Number(ev.message_seq ?? ev.seq);
                                    const msgIdNum = Number(ev.message_id);
                                    if (Number.isSafeInteger(explicitSeq) && explicitSeq > 0 && explicitSeq !== msgIdNum) {
                                        history = await fetchPaginatedGroupHistory({
                                            getChatHistory: async (c, n) => await ev.group.getChatHistory(c, n),
                                            initialCursor: explicitSeq,
                                            targetCount
                                        });
                                    }
                                }
                                historyFetched = history.length;
                                if (history.length > 0) {
                                    bootstrapped = cognition.seedHistoryMessages(groupId, accountId, history);
                                }
                            }
                            catch {
                                // History bootstrap is best-effort; fall through to digest any buffered messages or report failure.
                            }
                        }
                        const ok = await cognition.digestGroup(groupId, accountId);
                        options.cognitionDiagnostic?.(Object.freeze({
                            action: 'manual_digest',
                            requestedCount,
                            bufferedBefore,
                            historyFetched,
                            bootstrapped,
                            ok
                        }));
                        if (ok) {
                            const sourceNote = bootstrapped > 0 ? `（翻页拉取最近 ${bootstrapped} 条有效群聊记录）` : '';
                            await request.replyText(`已完成本群认知归纳${sourceNote}。\n${cognition.formatGroupProfileSummary(groupId, userId)}`);
                        }
                        else if (bufferedBefore === 0 && historyFetched === 0) {
                            await request.replyText('当前缓冲消息为空，且未能从协议端拉取到近期群聊记录，请确认适配器支持群历史查询或稍后再试。');
                        }
                        else if (bufferedBefore === 0 && bootstrapped === 0) {
                            await request.replyText(`已拉取 ${historyFetched} 条历史记录，但均不含可归纳的有效群聊文本（如纯图片、指令或机器人发言）。`);
                        }
                        else {
                            await request.replyText('已获取群聊消息，但认知归纳模型调用失败或超时，请稍后再试。');
                        }
                        return true;
                    }
                    const groupDelNoteMatch = cognition !== undefined ? /^#群(?:记忆|文化)\s+删笔记\s+#?(\d+)$/u.exec(raw) : null;
                    if (cognition !== undefined && groupDelNoteMatch !== null) {
                        if (groupId === '') {
                            await request.replyText('请在群聊中使用该命令。');
                            return true;
                        }
                        const masters = options.getMasterIds !== undefined ? await options.getMasterIds() : [];
                        const isMaster = userId !== '' && masters.includes(userId);
                        let isAdmin = isMaster;
                        if (!isAdmin && ev.bot !== undefined) {
                            const member = await currentGroupMember(ev.bot, groupId, userId, AbortSignal.timeout(5_000));
                            isAdmin = member?.role === 'owner' || member?.role === 'admin';
                        }
                        if (!isAdmin) {
                            await request.replyText('仅群主、群管理员或机器人主人可删除群笔记。');
                            return true;
                        }
                        const res = cognition.deleteNote({
                            scope: 'group',
                            groupId,
                            userId: '',
                            noteId: Number(groupDelNoteMatch[1])
                        });
                        await request.replyText(res.message);
                        return true;
                    }
                    if (cognition !== undefined && /^#长期记忆\s+档案$/u.test(raw)) {
                        await request.replyText(cognition.formatPersonalProfileSummary(groupId, userId));
                        return true;
                    }
                    const personalDelNoteMatch = cognition !== undefined ? /^#长期记忆\s+删笔记\s+#?(\d+)$/u.exec(raw) : null;
                    if (cognition !== undefined && personalDelNoteMatch !== null) {
                        const res = cognition.deleteNote({
                            scope: 'personal',
                            groupId: '',
                            userId,
                            noteId: Number(personalDelNoteMatch[1])
                        });
                        await request.replyText(res.message);
                        return true;
                    }
                    return /^#群(?:记忆|文化)(?:\s|$)/u.test(raw)
                        ? await groupMemory.commands.handle(request)
                        : await commands.handle(request);
                }
            }),
            ...(shadow === undefined && cognition === undefined ? {} : {
                postReplyCandidate: Object.freeze({
                    enqueue: async (input) => {
                        if (shadow !== undefined) {
                            await shadow.postReplyCandidate.enqueue(input);
                        }
                        if (cognition !== undefined && input.event?.isGroup === false) {
                            try {
                                const ev = input.event;
                                const evidence = input.prepared?.evidence;
                                const text = typeof evidence?.speakerText === 'string' && evidence.speakerText.trim() !== ''
                                    ? evidence.speakerText
                                    : (typeof evidence?.currentRequestText === 'string' && evidence.currentRequestText.trim() !== ''
                                        ? evidence.currentRequestText
                                        : (typeof ev.msg === 'string' ? ev.msg : ''));
                                const displayName = typeof ev.sender?.card === 'string' && ev.sender.card.trim() !== ''
                                    ? ev.sender.card.trim()
                                    : (typeof ev.sender?.nickname === 'string' ? ev.sender.nickname.trim() : '');
                                cognition.observePrivateTurn({
                                    accountId: String(ev.self_id ?? ev.bot?.uin ?? ''),
                                    userId: String(ev.user_id ?? ''),
                                    displayName,
                                    text
                                });
                            }
                            catch {
                                // Private auto-cognition observation is best-effort and must never break chat or shadow memory.
                            }
                        }
                    }
                }),
                waitForCandidateIdle: async () => {
                    await shadow?.waitForIdle();
                    await cognition?.waitForIdle();
                }
            }),
            ...(groupLearning === undefined && cognition === undefined ? {} : {
                groupObservation: Object.freeze({
                    observe: (event) => {
                        groupLearning?.observe(event);
                        cognition?.observeGroupEvent(event);
                    }
                }),
                waitForGroupLearningIdle: async () => {
                    await groupLearning?.waitForIdle();
                    await cognition?.waitForIdle();
                }
            }),
            cognition,
            close: async () => {
                if (closed)
                    return;
                closed = true;
                memoryActivity.setEnabled(false);
                await retention?.close();
                await groupLearning?.close();
                await shadow?.close();
                cognition?.close();
                await projector.waitForIdle().catch(() => undefined);
                exportDeliveryRuntime.close();
                groupPolicy?.close();
                lexical?.close();
                canonical?.close();
            }
        });
    }
    catch (error) {
        try {
            await retention?.close();
        }
        catch { }
        try {
            await groupLearning?.close();
        }
        catch { /* construction already failed; report the original error */ }
        try {
            await shadow?.close();
        }
        catch { }
        try {
            cognition?.close();
        }
        catch { /* construction already failed; report the original error */ }
        try {
            groupPolicy?.close();
        }
        catch { }
        try {
            lexical?.close();
        }
        catch { }
        try {
            canonical?.close();
        }
        catch { }
        throw error;
    }
}
