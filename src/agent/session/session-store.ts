import type { SessionAddress } from '../contracts/identity.js'
import type { AbortOptions, ListOptions, SaveOptions } from '../contracts/storage.js'
import type { SessionRecord, SessionSummary } from './session-record.js'

export interface RedisSessionClient {
  eval?(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>
  get(key: string): Promise<string | null>
  set(key: string, value: string, options?: { EX?: number; NX?: boolean }): Promise<unknown>
  del(key: string | readonly string[]): Promise<number>
  ttl(key: string): Promise<number>
  scan(cursor: number, options: {
    MATCH: string
    COUNT: number
  }): Promise<{ cursor: number; keys: string[] }>
}

export interface SessionStore<TState> {
  get(address: SessionAddress, options?: AbortOptions): Promise<SessionRecord<TState> | null>
  save(record: SessionRecord<TState>, options?: SaveOptions): Promise<void>
  /** Atomic source-preserving append. False never creates or replaces a changed session. */
  saveIfUnchanged?(expected: SessionRecord<TState>, record: SessionRecord<TState>, options?: SaveOptions): Promise<boolean>
  delete(address: SessionAddress, options?: AbortOptions): Promise<boolean>
  list(query: { readonly botId: string }, options?: ListOptions): AsyncIterable<SessionSummary>
  deleteAll(query: { readonly botId: string }, options?: AbortOptions): Promise<number>
  fork(
    source: SessionAddress,
    target: SessionAddress,
    startedBy: SessionRecord<TState>['startedBy'],
    options?: SaveOptions
  ): Promise<SessionRecord<TState>>
}
