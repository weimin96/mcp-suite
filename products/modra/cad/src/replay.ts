/** Replay, topology freshness checks and immutable revision snapshots.
 *
 * Replay runs two kernel batches:
 * 1. a probe that builds the ancestors of every blend source and returns the
 *    live topology of those sources;
 * 2. the final build, only after every explicit edge still matches.
 *
 * The probe is never skipped when a blend exists, so a stale edge fails before
 * the final batch, STEP export or output measurements are produced.
 */
import { Buffer } from 'node:buffer';
import { isAbsolute } from 'node:path';
import {
  compileDocument,
  type CadCompileOptions,
  type CadCompilePlan,
} from './compile.ts';
import type { CadCliInvoker } from './cli.ts';
import { CadError } from './errors.ts';
import type {
  CadCliCommand,
  CadCliSuccess,
  CadDistance,
  CadInspection,
  CadTessellation,
  CadTopologyEdge,
  CadTopologySnapshot,
} from './protocol.ts';
import {
  MAX_CLI_COMMANDS,
  MAX_MESH_ANGULAR_DEFLECTION_RADIANS,
  MAX_MESH_LINEAR_DEFLECTION_MM,
  MAX_MESH_TRIANGLES,
  MAX_MESH_VERTICES,
  MAX_REQUEST_BYTES,
  MAX_STEP_BYTES,
  MIN_MESH_ANGULAR_DEFLECTION_RADIANS,
  MIN_MESH_LINEAR_DEFLECTION_MM,
  parseCadDocument,
  type CadDocument,
  type CadEdgeReference,
  type Vec3,
} from './schema.ts';

export const EDGE_SIGNATURE_ABS_TOLERANCE_MM = 1e-6;
export const EDGE_SIGNATURE_REL_TOLERANCE = 1e-9;
export const CAD_SNAPSHOT_SCHEMA = 'modra.cad.snapshot/1' as const;

const REVISION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const CURVE_KINDS = ['line', 'circle', 'ellipse', 'spline', 'other'] as const;

export interface CadReplayOptions extends CadCompileOptions {
  /** Absolute path passed to the kernel as `--step-out`. Required exactly when
   * `stepOutput` is selected; the caller owns the scratch directory.
   */
  readonly stepOutPath?: string;
}

export interface CadReplayOutput {
  readonly outputId: string;
  readonly featureId: string;
  readonly inspection: CadInspection;
}

export interface CadReplayDistance {
  readonly id: string;
  readonly a: string;
  readonly b: string;
  readonly distance: CadDistance;
}

export interface CadReplayResult {
  /** Null for a direct document replay, the caller revision for a snapshot. */
  readonly revision: string | null;
  readonly outputs: readonly CadReplayOutput[];
  readonly distances: readonly CadReplayDistance[];
  readonly step: {
    readonly outputId: string;
    readonly featureId: string;
    readonly byteLength: number;
  } | null;
  readonly commandCounts: {
    readonly probe: number;
    readonly build: number;
  };
}

export interface CadSnapshot {
  readonly schema: typeof CAD_SNAPSHOT_SCHEMA;
  readonly revision: string;
  readonly document: CadDocument;
}

export interface CadSnapshotReplayOptions extends CadReplayOptions {
  /** Authoritative revision expected by the caller. A mismatch is rejected
   * before compilation or any kernel process starts.
   */
  readonly expectedRevision?: string;
}

/** Freeze a validated document under a caller-owned revision token.
 *
 * This is a value, not a store: nothing is written, cached or tracked here.
 * Persistence, revision allocation and conflict handling stay with the
 * existing project authority.
 */
export function createCadSnapshot(
  document: CadDocument,
  revision: string,
): CadSnapshot {
  const parsed = parseCadDocument(document);
  if (typeof revision !== 'string' || !REVISION_PATTERN.test(revision)) {
    throw new CadError(
      'invalid_option',
      'revision must be 1-128 characters of letters, digits, ".", "_", ":" or "-"',
      { revision },
    );
  }
  const frozen = deepFreeze(parsed);
  return Object.freeze({
    schema: CAD_SNAPSHOT_SCHEMA,
    revision,
    document: frozen,
  });
}

