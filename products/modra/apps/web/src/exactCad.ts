/** Browser-side types and projections for exact CAD document v1.
 *
 * The document format and every measurement field below mirror
 * `products/modra/cad` and the exact CAD HTTP contract. This module does not
 * validate the whole document: the server owns that authority and returns a
 * typed error. It only normalizes the response and builds the small, typed
 * parameter patch that the feature form can safely send.
 */

export const EXACT_CAD_DOCUMENT_VERSION = 1 as const;
export const EXACT_CAD_UNITS = 'mm' as const;

export type ExactCadVec3 = readonly [number, number, number];

export type ExactCadFeatureKind =
  | 'box'
  | 'cylinder'
  | 'cone'
  | 'sphere'
  | 'torus'
  | 'boolean'
  | 'translate'
  | 'rotate'
  | 'scale'
  | 'fillet'
  | 'chamfer';

export type ExactCadFeature = {
  readonly id: string;
  readonly kind: string;
  readonly [key: string]: unknown;
};

export type ExactCadOutputDefinition = {
  readonly id: string;
  readonly featureId: string;
};

export type ExactCadDocument = {
  readonly version: typeof EXACT_CAD_DOCUMENT_VERSION;
  readonly units: typeof EXACT_CAD_UNITS;
  readonly features: readonly ExactCadFeature[];
  readonly outputs: readonly ExactCadOutputDefinition[];
};

export type ExactCadInspection = {
  readonly valid: boolean;
  readonly kind: string;
  readonly volume: number;
  readonly area: number;
  readonly center_of_mass: ExactCadVec3;
  readonly bounds: {
    readonly min: ExactCadVec3;
    readonly max: ExactCadVec3;
  };
  readonly topology: {
    readonly faces: number;
    readonly edges: number;
    readonly vertices: number;
  };
};

export type ExactCadOutput = {
  readonly outputId: string;
  readonly featureId: string;
  readonly inspection: ExactCadInspection;
};

export type ExactCadResponse = {
  projectId: string;
  revision: number;
  document: ExactCadDocument | null;
  outputs: unknown;
};

/** Convert the project API envelope into the workbench's display model. The
 * server returns only measurements from a validated exact replay. */
export function decodeExactCadView(value:unknown):ExactCadResponse {
  if(!isRecord(value)||typeof value.projectId!=='string'||
    typeof value.revision!=='number'||!Number.isSafeInteger(value.revision)||
    (value.source!=='v1'&&value.source!=='v2'))throw new Error('精确 CAD 版本响应无效');
  const snapshot=value.exactCad;
  if(snapshot===null)return {projectId:value.projectId,revision:value.revision,document:null,outputs:[]};
  if(!isRecord(snapshot)||snapshot.schemaVersion!==1||!isRecord(snapshot.document)||
    !Array.isArray(snapshot.outputs))throw new Error('精确 CAD 文档响应无效');
  const outputs=snapshot.outputs.map((output:unknown)=>{
    if(!isRecord(output)||output.exact!==true)throw new Error('精确 CAD 输出无效');
    return {outputId:output.outputId,featureId:output.featureId,inspection:{
      valid:true,kind:output.kind,volume:output.volumeMm3,area:output.areaMm2,
      center_of_mass:output.centerOfMassMm,bounds:output.bounds,topology:output.topology
    }};
  });
  return {projectId:value.projectId,revision:value.revision,
    document:snapshot.document as unknown as ExactCadDocument,outputs};
}

export type ExactCadFeaturePatch = {
  readonly kind: ExactCadFeatureKind;
  readonly featureId: string;
  readonly params: Record<string, unknown>;
};

type ExactCadNumberField = {
  readonly key: string;
  readonly label: string;
  readonly type: 'number';
  readonly step: number;
  readonly min?: number;
  readonly max?: number;
  readonly unit?: string;
};

type ExactCadVectorField = {
  readonly key: string;
  readonly label: string;
  readonly type: 'vec3';
  readonly step: number;
  readonly min?: number;
  readonly max?: number;
  readonly unit?: string;
};

