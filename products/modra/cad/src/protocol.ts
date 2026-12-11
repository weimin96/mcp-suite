/** Wire-level types for `modra-cad-kernel` protocol v1.
 *
 * Field names here are the kernel's snake_case names on purpose. The feature
 * document uses camelCase; `compile.ts` is the single translation boundary.
 */
import type {
  CadBooleanOperation,
  CadCurveKind,
  Vec3,
} from './schema.ts';

export interface CadCliRequest {
  version: 1;
  commands: CadCliCommand[];
}

/** Exact output tessellation. Tolerances are absolute chordal deflection in
 * millimeters and angular deflection in radians. */
export interface CadTessellationRequest {
  op: 'tessellate';
  id: string;
  linear_deflection: number;
  angular_deflection: number;
}

export type CadCliCommand =
  | { op: 'kernel_info' }
  | { op: 'box'; id: string; size: Vec3; origin: Vec3 }
  | {
      op: 'cylinder';
      id: string;
      radius: number;
      height: number;
      origin: Vec3;
    }
  | {
      op: 'cone';
      id: string;
      base_radius: number;
      top_radius: number;
      height: number;
      origin: Vec3;
    }
  | { op: 'sphere'; id: string; radius: number; center: Vec3 }
  | {
      op: 'torus';
      id: string;
      major_radius: number;
      minor_radius: number;
      center: Vec3;
    }
  | {
      op: 'boolean';
      id: string;
      operation: CadBooleanOperation;
      target: string;
      tools: string[];
    }
  | {
      op: 'fillet';
      id: string;
      source: string;
      edges: string[];
      radius: number;
    }
  | {
      op: 'chamfer';
      id: string;
      source: string;
      edges: string[];
      distance: number;
    }
  | { op: 'translate'; id: string; source: string; offset: Vec3 }
  | {
      op: 'rotate';
      id: string;
      source: string;
      origin: Vec3;
      axis: Vec3;
      angle_radians: number;
    }
  | {
      op: 'scale';
      id: string;
      source: string;
      center: Vec3;
      factor: number;
    }
  | { op: 'distance'; a: string; b: string }
  | { op: 'inspect'; id: string }
  | { op: 'topology'; id: string }
  | { op: 'export_step'; id: string }
  | CadTessellationRequest;

export interface CadCliFailure {
  version: 1;
  ok: false;
  error: {
    code: string;
    message: string;
    command_index?: number;
  };
}

export interface CadCliSuccess {
  version: 1;
  ok: true;
  results: readonly unknown[];
}

export type CadCliResponse = CadCliSuccess | CadCliFailure;

export interface CadKernelInfo {
  engine: string;
  version: string;
  license_notice: string;
}

export interface CadBounds {
  min: Vec3;
  max: Vec3;
}

export interface CadTopologyCounts {
  faces: number;
  edges: number;
  vertices: number;
}

export interface CadInspection {
  valid: boolean;
  kind: string;
  volume: number;
  area: number;
  center_of_mass: Vec3;
  bounds: CadBounds;
  topology: CadTopologyCounts;
}

export interface CadTopologyEdge {
  id: string;
  index: number;
  length: number;
  center: Vec3;
  curve_kind: CadCurveKind;
}

export interface CadTopologySnapshot {
  faces: readonly unknown[];
  edges: readonly CadTopologyEdge[];
  vertices: readonly unknown[];
}

export interface CadDistance {
  distance: number;
  on_a: Vec3;
  on_b: Vec3;
}

/** Raw kernel tessellation in the shape's Z-up millimeter model coordinates. */
export interface CadTessellation {
  id: string;
  positions: readonly Vec3[];
  normals: readonly Vec3[];
  indices: readonly number[];
}