/** Compile, probe and replay one document against the real CLI. */
export async function replayDocument(
  invoker: CadCliInvoker,
  document: CadDocument,
  options: CadReplayOptions = {},
): Promise<CadReplayResult> {
  if (typeof invoker !== 'function') {
    throw new CadError('invalid_option', 'invoker must be a function');
  }
  validateReplayOptions(options);
  const plan = compileDocument(document, {
    ...(options.stepOutput === undefined
      ? {}
      : { stepOutput: options.stepOutput }),
    ...(options.distances === undefined
      ? {}
      : { distances: options.distances }),
  });
  validateStepOptions(plan, options);

  let probeCommands = 0;
  if (plan.probe !== null) {
    const response = await invoker(plan.probe.request);
    validateEdgeChecks(plan.probe.edgeChecks, response);
    probeCommands = plan.probe.commandCount;
  }

  const response = await invoker(
    plan.build.request,
    plan.build.step === null
      ? {}
      : { stepOutPath: options.stepOutPath },
  );
  const outputs = plan.build.outputs.map((output): CadReplayOutput => {
    const value = resultAt(
      response,
      output.inspectCommandIndex,
      `inspect output ${output.id}`,
    );
    const inspection = parseInspection(value, output.id);
    if (!inspection.valid) {
      throw new CadError(
        'invalid_geometry',
        `output ${output.id} is not a valid exact shape`,
        { outputId: output.id, featureId: output.featureId },
      );
    }
    return {
      outputId: output.id,
      featureId: output.featureId,
      inspection,
    };
  });

  const distances = plan.build.distances.map((measurement): CadReplayDistance => {
    const value = resultAt(
      response,
      measurement.commandIndex,
      `distance ${measurement.id}`,
    );
    return {
      id: measurement.id,
      a: measurement.a,
      b: measurement.b,
      distance: parseDistance(value, measurement.id),
    };
  });

  let step: CadReplayResult['step'] = null;
  if (plan.build.step !== null) {
    const value = resultAt(
      response,
      plan.build.step.commandIndex,
      'export_step',
    );
    step = {
      outputId: plan.build.step.outputId,
      featureId: plan.build.step.featureId,
      byteLength: parseStepByteLength(value),
    };
  }

  return {
    revision: null,
    outputs,
    distances,
    step,
    commandCounts: {
      probe: probeCommands,
      build: plan.build.commandCount,
    },
  };
}

/** Replay an immutable snapshot after an optimistic revision check. */
export async function replaySnapshot(
  invoker: CadCliInvoker,
  snapshot: CadSnapshot,
  options: CadSnapshotReplayOptions = {},
): Promise<CadReplayResult & { readonly revision: string }> {
  assertSnapshot(snapshot);
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new CadError('invalid_option', 'replay options must be an object');
  }
  if (options.expectedRevision !== undefined) {
    if (typeof options.expectedRevision !== 'string') {
      throw new CadError(
        'invalid_option',
        'expectedRevision must be a string',
      );
    }
    if (options.expectedRevision !== snapshot.revision) {
      throw new CadError(
        'revision_conflict',
        `expected revision ${options.expectedRevision} but snapshot is ${snapshot.revision}`,
        {
          expectedRevision: options.expectedRevision,
          actualRevision: snapshot.revision,
        },
      );
    }
  }
  const { expectedRevision: _expectedRevision, ...replayOptions } = options;
  const result = await replayDocument(invoker, snapshot.document, replayOptions);
  return { ...result, revision: snapshot.revision };
}

export interface CadTessellateOptions {
  /** Output node to tessellate. The command targets its source feature. */
  readonly outputId: string;
  readonly linearDeflection: number;
  readonly angularDeflection: number;
}

export interface CadTessellatedOutput {
  readonly outputId: string;
  readonly featureId: string;
  readonly positions: readonly Vec3[];
  readonly normals: readonly Vec3[];
  readonly indices: readonly number[];
}