type ExactCadSelectField = {
  readonly key: string;
  readonly label: string;
  readonly type: 'select';
  readonly options: readonly { readonly value: string; readonly label: string }[];
};

type ExactCadFeatureField = {
  readonly key: string;
  readonly label: string;
  readonly type: 'feature';
};

type ExactCadFeaturesField = {
  readonly key: string;
  readonly label: string;
  readonly type: 'features';
  readonly minimum: number;
};

type ExactCadEdgesField = {
  readonly key: string;
  readonly label: string;
  readonly type: 'edges';
};

export type ExactCadParameterField =
  | ExactCadNumberField
  | ExactCadVectorField
  | ExactCadSelectField
  | ExactCadFeatureField
  | ExactCadFeaturesField
  | ExactCadEdgesField;

const MAX_DIMENSION = 1_000_000;
const MAX_COORDINATE = 1_000_000;
const MAX_TRANSFORM_SCALAR = 1_000_000;
const MIN_POSITIVE = 0.000001;

const featureLabels: Record<ExactCadFeatureKind, string> = {
  box: '立方体',
  cylinder: '圆柱体',
  cone: '圆锥体',
  sphere: '球体',
  torus: '圆环',
  boolean: '布尔',
  translate: '平移',
  rotate: '旋转',
  scale: '缩放',
  fillet: '圆角',
  chamfer: '倒角',
};

export function exactCadFeatureLabel(kind: string): string {
  return Object.prototype.hasOwnProperty.call(featureLabels, kind)
    ? featureLabels[kind as ExactCadFeatureKind]
    : kind;
}

function positiveDimension(key: string, label: string): ExactCadNumberField {
  return {
    key,
    label,
    type: 'number',
    step: 0.5,
    min: MIN_POSITIVE,
    max: MAX_DIMENSION,
    unit: 'mm',
  };
}

function nonNegativeDimension(key: string, label: string): ExactCadNumberField {
  return {
    key,
    label,
    type: 'number',
    step: 0.5,
    min: 0,
    max: MAX_DIMENSION,
    unit: 'mm',
  };
}

function coordinateVector(key: string, label: string): ExactCadVectorField {
  return {
    key,
    label,
    type: 'vec3',
    step: 1,
    min: -MAX_COORDINATE,
    max: MAX_COORDINATE,
    unit: 'mm',
  };
}

function scalar(
  key: string,
  label: string,
  step: number,
  minimum: number,
  maximum: number,
): ExactCadNumberField {
  const field: ExactCadNumberField = {
    key,
    label,
    type: 'number',
    step,
    min: minimum,
    max: maximum,
  };
  return field;
}

/** Typed fields for the parameter subset accepted by `applyParameterPatch`.
 *
 * Edge references stay visible but read-only. They carry measured signatures
 * and changing them from a bare form would let an old edge ID silently select
 * different geometry; the JSON document remains the full-authoring fallback.
 */
