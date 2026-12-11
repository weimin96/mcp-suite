/** Bounded, versioned feature document for the exact OCCT CLI.
 *
 * The document is deliberately smaller than the application project model. It
 * contains only features that the native kernel can replay exactly, one stable
 * ID per feature, and explicit output nodes. It has no session, file path,
 * timestamp, mesh or render state.
 */
import { CadError, invalidDocument } from './errors.ts';

export const CAD_DOCUMENT_VERSION = 1 as const;
export const CAD_UNITS = 'mm' as const;

/** Kernel protocol v1 limits, mirrored from products/modra/docs/cad-kernel-cli.md. */
export const MAX_CLI_COMMANDS = 64;
export const MAX_REQUEST_BYTES = 256 * 1024;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const MAX_STEP_BYTES = 32 * 1024 * 1024;
export const MAX_SELECTION = 32;

export const MAX_FEATURES = 48;
export const MAX_OUTPUTS = 12;
export const MAX_DISTANCE_CHECKS = 8;
export const MAX_FEATURE_ID_LENGTH = 128;
export const MAX_OUTPUT_ID_LENGTH = 128;
export const MAX_EDGE_ID_LENGTH = 192;
export const MAX_COORDINATE_MM = 1_000_000;
export const MAX_DIMENSION_MM = 1_000_000;
export const MAX_TRANSFORM_SCALAR = 1_000_000;

/** One kernel tessellation is bounded independently of the JSON batch limit. */
export const MAX_MESH_VERTICES = 32_768;
export const MAX_MESH_TRIANGLES = 65_536;
export const MIN_MESH_LINEAR_DEFLECTION_MM = 0.001;
export const MAX_MESH_LINEAR_DEFLECTION_MM = 1_000_000;
export const MIN_MESH_ANGULAR_DEFLECTION_RADIANS = 0.02;
export const MAX_MESH_ANGULAR_DEFLECTION_RADIANS = Math.PI;

export type Vec3 = readonly [number, number, number];
export type CadBooleanOperation = 'union' | 'subtract' | 'intersect';
export type CadCurveKind = 'line' | 'circle' | 'ellipse' | 'spline' | 'other';

/** Geometry descriptor captured from a real `topology` result.
 *
 * IDs alone are not enough: an inherited ID can survive an upstream parameter
 * edit while denoting a different edge. Replay compares this descriptor with
 * the live topology before it accepts a blend feature.
 */
export interface CadEdgeSignature {
  readonly length: number;
  readonly center: Vec3;
  readonly curveKind: CadCurveKind;
}

/** Explicit reference to one edge of the source feature's real topology. */
export interface CadEdgeReference {
  readonly edgeId: string;
  readonly signature: CadEdgeSignature;
}

export interface CadBoxFeature {
  readonly id: string;
  readonly kind: 'box';
  readonly size: Vec3;
  readonly origin: Vec3;
}

export interface CadCylinderFeature {
  readonly id: string;
  readonly kind: 'cylinder';
  readonly radius: number;
  readonly height: number;
  readonly origin: Vec3;
}

export interface CadConeFeature {
  readonly id: string;
  readonly kind: 'cone';
  readonly baseRadius: number;
  readonly topRadius: number;
  readonly height: number;
  readonly origin: Vec3;
}

export interface CadSphereFeature {
  readonly id: string;
  readonly kind: 'sphere';
  readonly radius: number;
  readonly center: Vec3;
}

export interface CadTorusFeature {
  readonly id: string;
  readonly kind: 'torus';
  readonly majorRadius: number;
  readonly minorRadius: number;
  readonly center: Vec3;
}

export interface CadBooleanFeature {
  readonly id: string;
  readonly kind: 'boolean';
  readonly operation: CadBooleanOperation;
  readonly target: string;
  readonly tools: readonly string[];
}

export interface CadTranslateFeature {
  readonly id: string;
  readonly kind: 'translate';
  readonly source: string;
  readonly offset: Vec3;
}

export interface CadRotateFeature {
  readonly id: string;
  readonly kind: 'rotate';
  readonly source: string;
  readonly origin: Vec3;
  readonly axis: Vec3;
  readonly angleRadians: number;
}

export interface CadScaleFeature {
  readonly id: string;
  readonly kind: 'scale';
  readonly source: string;
  readonly center: Vec3;
  readonly factor: number;
}

export interface CadFilletFeature {
  readonly id: string;
  readonly kind: 'fillet';
  readonly source: string;
  readonly radius: number;
  readonly edges: readonly CadEdgeReference[];
}

