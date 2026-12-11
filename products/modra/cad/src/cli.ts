/** Bounded process transport for `modra-cad-kernel` protocol v1.
 *
 * The only variable input to argv is a caller-owned absolute STEP output path.
 * JSON can never provide a path. stdout and stderr are bounded, timeouts kill
 * the child, and malformed or inconsistent responses never reach the compiler.
 */
import { Buffer } from 'node:buffer';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { CadError } from './errors.ts';
import {
  MAX_CLI_COMMANDS,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
} from './schema.ts';
import type { CadCliRequest, CadCliSuccess } from './protocol.ts';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const DEFAULT_STDERR_BYTES = 64 * 1024;
const MAX_STDERR_BYTES = 1024 * 1024;

export interface CadCliInvokerOptions {
  readonly binaryPath: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly maxStderrBytes?: number;
}

export interface CadCliInvocation {
  /** Absolute path passed as `--step-out FILE`. Exclusive creation is enforced
   * by the kernel; the caller owns the scratch directory and cleanup.
   */
  readonly stepOutPath?: string;
}

export type CadCliInvoker = (
  request: CadCliRequest,
  invocation?: CadCliInvocation,
) => Promise<CadCliSuccess>;

/** Create a process invoker. Construction validates bounded options once. */
export function createCliInvoker(
  options: CadCliInvokerOptions,
): CadCliInvoker {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new CadError('invalid_option', 'CLI invoker options must be an object');
  }
  for (const key of Object.keys(options)) {
    if (
      !['binaryPath', 'timeoutMs', 'maxResponseBytes', 'maxStderrBytes'].includes(
        key,
      )
    ) {
      throw new CadError(
        'invalid_option',
        `CLI invoker option is not supported: ${key}`,
      );
    }
  }
  if (
    typeof options.binaryPath !== 'string' ||
    options.binaryPath.length === 0 ||
    options.binaryPath.includes('\0')
  ) {
    throw new CadError('invalid_option', 'binaryPath must be a non-empty path');
  }
  const binaryPath = options.binaryPath;
  const timeoutMs = boundedInteger(
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    'timeoutMs',
    1,
    MAX_TIMEOUT_MS,
  );
  const maxResponseBytes = boundedInteger(
    options.maxResponseBytes ?? MAX_RESPONSE_BYTES,
    'maxResponseBytes',
    1024,
    MAX_RESPONSE_BYTES,
  );
  const maxStderrBytes = boundedInteger(
    options.maxStderrBytes ?? DEFAULT_STDERR_BYTES,
    'maxStderrBytes',
    0,
    MAX_STDERR_BYTES,
  );

  return async (request, invocation = {}) => {
    const serialized = serializeRequest(request);
    const args = parseInvocation(invocation);
    return runProcess({
      binaryPath,
      args,
      request: serialized,
      timeoutMs,
      maxResponseBytes,
      maxStderrBytes,
      expectedResults: request.commands.length,
    });
  };
}

function boundedInteger(
  value: number,
  name: string,
  minimum: number,
  maximum: number,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new CadError(
      'invalid_option',
      `${name} must be an integer between ${minimum} and ${maximum}`,
      { option: name, value },
    );
  }
  return value;
}

function serializeRequest(request: CadCliRequest): string {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    throw new CadError('invalid_option', 'kernel request must be an object');
  }
  if (request.version !== 1) {
    throw new CadError(
      'invalid_option',
      `kernel request version must be 1, received ${String(request.version)}`,
    );
  }
  if (!Array.isArray(request.commands)) {
    throw new CadError('invalid_option', 'kernel request commands must be an array');
  }
  if (
    request.commands.length < 1 ||
    request.commands.length > MAX_CLI_COMMANDS
  ) {
    throw new CadError(
      'limit_exceeded',
      `kernel batch must contain 1-${MAX_CLI_COMMANDS} commands`,
      { commandCount: request.commands.length },
    );
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(request);
  } catch (error) {
    throw new CadError(
      'invalid_option',
      `kernel request cannot be serialized: ${String(error)}`,
    );
  }
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > MAX_REQUEST_BYTES) {
    throw new CadError(
      'limit_exceeded',
      `kernel request exceeds ${MAX_REQUEST_BYTES} bytes`,
      { requestBytes: bytes, maximum: MAX_REQUEST_BYTES },
    );
  }
  return serialized;
}

function parseInvocation(invocation: CadCliInvocation): readonly string[] {
  if (
    typeof invocation !== 'object' ||
    invocation === null ||
    Array.isArray(invocation)
  ) {
    throw new CadError('invalid_option', 'CLI invocation must be an object');
  }
  for (const key of Object.keys(invocation)) {
    if (key !== 'stepOutPath') {
      throw new CadError(
        'invalid_option',
        `CLI invocation option is not supported: ${key}`,
      );
    }
  }
  if (invocation.stepOutPath === undefined) {
    return [];
  }
  if (
    typeof invocation.stepOutPath !== 'string' ||
    invocation.stepOutPath.length === 0 ||
    invocation.stepOutPath.includes('\0') ||
    !isAbsolute(invocation.stepOutPath)
  ) {
    throw new CadError(
      'invalid_option',
      'stepOutPath must be an absolute, non-empty path',
    );
  }
  return ['--step-out', invocation.stepOutPath];
}

interface ProcessInput {
  binaryPath: string;
  args: readonly string[];
  request: string;
  timeoutMs: number;
  maxResponseBytes: number;
  maxStderrBytes: number;
  expectedResults: number;
}

