/** Typed, immutable parameter patches.
 *
 * A patch can change parameters and explicit references, but never a stable
 * feature ID or a feature kind. The whole document is revalidated after the
 * merge, so a patch that introduces a missing dependency or a cycle is
 * rejected without touching the input document.
 */
import {
  compileDocument,
  type CadCompileOptions,
  type CadCompilePlan,
} from './compile.ts';
import { CadError } from './errors.ts';
import {
  cadFeatureParameterKeys,
  parseCadDocument,
  type CadDocument,
  type CadFeature,
  type CadFeatureKind,
  type CadFeatureParamsMap,
} from './schema.ts';

export interface CadParameterPatchFor<K extends CadFeatureKind> {
  readonly kind: K;
  readonly featureId: string;
  readonly params: Partial<CadFeatureParamsMap[K]>;
}

export type CadParameterPatch = {
  [K in CadFeatureKind]: CadParameterPatchFor<K>;
}[CadFeatureKind];

/** Return a new validated document. The input document is not mutated. */
export function applyParameterPatch(
  document: CadDocument,
  patch: CadParameterPatch,
): CadDocument {
  const current = parseCadDocument(document);
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    throw new CadError('invalid_parameter', 'patch must be an object');
  }
  for (const key of Object.keys(patch)) {
    if (!['kind', 'featureId', 'params'].includes(key)) {
      throw new CadError(
        'invalid_parameter',
        `patch field is not supported: ${key}`,
      );
    }
  }
  if (typeof patch.featureId !== 'string') {
    throw new CadError('invalid_parameter', 'patch.featureId must be a string');
  }
  const feature = current.features.find(
    (candidate) => candidate.id === patch.featureId,
  );
  if (feature === undefined) {
    throw new CadError(
      'feature_not_found',
      `patch references missing feature: ${patch.featureId}`,
      { featureId: patch.featureId },
    );
  }
  if (patch.kind !== feature.kind) {
    throw new CadError(
      'invalid_parameter',
      `patch kind ${String(patch.kind)} does not match ${feature.kind}`,
      { featureId: feature.id, kind: patch.kind, actualKind: feature.kind },
    );
  }
  if (
    typeof patch.params !== 'object' ||
    patch.params === null ||
    Array.isArray(patch.params)
  ) {
    throw new CadError('invalid_parameter', 'patch.params must be an object');
  }
  const allowed = cadFeatureParameterKeys(feature.kind);
  const parameterKeys = Object.keys(patch.params);
  if (parameterKeys.length === 0) {
    throw new CadError(
      'invalid_parameter',
      'patch.params must change at least one parameter',
    );
  }
  for (const key of parameterKeys) {
    if (!allowed.includes(key)) {
      throw new CadError(
        'invalid_parameter',
        `parameter ${key} is not supported for ${feature.kind}`,
        { featureId: feature.id, parameter: key },
      );
    }
  }

  const nextFeature = {
    ...feature,
    ...patch.params,
    id: feature.id,
    kind: feature.kind,
  } as CadFeature;
  const next: CadDocument = {
    version: current.version,
    units: current.units,
    features: current.features.map((candidate) =>
      candidate.id === feature.id ? nextFeature : candidate,
    ),
    outputs: current.outputs,
  };
  return parseCadDocument(next);
}

/** Patch and recompile in one call. Compilation never sees the old document. */
export function patchAndCompile(
  document: CadDocument,
  patch: CadParameterPatch,
  options: CadCompileOptions = {},
): { readonly document: CadDocument; readonly plan: CadCompilePlan } {
  const patched = applyParameterPatch(document, patch);
  return { document: patched, plan: compileDocument(patched, options) };
}