/** Rebuild the full feature batch and tessellate one output in a fresh kernel
 * process. The caller must validate topology with `replaySnapshot` first; this
 * function only parses the bounded tessellation result. */
export async function tessellateDocument(
  invoker: CadCliInvoker,
  document: CadDocument,
  options: CadTessellateOptions,
): Promise<CadTessellatedOutput> {
  if (typeof invoker !== 'function') {
    throw new CadError('invalid_option', 'invoker must be a function');
  }
  validateTessellateOptions(options);
  const plan = compileDocument(document);
  const output = plan.outputs.find(
    (candidate) => candidate.id === options.outputId,
  );
  if (output === undefined) {
    throw new CadError(
      'invalid_option',
      `tessellate output does not exist: ${options.outputId}`,
      { outputId: options.outputId },
    );
  }

  const commands: CadCliCommand[] = [
    ...plan.featureCommands,
    {
      op: 'tessellate',
      id: output.featureId,
      linear_deflection: options.linearDeflection,
      angular_deflection: options.angularDeflection,
    },
  ];
  if (commands.length > MAX_CLI_COMMANDS) {
    throw new CadError(
      'limit_exceeded',
      `tessellate batch must contain at most ${MAX_CLI_COMMANDS} commands`,
      { commandCount: commands.length, maximum: MAX_CLI_COMMANDS },
    );
  }
  const request = { version: 1 as const, commands };
  const requestBytes = Buffer.byteLength(JSON.stringify(request), 'utf8');
  if (requestBytes > MAX_REQUEST_BYTES) {
    throw new CadError(
      'limit_exceeded',
      `tessellate request exceeds ${MAX_REQUEST_BYTES} bytes`,
      { requestBytes, maximum: MAX_REQUEST_BYTES },
    );
  }

  const response = await invoker(request);
  const value = resultAt(
    response,
    commands.length - 1,
    `tessellate ${options.outputId}`,
  );
  const tessellation = parseTessellation(value, output.featureId);
  return {
    outputId: output.id,
    featureId: output.featureId,
    positions: tessellation.positions,
    normals: tessellation.normals,
    indices: tessellation.indices,
  };
}

function validateTessellateOptions(options: CadTessellateOptions): void {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new CadError('invalid_option', 'tessellate options must be an object');
  }
  for (const key of Object.keys(options)) {
    if (!['outputId', 'linearDeflection', 'angularDeflection'].includes(key)) {
      throw new CadError(
        'invalid_option',
        `tessellate option is not supported: ${key}`,
      );
    }
  }
  if (
    typeof options.outputId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(options.outputId)
  ) {
    throw new CadError('invalid_option', 'tessellate outputId is invalid');
  }
  if (
    !Number.isFinite(options.linearDeflection) ||
    options.linearDeflection < MIN_MESH_LINEAR_DEFLECTION_MM ||
    options.linearDeflection > MAX_MESH_LINEAR_DEFLECTION_MM
  ) {
    throw new CadError(
      'invalid_option',
      `linearDeflection must be between ${MIN_MESH_LINEAR_DEFLECTION_MM} and ${MAX_MESH_LINEAR_DEFLECTION_MM} mm`,
    );
  }
  if (
    !Number.isFinite(options.angularDeflection) ||
    options.angularDeflection < MIN_MESH_ANGULAR_DEFLECTION_RADIANS ||
    options.angularDeflection > MAX_MESH_ANGULAR_DEFLECTION_RADIANS
  ) {
    throw new CadError(
      'invalid_option',
      `angularDeflection must be between ${MIN_MESH_ANGULAR_DEFLECTION_RADIANS} and ${MAX_MESH_ANGULAR_DEFLECTION_RADIANS} radians`,
    );
  }
}

