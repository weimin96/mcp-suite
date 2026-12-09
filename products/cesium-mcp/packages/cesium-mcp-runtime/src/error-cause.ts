/**
 * This package compiles against the ES2020 library, which does not declare
 * `Error.cause` / the `ErrorOptions` second constructor argument (ES2022).
 * Node >= 16.9 already implements them, so these helpers attach and read the
 * cause with the same runtime semantics while keeping the compiler target.
 */
export interface ErrorWithCause extends Error {
  readonly cause?: unknown
}

/** Attach a cause exactly as `new Error(message, { cause })` does. */
export function withErrorCause<T extends Error>(error: T, cause: unknown): T & ErrorWithCause {
  Object.defineProperty(error, 'cause', {
    value: cause,
    writable: true,
    configurable: true,
    enumerable: false,
  })
  return error as T & ErrorWithCause
}

/** Read the preserved cause of an error crossing a recoverable failure boundary. */
export function errorCauseOf(error: Error): unknown {
  return (error as ErrorWithCause).cause
}