export function exactCadParameterFields(
  feature: Pick<ExactCadFeature, 'kind'>,
): readonly ExactCadParameterField[] {
  switch (feature.kind) {
    case 'box':
      return [
        {
          key: 'size',
          label: '尺寸',
          type: 'vec3',
          step: 0.5,
          min: MIN_POSITIVE,
          max: MAX_DIMENSION,
          unit: 'mm',
        },
        coordinateVector('origin', '原点'),
      ];
    case 'cylinder':
      return [
        positiveDimension('radius', '半径'),
        positiveDimension('height', '高度'),
        coordinateVector('origin', '原点'),
      ];
    case 'cone':
      return [
        nonNegativeDimension('baseRadius', '底部半径'),
        nonNegativeDimension('topRadius', '顶部半径'),
        positiveDimension('height', '高度'),
        coordinateVector('origin', '原点'),
      ];
    case 'sphere':
      return [
        positiveDimension('radius', '半径'),
        coordinateVector('center', '中心'),
      ];
    case 'torus':
      return [
        positiveDimension('majorRadius', '主半径'),
        positiveDimension('minorRadius', '截面半径'),
        coordinateVector('center', '中心'),
      ];
    case 'boolean':
      return [
        {
          key: 'operation',
          label: '运算',
          type: 'select',
          options: [
            {value: 'union', label: '并集'},
            {value: 'subtract', label: '差集'},
            {value: 'intersect', label: '交集'},
          ],
        },
        {key: 'target', label: '目标特征', type: 'feature'},
        {key: 'tools', label: '工具特征', type: 'features', minimum: 1},
      ];
    case 'translate':
      return [
        {key: 'source', label: '源特征', type: 'feature'},
        coordinateVector('offset', '偏移'),
      ];
    case 'rotate':
      return [
        {key: 'source', label: '源特征', type: 'feature'},
        coordinateVector('origin', '旋转中心'),
        coordinateVector('axis', '旋转轴'),
        scalar('angleRadians', '角度 rad', 0.01, -MAX_TRANSFORM_SCALAR, MAX_TRANSFORM_SCALAR),
      ];
    case 'scale':
      return [
        {key: 'source', label: '源特征', type: 'feature'},
        coordinateVector('center', '缩放中心'),
        scalar('factor', '比例', 0.1, MIN_POSITIVE, MAX_TRANSFORM_SCALAR),
      ];
    case 'fillet':
      return [
        {key: 'source', label: '源特征', type: 'feature'},
        positiveDimension('radius', '半径'),
        {key: 'edges', label: '边引用', type: 'edges'},
      ];
    case 'chamfer':
      return [
        {key: 'source', label: '源特征', type: 'feature'},
        positiveDimension('distance', '距离'),
        {key: 'edges', label: '边引用', type: 'edges'},
      ];
    default:
      return [];
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readVec3(value: unknown): ExactCadVec3 {
  if (Array.isArray(value) && value.length === 3) {
    const [x, y, z] = value;
    if (
      typeof x === 'number' &&
      Number.isFinite(x) &&
      typeof y === 'number' &&
      Number.isFinite(y) &&
      typeof z === 'number' &&
      Number.isFinite(z)
    ) {
      return [x, y, z];
    }
  }
  return [0, 0, 0];
}

function cloneVec3(value: unknown): ExactCadVec3 {
  const [x, y, z] = readVec3(value);
  return [x, y, z];
}

export function readExactCadFeatureDraft(
  feature: ExactCadFeature,
): Record<string, unknown> {
  const draft: Record<string, unknown> = {};
  for (const field of exactCadParameterFields(feature)) {
    if (field.type === 'edges') continue;
    const current = feature[field.key];
    switch (field.type) {
      case 'number':
        draft[field.key] = finiteNumber(current) ?? 0;
        break;
      case 'vec3':
        draft[field.key] = cloneVec3(current);
        break;
      case 'select':
        draft[field.key] =
          typeof current === 'string' && field.options.some(option => option.value === current)
            ? current
            : field.options[0]?.value ?? '';
        break;
      case 'feature':
        draft[field.key] = typeof current === 'string' ? current : '';
        break;
      case 'features':
        draft[field.key] = Array.isArray(current)
          ? current.filter((entry): entry is string => typeof entry === 'string')
          : [];
        break;
    }
  }
  return draft;
}

function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}

function validateFieldValue(
  field: Exclude<ExactCadParameterField, {type: 'edges'}>,
  value: unknown,
): unknown {
  switch (field.type) {
    case 'number': {
      const number = finiteNumber(value);
      if (number === null) throw new Error(`${field.label}必须是有限数字`);
      if (field.min !== undefined && number < field.min)
        throw new Error(`${field.label}不能小于 ${field.min}`);
      if (field.max !== undefined && number > field.max)
        throw new Error(`${field.label}不能大于 ${field.max}`);
      return number;
    }
    case 'vec3': {
      if (!Array.isArray(value) || value.length !== 3)
        throw new Error(`${field.label}需要三个坐标值`);
      return value.map((entry, index) => {
        const number = finiteNumber(entry);
        if (number === null) throw new Error(`${field.label} ${'XYZ'[index]} 必须是有限数字`);
        if (field.min !== undefined && number < field.min)
          throw new Error(`${field.label}不能小于 ${field.min}`);
        if (field.max !== undefined && number > field.max)
          throw new Error(`${field.label}不能大于 ${field.max}`);
        return number;
      });
    }
    case 'select':
      if (typeof value !== 'string' || !field.options.some(option => option.value === value))
        throw new Error(`${field.label}不在允许的选项中`);
      return value;
    case 'feature':
      if (!validIdentifier(value)) throw new Error(`${field.label}必须是特征 ID`);
      return value;
    case 'features': {
      if (!Array.isArray(value))
        throw new Error(`${field.label}必须是特征 ID 列表`);
      const ids = value.map(entry => {
        if (!validIdentifier(entry)) throw new Error(`${field.label}包含无效特征 ID`);
        return entry;
      });
      if (ids.length < field.minimum)
        throw new Error(`${field.label}至少需要 ${field.minimum} 个特征`);
      if (ids.length > 32) throw new Error(`${field.label}最多包含 32 个特征`);
      if (new Set(ids).size !== ids.length)
        throw new Error(`${field.label}包含重复特征`);
      return ids;
    }
  }
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Build a PATCH body containing only parameters that actually changed.
 *
 * Returns `null` when the draft matches the feature. Validation here is only
 * the typed field's local range; the exact CAD library still validates the
 * whole dependency graph and geometry semantics on the server.
 */
export function buildExactCadFeaturePatch(
  feature: ExactCadFeature,
  draft: Record<string, unknown>,
): ExactCadFeaturePatch | null {
  const params: Record<string, unknown> = {};
  for (const field of exactCadParameterFields(feature)) {
    if (field.type === 'edges') continue;
    const value = validateFieldValue(field, draft[field.key]);
    if (!sameValue(value, feature[field.key])) params[field.key] = value;
  }
  if (!Object.keys(params).length) return null;
  return {
    kind: feature.kind as ExactCadFeatureKind,
    featureId: feature.id,
    params,
  };
}

export function emptyExactCadDocument(): ExactCadDocument {
  return {
    version: EXACT_CAD_DOCUMENT_VERSION,
    units: EXACT_CAD_UNITS,
    features: [],
    outputs: [],
  };
}

export function formatExactCadDocument(document: ExactCadDocument | null): string {
  return JSON.stringify(document ?? emptyExactCadDocument(), null, 2);
}

/** Parse the JSON text area without inventing a second document language.
 *
 * The server validates version, units, feature kinds, IDs, dependencies and
 * limits. This function only distinguishes malformed JSON from a JSON value
 * that cannot be a document object.
 */
export function parseExactCadDocumentText(text: string): Record<string, unknown> {
  if (!text.trim()) throw new Error('JSON 文档不能为空');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`JSON 语法错误：${(error as Error).message}`);
  }
  if (!isRecord(parsed)) throw new Error('JSON 文档必须是对象');
  return parsed;
}

