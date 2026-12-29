import { OpenAICompatibleAdapter } from '../../src/agent/model/openai-compatible-adapter.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AgentError } from '../../src/agent/contracts/error.js'
import type { AgentEvent } from '../../src/agent/contracts/event.js'
import type { RunAdvanceResult } from '../../src/agent/contracts/result.js'
import type {
  ModelAdapter,
  ModelMessage,
  ModelRequest,
  ModelTurn,
  ProviderRequestMetadata
} from '../../src/agent/model/model-adapter.js'
import { ModelProviderError, PROVIDER_BODY_MAX_LENGTH } from '../../src/agent/model/model-adapter.js'
import { deepSeekCompatibilityProfile } from '../../src/agent/model/deepseek-compatibility-profile.js'
import { standardOpenAIProfile } from '../../src/agent/model/standard-openai-profile.js'
import { createContextPlanV1, contextWireHash } from '../../src/agent/context/context-plan.js'
import {
  estimateModelMessagesTokens,
  serializedModelMessagesBytes,
  CONTEXT_TOKEN_ESTIMATOR_VERSION
} from '../../src/agent/context/context-token-estimator.js'
import { modelCapabilityStableHash } from '../../src/agent/model/model-capability.js'
import { createDefaultRunBudget } from '../../src/agent/run/run-budget.js'
import type {
  RunContentJournal,
  RunContentJournalEvent
} from '../../src/agent/run/run-content-journal.js'
import {
  createInitialRunCheckpoint,
  nextRunCheckpoint,
  parseRunCheckpoint,
  type RunCheckpoint
} from '../../src/agent/run/run-checkpoint.js'
import { createRunEvent } from '../../src/agent/run/run-events.js'
import {
  RunEngine,
  type RunEngineOptions,
  type StartRunInput
} from '../../src/agent/run/run-engine.js'
import { createRunTerminalSnapshot } from '../../src/agent/run/run-observation.js'
import { RUN_RESOURCE_LIMITS } from '../../src/agent/run/run-limits.js'
import { createToolWireSnapshotV1 } from '../../src/agent/run/model-turn-capacity.js'
import type { TraceCandidateV1 } from '../../src/agent/run/run-trace.js'
import {
  RunReferenceConflictError,
  RunStoreConflictError,
  type RunStore
} from '../../src/agent/run/run-store.js'
import { ToolScheduler } from '../../src/agent/run/tool-scheduler.js'
import type { ToolCall } from '../../src/agent/tools/tool-call.js'
import type {
  ToolExecutionContext,
  ToolPreparationContext,
  ToolRuntimeFacts
} from '../../src/agent/tools/tool-context.js'
import type { ToolDefinition } from '../../src/agent/tools/tool-definition.js'
import {
  completedPreparedCall,
  type PreparedToolCall,
  type SerializablePreparedCapability
} from '../../src/agent/tools/prepared-capability.js'
import { ToolRegistry, type ToolSnapshot } from '../../src/agent/tools/tool-registry.js'
import type { ToolResult } from '../../src/agent/tools/tool-result.js'
import type { ToolRuntime } from '../../src/agent/tools/tool-runtime.js'
import { InMemoryRunStore } from '../helpers/in-memory-run-store.js'
import { FIXTURE_MODEL_CAPABILITY } from '../helpers/trace-fixture.js'

const timestamp = '2026-07-14T00:00:00.000Z'
const deadlineAt = '2026-07-14T00:04:00.000Z'
const schema = Object.freeze({
  type: 'object' as const,
  properties: Object.freeze({ value: Object.freeze({ type: 'string' as const }) }),
  required: Object.freeze(['value']),
  additionalProperties: false as const
})

const facts: ToolRuntimeFacts = Object.freeze({
  botId: 'bot-1',
  actor: Object.freeze({ userId: 'actor-1', role: 'owner', isBotMaster: true }),
  channel: Object.freeze({ kind: 'group', botId: 'bot-1', groupId: 'group-1' }),
  scope: Object.freeze({ kind: 'group', groupId: 'group-1' }),
  botGroupRole: 'owner', actorGroupRole: 'owner', targetRole: 'member',
  targetIsBotMaster: false, targetExists: true
})
const intent = Object.freeze({
  trustedSources: Object.freeze(['current_request'] as const),
  actions: Object.freeze([]), explicitTargetIds: Object.freeze([]),
  mentionUserIds: Object.freeze([]), currentMessageId: 'message-current',
  replyMessageId: null
})

type ProviderJournalEvent = Extract<
  RunContentJournalEvent,
  { readonly type: 'provider.request' | 'provider.response' | 'provider.failure' }
>

function isProviderJournalEvent (
  event: RunContentJournalEvent
): event is ProviderJournalEvent {
  return event.type === 'provider.request' || event.type === 'provider.response' || event.type === 'provider.failure'
}

function success (text: string, effect: 'none' | 'background' | 'visible' = 'none'): ToolResult {
  return Object.freeze({
    status: 'success', effect,
    content: Object.freeze([{ type: 'text' as const, text }]),
    retryable: false
  })
}

function denied (text = '没有权限。'): ToolResult {
  return Object.freeze({
    status: 'denied', effect: 'none', reasonCode: 'permission_denied',
    userMessage: text, retryable: false
  })
}

function failed (text = '工具执行失败。'): ToolResult {
  return Object.freeze({
    status: 'failed', effect: 'none', errorCode: 'tool_execution_failed',
    userMessage: text, retryable: false
  })
}

function retryableFailure (): ToolResult {
  return Object.freeze({
    status: 'failed', effect: 'none', errorCode: 'upstream_unavailable',
    userMessage: '上游暂时不可用。', retryable: true
  })
}

function toolCall (
  index: number,
  callId: string,
  name: string,
  value = name
): ModelTurn['toolCalls'][number] {
  return Object.freeze({
    index, callId, name,
    argumentsText: JSON.stringify({ value }),
    arguments: Object.freeze({ value })
  })
}

function modelText (text: string, reasoning?: string): ModelTurn {
  return Object.freeze({
    text,
    toolCalls: Object.freeze([]),
    finishReason: 'stop',
    ...(reasoning === undefined
      ? {}
      : { reasoning: Object.freeze({ text: reasoning, truncated: false }) })
  })
}

function modelTools (
  calls: readonly ModelTurn['toolCalls'][number][],
  text = '内部过程正文',
  reasoning?: string
): ModelTurn {
  return Object.freeze({
    text,
    toolCalls: Object.freeze([...calls]),
    finishReason: 'tool_calls',
    ...(reasoning === undefined
      ? {}
      : { reasoning: Object.freeze({ text: reasoning, truncated: false }) })
  })
}

function deepSeekModelTools (
  calls: readonly ModelTurn['toolCalls'][number][],
  reasoning: string
): ModelTurn {
  return Object.freeze({
    ...modelTools(calls, '', reasoning),
    providerState: Object.freeze({
      profileId: deepSeekCompatibilityProfile.id,
      profileVersion: deepSeekCompatibilityProfile.version,
      payload: Object.freeze({ reasoningContent: reasoning })
    })
  })
}

type ScriptedItem = ModelTurn | Error | ((request: ModelRequest, signal: AbortSignal) => Promise<ModelTurn>)

class ScriptedAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = []
  readonly #items: ScriptedItem[]

  constructor (items: readonly ScriptedItem[]) {
    this.#items = [...items]
  }

  async complete (request: ModelRequest, signal: AbortSignal): Promise<ModelTurn> {
    this.requests.push(request)
    const item = this.#items.shift()
    if (item === undefined) throw new Error('script exhausted')
    if (item instanceof Error) throw item
    return typeof item === 'function' ? await item(request, signal) : item
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
}

function deferred<T> (): Deferred<T> {
  let resolveValue: ((value: T) => void) | undefined
  const promise = new Promise<T>(resolve => { resolveValue = resolve })
  return Object.freeze({
    promise,
    resolve: (value: T) => {
      if (resolveValue === undefined) throw new Error('deferred is unavailable')
      resolveValue(value)
    }
  })
}

function sequenceClock (...values: number[]): () => number {
  const remaining = [...values]
  return () => {
    const value = remaining.shift()
    if (value === undefined) throw new Error('monotonic clock script exhausted')
    return value
  }
}

function incrementalWallClock (): Readonly<{
  now: () => Date
  reads: () => number
}> {
  let reads = 0
  return Object.freeze({
    now: () => new Date(new Date(timestamp).getTime() + reads++),
    reads: () => reads
  })
}

class ActivityOrderStore extends InMemoryRunStore {
  readonly order: string[] = []

  override async compareAndSet (
    expected: RunCheckpoint,
    next: RunCheckpoint
  ): Promise<RunCheckpoint> {
    const stored = await super.compareAndSet(expected, next)
    if (expected.engineActivity.state === 'idle' &&
      next.engineActivity.state === 'reserved') {
      this.order.push('engine_reserved')
    }
    return stored
  }
}

class TerminalCaptureStore extends InMemoryRunStore {
  terminalCheckpoint: RunCheckpoint | null = null

  override async commitTerminal (
    expected: RunCheckpoint,
    next: RunCheckpoint,
    snapshot: Parameters<RunStore['commitTerminal']>[2]
  ): Promise<Awaited<ReturnType<RunStore['commitTerminal']>>> {
    this.terminalCheckpoint = next
    return await super.commitTerminal(expected, next, snapshot)
  }
}

class TraceProjectionFailureStore extends InMemoryRunStore {
  override async create (checkpoint: RunCheckpoint): Promise<RunCheckpoint> {
    const first = checkpoint.events[0]
    if (first === undefined) throw new TypeError('initial event is missing')
    const incompatible = parseRunCheckpoint({
      ...checkpoint,
      events: Object.freeze([
        Object.freeze({ ...first, type: 'run.started' as const }),
        ...checkpoint.events.slice(1)
      ])
    })
    return await super.create(incompatible)
  }
}

class TraceProjectionTerminalRaceStore extends TraceProjectionFailureStore {
  override async commitTerminal (
    expected: RunCheckpoint,
    _next: RunCheckpoint,
    _snapshot: Parameters<RunStore['commitTerminal']>[2]
  ): Promise<Awaited<ReturnType<RunStore['commitTerminal']>>> {
    const terminal = nextRunCheckpoint(expected, 'cancelled', {
      modelTurn: null,
      preparedBatch: null,
      interruption: null,
      providerDispatch: Object.freeze({ state: 'idle' }),
      engineActivity: Object.freeze({ state: 'idle' }),
      cancellationReason: 'concurrent_terminal'
    }, [], timestamp)
    await super.commitTerminal(
      expected,
      terminal,
      createRunTerminalSnapshot(terminal)
    )
    throw new RunStoreConflictError()
  }
}

class SimulatedProcessCrash extends Error {}

class RetryReservationCrashStore extends InMemoryRunStore {
  #offline = false

  restoreProcess (): void {
    this.#offline = false
  }

