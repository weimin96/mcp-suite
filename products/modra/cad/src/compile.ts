/** Pure compiler from the bounded feature document to kernel commands.
 *
 * No part of this module starts a process or touches the file system. A
 * successful plan contains the exact JSON requests consumed by protocol v1,
 * including a separate topology probe when blends need stale-edge checks.
 */
import { Buffer } from 'node:buffer';
import { CadError } from './errors.ts';
import type { CadCliCommand, CadCliRequest } from './protocol.ts';
import {
  MAX_CLI_COMMANDS,
  MAX_DISTANCE_CHECKS,
  MAX_REQUEST_BYTES,
  featureDependencies,
  parseCadDocument,
  topologicalFeatureOrder,
  type CadDocument,
  type CadEdgeReference,
  type CadFeature,
} from './schema.ts';

export interface CadDistanceSelection {
  /** Stable measurement ID returned with the replay result. */
  readonly id: string;
  /** Output node IDs, not feature IDs. */
  readonly a: string;
  readonly b: string;
}

export interface CadCompileOptions {
  /** Output node to export as STEP. The command is appended last. */
  readonly stepOutput?: string;
  /** Exact distances to measure in the same kernel batch. */
  readonly distances?: readonly CadDistanceSelection[];
}

export interface CadCompiledOutput {
  readonly id: string;
  readonly featureId: string;
  readonly inspectCommandIndex: number;
}

export interface CadCompiledDistance {
  readonly id: string;
  readonly a: string;
  readonly b: string;
  readonly commandIndex: number;
}

export interface CadEdgeCheck {
  readonly blendFeatureId: string;
  readonly sourceFeatureId: string;
  readonly topologyCommandIndex: number;
  readonly references: readonly CadEdgeReference[];
}

export interface CadProbePlan {
  readonly request: CadCliRequest;
  readonly commandCount: number;
  readonly requestBytes: number;
  readonly edgeChecks: readonly CadEdgeCheck[];
}

export interface CadBuildPlan {
  readonly request: CadCliRequest;
  readonly commandCount: number;
  readonly requestBytes: number;
  readonly outputs: readonly CadCompiledOutput[];
  readonly distances: readonly CadCompiledDistance[];
  readonly step: {
    readonly outputId: string;
    readonly featureId: string;
    readonly commandIndex: number;
  } | null;
}

export interface CadCompilePlan {
  readonly version: 1;
  readonly featureOrder: readonly string[];
  readonly featureCommands: readonly CadCliCommand[];
  readonly build: CadBuildPlan;
  readonly probe: CadProbePlan | null;
  readonly outputs: readonly CadCompiledOutput[];
  /** Feature IDs are also the CLI shape IDs; this map makes that contract explicit. */
  readonly shapeByFeature: Readonly<Record<string, string>>;
  readonly limits: {
    readonly featureCount: number;
    readonly buildCommands: number;
    readonly probeCommands: number;
    readonly buildBytes: number;
    readonly probeBytes: number;
  };
}

interface BoundedRequest {
  readonly request: CadCliRequest;
  readonly commandCount: number;
  readonly requestBytes: number;
}

/** Compile and validate one document. The input is never mutated or cached. */
export function compileDocument(
  input: CadDocument,
  options: CadCompileOptions = {},
): CadCompilePlan {
  const document = parseCadDocument(input);
  validateOptions(options);
  const featureOrder = topologicalFeatureOrder(document.features);
  const featureById = new Map(
    document.features.map((feature) => [feature.id, feature]),
  );
  const orderIndex = new Map(
    featureOrder.map((featureId, index) => [featureId, index]),
  );
  const featureCommands = featureOrder.map((featureId) =>
    featureCommand(requiredFeature(featureById, featureId)),
  );

  const probe = compileProbe(featureOrder, featureById, orderIndex);

  const buildCommands: CadCliCommand[] = [...featureCommands];
  const outputs: CadCompiledOutput[] = document.outputs.map((output) => {
    const inspectCommandIndex = buildCommands.length;
    buildCommands.push({ op: 'inspect', id: output.featureId });
    return {
      id: output.id,
      featureId: output.featureId,
      inspectCommandIndex,
    };
  });

  const distances = compileDistances(
    options.distances === undefined ? [] : options.distances,
    outputs,
    buildCommands.length,
  );
  for (const distance of distances) {
    buildCommands.push({
      op: 'distance',
      a: distance.aFeatureId,
      b: distance.bFeatureId,
    });
  }

  let step: CadBuildPlan['step'] = null;
  if (options.stepOutput !== undefined) {
    const output = outputs.find((candidate) => candidate.id === options.stepOutput);
    if (output === undefined) {
      throw new CadError(
        'invalid_option',
        `stepOutput does not name an output: ${options.stepOutput}`,
        { stepOutput: options.stepOutput },
      );
    }
    const commandIndex = buildCommands.length;
    buildCommands.push({ op: 'export_step', id: output.featureId });
    step = {
      outputId: output.id,
      featureId: output.featureId,
      commandIndex,
    };
  }

  const build = boundedRequest(buildCommands, 'build');
  const compiledDistances = distances.map((distance) => ({
    id: distance.id,
    a: distance.a,
    b: distance.b,
    commandIndex: distance.commandIndex,
  }));

  return {
    version: 1,
    featureOrder,
    featureCommands,
    build: {
      ...build,
      outputs,
      distances: compiledDistances,
      step,
    },
    probe,
    outputs,
    shapeByFeature: Object.fromEntries(
      featureOrder.map((featureId) => [featureId, featureId]),
    ),
    limits: {
      featureCount: document.features.length,
      buildCommands: build.commandCount,
      probeCommands: probe?.commandCount ?? 0,
      buildBytes: build.requestBytes,
      probeBytes: probe?.requestBytes ?? 0,
    },
  };
}