function parseTessellation(
  value: unknown,
  expectedId: string,
): CadTessellation {
  const mesh = recordValue(value, 'tessellate');
  if (mesh.id !== expectedId) {
    throw invalidResponse(
      `tessellate id ${String(mesh.id)} does not match ${expectedId}`,
    );
  }
  if (
    !Array.isArray(mesh.positions) ||
    !Array.isArray(mesh.normals) ||
    !Array.isArray(mesh.indices)
  ) {
    throw invalidResponse('tessellate must contain positions, normals and indices');
  }
  const vertexCount = mesh.positions.length;
  if (vertexCount < 1 || vertexCount > MAX_MESH_VERTICES) {
    throw invalidResponse(
      `tessellate vertex count must be 1-${MAX_MESH_VERTICES}`,
    );
  }
  if (mesh.normals.length !== vertexCount) {
    throw invalidResponse(
      `tessellate has ${mesh.normals.length} normals for ${vertexCount} vertices`,
    );
  }
  if (
    mesh.indices.length < 3 ||
    mesh.indices.length > MAX_MESH_TRIANGLES * 3 ||
    mesh.indices.length % 3 !== 0
  ) {
    throw invalidResponse(
      `tessellate index count must be 3-${MAX_MESH_TRIANGLES * 3} and a multiple of three`,
    );
  }
  const positions = mesh.positions.map((position, index) =>
    vectorValue(position, `tessellate.positions[${index}]`),
  );
  const normals = mesh.normals.map((normal, index) =>
    vectorValue(normal, `tessellate.normals[${index}]`),
  );
  const indices = mesh.indices.map((index, position) => {
    const parsed = countValue(index, `tessellate.indices[${position}]`);
    if (parsed >= vertexCount) {
      throw invalidResponse(
        `tessellate.indices[${position}] is outside ${vertexCount} vertices`,
      );
    }
    return parsed;
  });
  return { id: expectedId, positions, normals, indices };
}

function validateReplayOptions(options: CadReplayOptions): void {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new CadError('invalid_option', 'replay options must be an object');
  }
  for (const key of Object.keys(options)) {
    if (!['stepOutput', 'distances', 'stepOutPath'].includes(key)) {
      throw new CadError(
        'invalid_option',
        `replay option is not supported: ${key}`,
      );
    }
  }
  if (options.stepOutPath !== undefined) {
    if (
      typeof options.stepOutPath !== 'string' ||
      options.stepOutPath.length === 0 ||
      options.stepOutPath.includes('\0') ||
      !isAbsolute(options.stepOutPath)
    ) {
      throw new CadError(
        'invalid_option',
        'stepOutPath must be an absolute, non-empty path',
      );
    }
  }
}

function validateStepOptions(
  plan: CadCompilePlan,
  options: CadReplayOptions,
): void {
  if (plan.build.step !== null && options.stepOutPath === undefined) {
    throw new CadError(
      'invalid_option',
      `stepOutput ${plan.build.step.outputId} requires stepOutPath`,
      { stepOutput: plan.build.step.outputId },
    );
  }
  if (plan.build.step === null && options.stepOutPath !== undefined) {
    throw new CadError(
      'invalid_option',
      'stepOutPath is only valid together with stepOutput',
    );
  }
}

function assertSnapshot(snapshot: CadSnapshot): void {
  const value = snapshot as unknown;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CadError('invalid_snapshot', 'snapshot must be an object');
  }
  const record = value as Record<string, unknown>;
  if (record.schema !== CAD_SNAPSHOT_SCHEMA) {
    throw new CadError(
      'invalid_snapshot',
      `snapshot schema must be ${CAD_SNAPSHOT_SCHEMA}`,
    );
  }
  if (
    typeof record.revision !== 'string' ||
    !REVISION_PATTERN.test(record.revision)
  ) {
    throw new CadError('invalid_snapshot', 'snapshot revision is invalid');
  }
  if (typeof record.document !== 'object' || record.document === null) {
    throw new CadError('invalid_snapshot', 'snapshot document is missing');
  }
  if (!Object.isFrozen(record) || !Object.isFrozen(record.document)) {
    throw new CadError(
      'invalid_snapshot',
      'snapshot and document must be frozen by createCadSnapshot',
    );
  }
}