function outputFeatureHint(
  document: ExactCadDocument | null,
  outputId: string,
): string | undefined {
  return document?.outputs.find(output => output.id === outputId)?.featureId;
}

function readVec3Field(value: unknown, label: string): ExactCadVec3 {
  const numbers = Array.isArray(value) && value.length === 3
    ? value.map(entry => finiteNumber(entry))
    : [];
  if (numbers.length !== 3 || numbers.some(entry => entry === null))
    throw new Error(`精确输出 ${label} 坐标格式不正确`);
  return [numbers[0]!, numbers[1]!, numbers[2]!];
}

function readCount(value: unknown, label: string): number {
  const number = finiteNumber(value);
  if (number === null || number < 0 || !Number.isInteger(number))
    throw new Error(`精确输出 ${label} 计数格式不正确`);
  return number;
}

function readInspection(value: unknown, label: string): ExactCadInspection {
  if (!isRecord(value)) throw new Error(`精确输出 ${label} 缺少测量结果`);
  const volume = finiteNumber(value.volume);
  const area = finiteNumber(value.area);
  if (volume === null || volume < 0 || area === null || area < 0)
    throw new Error(`精确输出 ${label} 体积或面积格式不正确`);
  if (typeof value.valid !== 'boolean' || typeof value.kind !== 'string')
    throw new Error(`精确输出 ${label} 缺少有效状态`);
  const bounds = isRecord(value.bounds) ? value.bounds : null;
  if (!bounds) throw new Error(`精确输出 ${label} 缺少包围盒`);
  const topology = isRecord(value.topology) ? value.topology : null;
  if (!topology) throw new Error(`精确输出 ${label} 缺少拓扑计数`);
  return {
    valid: value.valid,
    kind: value.kind,
    volume,
    area,
    center_of_mass: readVec3Field(value.center_of_mass, `${label} 质心`),
    bounds: {
      min: readVec3Field(bounds.min, `${label} 包围盒最小值`),
      max: readVec3Field(bounds.max, `${label} 包围盒最大值`),
    },
    topology: {
      faces: readCount(topology.faces, `${label} 面`),
      edges: readCount(topology.edges, `${label} 边`),
      vertices: readCount(topology.vertices, `${label} 顶点`),
    },
  };
}

