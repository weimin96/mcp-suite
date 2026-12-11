/** Stable error codes for document validation, compilation and replay. */
export type CadErrorCode =
  | 'unsupported_version'
  | 'invalid_document'
  | 'invalid_parameter'
  | 'duplicate_id'
  | 'dangling_dependency'
  | 'dependency_cycle'
  | 'invalid_output'
  | 'feature_not_found'
  | 'limit_exceeded'
  | 'invalid_option'
  | 'stale_topology'
  | 'revision_conflict'
  | 'invalid_snapshot'
  | 'executor_unavailable'
  | 'process_failure'
  | 'timeout'
  | 'invalid_response'
  | 'kernel_error'
  | 'invalid_geometry'
  | 'io_error';

/** Error raised by the feature document, compiler or replay executor.
 * `details` only contains bounded diagnostic data; it never contains a
 * STEP path, a request body or a mutable document.
 */
export class CadError extends Error {
  readonly code: CadErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: CadErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'CadError';
    this.code = code;
    this.details = details;
  }
}

export function invalidDocument(message: string): CadError {
  return new CadError('invalid_document', message);
}
