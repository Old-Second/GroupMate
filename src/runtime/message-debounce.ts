export interface DebouncedMessageResult {
  readonly merged: boolean
  readonly cancelled?: boolean
  readonly prompt: string
  readonly messageCount: number
}

interface PendingBucket {
  prompts: string[]
  startedAt: number
  timer: ReturnType<typeof setTimeout> | null
  resolvers: Array<(value: DebouncedMessageResult) => void>
}

export interface MessageDebouncerOptions {
  readonly windowMs: () => number
  readonly maxMessages?: number
  readonly now?: () => number
}

export class MessageDebouncer {
  readonly #buckets = new Map<string, PendingBucket>()
  readonly #windowMs: () => number
  readonly #maxMessages: number
  readonly #now: () => number
  #closed = false

  constructor (options: MessageDebouncerOptions) {
    this.#windowMs = options.windowMs
    this.#maxMessages = Math.min(Math.max(Math.trunc(options.maxMessages ?? 5), 2), 10)
    this.#now = options.now ?? (() => Date.now())
  }

  enqueue (key: string, prompt: string): Promise<DebouncedMessageResult> {
    const rawWindow = Number(this.#windowMs())
    const windowMs = Number.isFinite(rawWindow) ? Math.min(Math.max(Math.trunc(rawWindow), 0), 8_000) : 0
    if (this.#closed) {
      return Promise.resolve(Object.freeze({ merged: true, cancelled: true, prompt: '', messageCount: 0 }))
    }
    if (windowMs <= 0) {
      return Promise.resolve(Object.freeze({ merged: false, prompt, messageCount: 1 }))
    }

    const now = this.#now()
    const existing = this.#buckets.get(key)
    if (existing !== undefined) {
      if (existing.timer !== null) clearTimeout(existing.timer)
      const previousResolve = existing.resolvers.at(-1)
      if (previousResolve !== undefined) {
        previousResolve(Object.freeze({ merged: true, prompt: '', messageCount: 0 }))
      }
      existing.prompts.push(prompt)
      return new Promise<DebouncedMessageResult>(resolve => {
        existing.resolvers[existing.resolvers.length - 1] = resolve
        if (existing.prompts.length >= this.#maxMessages) {
          this.#flush(key)
          return
        }
        const elapsed = now - existing.startedAt
        const remainingCap = Math.max(windowMs * 2 - elapsed, 0)
        const delay = Math.min(windowMs, remainingCap)
        if (delay === 0) {
          this.#flush(key)
          return
        }
        existing.timer = setTimeout(() => this.#flush(key), delay)
        existing.timer.unref?.()
      })
    }

    return new Promise<DebouncedMessageResult>(resolve => {
      const bucket: PendingBucket = {
        prompts: [prompt],
        startedAt: now,
        timer: null,
        resolvers: [resolve]
      }
      bucket.timer = setTimeout(() => this.#flush(key), windowMs)
      bucket.timer.unref?.()
      this.#buckets.set(key, bucket)
    })
  }

  #flush (key: string): void {
    const bucket = this.#buckets.get(key)
    if (bucket === undefined) return
    this.#buckets.delete(key)
    if (bucket.timer !== null) clearTimeout(bucket.timer)
    const resolve = bucket.resolvers.at(-1)
    if (resolve !== undefined) {
      const combined = bucket.prompts.map(p => p.trim()).filter(Boolean).join('\n')
      resolve(Object.freeze({
        merged: false,
        prompt: combined,
        messageCount: bucket.prompts.length
      }))
    }
  }

  flushKey (key: string): void {
    this.#flush(key)
  }

  close (): void {
    this.#closed = true
    for (const [key, bucket] of [...this.#buckets.entries()]) {
      this.#buckets.delete(key)
      if (bucket.timer !== null) clearTimeout(bucket.timer)
      const resolve = bucket.resolvers.at(-1)
      if (resolve !== undefined) {
        resolve(Object.freeze({
          merged: true,
          cancelled: true,
          prompt: '',
          messageCount: 0
        }))
      }
    }
  }
}