export interface CadChamferFeature {
  readonly id: string;
  readonly kind: 'chamfer';
  readonly source: string;
  readonly distance: number;
  readonly edges: readonly CadEdgeReference[];
}

export type CadFeature =
  | CadBoxFeature
  | CadCylinderFeature
  | CadConeFeature
  | CadSphereFeature
  | CadTorusFeature
  | CadBooleanFeature
  | CadTranslateFeature
  | CadRotateFeature
  | CadScaleFeature
  | CadFilletFeature
  | CadChamferFeature;

export type CadFeatureKind = CadFeature['kind'];

export interface CadOutput {
  readonly id: string;
  readonly featureId: string;
}

export interface CadDocument {
  readonly version: typeof CAD_DOCUMENT_VERSION;
  readonly units: typeof CAD_UNITS;
  readonly features: readonly CadFeature[];
  readonly outputs: readonly CadOutput[];
}

/** Parameter objects used by the typed patch API. IDs and kinds are never
 * patchable, so stable feature identity and dependency edges stay explicit.
 */
export interface CadFeatureParamsMap {
  box: { size: Vec3; origin: Vec3 };
  cylinder: { radius: number; height: number; origin: Vec3 };
  cone: {
    baseRadius: number;
    topRadius: number;
    height: number;
    origin: Vec3;
  };
  sphere: { radius: number; center: Vec3 };
  torus: { majorRadius: number; minorRadius: number; center: Vec3 };
  boolean: {
    operation: CadBooleanOperation;
    target: string;
    tools: readonly string[];
  };
  translate: { source: string; offset: Vec3 };
  rotate: {
    source: string;
    origin: Vec3;
    axis: Vec3;
    angleRadians: number;
  };
  scale: { source: string; center: Vec3; factor: number };
  fillet: {
    source: string;
    radius: number;
    edges: readonly CadEdgeReference[];
  };
  chamfer: {
    source: string;
    distance: number;
    edges: readonly CadEdgeReference[];
  };
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const EDGE_ID_PATTERN = /^[\x21-\x7e]{1,192}$/u;
const CURVE_KINDS: readonly CadCurveKind[] = [
  'line',
  'circle',
  'ellipse',
  'spline',
  'other',
];
const BOOLEAN_OPERATIONS: readonly CadBooleanOperation[] = [
  'union',
  'subtract',
  'intersect',
];

type JsonObject = Record<string, unknown>;

function objectValue(value: unknown, path: string): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidDocument(`${path} must be an object`);
  }
  return value as JsonObject;
}

function arrayValue(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw invalidDocument(`${path} must be an array`);
  }
  return value;
}

function checkLength(
  length: number,
  minimum: number,
  maximum: number,
  path: string,
  code: 'invalid_document' | 'limit_exceeded',
): void {
  if (length < minimum || length > maximum) {
    const message = `${path} must contain ${minimum}-${maximum} entries`;
    throw code === 'limit_exceeded'
      ? new CadError('limit_exceeded', message, { path, length })
      : invalidDocument(message);
  }
}

function assertExactKeys(
  value: JsonObject,
  keys: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) {
      throw invalidDocument(`${path}.${key} is not supported`);
    }
  }
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw invalidDocument(`${path}.${key} is required`);
    }
  }
}

function finiteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidDocument(`${path} must be a finite number`);
  }
  return value;
}

function positiveDimension(value: unknown, path: string): number {
  const number = finiteNumber(value, path);
  if (!(number > 0 && number <= MAX_DIMENSION_MM)) {
    throw new CadError(
      'invalid_parameter',
      `${path} must be greater than 0 and at most ${MAX_DIMENSION_MM} mm`,
      { path, value: number },
    );
  }
  return number;
}

function nonNegativeDimension(value: unknown, path: string): number {
  const number = finiteNumber(value, path);
  if (!(number >= 0 && number <= MAX_DIMENSION_MM)) {
    throw new CadError(
      'invalid_parameter',
      `${path} must be between 0 and ${MAX_DIMENSION_MM} mm`,
      { path, value: number },
    );
  }
  return number;
}

