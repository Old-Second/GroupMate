import { types as utilTypes } from 'node:util'

/** Read only an own data property. Do not call getters, proxy traps or format driver errors. */
function sqliteErrorNumber (error: unknown): number | null {
  if (error === null || typeof error !== 'object' || utilTypes.isProxy(error)) return null
  const descriptor = Object.getOwnPropertyDescriptor(error, 'errcode')
  return descriptor !== undefined && Object.hasOwn(descriptor, 'value') &&
    typeof descriptor.value === 'number' && Number.isSafeInteger(descriptor.value)
    ? descriptor.value
    : null
}

function classify (primary: number | null) {
  if (primary === 5 || primary === 6) {
    return Object.freeze({ status: 'unavailable', category: 'busy', retryable: true } as const)
  }
  if (primary === 10) {
    return Object.freeze({ status: 'unavailable', category: 'io', retryable: true } as const)
  }
  if (primary === 11 || primary === 26) {
    return Object.freeze({ status: 'corrupt', category: 'canonical_data' } as const)
  }
  return Object.freeze({ status: 'unavailable', category: 'storage', retryable: false } as const)
}

/** Head, outbox and repository have always required a nonnegative signed 32-bit result. */
export function classifySqliteResultCode (code: number | null) {
  return classify(code !== null && Number.isSafeInteger(code) && code >= 0 && code <= 0x7fffffff
    ? code & 0xff
    : null)
}

export function sqliteFailure (error: unknown) {
  return classifySqliteResultCode(sqliteErrorNumber(error))
}

/** Lifecycle, control, maintenance and queue historically mask every safe integer. */
export function sqliteLowByteFailure (error: unknown) {
  const code = sqliteErrorNumber(error)
  return classify(code === null ? null : code & 0xff)
}