async function runProcess(input: ProcessInput): Promise<CadCliSuccess> {
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(input.binaryPath, [...input.args], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw new CadError(
      'executor_unavailable',
      `cannot start kernel: ${String(error)}`,
      { binaryPath: input.binaryPath },
    );
  }

  const stdoutChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stdoutTooLarge = false;
  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  let timedOut = false;
  let closedFlag = false;

  const stderrText = (): string => {
    const text = Buffer.concat(stderrChunks).toString('utf8');
    return text.length > 4096 ? `${text.slice(0, 4096)}...` : text;
  };

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes > input.maxResponseBytes) {
      stdoutTooLarge = true;
      child.kill('SIGKILL');
      return;
    }
    stdoutChunks.push(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderrBytes >= input.maxStderrBytes) {
      return;
    }
    const remaining = input.maxStderrBytes - stderrBytes;
    const kept = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    stderrChunks.push(kept);
    stderrBytes += kept.length;
  });
  // The child can exit before consuming stdin. The process outcome is reported
  // through close/error below; EPIPE here is not a second, unreported failure.
  child.stdin.on('error', () => {});
  const outcome = new Promise<{
    code: number | null;
    signal: string | null;
    error: Error | undefined;
  }>((resolve) => {
    let settled = false;
    const finish = (value: {
      code: number | null;
      signal: string | null;
      error: Error | undefined;
    }): void => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    child.once('error', (error) => {
      finish({ code: null, signal: null, error });
    });
    child.once('close', (code, signal) => {
      closedFlag = true;
      finish({ code, signal, error: undefined });
    });
  });
  const timeout = setTimeout(() => {
    if (closedFlag) {
      return;
    }
    timedOut = true;
    child.kill('SIGKILL');
  }, input.timeoutMs);
  timeout.unref();

  try {
    child.stdin.end(input.request, 'utf8');
  } catch (error) {
    child.kill('SIGKILL');
    clearTimeout(timeout);
    throw new CadError(
      'io_error',
      `failed to write kernel request: ${String(error)}`,
    );
  }

  let exit: {
    code: number | null;
    signal: string | null;
    error: Error | undefined;
  };
  try {
    exit = await outcome;
  } finally {
    clearTimeout(timeout);
  }

  if (exit.error !== undefined) {
    throw new CadError(
      'executor_unavailable',
      `cannot start kernel: ${exit.error.message}`,
      { binaryPath: input.binaryPath },
    );
  }
  if (timedOut) {
    throw new CadError(
      'timeout',
      `kernel process exceeded ${input.timeoutMs} ms`,
      { timeoutMs: input.timeoutMs },
    );
  }
  if (stdoutTooLarge) {
    throw new CadError(
      'limit_exceeded',
      `kernel response exceeds ${input.maxResponseBytes} bytes`,
      { maximum: input.maxResponseBytes },
    );
  }
  if (exit.code === null) {
    throw new CadError(
      'process_failure',
      `kernel terminated by signal ${exit.signal ?? 'unknown'}`,
      { signal: exit.signal, stderr: stderrText() },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(stdoutChunks).toString('utf8'));
  } catch {
    throw new CadError(
      'invalid_response',
      'kernel stdout is not one JSON object',
      { exitCode: exit.code, stderr: stderrText() },
    );
  }
  return validateResponse(parsed, exit.code, input.expectedResults, stderrText());
}

function validateResponse(
  parsed: unknown,
  exitCode: number,
  expectedResults: number,
  stderr: string,
): CadCliSuccess {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CadError('invalid_response', 'kernel response must be an object', {
      exitCode,
    });
  }
  const response = parsed as Record<string, unknown>;
  if (response.version !== 1) {
    throw new CadError(
      'invalid_response',
      `kernel response version must be 1, received ${String(response.version)}`,
      { exitCode },
    );
  }
  if (response.ok === true) {
    if (exitCode !== 0) {
      throw new CadError(
        'process_failure',
        `kernel reported success with exit code ${exitCode}`,
        { exitCode, stderr },
      );
    }
    if (!Array.isArray(response.results)) {
      throw new CadError(
        'invalid_response',
        'kernel success response has no results array',
        { exitCode },
      );
    }
    if (response.results.length !== expectedResults) {
      throw new CadError(
        'invalid_response',
        'kernel results do not correspond one-to-one with commands',
        {
          exitCode,
          expectedResults,
          actualResults: response.results.length,
        },
      );
    }
    return {
      version: 1,
      ok: true,
      results: response.results,
    };
  }
  if (response.ok === false) {
    if (exitCode === 0) {
      throw new CadError(
        'process_failure',
        'kernel reported failure with exit code 0',
        { exitCode, stderr },
      );
    }
    const error = response.error;
    if (typeof error !== 'object' || error === null || Array.isArray(error)) {
      throw new CadError(
        'invalid_response',
        'kernel failure response has no error object',
        { exitCode },
      );
    }
    const failure = error as Record<string, unknown>;
    if (typeof failure.code !== 'string' || typeof failure.message !== 'string') {
      throw new CadError(
        'invalid_response',
        'kernel failure response has an invalid error',
        { exitCode },
      );
    }
    const commandIndex =
      failure.command_index === undefined
        ? undefined
        : failure.command_index;
    if (
      commandIndex !== undefined &&
      (typeof commandIndex !== 'number' ||
        !Number.isSafeInteger(commandIndex) ||
        commandIndex < 0)
    ) {
      throw new CadError(
        'invalid_response',
        'kernel failure response has an invalid command_index',
        { exitCode },
      );
    }
    throw new CadError(
      'kernel_error',
      `kernel ${failure.code}: ${failure.message}`,
      {
        cliCode: failure.code,
        cliMessage: failure.message,
        commandIndex,
        exitCode,
        stderr,
      },
    );
  }
  throw new CadError(
    'invalid_response',
    'kernel response ok must be boolean',
    { exitCode },
  );
}