function transformScalar(
  value: unknown,
  path: string,
  positive: boolean,
): number {
  const number = finiteNumber(value, path);
  const valid = positive
    ? number > 0 && number <= MAX_TRANSFORM_SCALAR
    : Math.abs(number) <= MAX_TRANSFORM_SCALAR;
  if (!valid) {
    throw new CadError(
      'invalid_parameter',
      positive
        ? `${path} must be greater than 0 and at most ${MAX_TRANSFORM_SCALAR}`
        : `${path} must be between -${MAX_TRANSFORM_SCALAR} and ${MAX_TRANSFORM_SCALAR}`,
      { path, value: number },
    );
  }
  return number;
}

function coordinate(value: unknown, path: string): number {
  const number = finiteNumber(value, path);
  if (Math.abs(number) > MAX_COORDINATE_MM) {
    throw new CadError(
      'invalid_parameter',
      `${path} must be between -${MAX_COORDINATE_MM} and ${MAX_COORDINATE_MM} mm`,
      { path, value: number },
    );
  }
  return number;
}

function sizeVec3(value: unknown, path: string): Vec3 {
  const values = arrayValue(value, path);
  checkLength(values.length, 3, 3, path, 'invalid_document');
  return [
    positiveDimension(values[0], `${path}[0]`),
    positiveDimension(values[1], `${path}[1]`),
    positiveDimension(values[2], `${path}[2]`),
  ];
}

function vec3(value: unknown, path: string): Vec3 {
  const values = arrayValue(value, path);
  checkLength(values.length, 3, 3, path, 'invalid_document');
  return [
    coordinate(values[0], `${path}[0]`),
    coordinate(values[1], `${path}[1]`),
    coordinate(values[2], `${path}[2]`),
  ];
}

/** Edge signatures are kernel measurements, not authored coordinates, so
 * they are not subject to the ±1,000,000 mm input bound. They only have to be
 * finite; the response byte cap remains the outer bound.
 */
function finiteVec3(value: unknown, path: string): Vec3 {
  const values = arrayValue(value, path);
  checkLength(values.length, 3, 3, path, 'invalid_document');
  return [
    finiteNumber(values[0], `${path}[0]`),
    finiteNumber(values[1], `${path}[1]`),
    finiteNumber(values[2], `${path}[2]`),
  ];
}

function identifier(value: unknown, path: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw invalidDocument(
      `${path} must use 1-${MAX_FEATURE_ID_LENGTH} ASCII letters, digits, "_" or "-"`,
    );
  }
  return value;
}

function outputIdentifier(value: unknown, path: string): string {
  if (
    typeof value !== 'string' ||
    value.length > MAX_OUTPUT_ID_LENGTH ||
    !ID_PATTERN.test(value)
  ) {
    throw invalidDocument(
      `${path} must use 1-${MAX_OUTPUT_ID_LENGTH} ASCII letters, digits, "_" or "-"`,
    );
  }
  return value;
}

function edgeIdentifier(value: unknown, path: string): string {
  if (typeof value !== 'string' || !EDGE_ID_PATTERN.test(value)) {
    throw invalidDocument(
      `${path} must be a printable 1-${MAX_EDGE_ID_LENGTH} byte topology ID`,
    );
  }
  return value;
}

function distinct(values: readonly string[], path: string): void {
  if (new Set(values).size !== values.length) {
    throw new CadError('duplicate_id', `${path} contains duplicate IDs`, {
      path,
    });
  }
}

function booleanOperation(value: unknown, path: string): CadBooleanOperation {
  if (
    typeof value !== 'string' ||
    !BOOLEAN_OPERATIONS.includes(value as CadBooleanOperation)
  ) {
    throw invalidDocument(
      `${path} must be one of ${BOOLEAN_OPERATIONS.join(', ')}`,
    );
  }
  return value as CadBooleanOperation;
}

function curveKind(value: unknown, path: string): CadCurveKind {
  if (
    typeof value !== 'string' ||
    !CURVE_KINDS.includes(value as CadCurveKind)
  ) {
    throw invalidDocument(`${path} must be one of ${CURVE_KINDS.join(', ')}`);
  }
  return value as CadCurveKind;
}

function edgeReference(value: unknown, path: string): CadEdgeReference {
  const reference = objectValue(value, path);
  assertExactKeys(reference, ['edgeId', 'signature'], path);
  const signature = objectValue(reference.signature, `${path}.signature`);
  assertExactKeys(
    signature,
    ['length', 'center', 'curveKind'],
    `${path}.signature`,
  );
  const length = finiteNumber(signature.length, `${path}.signature.length`);
  if (length <= 0) {
    throw new CadError(
      'invalid_parameter',
      `${path}.signature.length must be greater than 0`,
      { path: `${path}.signature.length`, value: length },
    );
  }
  return {
    edgeId: edgeIdentifier(reference.edgeId, `${path}.edgeId`),
    signature: {
      length,
      center: finiteVec3(signature.center, `${path}.signature.center`),
      curveKind: curveKind(
        signature.curveKind,
        `${path}.signature.curveKind`,
      ),
    },
  };
}