interface EdgeFailure {
  readonly blendFeatureId: string;
  readonly sourceFeatureId: string;
  readonly edgeId: string;
  readonly reason: 'missing' | 'signature_mismatch';
  readonly expected?: CadEdgeReference['signature'];
  readonly actual?: CadTopologyEdge;
}

function validateEdgeChecks(
  checks: NonNullable<CadCompilePlan['probe']>['edgeChecks'],
  response: CadCliSuccess,
): void {
  const topologyCache = new Map<number, CadTopologySnapshot>();
  const failures: EdgeFailure[] = [];

  for (const check of checks) {
    let topology = topologyCache.get(check.topologyCommandIndex);
    if (topology === undefined) {
      const value = resultAt(
        response,
        check.topologyCommandIndex,
        `topology of ${check.sourceFeatureId}`,
      );
      topology = parseTopology(value, check.sourceFeatureId);
      topologyCache.set(check.topologyCommandIndex, topology);
    }
    const edges = new Map(topology.edges.map((edge) => [edge.id, edge]));
    if (edges.size !== topology.edges.length) {
      throw new CadError(
        'invalid_response',
        `topology of ${check.sourceFeatureId} contains duplicate edge IDs`,
      );
    }
    for (const reference of check.references) {
      const actual = edges.get(reference.edgeId);
      if (actual === undefined) {
        failures.push({
          blendFeatureId: check.blendFeatureId,
          sourceFeatureId: check.sourceFeatureId,
          edgeId: reference.edgeId,
          reason: 'missing',
        });
        continue;
      }
      if (!signatureMatches(reference.signature, actual)) {
        failures.push({
          blendFeatureId: check.blendFeatureId,
          sourceFeatureId: check.sourceFeatureId,
          edgeId: reference.edgeId,
          reason: 'signature_mismatch',
          expected: reference.signature,
          actual,
        });
      }
    }
  }

  if (failures.length > 0) {
    const first = failures[0];
    if (first === undefined) {
      return;
    }
    throw new CadError(
      'stale_topology',
      `${failures.length} stale edge reference(s) in ${first.sourceFeatureId}`,
      {
        blendFeatureId: first.blendFeatureId,
        sourceFeatureId: first.sourceFeatureId,
        failureCount: failures.length,
        failures: failures.slice(0, 8),
      },
    );
  }
}

function signatureMatches(
  expected: CadEdgeReference['signature'],
  actual: CadTopologyEdge,
): boolean {
  return (
    numbersMatch(expected.length, actual.length) &&
    numbersMatch(expected.center[0], actual.center[0]) &&
    numbersMatch(expected.center[1], actual.center[1]) &&
    numbersMatch(expected.center[2], actual.center[2]) &&
    expected.curveKind === actual.curve_kind
  );
}

function numbersMatch(expected: number, actual: number): boolean {
  const scale = Math.max(Math.abs(expected), Math.abs(actual));
  return (
    Math.abs(expected - actual) <=
    EDGE_SIGNATURE_ABS_TOLERANCE_MM + EDGE_SIGNATURE_REL_TOLERANCE * scale
  );
}

function resultAt(
  response: CadCliSuccess,
  index: number,
  label: string,
): unknown {
  if (index < 0 || index >= response.results.length) {
    throw new CadError(
      'invalid_response',
      `${label} result index ${index} is outside the response`,
    );
  }
  return response.results[index];
}

