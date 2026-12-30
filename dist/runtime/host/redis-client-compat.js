import { CONTEXT_ARTIFACT_RESOURCE_LIMITS } from '../../agent/context/context-resource-limits.js';
import { CONTEXT_ARTIFACT_STORE_LUA_MARKER } from '../../agent/context/redis-context-artifact-store.js';
import { RUN_RESOURCE_LIMITS } from '../../agent/run/run-limits.js';
import { RUN_STORE_LUA_MARKER, RUN_STORE_MIGRATION_LUA_MARKER } from '../../agent/run/redis-run-store.js';
import { AGENT_SESSION_CAS_MARKER } from '../../agent/session/redis-agent-session-store.js';
import { ACTIVITY_LIMITS } from '../activities/ActivityStore.js';
import { RECURRENCE_QUOTA_LIMITS } from '../activities/RecurrenceQuota.js';
import { TRACE_STORE_LIMITS, TRACE_STORE_LUA_MARKER } from '../observability/redis-trace-store.js';
const ACTIVITY_CAS_MARKER = '-- GROUPMATE_ACTIVITY_CAS_V1';
const RECURRENCE_QUOTA_CAS_MARKER = '-- GROUPMATE_GREETING_QUOTA_CAS_V1';
const TRACE_TOTAL_FIELD = '__total';
const TRACE_META_BYTES_FIELD = '__meta_bytes';
const RUN_METADATA_PATTERN = /^(\d+)\|(\d+)\|(\d+)\|(\d+)\|(\d+)\|(\d+)\|(\d+)$/;
const ARTIFACT_METADATA_PATTERN = /^1\|(\d+)\|(\d+)$/;
const REQUIRED_NON_LUA_METHODS = Object.freeze([
    'get',
    'set',
    'del',
    'exists',
    'strLen',
    'pTTL',
    'ttl',
    'pExpire',
    'pExpireAt',
    'time',
    'incr',
    'hGet',
    'hSet',
    'hDel',
    'hGetAll',
    'zAdd',
    'zCard',
    'zScore',
    'zRange',
    'zRevRange',
    'zRangeByScore',
    'zRem',
    'scan'
]);
const byteLen = (value) => Buffer.byteLength(value, 'utf8');
function hasAllNonLuaPrimitives(client) {
    return REQUIRED_NON_LUA_METHODS.every(method => typeof client[method] === 'function');
}
async function commitBatch(raw, ops) {
    if (ops.length === 0)
        return [];
    if (typeof raw.multi === 'function') {
        const tx = raw.multi();
        for (const op of ops) {
            if (op.kind === 'set') {
                if (op.options !== undefined)
                    tx.set(op.key, op.value, op.options);
                else
                    tx.set(op.key, op.value);
            }
            else if (op.kind === 'del') {
                tx.del(op.key);
            }
            else if (op.kind === 'pExpire') {
                tx.pExpire(op.key, op.milliseconds);
            }
            else {
                tx.pExpireAt(op.key, op.timestampMs);
            }
        }
        const results = await tx.exec();
        if (Array.isArray(results)) {
            for (const entry of results) {
                if (entry instanceof Error)
                    throw entry;
            }
            return results;
        }
        return [];
    }
    const results = [];
    for (const op of ops) {
        if (op.kind === 'set') {
            results.push(op.options !== undefined ? await raw.set(op.key, op.value, op.options) : await raw.set(op.key, op.value));
        }
        else if (op.kind === 'del') {
            results.push(await raw.del(op.key));
        }
        else if (op.kind === 'pExpire') {
            results.push(await raw.pExpire(op.key, op.milliseconds));
        }
        else {
            results.push(await raw.pExpireAt(op.key, op.timestampMs));
        }
    }
    return results;
}
async function readRedisNowMs(raw) {
    const [sec, usec] = await raw.time();
    return Number(sec) * 1_000 + Math.floor(Number(usec) / 1_000);
}
function parseFiniteNumber(value) {
    if (value === undefined || value === '')
        return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
}
async function evalActivityCas(raw, keys, args) {
    const key = keys[0];
    const expected = args[0] ?? '';
    const next = args[1] ?? '';
    const current = (await raw.get(key)) ?? '';
    if (current !== expected)
        return 0;
    if (byteLen(next) > ACTIVITY_LIMITS.bytes)
        return -1;
    await raw.set(key, next);
    return 1;
}
async function evalRecurrenceQuotaCas(raw, keys, args) {
    const key = keys[0];
    const expected = args[0] ?? '';
    const next = args[1] ?? '';
    const ttlSeconds = Number(args[2]);
    const current = (await raw.get(key)) ?? '';
    if (current !== expected)
        return 0;
    if (byteLen(next) > RECURRENCE_QUOTA_LIMITS.bytes)
        return -1;
    await raw.set(key, next, { EX: ttlSeconds });
    return 1;
}
async function evalAgentSessionCas(raw, keys, args) {
    const key = keys[0];
    const expected = args[0];
    const next = args[1] ?? '';
    const ttlSeconds = Number(args[2]);
    if ((await raw.get(key)) !== expected)
        return 0;
    if (ttlSeconds > 0) {
        await raw.set(key, next, { EX: ttlSeconds });
    }
    else if ((await raw.ttl(key)) > 0) {
        await raw.set(key, next, { KEEPTTL: true });
    }
    else {
        await raw.set(key, next);
    }
    return 1;
}
async function evalContextArtifactStore(raw, keys, args) {
    const operation = args[0];
    const limits = CONTEXT_ARTIFACT_RESOURCE_LIMITS;
    if (operation === 'read') {
        const key = keys[0];
        if ((await raw.exists(key)) === 0)
            return 'missing';
        const valueLength = await raw.strLen(key);
        if (valueLength > limits.artifactBytes)
            return 'too_large';
        return ['exact', await raw.get(key)];
    }
    if (operation === 'metadata_snapshot') {
        const key = keys[0];
        const metadataLength = await raw.strLen(key);
        if (metadataLength > limits.metadataBytes)
            return 'oversized';
        const current = await raw.get(key);
        if (current === null)
            return 'missing';
        return ['exact', current];
    }
    if (operation === 'reconcile') {
        const key = keys[0];
        const expectedKind = args[1];
        const metadataLength = await raw.strLen(key);
        if (expectedKind === 'missing') {
            if ((await raw.exists(key)) !== 0)
                return 'conflict';
        }
        else if (expectedKind === 'exact') {
            if (metadataLength > limits.metadataBytes || (await raw.get(key)) !== args[2]) {
                return 'conflict';
            }
        }
        else if (expectedKind === 'oversized') {
            if (metadataLength <= limits.metadataBytes)
                return 'conflict';
        }
        else {
            return 'invalid_snapshot';
        }
        await raw.set(key, args[3] ?? '');
        return 'ok';
    }
    const minimumExpiresAtMs = parseFiniteNumber(args[2]);
    const redisNowMs = await readRedisNowMs(raw);
    if (minimumExpiresAtMs === null ||
        minimumExpiresAtMs <= redisNowMs ||
        minimumExpiresAtMs > redisNowMs + limits.maximumExpiryHorizonMs) {
        return 'invalid_expiry';
    }
    if (operation === 'validate_expiry')
        return 'ok';
    const artifactKey = keys[0];
    const metadataKey = keys[1];
    const expected = args[1] ?? '';
    let existing = null;
    if ((await raw.exists(artifactKey)) !== 0) {
        if ((await raw.strLen(artifactKey)) > limits.artifactBytes)
            return 'corrupt';
        existing = await raw.get(artifactKey);
    }
    const readMetadata = async () => {
        const metadataLength = await raw.strLen(metadataKey);
        if (metadataLength > limits.metadataBytes)
            return null;
        const metadata = await raw.get(metadataKey);
        if (metadata === null)
            return null;
        const match = ARTIFACT_METADATA_PATTERN.exec(metadata);
        if (match === null)
            return null;
        const count = Number(match[1]);
        const valueBytes = Number(match[2]);
        if (count > limits.namespaceKeys || valueBytes > limits.namespaceBytes)
            return null;
        return [count, valueBytes];
    };
    const extendAtLeast = async () => {
        const ttl = await raw.pTTL(artifactKey);
        if (ttl < 0)
            return false;
        const horizonBoundMs = redisNowMs + limits.maximumExpiryHorizonMs;
        const lowerExistingExpiryMs = redisNowMs + ttl;
        if (lowerExistingExpiryMs > horizonBoundMs)
            return false;
        const freshRedisNowMs = await readRedisNowMs(raw);
        const upperExistingExpiryMs = freshRedisNowMs + ttl;
        let targetExpiresAtMs = minimumExpiresAtMs;
        if (upperExistingExpiryMs > targetExpiresAtMs)
            targetExpiresAtMs = upperExistingExpiryMs;
        if (targetExpiresAtMs > horizonBoundMs)
            targetExpiresAtMs = horizonBoundMs;
        await raw.pExpireAt(artifactKey, targetExpiresAtMs);
        return true;
    };
    if (operation === 'touch') {
        if (existing === null)
            return 'missing';
        if (existing !== expected)
            return 'corrupt';
        const meta = await readMetadata();
        if (meta === null || meta[0] < 1 || meta[1] < byteLen(expected))
            return 'reconcile';
        if (!(await extendAtLeast()))
            return 'corrupt_ttl';
        return 'ok';
    }
    if (operation !== 'put')
        return 'invalid_operation';
    if (existing !== null) {
        if (existing !== expected)
            return 'corrupt';
        const meta = await readMetadata();
        if (meta === null || meta[0] < 1 || meta[1] < byteLen(expected))
            return 'reconcile';
        if (!(await extendAtLeast()))
            return 'corrupt_ttl';
        return 'existing';
    }
    const meta = await readMetadata();
    if (meta === null)
        return 'reconcile';
    const projectedCount = meta[0] + 1;
    const projectedBytes = meta[1] + byteLen(expected);
    if (projectedCount > limits.namespaceKeys || projectedBytes > limits.namespaceBytes) {
        return 'capacity';
    }
    await commitBatch(raw, [
        { kind: 'set', key: artifactKey, value: expected },
        { kind: 'pExpireAt', key: artifactKey, timestampMs: minimumExpiresAtMs },
        { kind: 'set', key: metadataKey, value: `1|${projectedCount}|${projectedBytes}` }
    ]);
    return 'stored';
}
function parseRunMetadata(rawMeta) {
    if (rawMeta === null)
        return null;
    const match = RUN_METADATA_PATTERN.exec(rawMeta);
    if (match === null)
        return null;
    return {
        bytes: Number(match[1]),
        checkpoints: Number(match[2]),
        events: Number(match[3]),
        tombstones: Number(match[4]),
        indexes: Number(match[5]),
        references: Number(match[6]),
        tombstoneBytes: Number(match[7])
    };
}
function encodeRunMetadata(usage) {
    return [
        usage.bytes,
        usage.checkpoints,
        usage.events,
        usage.tombstones,
        usage.indexes,
        usage.references,
        usage.tombstoneBytes
    ].join('|');
}
function runUsageInvalid(value) {
    return value.bytes < 0 || value.checkpoints < 0 || value.events < 0 ||
        value.tombstones < 0 || value.indexes < 0 || value.references < 0 ||
        value.tombstoneBytes < 0;
}
function runUsageExceeds(value) {
    return value.bytes + value.checkpoints * RUN_RESOURCE_LIMITS.tombstoneBytes > RUN_RESOURCE_LIMITS.namespaceBytes ||
        value.checkpoints > RUN_RESOURCE_LIMITS.checkpointKeys ||
        value.events > RUN_RESOURCE_LIMITS.eventKeys ||
        value.tombstones > RUN_RESOURCE_LIMITS.tombstoneKeys ||
        value.indexes > RUN_RESOURCE_LIMITS.indexAdmissionKeys ||
        value.references > RUN_RESOURCE_LIMITS.referenceKeys;
}
async function evalRunStoreMigration(raw, keys, args) {
    const checkpointKey = keys[0];
    const eventsKey = keys[1];
    const tombstoneKey = keys[2];
    const referenceKey = keys[3];
    const metadataKey = keys[4];
    const oldCheckpointExpected = args[0] ?? '';
    const oldEventsExpected = args[1] ?? '';
    const newCheckpoint = args[2] ?? '';
    const newEvents = args[3] ?? '';
    const referenceValue = args[4] ?? '';
    const isV1 = args[5] === '1';
    const oldCheckpoint = await raw.get(checkpointKey);
    const oldEvents = await raw.get(eventsKey);
    if (oldCheckpoint !== oldCheckpointExpected ||
        oldEvents !== oldEventsExpected ||
        (await raw.exists(tombstoneKey)) > 0) {
        return 'conflict';
    }
    const checkpointTtl = await raw.pTTL(checkpointKey);
    const eventsTtl = await raw.pTTL(eventsKey);
    if (checkpointTtl <= 0 || eventsTtl <= 0)
        return 'ttl';
    const artifactTtl = Math.max(checkpointTtl, eventsTtl);
    for (let index = 5; index < keys.length; index += 1) {
        const artifactArg = 6 + (index - 5) * 2;
        if (args[artifactArg + 1] !== '1' ||
            (await raw.get(keys[index])) !== args[artifactArg] ||
            (await raw.pTTL(keys[index])) <= 0) {
            return 'artifact_missing';
        }
    }
    if (isV1) {
        if ((await raw.exists(referenceKey)) > 0)
            return 'reference_conflict';
    }
    else {
        if ((await raw.get(referenceKey)) !== referenceValue || (await raw.pTTL(referenceKey)) <= 0) {
            return 'conflict';
        }
    }
    const current = parseRunMetadata(await raw.get(metadataKey));
    if (current === null)
        return 'reconcile';
    let nextBytes = current.bytes - byteLen(oldCheckpoint) - byteLen(oldEvents) +
        byteLen(newCheckpoint) + byteLen(newEvents);
    let nextReferences = current.references;
    if (isV1) {
        nextBytes += byteLen(referenceKey) + byteLen(referenceValue);
        nextReferences += 1;
    }
    const projected = {
        bytes: nextBytes,
        checkpoints: current.checkpoints,
        events: current.events,
        tombstones: current.tombstones,
        indexes: current.indexes,
        references: nextReferences,
        tombstoneBytes: current.tombstoneBytes
    };
    if (runUsageInvalid(projected) || projected.tombstoneBytes > projected.bytes) {
        return 'reconcile';
    }
    if (projected.bytes > RUN_RESOURCE_LIMITS.namespaceBytes ||
        projected.checkpoints > RUN_RESOURCE_LIMITS.checkpointKeys ||
        projected.events > RUN_RESOURCE_LIMITS.eventKeys ||
        projected.tombstones > RUN_RESOURCE_LIMITS.tombstoneKeys ||
        projected.indexes > RUN_RESOURCE_LIMITS.indexAdmissionKeys ||
        projected.references > RUN_RESOURCE_LIMITS.referenceKeys) {
        return 'budget';
    }
    const ops = [
        { kind: 'set', key: checkpointKey, value: newCheckpoint, options: { KEEPTTL: true } },
        { kind: 'set', key: eventsKey, value: newEvents, options: { KEEPTTL: true } }
    ];
    if (isV1) {
        ops.push({ kind: 'set', key: referenceKey, value: referenceValue, options: { PX: artifactTtl, NX: true } });
    }
    for (let index = 5; index < keys.length; index += 1) {
        ops.push({ kind: 'pExpire', key: keys[index], milliseconds: artifactTtl });
    }
    ops.push({ kind: 'set', key: metadataKey, value: encodeRunMetadata(projected) });
    const results = await commitBatch(raw, ops);
    if (isV1) {
        const created = results[2];
        if (created === null || created === false || created === undefined) {
            return 'reference_conflict';
        }
    }
    return 'ok';
}
async function evalRunStore(raw, keys, args) {
    const operation = args[0];
    if (operation === 'load') {
        const checkpoint = await raw.get(keys[0]);
        const events = await raw.get(keys[1]);
        return [checkpoint ?? false, events ?? false];
    }
    if (operation === 'reconcile') {
        const key = keys[0];
        const current = (await raw.get(key)) ?? '';
        if (current !== (args[1] ?? ''))
            return 'conflict';
        await raw.set(key, args[2] ?? '');
        return 'ok';
    }
    const metadataKey = keys[keys.length - 1];
    if (operation === 'tombstone_delete_corrupt') {
        const key = keys[0];
        const value = await raw.get(key);
        if (value === null) {
            await raw.del(metadataKey);
            return 'missing';
        }
        if (value !== args[1]) {
            await raw.del(metadataKey);
            return 'conflict';
        }
        await commitBatch(raw, [
            { kind: 'del', key },
            { kind: 'del', key: metadataKey }
        ]);
        return 'ok';
    }
    const current = parseRunMetadata(await raw.get(metadataKey));
    if (current === null)
        return 'reconcile';
    if (operation === 'create') {
        const existsCount = (await raw.exists(keys[0])) + (await raw.exists(keys[1])) + (await raw.exists(keys[2]));
        if (existsCount > 0)
            return 'conflict';
        if ((await raw.exists(keys[3])) > 0)
            return 'reference_conflict';
        const checkpointVal = args[1] ?? '';
        const eventsVal = args[2] ?? '';
        const ttlSeconds = Number(args[3]);
        const refVal = args[4] ?? '';
        const projected = {
            bytes: current.bytes + byteLen(checkpointVal) + byteLen(eventsVal) +
                byteLen(keys[3]) + byteLen(refVal),
            checkpoints: current.checkpoints + 1,
            events: current.events + 1,
            tombstones: current.tombstones,
            indexes: current.indexes,
            references: current.references + 1,
            tombstoneBytes: current.tombstoneBytes
        };
        if (runUsageInvalid(projected))
            return 'reconcile';
        if (runUsageExceeds(projected))
            return 'budget';
        if (projected.tombstones + projected.checkpoints > RUN_RESOURCE_LIMITS.tombstoneKeys) {
            return 'budget';
        }
        await commitBatch(raw, [
            { kind: 'set', key: keys[0], value: checkpointVal, options: { EX: ttlSeconds } },
            { kind: 'set', key: keys[1], value: eventsVal, options: { EX: ttlSeconds } },
            { kind: 'set', key: keys[3], value: refVal, options: { EX: ttlSeconds } },
            { kind: 'set', key: metadataKey, value: encodeRunMetadata(projected) }
        ]);
        return 'ok';
    }
    if (operation === 'upgrade') {
        const oldCheckpoint = await raw.get(keys[0]);
        const oldEvents = await raw.get(keys[1]);
        if (oldCheckpoint !== args[1] || oldEvents !== args[2] || (await raw.exists(keys[2])) > 0) {
            return 'conflict';
        }
        if ((await raw.exists(keys[3])) > 0)
            return 'reference_conflict';
        const newCheckpoint = args[3] ?? '';
        const newEvents = args[4] ?? '';
        const ttlSeconds = Number(args[5]);
        const refVal = args[6] ?? '';
        const projected = {
            bytes: current.bytes - byteLen(oldCheckpoint) - byteLen(oldEvents) +
                byteLen(newCheckpoint) + byteLen(newEvents) + byteLen(keys[3]) + byteLen(refVal),
            checkpoints: current.checkpoints,
            events: current.events,
            tombstones: current.tombstones,
            indexes: current.indexes,
            references: current.references + 1,
            tombstoneBytes: current.tombstoneBytes
        };
        if (runUsageInvalid(projected))
            return 'reconcile';
        if (runUsageExceeds(projected))
            return 'budget';
        await commitBatch(raw, [
            { kind: 'set', key: keys[0], value: newCheckpoint, options: { EX: ttlSeconds } },
            { kind: 'set', key: keys[1], value: newEvents, options: { EX: ttlSeconds } },
            { kind: 'set', key: keys[3], value: refVal, options: { EX: ttlSeconds } },
            { kind: 'set', key: metadataKey, value: encodeRunMetadata(projected) }
        ]);
        return 'ok';
    }
    if (operation === 'cas') {
        const oldCheckpoint = await raw.get(keys[0]);
        const oldEvents = await raw.get(keys[1]);
        const reference = await raw.get(keys[3]);
        if (oldCheckpoint !== args[1] || oldEvents !== args[2] || reference !== args[6]) {
            return 'conflict';
        }
        for (let index = 4; index < keys.length - 1; index += 1) {
            const artifactArg = 7 + (index - 4) * 2;
            if (args[artifactArg + 1] !== '1' ||
                (await raw.get(keys[index])) !== args[artifactArg] ||
                (await raw.pTTL(keys[index])) <= 0) {
                return 'artifact_missing';
            }
        }
        const newCheckpoint = args[3] ?? '';
        const newEvents = args[4] ?? '';
        const ttlSeconds = Number(args[5]);
        const refVal = args[6] ?? '';
        const projected = {
            bytes: current.bytes - byteLen(oldCheckpoint) - byteLen(oldEvents) +
                byteLen(newCheckpoint) + byteLen(newEvents),
            checkpoints: current.checkpoints,
            events: current.events,
            tombstones: current.tombstones,
            indexes: current.indexes,
            references: current.references,
            tombstoneBytes: current.tombstoneBytes
        };
        if (runUsageInvalid(projected))
            return 'reconcile';
        if (runUsageExceeds(projected))
            return 'budget';
        const artifactTtl = ttlSeconds * 1_000;
        const ops = [
            { kind: 'set', key: keys[0], value: newCheckpoint, options: { EX: ttlSeconds } },
            { kind: 'set', key: keys[1], value: newEvents, options: { EX: ttlSeconds } },
            { kind: 'set', key: keys[3], value: refVal, options: { EX: ttlSeconds } }
        ];
        for (let index = 4; index < keys.length - 1; index += 1) {
            ops.push({ kind: 'pExpire', key: keys[index], milliseconds: artifactTtl });
        }
        ops.push({ kind: 'set', key: metadataKey, value: encodeRunMetadata(projected) });
        await commitBatch(raw, ops);
        return 'ok';
    }
    if (operation === 'commit_terminal') {
        const oldCheckpoint = await raw.get(keys[0]);
        const oldEvents = await raw.get(keys[1]);
        const reference = await raw.get(keys[3]);
        if (oldCheckpoint !== args[1] ||
            oldEvents !== args[2] ||
            (await raw.exists(keys[2])) > 0 ||
            reference !== args[5]) {
            return 'conflict';
        }
        const tombstoneVal = args[3] ?? '';
        const ttlSeconds = Number(args[4]);
        const refVal = args[5] ?? '';
        const projected = {
            bytes: current.bytes - byteLen(oldCheckpoint) - byteLen(oldEvents) + byteLen(tombstoneVal),
            checkpoints: current.checkpoints - 1,
            events: current.events - 1,
            tombstones: current.tombstones + 1,
            indexes: current.indexes,
            references: current.references,
            tombstoneBytes: current.tombstoneBytes + byteLen(tombstoneVal)
        };
        if (runUsageInvalid(projected))
            return 'reconcile';
        if (runUsageExceeds(projected))
            return 'budget';
        const results = await commitBatch(raw, [
            { kind: 'del', key: [keys[0], keys[1]] },
            { kind: 'set', key: keys[2], value: tombstoneVal, options: { EX: ttlSeconds } },
            { kind: 'set', key: keys[3], value: refVal, options: { EX: ttlSeconds } },
            { kind: 'set', key: metadataKey, value: encodeRunMetadata(projected) }
        ]);
        const deleted = Number(results[0] ?? 0);
        return [
            'ok',
            deleted,
            1,
            byteLen(oldCheckpoint),
            byteLen(oldEvents),
            byteLen(tombstoneVal)
        ];
    }
    if (operation === 'admission_acquire') {
        if ((await raw.exists(keys[0])) > 0)
            return 'conflict';
        const claimVal = args[1] ?? '';
        const ttlSeconds = Number(args[2]);
        const projected = {
            bytes: current.bytes + byteLen(claimVal),
            checkpoints: current.checkpoints,
            events: current.events,
            tombstones: current.tombstones,
            indexes: current.indexes + 1,
            references: current.references,
            tombstoneBytes: current.tombstoneBytes
        };
        if (runUsageInvalid(projected))
            return 'reconcile';
        if (runUsageExceeds(projected))
            return 'budget';
        await commitBatch(raw, [
            { kind: 'set', key: keys[0], value: claimVal, options: { EX: ttlSeconds, NX: true } },
            { kind: 'set', key: metadataKey, value: encodeRunMetadata(projected) }
        ]);
        return 'ok';
    }
    if (operation === 'admission_recover') {
        const claim = (await raw.get(keys[0])) ?? '';
        if (claim !== (args[1] ?? ''))
            return 'conflict';
        const nextClaim = args[2] ?? '';
        const ttlSeconds = Number(args[3]);
        const projected = {
            bytes: current.bytes - byteLen(claim) + byteLen(nextClaim),
            checkpoints: current.checkpoints,
            events: current.events,
            tombstones: current.tombstones,
            indexes: claim === '' ? current.indexes + 1 : current.indexes,
            references: current.references,
            tombstoneBytes: current.tombstoneBytes
        };
        if (runUsageInvalid(projected))
            return 'reconcile';
        if (runUsageExceeds(projected))
            return 'budget';
        await commitBatch(raw, [
            { kind: 'set', key: keys[0], value: nextClaim, options: { EX: ttlSeconds } },
            { kind: 'set', key: metadataKey, value: encodeRunMetadata(projected) }
        ]);
        return 'ok';
    }
    if (operation === 'admission_release') {
        const claim = await raw.get(keys[0]);
        if (claim !== args[1])
            return 'conflict';
        const projected = {
            bytes: current.bytes - byteLen(claim),
            checkpoints: current.checkpoints,
            events: current.events,
            tombstones: current.tombstones,
            indexes: current.indexes - 1,
            references: current.references,
            tombstoneBytes: current.tombstoneBytes
        };
        if (runUsageInvalid(projected))
            return 'reconcile';
        await commitBatch(raw, [
            { kind: 'del', key: keys[0] },
            { kind: 'set', key: metadataKey, value: encodeRunMetadata(projected) }
        ]);
        return 'ok';
    }
    if (operation === 'approval_index_create') {
        if ((await raw.exists(keys[0])) > 0)
            return 'conflict';
        const value = args[1] ?? '';
        const ttlSeconds = Number(args[2]);
        const projected = {
            bytes: current.bytes + byteLen(value),
            checkpoints: current.checkpoints,
            events: current.events,
            tombstones: current.tombstones,
            indexes: current.indexes + 1,
            references: current.references,
            tombstoneBytes: current.tombstoneBytes
        };
        if (runUsageInvalid(projected))
            return 'reconcile';
        if (runUsageExceeds(projected))
            return 'budget';
        await commitBatch(raw, [
            { kind: 'set', key: keys[0], value, options: { EX: ttlSeconds, NX: true } },
            { kind: 'set', key: metadataKey, value: encodeRunMetadata(projected) }
        ]);
        return 'ok';
    }
    if (operation === 'approval_index_delete') {
        const value = await raw.get(keys[0]);
        if (value !== args[1])
            return 'conflict';
        const projected = {
            bytes: current.bytes - byteLen(value),
            checkpoints: current.checkpoints,
            events: current.events,
            tombstones: current.tombstones,
            indexes: current.indexes - 1,
            references: current.references,
            tombstoneBytes: current.tombstoneBytes
        };
        if (runUsageInvalid(projected))
            return 'reconcile';
        await commitBatch(raw, [
            { kind: 'del', key: keys[0] },
            { kind: 'set', key: metadataKey, value: encodeRunMetadata(projected) }
        ]);
        return 'ok';
    }
    return 'invalid_operation';
}
async function evalTraceStore(raw, keys, args) {
    const operation = args[0];
    const targetKey = keys[0];
    const successIndex = keys[1];
    const failureIndex = keys[2];
    const bytesKey = keys[3];
    const generationKey = keys[4];
    const currentGeneration = async () => {
        return Number((await raw.get(generationKey)) ?? '0');
    };
    const currentDataBytes = async () => {
        return Number((await raw.hGet(bytesKey, TRACE_TOTAL_FIELD)) ?? '0');
    };
    const saveDataBytes = async (value) => {
        if (value <= 0)
            await raw.del(bytesKey);
        else
            await raw.hSet(bytesKey, TRACE_TOTAL_FIELD, String(value));
    };
    const saveMetaBytes = async (value) => {
        if (value <= 0)
            await raw.hDel(bytesKey, TRACE_META_BYTES_FIELD);
        else
            await raw.hSet(bytesKey, TRACE_META_BYTES_FIELD, String(value));
    };
    const entryMetadataBytes = async () => {
        const cached = await raw.hGet(bytesKey, TRACE_META_BYTES_FIELD);
        if (cached !== null)
            return Number(cached);
        const values = await raw.hGetAll(bytesKey);
        let total = 0;
        for (const [field, val] of Object.entries(values)) {
            if (field !== TRACE_TOTAL_FIELD && field !== TRACE_META_BYTES_FIELD) {
                total += byteLen(field) + byteLen(String(val));
            }
        }
        if (total > 0)
            await raw.hSet(bytesKey, TRACE_META_BYTES_FIELD, String(total));
        return total;
    };
    const generationMetadataBytes = async () => {
        const value = await raw.get(generationKey);
        return value === null ? 0 : byteLen(value);
    };
    const namespaceBytes = async (dataBytes, metadataBytes) => {
        const counterBytes = dataBytes > 0
            ? byteLen(TRACE_TOTAL_FIELD) + byteLen(String(dataBytes))
            : 0;
        return dataBytes + metadataBytes + counterBytes + (await generationMetadataBytes());
    };
    const currentNamespaceBytes = async () => {
        return await namespaceBytes(await currentDataBytes(), await entryMetadataBytes());
    };
    const removeKey = async (key) => {
        const stored = await raw.hGet(bytesKey, key);
        const length = Number(stored ?? '0');
        await raw.del(key);
        await raw.zRem(successIndex, key);
        await raw.zRem(failureIndex, key);
        if (stored !== null) {
            const metaBytes = await entryMetadataBytes();
            await saveMetaBytes(Math.max(0, metaBytes - byteLen(key) - byteLen(stored)));
        }
        await raw.hDel(bytesKey, key);
        return length;
    };
    const cleanupExpired = async (nowMs) => {
        let remaining = TRACE_STORE_LIMITS.cleanupBatchRecords;
        let removedBytes = 0;
        const dataBytes = await currentDataBytes();
        for (const index of [successIndex, failureIndex]) {
            if (remaining <= 0)
                break;
            const expiredKeys = await raw.zRangeByScore(index, '-inf', nowMs, {
                LIMIT: { offset: 0, count: remaining }
            });
            for (const expiredKey of expiredKeys) {
                removedBytes += await removeKey(expiredKey);
                remaining -= 1;
            }
        }
        await saveDataBytes(Math.max(0, dataBytes - removedBytes));
    };
    const oldestEvictable = async (skip) => {
        for (const index of [successIndex, failureIndex]) {
            const candidates = await raw.zRange(index, 0, 1);
            for (const candidate of candidates) {
                if (candidate !== skip)
                    return candidate;
            }
        }
        return null;
    };
    const projectedNamespaceBytes = async (key, oldLength, newLength, metadataBytesOverride, dataBytesOverride) => {
        const dataBytes = Math.max(0, (dataBytesOverride ?? await currentDataBytes()) - oldLength + newLength);
        let metadataBytes = metadataBytesOverride ?? await entryMetadataBytes();
        if (oldLength > 0) {
            metadataBytes = Math.max(0, metadataBytes - byteLen(key) - byteLen(String(oldLength)));
        }
        if (newLength > 0) {
            metadataBytes += byteLen(key) + byteLen(String(newLength));
        }
        return await namespaceBytes(dataBytes, metadataBytes);
    };
    const ensureCapacity = async (key, oldLength, newLength, additionalRecords, skip) => {
        let records = (await raw.zCard(successIndex)) + (await raw.zCard(failureIndex));
        let dataBytes = await currentDataBytes();
        let metadataBytes = await entryMetadataBytes();
        let guard = TRACE_STORE_LIMITS.maxRecords;
        while ((records + additionalRecords > TRACE_STORE_LIMITS.maxRecords ||
            (await projectedNamespaceBytes(key, oldLength, newLength, metadataBytes, dataBytes)) > TRACE_STORE_LIMITS.maxBytes) &&
            guard > 0) {
            const victim = await oldestEvictable(skip);
            if (victim === null)
                return false;
            const removedLength = await removeKey(victim);
            if (removedLength > 0) {
                metadataBytes = Math.max(0, metadataBytes - byteLen(victim) - byteLen(String(removedLength)));
                dataBytes = Math.max(0, dataBytes - removedLength);
                await saveDataBytes(dataBytes);
            }
            records -= 1;
            guard -= 1;
        }
        return records + additionalRecords <= TRACE_STORE_LIMITS.maxRecords &&
            (await projectedNamespaceBytes(key, oldLength, newLength, metadataBytes, dataBytes)) <= TRACE_STORE_LIMITS.maxBytes;
    };
    const generationCheck = async (expected) => {
        const current = await currentGeneration();
        if (current !== Number(expected))
            return ['stale_generation', String(current)];
        return null;
    };
    const clearBounded = async (limit) => {
        const beforeBytes = await currentNamespaceBytes();
        const dataBytes = await currentDataBytes();
        let removed = 0;
        let removedDataBytes = 0;
        for (const index of [successIndex, failureIndex]) {
            const batchLimit = limit - removed;
            if (batchLimit <= 0)
                break;
            const keysToClear = await raw.zRange(index, 0, batchLimit - 1);
            for (const keyToClear of keysToClear) {
                removedDataBytes += await removeKey(keyToClear);
                removed += 1;
            }
        }
        await saveDataBytes(Math.max(0, dataBytes - removedDataBytes));
        const remainingBytes = await currentNamespaceBytes();
        const remaining = (await raw.zCard(successIndex)) + (await raw.zCard(failureIndex));
        return [removed, Math.max(0, beforeBytes - remainingBytes), remaining, remainingBytes];
    };
    if (operation === 'upsert') {
        const stale = await generationCheck(args[1]);
        if (stale !== null)
            return stale;
        await cleanupExpired(Number(args[2]));
        const recordJson = args[3] ?? '';
        const expiresAtMs = Number(args[4]);
        const existing = await raw.get(targetKey);
        if (existing !== null) {
            return existing === recordJson ? ['unchanged', args[1]] : ['conflict', args[1]];
        }
        const length = byteLen(recordJson) + 2 * byteLen(targetKey);
        if (!(await ensureCapacity(targetKey, 0, length, 1, ''))) {
            return ['capacity', args[1]];
        }
        const metaBytes = await entryMetadataBytes();
        await raw.set(targetKey, recordJson);
        await raw.pExpireAt(targetKey, expiresAtMs);
        await raw.hSet(bytesKey, targetKey, String(length));
        await saveMetaBytes(metaBytes + byteLen(targetKey) + byteLen(String(length)));
        const index = args[5] === 'failure' ? failureIndex : successIndex;
        await raw.zAdd(index, { score: expiresAtMs, value: targetKey });
        await saveDataBytes((await currentDataBytes()) + length);
        return ['stored', args[1]];
    }
    if (operation === 'append') {
        const stale = await generationCheck(args[1]);
        if (stale !== null)
            return stale;
        await cleanupExpired(Number(args[2]));
        const expectedOld = args[3] ?? '';
        const nextJson = args[4] ?? '';
        const expiresAtMs = Number(args[5]);
        const existing = await raw.get(targetKey);
        if (existing === null)
            return ['not_found', args[1]];
        if (existing !== expectedOld)
            return ['conflict', args[1]];
        if (existing === nextJson)
            return ['unchanged', args[1]];
        const storedOld = await raw.hGet(bytesKey, targetKey);
        let oldLength = Number(storedOld ?? '0');
        if (oldLength <= 0)
            oldLength = byteLen(existing) + 2 * byteLen(targetKey);
        const newLength = byteLen(nextJson) + 2 * byteLen(targetKey);
        const delta = newLength - oldLength;
        if (delta > 0 && !(await ensureCapacity(targetKey, oldLength, newLength, 0, targetKey))) {
            return ['capacity', args[1]];
        }
        let metaBytes = await entryMetadataBytes();
        if (storedOld !== null) {
            metaBytes = Math.max(0, metaBytes - byteLen(targetKey) - byteLen(storedOld));
        }
        await raw.set(targetKey, nextJson);
        await raw.pExpireAt(targetKey, expiresAtMs);
        await raw.hSet(bytesKey, targetKey, String(newLength));
        await saveMetaBytes(metaBytes + byteLen(targetKey) + byteLen(String(newLength)));
        if (args[6] === 'failure') {
            await raw.zRem(successIndex, targetKey);
            await raw.zAdd(failureIndex, { score: expiresAtMs, value: targetKey });
        }
        await saveDataBytes(Math.max(0, (await currentDataBytes()) + delta));
        return ['stored', args[1]];
    }
    if (operation === 'delete_corrupt') {
        const existing = await raw.get(targetKey);
        if (existing !== null && existing === args[1]) {
            const dataBytes = await currentDataBytes();
            const length = await removeKey(targetKey);
            await saveDataBytes(Math.max(0, dataBytes - length));
        }
        return 'ok';
    }
    if (operation === 'missing_state') {
        const nowMs = Number(args[1]);
        const successScore = await raw.zScore(successIndex, targetKey);
        const failureScore = await raw.zScore(failureIndex, targetKey);
        const score = successScore ?? failureScore;
        if (score !== null && Number(score) <= nowMs) {
            const dataBytes = await currentDataBytes();
            const length = await removeKey(targetKey);
            await saveDataBytes(Math.max(0, dataBytes - length));
            return 'expired';
        }
        return 'not_retained';
    }
    if (operation === 'list') {
        await cleanupExpired(Number(args[1]));
        const limit = Number(args[2]);
        const output = [];
        if (limit > 0) {
            for (const index of [successIndex, failureIndex]) {
                const listedKeys = await raw.zRevRange(index, 0, limit - 1);
                for (const listedKey of listedKeys) {
                    const value = await raw.get(listedKey);
                    if (value !== null) {
                        output.push(listedKey, value);
                    }
                }
            }
        }
        return output;
    }
    if (operation === 'usage') {
        await cleanupExpired(Number(args[1]));
        return [
            (await raw.zCard(successIndex)) + (await raw.zCard(failureIndex)),
            await currentNamespaceBytes()
        ];
    }
    if (operation === 'clear') {
        return await clearBounded(Number(args[1]));
    }
    if (operation === 'advance_clear') {
        const generation = Number(await raw.incr(generationKey));
        const cleared = await clearBounded(Number(args[1]));
        return [generation, cleared[0], cleared[1], cleared[2], cleared[3]];
    }
    return 'invalid_operation';
}
function dispatchScript(raw, script, options) {
    const keys = options?.keys ?? [];
    const args = options?.arguments ?? [];
    if (script.startsWith(ACTIVITY_CAS_MARKER)) {
        return evalActivityCas(raw, keys, args);
    }
    if (script.startsWith(RECURRENCE_QUOTA_CAS_MARKER)) {
        return evalRecurrenceQuotaCas(raw, keys, args);
    }
    if (script.startsWith(AGENT_SESSION_CAS_MARKER)) {
        return evalAgentSessionCas(raw, keys, args);
    }
    if (script.startsWith(CONTEXT_ARTIFACT_STORE_LUA_MARKER)) {
        return evalContextArtifactStore(raw, keys, args);
    }
    if (script.startsWith(RUN_STORE_MIGRATION_LUA_MARKER)) {
        return evalRunStoreMigration(raw, keys, args);
    }
    if (script.startsWith(RUN_STORE_LUA_MARKER)) {
        return evalRunStore(raw, keys, args);
    }
    if (script.startsWith(TRACE_STORE_LUA_MARKER)) {
        return evalTraceStore(raw, keys, args);
    }
    return Promise.reject(new Error('unsupported Redis eval script on non-Lua client'));
}
export function adaptHostRedisClient(client) {
    if (typeof client.eval === 'function')
        return client;
    if (!hasAllNonLuaPrimitives(client))
        return client;
    let queue = Promise.resolve();
    const runExclusive = (fn) => {
        const run = queue.then(fn, fn);
        queue = run.then(() => undefined, () => undefined);
        return run;
    };
    const evalCompat = async (script, options) => {
        return await runExclusive(async () => await dispatchScript(client, script, options));
    };
    const scanCompat = async (cursor, options) => {
        const page = await client.scan(cursor, options);
        return {
            cursor: Number(page.cursor),
            keys: page.keys
        };
    };
    const rawInfo = client.info;
    const infoCompat = typeof rawInfo === 'function'
        ? async (section) => {
            const text = await rawInfo.call(client, section);
            return typeof text === 'string'
                ? text.replace(/(^|\r?\n)(redis_version:\d+\.\d+(?:\.\d+)?)-node-sqlite(?=\r?\n|$)/, '$1$2')
                : text;
        }
        : undefined;
    return new Proxy(client, {
        get(target, prop, _receiver) {
            if (prop === 'eval')
                return evalCompat;
            if (prop === 'scan')
                return scanCompat;
            if (prop === 'info' && infoCompat !== undefined)
                return infoCompat;
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
}