function edgeReferences(value: unknown, path: string): readonly CadEdgeReference[] {
  const entries = arrayValue(value, path);
  checkLength(entries.length, 1, MAX_SELECTION, path, 'limit_exceeded');
  const references = entries.map((entry, index) =>
    edgeReference(entry, `${path}[${index}]`),
  );
  distinct(
    references.map((reference) => reference.edgeId),
    path,
  );
  return references;
}

function featureParameterKeys(kind: CadFeatureKind): readonly string[] {
  switch (kind) {
    case 'box':
      return ['size', 'origin'];
    case 'cylinder':
      return ['radius', 'height', 'origin'];
    case 'cone':
      return ['baseRadius', 'topRadius', 'height', 'origin'];
    case 'sphere':
      return ['radius', 'center'];
    case 'torus':
      return ['majorRadius', 'minorRadius', 'center'];
    case 'boolean':
      return ['operation', 'target', 'tools'];
    case 'translate':
      return ['source', 'offset'];
    case 'rotate':
      return ['source', 'origin', 'axis', 'angleRadians'];
    case 'scale':
      return ['source', 'center', 'factor'];
    case 'fillet':
      return ['source', 'radius', 'edges'];
    case 'chamfer':
      return ['source', 'distance', 'edges'];
  }
}

/** Parameter keys accepted by `applyParameterPatch` for a feature kind. */
export function cadFeatureParameterKeys(
  kind: CadFeatureKind,
): readonly string[] {
  return featureParameterKeys(kind);
}

function parseFeature(value: unknown, path: string): CadFeature {
  const feature = objectValue(value, path);
  if (typeof feature.kind !== 'string') {
    throw invalidDocument(`${path}.kind is required`);
  }
  const kind = feature.kind;
  if (!isFeatureKind(kind)) {
    throw invalidDocument(
      `${path}.kind is not supported by exact CAD protocol v1: ${kind}`,
    );
  }
  assertExactKeys(feature, ['id', 'kind', ...featureParameterKeys(kind)], path);
  const id = identifier(feature.id, `${path}.id`);
  switch (kind) {
    case 'box':
      return {
        id,
        kind,
        size: sizeVec3(feature.size, `${path}.size`),
        origin: vec3(feature.origin, `${path}.origin`),
      };
    case 'cylinder':
      return {
        id,
        kind,
        radius: positiveDimension(feature.radius, `${path}.radius`),
        height: positiveDimension(feature.height, `${path}.height`),
        origin: vec3(feature.origin, `${path}.origin`),
      };
    case 'cone': {
      const baseRadius = nonNegativeDimension(
        feature.baseRadius,
        `${path}.baseRadius`,
      );
      const topRadius = nonNegativeDimension(
        feature.topRadius,
        `${path}.topRadius`,
      );
      if (baseRadius === topRadius) {
        throw new CadError(
          'invalid_parameter',
          `${path} cone radii must differ`,
          { path, baseRadius, topRadius },
        );
      }
      return {
        id,
        kind,
        baseRadius,
        topRadius,
        height: positiveDimension(feature.height, `${path}.height`),
        origin: vec3(feature.origin, `${path}.origin`),
      };
    }
    case 'sphere':
      return {
        id,
        kind,
        radius: positiveDimension(feature.radius, `${path}.radius`),
        center: vec3(feature.center, `${path}.center`),
      };
    case 'torus': {
      const majorRadius = positiveDimension(
        feature.majorRadius,
        `${path}.majorRadius`,
      );
      const minorRadius = positiveDimension(
        feature.minorRadius,
        `${path}.minorRadius`,
      );
      if (majorRadius <= minorRadius) {
        throw new CadError(
          'invalid_parameter',
          `${path}.majorRadius must exceed minorRadius`,
          { path, majorRadius, minorRadius },
        );
      }
      return {
        id,
        kind,
        majorRadius,
        minorRadius,
        center: vec3(feature.center, `${path}.center`),
      };
    }
    case 'boolean': {
      const target = identifier(feature.target, `${path}.target`);
      const values = arrayValue(feature.tools, `${path}.tools`);
      checkLength(values.length, 1, MAX_SELECTION, `${path}.tools`, 'limit_exceeded');
      const tools = values.map((tool, index) =>
        identifier(tool, `${path}.tools[${index}]`),
      );
      distinct(tools, `${path}.tools`);
      if (tools.includes(target)) {
        throw new CadError(
          'invalid_parameter',
          `${path}.tools must not include the target`,
          { path, target },
        );
      }
      return {
        id,
        kind,
        operation: booleanOperation(
          feature.operation,
          `${path}.operation`,
        ),
        target,
        tools,
      };
    }
    case 'translate':
      return {
        id,
        kind,
        source: identifier(feature.source, `${path}.source`),
        offset: vec3(feature.offset, `${path}.offset`),
      };
    case 'rotate': {
      const axis = vec3(feature.axis, `${path}.axis`);
      if (axis[0] === 0 && axis[1] === 0 && axis[2] === 0) {
        throw new CadError(
          'invalid_parameter',
          `${path}.axis must be nonzero`,
          { path },
        );
      }
      return {
        id,
        kind,
        source: identifier(feature.source, `${path}.source`),
        origin: vec3(feature.origin, `${path}.origin`),
        axis,
        angleRadians: transformScalar(
          feature.angleRadians,
          `${path}.angleRadians`,
          false,
        ),
      };
    }
    case 'scale':
      return {
        id,
        kind,
        source: identifier(feature.source, `${path}.source`),
        center: vec3(feature.center, `${path}.center`),
        factor: transformScalar(feature.factor, `${path}.factor`, true),
      };
    case 'fillet':
      return {
        id,
        kind,
        source: identifier(feature.source, `${path}.source`),
        radius: positiveDimension(feature.radius, `${path}.radius`),
        edges: edgeReferences(feature.edges, `${path}.edges`),
      };
    case 'chamfer':
      return {
        id,
        kind,
        source: identifier(feature.source, `${path}.source`),
        distance: positiveDimension(feature.distance, `${path}.distance`),
        edges: edgeReferences(feature.edges, `${path}.edges`),
      };
  }
}

