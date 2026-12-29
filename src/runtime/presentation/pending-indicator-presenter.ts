import type { SessionAddress } from '../../agent/contracts/identity.js'
import type { FinalPresentationProfile } from './presentation-profile.js'
import { plainTextPart } from './text-presentation.js'
import type { YunzaiOutboundPort } from './yunzai-outbound-port.js'

export const PENDING_INDICATOR_TEXT = '我正在思考如何回复你，请稍等'
export const DEFAULT_PENDING_COOLDOWN_MS = 90_000
export const DEFAULT_PENDING_FAILURE_BACKOFF_MS = 300_000

const MAX_SUPPRESSION_MS = 3_600_000
const MAX_SUPPRESSION_TARGETS = 256

export type PendingIndicatorDismissReason =
  | 'progress'
  | 'paused'
  | 'terminal'
  | 'timeout'

export interface PendingIndicatorHandle {
  readonly runRef: string
  dismiss(reason: PendingIndicatorDismissReason): Promise<void>
}

export interface PendingIndicatorPresenterOptions {
  readonly autoDismissMs?: number
  readonly cooldownMs?: number
  readonly failureBackoffMs?: number
  readonly now?: () => number
  readonly setTimer?: typeof setTimeout
  readonly clearTimer?: typeof clearTimeout
  readonly onDeliveryFailure?: (failure: Readonly<{
    event: 'run.pending.delivery_failed'
    runRef: string
    resultCode: string
  }>) => void
}

function suppressionKey (target: SessionAddress): string {
  if (target.scope.kind === 'private') {
    return `private:${target.botId}:${target.scope.userId}`
  }
  return `group:${target.botId}:${target.scope.groupId}`
}

export class PendingIndicatorPresenter {
  readonly #autoDismissMs: number
  readonly #cooldownMs: number
  readonly #failureBackoffMs: number
  readonly #now: () => number
  readonly #setTimer: typeof setTimeout
  readonly #clearTimer: typeof clearTimeout
  readonly #onDeliveryFailure?: PendingIndicatorPresenterOptions['onDeliveryFailure']
  readonly #suppressUntil = new Map<string, number>()

  constructor (options: PendingIndicatorPresenterOptions = {}) {
    const autoDismissMs = options.autoDismissMs ?? 8_000
    if (!Number.isSafeInteger(autoDismissMs) || autoDismissMs < 1 || autoDismissMs > 8_000) {
      throw new TypeError('pending indicator timeout is invalid')
    }
    const cooldownMs = options.cooldownMs ?? DEFAULT_PENDING_COOLDOWN_MS
    if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > MAX_SUPPRESSION_MS) {
      throw new TypeError('pending indicator cooldown is invalid')
    }
    const failureBackoffMs = options.failureBackoffMs ?? DEFAULT_PENDING_FAILURE_BACKOFF_MS
    if (!Number.isSafeInteger(failureBackoffMs) || failureBackoffMs < 0 || failureBackoffMs > MAX_SUPPRESSION_MS) {
      throw new TypeError('pending indicator failure backoff is invalid')
    }
    this.#autoDismissMs = autoDismissMs
    this.#cooldownMs = cooldownMs
    this.#failureBackoffMs = failureBackoffMs
    this.#now = options.now ?? Date.now
    this.#setTimer = options.setTimer ?? setTimeout
    this.#clearTimer = options.clearTimer ?? clearTimeout
    this.#onDeliveryFailure = options.onDeliveryFailure
  }

  #recordSuppression (key: string, untilMs: number, nowMs: number): void {
    if (this.#suppressUntil.has(key)) {
      this.#suppressUntil.delete(key)
    } else if (this.#suppressUntil.size >= MAX_SUPPRESSION_TARGETS) {
      for (const [entryKey, entryUntil] of this.#suppressUntil) {
        if (entryUntil <= nowMs) this.#suppressUntil.delete(entryKey)
      }
      while (this.#suppressUntil.size >= MAX_SUPPRESSION_TARGETS) {
        const oldest = this.#suppressUntil.keys().next().value
        if (oldest === undefined) break
        this.#suppressUntil.delete(oldest)
      }
    }
    this.#suppressUntil.set(key, untilMs)
  }

  async show (input: {
    readonly runRef: string
    readonly outbound: YunzaiOutboundPort
    readonly profile: FinalPresentationProfile
    readonly enabled: boolean
    readonly signal?: AbortSignal
  }): Promise<PendingIndicatorHandle | null> {
    if (input.profile.kind !== 'ordinary' || input.enabled !== true) return null
    const nowMs = this.#now()
    const key = suppressionKey(input.outbound.target)
    const suppressedUntil = this.#suppressUntil.get(key)
    if (suppressedUntil !== undefined && nowMs < suppressedUntil && suppressedUntil - nowMs <= MAX_SUPPRESSION_MS) {
      return null
    }
    if (this.#cooldownMs > 0) {
      this.#recordSuppression(key, nowMs + this.#cooldownMs, nowMs)
    }
    let result: Awaited<ReturnType<YunzaiOutboundPort['deliver']>> | undefined
    let resultCode = 'no_result'
    try {
      result = await input.outbound.deliver(
        plainTextPart(PENDING_INDICATOR_TEXT),
        1,
        input.signal === undefined ? undefined : { signal: input.signal }
      )
      resultCode = result?.kind ?? 'no_result'
    } catch {
      resultCode = 'delivery_error'
    }
    if (result?.kind !== 'sent') {
      if (this.#failureBackoffMs > 0) {
        const failedAtMs = this.#now()
        const existingUntil = this.#suppressUntil.get(key) ?? 0
        this.#recordSuppression(key, Math.max(existingUntil, failedAtMs + this.#failureBackoffMs), failedAtMs)
      }
      try {
        this.#onDeliveryFailure?.(Object.freeze({
          event: 'run.pending.delivery_failed',
          runRef: input.runRef,
          resultCode
        }))
      } catch {}
      return null
    }

    const outbound = input.outbound
    const receipt = result.receipt
    const runRef = input.runRef
    const clearTimer = this.#clearTimer
    const setTimer = this.#setTimer
    const autoDismissMs = this.#autoDismissMs
    let terminal = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let dismissing: Promise<void> | undefined
    const handle: PendingIndicatorHandle = Object.freeze({
      runRef,
      dismiss: async (_reason: PendingIndicatorDismissReason): Promise<void> => {
        if (dismissing !== undefined) return await dismissing
        if (terminal) return
        terminal = true
        if (timer !== undefined) {
          clearTimer(timer)
          timer = undefined
        }
        dismissing = Promise.resolve().then(
          async () => await outbound.recall(receipt)
        ).then(
          () => undefined,
          () => undefined
        )
        await dismissing
      }
    })
    timer = setTimer(() => {
      if (!terminal && handle.runRef === runRef) {
        void handle.dismiss('timeout').catch(() => undefined)
      }
    }, autoDismissMs)
    timer.unref?.()
    return handle
  }
}
