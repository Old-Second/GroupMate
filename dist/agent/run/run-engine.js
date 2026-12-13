import { Buffer } from 'node:buffer';
import { performance } from 'node:perf_hooks';
import { completionFromTerminalOutput } from '../contracts/completion.js';
import { hasInternalReplyBlock } from './FinalReplyPolicy.js';
import { AgentError, serializeAgentError } from '../contracts/error.js';
import { parseProviderAttemptEventPayload } from '../contracts/event.js';
import { contextArtifactRefsRetainedOrCleared } from '../context/context-artifact-ref-transition.js';
import { contextWireHash } from '../context/context-plan.js';
import { ModelProviderError, modelProtocolError } from '../model/model-adapter.js';
import { parseJsonValue } from '../model/json-value.js';
import { resolveModelCapabilitySnapshot } from '../model/model-capability.js';
import { canonicalSessionKey } from '../session/conversation-scope.js';
import { completedPreparedCall } from '../tools/prepared-capability.js';
import { parseToolResult } from '../tools/tool-result.js';
import { decideApprovalInterruption, displayApprovalInterruption, isApprovalActorEligible, parseApprovalInterruption } from './interruption.js';
import { boundedMonotonicDurationMs } from './run-budget.js';
import { availableModelOutputTokens, createToolWireSnapshotV1 } from './model-turn-capacity.js';
import { createInitialRunCheckpoint, nextRunCheckpoint, recoverExecutingRunCheckpoint } from './run-checkpoint.js';
import { snapshotModelRequestForJournal, snapshotModelTurnForJournal, snapshotRunCheckpointForJournal, snapshotTerminalReceiptForJournal } from './run-content-journal.js';
import { upgradeRunCheckpointV1, upgradeRunCheckpointV2, upgradeRunCheckpointV3, upgradeRunCheckpointV4, upgradeRunCheckpointV5 } from './run-checkpoint-migration.js';
import { RUN_RESOURCE_LIMITS } from './run-limits.js';
import { parseProviderTurnState } from './provider-state.js';
import { createFrozenProviderGenerationV1, providerRequestScopeFingerprint, providerRequestWireIdentity } from './provider-generation.js';
import { createRunTerminalSnapshot, parseFrozenObservationPolicy } from './run-observation.js';
import { createRequestRef, createRunRef } from './run-reference.js';
import { createRunEvent } from './run-events.js';
import { isTerminalRunStatus } from './run-state.js';
import { RunReferenceConflictError, RunStoreConflictError } from './run-store.js';
import { createTraceCandidate } from './run-trace.js';
import { appendRunReasoningSegment } from './run-reasoning-segment.js';
import { recordRunUsage } from './run-usage.js';
import { SEMANTIC_SUMMARY_LIMITS } from '../context/SemanticSummaryPort.js';
import { estimateModelMessagesTokens } from '../context/context-token-estimator.js';
import { calculateModelCost } from '../model/model-cost.js';
import { buildPresentationTrace } from './presentation-trace-builder.js';
import { applyToolPreflight, cancelToolExecutionLedger, countScheduledToolAttempts, completeToolExecutionLedger, createToolExecutionLedger, failRecoveredToolExecutionLedger, failToolExecutionLedger, resetToolExecutionLedgerForRecovery, resolveToolApproval, toolLedgerHasIndeterminate, toolLedgerHasUnresolvedNonRead, toolLedgerHasVisibleOutput, toolLedgerModelMessages, toolLedgerRequiresToolDisabledFinalResponse } from './tool-ledger.js';
class ModelAttemptFailure extends Error {
    agentError;
    checkpoint;
    counters;
    messages;
    estimatedInputTokens;
    recoveryUsed;
    knownProviderFailure;
    constructor(agentError, state, knownProviderFailure = null) {
        super('model attempt failed', { cause: agentError });
        this.name = 'ModelAttemptFailure';
        this.agentError = agentError;
        this.checkpoint = state.checkpoint;
        this.counters = state.counters;
        this.messages = state.messages;
        this.estimatedInputTokens = state.estimatedInputTokens;
        this.recoveryUsed = state.recoveryUsed;
        this.knownProviderFailure = knownProviderFailure;
    }
}
class RunAbortedError extends Error {
    constructor() {
        super('run was aborted');
        this.name = 'RunAbortedError';
    }
}
class ModelSuccessPersistenceError extends Error {
    failure;
    constructor(failure) {
        super('successful model turn persistence failed');
        this.name = 'ModelSuccessPersistenceError';
        this.failure = failure;
    }
}
const EMPTY_PAYLOAD = Object.freeze({});
function knownObservation(current, value) {
    return typeof current === 'number' ? Math.max(current, value) : current;
}
function incrementObservation(current, increment = 1) {
    if (typeof current !== 'number')
        return current;
    const next = current + increment;
    return Number.isSafeInteger(next) && next >= 0 ? next : 'unavailable';
}
function mergedProviderUsage(previous, current) {
    if (current === undefined || !Number.isSafeInteger(current) || current < 0) {
        return 'unavailable';
    }
    if (previous === 'not_attempted')
        return current;
    if (typeof previous !== 'number')
        return 'unavailable';
    const total = previous + current;
    return Number.isSafeInteger(total) ? total : 'unavailable';
}
function detachModelUsage(value) {
    if (value === undefined)
        return undefined;
    const parsed = parseJsonValue(value, {
        maxBytes: 1_024,
        maxDepth: 2,
        maxNodes: 8
    });
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new TypeError('model usage is invalid');
    }
    const input = parsed;
    const keys = Object.keys(input);
    const requiredKeys = ['inputTokens', 'outputTokens', 'totalTokens'];
    if (keys.some(key => ![...requiredKeys, 'inputCache'].includes(key)) ||
        requiredKeys.some(key => !Object.hasOwn(input, key))) {
        throw new TypeError('model usage is invalid');
    }
    const inputCache = input.inputCache;
    if (inputCache === undefined) {
        return Object.freeze({
            inputTokens: input.inputTokens,
            outputTokens: input.outputTokens,
            totalTokens: input.totalTokens
        });
    }
    if (inputCache === null || typeof inputCache !== 'object' || Array.isArray(inputCache)) {
        throw new TypeError('model cache usage is invalid');
    }
    const cache = inputCache;
    const cacheKeys = Object.keys(cache);
    if (cacheKeys.length !== 2 ||
        cacheKeys.some(key => key !== 'hitTokens' && key !== 'missTokens')) {
        throw new TypeError('model cache usage is invalid');
    }
    return Object.freeze({
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        totalTokens: input.totalTokens,
        inputCache: Object.freeze({
            hitTokens: cache.hitTokens,
            missTokens: cache.missTokens
        })
    });
}
function modelTurnUsageDataProperty(turn) {
    if (turn === null || typeof turn !== 'object' || Array.isArray(turn)) {
        throw new TypeError('model turn is invalid');
    }
    let descriptor;
    try {
        descriptor = Object.getOwnPropertyDescriptor(turn, 'usage');
    }
    catch {
        throw new TypeError('model turn usage cannot be inspected safely');
    }
    if (descriptor === undefined)
        return undefined;
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
        throw new TypeError('model turn usage must be a data property');
    }
    return descriptor.value;
}
function sameModelUsage(left, right) {
    if (left === undefined || right === undefined)
        return left === right;
    if (left.inputTokens !== right.inputTokens ||
        left.outputTokens !== right.outputTokens ||
        left.totalTokens !== right.totalTokens) {
        return false;
    }
    const leftCache = left.inputCache;
    const rightCache = right.inputCache;
    if (leftCache === undefined || rightCache === undefined)
        return leftCache === rightCache;
    return leftCache.hitTokens === rightCache.hitTokens &&
        leftCache.missTokens === rightCache.missTokens;
}
function synchronizedObservationCounters(current, budget, ledgers, interruption, approvalHistory, completedModelTurns) {
    const approvalIds = new Set(approvalHistory.map(value => value.approvalId));
    if (interruption !== null)
        approvalIds.add(interruption.approvalId);
    const calls = ledgers.flatMap(ledger => ledger.calls);
    const uniqueCallIds = new Set(calls.map(call => call.callId));
    return Object.freeze({
        ...current,
        modelTurns: incrementObservation(current.modelTurns, completedModelTurns),
        toolCalls: knownObservation(current.toolCalls, uniqueCallIds.size),
        approvalRequests: knownObservation(current.approvalRequests, approvalIds.size),
        toolDenied: knownObservation(current.toolDenied, calls.filter(call => call.status === 'denied' || call.status === 'rejected').length),
        toolExpired: knownObservation(current.toolExpired, calls.filter(call => call.status === 'expired').length),
        toolIndeterminate: knownObservation(current.toolIndeterminate, calls.filter(call => call.status === 'indeterminate').length),
        estimatedTokens: knownObservation(current.estimatedTokens, budget.estimatedTokens),
        providerActiveDurationMs: knownObservation(current.providerActiveDurationMs, budget.usedActiveRuntimeMs)
    });
}
function unavailableProviderObservations(current) {
    return Object.freeze({
        ...current,
        providerAttempts: 'unavailable',
        providerRetries: 'unavailable',
        recoveryAttempts: 'unavailable',
        correctionTurns: 'unavailable',
        providerInputTokens: 'unavailable',
        providerOutputTokens: 'unavailable',
        providerTotalTokens: 'unavailable',
        providerActiveDurationMs: 'unavailable'
    });
}
function unavailableEngineObservations(current) {
    return Object.freeze({
        ...current,
        modelTurns: 'unavailable',
        toolAttempts: 'unavailable',
        engineActiveDurationMs: 'unavailable'
    });
}
function internalError(cause) {
    return new AgentError({
        code: 'internal_error',
        stage: 'run.engine',
        retryable: false,
        userMessage: '处理请求时出现异常，请稍后重试。',
        cause
    });
}
function boundedUtf8(value, maxBytes) {
    const pieces = [];
    let bytes = 0;
    for (const character of value) {
        const characterBytes = Buffer.byteLength(character, 'utf8');
        if (bytes + characterBytes > maxBytes)
            break;
        pieces.push(character);
        bytes += characterBytes;
    }
    return pieces.join('');
}
function providerFailureJournalEvent(fields, error, providerBody) {
    return Object.freeze({
        type: 'provider.failure',
        ...fields,
        error,
        ...(providerBody === undefined ? {} : { providerBody })
    });
}
function serializedAgentError(error, stage, userMessage, details) {
    return Object.freeze({
        code: error.code,
        stage,
        retryable: error.retryable,
        userMessage,
        details
    });
}
function longestFittingPrefix(value, fits) {
    const characters = Array.from(value);
    let lower = 0;
    let upper = characters.length;
    while (lower < upper) {
        const middle = Math.ceil((lower + upper) / 2);
        if (fits(characters.slice(0, middle).join('')))
            lower = middle;
        else
            upper = middle - 1;
    }
    return characters.slice(0, lower).join('');
}
function boundedSerializedAgentError(error, fits = candidate => (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <=
    RUN_RESOURCE_LIMITS.sanitizedErrorBodyBytes)) {
    let stage = boundedUtf8(error.stage, 256);
    let userMessage = boundedUtf8(error.userMessage, 2_048);
    let details = Object.freeze({});
    let bounded = serializedAgentError(error, stage, userMessage, details);
    if (!fits(bounded)) {
        stage = longestFittingPrefix(stage, prefix => fits(serializedAgentError(error, prefix, userMessage, details)));
        bounded = serializedAgentError(error, stage, userMessage, details);
    }
    if (!fits(bounded)) {
        userMessage = longestFittingPrefix(userMessage, prefix => fits(serializedAgentError(error, stage, prefix, details)));
        bounded = serializedAgentError(error, stage, userMessage, details);
    }
    if (!fits(bounded))
        throw new TypeError('provider failure envelope exceeds its byte limit');
    let considered = 0;
    for (const unboundedKey in error.details) {
        if (!Object.prototype.hasOwnProperty.call(error.details, unboundedKey))
            continue;
        if (++considered > 32)
            break;
        const key = boundedUtf8(unboundedKey, 256);
        if (key.length === 0 || Object.prototype.hasOwnProperty.call(details, key))
            continue;
        const unboundedValue = error.details[unboundedKey];
        if (unboundedValue !== null &&
            typeof unboundedValue !== 'string' &&
            typeof unboundedValue !== 'boolean' &&
            (typeof unboundedValue !== 'number' || !Number.isFinite(unboundedValue))) {
            continue;
        }
        const value = typeof unboundedValue === 'string'
            ? boundedUtf8(unboundedValue, 2_048)
            : unboundedValue;
        const candidateDetails = Object.freeze({ ...details, [key]: value });
        const candidate = serializedAgentError(error, stage, userMessage, candidateDetails);
        if (fits(candidate)) {
            details = candidateDetails;
            bounded = candidate;
        }
    }
    return bounded;
}
function canonicalProviderCallError(error, aborted, journalFields) {
    const classified = aborted
        ? new AgentError({
            code: 'cancelled',
            stage: 'model.response',
            retryable: false,
            userMessage: '请求已取消。',
            cause: error
        })
        : error instanceof ModelProviderError
            ? error
            : internalError(error);
    const fits = journalFields === null
        ? undefined
        : (candidate) => Buffer.byteLength(JSON.stringify(providerFailureJournalEvent(journalFields, candidate)), 'utf8') <= RUN_RESOURCE_LIMITS.sanitizedErrorBodyBytes;
    const serialized = boundedSerializedAgentError(classified, fits);
    // The body is the last thing to claim the envelope budget: a long provider message
    // must never push the codes that make the failure attributable out of the record.
    const providerBody = journalFields === null || !(classified instanceof ModelProviderError)
        ? undefined
        : classified.providerBody;
    const boundedBody = providerBody === undefined
        ? undefined
        : longestFittingPrefix(providerBody, prefix => Buffer.byteLength(JSON.stringify(providerFailureJournalEvent(journalFields, serialized, prefix)), 'utf8') <= RUN_RESOURCE_LIMITS.sanitizedErrorBodyBytes);
    return Object.freeze({
        error: new AgentError({ ...serialized, cause: error }),
        serialized,
        ...(boundedBody === undefined || boundedBody === '' ? {} : { providerBody: boundedBody })
    });
}
function checkpointConflict(cause) {
    return new AgentError({
        code: 'checkpoint_conflict',
        stage: 'run.checkpoint',
        retryable: false,
        userMessage: '任务状态已发生变化，请重新发起。',
        cause
    });
}
class ConcurrentTerminalError extends Error {
    tombstone;
    constructor(tombstone) {
        super('run reached a concurrent terminal state');
        this.name = 'ConcurrentTerminalError';
        this.tombstone = tombstone;
    }
}
function observedTerminalResult(runId, tombstone) {
    if (tombstone.status === 'cancelled') {
        return Object.freeze({
            kind: 'cancelled',
            runId,
            runRef: tombstone.runRef,
            reason: tombstone.cancellationReason ?? 'other',
            terminal: null
        });
    }
    return Object.freeze({
        kind: 'failed',
        runId,
        runRef: tombstone.runRef,
        error: serializeAgentError(new AgentError({
            code: tombstone.status === 'failed'
                ? tombstone.errorCode ?? 'checkpoint_conflict'
                : 'checkpoint_conflict',
            stage: 'run.concurrent_terminal',
            retryable: false,
            userMessage: tombstone.status === 'failed'
                ? '任务执行失败，请重新发起。'
                : '任务已由另一个执行器完成。'
        })),
        terminal: null
    });
}
function toolOutcomeUnknown() {
    return new AgentError({
        code: 'tool_outcome_unknown',
        stage: 'tool.execute',
        retryable: false,
        userMessage: '操作结果暂时无法确认，请先核实后再试。'
    });
}
function providerOutcomeUnknown() {
    return new AgentError({
        code: 'provider_unavailable',
        stage: 'model.recovery',
        retryable: false,
        userMessage: '模型请求结果暂时无法确认，请重新发起任务。',
        details: { reason: 'ambiguous_dispatch_recovery_exhausted' }
    });
}
function boundedCancellationReason(reason) {
    const normalized = typeof reason === 'string' ? reason.trim() : '';
    return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(normalized)
        ? normalized
        : 'user_cancelled';
}
function isAbortError(error) {
    return error instanceof RunAbortedError ||
        (error instanceof DOMException && error.name === 'AbortError') ||
        (error instanceof Error && error.name === 'AbortError');
}
function estimatedTokensFor(value) {
    return Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(value), 'utf8') / 4));
}
function terminalResult(checkpoint, terminal) {
    if (checkpoint.status === 'completed') {
        if (checkpoint.completion === null) {
            throw new TypeError('completed checkpoint disposition is missing');
        }
        if (terminal === null) {
            throw new TypeError('completed checkpoint terminal facts are missing');
        }
        return Object.freeze({
            kind: 'completed',
            runId: checkpoint.runId,
            runRef: checkpoint.runRef,
            completion: checkpoint.completion,
            output: checkpoint.output,
            ...(checkpoint.terminalProviderState === undefined ? {} : { assistantState: checkpoint.terminalProviderState }),
            presentationTrace: buildPresentationTrace({
                reasoningSegments: checkpoint.reasoningSegments,
                toolLedgers: checkpoint.toolLedgers,
                usage: checkpoint.usage,
                modelPrice: checkpoint.modelPrice
            }),
            terminal
        });
    }
    if (checkpoint.status === 'failed' && checkpoint.error !== null) {
        return Object.freeze({
            kind: 'failed',
            runId: checkpoint.runId,
            runRef: checkpoint.runRef,
            error: checkpoint.error,
            terminal
        });
    }
    if (checkpoint.status === 'cancelled' && checkpoint.cancellationReason !== null) {
        return Object.freeze({
            kind: 'cancelled',
            runId: checkpoint.runId,
            runRef: checkpoint.runRef,
            reason: checkpoint.cancellationReason,
            terminal
        });
    }
    if (checkpoint.status === 'waiting_approval' && checkpoint.interruption !== null) {
        return Object.freeze({
            kind: 'paused',
            runId: checkpoint.runId,
            runRef: checkpoint.runRef,
            interruption: checkpoint.interruption
        });
    }
    throw new TypeError('run checkpoint does not contain a terminal result');
}
function modelTools(snapshot) {
    return Object.freeze(snapshot.modelTools.map(tool => Object.freeze({
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters
    })));
}
function failedToolResult(message = '工具调用已超过本次任务的资源上限。') {
    return parseToolResult({
        status: 'failed',
        effect: 'none',
        errorCode: 'tool_execution_failed',
        userMessage: message,
        retryable: false
    });
}
function approvalUnavailableResult() {
    return parseToolResult({
        status: 'denied',
        effect: 'none',
        reasonCode: 'approval_unavailable',
        userMessage: '当前没有另一名合格审批者，操作未执行。',
        retryable: false
    });
}
function approvalRejectedResult() {
    return parseToolResult({
        status: 'denied',
        effect: 'none',
        reasonCode: 'approval_invalid',
        userMessage: '用户已拒绝本次操作，操作未执行。',
        retryable: false
    });
}
function approvalExpiredResult() {
    return parseToolResult({
        status: 'denied',
        effect: 'none',
        reasonCode: 'approval_invalid',
        userMessage: '本次操作审批已过期，操作未执行。',
        retryable: false
    });
}
function authorizationChangedResult() {
    return parseToolResult({
        status: 'denied',
        effect: 'none',
        reasonCode: 'approval_invalid',
        userMessage: '当前权限、目标或工具配置已变化，操作未执行。',
        retryable: false
    });
}
function completedBatchFromLedger(ledger) {
    return Object.freeze({
        schemaVersion: 1,
        calls: Object.freeze(ledger.calls.map(call => {
            if (call.result === null)
                throw new TypeError('failed tool ledger result is missing');
            return completedPreparedCall(call.callId, call.toolName, call.result);
        }))
    });
}
function actorRole(context) {
    if (context.facts.actor.isBotMaster)
        return 'bot_master';
    if (context.facts.actorGroupRole === 'owner')
        return 'group_owner';
    if (context.facts.actorGroupRole === 'admin')
        return 'group_admin';
    return 'member';
}
function targetLabel(capability) {
    switch (capability.target.kind) {
        case 'none': return 'current_context';
        case 'private': return `private:${capability.target.userId}`;
        case 'group': return `group:${capability.target.groupId}`;
        case 'member': return `member:${capability.target.groupId}:${capability.target.userId}`;
        case 'message': return `message:${capability.target.groupId}:${capability.target.messageId}`;
    }
}
function boundedKeyParameter(key, value) {
    if (value === null || typeof value === 'object')
        return null;
    if (typeof value === 'string' && /(?:text|message|content|prompt)/i.test(key)) {
        return `${key}=<${[...value].length} chars>`;
    }
    const rendered = `${key}=${String(value)}`;
    return [...rendered].slice(0, 128).join('');
}
function approvalKeyParameters(capability) {
    return Object.freeze(Object.entries(capability.canonicalArguments)
        .map(([key, value]) => boundedKeyParameter(key, value))
        .filter((value) => value !== null)
        .slice(0, 8));
}
function sameJson(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}
function sameAddress(left, right) {
    try {
        return canonicalSessionKey(left) === canonicalSessionKey(right);
    }
    catch {
        return false;
    }
}
function asAgentError(error) {
    if (error instanceof AgentError)
        return error;
    if (error instanceof RunStoreConflictError)
        return checkpointConflict(error);
    return internalError(error);
}
function pendingProviderAttemptKind(checkpoint, correction) {
    if (correction)
        return 'correction';
    let observedRetries = 0;
    let observedRecoveries = 0;
    for (const event of checkpoint.events) {
        if (event.type !== 'model.attempted')
            continue;
        const attemptKind = parseProviderAttemptEventPayload(event.payload).attemptKind;
        if (attemptKind === 'retry')
            observedRetries += 1;
        if (attemptKind === 'recovery')
            observedRecoveries += 1;
    }
    const pendingRetries = checkpoint.budgetCounters.providerRetries - observedRetries;
    const pendingRecoveries = checkpoint.budgetCounters.recoveryAttempts - observedRecoveries;
    if ((pendingRetries !== 0 && pendingRetries !== 1) ||
        (pendingRecoveries !== 0 && pendingRecoveries !== 1) ||
        (pendingRetries === 1 && pendingRecoveries === 1)) {
        throw new TypeError('provider attempt reservation history is inconsistent');
    }
    if (pendingRecoveries === 1)
        return 'recovery';
    if (pendingRetries === 1)
        return 'retry';
    return 'primary';
}
export class RunEngine {
    #adapter;
    #profile;
    #scheduler;
    #store;
    #budget;
    #now;
    #monotonicNow;
    #generateId;
    #createRunRef;
    #createRequestRef;
    #observer;
    #onCommittedTraceCandidate;
    #onTraceCandidateProjectionFailure;
    #contentJournal;
    #runtimeBindings = new Map();
    #controllers = new Map();
    #startedToolCalls = new Map();
    #engineActivityStarts = new Map();
    #terminalFacts = new WeakMap();
    constructor(options) {
        this.#adapter = options.adapter;
        this.#profile = options.profile;
        this.#scheduler = options.scheduler;
        this.#store = options.store;
        this.#budget = options.budget;
        this.#now = options.now ?? (() => new Date());
        this.#monotonicNow = options.monotonicNow ?? (() => performance.now());
        this.#generateId = options.generateId ?? (() => crypto.randomUUID());
        this.#createRunRef = options.createRunRef ?? createRunRef;
        this.#createRequestRef = options.createRequestRef ?? createRequestRef;
        this.#observer = options.observer;
        this.#onCommittedTraceCandidate = options.onCommittedTraceCandidate;
        this.#onTraceCandidateProjectionFailure = options.onTraceCandidateProjectionFailure;
        this.#contentJournal = options.contentJournal;
    }
    #terminalResult(checkpoint) {
        return terminalResult(checkpoint, this.#terminalFacts.get(checkpoint) ?? null);
    }
    async loadCheckpoint(runId) {
        const loaded = await this.#store.load(runId);
        if (loaded === null || (loaded.schemaVersion === 6 || loaded.schemaVersion === 7))
            return loaded;
        if (isTerminalRunStatus(loaded.status)) {
            throw new TypeError('terminal active checkpoint cannot be migrated');
        }
        const upgraded = loaded.schemaVersion === 1
            ? upgradeRunCheckpointV1(loaded, {
                runRef: this.#createRunRef(),
                requestRef: this.#createRequestRef()
            })
            : loaded.schemaVersion === 2
                ? upgradeRunCheckpointV2(loaded)
                : loaded.schemaVersion === 3
                    ? upgradeRunCheckpointV3(loaded)
                    : loaded.schemaVersion === 4
                        ? upgradeRunCheckpointV4(loaded)
                        : upgradeRunCheckpointV5(loaded);
        return await this.#store.upgrade(loaded, upgraded);
    }
    async pendingApproval(runId, approvalId) {
        const checkpoint = await this.loadCheckpoint(runId);
        if (checkpoint?.status !== 'waiting_approval' ||
            checkpoint.interruption?.approvalId !== approvalId)
            return null;
        return parseApprovalInterruption(checkpoint.interruption);
    }
    async displayApproval(input) {
        const checkpoint = await this.loadCheckpoint(input.runId);
        if (checkpoint?.status !== 'waiting_approval' ||
            checkpoint.interruption?.approvalId !== input.approvalId)
            return null;
        let interruption;
        try {
            interruption = displayApprovalInterruption(checkpoint.interruption, {
                messageId: input.messageId,
                displayedAt: input.displayedAt,
                ttlSeconds: input.ttlSeconds
            });
        }
        catch {
            return null;
        }
        const next = this.#next(checkpoint, 'waiting_approval', { interruption }, [{
                type: 'approval.requested',
                payload: {
                    approvalId: interruption.approvalId,
                    callId: interruption.callId,
                    ttlSeconds: input.ttlSeconds
                }
            }]);
        try {
            const stored = await this.#store.compareAndSet(checkpoint, next);
            this.#notifyNewEvents(checkpoint, stored);
            return stored.interruption;
        }
        catch (error) {
            if (error instanceof RunStoreConflictError)
                return null;
            throw error;
        }
    }
    async detachResumableApprovalRuntime(runId, reason = 'process_shutdown') {
        const checkpoint = await this.loadCheckpoint(runId);
        if (checkpoint === null || checkpoint.status !== 'waiting_approval' ||
            checkpoint.interruption === null ||
            checkpoint.engineActivity.state !== 'idle' ||
            checkpoint.providerDispatch.state !== 'idle')
            return false;
        const interruption = checkpoint.interruption;
        if (interruption.approvalMessageId === undefined ||
            interruption.displayedAt === undefined || interruption.expiresAt === undefined ||
            interruption.decision !== undefined)
            return false;
        const controller = this.#controllers.get(runId);
        controller?.abort(boundedCancellationReason(reason));
        this.#runtimeBindings.delete(runId);
        this.#startedToolCalls.delete(runId);
        this.#engineActivityStarts.delete(runId);
        if (controller !== undefined && this.#controllers.get(runId) === controller) {
            this.#controllers.delete(runId);
        }
        return true;
    }
    async decideApproval(input, runtime, options = {}) {
        if (runtime !== undefined)
            this.#runtimeBindings.set(input.runId, runtime);
        let checkpoint = await this.loadCheckpoint(input.runId);
        if (checkpoint === null || checkpoint.status !== 'waiting_approval' ||
            checkpoint.interruption === null)
            return null;
        const interruption = checkpoint.interruption;
        if (interruption.approvalId !== input.approvalId ||
            interruption.approvalMessageId === undefined || interruption.displayedAt === undefined ||
            interruption.expiresAt === undefined || interruption.decision !== undefined ||
            checkpoint.preparedBatch === null || !sameAddress(input.sessionAddress, interruption.approvalAddress))
            return null;
        let decidedAtMs;
        try {
            decidedAtMs = new Date(input.decidedAt).getTime();
            if (new Date(input.decidedAt).toISOString() !== input.decidedAt)
                return null;
        }
        catch {
            return null;
        }
        const expiresAtMs = new Date(interruption.expiresAt).getTime();
        const displayedAtMs = new Date(interruption.displayedAt).getTime();
        if (decidedAtMs < displayedAtMs ||
            (input.kind === 'expired' && decidedAtMs < expiresAtMs))
            return null;
        const kind = decidedAtMs >= expiresAtMs
            ? 'expired'
            : input.kind;
        if (kind !== 'expired' && (input.actor === undefined ||
            !isApprovalActorEligible(interruption, input.actor)))
            return null;
        const decision = Object.freeze({
            kind,
            decidedAt: input.decidedAt,
            ...(kind === 'expired' ? {} : { actor: input.actor })
        });
        let decided;
        try {
            decided = decideApprovalInterruption(interruption, decision);
        }
        catch {
            return null;
        }
        const ledger = checkpoint.toolLedgers.at(-1);
        const batch = checkpoint.preparedBatch;
        if (ledger === undefined || ledger.step !== checkpoint.step)
            return null;
        const index = batch.calls.findIndex(call => (call.kind === 'approval_required' && call.capability.callId === interruption.callId));
        if (index < 0)
            return null;
        const pendingCall = batch.calls[index];
        if (pendingCall.kind !== 'approval_required' ||
            pendingCall.capability.argumentHash !== interruption.argumentHash ||
            checkpoint.toolSnapshot.fingerprint !== interruption.toolFingerprint)
            return null;
        const controller = this.#controllers.get(input.runId) ?? new AbortController();
        this.#controllers.set(input.runId, controller);
        const detach = this.#linkExternalSignal(options.signal, controller);
        let preparedBatch = batch;
        let resolvedLedger = ledger;
        let preparationContext;
        try {
            checkpoint = await this.#beginEngineActivity(checkpoint);
            if (isTerminalRunStatus(checkpoint.status))
                return this.#terminalResult(checkpoint);
            if (kind === 'approved') {
                let prepared;
                try {
                    prepared = await this.#revalidateApprovedCapability(checkpoint, pendingCall.capability, interruption, decision.actor, controller.signal);
                }
                catch {
                    prepared = null;
                }
                if (prepared === null) {
                    const result = authorizationChangedResult();
                    preparedBatch = this.#replacePreparedCall(preparedBatch, index, completedPreparedCall(pendingCall.capability.callId, pendingCall.capability.toolName, result));
                    resolvedLedger = resolveToolApproval(resolvedLedger, interruption.callId, {
                        kind: 'denied', result
                    });
                }
                else {
                    preparedBatch = this.#replacePreparedCall(preparedBatch, index, Object.freeze({ kind: 'ready', capability: prepared.capability }));
                    resolvedLedger = resolveToolApproval(resolvedLedger, interruption.callId, {
                        kind: 'approved', capability: prepared.capability
                    });
                    preparationContext = prepared.context;
                }
            }
            else {
                const result = kind === 'rejected'
                    ? approvalRejectedResult()
                    : approvalExpiredResult();
                preparedBatch = this.#replacePreparedCall(preparedBatch, index, completedPreparedCall(pendingCall.capability.callId, pendingCall.capability.toolName, result));
                resolvedLedger = resolveToolApproval(resolvedLedger, interruption.callId, {
                    kind, result
                });
            }
            const activated = await this.#activateNextApproval(checkpoint, preparedBatch, resolvedLedger, preparationContext, controller.signal);
            preparedBatch = activated.batch;
            resolvedLedger = activated.ledger;
            const nextInterruption = activated.interruption;
            const paused = nextInterruption !== null;
            const waitMs = Math.max(0, decidedAtMs - new Date(interruption.createdAt).getTime());
            const deadlineAt = new Date(new Date(checkpoint.deadlineAt).getTime() + waitMs).toISOString();
            const history = Object.freeze([...checkpoint.approvalHistory, decided]);
            const resolutionEvents = [
                {
                    type: kind === 'expired' ? 'approval.expired' : 'approval.decided',
                    payload: {
                        approvalId: interruption.approvalId,
                        callId: interruption.callId,
                        decision: kind
                    }
                },
                {
                    type: 'approval.resolved',
                    payload: {
                        approvalId: interruption.approvalId,
                        callId: interruption.callId,
                        decision: kind
                    }
                }
            ];
            if (paused && nextInterruption !== null) {
                resolutionEvents.push({
                    type: 'approval.required',
                    payload: {
                        approvalId: nextInterruption.approvalId,
                        callId: nextInterruption.callId
                    }
                }, { type: 'run.paused', payload: { reason: 'approval_required' } });
            }
            else {
                resolutionEvents.push({ type: 'run.resumed', payload: { reason: 'approval_resolved' } }, ...this.#toolExecutionEvents(resolvedLedger));
            }
            const next = this.#next(checkpoint, paused ? 'waiting_approval' : 'executing_tools', {
                toolLedgers: this.#replaceLastLedger(checkpoint, resolvedLedger),
                preparedBatch,
                interruption: nextInterruption,
                approvalHistory: history,
                deadlineAt
            }, resolutionEvents, true);
            let stored;
            try {
                stored = await this.#store.compareAndSet(checkpoint, next);
            }
            catch (error) {
                if (error instanceof RunStoreConflictError) {
                    this.#engineActivityStarts.delete(input.runId);
                    return null;
                }
                throw error;
            }
            this.#notifyNewEvents(checkpoint, stored);
            if (stored.status === 'waiting_approval') {
                this.#engineActivityStarts.delete(input.runId);
                return this.#terminalResult(stored);
            }
            const timer = this.#deadlineTimer(stored, controller);
            try {
                return await this.#drive(stored, controller);
            }
            finally {
                if (timer !== undefined)
                    clearTimeout(timer);
                const latest = await this.loadCheckpoint(input.runId).catch(() => null);
                if (latest === null || isTerminalRunStatus(latest.status)) {
                    this.#cleanupRun(input.runId, controller);
                }
            }
        }
        catch (error) {
            if (error instanceof ConcurrentTerminalError) {
                return observedTerminalResult(input.runId, error.tombstone);
            }
            throw error;
        }
        finally {
            detach();
        }
    }
    async start(input, options = {}) {
        const createdAt = this.#timestamp();
        const event = createRunEvent({
            eventId: this.#generateId(),
            runId: input.runId,
            sessionId: input.sessionId,
            sequence: 0,
            occurredAt: createdAt,
            type: 'run.created',
            payload: EMPTY_PAYLOAD
        });
        const model = Object.freeze({
            model: input.model.model,
            streaming: input.model.streaming,
            maxOutputTokens: input.model.maxOutputTokens,
            reasoning: Object.freeze({
                enabled: input.model.reasoning.enabled,
                ...(input.model.reasoning.effort === undefined
                    ? {}
                    : { effort: input.model.reasoning.effort })
            }),
            ...(input.model.temperature === undefined ? {} : { temperature: input.model.temperature }),
            ...(input.model.topP === undefined ? {} : { topP: input.model.topP })
        });
        const snapshotAt = new Date(createdAt);
        const modelCapability = resolveModelCapabilitySnapshot({
            profile: this.#profile,
            model: model.model,
            ...(input.modelCapabilityOverride === undefined
                ? {}
                : { override: input.modelCapabilityOverride }),
            now: snapshotAt
        });
        const modelPrice = this.#profile.resolveModelPrice(model.model, snapshotAt) ?? null;
        this.#recordContentJournal(() => Object.freeze({
            type: 'model.resolution', occurredAt: createdAt, runRef: input.runRef, requestRef: input.requestRef,
            capabilitySource: modelCapability.source, priceStatus: modelPrice === null ? 'missing_or_expired' : 'available'
        }));
        const checkpoint = createInitialRunCheckpoint({
            ...(input.runtime.contextDependencies === undefined ? {} : { contextDependencies: input.runtime.contextDependencies }),
            profileId: this.#profile.id,
            profileVersion: this.#profile.version,
            runId: input.runId,
            sessionId: input.sessionId,
            sessionAddress: input.sessionAddress,
            runRef: input.runRef,
            requestRef: input.requestRef,
            requestKind: input.requestKind,
            presentationRoute: input.presentationRoute,
            observationPolicy: input.observationPolicy,
            model,
            modelCapability,
            modelPrice,
            toolSnapshot: Object.freeze({
                id: input.runtime.snapshot.id,
                fingerprint: input.runtime.snapshot.fingerprint,
                manifest: input.runtime.snapshot.manifest
            }),
            toolWireSnapshot: createToolWireSnapshotV1(input.runtime.snapshot.modelTools),
            contextRuntimeMode: input.runtime.planModelTurn === undefined
                ? 'legacy_compatible'
                : 'generation_planner',
            budgetLimits: this.#budget.limits,
            budgetCounters: this.#budget.initialCounters,
            deadlineAt: input.deadlineAt,
            createdAt,
            event
        });
        let stored;
        try {
            stored = await this.#store.create(checkpoint);
        }
        catch (error) {
            if (error instanceof RunReferenceConflictError)
                throw error;
            return Object.freeze({
                kind: 'failed',
                runId: input.runId,
                runRef: 'unavailable',
                error: serializeAgentError(asAgentError(error)),
                terminal: null
            });
        }
        try {
            await options.afterCheckpointCreated?.(Object.freeze({
                runId: stored.runId,
                runRef: stored.runRef,
                observationPolicy: parseFrozenObservationPolicy(stored.observationPolicy)
            }));
        }
        catch {
            // The post-claim presentation seam is best effort and cannot alter a run.
        }
        this.#notify(event);
        this.#runtimeBindings.set(input.runId, input.runtime);
        const controller = new AbortController();
        this.#controllers.set(input.runId, controller);
        const detach = this.#linkExternalSignal(options.signal, controller);
        const timer = this.#deadlineTimer(stored, controller);
        try {
            if (this.#deadlineExpired(stored)) {
                return await this.cancel(input.runId, 'deadline_exceeded');
            }
            stored = await this.#beginEngineActivity(stored);
            if (isTerminalRunStatus(stored.status))
                return this.#terminalResult(stored);
            return await this.#drive(stored, controller);
        }
        catch (error) {
            if (error instanceof ConcurrentTerminalError) {
                return observedTerminalResult(input.runId, error.tombstone);
            }
            throw error;
        }
        finally {
            detach();
            if (timer !== undefined)
                clearTimeout(timer);
            const latest = await this.loadCheckpoint(input.runId).catch(() => null);
            if (latest === null || isTerminalRunStatus(latest.status)) {
                this.#cleanupRun(input.runId, controller);
            }
        }
    }
    async resume(runId, runtime, options = {}) {
        if (runtime !== undefined)
            this.#runtimeBindings.set(runId, runtime);
        let checkpoint;
        try {
            checkpoint = await this.loadCheckpoint(runId);
        }
        catch (error) {
            this.#runtimeBindings.delete(runId);
            if (error instanceof RunReferenceConflictError)
                throw error;
            return Object.freeze({
                kind: 'failed',
                runId,
                runRef: 'unavailable',
                error: serializeAgentError(asAgentError(error)),
                terminal: null
            });
        }
        if (checkpoint === null) {
            this.#runtimeBindings.delete(runId);
            return Object.freeze({
                kind: 'failed',
                runId,
                runRef: 'unavailable',
                error: serializeAgentError(new AgentError({
                    code: 'checkpoint_invalid',
                    stage: 'run.resume',
                    retryable: false,
                    userMessage: '任务状态不存在或已失效。'
                })),
                terminal: null
            });
        }
        if (isTerminalRunStatus(checkpoint.status)) {
            return this.#terminalResult(checkpoint);
        }
        if (checkpoint.status === 'waiting_approval') {
            try {
                checkpoint = await this.#recoverObservationReservations(checkpoint);
                return this.#terminalResult(checkpoint);
            }
            catch (error) {
                if (error instanceof ConcurrentTerminalError) {
                    return observedTerminalResult(runId, error.tombstone);
                }
                throw error;
            }
        }
        const controller = this.#controllers.get(runId) ?? new AbortController();
        this.#controllers.set(runId, controller);
        const detach = this.#linkExternalSignal(options.signal, controller);
        const timer = this.#deadlineTimer(checkpoint, controller);
        try {
            let resumable = await this.#beginEngineActivity(checkpoint);
            if (isTerminalRunStatus(resumable.status))
                return this.#terminalResult(resumable);
            try {
                this.#assertRecoveredCompatibility(resumable);
                if (resumable.status === 'executing_tools') {
                    resumable = await this.#recoverExecutingTools(resumable);
                    if (isTerminalRunStatus(resumable.status))
                        return this.#terminalResult(resumable);
                }
            }
            catch (error) {
                const failed = await this.#fail(resumable, asAgentError(error));
                return this.#terminalResult(failed);
            }
            return await this.#drive(resumable, controller);
        }
        catch (error) {
            if (error instanceof ConcurrentTerminalError) {
                return observedTerminalResult(runId, error.tombstone);
            }
            throw error;
        }
        finally {
            detach();
            if (timer !== undefined)
                clearTimeout(timer);
            const latest = await this.loadCheckpoint(runId).catch(() => null);
            if (latest === null || isTerminalRunStatus(latest.status)) {
                this.#cleanupRun(runId, controller);
            }
        }
    }
    async cancel(runId, reason = 'user_cancelled') {
        const cancellationReason = boundedCancellationReason(reason);
        this.#controllers.get(runId)?.abort(cancellationReason);
        for (let attempt = 0; attempt < 8; attempt += 1) {
            const checkpoint = await this.loadCheckpoint(runId);
            if (checkpoint === null) {
                const tombstone = await this.#store.loadTombstone(runId).catch(() => null);
                if (tombstone !== null)
                    return observedTerminalResult(runId, tombstone);
                return Object.freeze({
                    kind: 'cancelled',
                    runId,
                    runRef: 'unavailable',
                    reason: cancellationReason,
                    terminal: null
                });
            }
            if (isTerminalRunStatus(checkpoint.status))
                return this.#terminalResult(checkpoint);
            const started = this.#startedToolCalls.get(runId) ?? new Set();
            const ledgers = checkpoint.toolLedgers.map((ledger, index, all) => (index === all.length - 1
                ? cancelToolExecutionLedger(ledger, started)
                : ledger));
            try {
                const stored = await this.#commit(checkpoint, 'cancelled', {
                    toolLedgers: Object.freeze(ledgers),
                    preparedBatch: null,
                    interruption: null,
                    modelTurn: null,
                    cancellationReason
                }, [{ type: 'run.cancelled', payload: { reason: cancellationReason } }], 'degrade');
                return this.#terminalResult(stored);
            }
            catch (error) {
                if (error instanceof ConcurrentTerminalError) {
                    return observedTerminalResult(runId, error.tombstone);
                }
                if (!(error instanceof AgentError && error.code === 'checkpoint_conflict')) {
                    throw error;
                }
            }
        }
        return Object.freeze({
            kind: 'failed',
            runId,
            runRef: 'unavailable',
            error: serializeAgentError(checkpointConflict()),
            terminal: null
        });
    }
    async #beginEngineActivity(checkpoint) {
        let current = await this.#recoverObservationReservations(checkpoint);
        if (isTerminalRunStatus(current.status))
            return current;
        current = await this.#commit(current, current.status, {
            engineActivity: Object.freeze({ state: 'reserved' })
        }, [], false);
        if (!isTerminalRunStatus(current.status)) {
            this.#engineActivityStarts.set(current.runId, this.#safeMonotonicNow());
        }
        return current;
    }
    async #recoverObservationReservations(checkpoint) {
        if (checkpoint.providerDispatch.state === 'idle' &&
            checkpoint.engineActivity.state === 'idle')
            return checkpoint;
        let observationCounters = checkpoint.observationCounters;
        if (checkpoint.engineActivity.state === 'reserved') {
            observationCounters = unavailableEngineObservations(observationCounters);
        }
        if (checkpoint.providerDispatch.state === 'reserved') {
            observationCounters = unavailableProviderObservations(observationCounters);
            if (checkpoint.contextRuntimeMode === 'generation_planner') {
                const providerGeneration = checkpoint.providerGeneration;
                if (providerGeneration === null || checkpoint.modelTurn === null) {
                    return await this.#fail(checkpoint, new AgentError({
                        code: 'checkpoint_invalid',
                        stage: 'model.recovery',
                        retryable: false,
                        userMessage: '模型请求恢复状态不完整，请重新发起任务。'
                    }));
                }
                if (providerGeneration.ambiguityRecoveryUsed) {
                    return await this.#fail(checkpoint, providerOutcomeUnknown(), [], {
                        observationCounters
                    });
                }
                return await this.#commit(checkpoint, checkpoint.status, {
                    observationCounters,
                    providerDispatch: Object.freeze({ state: 'idle' }),
                    engineActivity: Object.freeze({ state: 'idle' }),
                    providerGeneration: createFrozenProviderGenerationV1(Object.freeze({
                        generation: providerGeneration.generation,
                        kind: providerGeneration.kind,
                        planHash: providerGeneration.planHash,
                        requestHash: providerGeneration.requestHash,
                        requestBytes: providerGeneration.requestBytes,
                        requestProtocolVersion: providerGeneration.requestProtocolVersion,
                        scopeFingerprint: providerGeneration.scopeFingerprint,
                        ambiguityRecoveryUsed: true
                    }))
                }, [], false);
            }
        }
        return await this.#commit(checkpoint, checkpoint.status, {
            observationCounters,
            providerDispatch: Object.freeze({ state: 'idle' }),
            engineActivity: Object.freeze({ state: 'idle' })
        }, [], false);
    }
    #assertRecoveredCompatibility(checkpoint) {
        if (checkpoint.profileId !== this.#profile.id ||
            checkpoint.profileVersion !== this.#profile.version) {
            throw new AgentError({
                code: 'checkpoint_invalid',
                stage: 'run.profile',
                retryable: false,
                userMessage: '任务模型兼容配置已变化，请重新发起。'
            });
        }
        const runtime = this.#runtime(checkpoint.runId);
        this.#assertSnapshot(checkpoint, runtime.snapshot);
    }
    async #recoverExecutingTools(checkpoint) {
        const ledger = checkpoint.toolLedgers.at(-1);
        if (ledger === undefined || ledger.step !== checkpoint.step ||
            checkpoint.preparedBatch === null) {
            throw new AgentError({
                code: 'checkpoint_invalid',
                stage: 'run.recovery',
                retryable: false,
                userMessage: '任务工具状态不完整，请重新发起。'
            });
        }
        if (toolLedgerHasUnresolvedNonRead(ledger)) {
            const failedLedger = failRecoveredToolExecutionLedger(ledger);
            return await this.#fail(checkpoint, toolOutcomeUnknown(), ledger.calls
                .filter(call => call.status !== 'succeeded' && call.status !== 'failed' &&
                call.status !== 'denied' && call.status !== 'rejected' &&
                call.status !== 'expired' && call.status !== 'cancelled' &&
                call.status !== 'indeterminate')
                .map(call => ({
                type: 'tool.failed',
                payload: {
                    callId: call.callId,
                    toolName: call.toolName,
                    reason: 'recovery_outcome_unknown'
                }
            })), {
                toolLedgers: this.#replaceLastLedger(checkpoint, failedLedger),
                preparedBatch: null
            });
        }
        const remainingToolCalls = checkpoint.budgetCounters.toolCalls - ledger.calls.length;
        if (remainingToolCalls < 0) {
            throw new AgentError({
                code: 'checkpoint_invalid',
                stage: 'run.recovery',
                retryable: false,
                userMessage: '任务工具预算状态不完整，请重新发起。'
            });
        }
        const resetLedger = resetToolExecutionLedgerForRecovery(ledger);
        const occurredAt = this.#timestamp();
        const event = createRunEvent({
            eventId: this.#generateId(),
            runId: checkpoint.runId,
            sessionId: checkpoint.sessionId,
            sequence: checkpoint.nextEventSequence,
            occurredAt,
            type: 'run.resumed',
            payload: { reason: 'read_only_recovery' }
        });
        const next = recoverExecutingRunCheckpoint(checkpoint, {
            toolLedgers: this.#replaceLastLedger(checkpoint, resetLedger),
            preparedBatch: null,
            budgetCounters: Object.freeze({
                ...checkpoint.budgetCounters,
                toolCalls: remainingToolCalls
            })
        }, [event], occurredAt);
        try {
            const stored = await this.#store.compareAndSet(checkpoint, next);
            this.#notifyNewEvents(checkpoint, stored);
            return stored;
        }
        catch (error) {
            if (error instanceof RunStoreConflictError)
                throw checkpointConflict(error);
            throw error;
        }
    }
    async #drive(initial, controller) {
        let checkpoint = initial;
        while (!isTerminalRunStatus(checkpoint.status)) {
            if (checkpoint.status === 'waiting_approval')
                return this.#terminalResult(checkpoint);
            if (controller.signal.aborted) {
                return await this.cancel(checkpoint.runId, this.#signalCancellationReason(controller.signal));
            }
            if (this.#deadlineExpired(checkpoint)) {
                return await this.cancel(checkpoint.runId, 'deadline_exceeded');
            }
            try {
                checkpoint = await this.#advance(checkpoint, controller.signal);
            }
            catch (error) {
                if (error instanceof ConcurrentTerminalError) {
                    return observedTerminalResult(checkpoint.runId, error.tombstone);
                }
                if (error instanceof ModelSuccessPersistenceError)
                    throw error.failure;
                if (isAbortError(error) || controller.signal.aborted) {
                    return await this.cancel(checkpoint.runId, this.#signalCancellationReason(controller.signal));
                }
                checkpoint = await this.#fail(checkpoint, asAgentError(error));
            }
        }
        return this.#terminalResult(checkpoint);
    }
    async #advance(checkpoint, signal) {
        this.#assertNotAborted(signal);
        switch (checkpoint.status) {
            case 'created': return await this.#prepare(checkpoint, signal);
            case 'preparing': return checkpoint.contextRuntimeMode === 'generation_planner' &&
                (checkpoint.contextPlan === null || checkpoint.pendingContextMessages.length > 0)
                ? await this.#planGeneration(checkpoint, {
                    kind: 'normal',
                    transition: 'normal'
                }, signal)
                : await this.#reserveNormalTurn(checkpoint);
            case 'calling_model': return checkpoint.modelTurn === null &&
                checkpoint.toolLedgers.at(-1) !== undefined &&
                toolLedgerHasVisibleOutput(checkpoint.toolLedgers.at(-1))
                ? await this.#completeVisibleOutput(checkpoint)
                : checkpoint.modelTurn === null
                    ? await this.#beginCorrection(checkpoint, signal)
                    : await this.#callModel(checkpoint, signal, false);
            case 'evaluating_tools': return await this.#preflightTools(checkpoint, signal);
            case 'executing_tools': return await this.#executeTools(checkpoint, signal);
            case 'correcting': return await this.#callModel(checkpoint, signal, true);
            default: throw new TypeError(`run state ${checkpoint.status} cannot be advanced`);
        }
    }
    async #prepare(checkpoint, signal) {
        if (checkpoint.contextRuntimeMode === 'generation_planner') {
            return await this.#planGeneration(checkpoint, {
                kind: 'normal',
                transition: 'normal'
            }, signal, [{ type: 'run.started' }]);
        }
        const runtime = this.#runtime(checkpoint.runId);
        const context = await this.#raceAbort(runtime.prepareContext(signal), signal);
        if (!Number.isSafeInteger(context.estimatedInputTokens) ||
            context.estimatedInputTokens < 0 || !Array.isArray(context.messages)) {
            throw new TypeError('prepared run context is invalid');
        }
        return await this.#commit(checkpoint, 'preparing', {
            messages: Object.freeze([...context.messages]),
            estimatedInputTokens: context.estimatedInputTokens
        }, [
            { type: 'run.started' },
            {
                type: 'context.prepared',
                payload: {
                    messageCount: context.messages.length,
                    estimatedInputTokens: context.estimatedInputTokens
                }
            }
        ]);
    }
    async #planGeneration(checkpoint, request, signal, leadingDrafts = []) {
        const runtime = this.#runtime(checkpoint.runId);
        if (runtime.planModelTurn === undefined) {
            throw new TypeError('generation planner runtime is unavailable');
        }
        let current = checkpoint;
        let summaryAttempted = false;
        const planningRequest = runtime.semanticSummaryAllowed?.() === true && request.kind === 'normal' && checkpoint.budgetCounters.modelTurns === 0
            ? Object.freeze({
                ...request, summarize: async (messages, summarySignal) => {
                    if (summaryAttempted)
                        return null;
                    summaryAttempted = true;
                    const result = await this.#callSemanticSummary(current, messages, summarySignal, stored => { current = stored; });
                    current = result.checkpoint;
                    return result.turn;
                }
            }) : request;
        try {
            const planned = await this.#raceAbort(runtime.planModelTurn(checkpoint, planningRequest, signal), signal);
            if (isTerminalRunStatus(current.status))
                return current;
            this.#validatePlannedContext(current, planned);
            this.#recordContentJournal(() => Object.freeze({
                type: 'context.planned', occurredAt: this.#timestamp(), runRef: checkpoint.runRef,
                requestRef: checkpoint.requestRef, plan: planned.plan
            }));
            return await this.#commit(current, 'preparing', {
                messages: Object.freeze([...planned.messages]),
                estimatedInputTokens: planned.estimatedInputTokens,
                contextPlan: planned.plan,
                contextArtifactRefs: Object.freeze([...planned.artifactRefs]),
                pendingContextMessages: Object.freeze([]),
                providerGeneration: null
            }, [
                ...leadingDrafts,
                {
                    type: 'context.prepared',
                    payload: {
                        messageCount: planned.messages.length,
                        estimatedInputTokens: planned.estimatedInputTokens
                    }
                }
            ]);
        }
        catch (error) {
            if (current === checkpoint || error instanceof ConcurrentTerminalError ||
                error instanceof ModelSuccessPersistenceError || isAbortError(error) || signal.aborted)
                throw error;
            return await this.#fail(current, asAgentError(error));
        }
    }
    async #callSemanticSummary(checkpoint, messages, signal, onCheckpoint) {
        const runtime = this.#runtime(checkpoint.runId);
        const estimatedInputTokens = estimateModelMessagesTokens(messages) * 2;
        const maxOutputTokens = Math.min(SEMANTIC_SUMMARY_LIMITS.outputTokens, checkpoint.model.maxOutputTokens, checkpoint.modelCapability.maxOutputTokens);
        if (runtime.semanticSummaryAllowed?.() !== true || checkpoint.budgetCounters.modelTurns !== 0 ||
            estimatedInputTokens > SEMANTIC_SUMMARY_LIMITS.inputTokens ||
            estimatedInputTokens + maxOutputTokens + 1024 > checkpoint.modelCapability.contextWindowTokens) {
            return Object.freeze({ checkpoint, turn: null });
        }
        this.#assertNotAborted(signal);
        await runtime.checkBoundary?.('provider', signal);
        const budget = this.#runBudget(checkpoint);
        let counters = budget.reserveModelTurn(checkpoint.budgetCounters, { kind: 'normal', estimatedInputTokens, maxOutputTokens });
        const timeoutMs = Math.min(SEMANTIC_SUMMARY_LIMITS.timeoutMs, this.#providerTimeout(checkpoint, counters));
        const priorUsage = checkpoint.usage;
        const priorObservations = checkpoint.observationCounters;
        // The reservation survives a crash. Recovery never receives a summary callback;
        // unresolved dispatch remains missing usage, never a zero-cost successful call.
        let current = await this.#commit(checkpoint, 'preparing', {
            budgetCounters: counters,
            usage: recordRunUsage(priorUsage, undefined, calculateModelCost(undefined, undefined)),
            observationCounters: Object.freeze({
                ...priorObservations,
                providerAttempts: incrementObservation(priorObservations.providerAttempts),
                providerInputTokens: 'unavailable', providerOutputTokens: 'unavailable', providerTotalTokens: 'unavailable',
                providerActiveDurationMs: 'unavailable'
            })
        }, [{ type: 'model.started', payload: { kind: 'normal', turn: counters.modelTurns, purpose: 'semantic_summary' } }]);
        onCheckpoint(current);
        if (isTerminalRunStatus(current.status))
            return Object.freeze({ checkpoint: current, turn: null });
        this.#assertNotAborted(signal);
        await runtime.checkBoundary?.('provider', signal);
        const request = Object.freeze({
            model: checkpoint.model.model, messages,
            tools: Object.freeze([]), toolMode: 'disabled', streaming: false, maxOutputTokens,
            reasoning: Object.freeze({ enabled: false }),
            temperature: 0,
            ...(runtime.providerRequestMetadata === undefined ? {} : { metadata: runtime.providerRequestMetadata })
        });
        const ordinal = this.#providerAttemptOrdinal(current);
        const startedAt = this.#safeMonotonicNow();
        const startedAtWall = this.#timestamp();
        this.#recordContentJournal(() => ({
            type: 'provider.request', occurredAt: startedAtWall,
            runRef: current.runRef, requestRef: current.requestRef, ordinal, attemptKind: 'primary', request: snapshotModelRequestForJournal(request)
        }));
        let turn = null;
        let failure = null;
        try {
            turn = snapshotModelTurnForJournal(await this.#providerCall(request, signal, timeoutMs));
        }
        catch (error) {
            failure = asAgentError(error);
        }
        const occurredAt = this.#timestamp();
        const durationMs = boundedMonotonicDurationMs(startedAt, this.#safeMonotonicNow());
        const usage = turn === null ? undefined : detachModelUsage(turn.usage);
        const startPrice = this.#profile.resolveModelPrice(checkpoint.model.model, new Date(startedAtWall));
        const endPrice = this.#profile.resolveModelPrice(checkpoint.model.model, new Date(occurredAt));
        const price = startPrice === undefined || endPrice === undefined ? undefined
            : endPrice.outputPicoYuanPerMillionTokens > startPrice.outputPicoYuanPerMillionTokens ? endPrice : startPrice;
        const calculated = calculateModelCost(price, usage);
        const cost = startPrice?.catalogVersion !== endPrice?.catalogVersion && calculated.kind === 'exact'
            ? Object.freeze({ ...calculated, kind: 'upper_bound' }) : calculated;
        const accounted = this.#recordProviderUsage(budget, counters, durationMs, usage?.totalTokens ?? 0);
        counters = accounted.counters;
        current = await this.#commit(current, 'preparing', {
            budgetCounters: counters,
            usage: recordRunUsage(priorUsage, usage, cost),
            observationCounters: Object.freeze({
                ...current.observationCounters,
                providerInputTokens: mergedProviderUsage(priorObservations.providerInputTokens, usage?.inputTokens),
                providerOutputTokens: mergedProviderUsage(priorObservations.providerOutputTokens, usage?.outputTokens),
                providerTotalTokens: mergedProviderUsage(priorObservations.providerTotalTokens, usage?.totalTokens),
                providerActiveDurationMs: knownObservation(priorObservations.providerActiveDurationMs, counters.usedActiveRuntimeMs)
            })
        }, [{
                type: 'model.attempted', payload: {
                    observationSchemaVersion: 1, attemptKind: 'primary',
                    outcome: turn === null ? (signal.aborted ? 'cancelled' : 'failed') : 'succeeded', durationMs, errorCode: failure?.code ?? null
                }
            }, ...(turn === null ? [] : [{ type: 'model.completed', payload: { kind: 'normal', finishReason: turn.finishReason, toolCallCount: turn.toolCalls.length } }])]);
        onCheckpoint(current);
        this.#recordContentJournal(() => turn === null
            ? {
                type: 'provider.failure', occurredAt, runRef: current.runRef, requestRef: current.requestRef,
                ordinal, attemptKind: 'primary', error: serializeAgentError(failure ?? asAgentError(new Error('summary_failed')))
            }
            : { type: 'provider.response', occurredAt, runRef: current.runRef, requestRef: current.requestRef, ordinal, attemptKind: 'primary', turn });
        this.#assertNotAborted(signal);
        await runtime.checkBoundary?.('response', signal);
        if (accounted.budgetError !== null)
            throw accounted.budgetError;
        return Object.freeze({ checkpoint: current, turn: isTerminalRunStatus(current.status) ? null : turn });
    }
    async #reserveNormalTurn(checkpoint) {
        const reservation = this.#reserveModelTurn(checkpoint, 'normal');
        const providerGeneration = checkpoint.contextRuntimeMode === 'generation_planner'
            ? this.#createProviderGeneration(checkpoint, this.#buildModelRequest(checkpoint, reservation.turn, false), 'normal')
            : null;
        return await this.#commit(checkpoint, 'calling_model', {
            budgetCounters: reservation.counters,
            modelTurn: reservation.turn,
            providerGeneration
        }, [{
                type: 'model.started',
                payload: { kind: 'normal', turn: reservation.counters.modelTurns }
            }]);
    }
    async #beginCorrection(checkpoint, signal) {
        if (checkpoint.contextRuntimeMode === 'generation_planner') {
            if (checkpoint.providerGeneration === null) {
                if (!checkpoint.forceCorrection || checkpoint.contextPlan === null) {
                    throw new TypeError('committed correction plan state is invalid');
                }
                return await this.#reserveCorrectionTurn(checkpoint);
            }
            return await this.#planGenerationForCorrection(checkpoint, signal);
        }
        return await this.#reserveCorrectionTurn(checkpoint);
    }
    async #planGenerationForCorrection(checkpoint, signal) {
        const runtime = this.#runtime(checkpoint.runId);
        if (runtime.planModelTurn === undefined) {
            throw new TypeError('generation planner runtime is unavailable');
        }
        const planned = await this.#raceAbort(runtime.planModelTurn(checkpoint, Object.freeze({
            kind: 'correction',
            transition: 'normal'
        }), signal), signal);
        this.#validatePlannedContext(checkpoint, planned);
        const expectedCorrectionPrefix = Object.freeze([
            ...checkpoint.messages,
            ...checkpoint.pendingContextMessages
        ]);
        this.#recordContentJournal(() => Object.freeze({
            type: 'context.planned', occurredAt: this.#timestamp(), runRef: checkpoint.runRef,
            requestRef: checkpoint.requestRef, plan: planned.plan
        }));
        const correctionPrefix = Object.freeze(planned.messages.slice(0, expectedCorrectionPrefix.length));
        if (planned.messages.length !== expectedCorrectionPrefix.length + 1 ||
            contextWireHash(correctionPrefix) !== contextWireHash(expectedCorrectionPrefix) ||
            planned.messages.at(-1)?.role !== 'user' ||
            planned.plan.prefixMessageCount !== checkpoint.messages.length ||
            !contextArtifactRefsRetainedOrCleared(checkpoint.contextArtifactRefs, planned.artifactRefs)) {
            throw new TypeError('planned correction context is not append-only');
        }
        return await this.#commit(checkpoint, checkpoint.status, {
            messages: Object.freeze([...planned.messages]),
            estimatedInputTokens: planned.estimatedInputTokens,
            contextPlan: planned.plan,
            contextArtifactRefs: Object.freeze([...planned.artifactRefs]),
            pendingContextMessages: Object.freeze([]),
            providerGeneration: null
        }, [{
                type: 'context.prepared',
                payload: {
                    messageCount: planned.messages.length,
                    estimatedInputTokens: planned.estimatedInputTokens
                }
            }]);
    }
    #validatePlannedContext(checkpoint, planned) {
        const previousPlan = checkpoint.contextPlan;
        if (!Number.isSafeInteger(planned.estimatedInputTokens) ||
            planned.estimatedInputTokens < 0 || !Array.isArray(planned.messages) ||
            !Array.isArray(planned.artifactRefs) || planned.plan.namespaceRef !== checkpoint.runRef ||
            planned.plan.generation !== (previousPlan?.generation ?? 0) + 1 ||
            planned.plan.previousPlanHash !== (previousPlan?.planHash ?? null) ||
            planned.plan.estimatedInputTokens !== planned.estimatedInputTokens ||
            planned.plan.messageCount !== planned.messages.length ||
            planned.plan.artifactRefs.length !== planned.artifactRefs.length ||
            planned.plan.artifactRefs.some((ref, index) => ref !== planned.artifactRefs[index]) ||
            planned.plan.included.some(entry => contextWireHash(Object.freeze(planned.messages.slice(entry.wireStart, entry.wireStart + entry.wireCount))) !== entry.wireHash)) {
            throw new TypeError('planned run context is invalid');
        }
    }
    async #reserveCorrectionTurn(checkpoint) {
        const budget = this.#runBudget(checkpoint);
        let counters = budget.recordCorrection(checkpoint.budgetCounters);
        const maxOutputTokens = this.#availableOutputTokens(checkpoint, counters, checkpoint.estimatedInputTokens, 'correction');
        counters = budget.reserveModelTurn(counters, {
            kind: 'correction',
            estimatedInputTokens: checkpoint.estimatedInputTokens,
            maxOutputTokens
        });
        const turn = Object.freeze({ kind: 'correction', maxOutputTokens });
        const providerGeneration = checkpoint.contextRuntimeMode === 'generation_planner'
            ? this.#createProviderGeneration(checkpoint, this.#buildModelRequest(checkpoint, turn, true), 'correction')
            : null;
        return await this.#commit(checkpoint, 'correcting', {
            budgetCounters: counters,
            modelTurn: turn,
            providerGeneration
        }, [{
                type: 'model.started',
                payload: { kind: 'correction', turn: counters.modelTurns }
            }]);
    }
    #reserveModelTurn(checkpoint, kind) {
        const maxOutputTokens = this.#availableOutputTokens(checkpoint, checkpoint.budgetCounters, checkpoint.estimatedInputTokens, kind);
        const counters = this.#runBudget(checkpoint).reserveModelTurn(checkpoint.budgetCounters, {
            kind,
            estimatedInputTokens: checkpoint.estimatedInputTokens,
            maxOutputTokens
        });
        return Object.freeze({
            counters,
            turn: Object.freeze({ kind, maxOutputTokens })
        });
    }
    #buildModelRequest(checkpoint, reserved, correction, messages = checkpoint.messages) {
        const runtime = this.#runtime(checkpoint.runId);
        return Object.freeze({
            model: checkpoint.model.model,
            messages,
            tools: correction ? Object.freeze([]) : modelTools(runtime.snapshot),
            toolMode: correction ? 'disabled' : 'auto',
            streaming: checkpoint.model.streaming,
            maxOutputTokens: reserved.maxOutputTokens,
            reasoning: checkpoint.model.reasoning,
            ...(runtime.providerRequestMetadata === undefined
                ? {}
                : { metadata: runtime.providerRequestMetadata }),
            ...(checkpoint.model.temperature === undefined
                ? {}
                : { temperature: checkpoint.model.temperature }),
            ...(checkpoint.model.topP === undefined ? {} : { topP: checkpoint.model.topP })
        });
    }
    #createProviderGeneration(checkpoint, request, kind, ambiguityRecoveryUsed = false) {
        const plan = checkpoint.contextPlan;
        if (plan === null)
            throw new TypeError('provider generation lacks context plan');
        let identity;
        if (this.#adapter.requestIdentity !== undefined) {
            identity = this.#adapter.requestIdentity(request);
        }
        else {
            const value = parseJsonValue(request, {
                maxBytes: RUN_RESOURCE_LIMITS.requestBytes,
                maxDepth: 32,
                maxNodes: 1_048_576
            });
            if (value === null || typeof value !== 'object' || Array.isArray(value)) {
                throw new TypeError('model request identity is invalid');
            }
            identity = providerRequestWireIdentity(value);
        }
        return createFrozenProviderGenerationV1(Object.freeze({
            generation: plan.generation,
            kind,
            planHash: plan.planHash,
            requestHash: identity.requestHash,
            requestBytes: identity.requestBytes,
            requestProtocolVersion: identity.requestProtocolVersion,
            scopeFingerprint: providerRequestScopeFingerprint(request.metadata),
            ambiguityRecoveryUsed
        }));
    }
    #availableOutputTokens(checkpoint, counters, estimatedInputTokens, kind) {
        this.#assertSnapshot(checkpoint, this.#runtime(checkpoint.runId).snapshot);
        const perTurnCapacity = availableModelOutputTokens({
            capability: checkpoint.modelCapability,
            estimatedInputTokens,
            requestedOutputTokens: checkpoint.model.maxOutputTokens,
            toolSchemaTokens: kind === 'normal'
                ? checkpoint.toolWireSnapshot?.estimatedTokens ?? 4_096
                : 0
        });
        if (checkpoint.modelLoopPolicy.kind !== 'legacy_fixed' ||
            checkpoint.modelLoopPolicy.maxEstimatedTokens !== 49_152) {
            return perTurnCapacity;
        }
        const legacyRemaining = checkpoint.modelLoopPolicy.maxEstimatedTokens -
            counters.estimatedTokens - estimatedInputTokens;
        return Math.min(perTurnCapacity, Math.max(1, legacyRemaining));
    }
    async #callModel(checkpoint, signal, correction) {
        const reserved = checkpoint.modelTurn;
        if (reserved === null || reserved.kind !== (correction ? 'correction' : 'normal')) {
            throw new TypeError('reserved model turn does not match run state');
        }
        let attempted;
        try {
            attempted = await this.#attemptModel(checkpoint, reserved, signal, correction);
        }
        catch (error) {
            if (!(error instanceof ModelAttemptFailure))
                throw error;
            const knownFailureChanges = error.knownProviderFailure === null
                ? Object.freeze({})
                : this.#failedProviderDispatchChanges(error.checkpoint, error.counters);
            return await this.#fail(error.checkpoint, error.agentError, error.knownProviderFailure?.drafts ?? [], {
                ...knownFailureChanges,
                budgetCounters: error.counters,
                messages: error.messages,
                estimatedInputTokens: error.estimatedInputTokens,
                recoveryUsed: error.recoveryUsed,
                modelTurn: null
            }, undefined, error.knownProviderFailure?.occurredAt);
        }
        if ('terminal' in attempted)
            return attempted.checkpoint;
        let authorityError;
        try {
            await this.#runtime(checkpoint.runId).checkBoundary?.('response', signal);
        }
        catch (error) {
            authorityError = asAgentError(error);
        }
        return await this.#evaluateModelTurn(attempted.checkpoint, attempted, correction, authorityError);
    }
    async #reserveProviderDispatch(checkpoint) {
        const previousUsage = Object.freeze({
            providerInputTokens: checkpoint.observationCounters.providerInputTokens,
            providerOutputTokens: checkpoint.observationCounters.providerOutputTokens,
            providerTotalTokens: checkpoint.observationCounters.providerTotalTokens
        });
        const observationCounters = Object.freeze({
            ...checkpoint.observationCounters,
            providerAttempts: incrementObservation(checkpoint.observationCounters.providerAttempts),
            providerRetries: knownObservation(checkpoint.observationCounters.providerRetries, checkpoint.budgetCounters.providerRetries),
            recoveryAttempts: knownObservation(checkpoint.observationCounters.recoveryAttempts, checkpoint.budgetCounters.recoveryAttempts),
            correctionTurns: knownObservation(checkpoint.observationCounters.correctionTurns, checkpoint.budgetCounters.correctionTurns),
            providerInputTokens: 'unavailable',
            providerOutputTokens: 'unavailable',
            providerTotalTokens: 'unavailable'
        });
        const stored = await this.#commit(checkpoint, checkpoint.status, {
            observationCounters,
            providerDispatch: Object.freeze({ state: 'reserved' })
        }, []);
        return Object.freeze({ checkpoint: stored, previousUsage });
    }
    async #completeFailedProviderDispatch(checkpoint, counters, occurredAt, drafts = [], changes = Object.freeze({})) {
        return await this.#commit(checkpoint, checkpoint.status, {
            ...this.#failedProviderDispatchChanges(checkpoint, counters),
            ...changes
        }, drafts, true, occurredAt);
    }
    #failedProviderDispatchChanges(checkpoint, counters) {
        const observationCounters = Object.freeze({
            ...checkpoint.observationCounters,
            providerActiveDurationMs: knownObservation(checkpoint.observationCounters.providerActiveDurationMs, counters.usedActiveRuntimeMs)
        });
        return Object.freeze({
            budgetCounters: counters,
            observationCounters,
            providerDispatch: Object.freeze({ state: 'idle' })
        });
    }
    async #attemptModel(checkpoint, reserved, signal, correction) {
        const runtime = this.#runtime(checkpoint.runId);
        const budget = this.#runBudget(checkpoint);
        this.#assertSnapshot(checkpoint, runtime.snapshot);
        let counters = checkpoint.budgetCounters;
        let messages = checkpoint.messages;
        let estimatedInputTokens = checkpoint.estimatedInputTokens;
        let recoveryUsed = checkpoint.recoveryUsed;
        let nextAttemptKind = pendingProviderAttemptKind(checkpoint, correction);
        let current = checkpoint;
        let maxOutputTokens = reserved.maxOutputTokens;
        let knownProviderFailure = null;
        try {
            while (true) {
                await runtime.checkBoundary?.('provider', signal);
                const request = this.#buildModelRequest(current, Object.freeze({ kind: reserved.kind, maxOutputTokens }), correction, messages);
                if (current.contextRuntimeMode === 'generation_planner') {
                    const frozen = current.providerGeneration;
                    if (frozen === null || !sameJson(frozen, this.#createProviderGeneration(current, request, frozen.kind, frozen.ambiguityRecoveryUsed))) {
                        throw new TypeError('provider request identity changed after reservation');
                    }
                }
                const timeoutMs = this.#providerTimeout(current, counters);
                const reservedDispatch = await this.#reserveProviderDispatch(current);
                current = reservedDispatch.checkpoint;
                if (isTerminalRunStatus(current.status)) {
                    return Object.freeze({ terminal: true, checkpoint: current });
                }
                const attemptKind = nextAttemptKind;
                this.#recordContentJournal(() => Object.freeze({
                    type: 'provider.request',
                    occurredAt: current.updatedAt,
                    runRef: current.runRef,
                    requestRef: current.requestRef,
                    ordinal: this.#providerAttemptOrdinal(current),
                    attemptKind,
                    request: snapshotModelRequestForJournal(request)
                }));
                const startedAt = this.#safeMonotonicNow();
                let turn;
                try {
                    const dispatch = runtime.onContextDispatch;
                    turn = await this.#providerCall(request, signal, timeoutMs, dispatch === undefined ? undefined : () => {
                        const included = current.contextPlan?.included;
                        dispatch(spanId => included?.some(item => item.spanId === spanId &&
                            item.representation === 'raw' && item.wireCount > 0) === true, attemptKind === 'retry' || attemptKind === 'recovery');
                    });
                }
                catch (error) {
                    const activeRuntimeMs = boundedMonotonicDurationMs(startedAt, this.#safeMonotonicNow());
                    const accounted = this.#recordProviderUsage(budget, counters, activeRuntimeMs);
                    counters = accounted.counters;
                    const aborted = isAbortError(error) || signal.aborted;
                    const completionOccurredAt = this.#timestamp();
                    let journalFields = null;
                    try {
                        journalFields = Object.freeze({
                            occurredAt: completionOccurredAt,
                            runRef: current.runRef,
                            requestRef: current.requestRef,
                            ordinal: this.#providerAttemptOrdinal(current),
                            attemptKind
                        });
                    }
                    catch {
                        // A recovered legacy attempt can lack an authoritative ordinal.
                    }
                    const classified = canonicalProviderCallError(error, aborted, journalFields);
                    const errorCode = classified.error.code;
                    this.#recordContentJournal(() => {
                        if (journalFields === null) {
                            throw new TypeError('provider failure journal identity is unavailable');
                        }
                        return providerFailureJournalEvent(journalFields, classified.serialized, classified.providerBody);
                    });
                    const failedAttemptDraft = Object.freeze({
                        type: 'model.attempted',
                        payload: Object.freeze({
                            observationSchemaVersion: 1,
                            attemptKind,
                            outcome: aborted ? 'cancelled' : 'failed',
                            durationMs: activeRuntimeMs,
                            errorCode
                        })
                    });
                    knownProviderFailure = Object.freeze({
                        drafts: Object.freeze([failedAttemptDraft]),
                        occurredAt: completionOccurredAt
                    });
                    if (aborted) {
                        current = await this.#completeFailedProviderDispatch(current, counters, completionOccurredAt, knownProviderFailure.drafts);
                        knownProviderFailure = null;
                        if (isTerminalRunStatus(current.status)) {
                            return Object.freeze({ terminal: true, checkpoint: current });
                        }
                        throw new RunAbortedError();
                    }
                    if (accounted.budgetError !== null)
                        throw accounted.budgetError;
                    if (error instanceof ModelProviderError) {
                        const recoveryHint = this.#profile.recoveryHint(error);
                        const recoveryAllowed = reserved.kind === 'normal' &&
                            checkpoint.budgetCounters.modelTurns === 1 &&
                            checkpoint.step === 0 &&
                            checkpoint.toolLedgers.length === 0 &&
                            counters.recoveryAttempts < checkpoint.budgetLimits.maxRecoveryAttempts;
                        if (recoveryHint === 'drop_optional_context_once' && recoveryAllowed &&
                            !recoveryUsed && (runtime.recoverContext !== undefined ||
                            runtime.planModelTurn !== undefined)) {
                            const recovered = current.contextRuntimeMode === 'generation_planner'
                                ? runtime.planModelTurn === undefined
                                    ? undefined
                                    : await this.#raceAbort(runtime.planModelTurn(current, Object.freeze({
                                        kind: 'context_recovery',
                                        transition: 'recovery_prefix_reset'
                                    }), signal), signal)
                                : runtime.recoverContext === undefined
                                    ? undefined
                                    : await this.#raceAbort(runtime.recoverContext(checkpoint, error, signal), signal);
                            if (recovered !== undefined) {
                                if (!Number.isSafeInteger(recovered.estimatedInputTokens) ||
                                    recovered.estimatedInputTokens < 0 || !Array.isArray(recovered.messages)) {
                                    throw new TypeError('recovered run context is invalid');
                                }
                                if (recovered.estimatedInputTokens > estimatedInputTokens) {
                                    throw new TypeError('recovered run context must not grow');
                                }
                                const recoveredCounters = budget.recordRecovery(counters);
                                const recoveredMessages = Object.freeze([...recovered.messages]);
                                const recoveredEstimatedInputTokens = recovered.estimatedInputTokens;
                                const recoveredCapacity = availableModelOutputTokens({
                                    capability: checkpoint.modelCapability,
                                    estimatedInputTokens: recoveredEstimatedInputTokens,
                                    requestedOutputTokens: checkpoint.model.maxOutputTokens,
                                    toolSchemaTokens: reserved.kind === 'normal'
                                        ? checkpoint.toolWireSnapshot?.estimatedTokens ?? 4_096
                                        : 0
                                });
                                const recoveredMaxOutputTokens = checkpoint.modelLoopPolicy.kind === 'legacy_fixed' &&
                                    checkpoint.modelLoopPolicy.maxEstimatedTokens === 49_152
                                    ? Math.min(reserved.maxOutputTokens, recoveredCapacity)
                                    : recoveredCapacity;
                                let providerGeneration = current.providerGeneration;
                                let contextChanges = Object.freeze({});
                                if (current.contextRuntimeMode === 'generation_planner') {
                                    if (!('plan' in recovered) || !('artifactRefs' in recovered)) {
                                        throw new TypeError('recovered context plan is invalid');
                                    }
                                    const planned = recovered;
                                    this.#validatePlannedContext(current, planned);
                                    const candidate = Object.freeze({
                                        ...current,
                                        messages: recoveredMessages,
                                        estimatedInputTokens: recoveredEstimatedInputTokens,
                                        contextPlan: planned.plan,
                                        contextArtifactRefs: planned.artifactRefs,
                                        pendingContextMessages: Object.freeze([]),
                                        recoveryUsed: true
                                    });
                                    const recoveryTurn = Object.freeze({
                                        kind: reserved.kind,
                                        maxOutputTokens: recoveredMaxOutputTokens
                                    });
                                    providerGeneration = this.#createProviderGeneration(candidate, this.#buildModelRequest(candidate, recoveryTurn, false, recoveredMessages), 'context_recovery');
                                    contextChanges = Object.freeze({
                                        contextPlan: planned.plan,
                                        contextArtifactRefs: Object.freeze([...planned.artifactRefs]),
                                        pendingContextMessages: Object.freeze([])
                                    });
                                }
                                counters = recoveredCounters;
                                recoveryUsed = true;
                                nextAttemptKind = 'recovery';
                                messages = recoveredMessages;
                                estimatedInputTokens = recoveredEstimatedInputTokens;
                                maxOutputTokens = recoveredMaxOutputTokens;
                                current = await this.#completeFailedProviderDispatch(current, counters, completionOccurredAt, knownProviderFailure.drafts, {
                                    ...contextChanges,
                                    messages,
                                    estimatedInputTokens,
                                    recoveryUsed,
                                    providerGeneration,
                                    modelTurn: Object.freeze({
                                        kind: reserved.kind,
                                        maxOutputTokens
                                    })
                                });
                                knownProviderFailure = null;
                                continue;
                            }
                        }
                        if (error.retryable &&
                            counters.providerRetries < checkpoint.budgetLimits.maxProviderRetries) {
                            counters = budget.recordProviderRetry(counters);
                            nextAttemptKind = correction ? 'correction' : 'retry';
                            current = await this.#completeFailedProviderDispatch(current, counters, completionOccurredAt, knownProviderFailure.drafts);
                            knownProviderFailure = null;
                            continue;
                        }
                        throw classified.error;
                    }
                    throw classified.error;
                }
                const activeRuntimeMs = boundedMonotonicDurationMs(startedAt, this.#safeMonotonicNow());
                const accounted = this.#recordProviderUsage(budget, counters, activeRuntimeMs);
                counters = accounted.counters;
                const completionOccurredAt = this.#timestamp();
                return Object.freeze({
                    checkpoint: current,
                    turn,
                    counters,
                    messages,
                    estimatedInputTokens,
                    recoveryUsed,
                    previousProviderUsage: reservedDispatch.previousUsage,
                    attemptKind,
                    activeRuntimeMs,
                    requestStartedAt: current.updatedAt,
                    occurredAt: completionOccurredAt,
                    budgetError: accounted.budgetError
                });
            }
        }
        catch (error) {
            if (isAbortError(error) || signal.aborted)
                throw new RunAbortedError();
            throw new ModelAttemptFailure(asAgentError(error), {
                checkpoint: current,
                counters,
                messages,
                estimatedInputTokens,
                recoveryUsed
            }, knownProviderFailure);
        }
    }
    async #evaluateModelTurn(checkpoint, attempted, correction, authorityError) {
        const attemptedEvent = {
            type: 'model.attempted',
            payload: Object.freeze({
                observationSchemaVersion: 1,
                attemptKind: attempted.attemptKind,
                outcome: 'succeeded',
                durationMs: attempted.activeRuntimeMs,
                errorCode: null
            })
        };
        let plan;
        let journalTurn = null;
        try {
            const usage = detachModelUsage(modelTurnUsageDataProperty(attempted.turn));
            const startPrice = this.#profile.resolveModelPrice(checkpoint.model.model, new Date(attempted.requestStartedAt));
            const endPrice = this.#profile.resolveModelPrice(checkpoint.model.model, new Date(attempted.occurredAt));
            // The public API has no billing timestamp or per-request debited amount.
            // Crossing a tariff boundary is bounded using the greater rate, rather
            // than claiming the whole response was billed at the run's start price.
            const changed = startPrice?.catalogVersion !== endPrice?.catalogVersion;
            const price = startPrice === undefined || endPrice === undefined ? undefined
                : endPrice.outputPicoYuanPerMillionTokens > startPrice.outputPicoYuanPerMillionTokens
                    ? endPrice : startPrice;
            const calculated = calculateModelCost(price, usage);
            const requestCost = changed && calculated.kind === 'exact'
                ? Object.freeze({ ...calculated, kind: 'upper_bound' }) : calculated;
            const recordedUsage = recordRunUsage(checkpoint.usage, usage, checkpoint.modelPrice === null && checkpoint.usage.cost === undefined && price === undefined
                ? undefined : requestCost);
            const accounted = this.#recordProviderUsage(this.#runBudget(checkpoint), attempted.counters, 0, usage?.totalTokens ?? 0);
            const counters = accounted.counters;
            const budgetError = attempted.budgetError ?? accounted.budgetError;
            const observationCounters = Object.freeze({
                ...checkpoint.observationCounters,
                providerInputTokens: mergedProviderUsage(attempted.previousProviderUsage.providerInputTokens, usage?.inputTokens),
                providerOutputTokens: mergedProviderUsage(attempted.previousProviderUsage.providerOutputTokens, usage?.outputTokens),
                providerTotalTokens: mergedProviderUsage(attempted.previousProviderUsage.providerTotalTokens, usage?.totalTokens),
                providerActiveDurationMs: knownObservation(checkpoint.observationCounters.providerActiveDurationMs, counters.usedActiveRuntimeMs)
            });
            const common = Object.freeze({
                budgetCounters: counters,
                observationCounters,
                usage: recordedUsage,
                providerDispatch: Object.freeze({ state: 'idle' }),
                messages: attempted.messages,
                estimatedInputTokens: attempted.estimatedInputTokens,
                recoveryUsed: attempted.recoveryUsed,
                modelTurn: null
            });
            try {
                const detachedTurn = snapshotModelTurnForJournal(attempted.turn);
                const detachedUsage = detachModelUsage(detachedTurn.usage);
                if (!sameModelUsage(usage, detachedUsage)) {
                    throw new TypeError('model turn usage changed during detachment');
                }
                journalTurn = detachedTurn;
                if (authorityError !== undefined) {
                    plan = Object.freeze({ kind: 'fail', error: authorityError, changes: common,
                        drafts: Object.freeze([attemptedEvent]) });
                }
                else if (budgetError !== null) {
                    plan = Object.freeze({
                        kind: 'fail',
                        error: budgetError,
                        changes: common,
                        drafts: Object.freeze([attemptedEvent])
                    });
                }
                else {
                    plan = this.#planSuccessfulModelTurn(checkpoint, attempted, detachedTurn, counters, correction, common, attemptedEvent);
                }
            }
            catch (error) {
                journalTurn = null;
                plan = Object.freeze({
                    kind: 'fail',
                    error: budgetError ?? asAgentError(error),
                    changes: common,
                    drafts: Object.freeze([attemptedEvent])
                });
            }
        }
        catch (error) {
            plan = Object.freeze({
                kind: 'fail',
                error: asAgentError(error),
                changes: Object.freeze({
                    budgetCounters: attempted.counters,
                    providerDispatch: Object.freeze({ state: 'idle' }),
                    messages: attempted.messages,
                    estimatedInputTokens: attempted.estimatedInputTokens,
                    recoveryUsed: attempted.recoveryUsed,
                    modelTurn: null
                }),
                drafts: Object.freeze([attemptedEvent])
            });
        }
        if (journalTurn !== null) {
            const detachedTurn = journalTurn;
            this.#recordContentJournal(() => Object.freeze({
                type: 'provider.response',
                occurredAt: attempted.occurredAt,
                runRef: checkpoint.runRef,
                requestRef: checkpoint.requestRef,
                ordinal: this.#providerAttemptOrdinal(checkpoint),
                attemptKind: attempted.attemptKind,
                turn: detachedTurn
            }));
        }
        return await this.#persistSuccessfulModelTurn(checkpoint, plan, attempted.occurredAt);
    }
    #planSuccessfulModelTurn(checkpoint, attempted, turn, counters, correction, initialCommon, attemptedEvent) {
        let common = initialCommon;
        try {
            const reasoningSegments = appendRunReasoningSegment(checkpoint.reasoningSegments, {
                step: checkpoint.step,
                turn: counters.modelTurns,
                reasoning: turn.reasoning
            });
            common = Object.freeze({ ...common, reasoningSegments });
            const finishReason = turn.finishReason;
            const toolCalls = turn.toolCalls;
            const refusal = turn.refusal;
            const text = turn.text;
            const rawProviderState = turn.providerState;
            const completedEvent = {
                type: 'model.completed',
                payload: {
                    kind: correction ? 'correction' : 'normal',
                    finishReason,
                    toolCallCount: toolCalls.length
                }
            };
            if (refusal !== undefined && refusal.length > 0) {
                return Object.freeze({
                    kind: 'fail',
                    error: modelProtocolError('provider_refusal'),
                    changes: common,
                    drafts: Object.freeze([attemptedEvent, completedEvent]),
                    detailOverride: Object.freeze({ reason: 'provider_refusal' })
                });
            }
            if (toolCalls.length > 0) {
                if (correction || finishReason !== 'tool_calls') {
                    return Object.freeze({
                        kind: 'fail',
                        error: modelProtocolError(correction ? 'correction_contains_tool_calls' : 'tool_calls_finish_reason_missing'),
                        changes: common,
                        drafts: Object.freeze([attemptedEvent, completedEvent])
                    });
                }
                const priorCallIds = new Set(checkpoint.toolLedgers.flatMap(ledger => (ledger.calls.map(call => call.callId))));
                if (toolCalls.some(call => priorCallIds.has(call.callId))) {
                    return Object.freeze({
                        kind: 'fail',
                        error: modelProtocolError('invalid_tool_call_identity'),
                        changes: common,
                        drafts: Object.freeze([attemptedEvent, completedEvent])
                    });
                }
                let ledger;
                try {
                    ledger = createToolExecutionLedger(checkpoint.step, toolCalls);
                }
                catch {
                    return Object.freeze({
                        kind: 'fail',
                        error: modelProtocolError('invalid_tool_call_identity'),
                        changes: common,
                        drafts: Object.freeze([attemptedEvent, completedEvent])
                    });
                }
                const providerState = rawProviderState === undefined
                    ? undefined
                    : parseProviderTurnState(rawProviderState);
                if (providerState !== undefined &&
                    (providerState.profileId !== checkpoint.profileId ||
                        providerState.profileVersion !== checkpoint.profileVersion)) {
                    throw new TypeError('assistant provider state profile is invalid');
                }
                const assistant = Object.freeze({
                    role: 'assistant',
                    content: text.length === 0 ? null : text,
                    toolCalls: Object.freeze(ledger.calls.map(call => Object.freeze({
                        callId: call.callId,
                        name: call.toolName,
                        argumentsText: call.argumentsText,
                        arguments: call.arguments
                    }))),
                    ...(providerState === undefined ? {} : { providerState })
                });
                const generationPlanner = checkpoint.contextRuntimeMode === 'generation_planner';
                const messages = generationPlanner
                    ? attempted.messages
                    : Object.freeze([...attempted.messages, assistant]);
                const estimatedInputTokens = generationPlanner
                    ? attempted.estimatedInputTokens
                    : attempted.estimatedInputTokens + estimatedTokensFor(assistant);
                return Object.freeze({
                    kind: 'commit',
                    status: 'evaluating_tools',
                    changes: Object.freeze({
                        ...common,
                        messages,
                        estimatedInputTokens,
                        ...(generationPlanner
                            ? { pendingContextMessages: Object.freeze([assistant]) }
                            : {}),
                        toolLedgers: Object.freeze([...checkpoint.toolLedgers, ledger]),
                        preparedBatch: null,
                        interruption: null
                    }),
                    drafts: Object.freeze([
                        attemptedEvent,
                        completedEvent,
                        {
                            type: 'tool.batch_planned',
                            payload: { step: checkpoint.step, callCount: ledger.calls.length }
                        }
                    ])
                });
            }
            const normalizedText = text.normalize('NFC').trim();
            if (finishReason === 'stop' && normalizedText.length > 0 && !hasInternalReplyBlock(normalizedText)) {
                const output = this.#assistantMessage(checkpoint, normalizedText);
                const completion = completionFromTerminalOutput({
                    requestKind: checkpoint.requestKind,
                    output,
                    visibleToolOutput: 'none'
                });
                return Object.freeze({
                    kind: 'commit',
                    status: 'completed',
                    changes: Object.freeze({
                        ...common,
                        output,
                        ...(rawProviderState === undefined ? {} : { terminalProviderState: parseProviderTurnState(rawProviderState) }),
                        completion
                    }),
                    drafts: Object.freeze([
                        attemptedEvent,
                        completedEvent,
                        {
                            type: 'run.completed',
                            payload: { completionKind: completion.kind }
                        }
                    ])
                });
            }
            if (correction) {
                return Object.freeze({
                    kind: 'fail',
                    error: modelProtocolError('invalid_correction_response'),
                    changes: common,
                    drafts: Object.freeze([attemptedEvent, completedEvent])
                });
            }
            if (checkpoint.contextRuntimeMode === 'generation_planner') {
                return Object.freeze({
                    kind: 'commit',
                    status: 'calling_model',
                    changes: Object.freeze({
                        ...common,
                        forceCorrection: true
                    }),
                    drafts: Object.freeze([attemptedEvent, completedEvent])
                });
            }
            try {
                const budget = this.#runBudget(checkpoint);
                let correctionCounters = budget.recordCorrection(counters);
                const maxOutputTokens = this.#availableOutputTokens(checkpoint, correctionCounters, attempted.estimatedInputTokens, 'correction');
                correctionCounters = budget.reserveModelTurn(correctionCounters, {
                    kind: 'correction',
                    estimatedInputTokens: attempted.estimatedInputTokens,
                    maxOutputTokens
                });
                return Object.freeze({
                    kind: 'commit',
                    status: 'correcting',
                    changes: Object.freeze({
                        ...common,
                        budgetCounters: correctionCounters,
                        modelTurn: Object.freeze({ kind: 'correction', maxOutputTokens })
                    }),
                    drafts: Object.freeze([
                        attemptedEvent,
                        completedEvent,
                        {
                            type: 'model.started',
                            payload: {
                                kind: 'correction',
                                turn: correctionCounters.modelTurns
                            }
                        }
                    ])
                });
            }
            catch (error) {
                return Object.freeze({
                    kind: 'fail',
                    error: asAgentError(error),
                    changes: common,
                    drafts: Object.freeze([attemptedEvent, completedEvent])
                });
            }
        }
        catch (error) {
            return Object.freeze({
                kind: 'fail',
                error: asAgentError(error),
                changes: common,
                drafts: Object.freeze([attemptedEvent])
            });
        }
    }
    async #persistSuccessfulModelTurn(checkpoint, plan, occurredAt) {
        try {
            if (plan.kind === 'fail') {
                return await this.#fail(checkpoint, plan.error, plan.drafts, plan.changes, plan.detailOverride, occurredAt);
            }
            return await this.#commit(checkpoint, plan.status, plan.changes, plan.drafts, true, occurredAt);
        }
        catch (error) {
            if (error instanceof ConcurrentTerminalError)
                throw error;
            throw new ModelSuccessPersistenceError(error);
        }
    }
    async #preflightTools(checkpoint, signal) {
        const ledger = checkpoint.toolLedgers.at(-1);
        if (ledger === undefined || ledger.step !== checkpoint.step) {
            throw new TypeError('planned tool ledger is missing');
        }
        let counters;
        try {
            counters = this.#runBudget(checkpoint).reserveToolBatch(checkpoint.budgetCounters, ledger.calls.length);
        }
        catch (error) {
            if (!(error instanceof AgentError) || error.code !== 'run_budget_exceeded')
                throw error;
            const failedLedger = failToolExecutionLedger(ledger, failedToolResult());
            return await this.#commit(checkpoint, 'executing_tools', {
                toolLedgers: this.#replaceLastLedger(checkpoint, failedLedger),
                preparedBatch: completedBatchFromLedger(failedLedger),
                forceCorrection: true
            }, ledger.calls.map(call => ({
                type: 'tool.failed',
                payload: { callId: call.callId, toolName: call.toolName, reason: 'tool_budget_exceeded' }
            })));
        }
        const runtime = this.#runtime(checkpoint.runId);
        this.#assertSnapshot(checkpoint, runtime.snapshot);
        const preparationContext = await this.#raceAbort(runtime.prepareToolContext(checkpoint, signal), signal);
        const calls = Object.freeze(ledger.calls.map(call => Object.freeze({
            runId: checkpoint.runId,
            runRef: checkpoint.runRef,
            callId: call.callId,
            snapshotId: checkpoint.toolSnapshot.id,
            requestedName: call.toolName,
            arguments: call.arguments
        })));
        const preflight = await this.#raceAbort(this.#scheduler.preflight(calls, {
            snapshot: runtime.snapshot,
            context: preparationContext,
            remainingToolCalls: checkpoint.budgetLimits.maxToolCalls -
                checkpoint.budgetCounters.toolCalls
        }), signal);
        if (preflight.kind === 'failed') {
            const failedLedger = failToolExecutionLedger(ledger, failedToolResult());
            return await this.#commit(checkpoint, 'executing_tools', {
                toolLedgers: this.#replaceLastLedger(checkpoint, failedLedger),
                preparedBatch: completedBatchFromLedger(failedLedger),
                budgetCounters: counters,
                forceCorrection: true
            }, ledger.calls.map(call => ({
                type: 'tool.failed',
                payload: { callId: call.callId, toolName: call.toolName, reason: preflight.code }
            })));
        }
        let preparedLedger = applyToolPreflight(ledger, preflight.batch);
        let preparedBatch = preflight.batch;
        if (preflight.kind === 'approval_required') {
            const activated = await this.#activateNextApproval(checkpoint, preparedBatch, preparedLedger, preparationContext, signal);
            preparedBatch = activated.batch;
            preparedLedger = activated.ledger;
            if (activated.interruption !== null) {
                return await this.#commit(checkpoint, 'waiting_approval', {
                    toolLedgers: this.#replaceLastLedger(checkpoint, preparedLedger),
                    preparedBatch,
                    budgetCounters: counters,
                    interruption: activated.interruption
                }, [
                    {
                        type: 'approval.required',
                        payload: {
                            approvalId: activated.interruption.approvalId,
                            callId: activated.interruption.callId
                        }
                    },
                    { type: 'run.paused', payload: { reason: 'approval_required' } }
                ]);
            }
        }
        return await this.#commit(checkpoint, 'executing_tools', {
            toolLedgers: this.#replaceLastLedger(checkpoint, preparedLedger),
            preparedBatch,
            budgetCounters: counters
        }, this.#toolExecutionEvents(preparedLedger));
    }
    async #executeTools(checkpoint, signal) {
        const batch = checkpoint.preparedBatch;
        const ledger = checkpoint.toolLedgers.at(-1);
        if (batch === null || ledger === undefined) {
            throw new TypeError('prepared tool execution state is missing');
        }
        const runtime = this.#runtime(checkpoint.runId);
        this.#assertSnapshot(checkpoint, runtime.snapshot);
        this.#startedToolCalls.set(checkpoint.runId, new Set());
        const execution = await this.#raceAbort(this.#scheduler.execute(batch, {
            snapshot: runtime.snapshot,
            contextFor: async (capability) => {
                await runtime.checkBoundary?.('tool', signal);
                const context = await runtime.contextFor(capability, checkpoint, signal);
                this.#assertNotAborted(signal);
                const approved = checkpoint.approvalHistory.find(item => (item.callId === capability.callId && item.step === checkpoint.step &&
                    item.decision?.kind === 'approved'));
                this.#markToolStarted(checkpoint.runId, capability.callId);
                return approved?.decision === undefined
                    ? context
                    : Object.freeze({ ...context, approval: approved.decision });
            },
            signal
        }), signal);
        const completedLedger = completeToolExecutionLedger(ledger, execution.results);
        const forceCorrection = checkpoint.forceCorrection ||
            toolLedgerRequiresToolDisabledFinalResponse(completedLedger);
        const toolMessages = toolLedgerModelMessages(completedLedger);
        const generationPlanner = checkpoint.contextRuntimeMode === 'generation_planner';
        const messages = generationPlanner
            ? checkpoint.messages
            : Object.freeze([...checkpoint.messages, ...toolMessages]);
        const estimatedInputTokens = generationPlanner
            ? checkpoint.estimatedInputTokens
            : checkpoint.estimatedInputTokens +
                toolMessages.reduce((total, message) => total + estimatedTokensFor(message), 0);
        const pendingContextMessages = generationPlanner
            ? Object.freeze([...checkpoint.pendingContextMessages, ...toolMessages])
            : checkpoint.pendingContextMessages;
        const attemptEvents = execution.results.flatMap(result => (result.attemptObservations.map(observation => ({
            type: 'tool.attempted',
            payload: Object.freeze({
                observationSchemaVersion: 1,
                ordinal: observation.ordinal,
                outcome: observation.outcome,
                durationMs: observation.durationMs,
                resultCode: observation.resultCode
            })
        }))));
        const completionEvents = completedLedger.calls.map((call) => ({
            type: call.result?.status === 'success'
                ? 'tool.completed'
                : call.result?.status === 'denied'
                    ? 'tool.denied'
                    : 'tool.failed',
            payload: {
                callId: call.callId,
                toolName: call.toolName,
                status: call.status
            }
        }));
        const events = [...attemptEvents, ...completionEvents];
        const common = {
            messages,
            estimatedInputTokens,
            pendingContextMessages,
            observationCounters: Object.freeze({
                ...checkpoint.observationCounters,
                toolAttempts: incrementObservation(checkpoint.observationCounters.toolAttempts, countScheduledToolAttempts(execution.results))
            }),
            toolLedgers: this.#replaceLastLedger(checkpoint, completedLedger),
            preparedBatch: null,
            interruption: null,
            modelTurn: null,
            forceCorrection
        };
        if (toolLedgerHasVisibleOutput(completedLedger)) {
            const readyToComplete = await this.#commit(checkpoint, 'calling_model', {
                ...common,
                output: null,
                step: checkpoint.step + 1
            }, events);
            if (isTerminalRunStatus(readyToComplete.status))
                return readyToComplete;
            const completed = await this.#completeVisibleOutput(readyToComplete);
            this.#startedToolCalls.delete(checkpoint.runId);
            return completed;
        }
        if (toolLedgerHasIndeterminate(completedLedger)) {
            const failed = await this.#fail(checkpoint, toolOutcomeUnknown(), events, common);
            this.#startedToolCalls.delete(checkpoint.runId);
            return failed;
        }
        const mayReserveNormal = checkpoint.modelLoopPolicy.kind === 'adaptive_context' ||
            checkpoint.budgetCounters.modelTurns < checkpoint.modelLoopPolicy.maxModelTurns -
                checkpoint.budgetLimits.maxCorrectionTurns;
        if (!forceCorrection && mayReserveNormal) {
            if (generationPlanner) {
                const next = await this.#commit(checkpoint, 'preparing', {
                    ...common,
                    step: checkpoint.step + 1,
                    providerGeneration: checkpoint.providerGeneration
                }, events);
                this.#startedToolCalls.delete(checkpoint.runId);
                return next;
            }
            const reservationCheckpoint = Object.freeze({
                ...checkpoint,
                messages,
                estimatedInputTokens
            });
            let reservation;
            try {
                reservation = this.#reserveModelTurn(reservationCheckpoint, 'normal');
            }
            catch (error) {
                const failed = await this.#fail(checkpoint, asAgentError(error), events, common);
                this.#startedToolCalls.delete(checkpoint.runId);
                return failed;
            }
            const next = await this.#commit(checkpoint, 'calling_model', {
                ...common,
                step: checkpoint.step + 1,
                budgetCounters: reservation.counters,
                modelTurn: reservation.turn
            }, [...events, {
                    type: 'model.started',
                    payload: { kind: 'normal', turn: reservation.counters.modelTurns }
                }]);
            this.#startedToolCalls.delete(checkpoint.runId);
            return next;
        }
        const next = await this.#commit(checkpoint, 'calling_model', {
            ...common,
            step: checkpoint.step + 1
        }, events);
        this.#startedToolCalls.delete(checkpoint.runId);
        return next;
    }
    async #completeVisibleOutput(checkpoint) {
        const ledger = checkpoint.toolLedgers.at(-1);
        if (checkpoint.status !== 'calling_model' || ledger === undefined ||
            !toolLedgerHasVisibleOutput(ledger) || checkpoint.output !== null ||
            checkpoint.modelTurn !== null) {
            throw new TypeError('visible-output completion state is invalid');
        }
        const completion = completionFromTerminalOutput({
            requestKind: checkpoint.requestKind,
            output: null,
            visibleToolOutput: 'confirmed'
        });
        return await this.#commit(checkpoint, 'completed', { completion }, [{
                type: 'run.completed',
                payload: { completionKind: completion.kind }
            }]);
    }
    async #providerCall(request, runSignal, timeoutMs, onDispatch) {
        this.#assertNotAborted(runSignal);
        const controller = new AbortController();
        let timedOut = false;
        const abort = () => controller.abort();
        runSignal.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, timeoutMs);
        timer.unref?.();
        try {
            const abortPromise = new Promise((_resolve, reject) => {
                controller.signal.addEventListener('abort', () => {
                    reject(timedOut
                        ? new ModelProviderError({
                            code: 'provider_timeout',
                            stage: 'model.response',
                            retryable: true,
                            userMessage: 'AI 服务响应超时，请稍后重试。'
                        })
                        : new RunAbortedError());
                }, { once: true });
            });
            const pending = this.#adapter.complete(request, controller.signal);
            // Observe the actual handoff only after reservation, cancellation and authority checks.
            try {
                onDispatch?.();
            }
            catch { /* Diagnostics cannot change provider execution. */ }
            return await Promise.race([pending, abortPromise]);
        }
        finally {
            clearTimeout(timer);
            runSignal.removeEventListener('abort', abort);
        }
    }
    #runBudget(checkpoint) {
        return this.#budget.withLimits(checkpoint.budgetLimits, checkpoint.modelLoopPolicy);
    }
    #recordProviderUsage(budget, counters, activeRuntimeMs, providerReportedTokens = 0) {
        const boundedActiveRuntimeMs = Math.min(activeRuntimeMs, budget.remainingActiveMs(counters));
        const boundedProviderReportedTokens = Math.min(providerReportedTokens, Number.MAX_SAFE_INTEGER - counters.providerReportedTokens);
        let budgetError = null;
        if (boundedActiveRuntimeMs !== activeRuntimeMs ||
            boundedProviderReportedTokens !== providerReportedTokens) {
            try {
                budget.recordUsage(counters, {
                    activeRuntimeMs,
                    providerReportedTokens
                });
            }
            catch (error) {
                const agentError = asAgentError(error);
                if (agentError.code !== 'run_budget_exceeded')
                    throw error;
                budgetError = agentError;
            }
            if (budgetError === null) {
                throw new TypeError('run budget accepted usage beyond its remaining capacity');
            }
        }
        return Object.freeze({
            counters: budget.recordUsage(counters, {
                activeRuntimeMs: boundedActiveRuntimeMs,
                providerReportedTokens: boundedProviderReportedTokens
            }),
            budgetError
        });
    }
    #providerTimeout(checkpoint, counters) {
        const deadlineRemaining = new Date(checkpoint.deadlineAt).getTime() - this.#now().getTime();
        const activeRemaining = this.#runBudget(checkpoint).remainingActiveMs(counters);
        const timeout = Math.min(checkpoint.budgetLimits.providerTimeoutMs, deadlineRemaining, activeRemaining);
        if (timeout <= 0)
            throw new RunAbortedError();
        return Math.max(1, Math.floor(timeout));
    }
    async #raceAbort(promise, signal) {
        this.#assertNotAborted(signal);
        let onAbort;
        const aborted = new Promise((_resolve, reject) => {
            onAbort = () => reject(new RunAbortedError());
            signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
            return await Promise.race([promise, aborted]);
        }
        finally {
            if (onAbort !== undefined)
                signal.removeEventListener('abort', onAbort);
        }
    }
    async #commit(checkpoint, status, changes, drafts, closeActivityBoundary = true, occurredAt) {
        const next = this.#next(checkpoint, status, changes, drafts, closeActivityBoundary, occurredAt);
        const closesActivity = closeActivityBoundary !== false &&
            (isTerminalRunStatus(status) || status === 'waiting_approval');
        try {
            let stored;
            if (isTerminalRunStatus(next.status)) {
                const snapshot = createRunTerminalSnapshot(next);
                let candidate = null;
                let projectionFailed = false;
                try {
                    candidate = createTraceCandidate({ checkpoint: next, snapshot });
                }
                catch {
                    projectionFailed = true;
                }
                const receipt = snapshotTerminalReceiptForJournal(await this.#store.commitTerminal(checkpoint, next, snapshot));
                this.#recordContentJournal(() => Object.freeze({
                    type: 'run.terminal_committed',
                    occurredAt: next.updatedAt,
                    runRef: next.runRef,
                    requestRef: next.requestRef,
                    checkpoint: snapshotRunCheckpointForJournal(next),
                    receipt: snapshotTerminalReceiptForJournal(receipt)
                }));
                const terminal = Object.freeze({ snapshot, receipt });
                this.#terminalFacts.set(next, terminal);
                if (projectionFailed) {
                    try {
                        this.#onTraceCandidateProjectionFailure?.('projection_rejected');
                    }
                    catch {
                        // Trace diagnostics must never change the committed terminal result.
                    }
                }
                if (candidate !== null) {
                    try {
                        this.#onCommittedTraceCandidate?.(candidate);
                    }
                    catch {
                        // A committed terminal result is authoritative even if its trace sink fails.
                    }
                }
                stored = next;
            }
            else {
                stored = await this.#store.compareAndSet(checkpoint, next);
            }
            if (closesActivity)
                this.#engineActivityStarts.delete(checkpoint.runId);
            this.#notifyNewEvents(checkpoint, stored);
            return stored;
        }
        catch (error) {
            if (error instanceof RunStoreConflictError) {
                this.#engineActivityStarts.delete(checkpoint.runId);
                const tombstone = await this.#store.loadTombstone(checkpoint.runId)
                    .catch(() => null);
                if (tombstone !== null)
                    throw new ConcurrentTerminalError(tombstone);
                throw checkpointConflict(error);
            }
            throw error;
        }
    }
    #next(checkpoint, status, changes, drafts, activityBoundary = 'degrade', occurredAt = this.#timestamp()) {
        const boundedChanges = this.#boundaryObservationChanges(checkpoint, status, changes, activityBoundary);
        const events = drafts.map((draft, offset) => createRunEvent({
            eventId: this.#generateId(),
            runId: checkpoint.runId,
            sessionId: checkpoint.sessionId,
            sequence: checkpoint.nextEventSequence + offset,
            occurredAt,
            type: draft.type,
            payload: draft.payload ?? EMPTY_PAYLOAD
        }));
        const budgetCounters = boundedChanges.budgetCounters ?? checkpoint.budgetCounters;
        const toolLedgers = boundedChanges.toolLedgers ?? checkpoint.toolLedgers;
        const interruption = boundedChanges.interruption === undefined
            ? checkpoint.interruption
            : boundedChanges.interruption;
        const approvalHistory = boundedChanges.approvalHistory ?? checkpoint.approvalHistory;
        const observationCounters = synchronizedObservationCounters(boundedChanges.observationCounters ?? checkpoint.observationCounters, budgetCounters, toolLedgers, interruption, approvalHistory, drafts.filter(draft => draft.type === 'model.completed').length);
        return nextRunCheckpoint(checkpoint, status, {
            ...boundedChanges,
            observationCounters
        }, events, occurredAt);
    }
    #boundaryObservationChanges(checkpoint, status, changes, activityBoundary) {
        if (activityBoundary === false)
            return changes;
        if (!isTerminalRunStatus(status) && status !== 'waiting_approval')
            return changes;
        let observationCounters = changes.observationCounters ??
            checkpoint.observationCounters;
        const providerDispatch = changes.providerDispatch ?? checkpoint.providerDispatch;
        const engineActivity = changes.engineActivity ?? checkpoint.engineActivity;
        let exactEngineSpan = activityBoundary === true;
        if (providerDispatch.state === 'reserved') {
            observationCounters = unavailableProviderObservations(observationCounters);
            exactEngineSpan = false;
        }
        if (engineActivity.state === 'reserved') {
            const startedAt = this.#engineActivityStarts.get(checkpoint.runId);
            if (exactEngineSpan && startedAt !== undefined) {
                observationCounters = Object.freeze({
                    ...observationCounters,
                    engineActiveDurationMs: incrementObservation(observationCounters.engineActiveDurationMs, boundedMonotonicDurationMs(startedAt, this.#safeMonotonicNow()))
                });
            }
            else {
                observationCounters = unavailableEngineObservations(observationCounters);
            }
        }
        return Object.freeze({
            ...changes,
            observationCounters,
            providerDispatch: Object.freeze({ state: 'idle' }),
            engineActivity: Object.freeze({ state: 'idle' })
        });
    }
    async #fail(checkpoint, error, prefixEvents = [], changes = {}, detailOverride, occurredAt) {
        if (isTerminalRunStatus(checkpoint.status))
            return checkpoint;
        this.#controllers.get(checkpoint.runId)?.abort('fatal_error');
        const serialized = detailOverride === undefined
            ? serializeAgentError(error)
            : Object.freeze({
                ...serializeAgentError(error),
                details: Object.freeze({ ...error.details, ...detailOverride })
            });
        return await this.#commit(checkpoint, 'failed', {
            ...changes,
            modelTurn: null,
            preparedBatch: null,
            interruption: null,
            error: serialized
        }, [...prefixEvents, {
                type: 'run.failed',
                payload: { code: serialized.code, stage: serialized.stage }
            }], true, occurredAt);
    }
    #assistantMessage(checkpoint, text) {
        const createdAt = this.#timestamp();
        return Object.freeze({
            id: this.#generateId(),
            role: 'assistant',
            parts: Object.freeze([{ type: 'text', text }]),
            createdAt,
            provenance: Object.freeze({
                source: 'model',
                trust: 'untrusted',
                sensitivity: 'group',
                sourceId: checkpoint.runId,
                createdAt
            })
        });
    }
    async #revalidateApprovedCapability(checkpoint, capability, interruption, approver, signal) {
        const runtime = this.#runtime(checkpoint.runId);
        this.#assertSnapshot(checkpoint, runtime.snapshot);
        const context = await this.#raceAbort(runtime.prepareToolContext(checkpoint, signal), signal);
        const currentRole = actorRole(context);
        if (context.profile !== interruption.approverPolicy.profile ||
            context.facts.botId !== checkpoint.sessionAddress.botId ||
            context.facts.actor.userId !== interruption.requester.userId ||
            currentRole !== interruption.requester.role ||
            !sameAddress({
                botId: context.facts.botId,
                scope: context.facts.scope
            }, checkpoint.sessionAddress))
            return null;
        const currentControl = runtime.approvalControlContext === undefined
            ? Object.freeze({
                eligibleApprovers: Object.freeze([interruption.requester])
            })
            : await this.#raceAbort(runtime.approvalControlContext(checkpoint, context, signal), signal);
        if (!Array.isArray(currentControl.eligibleApprovers) ||
            !currentControl.eligibleApprovers.some(actor => (actor.userId === approver.userId && actor.role === approver.role)))
            return null;
        const call = Object.freeze({
            runId: checkpoint.runId,
            runRef: checkpoint.runRef,
            callId: capability.callId,
            snapshotId: checkpoint.toolSnapshot.id,
            requestedName: capability.toolName,
            arguments: capability.canonicalArguments
        });
        const preflight = await this.#raceAbort(this.#scheduler.preflight([call], {
            snapshot: runtime.snapshot,
            context,
            remainingToolCalls: 1
        }), signal);
        if (preflight.kind === 'failed' || preflight.batch.calls.length !== 1)
            return null;
        const prepared = preflight.batch.calls[0];
        if (prepared.kind === 'completed' || !sameJson(prepared.capability, capability))
            return null;
        return Object.freeze({ capability: prepared.capability, context });
    }
    async #activateNextApproval(checkpoint, inputBatch, inputLedger, inputContext, signal) {
        let batch = inputBatch;
        let ledger = inputLedger;
        let context = inputContext;
        while (true) {
            const index = batch.calls.findIndex(call => call.kind === 'approval_required');
            if (index < 0)
                return Object.freeze({ batch, ledger, interruption: null });
            const call = batch.calls[index];
            if (call.kind !== 'approval_required') {
                throw new TypeError('approval batch call is invalid');
            }
            if (context === undefined) {
                const runtime = this.#runtime(checkpoint.runId);
                this.#assertSnapshot(checkpoint, runtime.snapshot);
                context = await this.#raceAbort(runtime.prepareToolContext(checkpoint, signal), signal);
            }
            const interruption = await this.#approvalInterruption(checkpoint, call.capability, context, signal);
            if (interruption !== null) {
                return Object.freeze({ batch, ledger, interruption });
            }
            const result = approvalUnavailableResult();
            batch = this.#replacePreparedCall(batch, index, completedPreparedCall(call.capability.callId, call.capability.toolName, result));
            ledger = resolveToolApproval(ledger, call.capability.callId, {
                kind: 'denied', result
            });
        }
    }
    async #approvalInterruption(checkpoint, capability, context, signal) {
        const createdAt = this.#timestamp();
        const role = actorRole(context);
        const profile = context.profile;
        const allowedRoles = Object.freeze([
            'bot_master', 'group_owner', 'group_admin'
        ]);
        const requester = Object.freeze({
            userId: context.facts.actor.userId,
            role
        });
        const runtime = this.#runtime(checkpoint.runId);
        const control = runtime.approvalControlContext === undefined
            ? Object.freeze({ eligibleApprovers: Object.freeze([requester]) })
            : await this.#raceAbort(runtime.approvalControlContext(checkpoint, context, signal), signal);
        if (!Array.isArray(control.eligibleApprovers) ||
            control.eligibleApprovers.length > 32) {
            throw new TypeError('approval control context is invalid');
        }
        const seen = new Set();
        let eligible = control.eligibleApprovers.map(actor => {
            if (typeof actor.userId !== 'string' || actor.userId.length === 0 ||
                actor.userId.length > 128 ||
                !['bot_master', 'group_owner', 'group_admin', 'member'].includes(actor.role)) {
                throw new TypeError('approval control actor is invalid');
            }
            return Object.freeze({ userId: actor.userId, role: actor.role });
        }).filter(actor => {
            if (!allowedRoles.includes(actor.role) || seen.has(actor.userId))
                return false;
            seen.add(actor.userId);
            return profile !== 'strict' || actor.userId !== requester.userId;
        });
        if (eligible.length === 0)
            return null;
        let approvalAddress;
        if (checkpoint.sessionAddress.scope.kind === 'private') {
            const selected = eligible.find(actor => (actor.userId === requester.userId && profile !== 'strict')) ?? eligible.find(actor => actor.role === 'bot_master');
            if (selected === undefined)
                return null;
            eligible = [selected];
            approvalAddress = Object.freeze({
                botId: checkpoint.sessionAddress.botId,
                scope: Object.freeze({ kind: 'private', userId: selected.userId })
            });
        }
        else {
            approvalAddress = Object.freeze({
                botId: checkpoint.sessionAddress.botId,
                scope: Object.freeze({
                    kind: 'group',
                    groupId: checkpoint.sessionAddress.scope.groupId
                })
            });
        }
        return parseApprovalInterruption({
            schemaVersion: 1,
            approvalId: this.#generateId(),
            runId: checkpoint.runId,
            step: checkpoint.step,
            callId: capability.callId,
            toolFingerprint: checkpoint.toolSnapshot.fingerprint,
            argumentHash: capability.argumentHash,
            action: capability.toolName,
            target: targetLabel(capability),
            keyParameters: approvalKeyParameters(capability),
            requester,
            approverPolicy: Object.freeze({
                profile,
                allowedRoles,
                eligibleActorIds: Object.freeze(eligible.map(actor => actor.userId)),
                requireDifferentActor: profile === 'strict'
            }),
            approvalAddress,
            createdAt
        });
    }
    #replacePreparedCall(batch, index, replacement) {
        if (!Number.isSafeInteger(index) || index < 0 || index >= batch.calls.length) {
            throw new TypeError('prepared tool call index is invalid');
        }
        return Object.freeze({
            schemaVersion: 1,
            calls: Object.freeze(batch.calls.map((call, position) => (position === index ? replacement : call)))
        });
    }
    #toolExecutionEvents(ledger) {
        return ledger.calls.flatMap(call => {
            const requested = {
                type: 'tool.requested',
                payload: { callId: call.callId, toolName: call.toolName }
            };
            if (call.status === 'ready') {
                return [requested, {
                        type: 'tool.started',
                        payload: {
                            callId: call.callId,
                            toolName: call.toolName,
                            occurrenceId: call.occurrenceId
                        }
                    }];
            }
            if (call.status === 'succeeded') {
                return [requested, {
                        type: 'tool.completed',
                        payload: { callId: call.callId, toolName: call.toolName, status: call.status }
                    }];
            }
            if (call.status === 'denied' || call.status === 'rejected' ||
                call.status === 'expired') {
                return [requested, {
                        type: 'tool.denied',
                        payload: { callId: call.callId, toolName: call.toolName, status: call.status }
                    }];
            }
            return [requested, {
                    type: 'tool.failed',
                    payload: { callId: call.callId, toolName: call.toolName, status: call.status }
                }];
        });
    }
    #replaceLastLedger(checkpoint, ledger) {
        if (checkpoint.toolLedgers.length === 0) {
            throw new TypeError('tool ledger replacement target is missing');
        }
        return Object.freeze([
            ...checkpoint.toolLedgers.slice(0, -1),
            ledger
        ]);
    }
    #markToolStarted(runId, callId) {
        const started = this.#startedToolCalls.get(runId) ?? new Set();
        started.add(callId);
        this.#startedToolCalls.set(runId, started);
    }
    #assertSnapshot(checkpoint, snapshot) {
        const toolWireSnapshot = checkpoint.toolWireSnapshot === null
            ? null
            : createToolWireSnapshotV1(snapshot.modelTools);
        if (snapshot.id !== checkpoint.toolSnapshot.id ||
            snapshot.fingerprint !== checkpoint.toolSnapshot.fingerprint ||
            (checkpoint.toolWireSnapshot !== null &&
                (toolWireSnapshot?.hash !== checkpoint.toolWireSnapshot.hash ||
                    toolWireSnapshot.estimatedTokens !== checkpoint.toolWireSnapshot.estimatedTokens))) {
            throw new AgentError({
                code: 'checkpoint_invalid',
                stage: 'run.snapshot',
                retryable: false,
                userMessage: '任务工具配置已变化，请重新发起。'
            });
        }
    }
    #runtime(runId) {
        const runtime = this.#runtimeBindings.get(runId);
        if (runtime === undefined) {
            throw new AgentError({
                code: 'checkpoint_invalid',
                stage: 'run.runtime',
                retryable: false,
                userMessage: '任务运行环境不可用，请重新发起。'
            });
        }
        return runtime;
    }
    #timestamp() {
        return this.#now().toISOString();
    }
    #recordContentJournal(createEvent) {
        try {
            this.#contentJournal?.record(createEvent());
        }
        catch {
            // Content journaling must never alter authoritative run behavior.
        }
    }
    #providerAttemptOrdinal(checkpoint) {
        const ordinal = checkpoint.observationCounters.providerAttempts;
        if (typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal < 1) {
            throw new TypeError('committed provider attempt ordinal is unavailable');
        }
        return ordinal;
    }
    #safeMonotonicNow() {
        try {
            return this.#monotonicNow();
        }
        catch {
            return Number.NaN;
        }
    }
    #deadlineExpired(checkpoint) {
        return this.#now().getTime() >= new Date(checkpoint.deadlineAt).getTime();
    }
    #deadlineTimer(checkpoint, controller) {
        const remaining = new Date(checkpoint.deadlineAt).getTime() - this.#now().getTime();
        if (remaining <= 0)
            return undefined;
        const timer = setTimeout(() => {
            void this.cancel(checkpoint.runId, 'deadline_exceeded').catch(() => undefined);
        }, remaining);
        timer.unref?.();
        return timer;
    }
    #linkExternalSignal(signal, controller) {
        if (signal === undefined)
            return () => undefined;
        const abort = () => controller.abort(boundedCancellationReason(typeof signal.reason === 'string' ? signal.reason : 'user_cancelled'));
        if (signal.aborted)
            abort();
        else
            signal.addEventListener('abort', abort, { once: true });
        return () => signal.removeEventListener('abort', abort);
    }
    #assertNotAborted(signal) {
        if (signal.aborted)
            throw new RunAbortedError();
    }
    #signalCancellationReason(signal) {
        return boundedCancellationReason(typeof signal.reason === 'string' ? signal.reason : 'user_cancelled');
    }
    #cleanupRun(runId, controller) {
        this.#runtimeBindings.delete(runId);
        this.#startedToolCalls.delete(runId);
        this.#engineActivityStarts.delete(runId);
        if (this.#controllers.get(runId) === controller) {
            this.#controllers.delete(runId);
        }
    }
    #notifyNewEvents(previous, next) {
        for (const event of next.events.slice(previous.events.length))
            this.#notify(event);
    }
    #notify(event) {
        if (this.#observer === undefined)
            return;
        try {
            const result = this.#observer(event);
            if (result instanceof Promise)
                void result.catch(() => undefined);
        }
        catch {
            // Observers are deliberately outside the persisted control plane.
        }
    }
}