function isFeatureKind(value: string): value is CadFeatureKind {
  return (
    value === 'box' ||
    value === 'cylinder' ||
    value === 'cone' ||
    value === 'sphere' ||
    value === 'torus' ||
    value === 'boolean' ||
    value === 'translate' ||
    value === 'rotate' ||
    value === 'scale' ||
    value === 'fillet' ||
    value === 'chamfer'
  );
}

/** Feature IDs in the exact order the DAG makes them available.
 *
 * Ties are broken by document position, never by object or Set iteration, so
 * identical documents always compile to identical command sequences.
 *
 * Missing references and cycles are rejected with a typed `CadError`.
 */
export function featureDependencies(feature: CadFeature): readonly string[] {
  switch (feature.kind) {
    case 'box':
    case 'cylinder':
    case 'cone':
    case 'sphere':
    case 'torus':
      return [];
    case 'boolean':
      return [feature.target, ...feature.tools];
    case 'translate':
    case 'rotate':
    case 'scale':
    case 'fillet':
    case 'chamfer':
      return [feature.source];
  }
}

export function topologicalFeatureOrder(
  features: readonly CadFeature[],
): readonly string[] {
  const byId = new Map<string, CadFeature>();
  for (const feature of features) {
    if (byId.has(feature.id)) {
      throw new CadError(
        'duplicate_id',
        `duplicate feature ID: ${feature.id}`,
        { featureId: feature.id },
      );
    }
    byId.set(feature.id, feature);
  }

  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const feature of features) {
    indegree.set(feature.id, 0);
    dependents.set(feature.id, []);
  }
  for (const feature of features) {
    for (const dependency of featureDependencies(feature)) {
      if (!byId.has(dependency)) {
        throw new CadError(
          'dangling_dependency',
          `${feature.id} depends on missing feature ${dependency}`,
          { featureId: feature.id, dependency },
        );
      }
      indegree.set(feature.id, (indegree.get(feature.id) ?? 0) + 1);
      const list = dependents.get(dependency);
      if (list === undefined) {
        throw invalidDocument(`internal dependency index is missing ${dependency}`);
      }
      list.push(feature.id);
    }
  }

  const order: string[] = [];
  const emitted = new Set<string>();
  for (let step = 0; step < features.length; step += 1) {
    let next: CadFeature | undefined;
    for (const feature of features) {
      if (!emitted.has(feature.id) && indegree.get(feature.id) === 0) {
        next = feature;
        break;
      }
    }
    if (next === undefined) {
      const remaining = new Set(
        features
          .filter((feature) => !emitted.has(feature.id))
          .map((feature) => feature.id),
      );
      const cycle = findCyclePath(byId, remaining);
      throw new CadError(
        'dependency_cycle',
        `dependency cycle: ${cycle.join(' -> ')}`,
        { cycle },
      );
    }
    emitted.add(next.id);
    order.push(next.id);
    for (const dependent of dependents.get(next.id) ?? []) {
      indegree.set(dependent, (indegree.get(dependent) ?? 0) - 1);
    }
  }
  return order;
}