function compileProbe(
  featureOrder: readonly string[],
  featureById: ReadonlyMap<string, CadFeature>,
  orderIndex: ReadonlyMap<string, number>,
): CadProbePlan | null {
  const blends = featureOrder
    .map((featureId) => requiredFeature(featureById, featureId))
    .filter(
      (feature): feature is Extract<CadFeature, { kind: 'fillet' | 'chamfer' }> =>
        feature.kind === 'fillet' || feature.kind === 'chamfer',
    );
  if (blends.length === 0) {
    return null;
  }

  const sourceIds = new Set<string>();
  for (const blend of blends) {
    sourceIds.add(blend.source);
  }
  const sources = [...sourceIds].sort(
    (left, right) =>
      (orderIndex.get(left) ?? Number.MAX_SAFE_INTEGER) -
      (orderIndex.get(right) ?? Number.MAX_SAFE_INTEGER),
  );

  const closure = new Set<string>();
  const includeAncestors = (featureId: string): void => {
    if (closure.has(featureId)) {
      return;
    }
    closure.add(featureId);
    for (const dependency of featureDependencies(
      requiredFeature(featureById, featureId),
    )) {
      includeAncestors(dependency);
    }
  };
  for (const source of sources) {
    includeAncestors(source);
  }

  const probeCommands: CadCliCommand[] = featureOrder
    .filter((featureId) => closure.has(featureId))
    .map((featureId) => featureCommand(requiredFeature(featureById, featureId)));
  const topologyCommandIndex = new Map<string, number>();
  for (const source of sources) {
    topologyCommandIndex.set(source, probeCommands.length);
    probeCommands.push({ op: 'topology', id: source });
  }

  const bounds = boundedRequest(probeCommands, 'probe');
  const edgeChecks: CadEdgeCheck[] = blends.map((blend) => {
    const index = topologyCommandIndex.get(blend.source);
    if (index === undefined) {
      throw new CadError(
        'invalid_document',
        `internal probe index is missing source ${blend.source}`,
      );
    }
    return {
      blendFeatureId: blend.id,
      sourceFeatureId: blend.source,
      topologyCommandIndex: index,
      references: blend.edges,
    };
  });
  return { ...bounds, edgeChecks };
}

interface CompiledDistanceCommand extends CadDistanceSelection {
  readonly aFeatureId: string;
  readonly bFeatureId: string;
  readonly commandIndex: number;
}

function compileDistances(
  selections: readonly CadDistanceSelection[],
  outputs: readonly CadCompiledOutput[],
  firstCommandIndex: number,
): readonly CompiledDistanceCommand[] {
  if (!Array.isArray(selections)) {
    throw new CadError('invalid_option', 'distances must be an array');
  }
  if (selections.length > MAX_DISTANCE_CHECKS) {
    throw new CadError(
      'limit_exceeded',
      `at most ${MAX_DISTANCE_CHECKS} distance measurements are supported`,
      { count: selections.length, maximum: MAX_DISTANCE_CHECKS },
    );
  }
  const outputById = new Map(outputs.map((output) => [output.id, output]));
  const seen = new Set<string>();
  const result: CompiledDistanceCommand[] = [];
  for (const selection of selections) {
    if (
      typeof selection !== 'object' ||
      selection === null ||
      Array.isArray(selection)
    ) {
      throw new CadError('invalid_option', 'distance selection must be an object');
    }
    const keys = Object.keys(selection);
    for (const key of keys) {
      if (!['id', 'a', 'b'].includes(key)) {
        throw new CadError(
          'invalid_option',
          `distance selection field is not supported: ${key}`,
        );
      }
    }
    if (
      typeof selection.id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/u.test(selection.id)
    ) {
      throw new CadError(
        'invalid_option',
        'distance ID must use 1-128 ASCII letters, digits, "_" or "-"',
      );
    }
    if (seen.has(selection.id)) {
      throw new CadError(
        'duplicate_id',
        `duplicate distance ID: ${selection.id}`,
        { distanceId: selection.id },
      );
    }
    seen.add(selection.id);
    const a = outputById.get(selection.a);
    const b = outputById.get(selection.b);
    if (a === undefined || b === undefined) {
      throw new CadError(
        'invalid_option',
        `distance ${selection.id} must reference two output nodes`,
        { distanceId: selection.id, a: selection.a, b: selection.b },
      );
    }
    result.push({
      id: selection.id,
      a: a.id,
      b: b.id,
      aFeatureId: a.featureId,
      bFeatureId: b.featureId,
      commandIndex: firstCommandIndex + result.length,
    });
  }
  return result;
}