function readOutput(
  value: unknown,
  label: string,
  outputIdHint: string | undefined,
  document: ExactCadDocument | null,
): ExactCadOutput {
  if (!isRecord(value)) throw new Error(`精确输出 ${label} 格式不正确`);
  const inspection = value.inspection === undefined
    ? readInspection(value, label)
    : readInspection(value.inspection, label);
  const outputId =
    typeof value.outputId === 'string' && value.outputId ? value.outputId : outputIdHint;
  if (!outputId) throw new Error(`精确输出 ${label} 缺少 outputId`);
  const featureId =
    typeof value.featureId === 'string' && value.featureId
      ? value.featureId
      : outputFeatureHint(document, outputId) ?? outputId;
  return {outputId, featureId, inspection};
}

/** Normalize the documented exact replay outputs.
 *
 * The HTTP contract allows an array (library replay order) or a record keyed
 * by output ID. Record values may be the full replay output or the inspection
 * object itself. Ambiguous array entries without an ID are rejected instead
 * of inventing an output identity.
 */
export function normalizeExactCadOutputs(
  value: unknown,
  document: ExactCadDocument | null,
): ExactCadOutput[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    return value.map((entry, index) => {
      const definition = document?.outputs[index];
      return readOutput(
        entry,
        `outputs[${index}]`,
        definition?.id,
        document,
      );
    });
  }
  if (!isRecord(value)) throw new Error('精确输出必须是数组或按输出 ID 索引的对象');

  const entries = Object.entries(value);
  const order = new Map(document?.outputs.map((output, index) => [output.id, index]) ?? []);
  entries.sort(([left], [right]) => {
    const leftIndex = order.get(left) ?? Number.MAX_SAFE_INTEGER;
    const rightIndex = order.get(right) ?? Number.MAX_SAFE_INTEGER;
    return leftIndex === rightIndex ? 0 : leftIndex - rightIndex;
  });
  return entries.map(([outputId, entry]) => readOutput(entry, outputId, outputId, document));
}

export function formatMeasurement(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (Object.is(value, -0)) return '0';
  const absolute = Math.abs(value);
  if (absolute !== 0 && (absolute < 0.001 || absolute >= 1_000_000))
    return value.toExponential(4);
  return new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 6}).format(value);
}

export function formatMeasurementVector(value: ExactCadVec3): string {
  return value.map(entry => formatMeasurement(entry)).join(', ');
}

export function exactCadStepFileName(outputId: string, revision: number): string {
  const safe = outputId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'output';
  return `exact-${safe}-r${revision}.step`;
}