  override async compareAndSet (
    expected: RunCheckpoint,
    next: RunCheckpoint
  ): Promise<RunCheckpoint> {
    if (this.#offline) throw new SimulatedProcessCrash()
    const stored = await super.compareAndSet(expected, next)
    if (next.budgetCounters.providerRetries >
      expected.budgetCounters.providerRetries) {
      this.#offline = true
      throw new SimulatedProcessCrash()
    }
    return stored
  }

  override async commitTerminal (
    expected: RunCheckpoint,
    next: RunCheckpoint,
    snapshot: Parameters<RunStore['commitTerminal']>[2]
  ): Promise<Awaited<ReturnType<RunStore['commitTerminal']>>> {
    if (this.#offline) throw new SimulatedProcessCrash()
    return await super.commitTerminal(expected, next, snapshot)
  }
}

class RecoveryCommitCrashStore extends InMemoryRunStore {
  #offline = false

  restoreProcess (): void {
    this.#offline = false
  }

  override async compareAndSet (
    expected: RunCheckpoint,
    next: RunCheckpoint
  ): Promise<RunCheckpoint> {
    if (this.#offline) throw new SimulatedProcessCrash()
    const stored = await super.compareAndSet(expected, next)
    if (!expected.recoveryUsed && next.recoveryUsed) {
      this.#offline = true
      throw new SimulatedProcessCrash()
    }
    return stored
  }

  override async commitTerminal (
    expected: RunCheckpoint,
    next: RunCheckpoint,
    snapshot: Parameters<RunStore['commitTerminal']>[2]
  ): Promise<Awaited<ReturnType<RunStore['commitTerminal']>>> {
    if (this.#offline) throw new SimulatedProcessCrash()
    return await super.commitTerminal(expected, next, snapshot)
  }
}

class KnownFailureActionCommitCrashStore extends InMemoryRunStore {
  #offline = false
  crashed = false

  restoreProcess (): void {
    this.#offline = false
  }

  override async compareAndSet (
    expected: RunCheckpoint,
    next: RunCheckpoint
  ): Promise<RunCheckpoint> {
    if (this.#offline) throw new SimulatedProcessCrash()
    const stored = await super.compareAndSet(expected, next)
    const committedKnownFailure = expected.providerDispatch.state === 'reserved' &&
      next.providerDispatch.state === 'idle' &&
      next.events.slice(expected.events.length).some(event => (
        event.type === 'model.attempted' && event.payload.outcome === 'failed'
      ))
    if (!this.crashed && committedKnownFailure) {
      this.crashed = true
      this.#offline = true
      throw new SimulatedProcessCrash()
    }
    return stored
  }

  override async commitTerminal (
    expected: RunCheckpoint,
    next: RunCheckpoint,
    snapshot: Parameters<RunStore['commitTerminal']>[2]
  ): Promise<Awaited<ReturnType<RunStore['commitTerminal']>>> {
    if (this.#offline) throw new SimulatedProcessCrash()
    return await super.commitTerminal(expected, next, snapshot)
  }
}

class CorrectionPlanCommitCrashStore extends InMemoryRunStore {
  #offline = false

  restoreProcess (): void {
    this.#offline = false
  }

  override async compareAndSet (
    expected: RunCheckpoint,
    next: RunCheckpoint
  ): Promise<RunCheckpoint> {
    if (this.#offline) throw new SimulatedProcessCrash()
    const stored = await super.compareAndSet(expected, next)
    const committedCorrectionPlan = expected.status === 'calling_model' &&
      expected.modelTurn === null && expected.providerGeneration !== null &&
      next.status === 'calling_model' && next.modelTurn === null &&
      next.providerGeneration === null && next.contextPlan !== null &&
      next.contextPlan.generation === (expected.contextPlan?.generation ?? 0) + 1
    if (committedCorrectionPlan) {
      this.#offline = true
      throw new SimulatedProcessCrash()
    }
    return stored
  }

  override async commitTerminal (
    expected: RunCheckpoint,
    next: RunCheckpoint,
    snapshot: Parameters<RunStore['commitTerminal']>[2]
  ): Promise<Awaited<ReturnType<RunStore['commitTerminal']>>> {
    if (this.#offline) throw new SimulatedProcessCrash()
    return await super.commitTerminal(expected, next, snapshot)
  }
}

class PreCorrectionPlanCrashStore extends InMemoryRunStore {
  #offline = false
  #crashed = false
  correctionRefsCleared = false

  restoreProcess (): void {
    this.#offline = false
  }

  override async compareAndSet (
    expected: RunCheckpoint,
    next: RunCheckpoint
  ): Promise<RunCheckpoint> {
    if (this.#offline) throw new SimulatedProcessCrash()
    const stored = await super.compareAndSet(expected, next)
    if (expected.contextArtifactRefs.length > 0 &&
      next.contextArtifactRefs.length === 0 &&
      expected.providerGeneration !== null && next.providerGeneration === null) {
      this.correctionRefsCleared = true
    }
    const awaitsCorrectionPlan = next.status === 'calling_model' &&
      next.modelTurn === null && next.providerGeneration !== null &&
      next.forceCorrection
    if (!this.#crashed && awaitsCorrectionPlan) {
      this.#crashed = true
      this.#offline = true
      throw new SimulatedProcessCrash()
    }
    return stored
  }

  override async commitTerminal (
    expected: RunCheckpoint,
    next: RunCheckpoint,
    snapshot: Parameters<RunStore['commitTerminal']>[2]
  ): Promise<Awaited<ReturnType<RunStore['commitTerminal']>>> {
    if (this.#offline) throw new SimulatedProcessCrash()
    return await super.commitTerminal(expected, next, snapshot)
  }
}

class PreSuccessCasCrashStore extends TerminalCaptureStore {
  crashed = false
  readonly crash = new SimulatedProcessCrash()

  override async compareAndSet (
    expected: RunCheckpoint,
    next: RunCheckpoint
  ): Promise<RunCheckpoint> {
    const commitsSuccessfulTurn = expected.providerDispatch.state === 'reserved' &&
      next.providerDispatch.state === 'idle' &&
      next.events.slice(expected.events.length).some(event => event.type === 'model.completed')
    if (!this.crashed && commitsSuccessfulTurn) {
      this.crashed = true
      throw this.crash
    }
    return await super.compareAndSet(expected, next)
  }

  override async commitTerminal (
    expected: RunCheckpoint,
    next: RunCheckpoint,
    snapshot: Parameters<RunStore['commitTerminal']>[2]
  ): Promise<Awaited<ReturnType<RunStore['commitTerminal']>>> {
    if (!this.crashed && expected.providerDispatch.state === 'reserved' &&
      next.providerDispatch.state === 'idle') {
      this.crashed = true
      throw this.crash
    }
    return await super.commitTerminal(expected, next, snapshot)
  }
}

class RepeatedPreSuccessCasCrashStore extends TerminalCaptureStore {
  crashes = 0
  readonly crash = new SimulatedProcessCrash()

  override async compareAndSet (
    expected: RunCheckpoint,
    next: RunCheckpoint
  ): Promise<RunCheckpoint> {
    const commitsSuccessfulTurn = expected.providerDispatch.state === 'reserved' &&
      next.providerDispatch.state === 'idle' &&
      next.events.slice(expected.events.length).some(event => event.type === 'model.completed')
    if (this.crashes < 2 && commitsSuccessfulTurn) {
      this.crashes += 1
      throw this.crash
    }
    return await super.compareAndSet(expected, next)
  }

  override async commitTerminal (
    expected: RunCheckpoint,
    next: RunCheckpoint,
    snapshot: Parameters<RunStore['commitTerminal']>[2]
  ): Promise<Awaited<ReturnType<RunStore['commitTerminal']>>> {
    if (this.crashes < 2 && expected.providerDispatch.state === 'reserved' &&
      next.providerDispatch.state === 'idle') {
      this.crashes += 1
      throw this.crash
    }
    return await super.commitTerminal(expected, next, snapshot)
  }
}

class PostSuccessCasCrashStore extends TerminalCaptureStore {
  crashed = false
  readonly crash = new SimulatedProcessCrash()

  override async compareAndSet (
    expected: RunCheckpoint,
    next: RunCheckpoint
  ): Promise<RunCheckpoint> {
    const stored = await super.compareAndSet(expected, next)
    if (!this.crashed && expected.providerDispatch.state === 'reserved' &&
      next.providerDispatch.state === 'idle' && next.status === 'evaluating_tools') {
      this.crashed = true
      throw this.crash
    }
    return stored
  }
}

class SentinelStoreError extends Error {}

class SuccessCommitSentinelStore extends TerminalCaptureStore {
  readonly sentinel = new SentinelStoreError('success store sentinel')

  constructor (readonly phase: 'compareAndSet' | 'commitTerminal') {
    super()
  }

  override async compareAndSet (
    expected: RunCheckpoint,
    next: RunCheckpoint
  ): Promise<RunCheckpoint> {
    if (this.phase === 'compareAndSet' &&
      expected.providerDispatch.state === 'reserved' &&
      next.providerDispatch.state === 'idle' &&
      next.events.slice(expected.events.length).some(event => event.type === 'model.completed')) {
      throw this.sentinel
    }
    return await super.compareAndSet(expected, next)
  }

  override async commitTerminal (
    expected: RunCheckpoint,
    next: RunCheckpoint,
    snapshot: Parameters<RunStore['commitTerminal']>[2]
  ): Promise<Awaited<ReturnType<RunStore['commitTerminal']>>> {
    if (this.phase === 'commitTerminal' &&
      expected.providerDispatch.state === 'reserved' &&
      next.providerDispatch.state === 'idle') {
      throw this.sentinel
    }
    return await super.commitTerminal(expected, next, snapshot)
  }
}

class AbortNamedStoreError extends Error {
  constructor () {
    super('success store abort-named sentinel')
    this.name = 'AbortError'
  }
}

class SuccessCommitAbortNamedStore extends TerminalCaptureStore {
  readonly sentinel = new AbortNamedStoreError()
  thrown = false

  constructor (readonly phase: 'compareAndSet' | 'commitTerminal') {
    super()
  }

  override async compareAndSet (
    expected: RunCheckpoint,
    next: RunCheckpoint
  ): Promise<RunCheckpoint> {
    if (!this.thrown && this.phase === 'compareAndSet' &&
      expected.providerDispatch.state === 'reserved' &&
      next.providerDispatch.state === 'idle' &&
      next.events.slice(expected.events.length).some(event => event.type === 'model.completed')) {
      this.thrown = true
      throw this.sentinel
    }
    return await super.compareAndSet(expected, next)
  }

  override async commitTerminal (
    expected: RunCheckpoint,
    next: RunCheckpoint,
    snapshot: Parameters<RunStore['commitTerminal']>[2]
  ): Promise<Awaited<ReturnType<RunStore['commitTerminal']>>> {
    if (!this.thrown && this.phase === 'commitTerminal' &&
      expected.providerDispatch.state === 'reserved' &&
      next.providerDispatch.state === 'idle') {
      this.thrown = true
      throw this.sentinel
    }
    return await super.commitTerminal(expected, next, snapshot)
  }
}

class OverflowUsageReservationStore extends TerminalCaptureStore {
  override async compareAndSet (
    expected: RunCheckpoint,
    next: RunCheckpoint
  ): Promise<RunCheckpoint> {
    if (expected.providerDispatch.state === 'idle' &&
      next.providerDispatch.state === 'reserved') {
      return await super.compareAndSet(expected, parseRunCheckpoint({
        ...next,
        usage: {
          schemaVersion: 1,
          availability: 'complete',
          inputTokens: Number.MAX_SAFE_INTEGER,
          outputTokens: 0,
          totalTokens: Number.MAX_SAFE_INTEGER,
          cacheHitTokens: 0,
          cacheMissTokens: 0,
          turnsWithUsage: 1,
          turnsWithoutUsage: 0,
          cacheUsageComplete: false
        }
      }))
    }
    return await super.compareAndSet(expected, next)
  }
}

function definition (name: string, executionClass: ToolDefinition['executionClass'] = 'read_only'): ToolDefinition {
  return Object.freeze({
    name, version: 1, aliases: Object.freeze([]), description: `${name} fixture`,
    inputSchema: schema,
    effect: executionClass === 'read_only' ? 'read_only' : executionClass,
    risk: executionClass === 'read_only' ? 'low' : 'high',
    readOnly: executionClass === 'read_only', destructive: false,
    idempotency: executionClass === 'read_only' ? 'none' : 'call',
    openWorld: false, timeoutMs: 1_000, maxOutputBytes: 4_096,
    network: 'none', permission: 'any_user', executionClass,
    retrySafe: executionClass === 'read_only',
    resourceKeys: (input: Readonly<Record<string, unknown>>) => Object.freeze([
      `fixture:${String(input.value).padEnd(24, '0').slice(0, 24)}`
    ]),
    resolveTarget: () => Object.freeze({ kind: 'none' as const }),
    execute: async () => success(name)
  })
}

class ScriptedToolRuntime implements ToolRuntime {
  preparations = 0
  executions = 0
  readonly outcomes = new Map<string, ToolResult>()
  readonly delays = new Map<string, number>()
  readonly deferredOutcomes = new Map<string, Deferred<ToolResult>>()
  readonly scriptedOutcomes = new Map<string, Array<ToolResult | Error>>()
  readonly approvalCalls = new Set<string>()
  readonly startedCalls: string[] = []
  onStarted?: (callId: string) => void

  async prepare (
    call: ToolCall,
    _context: ToolPreparationContext,
    _snapshot: ToolSnapshot
  ): Promise<PreparedToolCall> {
    this.preparations += 1
    if (call.requestedName === 'unknown') {
      return completedPreparedCall(call.callId, 'unknown', denied('该工具不可用。'))
    }
    const executionClass = call.requestedName === 'sideEffect'
      ? 'side_effect'
      : call.requestedName === 'visible' || call.requestedName === 'sendSticker' ? 'visible_output' : 'read_only'
    const capability: SerializablePreparedCapability = Object.freeze({
      schemaVersion: 1,
      callId: call.callId,
      toolName: call.requestedName,
      toolVersion: 1,
      snapshotId: call.snapshotId,
      canonicalArguments: call.arguments as SerializablePreparedCapability['canonicalArguments'],
      argumentHash: `hash-${call.callId}`,
      target: Object.freeze({ kind: 'none' }),
      resourceKeys: Object.freeze([`fixture:${call.callId.padEnd(24, '0').slice(0, 24)}`]),
      executionClass,
      retrySafe: executionClass === 'read_only'
    })
    return this.approvalCalls.has(call.callId)
      ? Object.freeze({ kind: 'approval_required', capability, summaryCode: 'fixture_approval' })
      : Object.freeze({ kind: 'ready', capability })
  }

  async executePrepared (
    prepared: SerializablePreparedCapability,
    _context: ToolExecutionContext,
    _snapshot: ToolSnapshot,
    _signal: AbortSignal
  ): Promise<ToolResult> {
    this.executions += 1
    this.startedCalls.push(prepared.callId)
    this.onStarted?.(prepared.callId)
    const scripted = this.scriptedOutcomes.get(prepared.callId)
    const scriptedItem = scripted?.shift()
    if (scriptedItem instanceof Error) throw scriptedItem
    if (scriptedItem !== undefined) return scriptedItem
    const pending = this.deferredOutcomes.get(prepared.callId)
    if (pending !== undefined) return await pending.promise
    const delay = this.delays.get(prepared.callId) ?? 0
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
    return this.outcomes.get(prepared.callId) ?? success(prepared.callId)
  }
}

const allDefinitions = Object.freeze([
  definition('fastRead'), definition('slowRead'), definition('normalRead'),
  definition('deniedRead'), definition('failedRead'), definition('unknown'),
  definition('visible', 'visible_output'), definition('sendSticker', 'visible_output'), definition('sideEffect', 'side_effect')
])

function snapshot (): ToolSnapshot {
  return new ToolRegistry(allDefinitions).createSnapshot({
    id: 'snapshot-1', facts,
    enabledTools: allDefinitions.map(item => item.name)
  })
}

function preparation (): ToolPreparationContext {
  return Object.freeze({
    runId: 'run-1', profile: 'compatible', facts, intent, now: timestamp
  })
}

function execution (): ToolExecutionContext {
  return Object.freeze({ ...preparation() })
}

interface HarnessOptions {
  readonly semanticSummaryAllowed?: StartRunInput['runtime']['semanticSummaryAllowed']
  readonly checkBoundary?: StartRunInput['runtime']['checkBoundary']
  readonly profile?: typeof standardOpenAIProfile
  readonly providerRequestMetadata?: ProviderRequestMetadata
  readonly maxOutputTokens?: number
  readonly prepareContext?: StartRunInput['runtime']['prepareContext']
  readonly recoverContext?: StartRunInput['runtime']['recoverContext']
  readonly planModelTurn?: StartRunInput['runtime']['planModelTurn']
  readonly contextFor?: StartRunInput['runtime']['contextFor']
  readonly now?: () => Date
  readonly store?: RunStore
  readonly monotonicNow?: () => number
  readonly toolMonotonicNow?: () => number
  readonly onCommittedTraceCandidate?: RunEngineOptions['onCommittedTraceCandidate']
  readonly onTraceCandidateProjectionFailure?: RunEngineOptions['onTraceCandidateProjectionFailure']
  readonly contentJournal?: RunContentJournal
  readonly modelCapabilityOverride?: StartRunInput['modelCapabilityOverride']
}

function harness (
  items: readonly ScriptedItem[],
  options: HarnessOptions = {}
) {
  const maxOutputTokens = options.maxOutputTokens ?? 256
  const adapter = new ScriptedAdapter(items)
  const tools = new ScriptedToolRuntime()
  const store = options.store ?? new InMemoryRunStore()
  const events: string[] = []
  const observedEvents: AgentEvent[] = []
  let id = 0
  const engine = new RunEngine({
    adapter,
    profile: options.profile ?? standardOpenAIProfile,
    scheduler: new ToolScheduler({
      runtime: tools,
      ...(options.toolMonotonicNow === undefined
        ? {}
        : { monotonicNow: options.toolMonotonicNow })
    }),
    store,
    budget: createDefaultRunBudget({ providerTimeoutMs: 120_000, outputTokens: maxOutputTokens }),
    now: options.now ?? (() => new Date(timestamp)),
    ...(options.monotonicNow === undefined
      ? {}
      : { monotonicNow: options.monotonicNow }),
    generateId: () => `generated-${++id}`,
    observer: event => {
      events.push(event.type)
      observedEvents.push(event)
    },
    ...(options.onCommittedTraceCandidate === undefined
      ? {}
      : { onCommittedTraceCandidate: options.onCommittedTraceCandidate }),
    ...(options.onTraceCandidateProjectionFailure === undefined
      ? {}
      : { onTraceCandidateProjectionFailure: options.onTraceCandidateProjectionFailure }),
    ...(options.contentJournal === undefined
      ? {}
      : { contentJournal: options.contentJournal })
  })
  const input: StartRunInput = Object.freeze({
    runId: 'run-1',
    runRef: '1'.repeat(32),
    requestRef: '2'.repeat(32),
    requestKind: 'ordinary_chat',
    sessionId: 'session-1',
    sessionAddress: Object.freeze({ botId: facts.botId, scope: facts.scope }),
    presentationRoute: Object.freeze({
      schemaVersion: 1,
      requestKind: 'ordinary_chat',
      profile: 'ordinary',
      presentationIntent: Object.freeze({
        schemaVersion: 1, kind: 'ordinary', forcePicture: false
      }),
      sessionAddress: Object.freeze({ botId: facts.botId, scope: facts.scope }),
      actorId: 'actor-1',
      requestMessageId: 'message-current'
    }),
    observationPolicy: Object.freeze({
      schemaVersion: 1, levelAtStart: 'basic', sampledSuccess: false
    }),
    deadlineAt,
    model: Object.freeze({
      model: 'fixture-model', streaming: false, maxOutputTokens,
      reasoning: Object.freeze({ enabled: false })
    }),
    ...(options.modelCapabilityOverride === undefined
      ? {}
      : { modelCapabilityOverride: options.modelCapabilityOverride }),
    runtime: Object.freeze({
      snapshot: snapshot(),
      ...(options.checkBoundary === undefined ? {} : { checkBoundary: options.checkBoundary }),
      ...(options.semanticSummaryAllowed === undefined ? {} : { semanticSummaryAllowed: options.semanticSummaryAllowed }),
      ...(options.providerRequestMetadata === undefined
        ? {}
        : { providerRequestMetadata: options.providerRequestMetadata }),
      prepareContext: options.prepareContext ?? (async () => Object.freeze({
        messages: Object.freeze([{ role: 'user' as const, content: '完成任务' }]),
        estimatedInputTokens: 16
      })),
      ...(options.planModelTurn === undefined ? {} : { planModelTurn: options.planModelTurn }),
      prepareToolContext: async () => preparation(),
      contextFor: options.contextFor ?? (async () => execution()),
      ...(options.recoverContext === undefined ? {} : { recoverContext: options.recoverContext })
    })
  })
  return { adapter, tools, store, events, observedEvents, engine, input }
}

function generationPlan (
  checkpoint: RunCheckpoint,
  messages: readonly ModelMessage[]
) {
  const generation = (checkpoint.contextPlan?.generation ?? 0) + 1
  const frozenMessages = Object.freeze([...messages])
  const wireHash = contextWireHash(frozenMessages)
  const estimatedInputTokens = estimateModelMessagesTokens(frozenMessages)
  const plan = createContextPlanV1(Object.freeze({
    namespaceRef: checkpoint.runRef,
    generation,
    previousPlanHash: checkpoint.contextPlan?.planHash ?? null,
    estimatorVersion: CONTEXT_TOKEN_ESTIMATOR_VERSION,
    capabilityHash: modelCapabilityStableHash(checkpoint.modelCapability),
    mode: 'normal' as const,
    included: Object.freeze([Object.freeze({
      spanId: `span:generation-${generation}`,
      representation: 'raw' as const,
      wireStart: 0,
      wireCount: frozenMessages.length,
      wireHash,
      contentHash: wireHash
    })]),
    omitted: Object.freeze([]),
    artifactRefs: Object.freeze([]),
    prefixMessageCount: checkpoint.contextPlan === null ||
      frozenMessages.length < checkpoint.contextPlan.messageCount
      ? 0
      : checkpoint.contextPlan.messageCount,
    estimatedInputTokens,
    estimatedToolTokens: checkpoint.toolWireSnapshot?.estimatedTokens ?? 0,
    reservedOutputTokens: checkpoint.model.maxOutputTokens,
    serializedMessageBytes: serializedModelMessagesBytes(frozenMessages),
    messageCount: frozenMessages.length
  }))
  return Object.freeze({
    plan,
    messages: frozenMessages,
    estimatedInputTokens,
    artifactRefs: Object.freeze([])
  })
}

function generationPlanWithArtifact (
  checkpoint: RunCheckpoint,
  messages: readonly ModelMessage[],
  artifactRef: string
) {
  const generation = (checkpoint.contextPlan?.generation ?? 0) + 1
  const frozenMessages = Object.freeze([...messages])
  const wireHash = contextWireHash(frozenMessages)
  const estimatedInputTokens = estimateModelMessagesTokens(frozenMessages)
  const plan = createContextPlanV1(Object.freeze({
    namespaceRef: checkpoint.runRef,
    generation,
    previousPlanHash: checkpoint.contextPlan?.planHash ?? null,
    estimatorVersion: CONTEXT_TOKEN_ESTIMATOR_VERSION,
    capabilityHash: modelCapabilityStableHash(checkpoint.modelCapability),
    mode: 'normal' as const,
    included: Object.freeze([Object.freeze({
      spanId: artifactRef,
      representation: 'artifact' as const,
      wireStart: 0,
      wireCount: frozenMessages.length,
      wireHash,
      contentHash: wireHash
    })]),
    omitted: Object.freeze([]),
    artifactRefs: Object.freeze([artifactRef]),
    prefixMessageCount: checkpoint.contextPlan === null ||
      frozenMessages.length < checkpoint.contextPlan.messageCount
      ? 0
      : checkpoint.contextPlan.messageCount,
    estimatedInputTokens,
    estimatedToolTokens: checkpoint.toolWireSnapshot?.estimatedTokens ?? 0,
    reservedOutputTokens: checkpoint.model.maxOutputTokens,
    serializedMessageBytes: serializedModelMessagesBytes(frozenMessages),
    messageCount: frozenMessages.length
  }))
  return Object.freeze({
    plan,
    messages: frozenMessages,
    estimatedInputTokens,
    artifactRefs: Object.freeze([artifactRef])
  })
}

class TerminalRaceRunStore implements RunStore {
  readonly base = new InMemoryRunStore()
  injected = false
  readonly #phase: 'provider_reservation' | 'success_transition' | 'terminal_commit'

  constructor (phase: 'provider_reservation' | 'success_transition' | 'terminal_commit') {
    this.#phase = phase
  }

  create: RunStore['create'] = async checkpoint => await this.base.create(checkpoint)
  load: RunStore['load'] = async runId => await this.base.load(runId)
  upgrade: RunStore['upgrade'] = async (expected, next) => (
    await this.base.upgrade(expected, next)
  )

  compareAndSet: RunStore['compareAndSet'] = async (expected, next) => {
    const reservation = expected.status === 'calling_model' &&
      expected.providerDispatch.state === 'idle' &&
      next.status === expected.status &&
      next.providerDispatch.state === 'reserved'
    const successTransition = expected.status === 'calling_model' &&
      expected.providerDispatch.state === 'reserved' &&
      next.status === 'evaluating_tools' && next.providerDispatch.state === 'idle'
    const shouldInject = this.#phase === 'provider_reservation'
      ? reservation
      : successTransition
    if (!this.injected && shouldInject) {
      this.injected = true
      const terminal = nextRunCheckpoint(expected, 'cancelled', {
        modelTurn: null,
        preparedBatch: null,
        interruption: null,
        providerDispatch: Object.freeze({ state: 'idle' }),
        engineActivity: Object.freeze({ state: 'idle' }),
        cancellationReason: 'concurrent_terminal'
      }, [], timestamp)
      await this.base.commitTerminal(
        expected,
        terminal,
        createRunTerminalSnapshot(terminal)
      )
      throw new RunStoreConflictError()
    }
    return await this.base.compareAndSet(expected, next)
  }

  appendEvents: RunStore['appendEvents'] = async (expected, events) => (
    await this.base.appendEvents(expected, events)
  )

  commitTerminal: RunStore['commitTerminal'] = async (expected, next, snapshot) => {
    if (!this.injected && this.#phase === 'terminal_commit') {
      this.injected = true
      const terminal = nextRunCheckpoint(expected, 'cancelled', {
        modelTurn: null,
        preparedBatch: null,
        interruption: null,
        providerDispatch: Object.freeze({ state: 'idle' }),
        engineActivity: Object.freeze({ state: 'idle' }),
        cancellationReason: 'concurrent_terminal'
      }, [], timestamp)
      await this.base.commitTerminal(
        expected,
        terminal,
        createRunTerminalSnapshot(terminal)
      )
      throw new RunStoreConflictError()
    }
    return await this.base.commitTerminal(expected, next, snapshot)
  }

  loadTombstone: RunStore['loadTombstone'] = async runId => (
    await this.base.loadTombstone(runId)
  )

  observationUsage: RunStore['observationUsage'] = async () => (
    await this.base.observationUsage()
  )
}

function outputText (result: Awaited<ReturnType<RunEngine['start']>>): string | null {
  if (result.kind !== 'completed' || result.output === null) return null
  const part = result.output.parts[0]
  return part?.type === 'text' ? part.text : null
}

test('run engine calls checkpoint-created hook once before observer and provider drive', async () => {
  const fixture = harness([modelText('hook complete')])
  const calls: Array<Readonly<Record<string, unknown>>> = []

  const result = await fixture.engine.start(fixture.input, {
    afterCheckpointCreated: input => {
      calls.push(Object.freeze({
        ...input,
        observerEvents: fixture.events.length,
        providerCalls: fixture.adapter.requests.length
      }))
    }
  })

  assert.equal(result.kind, 'completed')
  assert.deepEqual(calls, [{
    runId: 'run-1',
    runRef: '1'.repeat(32),
    observationPolicy: fixture.input.observationPolicy,
    observerEvents: 0,
    providerCalls: 0
  }])
})

test('checkpoint-created hook failure and losing runRef collision do not change run outcome', async () => {
  const failedHook = harness([modelText('hook failure ignored')])
  let hookCalls = 0
  const completed = await failedHook.engine.start(failedHook.input, {
    afterCheckpointCreated: async () => {
      hookCalls += 1
      throw new Error('private hook failure')
    }
  })
  assert.equal(outputText(completed), 'hook failure ignored')
  assert.equal(hookCalls, 1)

  const base = new InMemoryRunStore()
  const collisionStore: RunStore = {
    ...base,
    create: async () => { throw new RunReferenceConflictError() },
    load: async runId => await base.load(runId),
    upgrade: async (expected, next) => await base.upgrade(expected, next),
    compareAndSet: async (expected, next) => await base.compareAndSet(expected, next),
    appendEvents: async (expected, events) => await base.appendEvents(expected, events),
    commitTerminal: async (expected, next, snapshot) => (
      await base.commitTerminal(expected, next, snapshot)
    ),
    loadTombstone: async runId => await base.loadTombstone(runId),
    observationUsage: async () => await base.observationUsage()
  }
  const collision = harness([modelText('must not run')], { store: collisionStore })
  let collisionHookCalls = 0
  await assert.rejects(
    collision.engine.start(collision.input, {
      afterCheckpointCreated: () => { collisionHookCalls += 1 }
    }),
    error => error instanceof RunReferenceConflictError
  )
  assert.equal(collisionHookCalls, 0)
  assert.equal(collision.adapter.requests.length, 0)
})

function terminalSnapshot (result: RunAdvanceResult) {
  return result.kind === 'paused' || result.terminal === null
    ? null
    : result.terminal.snapshot
}

test('RunEngine completes one valid pure-text turn and emits ordered events', async () => {
  const candidates: TraceCandidateV1[] = []
  const fixture = harness([Object.freeze({
    ...modelText('完成'),
    usage: Object.freeze({ inputTokens: 7, outputTokens: 3, totalTokens: 10 })
  })], {
    monotonicNow: sequenceClock(0, 5, 9, 20),
    onCommittedTraceCandidate: candidate => {
      candidates.push(candidate)
      throw new Error('private trace sink failure')
    }
  })
  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'completed')
  assert.equal(outputText(result), '完成')
  assert.equal(result.kind === 'completed' ? result.completion.kind : null, 'reply_text')
  assert.deepEqual(fixture.events, [
    'run.created', 'run.started', 'context.prepared', 'model.started',
    'model.attempted', 'model.completed', 'run.completed'
  ])
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0]?.terminal.status, 'completed')
  assert.deepEqual(candidates[0]?.metricSummary.providerRequests.map(row => ({
    outcome: row.outcome,
    attemptKind: row.attemptKind,
    count: row.count,
    durationCount: row.duration.count
  })), [{
    outcome: 'succeeded', attemptKind: 'primary', count: 1, durationCount: 1
  }])
  assert.equal(await fixture.store.load('run-1'), null)
  const snapshot = terminalSnapshot(result)
  assert.equal(snapshot?.status, 'completed')
  assert.deepEqual(snapshot === null ? null : {
    providerAttempts: snapshot.counters.providerAttempts,
    modelTurns: snapshot.counters.modelTurns,
    toolAttempts: snapshot.counters.toolAttempts,
    providerRetries: snapshot.counters.providerRetries,
    recoveryAttempts: snapshot.counters.recoveryAttempts,
    correctionTurns: snapshot.counters.correctionTurns,
    providerInputTokens: snapshot.counters.providerInputTokens,
    providerOutputTokens: snapshot.counters.providerOutputTokens,
    providerTotalTokens: snapshot.counters.providerTotalTokens,
    providerActiveDurationMs: snapshot.counters.providerActiveDurationMs,
    engineActiveDurationMs: snapshot.counters.engineActiveDurationMs
  }, {
    providerAttempts: 1,
    modelTurns: 1,
    toolAttempts: 0,
    providerRetries: 0,
    recoveryAttempts: 0,
    correctionTurns: 0,
    providerInputTokens: 7,
    providerOutputTokens: 3,
    providerTotalTokens: 10,
    providerActiveDurationMs: 4,
    engineActiveDurationMs: 20
  })
})

test('RunEngine journals the full Provider request before wire and response after return', async () => {
  const journalEvents: RunContentJournalEvent[] = []
  const order: string[] = []
  const turn = Object.freeze({
    ...modelText('完整响应'),
    responseId: 'response-full-1',
    usage: Object.freeze({ inputTokens: 9, outputTokens: 4, totalTokens: 13 })
  })
  const fixture = harness([
    async () => {
      order.push('provider.complete')
      return turn
    }
  ], {
    contentJournal: {
      record: event => {
        journalEvents.push(event)
        if (event.type === 'provider.request' || event.type === 'provider.response') {
          order.push(`journal.${event.type}`)
        }
      }
    }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(outputText(result), '完整响应')
  const providerEvents = journalEvents.filter(event => event.type.startsWith('provider.'))
  assert.deepEqual(order, [
    'journal.provider.request',
    'provider.complete',
    'journal.provider.response'
  ])
  assert.equal(providerEvents.length, 2)
  assert.deepEqual(providerEvents[0], {
    type: 'provider.request',
    occurredAt: timestamp,
    runRef: fixture.input.runRef,
    requestRef: fixture.input.requestRef,
    ordinal: 1,
    attemptKind: 'primary',
    request: JSON.parse(JSON.stringify(fixture.adapter.requests[0])) as unknown
  })
  assert.deepEqual(providerEvents[1], {
    type: 'provider.response',
    occurredAt: timestamp,
    runRef: fixture.input.runRef,
    requestRef: fixture.input.requestRef,
    ordinal: 1,
    attemptKind: 'primary',
    turn
  })
})

test('RunEngine journals only the classified bounded Provider error and ignores journal failures', async () => {
  const journalEvents: RunContentJournalEvent[] = []
  const providerError = new ModelProviderError({
    code: 'provider_authentication',
    stage: 'model.response',
    retryable: false,
    userMessage: '认证失败。',
    details: Object.freeze({ reason: 'invalid_credential' }),
    statusCode: 401,
    providerCode: 'raw_provider_code',
    profileCode: 'profile_code'
  })
  const fixture = harness([providerError], {
    contentJournal: {
      record: event => {
        journalEvents.push(event)
        throw new Error(`journal failure: ${event.type}`)
      }
    }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(result.kind === 'failed' ? result.error.code : null, 'provider_authentication')
  assert.equal(fixture.adapter.requests.length, 1)
  const failure = journalEvents.find(event => event.type === 'provider.failure')
  assert.deepEqual(failure, {
    type: 'provider.failure',
    occurredAt: timestamp,
    runRef: fixture.input.runRef,
    requestRef: fixture.input.requestRef,
    ordinal: 1,
    attemptKind: 'primary',
    error: {
      code: 'provider_authentication',
      stage: 'model.response',
      retryable: false,
      userMessage: '认证失败。',
      details: { reason: 'invalid_credential' }
    }
  })
  assert.deepEqual(
    Object.keys(failure?.type === 'provider.failure' ? failure.error : {}).sort(),
    ['code', 'details', 'retryable', 'stage', 'userMessage']
  )
})

test('RunEngine rejects untrusted non-Provider AgentError fields at the Provider boundary', async () => {
  const journalEvents: RunContentJournalEvent[] = []
  const fixture = harness([new AgentError({
    code: 'invalid_request',
    stage: 'untrusted.provider.stage',
    retryable: true,
    userMessage: '不应泄漏的 Provider 文本',
    details: Object.freeze({ secret: '不应泄漏的 Provider 细节' })
  })], {
    contentJournal: { record: event => { journalEvents.push(event) } }
  })

  const result = await fixture.engine.start(fixture.input)
  const failure = journalEvents.find(event => event.type === 'provider.failure')
  const expectedError = {
    code: 'internal_error',
    stage: 'run.engine',
    retryable: false,
    userMessage: '处理请求时出现异常，请稍后重试。',
    details: {}
  }

  assert.equal(result.kind, 'failed')
  assert.deepEqual(result.kind === 'failed' ? result.error : null, expectedError)
  assert.deepEqual(failure?.type === 'provider.failure' ? failure.error : null, expectedError)
  assert.equal(JSON.stringify(result).includes('不应泄漏'), false)
  assert.equal(JSON.stringify(failure).includes('不应泄漏'), false)
})

test('RunEngine keeps the canonical Provider failure within the total error byte limit', async () => {
  const journalEvents: RunContentJournalEvent[] = []
  const fixture = harness([new ModelProviderError({
    code: 'provider_unavailable',
    stage: 'model.response',
    retryable: false,
    userMessage: 'AI 服务暂时不可用。',
    details: Object.freeze({ body: 'x'.repeat(100_000) })
  })], {
    contentJournal: { record: event => { journalEvents.push(event) } }
  })

  const result = await fixture.engine.start(fixture.input)
  const failure = journalEvents.find(event => event.type === 'provider.failure')
  const journalError = failure?.type === 'provider.failure' ? failure.error : null
  const finalError = result.kind === 'failed' ? result.error : null

  assert.notEqual(journalError, null)
  assert.deepEqual(finalError, journalError)
  assert.equal(journalError?.code, 'provider_unavailable')
  assert.ok(Buffer.byteLength(JSON.stringify(journalError), 'utf8') <=
    RUN_RESOURCE_LIMITS.sanitizedErrorBodyBytes)
})

test('RunEngine bounds the complete Provider failure envelope across UTF-8 boundaries', async () => {
  const boundaryCases = Object.freeze([
    Object.freeze({ label: 'ascii', character: 'x', valueLength: 512 }),
    Object.freeze({ label: 'cjk', character: '界', valueLength: 171 }),
    Object.freeze({ label: 'emoji', character: '😀', valueLength: 128 }),
    Object.freeze({ label: 'escaped-control', character: '\u0000', valueLength: 64 })
  ])

  for (const boundary of boundaryCases) {
    const journalEvents: RunContentJournalEvent[] = []
    const candidates: TraceCandidateV1[] = []
    const details = Object.freeze(Object.fromEntries(
      Array.from({ length: 32 }, (_, index) => [
        `${boundary.character}${index}`,
        boundary.character.repeat(boundary.valueLength)
      ])
    ))
    const fixture = harness([new ModelProviderError({
      code: 'provider_unavailable',
      stage: boundary.character.repeat(10_000),
      retryable: false,
      userMessage: boundary.character.repeat(10_000),
      details
    })], {
      contentJournal: { record: event => { journalEvents.push(event) } },
      onCommittedTraceCandidate: candidate => { candidates.push(candidate) }
    })

    const result = await fixture.engine.start(fixture.input)
    const failure = journalEvents.find(event => event.type === 'provider.failure')
    const projected = candidates[0]?.events.find(event => event.type === 'provider_request')
    const failureBytes = Buffer.byteLength(JSON.stringify(failure), 'utf8')

    assert.equal(failure?.type, 'provider.failure', boundary.label)
    assert.ok(failureBytes <= RUN_RESOURCE_LIMITS.sanitizedErrorBodyBytes,
      `${boundary.label}: ${failureBytes}`)
    assert.deepEqual(
      result.kind === 'failed' ? result.error : null,
      failure?.type === 'provider.failure' ? failure.error : null,
      boundary.label
    )
    assert.equal(result.kind === 'failed' ? result.error.code : null,
      'provider_unavailable', boundary.label)
    assert.equal(candidates[0]?.terminal.errorCode, 'provider_unavailable', boundary.label)
    assert.deepEqual(projected?.type === 'provider_request'
      ? { outcome: projected.outcome, errorCode: projected.errorCode }
      : null, {
      outcome: 'failed',
      errorCode: 'provider_unavailable'
    }, boundary.label)
  }
})

test('RunEngine journals the sanitized Provider body without exposing it to the run error', async () => {
  const journalEvents: RunContentJournalEvent[] = []
  const fixture = harness([new ModelProviderError({
    code: 'provider_invalid_request',
    stage: 'model.response',
    retryable: false,
    userMessage: '请求格式不正确，请联系机器人主人。',
    details: Object.freeze({ status: 400, providerCode: 'invalid_image_url' }),
    statusCode: 400,
    providerBody: '{"error":{"message":"failed to download image","code":"invalid_image_url"}}'
  })], {
    contentJournal: { record: event => { journalEvents.push(event) } }
  })

  const result = await fixture.engine.start(fixture.input)
  const failure = journalEvents.find(event => event.type === 'provider.failure')

  assert.equal(failure?.type, 'provider.failure')
  assert.equal(failure?.type === 'provider.failure' ? failure.providerBody : null,
    '{"error":{"message":"failed to download image","code":"invalid_image_url"}}')
  assert.deepEqual(failure?.type === 'provider.failure' ? failure.error.details : null,
    { status: 400, providerCode: 'invalid_image_url' })
  assert.equal(result.kind, 'failed')
  assert.equal(JSON.stringify(result).includes('failed to download image'), false)
})

test('RunEngine truncates an oversized Provider body to protect the failure envelope', async () => {
  const journalEvents: RunContentJournalEvent[] = []
  const fixture = harness([new ModelProviderError({
    code: 'provider_unavailable',
    stage: 'model.response',
    retryable: false,
    userMessage: 'AI 服务暂时不可用。',
    details: Object.freeze({ status: 503 }),
    providerBody: '界'.repeat(PROVIDER_BODY_MAX_LENGTH * 2)
  })], {
    contentJournal: { record: event => { journalEvents.push(event) } }
  })

  await fixture.engine.start(fixture.input)
  const failure = journalEvents.find(event => event.type === 'provider.failure')
  const body = failure?.type === 'provider.failure' ? failure.providerBody ?? '' : ''

  assert.ok(body.length > 0)
  assert.ok(Buffer.byteLength(body, 'utf8') <= PROVIDER_BODY_MAX_LENGTH)
  assert.ok(Buffer.byteLength(JSON.stringify(failure), 'utf8') <=
    RUN_RESOURCE_LIMITS.sanitizedErrorBodyBytes)
})

test('RunEngine journals Provider timeout classification before returning the same failure', async () => {
  const journalEvents: RunContentJournalEvent[] = []
  const fixture = harness([new ModelProviderError({
    code: 'provider_timeout',
    stage: 'model.response',
    retryable: false,
    userMessage: 'AI 服务响应超时，请稍后重试。',
    details: Object.freeze({ timeoutMs: 120_000 })
  })], {
    contentJournal: { record: event => { journalEvents.push(event) } }
  })

  const result = await fixture.engine.start(fixture.input)
  const failure = journalEvents.find(event => event.type === 'provider.failure')

  assert.equal(result.kind, 'failed')
  assert.equal(failure?.type, 'provider.failure')
  assert.equal(failure?.type === 'provider.failure' ? failure.error.code : null, 'provider_timeout')
  assert.deepEqual(
    result.kind === 'failed' ? result.error : null,
    failure?.type === 'provider.failure' ? failure.error : null
  )
})

test('RunEngine journal hooks consume no extra wall-clock reads or authoritative timestamps', async () => {
  const withoutJournalClock = incrementalWallClock()
  const withJournalClock = incrementalWallClock()
  const withoutJournal = harness([modelText('时钟一致')], {
    now: withoutJournalClock.now,
    monotonicNow: (() => {
      let value = 0
      return () => ++value
    })()
  })
  const withJournal = harness([modelText('时钟一致')], {
    now: withJournalClock.now,
    monotonicNow: (() => {
      let value = 0
      return () => ++value
    })(),
    contentJournal: { record: () => undefined }
  })

  const [withoutResult, withResult] = await Promise.all([
    withoutJournal.engine.start(withoutJournal.input),
    withJournal.engine.start(withJournal.input)
  ])

  assert.equal(withJournalClock.reads(), withoutJournalClock.reads())
  assert.deepEqual(withResult, withoutResult)
})

test('RunEngine samples successful Provider duration before synchronous journal work', async () => {
  let monotonic = 0
  const fixture = harness([modelText('日志耗时不属于 Provider')], {
    monotonicNow: () => monotonic,
    contentJournal: {
      record: event => {
        if (event.type === 'provider.response') monotonic = 240_001
      }
    }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(outputText(result), '日志耗时不属于 Provider')
  assert.equal(terminalSnapshot(result)?.counters.providerActiveDurationMs, 0)
})

test('RunEngine gives Provider journal callbacks detached deep-frozen request and turn snapshots', async () => {
  const mutableTurn = {
    text: '权威响应',
    toolCalls: [] as ModelTurn['toolCalls'][number][],
    finishReason: 'stop' as const,
    usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 }
  }
  let wireRequestText: string | null = null
  let journalRequest: ModelRequest | undefined
  let journalTurn: ModelTurn | undefined
  const fixture = harness([
    async request => {
      const first = request.messages[0]
      wireRequestText = first !== undefined && 'content' in first ? first.content : null
      return mutableTurn
    }
  ], {
    prepareContext: async () => Object.freeze({
      messages: Object.freeze([
        { role: 'user' as const, content: '权威请求' }
      ]),
      estimatedInputTokens: 16
    }),
    contentJournal: {
      record: event => {
        if (event.type === 'provider.request') {
          journalRequest = event.request
          const first = event.request.messages[0] as { content?: string } | undefined
          if (first !== undefined) first.content = '污染请求'
        }
        if (event.type === 'provider.response') {
          journalTurn = event.turn
          const mutable = event.turn as {
            text: string
            usage?: { inputTokens: number; outputTokens: number; totalTokens: number }
          }
          mutable.text = '污染响应'
          if (mutable.usage !== undefined) {
            mutable.usage.inputTokens = 700
            mutable.usage.totalTokens = 703
          }
        }
      }
    }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(wireRequestText, '权威请求')
  assert.equal(outputText(result), '权威响应')
  assert.equal(terminalSnapshot(result)?.counters.providerInputTokens, 7)
  assert.equal(terminalSnapshot(result)?.counters.providerTotalTokens, 10)
  assert.notStrictEqual(journalRequest, fixture.adapter.requests[0])
  assert.notStrictEqual(journalTurn, mutableTurn)
  assert.equal(Object.isFrozen(journalRequest), true)
  assert.equal(Object.isFrozen(journalRequest?.messages), true)
  assert.equal(Object.isFrozen(journalRequest?.messages[0]), true)
  assert.equal(Object.isFrozen(journalTurn), true)
  assert.equal(Object.isFrozen(journalTurn?.usage), true)
})

test('RunEngine drops a local trace candidate when terminal CAS loses', async () => {
  const candidates: TraceCandidateV1[] = []
  const fixture = harness([modelText('本地终态不应提交')], {
    store: new TerminalRaceRunStore('terminal_commit'),
    onCommittedTraceCandidate: candidate => { candidates.push(candidate) }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'cancelled')
  assert.equal(candidates.length, 0)
})

test('RunEngine reports one fixed projection failure without changing the terminal result', async () => {
  const candidates: TraceCandidateV1[] = []
  const failures: string[] = []
  const fixture = harness([modelText('轨迹投影失败不影响回复')], {
    store: new TraceProjectionFailureStore(),
    onCommittedTraceCandidate: candidate => { candidates.push(candidate) },
    onTraceCandidateProjectionFailure: code => {
      failures.push(code)
      throw new Error('private projection failure sink body')
    }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(outputText(result), '轨迹投影失败不影响回复')
  assert.deepEqual(failures, ['projection_rejected'])
  assert.equal(candidates.length, 0)
  assert.notEqual(terminalSnapshot(result), null)
})

test('RunEngine drops a projection rejection signal when terminal CAS loses', async () => {
  const failures: string[] = []
  const fixture = harness([modelText('本地投影和本地终态都不应可见')], {
    store: new TraceProjectionTerminalRaceStore(),
    onTraceCandidateProjectionFailure: code => { failures.push(code) }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'cancelled')
  assert.deepEqual(failures, [])
})

test('RunEngine records the monotonic activity start only after reservation CAS', async () => {
  const store = new ActivityOrderStore()
  let tick = 0
  const fixture = harness([modelText('完成')], {
    store,
    monotonicNow: () => {
      store.order.push('clock')
      tick += 1
      return tick
    }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'completed')
  assert.deepEqual(store.order.slice(0, 2), ['engine_reserved', 'clock'])
})

test('RunEngine keeps actual Provider wire time above one attempt timeout in the Phase 5 budget', async () => {
  const fixture = harness([modelText('完成')], {
    monotonicNow: sequenceClock(0, 10, 130_010, 130_020)
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'completed')
  assert.equal(terminalSnapshot(result)?.counters.providerActiveDurationMs, 130_000)
  assert.equal(await fixture.store.load('run-1'), null)
})

test('RunEngine caps delayed Provider completion without losing the attempt observation', async () => {
  const candidates: TraceCandidateV1[] = []
  const fixture = harness([modelText('延迟完成')], {
    monotonicNow: sequenceClock(0, 10, 240_011, 240_020),
    onCommittedTraceCandidate: candidate => { candidates.push(candidate) }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(result.kind === 'failed' && result.error.code, 'run_budget_exceeded')
  assert.equal(terminalSnapshot(result)?.counters.providerActiveDurationMs, 240_000)
  assert.deepEqual(candidates[0]?.metricSummary.providerRequests.map(row => ({
    outcome: row.outcome,
    attemptKind: row.attemptKind,
    count: row.count,
    durationSumMs: row.duration.sumMs
  })), [{
    outcome: 'succeeded', attemptKind: 'primary', count: 1, durationSumMs: 240_001
  }])
})

test('RunEngine records a delayed failed Provider attempt before enforcing the active budget', async () => {
  const candidates: TraceCandidateV1[] = []
  const unavailable = new ModelProviderError({
    code: 'provider_unavailable', stage: 'model.response', retryable: false,
    userMessage: 'AI 服务繁忙，请稍后重试。', statusCode: 503
  })
  const fixture = harness([unavailable], {
    monotonicNow: sequenceClock(0, 10, 240_011, 240_020),
    onCommittedTraceCandidate: candidate => { candidates.push(candidate) }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(result.kind === 'failed' && result.error.code, 'run_budget_exceeded')
  assert.equal(terminalSnapshot(result)?.counters.providerActiveDurationMs, 240_000)
  assert.deepEqual(candidates[0]?.metricSummary.providerRequests.map(row => ({
    outcome: row.outcome,
    attemptKind: row.attemptKind,
    count: row.count,
    durationSumMs: row.duration.sumMs
  })), [{
    outcome: 'failed', attemptKind: 'primary', count: 1, durationSumMs: 240_001
  }])
})

test('RunEngine persists Provider dispatch reservation before wire and trusted usage after success', async () => {
  const store = new TerminalCaptureStore()
  let fixture: ReturnType<typeof harness>
  fixture = harness([async () => {
    const reserved = await fixture.store.load('run-1')
    assert.equal(reserved?.schemaVersion, 6)
    if (reserved?.schemaVersion !== 6) throw new TypeError('reserved checkpoint is missing')
    assert.deepEqual(reserved.modelCapability, FIXTURE_MODEL_CAPABILITY)
    assert.equal(reserved.modelPrice, null)
    assert.deepEqual(reserved.usage, {
      schemaVersion: 1,
      availability: 'complete',
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheHitTokens: 0,
      cacheMissTokens: 0,
      turnsWithUsage: 0,
      turnsWithoutUsage: 0,
      cacheUsageComplete: true
    })
    assert.deepEqual(reserved.providerDispatch, { state: 'reserved' })
    assert.equal(reserved.observationCounters.providerAttempts, 1)
    assert.deepEqual({
      input: reserved.observationCounters.providerInputTokens,
      output: reserved.observationCounters.providerOutputTokens,
      total: reserved.observationCounters.providerTotalTokens
    }, {
      input: 'unavailable', output: 'unavailable', total: 'unavailable'
    })
    return Object.freeze({
      ...modelText('带用量完成'),
      usage: Object.freeze({ inputTokens: 7, outputTokens: 3, totalTokens: 10 })
    })
  }], { store })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'completed')
  const completed = terminalSnapshot(result)
  assert.notEqual(completed, null)
  if (completed === null) throw new TypeError('terminal snapshot is missing')
  assert.deepEqual({
    attempts: completed.counters.providerAttempts,
    modelTurns: completed.counters.modelTurns,
    input: completed.counters.providerInputTokens,
    output: completed.counters.providerOutputTokens,
    total: completed.counters.providerTotalTokens
  }, {
    attempts: 1, modelTurns: 1, input: 7, output: 3, total: 10
  })
  assert.deepEqual(store.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 7,
    outputTokens: 3,
    totalTokens: 10,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 1,
    turnsWithoutUsage: 0,
    cacheUsageComplete: false
  })
})

test('RunEngine commits each trusted success usage once and marks missing usage partial', async () => {
  const withUsageStore = new TerminalCaptureStore()
  const withUsage = harness([Object.freeze({
    ...modelText('cache usage complete'),
    usage: Object.freeze({
      inputTokens: 11,
      outputTokens: 4,
      totalTokens: 15,
      inputCache: Object.freeze({ hitTokens: 7, missTokens: 4 })
    })
  })], { store: withUsageStore })

  assert.equal((await withUsage.engine.start(withUsage.input)).kind, 'completed')
  assert.deepEqual(withUsageStore.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 11,
    outputTokens: 4,
    totalTokens: 15,
    cacheHitTokens: 7,
    cacheMissTokens: 4,
    turnsWithUsage: 1,
    turnsWithoutUsage: 0,
    cacheUsageComplete: true
  })

  const withoutUsageStore = new TerminalCaptureStore()
  const withoutUsage = harness([modelText('usage omitted')], { store: withoutUsageStore })
  assert.equal((await withoutUsage.engine.start(withoutUsage.input)).kind, 'completed')
  assert.deepEqual(withoutUsageStore.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'partial',
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 0,
    turnsWithoutUsage: 1,
    cacheUsageComplete: false
  })
})

test('RunEngine excludes wire failures from usage and records only retry or recovery success', async () => {
  const retryable = new ModelProviderError({
    code: 'provider_unavailable',
    stage: 'model.response',
    retryable: true,
    userMessage: 'AI 服务繁忙，请稍后重试。',
    statusCode: 503
  })
  const retryStore = new TerminalCaptureStore()
  const retry = harness([retryable, Object.freeze({
    ...modelText('retry success'),
    usage: Object.freeze({ inputTokens: 8, outputTokens: 2, totalTokens: 10 })
  })], { store: retryStore })
  assert.equal((await retry.engine.start(retry.input)).kind, 'completed')
  assert.deepEqual(retryStore.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 8,
    outputTokens: 2,
    totalTokens: 10,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 1,
    turnsWithoutUsage: 0,
    cacheUsageComplete: false
  })

  const legacyContext = new ModelProviderError({
    code: 'provider_invalid_request',
    stage: 'model.response',
    retryable: false,
    userMessage: '请求格式不正确，请联系机器人主人。',
    statusCode: 400,
    providerCode: 'invalid_request_error',
    profileCode: 'deepseek_invalid_legacy_context'
  })
  const recoveryStore = new TerminalCaptureStore()
  const recovery = harness([legacyContext, Object.freeze({
    ...modelText('recovery success'),
    usage: Object.freeze({ inputTokens: 5, outputTokens: 3, totalTokens: 8 })
  })], {
    store: recoveryStore,
    profile: deepSeekCompatibilityProfile as typeof standardOpenAIProfile,
    recoverContext: async () => Object.freeze({
      messages: Object.freeze([{ role: 'user' as const, content: '精简上下文' }]),
      estimatedInputTokens: 4
    })
  })
  assert.equal((await recovery.engine.start(recovery.input)).kind, 'completed')
  assert.equal(recovery.adapter.requests.length, 2)
  assert.deepEqual(recoveryStore.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 5,
    outputTokens: 3,
    totalTokens: 8,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 1,
    turnsWithoutUsage: 0,
    cacheUsageComplete: false
  })
})

test('RunEngine recovers once from an image-carrying provider rejection', async () => {
  const rejection = (requestImageInputs: boolean) => new ModelProviderError({
    code: 'provider_invalid_request',
    stage: 'model.response',
    retryable: false,
    userMessage: '请求格式不正确，请联系机器人主人。',
    statusCode: 400,
    requestImageInputs
  })

  const recoveredStore = new TerminalCaptureStore()
  const recovered = harness([rejection(true), modelText('recovery success')], {
    store: recoveredStore,
    recoverContext: async () => Object.freeze({
      messages: Object.freeze([{ role: 'user' as const, content: '精简上下文' }]),
      estimatedInputTokens: 4
    })
  })
  assert.equal((await recovered.engine.start(recovered.input)).kind, 'completed')
  assert.equal(recovered.adapter.requests.length, 2)
  assert.equal(recoveredStore.terminalCheckpoint?.recoveryUsed, true)

  // A rejection with no replayed image keeps failing closed on the first attempt.
  const plainStore = new TerminalCaptureStore()
  const plain = harness([rejection(false), modelText('never reached')], {
    store: plainStore,
    recoverContext: async () => Object.freeze({
      messages: Object.freeze([{ role: 'user' as const, content: '精简上下文' }]),
      estimatedInputTokens: 4
    })
  })
  assert.equal((await plain.engine.start(plain.input)).kind, 'failed')
  assert.equal(plain.adapter.requests.length, 1)
  assert.equal(plainStore.terminalCheckpoint?.recoveryUsed, false)

  // The single recovery budget still bounds a provider that rejects both attempts.
  const exhaustedStore = new TerminalCaptureStore()
  const exhausted = harness([rejection(true), rejection(true)], {
    store: exhaustedStore,
    recoverContext: async () => Object.freeze({
      messages: Object.freeze([{ role: 'user' as const, content: '精简上下文' }]),
      estimatedInputTokens: 4
    })
  })
  assert.equal((await exhausted.engine.start(exhausted.input)).kind, 'failed')
  assert.equal(exhausted.adapter.requests.length, 2)
})

test('RunEngine records trusted refusal and invalid tool protocol usage before failing closed', async () => {
  const turns: readonly ModelTurn[] = [
    Object.freeze({
      text: '',
      refusal: 'policy refusal',
      toolCalls: Object.freeze([]),
      finishReason: 'content_filter',
      usage: Object.freeze({ inputTokens: 3, outputTokens: 1, totalTokens: 4 })
    }),
    Object.freeze({
      ...modelTools([toolCall(0, 'call-invalid-finish', 'normalRead')]),
      finishReason: 'stop',
      usage: Object.freeze({ inputTokens: 6, outputTokens: 2, totalTokens: 8 })
    })
  ]
  for (const turn of turns) {
    const store = new TerminalCaptureStore()
    const fixture = harness([turn], { store })
    assert.equal((await fixture.engine.start(fixture.input)).kind, 'failed')
    assert.deepEqual(store.terminalCheckpoint?.usage, {
      schemaVersion: 1,
      availability: 'complete',
      inputTokens: turn.usage?.inputTokens,
      outputTokens: turn.usage?.outputTokens,
      totalTokens: turn.usage?.totalTokens,
      cacheHitTokens: 0,
      cacheMissTokens: 0,
      turnsWithUsage: 1,
      turnsWithoutUsage: 0,
      cacheUsageComplete: false
    })
  }
})

test('RunEngine fails a successful response planning exception against its reserved checkpoint', async () => {
  const store = new TerminalCaptureStore()
  const turn = Object.defineProperty({
    toolCalls: Object.freeze([]),
    finishReason: 'stop' as const,
    usage: Object.freeze({ inputTokens: 3, outputTokens: 1, totalTokens: 4 })
  }, 'text', {
    enumerable: true,
    get: () => { throw new Error('hostile successful turn text') }
  }) as unknown as ModelTurn
  const fixture = harness([turn], { store })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(store.terminalCheckpoint?.providerDispatch.state, 'idle')
  assert.deepEqual(store.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 3,
    outputTokens: 1,
    totalTokens: 4,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 1,
    turnsWithoutUsage: 0,
    cacheUsageComplete: false
  })
})

test('RunEngine contains nested tool-call Proxy traps inside the reserved success boundary', async () => {
  const store = new TerminalCaptureStore()
  const journalEvents: RunContentJournalEvent[] = []
  const nestedTrap = new Error('nested toolCalls length trap')
  const toolCalls = new Proxy([], {
    get: (target, property, receiver) => {
      if (property === 'length') throw nestedTrap
      return Reflect.get(target, property, receiver) as unknown
    }
  }) as unknown as ModelTurn['toolCalls']
  const turn: ModelTurn = Object.freeze({
    text: '',
    toolCalls,
    finishReason: 'tool_calls',
    usage: Object.freeze({ inputTokens: 3, outputTokens: 1, totalTokens: 4 })
  })
  const fixture = harness([turn], {
    store,
    contentJournal: { record: event => { journalEvents.push(event) } }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(await store.load(fixture.input.runId), null)
  assert.equal((await store.loadTombstone(fixture.input.runId))?.status, 'failed')
  assert.equal(store.terminalCheckpoint?.providerDispatch.state, 'idle')
  assert.deepEqual(store.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 3,
    outputTokens: 1,
    totalTokens: 4,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 1,
    turnsWithoutUsage: 0,
    cacheUsageComplete: false
  })
  assert.deepEqual(store.terminalCheckpoint?.events
    .filter(event => event.type === 'model.attempted')
    .map(event => event.payload.outcome), ['succeeded'])
  assert.equal(journalEvents.some(event => event.type === 'provider.response'), false)
})

test('RunEngine rejects nested usage accessors without leaving the succeeded-attempt path', async () => {
  const store = new TerminalCaptureStore()
  let getterReads = 0
  const usage = Object.defineProperty({
    inputTokens: 3,
    outputTokens: 1
  }, 'totalTokens', {
    enumerable: true,
    get: () => {
      getterReads += 1
      throw new Error('nested usage getter')
    }
  }) as unknown as NonNullable<ModelTurn['usage']>
  const turn: ModelTurn = Object.freeze({
    ...modelText('usage accessor'),
    usage
  })
  const fixture = harness([turn], { store })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(getterReads, 0)
  assert.equal(store.terminalCheckpoint?.providerDispatch.state, 'idle')
  assert.deepEqual(store.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 0,
    turnsWithoutUsage: 0,
    cacheUsageComplete: true
  })
  assert.deepEqual(store.terminalCheckpoint?.events
    .filter(event => event.type === 'model.attempted')
    .map(event => event.payload.outcome), ['succeeded'])
})

test('RunEngine inspects optional turn usage without invoking a top-level accessor', async () => {
  const store = new TerminalCaptureStore()
  let getterReads = 0
  const turn = Object.defineProperty({
    ...modelText('top-level usage accessor')
  }, 'usage', {
    enumerable: true,
    get: () => {
      getterReads += 1
      throw new Error('top-level usage getter')
    }
  }) as unknown as ModelTurn
  const fixture = harness([turn], { store })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(getterReads, 0)
  assert.equal(store.terminalCheckpoint?.providerDispatch.state, 'idle')
  assert.deepEqual(store.terminalCheckpoint?.events
    .filter(event => event.type === 'model.attempted')
    .map(event => event.payload.outcome), ['succeeded'])
})

test('RunEngine detaches successful tool protocol state before persistence validation', async () => {
  const delayedTrap = new Error('successful turn was traversed after planning')
  let argumentInspections = 0
  const argumentsValue = new Proxy({ value: 'normalRead' }, {
    ownKeys: target => {
      argumentInspections += 1
      if (argumentInspections > 2) throw delayedTrap
      return Reflect.ownKeys(target)
    }
  })
  let providerStateInspections = 0
  const providerState = new Proxy({
    profileId: deepSeekCompatibilityProfile.id,
    profileVersion: deepSeekCompatibilityProfile.version,
    payload: Object.freeze({ reasoningContent: 'detached reasoning' })
  }, {
    ownKeys: target => {
      providerStateInspections += 1
      if (providerStateInspections > 2) throw delayedTrap
      return Reflect.ownKeys(target)
    }
  })
  const call = Object.freeze({
    ...toolCall(0, 'stateful-protocol', 'normalRead'),
    arguments: argumentsValue
  })
  const turn: ModelTurn = Object.freeze({
    ...modelTools([call], '', 'detached reasoning'),
    providerState,
    usage: Object.freeze({ inputTokens: 3, outputTokens: 1, totalTokens: 4 })
  })
  const journalEvents: RunContentJournalEvent[] = []
  const fixture = harness([turn, modelText('detached success')], {
    profile: deepSeekCompatibilityProfile as typeof standardOpenAIProfile,
    contentJournal: { record: event => { journalEvents.push(event) } }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'completed')
  assert.equal(outputText(result), 'detached success')
  assert.equal(argumentInspections, 2)
  assert.equal(providerStateInspections, 2)
  const responseTurns = journalEvents
    .filter(event => event.type === 'provider.response')
    .map(event => event.type === 'provider.response' ? event.turn : null)
  assert.equal(responseTurns.length, 2)
  const plannedTurn = responseTurns[0]
  assert.notEqual(plannedTurn, null)
  assert.notStrictEqual(plannedTurn, turn)
  assert.deepEqual(plannedTurn?.toolCalls[0]?.arguments, { value: 'normalRead' })
  const plannedAssistant = fixture.adapter.requests[1]?.messages
    .find(message => message.role === 'assistant')
  assert.deepEqual(
    plannedAssistant?.role === 'assistant'
      ? plannedAssistant.toolCalls?.[0]?.arguments
      : null,
    plannedTurn?.toolCalls[0]?.arguments
  )
  assert.deepEqual(
    plannedAssistant?.role === 'assistant' ? plannedAssistant.providerState : null,
    plannedTurn?.providerState
  )
})

test('RunEngine propagates success persistence errors without a stale checkpoint fallback', async () => {
  for (const phase of ['compareAndSet', 'commitTerminal'] as const) {
    const store = new SuccessCommitSentinelStore(phase)
    const turn = phase === 'compareAndSet'
      ? Object.freeze({
          ...modelTools([toolCall(0, `sentinel-${phase}`, 'normalRead')]),
          usage: Object.freeze({ inputTokens: 3, outputTokens: 1, totalTokens: 4 })
        })
      : Object.freeze({
          ...modelText('terminal sentinel'),
          usage: Object.freeze({ inputTokens: 3, outputTokens: 1, totalTokens: 4 })
        })
    const fixture = harness([turn], { store })

    await assert.rejects(fixture.engine.start(fixture.input), error => (
      error === store.sentinel && (error as Error).message === 'success store sentinel'
    ))
    const reserved = await store.load(fixture.input.runId)
    assert.equal(reserved?.schemaVersion === 6 ? reserved.status : null, 'calling_model')
    assert.equal(
      reserved?.schemaVersion === 6 ? reserved.providerDispatch.state : null,
      'reserved'
    )
    assert.deepEqual(reserved?.schemaVersion === 6 ? reserved.usage : null, {
      schemaVersion: 1,
      availability: 'complete',
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheHitTokens: 0,
      cacheMissTokens: 0,
      turnsWithUsage: 0,
      turnsWithoutUsage: 0,
      cacheUsageComplete: true
    })
  }
})

test('RunEngine never treats an abort-named Store failure as run cancellation', async () => {
  for (const phase of ['compareAndSet', 'commitTerminal'] as const) {
    const store = new SuccessCommitAbortNamedStore(phase)
    const turn = phase === 'compareAndSet'
      ? Object.freeze({
          ...modelTools([toolCall(0, `abort-named-${phase}`, 'normalRead')]),
          usage: Object.freeze({ inputTokens: 3, outputTokens: 1, totalTokens: 4 })
        })
      : Object.freeze({
          ...modelText('abort-named terminal'),
          usage: Object.freeze({ inputTokens: 3, outputTokens: 1, totalTokens: 4 })
        })
    const fixture = harness([turn], { store })

    await assert.rejects(fixture.engine.start(fixture.input), error => (
      error === store.sentinel &&
      (error as Error).message === 'success store abort-named sentinel'
    ))
    const reserved = await store.load(fixture.input.runId)
    assert.equal(reserved?.schemaVersion === 6 ? reserved.status : null, 'calling_model')
    assert.equal(
      reserved?.schemaVersion === 6 ? reserved.providerDispatch.state : null,
      'reserved'
    )
    assert.equal(await store.loadTombstone(fixture.input.runId), null)
  }
})

test('RunEngine unwraps semantic-failure Store errors before aborted-controller handling', async () => {
  const store = new SuccessCommitSentinelStore('commitTerminal')
  const turn: ModelTurn = Object.freeze({
    ...modelText('refused'),
    refusal: 'provider refused',
    usage: Object.freeze({ inputTokens: 3, outputTokens: 1, totalTokens: 4 })
  })
  const fixture = harness([turn], { store })

  await assert.rejects(fixture.engine.start(fixture.input), error => (
    error === store.sentinel && (error as Error).message === 'success store sentinel'
  ))
  const reserved = await store.load(fixture.input.runId)
  assert.equal(reserved?.schemaVersion === 6 ? reserved.status : null, 'calling_model')
  assert.equal(
    reserved?.schemaVersion === 6 ? reserved.providerDispatch.state : null,
    'reserved'
  )
})

test('RunEngine fails closed when successful turn usage arithmetic is invalid or overflows', async () => {
  const invalidStore = new TerminalCaptureStore()
  const invalid = harness([Object.freeze({
    ...modelText('invalid usage'),
    usage: Object.freeze({ inputTokens: 3, outputTokens: 1, totalTokens: 5 })
  })], { store: invalidStore })
  const invalidResult = await invalid.engine.start(invalid.input)
  assert.equal(invalidResult.kind, 'failed')
  assert.equal(invalidStore.terminalCheckpoint?.providerDispatch.state, 'idle')
  assert.deepEqual(invalidStore.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 0,
    turnsWithoutUsage: 0,
    cacheUsageComplete: true
  })

  const overflowStore = new OverflowUsageReservationStore()
  const overflow = harness([Object.freeze({
    ...modelText('overflow usage'),
    usage: Object.freeze({ inputTokens: 1, outputTokens: 0, totalTokens: 1 })
  })], { store: overflowStore })
  const overflowResult = await overflow.engine.start(overflow.input)
  assert.equal(overflowResult.kind, 'failed')
  assert.equal(overflowStore.terminalCheckpoint?.providerDispatch.state, 'idle')
  assert.deepEqual(overflowStore.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: Number.MAX_SAFE_INTEGER,
    outputTokens: 0,
    totalTokens: Number.MAX_SAFE_INTEGER,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 1,
    turnsWithoutUsage: 0,
    cacheUsageComplete: false
  })
})

test('RunEngine records empty primary and correction success usage independently', async () => {
  const store = new TerminalCaptureStore()
  const fixture = harness([
    Object.freeze({
      ...modelText(''),
      usage: Object.freeze({ inputTokens: 4, outputTokens: 1, totalTokens: 5 })
    }),
    Object.freeze({
      ...modelText('corrected'),
      usage: Object.freeze({ inputTokens: 6, outputTokens: 2, totalTokens: 8 })
    })
  ], { store })

  assert.equal((await fixture.engine.start(fixture.input)).kind, 'completed')
  assert.deepEqual(store.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 10,
    outputTokens: 3,
    totalTokens: 13,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 2,
    turnsWithoutUsage: 0,
    cacheUsageComplete: false
  })

  const invalidStore = new TerminalCaptureStore()
  const invalid = harness([
    Object.freeze({
      ...modelText(''),
      usage: Object.freeze({ inputTokens: 2, outputTokens: 1, totalTokens: 3 })
    }),
    Object.freeze({
      ...modelText(''),
      usage: Object.freeze({ inputTokens: 4, outputTokens: 1, totalTokens: 5 })
    })
  ], { store: invalidStore })
  assert.equal((await invalid.engine.start(invalid.input)).kind, 'failed')
  assert.deepEqual(invalidStore.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 6,
    outputTokens: 2,
    totalTokens: 8,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 2,
    turnsWithoutUsage: 0,
    cacheUsageComplete: false
  })
})

test('RunEngine commits successful turn usage before a success-side budget failure', async () => {
  const store = new TerminalCaptureStore()
  const fixture = harness([Object.freeze({
    ...modelText('budget exhausted after return'),
    usage: Object.freeze({ inputTokens: 9, outputTokens: 1, totalTokens: 10 })
  })], {
    store,
    monotonicNow: sequenceClock(0, 10, 240_011, 240_020)
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(result.kind === 'failed' ? result.error.code : null, 'run_budget_exceeded')
  assert.deepEqual(store.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 9,
    outputTokens: 1,
    totalTokens: 10,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 1,
    turnsWithoutUsage: 0,
    cacheUsageComplete: false
  })
  assert.deepEqual(fixture.observedEvents
    .filter(event => event.type === 'model.attempted' || event.type === 'model.completed')
    .map(event => event.type), ['model.attempted'])
})

test('RunEngine keeps an active budget failure authoritative when the response snapshot is unsafe', async () => {
  const store = new TerminalCaptureStore()
  const journalEvents: RunContentJournalEvent[] = []
  const toolCalls = new Proxy([], {
    get: (target, property, receiver) => {
      if (property === 'length') throw new Error('budget response toolCalls length trap')
      return Reflect.get(target, property, receiver) as unknown
    }
  }) as unknown as ModelTurn['toolCalls']
  const turn: ModelTurn = Object.freeze({
    text: '',
    toolCalls,
    finishReason: 'tool_calls',
    usage: Object.freeze({ inputTokens: 9, outputTokens: 1, totalTokens: 10 })
  })
  const fixture = harness([turn], {
    store,
    monotonicNow: sequenceClock(0, 10, 240_011, 240_020),
    contentJournal: { record: event => { journalEvents.push(event) } }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(result.kind === 'failed' ? result.error.code : null, 'run_budget_exceeded')
  const terminal = terminalSnapshot(result)
  assert.deepEqual(terminal === null ? null : {
    input: terminal.counters.providerInputTokens,
    output: terminal.counters.providerOutputTokens,
    total: terminal.counters.providerTotalTokens,
    activeDurationMs: terminal.counters.providerActiveDurationMs
  }, {
    input: 9,
    output: 1,
    total: 10,
    activeDurationMs: 240_000
  })
  assert.equal(store.terminalCheckpoint?.providerDispatch.state, 'idle')
  assert.deepEqual(store.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 9,
    outputTokens: 1,
    totalTokens: 10,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 1,
    turnsWithoutUsage: 0,
    cacheUsageComplete: false
  })
  assert.deepEqual(store.terminalCheckpoint?.events
    .filter(event => event.type === 'model.attempted' || event.type === 'model.completed')
    .map(event => event.type), ['model.attempted'])
  assert.equal(journalEvents.some(event => event.type === 'provider.response'), false)
})

test('RunEngine permits resend after pre-success-CAS crash without claiming external billing exactly once', async () => {
  const store = new PreSuccessCasCrashStore()
  const first = harness([Object.freeze({
    ...modelText('first external success'),
    usage: Object.freeze({ inputTokens: 7, outputTokens: 2, totalTokens: 9 })
  })], { store })

  await assert.rejects(first.engine.start(first.input), error => error === store.crash)
  assert.equal(first.adapter.requests.length, 1)
  const crashed = await store.load(first.input.runId)
  assert.equal(store.crashed, true)
  assert.equal(crashed?.schemaVersion === 6 ? crashed.providerDispatch.state : null, 'reserved')
  assert.deepEqual(crashed?.schemaVersion === 6 ? crashed.usage : null, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 0,
    turnsWithoutUsage: 0,
    cacheUsageComplete: true
  })

  const second = harness([Object.freeze({
    ...modelText('resent success'),
    usage: Object.freeze({ inputTokens: 5, outputTokens: 1, totalTokens: 6 })
  })], { store })
  const resumed = await second.engine.resume(first.input.runId, second.input.runtime)
  assert.equal(resumed.kind, 'completed')
  assert.equal(second.adapter.requests.length, 1)
  const tombstone = await store.loadTombstone(first.input.runId)
  assert.equal(tombstone?.status, 'completed')
  assert.deepEqual(store.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 5,
    outputTokens: 1,
    totalTokens: 6,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 1,
    turnsWithoutUsage: 0,
    cacheUsageComplete: false
  })
})

test('RunEngine fails closed instead of resending a second ambiguous Provider success', async () => {
  const store = new RepeatedPreSuccessCasCrashStore()
  const planModelTurn: NonNullable<HarnessOptions['planModelTurn']> = async checkpoint => (
    generationPlan(checkpoint, Object.freeze([
      Object.freeze({ role: 'user' as const, content: '完成任务' })
    ]))
  )
  const first = harness([modelText('first external success')], { store, planModelTurn })

  await assert.rejects(first.engine.start(first.input), error => error === store.crash)
  const firstCrash = await store.load(first.input.runId)
  assert.equal(firstCrash?.schemaVersion === 6
    ? firstCrash.providerGeneration?.ambiguityRecoveryUsed
    : null, false)

  const second = harness([modelText('one allowed ambiguous resend')], { store, planModelTurn })
  await assert.rejects(
    second.engine.resume(first.input.runId, second.input.runtime),
    error => error === store.crash
  )
  assert.equal(second.adapter.requests.length, 1)
  const secondCrash = await store.load(first.input.runId)
  assert.equal(secondCrash?.schemaVersion === 6
    ? secondCrash.providerDispatch.state
    : null, 'reserved')
  assert.equal(secondCrash?.schemaVersion === 6
    ? secondCrash.providerGeneration?.ambiguityRecoveryUsed
    : null, true)

  const third = harness([modelText('must not be sent')], { store, planModelTurn })
  const result = await third.engine.resume(first.input.runId, third.input.runtime)

  assert.equal(result.kind, 'failed')
  assert.equal(result.kind === 'failed' ? result.error.code : null, 'provider_unavailable')
  assert.equal(result.kind === 'failed' ? result.error.details?.reason : null,
    'ambiguous_dispatch_recovery_exhausted')
  assert.equal(third.adapter.requests.length, 0)
  assert.equal(store.crashes, 2)
})

test('RunEngine persists a tool success transition before return crash and recovery never resends it', async () => {
  const store = new PostSuccessCasCrashStore()
  const first = harness([Object.freeze({
    ...modelTools([toolCall(0, 'call-post-success', 'normalRead')]),
    usage: Object.freeze({ inputTokens: 7, outputTokens: 2, totalTokens: 9 })
  })], { store })

  await assert.rejects(first.engine.start(first.input), error => error === store.crash)
  const crashed = await store.load(first.input.runId)
  assert.equal(crashed?.schemaVersion === 6 ? crashed.status : null, 'evaluating_tools')
  assert.equal(crashed?.schemaVersion === 6 ? crashed.providerDispatch.state : null, 'idle')
  assert.deepEqual(crashed?.schemaVersion === 6 ? crashed.usage : null, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 7,
    outputTokens: 2,
    totalTokens: 9,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 1,
    turnsWithoutUsage: 0,
    cacheUsageComplete: false
  })

  const second = harness([Object.freeze({
    ...modelText('after recovered tool'),
    usage: Object.freeze({ inputTokens: 5, outputTokens: 1, totalTokens: 6 })
  })], { store })
  const resumed = await second.engine.resume(first.input.runId, second.input.runtime)
  assert.equal(resumed.kind, 'completed')
  assert.equal(second.adapter.requests.length, 1)
  assert.deepEqual(store.terminalCheckpoint?.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 12,
    outputTokens: 3,
    totalTokens: 15,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    turnsWithUsage: 2,
    turnsWithoutUsage: 0,
    cacheUsageComplete: false
  })
})

test('RunEngine freezes DeepSeek capability and canonical alias price at creation time', async () => {
  let fixture: ReturnType<typeof harness>
  fixture = harness([async () => {
    const checkpoint = await fixture.store.load('run-1')
    if (checkpoint?.schemaVersion !== 6) throw new TypeError('checkpoint is missing')
    assert.equal(checkpoint.model.model, 'deepseek-reasoner')
    assert.deepEqual(checkpoint.modelCapability, {
      schemaVersion: 1,
      source: 'profile',
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 384_000,
      promptCaching: 'deepseek_disk',
      usageExtensions: ['prompt_cache_hit_tokens', 'prompt_cache_miss_tokens'],
      priceCatalogVersion: 'deepseek-cny-2026-07-19'
    })
    assert.deepEqual(checkpoint.modelPrice, {
      schemaVersion: 1,
      catalogVersion: 'deepseek-cny-2026-07-19',
      model: 'deepseek-v4-flash',
      inputCacheHitPicoYuanPerMillionTokens: 20_000_000_000,
      inputCacheMissPicoYuanPerMillionTokens: 1_000_000_000_000,
      outputPicoYuanPerMillionTokens: 2_000_000_000_000
    })
    return modelText('完成')
  }], {
    profile: deepSeekCompatibilityProfile as typeof standardOpenAIProfile
  })
  const result = await fixture.engine.start(Object.freeze({
    ...fixture.input,
    model: Object.freeze({
      ...fixture.input.model,
      model: 'deepseek-reasoner'
    })
  }))
  assert.equal(result.kind, 'completed')
})

test('RunEngine freezes an explicit unknown-model capability override at start', async () => {
  const store = new TerminalCaptureStore()
  const fixture = harness([modelText('override complete')], {
    store,
    modelCapabilityOverride: Object.freeze({
      contextWindowTokens: 65_536,
      maxOutputTokens: 16_384
    })
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(outputText(result), 'override complete')
  assert.deepEqual(store.terminalCheckpoint?.modelCapability, {
    schemaVersion: 1,
    source: 'user_override',
    contextWindowTokens: 65_536,
    maxOutputTokens: 16_384,
    promptCaching: 'unknown',
    usageExtensions: [],
    priceCatalogVersion: null
  })
})

test('RunEngine projects completed usage from the terminal checkpoint frozen price', async () => {
  const fixture = harness([Object.freeze({
    ...modelText('带参考费用完成'),
    usage: Object.freeze({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      inputCache: Object.freeze({ hitTokens: 80, missTokens: 20 })
    })
  })], {
    profile: deepSeekCompatibilityProfile as typeof standardOpenAIProfile
  })
  const result = await fixture.engine.start(Object.freeze({
    ...fixture.input,
    model: Object.freeze({ ...fixture.input.model, model: 'deepseek-reasoner' })
  }))
  assert.equal(result.kind, 'completed')
  if (result.kind !== 'completed') return
  assert.equal(result.presentationTrace.schemaVersion, 2)
  assert.deepEqual(result.presentationTrace.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 100,
    outputTokens: 20,
    totalTokens: 120,
    cacheHitTokens: 80,
    cacheMissTokens: 20,
    cacheUsageComplete: true,
    cost: {
      kind: 'exact', currency: 'CNY', picoYuan: '61600000',
      catalogVersion: 'deepseek-cny-2026-07-19', billingAuthority: false
    }
  })
  assert.equal(Object.hasOwn(result, 'usage'), false)
  assert.equal(Object.hasOwn(result.terminal.snapshot, 'usage'), false)
})

test('RunEngine active resume keeps the frozen alias snapshot but marks unpriced later requests unavailable', async () => {
  const store = new PostSuccessCasCrashStore()
  const first = harness([Object.freeze({
    ...modelTools([toolCall(0, 'priced-resume', 'normalRead')]),
    usage: Object.freeze({
      inputTokens: 60,
      outputTokens: 10,
      totalTokens: 70,
      inputCache: Object.freeze({ hitTokens: 40, missTokens: 20 })
    })
  })], {
    store,
    profile: deepSeekCompatibilityProfile as typeof standardOpenAIProfile,
    now: () => new Date('2026-07-14T00:00:00.000Z')
  })
  await assert.rejects(first.engine.start(Object.freeze({
    ...first.input,
    model: Object.freeze({ ...first.input.model, model: 'deepseek-reasoner' })
  })), error => error === store.crash)
  const checkpoint = await store.load(first.input.runId)
  assert.equal(checkpoint?.schemaVersion === 6
    ? checkpoint.modelPrice?.catalogVersion
    : null, 'deepseek-cny-2026-07-19')

  const second = harness([Object.freeze({
    ...modelText('恢复后完成'),
    usage: Object.freeze({
      inputTokens: 40,
      outputTokens: 10,
      totalTokens: 50,
      inputCache: Object.freeze({ hitTokens: 30, missTokens: 10 })
    })
  })], {
    store,
    profile: Object.freeze({
      ...deepSeekCompatibilityProfile,
      resolveModelPrice: () => undefined
    }) as typeof standardOpenAIProfile,
    now: () => new Date('2026-07-14T00:01:00.000Z')
  })
  const resumed = await second.engine.resume(first.input.runId, second.input.runtime)
  assert.equal(resumed.kind, 'completed')
  if (resumed.kind !== 'completed') return
  assert.equal(resumed.presentationTrace.schemaVersion, 2)
  assert.deepEqual(resumed.presentationTrace.usage, {
    schemaVersion: 1,
    availability: 'complete',
    inputTokens: 100,
    outputTokens: 20,
    totalTokens: 120,
    cacheHitTokens: 70,
    cacheMissTokens: 30,
    cacheUsageComplete: true,
    cost: {
      kind: 'unavailable', catalogVersion: null, billingAuthority: false
    }
  })
})

test('RunEngine accounts a tariff-crossing response as an upper bound and persists final reasoning', async () => {
  const store = new TerminalCaptureStore()
  let instant = new Date('2026-10-12T00:59:59.000Z')
  const providerState = Object.freeze({ profileId: 'deepseek', profileVersion: 1,
    payload: Object.freeze({ reasoningContent: '完整终态思考' }) })
  const fixture = harness([async () => {
    instant = new Date('2026-10-12T01:00:01.000Z')
    return Object.freeze({ ...modelText('完成'), providerState,
      usage: Object.freeze({ inputTokens: 100, outputTokens: 20, totalTokens: 120,
        inputCache: Object.freeze({ hitTokens: 80, missTokens: 20 }) }) })
  }], { profile: deepSeekCompatibilityProfile, now: () => instant, store })
  const result = await fixture.engine.start(Object.freeze({ ...fixture.input,
    deadlineAt: '2026-10-12T01:03:00.000Z',
    model: Object.freeze({ ...fixture.input.model, model: 'deepseek-flash' }) }))
  assert.equal(result.kind, 'completed')
  if (result.kind !== 'completed') return
  assert.deepEqual(result.assistantState, providerState)
  if (result.presentationTrace.schemaVersion !== 2) throw new Error('usage trace required')
  assert.equal(result.presentationTrace.usage?.cacheUsageComplete, true)
  assert.deepEqual(result.presentationTrace.usage?.cost, {
    kind: 'upper_bound', currency: 'CNY', picoYuan: '203200000',
    catalogVersion: 'deepseek-cny-2026-12-25', billingAuthority: false
  })
  const decoded = parseRunCheckpoint(JSON.parse(JSON.stringify(store.terminalCheckpoint)))
  assert.deepEqual(decoded.terminalProviderState, providerState)
  assert.deepEqual(decoded.usage.cost, result.presentationTrace.usage?.cost)
})

test('RunEngine sums two response tariffs rather than applying the run-start tariff to both', async () => {
  let instant = new Date('2026-10-12T00:59:58.000Z')
  const usage = Object.freeze({ inputTokens: 100, outputTokens: 20, totalTokens: 120,
    inputCache: Object.freeze({ hitTokens: 80, missTokens: 20 }) })
  const fixture = harness([
    Object.freeze({ ...modelTools([toolCall(0, 'priced-current', 'normalRead')]), usage }),
    Object.freeze({ ...modelText('完成'), usage })
  ], { profile: deepSeekCompatibilityProfile, now: () => instant,
    contextFor: async () => { instant = new Date('2026-10-12T01:00:01.000Z'); return execution() } })
  const result = await fixture.engine.start(Object.freeze({ ...fixture.input,
    deadlineAt: '2026-10-12T01:03:00.000Z',
    model: Object.freeze({ ...fixture.input.model, model: 'deepseek-flash' }) }))
  assert.equal(result.kind, 'completed')
  if (result.kind !== 'completed') return
  if (result.presentationTrace.schemaVersion !== 2) throw new Error('usage trace required')
  assert.equal(result.presentationTrace.usage?.totalTokens, 240)
  assert.deepEqual(result.presentationTrace.usage?.cost, {
    kind: 'exact', currency: 'CNY', picoYuan: '304800000',
    catalogVersion: 'deepseek-cny-2026-12-25', billingAuthority: false
  })
})

test('RunEngine returns a concurrent terminal before Provider wire when dispatch reservation CAS loses', async () => {
  const store = new TerminalRaceRunStore('provider_reservation')
  const journalEvents: RunContentJournalEvent[] = []
  const fixture = harness([modelText('不应调用 Provider')], {
    store,
    contentJournal: { record: event => { journalEvents.push(event) } }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(store.injected, true)
  assert.deepEqual(result, {
    kind: 'cancelled',
    runId: 'run-1',
    runRef: '1'.repeat(32),
    reason: 'other',
    terminal: null
  })
  assert.equal(fixture.adapter.requests.length, 0)
  assert.equal(fixture.tools.preparations, 0)
  assert.equal(fixture.tools.executions, 0)
  assert.equal(journalEvents.some(event => event.type === 'provider.request'), false)
  assert.deepEqual(fixture.events, [
    'run.created', 'run.started', 'context.prepared', 'model.started'
  ])
  assert.equal(Object.hasOwn(result, 'presentationTrace'), false)
  assert.equal(Object.hasOwn(result, 'usage'), false)
  const tombstone = await store.loadTombstone(fixture.input.runId)
  assert.equal(Object.hasOwn(tombstone ?? {}, 'usage'), false)
})

test('RunEngine stops downstream tool work when the atomic success transition loses to a terminal', async () => {
  const store = new TerminalRaceRunStore('success_transition')
  const providerTurn = modelTools([toolCall(0, 'race-call', 'normalRead')])
  const fixture = harness([providerTurn], { store })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(store.injected, true)
  assert.deepEqual(result, {
    kind: 'cancelled',
    runId: 'run-1',
    runRef: '1'.repeat(32),
    reason: 'other',
    terminal: null
  })
  assert.equal(fixture.adapter.requests.length, 1)
  assert.equal(fixture.tools.preparations, 0)
  assert.equal(fixture.tools.executions, 0)
  assert.equal(fixture.events.includes('model.completed'), false)
  assert.equal(fixture.events.some(event => event.startsWith('tool.')), false)
})

test('RunEngine journals a real Provider return before atomic success-transition CAS loss', async () => {
  const store = new TerminalRaceRunStore('success_transition')
  const journalEvents: RunContentJournalEvent[] = []
  const turn = modelTools([toolCall(0, 'journal-race-call', 'normalRead')])
  const fixture = harness([turn], {
    store,
    contentJournal: { record: event => { journalEvents.push(event) } }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'cancelled')
  assert.deepEqual(journalEvents
    .filter(event => event.type.startsWith('provider.'))
    .map(event => event.type), ['provider.request', 'provider.response'])
  const response = journalEvents.find(event => event.type === 'provider.response')
  assert.deepEqual(response?.type === 'provider.response' ? response.turn : null, turn)
})

test('RunEngine feeds every tool result in Provider index order before the next model turn', async () => {
  const fixture = harness([
    modelTools([
      toolCall(1, 'call-1', 'slowRead'),
      toolCall(0, 'call-0', 'fastRead')
    ]),
    modelText('全部完成')
  ])
  fixture.tools.delays.set('call-0', 20)
  fixture.tools.delays.set('call-1', 0)

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'completed')
  const toolMessages = fixture.adapter.requests[1]?.messages.filter(message => message.role === 'tool') ?? []
  assert.deepEqual(toolMessages.map(message => message.role === 'tool' && message.toolCallId), [
    'call-0', 'call-1'
  ])
  assert.deepEqual(fixture.observedEvents
    .filter(event => event.type === 'tool.started')
    .map(event => event.payload), [
    { callId: 'call-0', toolName: 'fastRead', occurrenceId: '0:0' },
    { callId: 'call-1', toolName: 'slowRead', occurrenceId: '0:1' }
  ])
  assert.equal(outputText(result), '全部完成')
  assert.equal(fixture.events.includes('run.progress'), false)
})

test('RunEngine never exposes companion text from a turn that still contains tool calls', async () => {
  const fixture = harness([
    modelTools([toolCall(0, 'call-0', 'normalRead')], '我先查一下'),
    modelText('查询完成')
  ])
  const result = await fixture.engine.start(fixture.input)

  assert.equal(outputText(result), '查询完成')
  assert.equal(JSON.stringify(result).includes('我先查一下'), false)
  assert.equal(JSON.stringify(fixture.events).includes('我先查一下'), false)
  assert.equal(await fixture.store.load('run-1'), null)
  assert.equal(
    JSON.stringify(await fixture.store.loadTombstone('run-1')).includes('我先查一下'),
    false
  )
})

test('RunEngine adaptive context permits a seventh model turn without a fixed loop cutoff', async () => {
  const turns = Array.from({ length: 7 }, (_, index) => (
    modelTools([toolCall(0, `call-${index}`, 'normalRead')])
  ))
  const fixture = harness([
    ...turns,
    modelText('第八轮完成')
  ])

  const result = await fixture.engine.start(fixture.input)

  assert.equal(outputText(result), '第八轮完成')
  assert.equal(fixture.adapter.requests.length, 8)
  assert.deepEqual(fixture.adapter.requests.map(request => request.toolMode),
    Array.from({ length: 8 }, () => 'auto'))
  const snapshot = terminalSnapshot(result)
  assert.equal(snapshot?.counters.modelTurns, 8)
  assert.equal(snapshot?.counters.correctionTurns, 0)
})

test('RunEngine corrects one empty response but keeps refusal distinct', async () => {
  const correctedCandidates: TraceCandidateV1[] = []
  const correctionJournal: RunContentJournalEvent[] = []
  const empty = harness([modelText(''), modelText('纠正后的回答')], {
    onCommittedTraceCandidate: candidate => { correctedCandidates.push(candidate) },
    contentJournal: { record: event => { correctionJournal.push(event) } }
  })
  const corrected = await empty.engine.start(empty.input)
  assert.equal(outputText(corrected), '纠正后的回答')
  assert.equal(empty.adapter.requests[1]?.toolMode, 'disabled')
  assert.deepEqual(empty.adapter.requests[1]?.tools, empty.adapter.requests[0]?.tools)
  const correctedSnapshot = terminalSnapshot(corrected)
  assert.deepEqual(correctedSnapshot === null ? null : {
    providerAttempts: correctedSnapshot.counters.providerAttempts,
    modelTurns: correctedSnapshot.counters.modelTurns,
    correctionTurns: correctedSnapshot.counters.correctionTurns
  }, {
    providerAttempts: 2,
    modelTurns: 2,
    correctionTurns: 1
  })
  assert.deepEqual(correctedCandidates[0]?.metricSummary.providerRequests.map(row => ({
    outcome: row.outcome,
    attemptKind: row.attemptKind,
    count: row.count
  })), [
    { outcome: 'succeeded', attemptKind: 'correction', count: 1 },
    { outcome: 'succeeded', attemptKind: 'primary', count: 1 }
  ])
  assert.deepEqual(correctionJournal
    .filter(isProviderJournalEvent)
    .map(event => ({ type: event.type, ordinal: event.ordinal, kind: event.attemptKind })), [
    { type: 'provider.request', ordinal: 1, kind: 'primary' },
    { type: 'provider.response', ordinal: 1, kind: 'primary' },
    { type: 'provider.request', ordinal: 2, kind: 'correction' },
    { type: 'provider.response', ordinal: 2, kind: 'correction' }
  ])

  const correctionFailure = harness([
    modelText(''),
    new ModelProviderError({
      code: 'provider_unavailable', stage: 'model.response', retryable: false,
      userMessage: 'AI 服务繁忙，请稍后重试。', statusCode: 503
    })
  ])
  const correctionFailed = await correctionFailure.engine.start(correctionFailure.input)
  assert.equal(correctionFailed.kind, 'failed')
  const correctionFailedSnapshot = terminalSnapshot(correctionFailed)
  assert.deepEqual(correctionFailedSnapshot === null ? null : {
    providerAttempts: correctionFailedSnapshot.counters.providerAttempts,
    modelTurns: correctionFailedSnapshot.counters.modelTurns,
    correctionTurns: correctionFailedSnapshot.counters.correctionTurns
  }, {
    providerAttempts: 2,
    modelTurns: 1,
    correctionTurns: 1
  })

  const refusalTurn: ModelTurn = Object.freeze({
    text: '', refusal: 'policy refusal', toolCalls: Object.freeze([]),
    finishReason: 'content_filter'
  })
  const refusal = harness([refusalTurn])
  const refused = await refusal.engine.start(refusal.input)
  assert.equal(refused.kind, 'failed')
  assert.equal(refused.kind === 'failed' && refused.error.details.reason, 'provider_refusal')
  assert.equal(refusal.adapter.requests.length, 1)
})

test('RunEngine corrects internal prose blocks once without executing them or losing paid usage', async () => {
  for (const planned of [false, true]) {
    for (const malformed of [
      '<tool_wrapper_gadget>{"name":"send_message","arguments":{}}</tool_wrapper_gadget>',
      '<context_analysis>内部分析</context_analysis>\n应该发出的答复',
      '正文\n<THINK>内部分析</THINK>'
    ]) {
      const fixture = harness([
        { ...modelText(malformed), usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } },
        { ...modelText('目前读不到这份资料，请补充文字。'), usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } }
      ], planned ? {
        planModelTurn: async (checkpoint, request) => generationPlan(checkpoint,
          request.kind === 'correction' ? Object.freeze([...checkpoint.messages,
            Object.freeze({ role: 'user' as const, content: '用普通文字回答，不调用工具或输出内部分析。' })]) :
            Object.freeze([Object.freeze({ role: 'user' as const, content: '请回答' })]))
      } : {})
      const result = await fixture.engine.start(fixture.input)
      assert.equal(outputText(result), '目前读不到这份资料，请补充文字。')
      assert.deepEqual(fixture.adapter.requests.map(request => request.toolMode), ['auto', 'disabled'])
      const snapshot = terminalSnapshot(result)
      assert.equal(snapshot?.counters.correctionTurns, 1)
      assert.equal(snapshot?.counters.modelTurns, 2)
      assert.equal(snapshot?.counters.providerTotalTokens, 40)
      assert.equal(snapshot?.counters.providerAttempts, 2)
      assert.equal(snapshot?.counters.toolCalls, 0)
    }
  }
})

test('RunEngine fails repeated internal markup and preserves quoted protocol examples', async () => {
  const malformed = '<tool_call>{"name":"send_message"}</tool_call>'
  const failed = harness([modelText(malformed), modelText(malformed)])
  const result = await failed.engine.start(failed.input)
  assert.equal(result.kind, 'failed')
  assert.equal(result.kind === 'failed' && result.error.details.reason, 'invalid_correction_response')
  assert.equal(failed.adapter.requests.length, 2)
  for (const text of [
    '示例：\n```xml\n<context_analysis>文档示例</context_analysis>\n```',
    '> <tool_call>引用的格式</tool_call>',
    '这里只讨论`<think>`标签，没有任何工具执行。',
    '~~~xml\n```\n<tool_call>代码</tool_call>\n~~~'
  ]) {
    const fixture = harness([modelText(text)])
    assert.equal(outputText(await fixture.engine.start(fixture.input)), text)
    assert.equal(fixture.adapter.requests.length, 1)
  }
})

test('RunEngine salvages non-empty length-truncated replies without wasting a correction turn', async () => {
  const truncated = harness([
    Object.freeze({
      text: '这是一段很长但已经有完整价值的回复正文',
      toolCalls: Object.freeze([]),
      finishReason: 'length' as const,
      usage: Object.freeze({ inputTokens: 10, outputTokens: 20, totalTokens: 30 })
    })
  ])
  const result = await truncated.engine.start(truncated.input)
  assert.equal(outputText(result), '这是一段很长但已经有完整价值的回复正文')
  assert.equal(truncated.adapter.requests.length, 1)

  const emptyTruncated = harness([
    Object.freeze({
      text: '   ',
      toolCalls: Object.freeze([]),
      finishReason: 'length' as const
    }),
    modelText('补救后的回答')
  ])
  assert.equal(outputText(await emptyTruncated.engine.start(emptyTruncated.input)), '补救后的回答')
  assert.equal(emptyTruncated.adapter.requests.length, 2)
})

test('RunEngine rejects an empty correction instead of treating it as allowed silence', async () => {
  const fixture = harness([modelText(''), modelText('')])
  const proactiveInput: StartRunInput = Object.freeze({
    ...fixture.input,
    requestKind: 'proactive_chat',
    presentationRoute: Object.freeze({
      schemaVersion: 1,
      requestKind: 'proactive_chat',
      profile: 'proactive',
      presentationIntent: Object.freeze({
        schemaVersion: 1,
        kind: 'proactive',
        recallAfterMs: null
      }),
      sessionAddress: fixture.input.sessionAddress,
      actorId: 'actor-1',
      requestMessageId: 'message-current'
    })
  })

  const result = await fixture.engine.start(proactiveInput)

  assert.equal(result.kind, 'failed')
  assert.equal(result.kind === 'failed' && result.error.code, 'provider_protocol_error')
  assert.equal(
    result.kind === 'failed' && result.error.details.reason,
    'invalid_correction_response'
  )
  assert.deepEqual(fixture.adapter.requests.map(request => request.toolMode), [
    'auto',
    'disabled'
  ])
  const snapshot = terminalSnapshot(result)
  assert.deepEqual(snapshot === null ? null : {
    status: snapshot.status,
    completion: snapshot.completion,
    providerAttempts: snapshot.counters.providerAttempts,
    modelTurns: snapshot.counters.modelTurns,
    correctionTurns: snapshot.counters.correctionTurns
  }, {
    status: 'failed',
    completion: { kind: 'none' },
    providerAttempts: 2,
    modelTurns: 2,
    correctionTurns: 1
  })
})

test('RunEngine rejects duplicate or malformed call IDs before ledger preparation', async () => {
  for (const turn of [
    modelTools([
      toolCall(0, 'duplicate', 'fastRead'),
      toolCall(1, 'duplicate', 'slowRead')
    ]),
    modelTools([toolCall(0, '', 'fastRead')])
  ]) {
    const fixture = harness([turn])
    const result = await fixture.engine.start(fixture.input)
    assert.equal(result.kind, 'failed')
    assert.equal(result.kind === 'failed' && result.error.code, 'provider_protocol_error')
    assert.equal(fixture.tools.preparations, 0)
    assert.equal(terminalSnapshot(result)?.counters.toolCalls, 0)
    assert.equal(terminalSnapshot(result)?.counters.toolAttempts, 0)
  }
})

test('RunEngine rejects a call ID reused by a later model turn before executing it twice', async () => {
  const fixture = harness([
    modelTools([toolCall(0, 'reused-call-id', 'normalRead', 'first')]),
    modelTools([toolCall(0, 'reused-call-id', 'normalRead', 'second')])
  ])

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(result.kind === 'failed' ? result.error.code : null, 'provider_protocol_error')
  assert.equal(result.kind === 'failed' ? result.error.details?.reason : null,
    'invalid_tool_call_identity')
  assert.deepEqual(fixture.tools.startedCalls, ['reused-call-id'])
  assert.equal(fixture.tools.executions, 1)
})

test('RunEngine returns one ordered terminal result for unknown, failed and denied tools', async () => {
  const fixture = harness([
    modelTools([
      toolCall(2, 'call-denied', 'deniedRead'),
      toolCall(0, 'call-unknown', 'unknown'),
      toolCall(1, 'call-failed', 'failedRead')
    ]),
    modelText('已说明结果')
  ])
  fixture.tools.outcomes.set('call-denied', denied())
  fixture.tools.outcomes.set('call-failed', failed())

  const result = await fixture.engine.start(fixture.input)

  assert.equal(outputText(result), '已说明结果')
  const batch = fixture.observedEvents.filter(event => event.type === 'tool.batch_planned')
  assert.equal(batch.length, 1)
  assert.deepEqual(batch[0]?.payload, { step: 0, callCount: 3 })
  assert.deepEqual(fixture.events.slice(4, 8), [
    'model.attempted', 'model.completed', 'tool.batch_planned', 'tool.requested'
  ])
  const toolMessages = fixture.adapter.requests[1]?.messages.filter(message => message.role === 'tool') ?? []
  assert.deepEqual(toolMessages.map(message => message.role === 'tool' && message.toolCallId), [
    'call-unknown', 'call-failed', 'call-denied'
  ])
  const snapshot = terminalSnapshot(result)
  assert.deepEqual(snapshot === null ? null : {
    toolCalls: snapshot.counters.toolCalls,
    toolAttempts: snapshot.counters.toolAttempts,
    toolDenied: snapshot.counters.toolDenied,
    toolExpired: snapshot.counters.toolExpired,
    toolIndeterminate: snapshot.counters.toolIndeterminate
  }, {
    toolCalls: 3,
    toolAttempts: 2,
    toolDenied: 2,
    toolExpired: 0,
    toolIndeterminate: 0
  })
})

test('RunEngine preserves chronological reasoning and tool presentation traces without feeding them back', async () => {
  const store = new TerminalCaptureStore()
  const fixture = harness([
    modelTools([toolCall(0, 'call-1', 'normalRead', 'first')], '', '思考一'),
    modelTools([toolCall(0, 'call-2', 'normalRead', 'second')], '', '思考二'),
    modelTools([toolCall(0, 'call-3', 'normalRead', 'third')], '', '思考三'),
    modelText('全部完成', '思考四')
  ], { store })
  fixture.tools.outcomes.set('call-1', success('结果一'))
  fixture.tools.outcomes.set('call-2', success('结果二'))
  fixture.tools.outcomes.set('call-3', success('结果三'))

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'completed')
  if (result.kind !== 'completed') return
  assert.deepEqual(result.presentationTrace.segments.map(segment => (
    segment.kind === 'reasoning'
      ? `r${segment.turn}:${segment.text}`
      : `t${segment.step}:${segment.index}:${segment.resultSummary}`
  )), [
    'r1:思考一', 't0:0:结果一',
    'r2:思考二', 't1:0:结果二',
    'r3:思考三', 't2:0:结果三',
    'r4:思考四'
  ])
  assert.equal(store.terminalCheckpoint?.reasoningSegments.length, 4)
  assert.equal(JSON.stringify(fixture.adapter.requests).includes('思考一'), false)
  assert.equal(JSON.stringify(fixture.adapter.requests).includes('思考四'), false)
})

test('RunEngine completes visible tool output without asking the Provider for another reply', async () => {
  const fixture = harness([
    modelTools([toolCall(0, 'call-visible', 'visible')])
  ])
  fixture.tools.outcomes.set('call-visible', success('已发送', 'visible'))

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'completed')
  assert.equal(result.runId, 'run-1')
  assert.equal(result.runRef, '1'.repeat(32))
  assert.deepEqual(
    result.kind === 'completed' ? result.completion : null,
    { kind: 'already_visible', source: 'tool_output' }
  )
  assert.equal(result.kind === 'completed' ? result.output : undefined, null)
  assert.deepEqual(
    result.kind === 'completed'
      ? result.presentationTrace.segments.map(segment => segment.kind === 'tool'
        ? { kind: segment.kind, toolName: segment.toolName, result: segment.resultSummary }
        : { kind: segment.kind })
      : null,
    [{ kind: 'tool', toolName: 'visible', result: '结果已通过工具发送' }]
  )
  assert.equal(fixture.adapter.requests.length, 1)
  const checkpoint = terminalSnapshot(result)
  assert.notEqual(checkpoint, null)
  if (checkpoint === null) throw new TypeError('terminal snapshot is missing')
  assert.deepEqual({
    providerAttempts: checkpoint.counters.providerAttempts,
    toolAttempts: checkpoint.counters.toolAttempts,
    toolCalls: checkpoint.counters.toolCalls
  }, { providerAttempts: 1, toolAttempts: 1, toolCalls: 1 })
})

test('RunEngine counts actual scheduler attempts instead of inferring from the final tool result', async () => {
  const candidates: TraceCandidateV1[] = []
  const fixture = harness([
    modelTools([toolCall(0, 'call-retry', 'normalRead')]),
    modelText('重试后完成')
  ], {
    monotonicNow: sequenceClock(0, 1, 3, 8, 11, 20),
    toolMonotonicNow: sequenceClock(0, 2, 3, 7),
    onCommittedTraceCandidate: candidate => { candidates.push(candidate) }
  })
  fixture.tools.scriptedOutcomes.set('call-retry', [
    retryableFailure(),
    success('second attempt')
  ])

  const result = await fixture.engine.start(fixture.input)

  assert.equal(outputText(result), '重试后完成')
  const checkpoint = terminalSnapshot(result)
  assert.deepEqual(checkpoint === null ? null : {
    providerAttempts: checkpoint.counters.providerAttempts,
    modelTurns: checkpoint.counters.modelTurns,
    toolCalls: checkpoint.counters.toolCalls,
    toolAttempts: checkpoint.counters.toolAttempts,
    engineActiveDurationMs: checkpoint.counters.engineActiveDurationMs
  }, {
    providerAttempts: 2,
    modelTurns: 2,
    toolCalls: 1,
    toolAttempts: 2,
    engineActiveDurationMs: 20
  })
  assert.deepEqual(candidates[0]?.metricSummary.toolExecutions.map(row => ({
    outcome: row.outcome,
    count: row.count,
    durationCount: row.duration.count
  })), [
    { outcome: 'failed', count: 1, durationCount: 1 },
    { outcome: 'succeeded', count: 1, durationCount: 1 }
  ])
})

test('RunEngine preserves exact counters and cumulative engine time across approval pause and resume', async () => {
  const candidates: TraceCandidateV1[] = []
  const fixture = harness([
    modelTools([toolCall(0, 'call-approved', 'sideEffect')]),
    modelText('审批后完成')
  ], {
    monotonicNow: sequenceClock(0, 1, 2, 10, 20, 21, 23, 30),
    toolMonotonicNow: sequenceClock(0, 4),
    onCommittedTraceCandidate: candidate => { candidates.push(candidate) }
  })
  fixture.tools.approvalCalls.add('call-approved')

  const paused = await fixture.engine.start(fixture.input)
  assert.equal(paused.kind, 'paused')
  if (paused.kind !== 'paused') throw new TypeError('approval fixture did not pause')
  const displayed = await fixture.engine.displayApproval({
    runId: paused.runId,
    approvalId: paused.interruption.approvalId,
    messageId: 'approval-message-private-id',
    displayedAt: timestamp,
    ttlSeconds: 60
  })
  assert.notEqual(displayed, null)

  const result = await fixture.engine.decideApproval({
    runId: paused.runId,
    approvalId: paused.interruption.approvalId,
    kind: 'approved',
    decidedAt: timestamp,
    sessionAddress: fixture.input.sessionAddress,
    actor: Object.freeze({ userId: 'actor-1', role: 'bot_master' })
  })

  assert.equal(result?.kind, 'completed')
  assert.equal(result === null ? null : outputText(result), '审批后完成')
  const checkpoint = result === null ? null : terminalSnapshot(result)
  assert.deepEqual(checkpoint === null ? null : {
    providerAttempts: checkpoint.counters.providerAttempts,
    modelTurns: checkpoint.counters.modelTurns,
    toolCalls: checkpoint.counters.toolCalls,
    toolAttempts: checkpoint.counters.toolAttempts,
    approvalRequests: checkpoint.counters.approvalRequests,
    toolDenied: checkpoint.counters.toolDenied,
    engineActiveDurationMs: checkpoint.counters.engineActiveDurationMs
  }, {
    providerAttempts: 2,
    modelTurns: 2,
    toolCalls: 1,
    toolAttempts: 1,
    approvalRequests: 1,
    toolDenied: 0,
    engineActiveDurationMs: 20
  })
  assert.deepEqual(candidates[0]?.metricSummary.approvals, [
    { decision: 'approved', count: 1 },
    { decision: 'requested', count: 1 }
  ])
})

test('RunEngine engine duration is the invocation wall span, not parallel attempt durations summed', async () => {
  const fixture = harness([
    modelTools([
      toolCall(0, 'call-parallel-0', 'fastRead'),
      toolCall(1, 'call-parallel-1', 'slowRead')
    ]),
    modelText('并行完成')
  ], {
    monotonicNow: sequenceClock(0, 1, 2, 5, 6, 20),
    toolMonotonicNow: sequenceClock(0, 1, 100, 101)
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'completed')
  const checkpoint = terminalSnapshot(result)
  assert.equal(
    checkpoint?.counters.engineActiveDurationMs ?? null,
    20
  )
  assert.equal(
    checkpoint?.counters.toolAttempts ?? null,
    2
  )
})

test('RunEngine rejects a whole over-budget batch before preparing any capability and corrects once', async () => {
  const calls = Array.from({ length: 9 }, (_, index) => (
    toolCall(index, `call-${index}`, 'normalRead')
  ))
  const fixture = harness([modelTools(calls), modelText('预算说明')])

  const result = await fixture.engine.start(fixture.input)

  assert.equal(outputText(result), '预算说明')
  assert.equal(fixture.tools.preparations, 0)
  assert.equal(fixture.tools.executions, 0)
  assert.equal(fixture.adapter.requests[1]?.toolMode, 'disabled')
  const checkpoint = terminalSnapshot(result)
  assert.equal(checkpoint?.counters.toolCalls, 9)
  assert.equal(checkpoint?.counters.toolAttempts, 0)
})

test('RunEngine keeps provider retry, context recovery and correction counters separate', async () => {
  const retryable = new ModelProviderError({
    code: 'provider_unavailable', stage: 'model.response', retryable: true,
    userMessage: 'AI 服务繁忙，请稍后重试。', statusCode: 503
  })
  const retryCandidates: TraceCandidateV1[] = []
  const retry = harness([retryable, modelText('重试成功')], {
    onCommittedTraceCandidate: candidate => { retryCandidates.push(candidate) }
  })
  const dispatches: [number, boolean][] = []
  const retryResult = await retry.engine.start({
    ...retry.input,
    runtime: {
      ...retry.input.runtime,
      onContextDispatch: (_includesRaw, isRetry) => {
        dispatches.push([retry.adapter.requests.length, isRetry])
        throw new Error('diagnostics unavailable')
      }
    }
  })
  assert.deepEqual(dispatches, [[1, false], [2, true]])
  assert.equal(outputText(retryResult), '重试成功')
  const retried = terminalSnapshot(retryResult)
  assert.deepEqual({
    provider: retried?.counters.providerRetries,
    recovery: retried?.counters.recoveryAttempts,
    correction: retried?.counters.correctionTurns,
    providerAttempts: retried?.counters.providerAttempts ?? null,
    providerUsage: retried?.counters.providerTotalTokens ?? null
  }, {
    provider: 1,
    recovery: 0,
    correction: 0,
    providerAttempts: 2,
    providerUsage: 'unavailable'
  })
  assert.deepEqual(retried === null ? null : {
    modelTurns: retried.counters.modelTurns,
    providerRetries: retried.counters.providerRetries,
    recoveryAttempts: retried.counters.recoveryAttempts,
    correctionTurns: retried.counters.correctionTurns
  }, {
    modelTurns: 1,
    providerRetries: 1,
    recoveryAttempts: 0,
    correctionTurns: 0
  })
  assert.deepEqual(retryCandidates[0]?.metricSummary.providerRequests.map(row => ({
    outcome: row.outcome,
    attemptKind: row.attemptKind,
    count: row.count
  })), [
    { outcome: 'failed', attemptKind: 'primary', count: 1 },
    { outcome: 'succeeded', attemptKind: 'retry', count: 1 }
  ])

  const legacyContext = new ModelProviderError({
    code: 'provider_invalid_request', stage: 'model.response', retryable: false,
    userMessage: '请求格式不正确，请联系机器人主人。', statusCode: 400,
    providerCode: 'invalid_request_error',
    profileCode: 'deepseek_invalid_legacy_context'
  })
  let recoveries = 0
  const recoveredCandidates: TraceCandidateV1[] = []
  const recoveryJournal: RunContentJournalEvent[] = []
  const recovered = harness([
    legacyContext,
    modelTools([toolCall(0, 'recovered-tool', 'normalRead')]),
    retryable,
    modelText('恢复成功')
  ], {
    profile: deepSeekCompatibilityProfile as typeof standardOpenAIProfile,
    onCommittedTraceCandidate: candidate => { recoveredCandidates.push(candidate) },
    contentJournal: { record: event => { recoveryJournal.push(event) } },
    recoverContext: async () => {
      recoveries += 1
      return Object.freeze({
        messages: Object.freeze([{ role: 'user' as const, content: '精简后的请求' }]),
        estimatedInputTokens: 8
      })
    }
  })
  const recoveredResult = await recovered.engine.start(recovered.input)
  assert.equal(outputText(recoveredResult), '恢复成功')
  const checkpoint = terminalSnapshot(recoveredResult)
  assert.equal(recoveries, 1)
  assert.deepEqual({
    provider: checkpoint?.counters.providerRetries,
    recovery: checkpoint?.counters.recoveryAttempts,
    correction: checkpoint?.counters.correctionTurns
  }, { provider: 1, recovery: 1, correction: 0 })
  assert.deepEqual(checkpoint === null ? null : {
    providerAttempts: checkpoint.counters.providerAttempts,
    modelTurns: checkpoint.counters.modelTurns,
    providerRetries: checkpoint.counters.providerRetries,
    recoveryAttempts: checkpoint.counters.recoveryAttempts,
    correctionTurns: checkpoint.counters.correctionTurns
  }, {
    providerAttempts: 4,
    modelTurns: 2,
    providerRetries: 1,
    recoveryAttempts: 1,
    correctionTurns: 0
  })
  assert.deepEqual(recoveredCandidates[0]?.metricSummary.providerRequests.map(row => ({
    outcome: row.outcome,
    attemptKind: row.attemptKind,
    count: row.count
  })), [
    { outcome: 'failed', attemptKind: 'primary', count: 2 },
    { outcome: 'succeeded', attemptKind: 'recovery', count: 1 },
    { outcome: 'succeeded', attemptKind: 'retry', count: 1 }
  ])
  assert.deepEqual(recoveryJournal
    .filter(isProviderJournalEvent)
    .map(event => ({ type: event.type, ordinal: event.ordinal, kind: event.attemptKind })), [
    { type: 'provider.request', ordinal: 1, kind: 'primary' },
    { type: 'provider.failure', ordinal: 1, kind: 'primary' },
    { type: 'provider.request', ordinal: 2, kind: 'recovery' },
    { type: 'provider.response', ordinal: 2, kind: 'recovery' },
    { type: 'provider.request', ordinal: 3, kind: 'primary' },
    { type: 'provider.failure', ordinal: 3, kind: 'primary' },
    { type: 'provider.request', ordinal: 4, kind: 'retry' },
    { type: 'provider.response', ordinal: 4, kind: 'retry' }
  ])
})

test('RunEngine reuses one isolation metadata value across recovery, tool, retry and correction turns', async () => {
  const metadata = Object.freeze({
    cacheIsolationId: `gm_g_${'R'.repeat(43)}`
  })
  const legacyContext = new ModelProviderError({
    code: 'provider_invalid_request', stage: 'model.response', retryable: false,
    userMessage: '请求格式不正确，请联系机器人主人。', statusCode: 400,
    providerCode: 'invalid_request_error',
    profileCode: 'deepseek_invalid_legacy_context'
  })
  const retryable = new ModelProviderError({
    code: 'provider_unavailable', stage: 'model.response', retryable: true,
    userMessage: 'AI 服务繁忙，请稍后重试。', statusCode: 503
  })
  const recovered = harness([
    legacyContext,
    modelTools([toolCall(0, 'isolation-tool', 'normalRead')]),
    retryable,
    modelText('隔离任务完成')
  ], {
    profile: deepSeekCompatibilityProfile as typeof standardOpenAIProfile,
    providerRequestMetadata: metadata,
    recoverContext: async () => Object.freeze({
      messages: Object.freeze([{ role: 'user' as const, content: '精简后的请求' }]),
      estimatedInputTokens: 8
    })
  })
  assert.equal(outputText(await recovered.engine.start(recovered.input)), '隔离任务完成')
  assert.equal(recovered.adapter.requests.length, 4)
  assert.equal(recovered.adapter.requests.every(request => request.metadata === metadata), true)

  const corrected = harness([modelText(''), modelText('隔离纠错完成')], {
    providerRequestMetadata: metadata
  })
  assert.equal(outputText(await corrected.engine.start(corrected.input)), '隔离纠错完成')
  assert.equal(corrected.adapter.requests.length, 2)
  assert.equal(corrected.adapter.requests.every(request => request.metadata === metadata), true)
})

test('RunEngine process resume takes isolation metadata from the recovered binding only', async () => {
  const store = new RetryReservationCrashStore()
  const unavailable = new ModelProviderError({
    code: 'provider_unavailable', stage: 'model.response', retryable: true,
    userMessage: 'AI 服务繁忙，请稍后重试。', statusCode: 503
  })
  const beforeRestart = Object.freeze({
    cacheIsolationId: `gm_g_${'S'.repeat(43)}`
  })
  const crashed = harness([unavailable], {
    store,
    providerRequestMetadata: beforeRestart
  })

  await assert.rejects(crashed.engine.start(crashed.input), SimulatedProcessCrash)
  assert.strictEqual(crashed.adapter.requests[0]?.metadata, beforeRestart)
  const checkpoint = await store.load(crashed.input.runId)
  assert.notEqual(checkpoint, null)
  assert.doesNotMatch(
    JSON.stringify(checkpoint),
    /metadata|cacheIsolationId|gm_g_/u
  )
  store.restoreProcess()

  const afterRestart = Object.freeze({
    cacheIsolationId: beforeRestart.cacheIsolationId
  })
  const resumed = harness([modelText('恢复后完成')], {
    store,
    providerRequestMetadata: afterRestart
  })
  assert.equal(
    outputText(await resumed.engine.resume(crashed.input.runId, resumed.input.runtime)),
    '恢复后完成'
  )
  assert.strictEqual(resumed.adapter.requests[0]?.metadata, afterRestart)
  assert.notStrictEqual(afterRestart, beforeRestart)
})

test('RunEngine recalculates output capacity after legacy context recovery', async () => {
  const legacyContext = new ModelProviderError({
    code: 'provider_invalid_request', stage: 'model.response', retryable: false,
    userMessage: '请求格式不正确，请联系机器人主人。', statusCode: 400,
    providerCode: 'invalid_request_error',
    profileCode: 'deepseek_invalid_legacy_context'
  })
  const fixture = harness([legacyContext, modelText('恢复后完成')], {
    profile: deepSeekCompatibilityProfile as typeof standardOpenAIProfile,
    prepareContext: async () => Object.freeze({
      messages: Object.freeze([{ role: 'user' as const, content: '接近容量的旧上下文' }]),
      estimatedInputTokens: 27_647
    }),
    recoverContext: async () => Object.freeze({
      messages: Object.freeze([{ role: 'user' as const, content: '精简后的请求' }]),
      estimatedInputTokens: 8
    })
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(outputText(result), '恢复后完成')
  assert.deepEqual(fixture.adapter.requests.map(request => request.maxOutputTokens), [256, 256])
})

test('RunEngine persists recovered output capacity across a process restart', async () => {
  const legacyContext = new ModelProviderError({
    code: 'provider_invalid_request', stage: 'model.response', retryable: false,
    userMessage: '请求格式不正确，请联系机器人主人。', statusCode: 400,
    providerCode: 'invalid_request_error',
    profileCode: 'deepseek_invalid_legacy_context'
  })
  const store = new RecoveryCommitCrashStore()
  const runtimeOptions = {
    profile: deepSeekCompatibilityProfile as typeof standardOpenAIProfile,
    prepareContext: async () => Object.freeze({
      messages: Object.freeze([{ role: 'user' as const, content: '接近容量的旧上下文' }]),
      estimatedInputTokens: 27_647
    }),
    recoverContext: async () => Object.freeze({
      messages: Object.freeze([{ role: 'user' as const, content: '精简后的请求' }]),
      estimatedInputTokens: 8
    })
  }
  const crashed = harness([legacyContext], { ...runtimeOptions, store })

  await assert.rejects(crashed.engine.start(crashed.input), SimulatedProcessCrash)
  store.restoreProcess()

  const resumed = harness([modelText('重启后恢复完成')], { ...runtimeOptions, store })
  const result = await resumed.engine.resume('run-1', resumed.input.runtime)

  assert.equal(outputText(result), '重启后恢复完成')
  assert.equal(resumed.adapter.requests.length, 1)
  assert.equal(resumed.adapter.requests[0]?.maxOutputTokens, 256)
})

test('RunEngine preserves a pending retry attempt kind across process restart', async () => {
  const store = new RetryReservationCrashStore()
  const unavailable = new ModelProviderError({
    code: 'provider_unavailable', stage: 'model.response', retryable: true,
    userMessage: 'AI 服务繁忙，请稍后重试。', statusCode: 503
  })
  const crashed = harness([unavailable], { store })

  await assert.rejects(
    crashed.engine.start(crashed.input),
    SimulatedProcessCrash
  )
  store.restoreProcess()

  const candidates: TraceCandidateV1[] = []
  const journalEvents: RunContentJournalEvent[] = []
  const resumed = harness([modelText('重启后重试成功')], {
    store,
    contentJournal: { record: event => { journalEvents.push(event) } },
    onCommittedTraceCandidate: candidate => { candidates.push(candidate) }
  })
  const result = await resumed.engine.resume('run-1', resumed.input.runtime)

  assert.equal(outputText(result), '重启后重试成功')
  assert.deepEqual(candidates[0]?.metricSummary.providerRequests.map(row => ({
    outcome: row.outcome,
    attemptKind: row.attemptKind,
    count: row.count
  })), [
    { outcome: 'failed', attemptKind: 'primary', count: 1 },
    { outcome: 'succeeded', attemptKind: 'retry', count: 1 }
  ])
  assert.deepEqual(journalEvents
    .filter(event => event.type === 'provider.request' || event.type === 'provider.response')
    .map(event => ({
      type: event.type,
      runRef: event.runRef,
      requestRef: event.requestRef,
      ordinal: event.ordinal,
      attemptKind: event.attemptKind
    })), [
    {
      type: 'provider.request',
      runRef: resumed.input.runRef,
      requestRef: resumed.input.requestRef,
      ordinal: 2,
      attemptKind: 'retry'
    },
    {
      type: 'provider.response',
      runRef: resumed.input.runRef,
      requestRef: resumed.input.requestRef,
      ordinal: 2,
      attemptKind: 'retry'
    }
  ])
})

test('RunEngine atomically commits a known Provider failure with its retry reservation', async () => {
  const store = new KnownFailureActionCommitCrashStore()
  const unavailable = new ModelProviderError({
    code: 'provider_unavailable', stage: 'model.response', retryable: true,
    userMessage: 'AI 服务繁忙，请稍后重试。', statusCode: 503
  })
  let planCalls = 0
  const planModelTurn: NonNullable<HarnessOptions['planModelTurn']> = async checkpoint => {
    planCalls += 1
    return generationPlan(checkpoint, Object.freeze([
      Object.freeze({ role: 'user' as const, content: '完成原子重试任务' })
    ]))
  }
  const crashed = harness([unavailable], { store, planModelTurn })

  await assert.rejects(
    crashed.engine.start(crashed.input),
    SimulatedProcessCrash
  )
  const committed = await store.load(crashed.input.runId)
  assert.equal(store.crashed, true)
  assert.equal(committed?.schemaVersion, 6)
  if (committed?.schemaVersion !== 6) throw new TypeError('retry checkpoint is missing')
  assert.equal(committed.providerDispatch.state, 'idle')
  assert.equal(committed.budgetCounters.providerRetries, 1)
  assert.equal(committed.providerGeneration?.ambiguityRecoveryUsed, false)
  assert.notEqual(committed.providerGeneration?.requestHash, undefined)
  const firstRequest = JSON.stringify(crashed.adapter.requests[0])
  store.restoreProcess()

  const candidates: TraceCandidateV1[] = []
  const resumed = harness([modelText('原子重试完成')], {
    store,
    planModelTurn,
    onCommittedTraceCandidate: candidate => { candidates.push(candidate) }
  })
  const result = await resumed.engine.resume(crashed.input.runId, resumed.input.runtime)

  assert.equal(outputText(result), '原子重试完成')
  assert.equal(planCalls, 1)
  assert.equal(JSON.stringify(resumed.adapter.requests[0]), firstRequest)
  assert.equal(terminalSnapshot(result)?.counters.providerRetries, 1)
  assert.equal(store.crashed, true)
  assert.deepEqual(candidates[0]?.metricSummary.providerRequests.map(row => ({
    outcome: row.outcome,
    attemptKind: row.attemptKind,
    count: row.count
  })), [
    { outcome: 'failed', attemptKind: 'primary', count: 1 },
    { outcome: 'succeeded', attemptKind: 'retry', count: 1 }
  ])
})

test('RunEngine atomically commits a known Provider failure with its recovery plan', async () => {
  const store = new KnownFailureActionCommitCrashStore()
  const legacyContext = new ModelProviderError({
    code: 'provider_invalid_request', stage: 'model.response', retryable: false,
    userMessage: '请求格式不正确，请联系机器人主人。', statusCode: 400,
    providerCode: 'invalid_request_error',
    profileCode: 'deepseek_invalid_legacy_context'
  })
  const planningKinds: string[] = []
  const planModelTurn: NonNullable<HarnessOptions['planModelTurn']> = async (
    checkpoint,
    request
  ) => {
    planningKinds.push(request.kind)
    return generationPlan(checkpoint, Object.freeze([
      Object.freeze({
        role: 'user' as const,
        content: request.kind === 'context_recovery'
          ? '精简后的请求'
          : '这是一个需要在模型拒绝后压缩的很长原始上下文请求'
      })
    ]))
  }
  const runtimeOptions = {
    profile: deepSeekCompatibilityProfile as typeof standardOpenAIProfile,
    planModelTurn
  }
  const crashed = harness([legacyContext], { ...runtimeOptions, store })

  await assert.rejects(
    crashed.engine.start(crashed.input),
    SimulatedProcessCrash
  )
  const committed = await store.load(crashed.input.runId)
  assert.equal(store.crashed, true)
  assert.equal(committed?.schemaVersion, 6)
  if (committed?.schemaVersion !== 6) throw new TypeError('recovery checkpoint is missing')
  assert.equal(committed.providerDispatch.state, 'idle')
  assert.equal(committed.budgetCounters.recoveryAttempts, 1)
  assert.equal(committed.contextPlan?.generation, 2)
  assert.equal(committed.providerGeneration?.kind, 'context_recovery')
  assert.equal(committed.providerGeneration?.ambiguityRecoveryUsed, false)
  assert.deepEqual(committed.messages, [
    { role: 'user', content: '精简后的请求' }
  ])
  assert.notEqual(committed.providerGeneration?.requestHash, undefined)
  store.restoreProcess()

  const resumed = harness([modelText('原子恢复完成')], { ...runtimeOptions, store })
  const result = await resumed.engine.resume(crashed.input.runId, resumed.input.runtime)

  assert.equal(outputText(result), '原子恢复完成')
  assert.deepEqual(planningKinds, ['normal', 'context_recovery'])
  assert.deepEqual(resumed.adapter.requests[0]?.messages, [
    { role: 'user', content: '精简后的请求' }
  ])
  assert.equal(terminalSnapshot(result)?.counters.recoveryAttempts, 1)
})

test('RunEngine skips Provider journal attempts when a recovered ordinal is unavailable', async () => {
  const crashStore = new RetryReservationCrashStore()
  const unavailable = new ModelProviderError({
    code: 'provider_unavailable', stage: 'model.response', retryable: true,
    userMessage: 'AI 服务繁忙，请稍后重试。', statusCode: 503
  })
  const crashed = harness([unavailable], { store: crashStore })
  await assert.rejects(crashed.engine.start(crashed.input), SimulatedProcessCrash)
  const loaded = await crashStore.load('run-1')
  assert.equal(loaded?.schemaVersion, 6)
  if (loaded?.schemaVersion !== 6) throw new TypeError('recovered checkpoint is missing')

  const recovered = parseRunCheckpoint({
    ...loaded,
    observationCounters: {
      ...loaded.observationCounters,
      providerAttempts: 'unavailable'
    }
  })
  const store = new InMemoryRunStore()
  store.seedLoadedCheckpoint(recovered)
  const journalEvents: RunContentJournalEvent[] = []
  const resumed = harness([modelText('不可用序号仍可完成')], {
    store,
    contentJournal: { record: event => { journalEvents.push(event) } }
  })

  const result = await resumed.engine.resume('run-1', resumed.input.runtime)

  assert.equal(outputText(result), '不可用序号仍可完成')
  assert.equal(resumed.adapter.requests.length, 1)
  assert.deepEqual(journalEvents.filter(isProviderJournalEvent), [])
  assert.equal(journalEvents.filter(event => event.type === 'run.terminal_committed').length, 1)
})

test('RunEngine keeps a recovered run on its frozen legacy token budget', async () => {
  const currentBudget = createDefaultRunBudget({
    providerTimeoutMs: 120_000,
    outputTokens: 256
  })
  const fixture = harness([modelText('不应执行')])
  const checkpoint = createInitialRunCheckpoint({
    profileId: standardOpenAIProfile.id,
    profileVersion: standardOpenAIProfile.version,
    runId: fixture.input.runId,
    sessionId: fixture.input.sessionId,
    sessionAddress: fixture.input.sessionAddress,
    runRef: fixture.input.runRef,
    requestRef: fixture.input.requestRef,
    requestKind: fixture.input.requestKind,
    presentationRoute: fixture.input.presentationRoute,
    observationPolicy: fixture.input.observationPolicy,
    model: fixture.input.model,
    modelCapability: FIXTURE_MODEL_CAPABILITY,
    modelPrice: null,
    toolSnapshot: Object.freeze({
      id: fixture.input.runtime.snapshot.id,
      fingerprint: fixture.input.runtime.snapshot.fingerprint,
      manifest: fixture.input.runtime.snapshot.manifest
    }),
    budgetLimits: currentBudget.limits,
    modelLoopPolicy: Object.freeze({
      schemaVersion: 1, kind: 'legacy_fixed', maxModelTurns: 6, maxEstimatedTokens: 49_152
    }),
    toolWireSnapshot: null,
    budgetCounters: Object.freeze({
      ...currentBudget.initialCounters,
      estimatedTokens: 49_152
    }),
    deadlineAt: fixture.input.deadlineAt,
    createdAt: timestamp,
    event: createRunEvent({
      eventId: 'legacy-budget-created',
      runId: fixture.input.runId,
      sessionId: fixture.input.sessionId,
      sequence: 0,
      occurredAt: timestamp,
      type: 'run.created',
      payload: Object.freeze({})
    })
  })
  const store = new InMemoryRunStore()
  store.seedLoadedCheckpoint(checkpoint)
  const resumed = harness([modelText('不应执行')], { store })

  const result = await resumed.engine.resume('run-1', resumed.input.runtime)

  assert.equal(result.kind, 'failed')
  assert.equal(result.kind === 'failed' && result.error.code, 'run_budget_exceeded')
  assert.equal(resumed.adapter.requests.length, 0)
})

test('RunEngine clamps a recovered legacy run to its remaining token budget', async () => {
  const currentBudget = createDefaultRunBudget({
    providerTimeoutMs: 120_000,
    outputTokens: 256
  })
  const fixture = harness([modelText('旧运行仍可完成')], {
    prepareContext: async () => Object.freeze({
      messages: Object.freeze([{ role: 'user' as const, content: '旧运行请求' }]),
      estimatedInputTokens: 100
    })
  })
  const checkpoint = createInitialRunCheckpoint({
    profileId: standardOpenAIProfile.id,
    profileVersion: standardOpenAIProfile.version,
    runId: fixture.input.runId,
    sessionId: fixture.input.sessionId,
    sessionAddress: fixture.input.sessionAddress,
    runRef: fixture.input.runRef,
    requestRef: fixture.input.requestRef,
    requestKind: fixture.input.requestKind,
    presentationRoute: fixture.input.presentationRoute,
    observationPolicy: fixture.input.observationPolicy,
    model: fixture.input.model,
    modelCapability: FIXTURE_MODEL_CAPABILITY,
    modelPrice: null,
    toolSnapshot: Object.freeze({
      id: fixture.input.runtime.snapshot.id,
      fingerprint: fixture.input.runtime.snapshot.fingerprint,
      manifest: fixture.input.runtime.snapshot.manifest
    }),
    budgetLimits: currentBudget.limits,
    modelLoopPolicy: Object.freeze({
      schemaVersion: 1, kind: 'legacy_fixed', maxModelTurns: 6, maxEstimatedTokens: 49_152
    }),
    toolWireSnapshot: null,
    budgetCounters: Object.freeze({
      ...currentBudget.initialCounters,
      estimatedTokens: 49_000
    }),
    deadlineAt: fixture.input.deadlineAt,
    createdAt: timestamp,
    event: createRunEvent({
      eventId: 'legacy-partial-budget-created',
      runId: fixture.input.runId,
      sessionId: fixture.input.sessionId,
      sequence: 0,
      occurredAt: timestamp,
      type: 'run.created',
      payload: Object.freeze({})
    })
  })
  const store = new InMemoryRunStore()
  store.seedLoadedCheckpoint(checkpoint)
  const resumed = harness([modelText('旧运行仍可完成')], {
    store,
    prepareContext: fixture.input.runtime.prepareContext
  })

  const result = await resumed.engine.resume('run-1', resumed.input.runtime)

  assert.equal(outputText(result), '旧运行仍可完成')
  assert.equal(resumed.adapter.requests.length, 1)
  assert.equal(resumed.adapter.requests[0]?.maxOutputTokens, 52)
})

test('RunEngine enters the fourth Provider call for the production multi-stage token sequence', async () => {
  const currentBudget = createDefaultRunBudget({
    providerTimeoutMs: 120_000,
    outputTokens: 4_096
  })
  const fixture = harness([modelText('最终总结完成')], { maxOutputTokens: 4_096 })
  const created = createInitialRunCheckpoint({
    profileId: standardOpenAIProfile.id,
    profileVersion: standardOpenAIProfile.version,
    runId: fixture.input.runId,
    sessionId: fixture.input.sessionId,
    sessionAddress: fixture.input.sessionAddress,
    runRef: fixture.input.runRef,
    requestRef: fixture.input.requestRef,
    requestKind: fixture.input.requestKind,
    presentationRoute: fixture.input.presentationRoute,
    observationPolicy: fixture.input.observationPolicy,
    model: fixture.input.model,
    modelCapability: FIXTURE_MODEL_CAPABILITY,
    modelPrice: null,
    toolSnapshot: Object.freeze({
      id: fixture.input.runtime.snapshot.id,
      fingerprint: fixture.input.runtime.snapshot.fingerprint,
      manifest: fixture.input.runtime.snapshot.manifest
    }),
    toolWireSnapshot: createToolWireSnapshotV1(fixture.input.runtime.snapshot.modelTools),
    contextRuntimeMode: 'legacy_compatible',
    budgetLimits: currentBudget.limits,
    budgetCounters: currentBudget.initialCounters,
    deadlineAt: fixture.input.deadlineAt,
    createdAt: timestamp,
    event: createRunEvent({
      eventId: 'production-sequence-created',
      runId: fixture.input.runId,
      sessionId: fixture.input.sessionId,
      sequence: 0,
      occurredAt: timestamp,
      type: 'run.created',
      payload: Object.freeze({})
    })
  })
  const prepared = nextRunCheckpoint(created, 'preparing', {
    messages: Object.freeze([{ role: 'user' as const, content: '生成最终总结' }]),
    estimatedInputTokens: 7_660,
    budgetCounters: Object.freeze({
      ...currentBudget.initialCounters,
      modelTurns: 3,
      estimatedTokens: 42_192
    })
  }, [
    createRunEvent({
      eventId: 'production-sequence-started',
      runId: fixture.input.runId,
      sessionId: fixture.input.sessionId,
      sequence: 1,
      occurredAt: timestamp,
      type: 'run.started',
      payload: Object.freeze({})
    }),
    createRunEvent({
      eventId: 'production-sequence-prepared',
      runId: fixture.input.runId,
      sessionId: fixture.input.sessionId,
      sequence: 2,
      occurredAt: timestamp,
      type: 'context.prepared',
      payload: Object.freeze({ messageCount: 1, estimatedInputTokens: 7_660 })
    })
  ], timestamp)
  const store = new TerminalCaptureStore()
  store.seedLoadedCheckpoint(prepared)
  const resumed = harness([modelText('最终总结完成')], {
    store,
    maxOutputTokens: 4_096
  })

  const result = await resumed.engine.resume('run-1', resumed.input.runtime)

  assert.equal(outputText(result), '最终总结完成')
  assert.equal(resumed.adapter.requests.length, 1)
  assert.equal(resumed.adapter.requests[0]?.maxOutputTokens, 4_096)
  assert.equal(store.terminalCheckpoint?.budgetCounters.modelTurns, 4)
  assert.equal(store.terminalCheckpoint?.budgetCounters.estimatedTokens, 53_948)
})

test('RunEngine rejects a normal turn with no context output capacity before Provider', async () => {
  let estimatedInputTokens = 0
  const fixture = harness([modelText('不应执行')], {
    prepareContext: async () => Object.freeze({
      messages: Object.freeze([{ role: 'user' as const, content: '超长请求' }]),
      estimatedInputTokens
    })
  })
  estimatedInputTokens = 32_768 - 1_024 -
    createToolWireSnapshotV1(fixture.input.runtime.snapshot.modelTools).estimatedTokens

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(result.kind === 'failed' && result.error.code, 'context_budget_exceeded')
  assert.equal(fixture.adapter.requests.length, 0)
  assert.equal(fixture.events.includes('model.started'), false)
  assert.equal(terminalSnapshot(result)?.counters.modelTurns, 0)
})

test('RunEngine rejects tool description drift with an unchanged legacy manifest fingerprint', async () => {
  const store = new InMemoryRunStore()
  const fixture = harness([modelText('不应执行')], { store })
  const original = fixture.input.runtime.snapshot
  const changed = Object.freeze({
    ...original,
    modelTools: Object.freeze(original.modelTools.map((tool, index) => index === 0
      ? Object.freeze({
          ...tool,
          function: Object.freeze({
            ...tool.function,
            description: `${tool.function.description} changed`
          })
        })
      : tool))
  })
  assert.equal(changed.fingerprint, original.fingerprint)
  const created = createInitialRunCheckpoint({
    profileId: standardOpenAIProfile.id,
    profileVersion: standardOpenAIProfile.version,
    runId: fixture.input.runId,
    sessionId: fixture.input.sessionId,
    sessionAddress: fixture.input.sessionAddress,
    runRef: fixture.input.runRef,
    requestRef: fixture.input.requestRef,
    requestKind: fixture.input.requestKind,
    presentationRoute: fixture.input.presentationRoute,
    observationPolicy: fixture.input.observationPolicy,
    model: fixture.input.model,
    modelCapability: FIXTURE_MODEL_CAPABILITY,
    modelPrice: null,
    toolSnapshot: Object.freeze({
      id: original.id,
      fingerprint: original.fingerprint,
      manifest: original.manifest
    }),
    toolWireSnapshot: createToolWireSnapshotV1(original.modelTools),
    budgetLimits: createDefaultRunBudget({
      providerTimeoutMs: 120_000,
      outputTokens: 256
    }).limits,
    budgetCounters: createDefaultRunBudget({
      providerTimeoutMs: 120_000,
      outputTokens: 256
    }).initialCounters,
    deadlineAt: fixture.input.deadlineAt,
    createdAt: timestamp,
    event: createRunEvent({
      eventId: 'tool-wire-drift-created',
      runId: fixture.input.runId,
      sessionId: fixture.input.sessionId,
      sequence: 0,
      occurredAt: timestamp,
      type: 'run.created',
      payload: Object.freeze({})
    })
  })
  store.seedLoadedCheckpoint(created)

  const result = await fixture.engine.resume(fixture.input.runId, Object.freeze({
    ...fixture.input.runtime,
    snapshot: changed
  }))

  assert.equal(result.kind, 'failed')
  assert.equal(result.kind === 'failed' && result.error.code, 'checkpoint_invalid')
  assert.equal(fixture.adapter.requests.length, 0)
  assert.equal(fixture.tools.preparations, 0)
  assert.equal(fixture.tools.executions, 0)
  assert.equal(terminalSnapshot(result)?.counters.modelTurns, 0)
})

test('RunEngine only reserves tool schema capacity for normal turns', async () => {
  let estimatedInputTokens = 0
  const fixture = harness([modelText(''), modelText('纠错完成')], {
    prepareContext: async () => Object.freeze({
      messages: Object.freeze([{ role: 'user' as const, content: '接近容量的请求' }]),
      estimatedInputTokens
    })
  })
  estimatedInputTokens = 32_768 - 1_024 -
    createToolWireSnapshotV1(fixture.input.runtime.snapshot.modelTools).estimatedTokens - 1

  const result = await fixture.engine.start(fixture.input)

  assert.equal(outputText(result), '纠错完成')
  assert.deepEqual(fixture.adapter.requests.map(request => ({
    toolMode: request.toolMode,
    maxOutputTokens: request.maxOutputTokens
  })), [
    { toolMode: 'auto', maxOutputTokens: 1 },
    { toolMode: 'disabled', maxOutputTokens: 256 }
  ])
})

test('RunEngine persists completed tool evidence when the next model turn has no capacity', async () => {
  const store = new TerminalCaptureStore()
  let estimatedInputTokens = 0
  const fixture = harness([
    modelTools([toolCall(0, 'capacity-tool-1', 'normalRead')])
  ], {
    store,
    prepareContext: async () => Object.freeze({
      messages: Object.freeze([{ role: 'user' as const, content: '接近容量的工具请求' }]),
      estimatedInputTokens
    })
  })
  estimatedInputTokens = 32_768 - 1_024 -
    createToolWireSnapshotV1(fixture.input.runtime.snapshot.modelTools).estimatedTokens - 1

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(result.kind === 'failed' && result.error.code, 'context_budget_exceeded')
  assert.equal(fixture.adapter.requests.length, 1)
  assert.equal(fixture.tools.executions, 1)
  assert.equal(fixture.events.includes('tool.attempted'), true)
  assert.equal(fixture.events.includes('tool.completed'), true)
  assert.equal(terminalSnapshot(result)?.counters.toolAttempts, 1)
  const terminal = store.terminalCheckpoint
  const completedCall = terminal?.toolLedgers.at(-1)?.calls[0]
  assert.equal(terminal?.status, 'failed')
  assert.equal(completedCall?.status, 'succeeded')
  assert.deepEqual(completedCall?.result, success('capacity-tool-1'))
  const toolMessage = terminal?.messages.find(message => (
    message.role === 'tool' && message.toolCallId === 'capacity-tool-1'
  ))
  assert.equal(toolMessage?.role, 'tool')
  assert.match(toolMessage?.content ?? '', /capacity-tool-1/)
})

test('RunEngine keeps a stable DeepSeek cache prefix across tool turns', async () => {
  const fixture = harness([
    deepSeekModelTools(
      [toolCall(0, 'cache-call-1', 'normalRead', '第一阶段')],
      '第一阶段推理'
    ),
    deepSeekModelTools(
      [toolCall(0, 'cache-call-2', 'normalRead', '第二阶段')],
      '第二阶段推理'
    ),
    modelText('多阶段任务完成')
  ], {
    profile: deepSeekCompatibilityProfile as typeof standardOpenAIProfile
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(outputText(result), '多阶段任务完成')
  assert.equal(fixture.adapter.requests.length, 3)
  for (let index = 1; index < fixture.adapter.requests.length; index += 1) {
    const previous = fixture.adapter.requests[index - 1]
    const current = fixture.adapter.requests[index]
    assert.deepEqual(
      current?.messages.slice(0, previous?.messages.length),
      previous?.messages
    )
  }
  assert.equal(fixture.tools.executions, 2)
  assert.deepEqual(fixture.tools.startedCalls, ['cache-call-1', 'cache-call-2'])
})

test('RunEngine plans one frozen generation for each completed tool loop', async () => {
  let planCalls = 0
  const fixture = harness([
    modelTools([toolCall(0, 'planned-call-1', 'normalRead', '第一阶段')]),
    modelTools([toolCall(0, 'planned-call-2', 'normalRead', '第二阶段')]),
    modelText('逐轮规划完成')
  ], {
    planModelTurn: async checkpoint => {
      planCalls += 1
      const messages = checkpoint.contextPlan === null
        ? Object.freeze([Object.freeze({ role: 'user' as const, content: '完成两阶段任务' })])
        : Object.freeze([...checkpoint.messages, ...checkpoint.pendingContextMessages])
      return generationPlan(checkpoint, messages)
    }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'completed', JSON.stringify(result))
  assert.equal(outputText(result), '逐轮规划完成')
  assert.equal(planCalls, 3)
  assert.equal(fixture.adapter.requests.length, 3)
  for (let index = 1; index < fixture.adapter.requests.length; index += 1) {
    const previous = fixture.adapter.requests[index - 1]
    const current = fixture.adapter.requests[index]
    assert.deepEqual(current?.messages.slice(0, previous?.messages.length), previous?.messages)
  }
  assert.deepEqual(fixture.tools.startedCalls, ['planned-call-1', 'planned-call-2'])
})

test('RunEngine rejects skipped, detached and wrong-wire context generations before Provider wire', async () => {
  for (const fault of ['generation', 'previous_hash', 'wire'] as const) {
    const fixture = harness([modelText('must not be sent')], {
      planModelTurn: async checkpoint => {
        const actualMessages = Object.freeze([
          Object.freeze({ role: 'user' as const, content: '甲' })
        ])
        const plannedMessages = fault === 'wire'
          ? Object.freeze([Object.freeze({ role: 'user' as const, content: '乙' })])
          : actualMessages
        const base = generationPlan(checkpoint, plannedMessages)
        const { schemaVersion: _schemaVersion, planHash: _planHash, ...draft } = base.plan
        const plan = createContextPlanV1(Object.freeze({
          ...draft,
          ...(fault === 'generation' ? { generation: base.plan.generation + 1 } : {}),
          ...(fault === 'previous_hash' ? { previousPlanHash: 'f'.repeat(64) } : {})
        }))
        return Object.freeze({
          ...base,
          plan,
          messages: actualMessages,
          estimatedInputTokens: estimateModelMessagesTokens(actualMessages)
        })
      }
    })

    const result = await fixture.engine.start(fixture.input)

    assert.equal(result.kind, 'failed', fault)
    assert.equal(fixture.adapter.requests.length, 0, fault)
  }
})

test('RunEngine retries one generation with byte-stable request identity without replanning', async () => {
  let planCalls = 0
  const unavailable = new ModelProviderError({
    code: 'provider_unavailable', stage: 'model.response', retryable: true,
    userMessage: 'AI 服务繁忙，请稍后重试。', statusCode: 503
  })
  const fixture = harness([unavailable, modelText('重试成功')], {
    planModelTurn: async checkpoint => {
      planCalls += 1
      return generationPlan(checkpoint, Object.freeze([
        Object.freeze({ role: 'user' as const, content: '保持请求不变' })
      ]))
    }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(outputText(result), '重试成功')
  assert.equal(planCalls, 1)
  assert.equal(fixture.adapter.requests.length, 2)
  assert.deepEqual(fixture.adapter.requests[1], fixture.adapter.requests[0])
})

test('RunEngine creates one explicit prefix-reset generation for optional-context recovery', async () => {
  const legacyContext = new ModelProviderError({
    code: 'provider_invalid_request', stage: 'model.response', retryable: false,
    userMessage: '请求格式不正确，请联系机器人主人。', statusCode: 400,
    providerCode: 'invalid_request_error',
    profileCode: 'deepseek_invalid_legacy_context'
  })
  const planningKinds: string[] = []
  const store = new TerminalCaptureStore()
  const fixture = harness([legacyContext, modelText('精简后成功')], {
    store,
    profile: deepSeekCompatibilityProfile as typeof standardOpenAIProfile,
    planModelTurn: async (checkpoint, request) => {
      planningKinds.push(`${request.kind}:${request.transition}`)
      const messages = request.kind === 'context_recovery'
        ? Object.freeze([Object.freeze({ role: 'user' as const, content: '必要请求' })])
        : Object.freeze([
            Object.freeze({ role: 'user' as const, content: '可选历史' }),
            Object.freeze({ role: 'user' as const, content: '必要请求' })
          ])
      return generationPlan(checkpoint, messages)
    }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(outputText(result), '精简后成功')
  assert.deepEqual(planningKinds, [
    'normal:normal',
    'context_recovery:recovery_prefix_reset'
  ])
  assert.equal(fixture.adapter.requests.length, 2)
  assert.equal(fixture.adapter.requests[0]?.messages.length, 2)
  assert.equal(fixture.adapter.requests[1]?.messages.length, 1)
  assert.equal(store.terminalCheckpoint?.providerGeneration?.kind, 'context_recovery')
})

test('RunEngine rejects a detached recovery generation before a second Provider request', async () => {
  const legacyContext = new ModelProviderError({
    code: 'provider_invalid_request', stage: 'model.response', retryable: false,
    userMessage: '请求格式不正确，请联系机器人主人。', statusCode: 400,
    providerCode: 'invalid_request_error',
    profileCode: 'deepseek_invalid_legacy_context'
  })
  for (const fault of ['generation', 'previous_hash'] as const) {
    const fixture = harness([legacyContext, modelText('must not be sent')], {
      profile: deepSeekCompatibilityProfile as typeof standardOpenAIProfile,
      planModelTurn: async (checkpoint, request) => {
        const messages = request.kind === 'context_recovery'
          ? Object.freeze([Object.freeze({ role: 'user' as const, content: '必要请求' })])
          : Object.freeze([
              Object.freeze({ role: 'user' as const, content: '可选历史' }),
              Object.freeze({ role: 'user' as const, content: '必要请求' })
            ])
        const base = generationPlan(checkpoint, messages)
        if (request.kind !== 'context_recovery') return base
        const { schemaVersion: _schemaVersion, planHash: _planHash, ...draft } = base.plan
        return Object.freeze({
          ...base,
          plan: createContextPlanV1(Object.freeze({
            ...draft,
            ...(fault === 'generation' ? { generation: base.plan.generation + 1 } : {}),
            ...(fault === 'previous_hash' ? { previousPlanHash: 'f'.repeat(64) } : {})
          }))
        })
      }
    })

    const result = await fixture.engine.start(fixture.input)

    assert.equal(result.kind, 'failed', fault)
    assert.equal(fixture.adapter.requests.length, 1, fault)
  }
})

test('RunEngine plans correction as a separate tool-disabled generation', async () => {
  const planningKinds: string[] = []
  const fixture = harness([modelText(''), modelText('纠正后的答复')], {
    planModelTurn: async (checkpoint, request) => {
      planningKinds.push(request.kind)
      const messages = request.kind === 'correction'
        ? Object.freeze([
            ...checkpoint.messages,
            Object.freeze({ role: 'user' as const, content: '请给出非空最终答复。' })
          ])
        : Object.freeze([Object.freeze({ role: 'user' as const, content: '请回答' })])
      return generationPlan(checkpoint, messages)
    }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(outputText(result), '纠正后的答复')
  assert.deepEqual(planningKinds, ['normal', 'correction'])
  assert.deepEqual(fixture.adapter.requests.map(request => request.toolMode), [
    'auto', 'disabled'
  ])
})

test('RunEngine rejects a correction generation that rewrites its committed prefix', async () => {
  const fixture = harness([modelText(''), modelText('must not be sent')], {
    planModelTurn: async (checkpoint, request) => {
      const messages = request.kind === 'correction'
        ? Object.freeze([
            Object.freeze({ role: 'user' as const, content: '被改写的旧前缀' }),
            Object.freeze({ role: 'user' as const, content: '请给出最终答复。' })
          ])
        : Object.freeze([Object.freeze({ role: 'user' as const, content: '原始前缀' })])
      return generationPlan(checkpoint, messages)
    }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(fixture.adapter.requests.length, 1)
})

test('RunEngine rejects a correction generation that replaces committed artifact refs', async () => {
  const originalRef = `artifact:${'a'.repeat(64)}`
  const replacementRef = `artifact:${'b'.repeat(64)}`
  const fixture = harness([modelText(''), modelText('must not be sent')], {
    planModelTurn: async (checkpoint, request) => {
      const messages = request.kind === 'correction'
        ? Object.freeze([
            ...checkpoint.messages,
            Object.freeze({ role: 'user' as const, content: '请给出最终答复。' })
          ])
        : Object.freeze([Object.freeze({ role: 'user' as const, content: '原始前缀' })])
      return generationPlanWithArtifact(
        checkpoint,
        messages,
        request.kind === 'correction' ? replacementRef : originalRef
      )
    }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(fixture.adapter.requests.length, 1)
})

test('RunEngine resumes a committed correction plan without replanning after a crash', async () => {
  const store = new CorrectionPlanCommitCrashStore()
  let planCalls = 0
  const planModelTurn: NonNullable<HarnessOptions['planModelTurn']> = async (
    checkpoint,
    request
  ) => {
    planCalls += 1
    const messages = request.kind === 'correction'
      ? Object.freeze([
          ...checkpoint.messages,
          Object.freeze({ role: 'user' as const, content: '请给出非空最终答复。' })
        ])
      : Object.freeze([Object.freeze({ role: 'user' as const, content: '请回答' })])
    return generationPlan(checkpoint, messages)
  }
  const crashed = harness([modelText('')], { store, planModelTurn })

  await assert.rejects(crashed.engine.start(crashed.input), SimulatedProcessCrash)
  const checkpoint = await store.load(crashed.input.runId)
  assert.equal(checkpoint?.schemaVersion, 6)
  assert.equal(checkpoint?.status, 'calling_model')
  assert.equal(checkpoint?.modelTurn, null)
  assert.equal(checkpoint?.providerGeneration, null)
  assert.equal(checkpoint?.contextPlan?.generation, 2)

  store.restoreProcess()
  const resumed = harness([modelText('纠正后的答复')], { store, planModelTurn })
  const result = await resumed.engine.resume(crashed.input.runId, resumed.input.runtime)

  assert.equal(outputText(result), '纠正后的答复')
  assert.equal(planCalls, 2)
  assert.equal(resumed.adapter.requests.length, 1)
  assert.equal(resumed.adapter.requests[0]?.toolMode, 'disabled')
})

test('RunEngine restart correction atomically clears rebased artifact refs', async () => {
  const artifactRef = `artifact:${'a'.repeat(64)}`
  const store = new PreCorrectionPlanCrashStore()
  const initialPlanner: NonNullable<HarnessOptions['planModelTurn']> = async checkpoint => (
    generationPlanWithArtifact(
      checkpoint,
      Object.freeze([Object.freeze({ role: 'user' as const, content: '请回答' })]),
      artifactRef
    )
  )
  const crashed = harness([modelText('')], { store, planModelTurn: initialPlanner })

  await assert.rejects(crashed.engine.start(crashed.input), SimulatedProcessCrash)
  const checkpoint = await store.load(crashed.input.runId)
  assert.equal(checkpoint?.schemaVersion, 6)
  if (checkpoint?.schemaVersion !== 6) throw new TypeError('correction checkpoint is missing')
  assert.equal(checkpoint.status, 'calling_model')
  assert.equal(checkpoint.modelTurn, null)
  assert.notEqual(checkpoint.providerGeneration, null)
  assert.equal(checkpoint.forceCorrection, true)
  assert.deepEqual(checkpoint.contextArtifactRefs, [artifactRef])

  store.restoreProcess()
  let correctionPlans = 0
  const restartedPlanner: NonNullable<HarnessOptions['planModelTurn']> = async (
    current,
    request
  ) => {
    assert.equal(request.kind, 'correction')
    correctionPlans += 1
    return generationPlan(current, Object.freeze([
      ...current.messages,
      ...current.pendingContextMessages,
      Object.freeze({ role: 'user' as const, content: '请给出非空最终答复。' })
    ]))
  }
  const resumed = harness([modelText('纠正后的答复')], {
    store,
    planModelTurn: restartedPlanner
  })

  const result = await resumed.engine.resume(crashed.input.runId, resumed.input.runtime)

  assert.equal(outputText(result), '纠正后的答复')
  assert.equal(correctionPlans, 1)
  assert.equal(resumed.adapter.requests.length, 1)
  assert.equal(resumed.adapter.requests[0]?.toolMode, 'disabled')
  assert.equal(store.correctionRefsCleared, true)
})

test('RunEngine preserves recovery then retry attempt kinds across process restart', async () => {
  const store = new RetryReservationCrashStore()
  const legacyContext = new ModelProviderError({
    code: 'provider_invalid_request', stage: 'model.response', retryable: false,
    userMessage: '请求格式不正确，请联系机器人主人。', statusCode: 400,
    providerCode: 'invalid_request_error',
    profileCode: 'deepseek_invalid_legacy_context'
  })
  const unavailable = new ModelProviderError({
    code: 'provider_unavailable', stage: 'model.response', retryable: true,
    userMessage: 'AI 服务繁忙，请稍后重试。', statusCode: 503
  })
  const runtimeOptions = {
    profile: deepSeekCompatibilityProfile as typeof standardOpenAIProfile,
    recoverContext: async () => Object.freeze({
      messages: Object.freeze([{ role: 'user' as const, content: '精简后的请求' }]),
      estimatedInputTokens: 8
    })
  }
  const crashed = harness([legacyContext, unavailable], {
    ...runtimeOptions,
    store
  })

  await assert.rejects(
    crashed.engine.start(crashed.input),
    SimulatedProcessCrash
  )
  store.restoreProcess()

  const candidates: TraceCandidateV1[] = []
  const resumed = harness([modelText('重启后恢复重试成功')], {
    ...runtimeOptions,
    store,
    onCommittedTraceCandidate: candidate => { candidates.push(candidate) }
  })
  const result = await resumed.engine.resume('run-1', resumed.input.runtime)

  assert.equal(outputText(result), '重启后恢复重试成功')
  assert.deepEqual(candidates[0]?.metricSummary.providerRequests.map(row => ({
    outcome: row.outcome,
    attemptKind: row.attemptKind,
    count: row.count
  })), [
    { outcome: 'failed', attemptKind: 'primary', count: 1 },
    { outcome: 'failed', attemptKind: 'recovery', count: 1 },
    { outcome: 'succeeded', attemptKind: 'retry', count: 1 }
  ])
})

test('RunEngine preserves the allowed retry count and the final provider error after exhaustion', async () => {
  const unavailable = (): ModelProviderError => new ModelProviderError({
    code: 'provider_unavailable', stage: 'model.response', retryable: true,
    userMessage: 'AI 服务繁忙，请稍后重试。', statusCode: 503
  })
  const fixture = harness([unavailable(), unavailable()], {
    monotonicNow: sequenceClock(0, 1, 3, 5, 8, 10)
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(result.kind === 'failed' && result.error.code, 'provider_unavailable')
  assert.equal(fixture.adapter.requests.length, 2)
  const checkpoint = terminalSnapshot(result)
  assert.equal(checkpoint?.counters.providerRetries, 1)
  assert.deepEqual(checkpoint === null ? null : {
    providerAttempts: checkpoint.counters.providerAttempts,
    modelTurns: checkpoint.counters.modelTurns,
    providerRetries: checkpoint.counters.providerRetries,
    providerInputTokens: checkpoint.counters.providerInputTokens,
    providerOutputTokens: checkpoint.counters.providerOutputTokens,
    providerTotalTokens: checkpoint.counters.providerTotalTokens,
    providerActiveDurationMs: checkpoint.counters.providerActiveDurationMs,
    engineActiveDurationMs: checkpoint.counters.engineActiveDurationMs
  }, {
    providerAttempts: 2,
    modelTurns: 0,
    providerRetries: 1,
    providerInputTokens: 'unavailable',
    providerOutputTokens: 'unavailable',
    providerTotalTokens: 'unavailable',
    providerActiveDurationMs: 5,
    engineActiveDurationMs: 10
  })
})

test('RunEngine never applies legacy context recovery after a tool has been prepared', async () => {
  const legacyContext = new ModelProviderError({
    code: 'provider_invalid_request', stage: 'model.response', retryable: false,
    userMessage: '请求格式不正确，请联系机器人主人。', statusCode: 400,
    providerCode: 'invalid_request_error',
    profileCode: 'deepseek_invalid_legacy_context'
  })
  let recoveries = 0
  const fixture = harness([
    modelTools([toolCall(0, 'call-0', 'normalRead')]),
    legacyContext
  ], {
    profile: deepSeekCompatibilityProfile as typeof standardOpenAIProfile,
    recoverContext: async () => {
      recoveries += 1
      return Object.freeze({ messages: Object.freeze([]), estimatedInputTokens: 0 })
    }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(result.kind === 'failed' && result.error.code, 'provider_invalid_request')
  assert.equal(recoveries, 0)
  assert.equal(terminalSnapshot(result)?.counters.recoveryAttempts, 0)
})

test('RunEngine cancels an expired deadline before any Provider call', async () => {
  const fixture = harness([modelText('不应执行')], {
    now: () => new Date('2026-07-14T00:04:00.000Z')
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'cancelled')
  assert.equal(result.runId, 'run-1')
  assert.equal(result.runRef, '1'.repeat(32))
  assert.equal(result.kind === 'cancelled' ? result.reason : null, 'deadline_exceeded')
  assert.equal(terminalSnapshot(result)?.status, 'cancelled')
  assert.equal(fixture.adapter.requests.length, 0)
})

test('RunEngine aborts the run signal when a fatal preparation error wins', async () => {
  let runSignal: AbortSignal | undefined
  const fixture = harness([], {
    prepareContext: async signal => {
      runSignal = signal
      throw new Error('fatal context fixture')
    }
  })

  const result = await fixture.engine.start(fixture.input)

  assert.equal(result.kind, 'failed')
  assert.equal(runSignal?.aborted, true)
  assert.equal(runSignal?.reason, 'fatal_error')
  assert.equal(fixture.adapter.requests.length, 0)
})

test('RunEngine cancellation wins over a late Provider result and suppresses terminal callbacks', async () => {
  const pendingTurn = deferred<ModelTurn>()
  const started = deferred<void>()
  const journalEvents: RunContentJournalEvent[] = []
  const fixture = harness([
    async () => {
      started.resolve()
      return await pendingTurn.promise
    }
  ], {
    contentJournal: { record: event => { journalEvents.push(event) } }
  })
  const running = fixture.engine.start(fixture.input)
  await started.promise

  const cancelled = await fixture.engine.cancel('run-1', 'user_cancelled')
  const result = await running
  assert.equal(cancelled.kind, 'cancelled')
  assert.equal(result.kind, 'cancelled')
  assert.equal(result.kind === 'cancelled' ? result.reason : null, 'user_cancelled')
  assert.equal(result.runRef, '1'.repeat(32))
  assert.equal(result.kind === 'cancelled' ? result.terminal : undefined, null)
  assert.notEqual(terminalSnapshot(cancelled), null)

  pendingTurn.resolve(modelText('迟到结果'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await fixture.store.load('run-1'), null)
  const checkpoint = terminalSnapshot(cancelled)
  assert.deepEqual(checkpoint === null ? null : {
    providerAttempts: checkpoint.counters.providerAttempts,
    providerRetries: checkpoint.counters.providerRetries,
    recoveryAttempts: checkpoint.counters.recoveryAttempts,
    correctionTurns: checkpoint.counters.correctionTurns,
    providerInputTokens: checkpoint.counters.providerInputTokens,
    providerOutputTokens: checkpoint.counters.providerOutputTokens,
    providerTotalTokens: checkpoint.counters.providerTotalTokens,
    providerActiveDurationMs: checkpoint.counters.providerActiveDurationMs,
    modelTurns: checkpoint.counters.modelTurns,
    toolAttempts: checkpoint.counters.toolAttempts,
    engineActiveDurationMs: checkpoint.counters.engineActiveDurationMs
  }, {
    providerAttempts: 'unavailable',
    providerRetries: 'unavailable',
    recoveryAttempts: 'unavailable',
    correctionTurns: 'unavailable',
    providerInputTokens: 'unavailable',
    providerOutputTokens: 'unavailable',
    providerTotalTokens: 'unavailable',
    providerActiveDurationMs: 'unavailable',
    modelTurns: 'unavailable',
    toolAttempts: 'unavailable',
    engineActiveDurationMs: 'unavailable'
  })
  assert.equal(fixture.events.includes('run.completed'), false)
  assert.equal(fixture.events.filter(type => type === 'run.cancelled').length, 1)
  const failure = journalEvents.find(event => event.type === 'provider.failure')
  assert.equal(failure?.type === 'provider.failure' ? failure.error.code : null, 'cancelled')
})

test('RunEngine marks an in-flight side effect indeterminate when cancellation wins', async () => {
  const toolResult = deferred<ToolResult>()
  const started = deferred<void>()
  const fixture = harness([
    modelTools([toolCall(0, 'call-side-effect', 'sideEffect')])
  ])
  fixture.tools.deferredOutcomes.set('call-side-effect', toolResult)
  fixture.tools.onStarted = () => started.resolve()
  const running = fixture.engine.start(fixture.input)
  await started.promise

  const cancelled = await fixture.engine.cancel('run-1', 'user_cancelled')
  const result = await running
  assert.equal(result.kind, 'cancelled')
  const checkpoint = terminalSnapshot(cancelled)
  assert.deepEqual(checkpoint === null ? null : {
    toolAttempts: checkpoint.counters.toolAttempts,
    toolIndeterminate: checkpoint.counters.toolIndeterminate,
    modelTurns: checkpoint.counters.modelTurns,
    engineActiveDurationMs: checkpoint.counters.engineActiveDurationMs
  }, {
    toolAttempts: 'unavailable',
    toolIndeterminate: 1,
    modelTurns: 'unavailable',
    engineActiveDurationMs: 'unavailable'
  })

  toolResult.resolve(success('迟到副作用'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await fixture.store.load('run-1'), null)
})

test('RunEngine does not call an unstarted side effect indeterminate on cancellation', async () => {
  const contextEntered = deferred<void>()
  const freshContext = deferred<ToolExecutionContext>()
  const fixture = harness([
    modelTools([toolCall(0, 'call-side-effect', 'sideEffect')])
  ], {
    contextFor: async () => {
      contextEntered.resolve()
      return await freshContext.promise
    }
  })
  const running = fixture.engine.start(fixture.input)
  await contextEntered.promise

  const cancelled = await fixture.engine.cancel('run-1', 'user_cancelled')
  const result = await running

  assert.equal(result.kind, 'cancelled')
  assert.equal(fixture.tools.executions, 0)
  const cancelledCheckpoint = terminalSnapshot(cancelled)
  assert.equal(
    cancelledCheckpoint?.counters.toolAttempts ?? null,
    'unavailable'
  )
  freshContext.resolve(execution())
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fixture.tools.executions, 0)
})


test('provider boundary denial does not dispatch or reset consumed run budget', async () => {
  const h = harness([modelText('should never run')], { checkBoundary: async () => {
    throw new AgentError({ code: 'authorization_changed', stage: 'test.authority', retryable: false, userMessage: '权限变化' })
  } })
  const result = await h.engine.start(h.input)
  assert.equal(result.kind, 'failed')
  if (result.kind === 'failed') assert.equal(result.error.code, 'authorization_changed')
  assert.equal(h.adapter.requests.length, 0)
})

test('response authority denial preserves provider usage and blocks derived tool execution', async () => {
  const h = harness([modelTools([toolCall(0, 'fresh-denied', 'sideEffect')])], { checkBoundary: async boundary => {
    if (boundary === 'response') throw new AgentError({ code: 'authorization_changed', stage: 'test.authority', retryable: false, userMessage: '权限变化' })
  } })
  const result = await h.engine.start(h.input)
  assert.equal(result.kind, 'failed')
  if (result.kind === 'failed') {
    assert.equal(result.error.code, 'authorization_changed')
    assert.equal(result.terminal?.snapshot.counters.providerAttempts, 1)
  }
  assert.deepEqual(h.tools.startedCalls, [])
  assert.equal(h.adapter.requests.length, 1)
})

test('tool boundary authorization_changed aborts run without dispatching the tool', async () => {
  const h = harness([modelTools([toolCall(0, 'tool-denied', 'sideEffect')])], {
    checkBoundary: async boundary => {
      if (boundary === 'tool') {
        throw new AgentError({
          code: 'authorization_changed',
          stage: 'test.authority',
          retryable: false,
          userMessage: '权限变化'
        })
      }
    }
  })
  const result = await h.engine.start(h.input)
  assert.equal(result.kind, 'failed')
  if (result.kind === 'failed') {
    assert.equal(result.error.code, 'authorization_changed')
  }
  assert.deepEqual(h.tools.startedCalls, [])
})


test('semantic summary reserves before dispatch, shares run usage and cannot call twice', async () => {
  let attempts = 0
  const journal: RunContentJournalEvent[] = []
  const store = new TerminalCaptureStore()
  const fixture = harness([
    Object.freeze({ ...modelText('summary selection'), usage: Object.freeze({ inputTokens: 100, outputTokens: 20, totalTokens: 120, inputCache: Object.freeze({ hitTokens: 80, missTokens: 20 }) }) }),
    Object.freeze({ ...modelText('final answer'), usage: Object.freeze({ inputTokens: 200, outputTokens: 30, totalTokens: 230, inputCache: Object.freeze({ hitTokens: 150, missTokens: 50 }) }) })
  ], {
    store, semanticSummaryAllowed: () => true, contentJournal: { record: event => journal.push(event) }, planModelTurn: async (checkpoint, planning, signal) => {
      const messages = Object.freeze([Object.freeze({ role: 'user' as const, content: 'old conversation data' })])
      assert.ok(planning.summarize)
      const first = await planning.summarize(messages, signal)
      assert.equal(first?.text, 'summary selection')
      assert.equal(await planning.summarize(messages, signal), null)
      attempts++
      return generationPlan(checkpoint, Object.freeze([Object.freeze({ role: 'user' as const, content: 'current request' })]))
    }
  })
  const result = await fixture.engine.start(fixture.input)
  assert.equal(result.kind, 'completed', JSON.stringify(result))
  assert.equal(attempts, 1)
  assert.equal(fixture.adapter.requests.length, 2)
  assert.equal(fixture.adapter.requests[0]?.toolMode, 'disabled')
  assert.deepEqual(fixture.adapter.requests[0]?.tools, [])
  assert.equal(fixture.adapter.requests[0]?.reasoning.enabled, false)
  const checkpoint = store.terminalCheckpoint
  assert.equal(checkpoint?.budgetCounters.modelTurns, 2)
  assert.equal(checkpoint?.budgetCounters.providerReportedTokens, 350)
  assert.equal(checkpoint?.usage.totalTokens, 350)
  assert.equal(checkpoint?.usage.turnsWithUsage, 2)
  assert.equal(checkpoint?.usage.turnsWithoutUsage, 0)
  assert.equal(checkpoint?.usage.availability, 'complete')
  assert.equal(checkpoint?.observationCounters.providerAttempts, 2)
  assert.equal(checkpoint?.observationCounters.modelTurns, 2)
  assert.deepEqual(journal.filter(e => e.type === 'provider.request').map(e => e.ordinal), [1, 2])
  assert.equal(fixture.tools.executions, 0)
})

test('summary provider failure consumes its attempt and retains missing usage while normal reply succeeds', async () => {
  const store = new TerminalCaptureStore()
  const fixture = harness([new ModelProviderError({ code: 'provider_timeout', stage: 'model.response', retryable: true, userMessage: 'timeout' }),
    Object.freeze({ ...modelText('fallback reply'), usage: Object.freeze({ inputTokens: 200, outputTokens: 30, totalTokens: 230 }) })], {
    store, semanticSummaryAllowed: () => true, planModelTurn: async (checkpoint, planning, signal) => {
      const messages = Object.freeze([Object.freeze({ role: 'user' as const, content: 'old data' })])
      assert.equal(await planning.summarize?.(messages, signal), null)
      assert.equal(await planning.summarize?.(messages, signal), null)
      return generationPlan(checkpoint, Object.freeze([Object.freeze({ role: 'user' as const, content: 'reply with deterministic excerpts' })]))
    }
  })
  const result = await fixture.engine.start(fixture.input)
  assert.equal(result.kind, 'completed', JSON.stringify(result))
  const checkpoint = store.terminalCheckpoint
  assert.equal(fixture.adapter.requests.length, 2)
  assert.equal(checkpoint?.budgetCounters.providerRetries, 0)
  assert.equal(checkpoint?.usage.availability, 'partial')
  assert.equal(checkpoint?.usage.turnsWithoutUsage, 1)
  assert.equal(checkpoint?.usage.totalTokens, 230)
  assert.equal(checkpoint?.usage.cost?.kind, 'unavailable')
})

test('default-off planner receives no summary capability and creates no extra provider request', async () => {
  const fixture = harness([modelText('normal')], {
    planModelTurn: async (checkpoint, planning) => {
      assert.equal(planning.summarize, undefined)
      return generationPlan(checkpoint, Object.freeze([Object.freeze({ role: 'user' as const, content: 'normal request' })]))
    }
  })
  assert.equal((await fixture.engine.start(fixture.input)).kind, 'completed')
  assert.equal(fixture.adapter.requests.length, 1)
})

test('summary response revocation fails with the latest persisted usage and no normal request', async () => {
  const store = new TerminalCaptureStore()
  const fixture = harness([Object.freeze({
    ...modelText('selection'),
    usage: Object.freeze({ inputTokens: 100, outputTokens: 20, totalTokens: 120 })
  })], {
    store, semanticSummaryAllowed: () => true,
    checkBoundary: async boundary => {
      if (boundary === 'response') throw new AgentError({
        code: 'authorization_changed',
        stage: 'summary.source', retryable: false, userMessage: '来源失效'
      })
    },
    planModelTurn: async (checkpoint, planning, signal) => {
      await planning.summarize!(Object.freeze([Object.freeze({ role: 'user', content: 'old data' })]), signal)
      return generationPlan(checkpoint, Object.freeze([Object.freeze({ role: 'user', content: 'current' })]))
    }
  })
  const result = await fixture.engine.start(fixture.input)
  assert.equal(result.kind, 'failed')
  if (result.kind === 'failed') assert.equal(result.error.code, 'authorization_changed')
  assert.equal(fixture.adapter.requests.length, 1)
  assert.equal(store.terminalCheckpoint?.usage.totalTokens, 120)
  assert.equal(store.terminalCheckpoint?.budgetCounters.modelTurns, 1)
})

test('summary times out within five seconds, has no retry and ignores a late result', async () => {
  const store = new TerminalCaptureStore()
  const late = deferred<ModelTurn>()
  let summarySignal: AbortSignal | undefined
  const fixture = harness([async (_request, signal) => { summarySignal = signal; return await late.promise },
  Object.freeze({ ...modelText('fallback'), usage: Object.freeze({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }) })], {
    store, semanticSummaryAllowed: () => true, planModelTurn: async (checkpoint, planning, signal) => {
      assert.equal(await planning.summarize!(Object.freeze([Object.freeze({ role: 'user', content: 'old' })]), signal), null)
      return generationPlan(checkpoint, Object.freeze([Object.freeze({ role: 'user', content: 'current' })]))
    }
  })
  const keepAlive = setInterval(() => { }, 1000)
  const started = performance.now()
  try {
    assert.equal((await fixture.engine.start(fixture.input)).kind, 'completed')
    assert.ok(performance.now() - started >= 4900)
    assert.ok(performance.now() - started < 6500)
    assert.equal(summarySignal?.aborted, true)
    assert.equal(store.terminalCheckpoint?.usage.turnsWithoutUsage, 1)
    assert.equal(store.terminalCheckpoint?.budgetCounters.providerRetries, 0)
    const saved = JSON.stringify(store.terminalCheckpoint)
    late.resolve(modelText('late selection'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(JSON.stringify(store.terminalCheckpoint), saved)
    assert.equal(fixture.adapter.requests.length, 2)
  } finally { clearInterval(keepAlive) }
})

test('restart after summary reservation never dispatches another summary or loses missing usage', async () => {
  const entered = deferred<void>()
  const late = deferred<ModelTurn>()
  const live = harness([async () => { entered.resolve(); return await late.promise }], {
    semanticSummaryAllowed: () => true, planModelTurn: async (checkpoint, planning, signal) => {
      await planning.summarize!(Object.freeze([Object.freeze({ role: 'user', content: 'old' })]), signal)
      return generationPlan(checkpoint, Object.freeze([Object.freeze({ role: 'user', content: 'current' })]))
    }
  })
  const running = live.engine.start(live.input)
  await entered.promise
  const reserved = await live.engine.loadCheckpoint('run-1')
  assert.ok(reserved)
  assert.equal(reserved.budgetCounters.modelTurns, 1)
  assert.equal(reserved.usage.turnsWithoutUsage, 1)
  await live.engine.cancel('run-1', 'process_shutdown')
  assert.equal((await running).kind, 'cancelled')
  late.resolve(modelText('late'))
  const store = new TerminalCaptureStore()
  store.seedLoadedCheckpoint(reserved)
  const recovered = harness([], {
    store, semanticSummaryAllowed: () => true,
    planModelTurn: async (_checkpoint, planning) => {
      assert.equal(planning.summarize, undefined)
      throw new AgentError({
        code: 'checkpoint_invalid', stage: 'summary.recovery',
        retryable: false, userMessage: '来源不可重建'
      })
    }
  })
  const result = await recovered.engine.resume('run-1', recovered.input.runtime)
  assert.equal(result.kind, 'failed')
  assert.equal(recovered.adapter.requests.length, 0)
  assert.equal(store.terminalCheckpoint?.usage.turnsWithoutUsage, 1)
  assert.equal(store.terminalCheckpoint?.budgetCounters.modelTurns, 1)
})

test('RunEngine never publishes a partial stream without a terminal finish reason', async () => {
  let calls = 0
  const adapter = new OpenAICompatibleAdapter({
    endpoint: 'https://fixture.invalid/v1/chat/completions',
    apiKey: 'test', profile: standardOpenAIProfile,
    fetch: async () => {
      calls++
      return {
        ok: true, status: 200, statusText: 'OK',
        headers: { get: name => name.toLowerCase() === 'content-type' ? 'text/event-stream' : null },
        body: { async * [Symbol.asyncIterator] () {
          yield Buffer.from('data: {"id":"partial","choices":[{"index":0,"delta":{"content":"尚未完成"}}]}\n\n')
          yield Buffer.from('data: [DONE]\n\n')
        } }
      }
    }
  })
  const fixture = harness([(request, signal) => adapter.complete(request, signal)])
  const result = await fixture.engine.start({ ...fixture.input, model: { ...fixture.input.model, streaming: true } })
  assert.equal(result.kind, 'failed')
  if (result.kind === 'failed') assert.equal(result.error.code, 'provider_protocol_error')
  assert.equal(calls, 1)
  assert.equal(fixture.tools.executions, 0)
  assert.equal(JSON.stringify(result).includes('尚未完成'), false)
  assert.equal(fixture.events.includes('run.completed'), false)
  assert.equal(await fixture.store.load(fixture.input.runId), null)
})

test('RunEngine records unknown delivery once and does not replay a visible action', async () => {
  const fixture = harness([
    modelTools([toolCall(0, 'maybe-sent', 'visible')])
  ])
  fixture.tools.outcomes.set('maybe-sent', {
    status: 'indeterminate', effect: 'possible', errorCode: 'tool_outcome_unknown',
    userMessage: '投递结果未知，请先确认。', retryable: false
  })
  const result = await fixture.engine.start(fixture.input)
  assert.deepEqual(fixture.tools.startedCalls, ['maybe-sent'])
  assert.equal(terminalSnapshot(result)?.counters.toolIndeterminate, 1)
  assert.equal(result.kind, 'failed')
  if (result.kind === 'failed') {
    assert.equal(result.error.code, 'tool_outcome_unknown')
    assert.equal(result.error.retryable, false)
  }
  assert.equal(fixture.adapter.requests.length, 1)
  assert.equal(await fixture.store.load(fixture.input.runId), null)
})

test('RunEngine preserves accompanying assistant text for conversational visible tools only', async () => {
  // Direct mode with valid accompanying text on sendSticker
  const direct = harness([
    modelTools([toolCall(0, 'call-visible-text', 'sendSticker')], '  先给你丢个表情哈哈  ')
  ])
  direct.tools.outcomes.set('call-visible-text', success('已发送', 'visible'))
  const directRes = await direct.engine.start(direct.input)
  assert.equal(directRes.kind, 'completed')
  if (directRes.kind === 'completed') {
    assert.deepEqual(directRes.completion, { kind: 'reply_text', text: '先给你丢个表情哈哈' })
    assert.equal(directRes.output?.parts[0]?.type, 'text')
    if (directRes.output?.parts[0]?.type === 'text') {
      assert.equal(directRes.output.parts[0].text, '先给你丢个表情哈哈')
    }
  }
  assert.equal(direct.adapter.requests.length, 1)

  // Generation planner mode (assistant message lives in pendingContextMessages)
  const planned = harness([
    modelTools([toolCall(0, 'call-visible-planned', 'sendSticker')], '顺便接一句')
  ], {
    planModelTurn: async checkpoint => generationPlan(
      checkpoint,
      Object.freeze([Object.freeze({ role: 'user' as const, content: 'hello' })])
    )
  })
  planned.tools.outcomes.set('call-visible-planned', success('已发送', 'visible'))
  const plannedRes = await planned.engine.start(planned.input)
  assert.equal(plannedRes.kind, 'completed')
  if (plannedRes.kind === 'completed') {
    assert.deepEqual(plannedRes.completion, { kind: 'reply_text', text: '顺便接一句' })
  }
  assert.equal(planned.adapter.requests.length, 1)

  // Blank, <EMPTY>, or internal reply block accompanying text still falls back to already_visible
  for (const text of ['', '   ', '<EMPTY>', '<thinking>内部想法</thinking>']) {
    const fx = harness([modelTools([toolCall(0, 'call-visible-empty', 'sendSticker')], text)])
    fx.tools.outcomes.set('call-visible-empty', success('已发送', 'visible'))
    const res = await fx.engine.start(fx.input)
    assert.equal(res.kind, 'completed')
    if (res.kind === 'completed') {
      assert.deepEqual(res.completion, { kind: 'already_visible', source: 'tool_output' })
      assert.equal(res.output, null)
    }
  }

  // Non-allowlisted visible tools still discard internal process prose
  const generic = harness([
    modelTools([toolCall(0, 'call-generic-visible', 'visible')], '内部过程正文')
  ])
  generic.tools.outcomes.set('call-generic-visible', success('已发送', 'visible'))
  const genericRes = await generic.engine.start(generic.input)
  assert.equal(genericRes.kind, 'completed')
  if (genericRes.kind === 'completed') {
    assert.deepEqual(genericRes.completion, { kind: 'already_visible', source: 'tool_output' })
    assert.equal(genericRes.output, null)
  }
})