function validateOptions(options: CadCompileOptions): void {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new CadError('invalid_option', 'compile options must be an object');
  }
  for (const key of Object.keys(options)) {
    if (!['stepOutput', 'distances'].includes(key)) {
      throw new CadError(
        'invalid_option',
        `compile option is not supported: ${key}`,
      );
    }
  }
  if (
    options.stepOutput !== undefined &&
    (typeof options.stepOutput !== 'string' || options.stepOutput.length === 0)
  ) {
    throw new CadError('invalid_option', 'stepOutput must be a non-empty string');
  }
}

function boundedRequest(
  commands: CadCliCommand[],
  phase: 'build' | 'probe',
): BoundedRequest {
  if (commands.length < 1 || commands.length > MAX_CLI_COMMANDS) {
    throw new CadError(
      'limit_exceeded',
      `${phase} batch must contain 1-${MAX_CLI_COMMANDS} commands`,
      { phase, commandCount: commands.length, maximum: MAX_CLI_COMMANDS },
    );
  }
  const request: CadCliRequest = { version: 1, commands };
  const requestBytes = Buffer.byteLength(JSON.stringify(request), 'utf8');
  if (requestBytes > MAX_REQUEST_BYTES) {
    throw new CadError(
      'limit_exceeded',
      `${phase} request exceeds ${MAX_REQUEST_BYTES} bytes`,
      { phase, requestBytes, maximum: MAX_REQUEST_BYTES },
    );
  }
  return {
    request,
    commandCount: commands.length,
    requestBytes,
  };
}

function requiredFeature(
  byId: ReadonlyMap<string, CadFeature>,
  featureId: string,
): CadFeature {
  const feature = byId.get(featureId);
  if (feature === undefined) {
    throw new CadError(
      'dangling_dependency',
      `missing feature ${featureId}`,
      { featureId },
    );
  }
  return feature;
}

function featureCommand(feature: CadFeature): CadCliCommand {
  switch (feature.kind) {
    case 'box':
      return {
        op: 'box',
        id: feature.id,
        size: feature.size,
        origin: feature.origin,
      };
    case 'cylinder':
      return {
        op: 'cylinder',
        id: feature.id,
        radius: feature.radius,
        height: feature.height,
        origin: feature.origin,
      };
    case 'cone':
      return {
        op: 'cone',
        id: feature.id,
        base_radius: feature.baseRadius,
        top_radius: feature.topRadius,
        height: feature.height,
        origin: feature.origin,
      };
    case 'sphere':
      return {
        op: 'sphere',
        id: feature.id,
        radius: feature.radius,
        center: feature.center,
      };
    case 'torus':
      return {
        op: 'torus',
        id: feature.id,
        major_radius: feature.majorRadius,
        minor_radius: feature.minorRadius,
        center: feature.center,
      };
    case 'boolean':
      return {
        op: 'boolean',
        id: feature.id,
        operation: feature.operation,
        target: feature.target,
        tools: [...feature.tools],
      };
    case 'translate':
      return {
        op: 'translate',
        id: feature.id,
        source: feature.source,
        offset: feature.offset,
      };
    case 'rotate':
      return {
        op: 'rotate',
        id: feature.id,
        source: feature.source,
        origin: feature.origin,
        axis: feature.axis,
        angle_radians: feature.angleRadians,
      };
    case 'scale':
      return {
        op: 'scale',
        id: feature.id,
        source: feature.source,
        center: feature.center,
        factor: feature.factor,
      };
    case 'fillet':
      return {
        op: 'fillet',
        id: feature.id,
        source: feature.source,
        edges: feature.edges.map((edge) => edge.edgeId),
        radius: feature.radius,
      };
    case 'chamfer':
      return {
        op: 'chamfer',
        id: feature.id,
        source: feature.source,
        edges: feature.edges.map((edge) => edge.edgeId),
        distance: feature.distance,
      };
  }
}