function parseInspection(value: unknown, label: string): CadInspection {
  const inspection = recordValue(value, `inspection ${label}`);
  if (typeof inspection.valid !== 'boolean') {
    throw invalidResponse(`inspection ${label}.valid must be boolean`);
  }
  if (typeof inspection.kind !== 'string') {
    throw invalidResponse(`inspection ${label}.kind must be a string`);
  }
  const bounds = recordValue(inspection.bounds, `inspection ${label}.bounds`);
  const topology = recordValue(
    inspection.topology,
    `inspection ${label}.topology`,
  );
  return {
    valid: inspection.valid,
    kind: inspection.kind,
    volume: nonNegative(inspection.volume, `inspection ${label}.volume`),
    area: nonNegative(inspection.area, `inspection ${label}.area`),
    center_of_mass: vectorValue(
      inspection.center_of_mass,
      `inspection ${label}.center_of_mass`,
    ),
    bounds: {
      min: vectorValue(bounds.min, `inspection ${label}.bounds.min`),
      max: vectorValue(bounds.max, `inspection ${label}.bounds.max`),
    },
    topology: {
      faces: countValue(topology.faces, `inspection ${label}.topology.faces`),
      edges: countValue(topology.edges, `inspection ${label}.topology.edges`),
      vertices: countValue(
        topology.vertices,
        `inspection ${label}.topology.vertices`,
      ),
    },
  };
}

function parseTopology(value: unknown, label: string): CadTopologySnapshot {
  const topology = recordValue(value, `topology ${label}`);
  if (!Array.isArray(topology.faces) || !Array.isArray(topology.vertices)) {
    throw invalidResponse(`topology ${label} is missing faces or vertices`);
  }
  if (!Array.isArray(topology.edges)) {
    throw invalidResponse(`topology ${label}.edges must be an array`);
  }
  const edges = topology.edges.map((edge, index) =>
    parseTopologyEdge(edge, `topology ${label}.edges[${index}]`),
  );
  return {
    faces: topology.faces,
    edges,
    vertices: topology.vertices,
  };
}

function parseTopologyEdge(value: unknown, label: string): CadTopologyEdge {
  const edge = recordValue(value, label);
  if (
    typeof edge.id !== 'string' ||
    edge.id.length === 0 ||
    edge.id.length > 192
  ) {
    throw invalidResponse(`${label}.id must be a 1-192 byte string`);
  }
  if (
    typeof edge.curve_kind !== 'string' ||
    !CURVE_KINDS.includes(
      edge.curve_kind as (typeof CURVE_KINDS)[number],
    )
  ) {
    throw invalidResponse(`${label}.curve_kind is not supported`);
  }
  return {
    id: edge.id,
    index: countValue(edge.index, `${label}.index`),
    length: nonNegative(edge.length, `${label}.length`),
    center: vectorValue(edge.center, `${label}.center`),
    curve_kind: edge.curve_kind as CadTopologyEdge['curve_kind'],
  };
}

function parseDistance(value: unknown, label: string): CadDistance {
  const distance = recordValue(value, `distance ${label}`);
  return {
    distance: nonNegative(distance.distance, `distance ${label}.distance`),
    on_a: vectorValue(distance.on_a, `distance ${label}.on_a`),
    on_b: vectorValue(distance.on_b, `distance ${label}.on_b`),
  };
}

function parseStepByteLength(value: unknown): number {
  const step = recordValue(value, 'export_step');
  const byteLength = countValue(step.byte_length, 'export_step.byte_length');
  if (byteLength > MAX_STEP_BYTES) {
    throw invalidResponse(
      `export_step.byte_length exceeds ${MAX_STEP_BYTES} bytes`,
    );
  }
  return byteLength;
}

function recordValue(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidResponse(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function vectorValue(value: unknown, label: string): Vec3 {
  if (!Array.isArray(value) || value.length !== 3) {
    throw invalidResponse(`${label} must be a three-component vector`);
  }
  return [
    finiteNumber(value[0], `${label}[0]`),
    finiteNumber(value[1], `${label}[1]`),
    finiteNumber(value[2], `${label}[2]`),
  ];
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidResponse(`${label} must be a finite number`);
  }
  return value;
}

function nonNegative(value: unknown, label: string): number {
  const number = finiteNumber(value, label);
  if (number < 0) {
    throw invalidResponse(`${label} must be non-negative`);
  }
  return number;
}

function countValue(value: unknown, label: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw invalidResponse(`${label} must be a non-negative integer`);
  }
  return value;
}

function invalidResponse(message: string): CadError {
  return new CadError('invalid_response', message);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}