function findCyclePath(
  byId: ReadonlyMap<string, CadFeature>,
  remaining: ReadonlySet<string>,
): readonly string[] {
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string): readonly string[] | null => {
    state.set(id, 1);
    stack.push(id);
    const feature = byId.get(id);
    if (feature === undefined) {
      return null;
    }
    for (const dependency of featureDependencies(feature)) {
      if (!remaining.has(dependency)) {
        continue;
      }
      const status = state.get(dependency) ?? 0;
      if (status === 0) {
        const found = visit(dependency);
        if (found !== null) {
          return found;
        }
      } else if (status === 1) {
        const start = stack.indexOf(dependency);
        return [...stack.slice(start), dependency];
      }
    }
    state.set(id, 2);
    stack.pop();
    return null;
  };
  for (const id of remaining) {
    if ((state.get(id) ?? 0) === 0) {
      const found = visit(id);
      if (found !== null) {
        return found;
      }
    }
  }
  // Kahn's algorithm guarantees a cycle here; fall back to a stable listing.
  return [...remaining];
}

/** Validate unknown JSON and return a fresh typed document.
 *
 * Unknown fields, unsupported versions, unsupported feature kinds and values
 * outside the kernel protocol bounds are rejected. The input is never mutated.
 */
export function parseCadDocument(input: unknown): CadDocument {
  const root = objectValue(input, '$');
  assertExactKeys(root, ['version', 'units', 'features', 'outputs'], '$');
  if (root.version !== CAD_DOCUMENT_VERSION) {
    throw new CadError(
      'unsupported_version',
      `unsupported exact CAD document version: ${String(root.version)}`,
      { version: root.version },
    );
  }
  if (root.units !== CAD_UNITS) {
    throw new CadError(
      'unsupported_version',
      `units must be ${CAD_UNITS}`,
      { units: root.units },
    );
  }

  const rawFeatures = arrayValue(root.features, '$.features');
  checkLength(
    rawFeatures.length,
    1,
    MAX_FEATURES,
    '$.features',
    'limit_exceeded',
  );
  const features = rawFeatures.map((value, index) =>
    parseFeature(value, `$.features[${index}]`),
  );
  distinct(
    features.map((feature) => feature.id),
    '$.features',
  );

  const rawOutputs = arrayValue(root.outputs, '$.outputs');
  checkLength(rawOutputs.length, 1, MAX_OUTPUTS, '$.outputs', 'limit_exceeded');
  const outputs = rawOutputs.map((value, index) => {
    const path = `$.outputs[${index}]`;
    const output = objectValue(value, path);
    assertExactKeys(output, ['id', 'featureId'], path);
    return {
      id: outputIdentifier(output.id, `${path}.id`),
      featureId: identifier(output.featureId, `${path}.featureId`),
    };
  });
  distinct(
    outputs.map((output) => output.id),
    '$.outputs',
  );
  const outputFeatures = new Set<string>();
  for (const output of outputs) {
    if (outputFeatures.has(output.featureId)) {
      throw new CadError(
        'invalid_output',
        `feature ${output.featureId} has more than one output node`,
        { featureId: output.featureId, outputId: output.id },
      );
    }
    outputFeatures.add(output.featureId);
  }

  const featureIds = new Set(features.map((feature) => feature.id));
  for (const output of outputs) {
    if (!featureIds.has(output.featureId)) {
      throw new CadError(
        'dangling_dependency',
        `output ${output.id} references missing feature ${output.featureId}`,
        { outputId: output.id, featureId: output.featureId },
      );
    }
  }

  // Validates missing dependencies and cycles, including dependencies that
  // were added by a parameter patch.
  topologicalFeatureOrder(features);

  return {
    version: CAD_DOCUMENT_VERSION,
    units: CAD_UNITS,
    features,
    outputs,
  };
}
