import type {CadDocument,CadParameterPatch} from '@modra/cad-features';

export const primitiveKinds = ['box', 'cylinder', 'cone', 'sphere', 'tube', 'torus',
  'polyline', 'spline', 'nurbsCurve', 'nurbsSurface',
  'profile', 'extrusion', 'revolve', 'loft', 'sweep', 'latticeTower'] as const;
export type PrimitiveKind = (typeof primitiveKinds)[number];
export const booleanOperations = ['subtract', 'union', 'intersect'] as const;
export type BooleanOperation = (typeof booleanOperations)[number];
export type BooleanFeature = {
  id:string;toolId:string;operation:BooleanOperation;
  /** Omitted in legacy projects means enabled. Disabled features preserve
   * tool and feature IDs, but do not participate in the resulting CSG field.
   */
  enabled?:boolean;
};
export type Vec3 = [number, number, number];
export type Vec2 = [number, number];
export type LoftSection = {height:number;points:Vec2[]};
/** A source profile and its elevation for a loft. References are stable object IDs. */
export type LoftReference = {profileId:string;height:number};
/** Canonical rational B-spline definitions. Nodes, control points and positive
 * weights are persisted independently of the derived triangle preview.
 * The curve/surface control coordinates are local to the owning object.
 */
export type NurbsControlPoint={point:Vec3;weight:number};
export type NurbsCurve={
  degree:number;knots:number[];controls:NurbsControlPoint[];
};
/** Grid layout is [u][v], with uKnots indexing rows and vKnots columns. */
export type NurbsSurface={
  degreeU:number;degreeV:number;knotsU:number[];knotsV:number[];
  controls:NurbsControlPoint[][];
  /** Optional piecewise-linear trim wires in raw (U,V) knot coordinates.
   * One CCW outer loop followed by zero or more CW interior loops.
   * Wire and vertex IDs are stable across coordinate edits.
   */
  trimLoops?:TrimLoop[];
};
export type TrimVertex={id:string;uv:Vec2};
export type TrimLoop={id:string;role:'outer'|'hole';vertices:TrimVertex[]};
/** Single-face open-shell topology, not yet a sewed manifold solid. */
export type BrepTopology={
  objectId:string;kind:'open_shell';
  faces:{id:string;surfaceId:string;outerLoopId:string;holeLoopIds:string[]}[];
  loops:{id:string;faceId:string;role:'outer'|'hole';edgeIds:string[]}[];
  edges:{id:string;loopId:string;faceId:string;startVertexId:string;endVertexId:string;
    geometry:'uv_segment'}[];
  vertices:{id:string;uv:Vec2}[];
};
/** Persisted grouping for sewing analysis. Edits keep the source NURBS faces
 * authoritative; no cloned or baked mesh is stored in this assembly. */
export type BrepShell={id:string;name:string;objectIds:string[];tolerance:number};
export type BrepBoundarySample={
  edgeId:string;objectId:string;faceId:string;loopId:string;
  /** If the sampled edge was virtually subdivided, the unsplit source edge. */
  parentEdgeId?:string;
  loopRole:'outer'|'hole';startVertexId:string;endVertexId:string;
  /** Source NURBS UV parameters, in the original knot domain. */
  uvStart:Vec2;uvEnd:Vec2;
  positions:Vec3[];normals:(Vec3|null)[];
};
/** Canonical graph built from parametric face wires and sampled G0 edge pairs.
 * IDs are derived from source topology, not from mesh tessellation indices.
 */
export type BrepShellTopology={
  shellId:string;revision:number;kind:'sewn_shell';
  faces:{id:string;objectId:string;loopIds:string[]}[];
  loops:{id:string;faceId:string;role:'outer'|'hole';halfEdgeIds:string[]}[];
  vertices:{id:string;position:Vec3;sourceVertexIds:string[];
    incidentHalfEdgeIds:string[];manifold:'interior'|'boundary'|'non_manifold'}[];
  edges:{id:string;halfEdgeIds:string[];status:'shared'|'boundary'|'non_manifold'}[];
  halfEdges:{id:string;sourceEdgeId:string;faceId:string;loopId:string;
    /** Exact parameter-domain endpoints for independently reconstructed child wires. */
    uvStart:Vec2;uvEnd:Vec2;
    edgeId:string;startVertexId:string;endVertexId:string;twinId:string|null}[];
  metrics:{vertices:number;edges:number;faces:number;loops:number;
    eulerCharacteristic:number;connectedComponents:number;
    nonManifoldVertexIds:string[];manifold:boolean;closed:boolean};
};
export type BrepShellValidation={
  /** Signed discrete volume of mesh triangles in mm^3, not exact NURBS integration. */
  signedVolumeMm3:number|null;absoluteVolumeMm3:number|null;
  /** Distinct "solid candidate" class requires topology and numerical checks. */
  classification:'open_shell'|'invalid_shell'|'closed_shell_candidate'|'solid_candidate';
  intersections:number|null;intersectionCheckComplete:boolean;
  /** Triangle-mesh edge incidence after conservative coordinate matching. */
  meshBoundaryEdges:number|null;meshNonManifoldEdges:number|null;
  meshWindingIssues:number|null;meshConformal:boolean|null;
  /** Conservative, dimension-based lower bound for significant volume. */
  volumeThresholdMm3:number|null;
  issues:string[];
};
/** Derived NURBS shell mesh generated from canonical shared seam samples. */
export type BrepShellMeshStats={
  generation:'parametric';
  sharedBoundarySegments:number;
  maxBoundaryChordErrorMm:number;
  /** Post-refinement sampled interior-to-triangle deviation in millimeters. */
  maxInteriorErrorMm:number;
  interiorRefinementRounds:number;
  sourceTriangles:number;outputTriangles:number;
};
export type BrepShellMeshSummary={
  shellId:string;revision:number;stats:BrepShellMeshStats;
  validation:BrepShellValidation;triangles:number;
  bounds:{min:Vec3;max:Vec3}|null;
};
export type BrepSewPair={
  /** Canonical stable seam ID derived from both source edge IDs. */
  id:string;edgeA:string;edgeB:string;faceA:string;faceB:string;
  maxGap:number;angleDeg:number|null;
  direction:'opposite'|'same';
};
export type BrepSewReport={
  shellId:string;revision:number;faceCount:number;edgeCount:number;
  /** Number of original trim edges; edgeCount counts derived halfedge segments. */
  sourceEdgeCount:number;virtualCuts:number;
  pairs:BrepSewPair[];boundaryEdges:string[];
  edgeClusters:{id:string;status:'boundary'|'shared'|'non_manifold';
    members:{faceId:string;edgeId:string}[]}[];
  nonManifoldEdges:string[];orientationIssues:string[];
  connectedComponents:number;maxGap:number;
  /** A geometric G0 seam within tolerance is not proof of surface identity. */
  g0Pairs:number;g1Pairs:number;
  closedCandidate:boolean;status:'open'|'closed_candidate'|'invalid';
  topology:BrepShellTopology['metrics'];
  validation:BrepShellValidation;
};
/** All dimensional values are model millimeters. Defaults represent a 1:1000
 * conceptual study of the Canton Tower, not as-built engineering geometry. */
export type TowerParams = {
  bodyHeight:number;
  antennaHeight:number;
  baseRadiusX:number;
  baseRadiusZ:number;
  waistRadiusX:number;
  waistRadiusZ:number;
  topRadiusX:number;
  topRadiusZ:number;
  waistLevel:number;
  twistDegrees:number;
  columnCount:number;
  ringCount:number;
  columnRadius:number;
  ringRadius:number;
  coreRadiusX:number;
  coreRadiusZ:number;
  floorCount?:number;
  floorThickness?:number;
  floorRadiusRatio?:number;
};
export const towerLayerKinds=[
  'columns','braces','rings','core','floors','facade','antenna'
] as const;
export type TowerLayerKind=(typeof towerLayerKinds)[number];
export const towerLayerNames:Record<TowerLayerKind,string>={
  columns:'承重钢柱',braces:'斜向支撑',rings:'水平环梁',core:'核心筒',
  floors:'楼层板',facade:'玻璃幕墙',antenna:'顶部天线'
};
export type TowerLayerStyle={visible:boolean;color:string;opacity:number};
export type TowerLayers=Partial<Record<TowerLayerKind,TowerLayerStyle>>;
/** Sparse per-floor overrides. Keys are 1-based floor numbers, local to one tower. */
export type TowerFloorOverride={
  visible?:boolean;
  offset?:number;
  radiusRatio?:number;
  thickness?:number;
  color?:string;
  opacity?:number;
};
export type TowerFloorOverrides=Record<string,TowerFloorOverride>;
export const towerTemplateIds=['canton','observation','broadcast','twisted'] as const;
export type TowerTemplateId=(typeof towerTemplateIds)[number];
export type TowerTemplate={
  id:TowerTemplateId;
  name:string;
  description:string;
  tower:TowerParams;
  layerOverrides?:TowerLayers;
};
export const towerLayerDefaults:Record<TowerLayerKind,TowerLayerStyle>={
  columns:{visible:true,color:'#d5e1ec',opacity:1},
  braces:{visible:true,color:'#8eb4ca',opacity:1},
  rings:{visible:true,color:'#c4dbe8',opacity:1},
  core:{visible:true,color:'#6a8498',opacity:1},
  floors:{visible:true,color:'#dac5a6',opacity:1},
  facade:{visible:true,color:'#77b5d1',opacity:0.18},
  antenna:{visible:true,color:'#e1e7eb',opacity:1}
};
export function cantonTowerDefaults():TowerParams {
  return {
    bodyHeight:454,antennaHeight:146,
    baseRadiusX:25,baseRadiusZ:40,
    waistRadiusX:10.325,waistRadiusZ:13.75,
    topRadiusX:21,topRadiusZ:30,
    waistLevel:0.55,twistDegrees:85,
    columnCount:24,ringCount:46,
    columnRadius:0.60,ringRadius:0.34,
    coreRadiusX:7,coreRadiusZ:8.5,
    floorCount:72,floorThickness:0.42,floorRadiusRatio:0.80
  };
}
export type SketchConstraint = {id:string;ring:number;edge:number;type:'horizontal'|'vertical'};
export type PrimitiveParams = {
  width: number;
  depth: number;
  height: number;
  radius: number;
  topRadius: number;
  innerRadius: number;
  segments: number;
  bevel?: number;
};
export type ModelObject = {
  id: string;
  name: string;
  kind: PrimitiveKind;
  params: PrimitiveParams;
  position: Vec3;
  rotation: Vec3;
  scale: Vec3;
  color: string;
  visible: boolean;
  /** Local XZ plane sketch. Extrusion height uses params.height along local Y. */
  sketch?: Vec2[];
  /** Interior closed loops in the same local XZ plane as sketch. */
  sketchHoles?: Vec2[][];
  /** Persistent axis alignment constraints on an edge of the outer ring (0) or a hole (1+). */
  sketchConstraints?: SketchConstraint[];
  /** Editable centerline in local 3D coordinates; spline uses Catmull-Rom interpolation. */
  path?: Vec3[];
  /** Closed cross-sections at local Y elevations, ordered from bottom to top. */
  sections?: LoftSection[];
  nurbsCurve?:NurbsCurve;
  nurbsSurface?:NurbsSurface;
  /** Optional source profiles/paths; linked coordinates are evaluated at mesh time. */
  profileRef?: string;
  pathRef?: string;
  loftRefs?: LoftReference[];
  /** Architectural lattice tower parameter set, separate from primitive params. */
  tower?:TowerParams;
  /** Template provenance. Changing parameters does not reset the template identifier. */
  towerTemplate?:TowerTemplateId;
  /** Style and visibility for editable architectural sub-assemblies. */
  towerLayers?:TowerLayers;
  towerFloorOverrides?:TowerFloorOverrides;
  /** Sequential, non-destructive operations using separate editable tool objects. */
  modifiers?: BooleanFeature[];
};
/** Source-derived IFC reference attachment. A snapshot stores only this
 * metadata; the exact source bytes and parsed tessellation live in the
 * project directory under the content digest. It is a read-only overlay and
 * never a parametric Modra object. */
export type IfcReferenceEntityRef = {
  ifcClass:string;globalId?:string;name?:string;
};
export type IfcReferenceProperty = {
  name:string;ifcClass:string;description?:string;
  valueType?:string|null;value:unknown;
  unit?:IfcReferenceEntityRef;
  valueStatus?:'unsupported';valueError?:string;
};
export type IfcReferencePropertySet = {
  globalId:string;ifcClass:string;name:string|null;description?:string;
  properties:IfcReferenceProperty[];
};
export type IfcReferenceQuantity = {
  name:string;ifcClass:string;value:unknown;
  formula?:string;unit?:IfcReferenceEntityRef;
};
export type IfcReferenceQuantitySet = {
  globalId:string;ifcClass:string;name:string|null;description?:string;
  methodOfMeasurement?:string|null;quantities:IfcReferenceQuantity[];
};
export type IfcReferenceTypeObject = {
  globalId:string;ifcClass:string;name:string|null;description?:string|null;
  predefinedType?:string|null;
  propertySets:IfcReferencePropertySet[];
  quantities:IfcReferenceQuantitySet[];
};
export type IfcReferenceElement = {
  globalId:string;ifcClass:string;
  name:string|null;description?:string|null;
  objectType?:string|null;predefinedType?:string|null;tag?:string|null;
  containerGlobalId:string|null;spatialPath:string[];
  propertySets:IfcReferencePropertySet[];
  quantities:IfcReferenceQuantitySet[];
  typeObject:IfcReferenceTypeObject|null;
  /** Tessellation counts retained when per-element positions are omitted. */
  vertices:number;triangles:number;
};
export type IfcReferenceSpatialNode = {
  globalId:string;ifcClass:string;name:string|null;description?:string|null;
  parentGlobalId:string|null;children:string[];elements:string[];
  elevation?:number;
};
export type IfcReferenceSpatial = {rootGlobalId:string;nodes:IfcReferenceSpatialNode[]};
export type IfcReferenceSummary = {
  /** Stable attachment ID; content is addressed by `digest`. */
  id:string;
  /** Lowercase SHA-256 of the exact source bytes. */
  digest:string;
  fileName:string;byteLength:number;schema:string;importedAt:string;
  source:{originatingSystem?:string|null;preprocessorVersion?:string|null;timeStamp?:string|null};
  projectGlobalId:string;
  counts:{elements:number;spatialNodes:number;vertices:number;triangles:number;propertySets:number};
  bounds:{min:Vec3;max:Vec3}|null;
};
export type IfcReferenceDetail = {
  projectId:string;revision:number;
  reference:IfcReferenceSummary;
  spatial:IfcReferenceSpatial;
  elements:{total:number;offset:number;items:IfcReferenceElement[]};
};
/** The only IFC element attributes exposed by the bounded editor. */
export type IfcEditableElementAttribute = 'Name'|'Description'|'Tag';
export type IfcEditScalarValue = string|number|boolean;
/** Replace or clear one IfcRoot/IfcElement source attribute. */
export type IfcSetElementAttributeOperation = {
  kind:'setElementAttribute';
  globalId:string;
  attribute:IfcEditableElementAttribute;
  value:string|null;
};
/** Replace the typed scalar nominal value of an existing
 * IfcPropertySingleValue that is attached directly and only to the element. */
export type IfcSetElementPropertyOperation = {
  kind:'setElementProperty';
  globalId:string;
  propertySetGlobalId?:string;
  propertySetName?:string;
  property:string;
  valueType:string;
  value:IfcEditScalarValue;
};
export type IfcEditOperation = IfcSetElementAttributeOperation|IfcSetElementPropertyOperation;
export type IfcEditRequest = {baseRevision:number;operations:IfcEditOperation[]};
export type IfcEditResponse = {
  projectId:string;revision:number;reference:IfcReferenceSummary;
};
/** One exact output measured by a real OCCT replay. It is deliberately not a
 * render mesh: the normal parametric scene is a separate representation. */
export type ExactCadOutputMetadata = {
  outputId:string;
  featureId:string;
  /** Kernel inspection kind (for example solid or compound). */
  kind:string;
  volumeMm3:number;
  areaMm2:number;
  centerOfMassMm:Vec3;
  bounds:{min:Vec3;max:Vec3};
  topology:{faces:number;edges:number;vertices:number};
};
export type ExactCadReplayMetadata = {
  probeCommands:number;
  buildCommands:number;
  validatedAt:string;
};
/** Persisted, revision-bound exact CAD state. `schemaVersion` is the
 * integration envelope version and is intentionally separate from the CAD
 * document version. Only version 1 is currently accepted. */
export type ExactCadSnapshot = {
  schemaVersion:1;
  document:CadDocument;
  outputs:ExactCadOutputMetadata[];
  replay:ExactCadReplayMetadata;
};
export type ExactCadOutputView = ExactCadOutputMetadata & {
  exact:true;
  stepDownloadPath:string;
  /** No fake tessellation: ordinary project mesh is not an exact shape. */
  mesh:null;
};
export type ExactCadDocumentView = {
  schemaVersion:1;
  document:CadDocument;
  outputs:ExactCadOutputView[];
  replay:ExactCadReplayMetadata;
  mesh:null;
};
export type ExactCadView = {
  projectId:string;
  revision:number;
  source:'v1'|'v2';
  exactCad:ExactCadDocumentView|null;
};
export type ExactCadSetInput = {baseRevision:number;document:CadDocument};
export type ExactCadPatchInput = {baseRevision:number;patch:CadParameterPatch};
export function exactCadStepPath(projectId:string,revision:number,outputId:string):string{
  const query=new URLSearchParams({revision:String(revision),outputId});
  return `/api/projects/${projectId}/exact-cad/step?${query}`;
}
export type Project = {
  id: string;
  name: string;
  revision: number;
  unit: 'mm';
  objects: ModelObject[];
  groups?: {id:string;name:string;objectIds:string[]}[];
  brepShells?:BrepShell[];
  /** Read-only IFC4 reference attachments bound to this committed revision. */
  ifcReferences?:IfcReferenceSummary[];
  /** Optional exact feature document bound to this revision. It is independent
   * of the ordinary parametric mesh and never used as render geometry. */
  exactCad?:ExactCadSnapshot;
  /** Snapshot revision references, retained across server restarts. */
  undoStack?: number[];
  redoStack?: number[];
  createdAt: string;
  updatedAt: string;
};

/** Runtime document v2: separate geometry, feature references, and scene
 * presentation. Storage and public edit commands continue to use Project v1
 * until a versioned on-disk migration is explicitly introduced.
 *
 * Geometry IDs initially equal object IDs; keeping geometryId separate lets
 * future instances share one definition without conflating scene identity.
 */
export type GeometryCompatibilityFields=Partial<Pick<ModelObject,
  'sketch'|'sketchHoles'|'sketchConstraints'|'path'|'sections'|
  'nurbsCurve'|'nurbsSurface'|'tower'|'towerTemplate'|'towerLayers'|'towerFloorOverrides'>>;
export type GeometryDefinition=({
  id:string;params:PrimitiveParams;
  /** Known, historically allowed but unused fields: lossless old snapshots. */
  compatibility?:GeometryCompatibilityFields;
})&(
  | {type:'primitive';kind:'box'|'cylinder'|'cone'|'sphere'|'tube'|'torus'}
  | {type:'sketch';kind:'extrusion'|'profile'|'revolve'|'sweep';
      sketch?:Vec2[];sketchHoles?:Vec2[][];sketchConstraints?:SketchConstraint[];path?:Vec3[]}
  | {type:'path';kind:'polyline'|'spline';path?:Vec3[]}
  | {type:'loft';kind:'loft';sections?:LoftSection[]}
  | {type:'nurbs_curve';kind:'nurbsCurve';nurbsCurve?:NurbsCurve}
  | {type:'nurbs_surface';kind:'nurbsSurface';nurbsSurface?:NurbsSurface}
  | {type:'tower';kind:'latticeTower';tower?:TowerParams;towerTemplate?:TowerTemplateId;
      towerLayers?:TowerLayers;towerFloorOverrides?:TowerFloorOverrides}
);
export type SceneNode={
  id:string;geometryId:string;name:string;
  position:Vec3;rotation:Vec3;scale:Vec3;color:string;visible:boolean;
};
/** Native v2 group-local TRS. Uniform parent scale avoids introducing shear
 * when a member already has its own arbitrary rotation and axis scales. */
export type GroupTransform={position:Vec3;rotation:Vec3;scale:number};
export type GeometrySourceFeature=
  | {type:'profile'|'path';targetId:string;sourceId:string}
  | {type:'loft';targetId:string;sourceId:string;index:number;height:number};
export type BooleanStepDefinition={
  type:'boolean';id:string;targetId:string;toolId:string;
  operation:BooleanOperation;index:number;enabled?:boolean;
};
export type ModelDocument={
  schemaVersion:2;
  metadata:Omit<Project,'objects'|'groups'|'brepShells'>;
  geometry:GeometryDefinition[];
  scene:SceneNode[];
  features:{
    sources:GeometrySourceFeature[];
    booleans:BooleanStepDefinition[];
    /** Legacy projects distinguish a missing modifier array from []. */
    modifierListOwners:string[];
  };
  groups?:Project['groups'];
  /** Native-v2-only local-to-world parent transforms. Missing means legacy
   * absolute scene positions, even when logical groups exist. */
  groupTransforms?:Record<string,GroupTransform>;
  shells?:BrepShell[];
};

/** Native v2 scene branch commands. v1 project snapshots remain unchanged.
 * Linked instances share one editable definition and own their presentation;
 * detach performs an explicit copy-on-write operation.
 */
/** Structural operations have one payload across v1 and v2, while geometry,
 * instance transforms and source links use v2-specific commands. Native
 * callers send these directly; model_command is a legacy transport shim.
 */
export const nativeStructuralOperations=[
  'add','add_boolean','remove_boolean','set_boolean_enabled','move_boolean_feature',
  'group_create','group_move','group_remove',
  'shell_create','shell_update','shell_remove','rename_project'
] as const;
export type NativeStructuralCommand=Extract<ModelCommand,{
  op:(typeof nativeStructuralOperations)[number]
}>;
export function asNativeStructuralCommand(command:ModelCommand):NativeStructuralCommand{
  if(!(nativeStructuralOperations as readonly string[]).includes(command.op))
    throw new Error('该旧版结构命令尚未支持原生 v2：'+command.op);
  return command as NativeStructuralCommand;
}
export type InstanceCommand=
  | NativeStructuralCommand
  /** Kept for older MCP clients; new callers send the structural command
   * directly, without an extra wrapper and implicit v1 dispatch. */
  | {op:'model_command';command:NativeStructuralCommand}
  | {op:'group_transform';id:string;patch:Partial<GroupTransform>}
  /** Scene-instance source references remain independent of shared geometry. */
  | {op:'source_update';id:string;patch:{
      profileRef?:string|null;pathRef?:string|null;loftRefs?:LoftReference[]|null
    }}
  /** Deep-copy geometry while preserving live profile/path/loft references.
   * A Boolean target receives its own independent cutter definitions. */
  | {op:'duplicate_independent';sourceId:string;id:string;name?:string;position?:Vec3}
  | {op:'instantiate';sourceId:string;id:string;name?:string;
      position?:Vec3;rotation?:Vec3;scale?:Vec3;color?:string;visible?:boolean}
  | {op:'scene_update';id:string;patch:Partial<Pick<SceneNode,
      'name'|'position'|'rotation'|'scale'|'color'|'visible'>>}
  | {op:'geometry_update';geometryId:string;patch:Partial<Pick<ModelObject,
      'params'|'sketch'|'sketchHoles'|'sketchConstraints'|'path'|'sections'|
      'nurbsCurve'|'nurbsSurface'|'tower'|'towerTemplate'|'towerLayers'|'towerFloorOverrides'>>}
  | {op:'detach';id:string;geometryId:string}
  | {op:'remove_instance';id:string};

export type InstanceBranch={
  format:'modra-native-instances';sourceRevision:number;
  document:ModelDocument;
  /** Own persistent undo/redo history, never inherited from the v1 source. */
  history?:{undoStack:number[];redoStack:number[]};
};
/** A logical hierarchy over the current flattened v1 scene. Groups and
 * Boolean tools provide stable parentage, while shell members are references,
 * not children. Positions remain world-space until hierarchical transforms
 * and shared geometry instances have their own persisted schema.
 */
export type SceneHierarchyNode={
  key:string;id:string;type:'project'|'group'|'object'|'shell';
  name:string;parentKey:string|null;children:string[];
  geometryId?:string;position?:Vec3;rotation?:Vec3;scale?:Vec3;
  /** Grouped native-v2 nodes expose both canonical local TRS and resolved
   * world TRS; ungrouped legacy nodes have world transforms only. */
  localPosition?:Vec3;localRotation?:Vec3;localScale?:Vec3;
  visible?:boolean;
};
export type SceneHierarchyLink={
  from:string;to:string;role:'group-member'|'boolean-tool'|'shell-reference'
};
export type SceneHierarchy={
  projectId:string;revision:number;rootKey:string;
  transformSpace:'absolute'|'hierarchical';instanceMode:'unique-geometry'|'shared-geometry';
  nodes:SceneHierarchyNode[];links:SceneHierarchyLink[];
};
/** A derived view of the persisted project, never a second source of truth.
 * Objects keep their existing IDs; Boolean operations keep their feature IDs.
 * No migration is required for existing version snapshots.
 */
export type FeatureGraphEdge={
  from:string;to:string;
  role:'profile'|'path'|'loft'|'boolean'|'surface';
  index?:number;height?:number;featureId?:string;enabled?:boolean;
};
export type FeatureGraphNode={
  id:string;name:string;
  entity:'object'|'shell';
  kind:PrimitiveKind|'brepShell';
  visible:boolean;
  output:'solid'|'surface'|'curve'|'profile'|'assembly'|'shell';
  /** The feature graph is separate from scene visibility/position. */
  role:'model'|'boolean_tool'|'shell';
};
export type FeatureGraphStep={
  id:string;type:'boolean';operation:BooleanOperation;
  targetId:string;toolId:string;index:number;enabled:boolean;
};
export type FeatureGraph={
  projectId:string;revision:number;
  nodes:FeatureGraphNode[];
  edges:FeatureGraphEdge[];
  /** Deterministic source-before-consumer order. Includes B-rep shell groups. */
  order:string[];
  roots:string[];
  steps:FeatureGraphStep[];
};
export type FeatureRebuildPlan={
  changed:string[];
  affected:string[];
  affectedShells:string[];
  unaffected:string[];
  affectedSteps:string[];
};
/** Native v2 geometry updates invalidate every scene instance which uses
 * the shared definition, followed by transitive Feature Graph consumers. */
export type NativeGeometryImpact=FeatureRebuildPlan&{
  revision:number;geometryId:string;directInstances:string[];
};
export type ModelCommand =
  | {op: 'add'; object: ModelObject}
  | {op: 'update'; id: string; patch: Partial<Omit<ModelObject, 'id' | 'kind' | 'modifiers' | 'profileRef' | 'pathRef' | 'loftRefs'>> &
      {profileRef?:string|null;pathRef?:string|null;loftRefs?:LoftReference[]|null}}
  | {op: 'remove'; id: string}
  | {op: 'duplicate'; id: string; newId: string}
  | {op: 'array'; id:string; count:number; offset:Vec3}
  | {op: 'group_create'; id:string; name:string; objectIds:string[]}
  | {op: 'group_move'; id:string; offset:Vec3}
  | {op: 'group_remove'; id:string}
  | {op:'shell_create';shell:BrepShell}
  | {op:'shell_update';id:string;patch:Partial<Pick<BrepShell,'name'|'tolerance'|'objectIds'>>}
  | {op:'shell_remove';id:string}
  | {op: 'add_boolean'; targetId:string; toolId:string; operation:BooleanOperation; featureId:string}
  | {op: 'remove_boolean'; targetId:string; featureId:string}
  | {op:'set_boolean_enabled';targetId:string;featureId:string;enabled:boolean}
  | {op:'move_boolean_feature';targetId:string;featureId:string;direction:'up'|'down'}
  | {op: 'rename_project'; name: string};
export type MeshPart = {
  id: string;
  name: string;
  ownerId?:string;
  component?:TowerLayerKind;
  floor?:number;
  opacity?:number;
  positions: number[] | Float32Array;
  normals: number[] | Float32Array;
  indices: number[] | Uint32Array;
  color: string;
};
export type MeshResult = {parts: MeshPart[]; triangles: number; bounds: {min: Vec3; max: Vec3} | null};
/** Native v2 render protocol. The compact path sends one local-space vertex
 * buffer per unique primitive definition, plus independent world transforms.
 * Complex feature stacks fall back to verified legacy world-space meshes.
 */
export type NativeRenderPlan={
  revision:number;
  mode:'instanced';
  templates:Array<{id:string;part:MeshPart}>;
  instances:Array<{
    id:string;templateId:string;name:string;
    position:Vec3;rotation:Vec3;scale:Vec3;color:string
  }>;
  triangles:number;
  bounds:MeshResult['bounds'];
  generatedTemplates:number;
  reusedTemplates:number;
}|{
  revision:number;
  mode:'legacy';
  mesh:MeshResult;
  triangles:number;
  bounds:MeshResult['bounds'];
  generatedTemplates:0;
  reusedTemplates:0;
};
export type MeshIssueCode='invalid_index'|'non_finite'|'degenerate_triangle'|
  'open_boundary'|'non_manifold'|'inconsistent_winding'|'empty_solid'|
  'self_intersection'|'self_intersection_incomplete';
export type MeshQualityIssue={
  code:MeshIssueCode;severity:'error'|'warning';objectId:string;objectName:string;
  component?:TowerLayerKind;floor?:number;count:number;description:string;
  /** Zero-based triangle indices within the affected mesh part. */
  trianglePairs?:[number,number][];
};
export type MeshQualityReport={
  valid:boolean;triangles:number;checkedParts:number;
  boundaryEdges:number;nonManifoldEdges:number;degenerateTriangles:number;
  selfIntersections:number;selfIntersectionComplete:boolean;
  issues:MeshQualityIssue[];
};
export type GeometryStatus={
  revision:number;
  quality:MeshQualityReport;
  cache:{hits:number;misses:number;entries:number;bytes:number};
  latestEvaluation?:{revision:number;stats:{
    generated:string[];reused:string[];durationMs:number;triangles:number
  }};
  lastRebuild:{objectIds:string[];revision:number}|null;
};
export type VersionSummary = {revision: number; updatedAt: string; objectCount: number; source: string};
/** One workbench read boundary, resolved from exactly one authoritative head.
 * All projections share `revision`; the mesh is deliberately absent because it
 * is the only expensive read and is fetched later against the same revision.
 * A v2 primary has no legacy projection: `versions`, `geometryStatus` and
 * `featureGraph` stay null and are never recomputed from the v1 project.
 */
export type WorkbenchSnapshot={
  projectId:string;
  format:'v1'|'v2';
  /** Authoritative revision of the active primary format. */
  revision:number;
  /** Revision of the retained v1 project, even while v2 is primary. */
  legacyRevision:number;
  project:Project;
  versions:VersionSummary[]|null;
  geometryStatus:GeometryStatus|null;
  featureGraph:(FeatureGraph&{impact:FeatureRebuildPlan|null})|null;
  meshDeferred:true;
};
export function createObject(kind: PrimitiveKind, name?: string): ModelObject {
  const label: Record<PrimitiveKind, string> = {
    box: '立方体', cylinder: '圆柱体', cone: '圆锥体', sphere: '球体', tube: '空心圆管', torus: '圆环',
    polyline:'折线',spline:'样条曲线',nurbsCurve:'NURBS 曲线',
    nurbsSurface:'NURBS 曲面',profile:'封闭截面',
    extrusion:'草图拉伸',revolve:'旋转成型',loft:'放样',sweep:'路径扫掠',latticeTower:'空间网架塔'
  };
  return {
    id: crypto.randomUUID(), name: name ?? label[kind], kind,
    params: {width: 40, depth: 40, height: 40, radius: 20, topRadius: 0, innerRadius: 10, segments: 32, bevel:0},
    position: [0, 20, 0], rotation: [0, 0, 0], scale: [1, 1, 1], color: '#829bb7', visible: true,
    ...(kind==='extrusion'?{sketch:[[-20,-20],[20,-20],[20,0],[0,0],[0,20],[-20,20]] as Vec2[]}:{ }),
    ...(['profile','revolve','sweep'].includes(kind)?{
      sketch:kind==='revolve'?([[0,-20],[16,-20],[16,20],[0,20]] as Vec2[]):
        ([[-10,-10],[10,-10],[10,10],[-10,10]] as Vec2[])
    }:{ }),
    ...(['polyline','spline','sweep'].includes(kind)?{
      path:[[0,0,0],[0,40,0],[20,75,0]] as Vec3[]
    }:{ }),
    ...(['polyline','spline','profile'].includes(kind)?{params:{
      width:40,depth:40,height:40,radius:0.7,topRadius:0,innerRadius:10,segments:32,bevel:0
    }}:{ }),
    ...(kind==='nurbsCurve'?{
      params:{width:40,depth:40,height:40,radius:0.7,topRadius:0,innerRadius:10,segments:32,bevel:0},
      nurbsCurve:{
        degree:2,knots:[0,0,0,1,1,1],
        controls:[
          {point:[20,0,0] as Vec3,weight:1},
          {point:[20,20,0] as Vec3,weight:Math.SQRT1_2},
          {point:[0,20,0] as Vec3,weight:1}
        ]
      }
    }:{ }),
    ...(kind==='nurbsSurface'?{
      nurbsSurface:{
        degreeU:3,degreeV:3,
        knotsU:[0,0,0,0,1,1,1,1],
        knotsV:[0,0,0,0,1,1,1,1],
        controls:Array.from({length:4},(_,u)=>Array.from({length:4},(_,v)=>({
          point:[(u-1.5)*20,
            16*Math.sin(Math.PI*u/3)*Math.sin(Math.PI*v/3),
            (v-1.5)*20] as Vec3,
          weight:1
        })))
      }
    }:{ }),
    ...(kind==='loft'?{sections:[
      {height:-20,points:[[-15,-15],[15,-15],[15,15],[-15,15]] as Vec2[]},
      {height:20,points:[[-8,-8],[8,-8],[8,8],[-8,8]] as Vec2[]}
    ]}:{ }),
    ...(kind==='latticeTower'?{
      name:name??'广州塔 · 概念模型',
      towerTemplate:'canton' as TowerTemplateId,
      tower:cantonTowerDefaults(),
      towerLayers:structuredClone(towerLayerDefaults),
      position:[0,227,0] as Vec3,
      color:'#d3e3ec'
    }:{})
  };
}

/** Architectural concept presets, not surveyed or engineering-grade designs. */
export const towerTemplates:TowerTemplate[]=[
  {
    id:'canton',name:'广州塔 · 概念模型',
    description:'600 mm 总高度、椭圆收腰与交叉网架，1:1000 概念比例',
    tower:cantonTowerDefaults()
  },
  {
    id:'observation',name:'双曲面观景塔',
    description:'宽阔观景顶部、较轻扭转与通透幕墙',
    tower:{...cantonTowerDefaults(),
      bodyHeight:280,antennaHeight:35,
      baseRadiusX:30,baseRadiusZ:30,waistRadiusX:17,waistRadiusZ:17,
      topRadiusX:28,topRadiusZ:28,waistLevel:0.48,twistDegrees:28,
      columnCount:20,ringCount:34,columnRadius:0.55,ringRadius:0.35,
      coreRadiusX:7,coreRadiusZ:7,floorCount:36,floorThickness:0.5,floorRadiusRatio:0.86},
    layerOverrides:{facade:{visible:true,color:'#81bed7',opacity:0.30}}
  },
  {
    id:'broadcast',name:'广播电视塔',
    description:'修长塔身、较长天线与中部收腰',
    tower:{...cantonTowerDefaults(),
      bodyHeight:360,antennaHeight:140,
      baseRadiusX:32,baseRadiusZ:32,waistRadiusX:16,waistRadiusZ:16,
      topRadiusX:22,topRadiusZ:22,waistLevel:0.67,twistDegrees:50,
      columnCount:16,ringCount:40,columnRadius:0.65,ringRadius:0.4,
      coreRadiusX:6.5,coreRadiusZ:6.5,
      floorCount:48,floorThickness:0.5,floorRadiusRatio:0.82},
    layerOverrides:{facade:{visible:false,color:'#72aec9',opacity:0.22}}
  },
  {
    id:'twisted',name:'扭转网架塔',
    description:'大扭转角与密集外网架的原创概念塔',
    tower:{...cantonTowerDefaults(),
      bodyHeight:240,antennaHeight:20,
      baseRadiusX:27,baseRadiusZ:25,waistRadiusX:15,waistRadiusZ:13,
      topRadiusX:23,topRadiusZ:21,waistLevel:0.53,twistDegrees:170,
      columnCount:32,ringCount:54,columnRadius:0.42,ringRadius:0.3,
      coreRadiusX:6.5,coreRadiusZ:6,floorCount:48,floorThickness:0.4,floorRadiusRatio:0.85},
    layerOverrides:{braces:{visible:true,color:'#b9a1dc',opacity:1},
      facade:{visible:true,color:'#806dae',opacity:0.14}}
  }
];

export function createTowerFromTemplate(templateId:TowerTemplateId,name?:string):ModelObject{
  const template=towerTemplates.find(entry=>entry.id===templateId);
  if(!template)throw new Error('未知的建筑模板');
  const object=createObject('latticeTower',name??template.name);
  object.towerTemplate=templateId;
  object.tower=structuredClone(template.tower);
  object.towerLayers={...structuredClone(towerLayerDefaults),
    ...structuredClone(template.layerOverrides??{})};
  object.position=[0,template.tower.bodyHeight/2,0];
  return object;
}

export function placeNewObject(object:ModelObject,index:number):ModelObject{
  object.position=[
    (index%3)*65,
    object.kind==='latticeTower'?(object.tower?.bodyHeight??454)/2:
    object.kind==='sphere'?object.params.radius:
      ['polyline','spline','nurbsCurve','nurbsSurface','profile','loft','sweep','revolve'].includes(object.kind)?0:
      object.kind==='torus'?object.params.innerRadius:object.params.height/2,
    Math.floor(index/3)*65
  ];
  return object;
}

export {encodeMeshBinary,decodeMeshBinary} from './mesh-codec.js';

/** A native fork can be replaced: its links always carry the snapshot digest. */
export function versionExportPath(projectId:string,revision:number,format:'glb'|'obj'|'stl',
  store:{source:'v1';digest?:string}|{source:'v2';digest:string}){
  const query=new URLSearchParams({source:store.source,format});
  if(store.digest)query.set('digest',store.digest);
  return `/api/projects/${encodeURIComponent(projectId)}/versions/${revision}/export?${query}`;
}

/** Scene-object differences, not regenerated meshes or a full project/file diff. */
export type RevisionFieldValue=string|number|boolean|null|(number|string)[]|{collection:'array'|'object';count:number};
export type RevisionObjectChange={
  id:string;name:string;kind:PrimitiveKind;status:'added'|'removed'|'modified';
  fields:{field:string;before:RevisionFieldValue;after:RevisionFieldValue}[];
};
export type RevisionObjectComparison={
  projectId:string;source:'v1'|'v2';fromRevision:number;toRevision:number;
  fromDigest:string;toDigest:string;counts:{added:number;removed:number;modified:number;unchanged:number};
  offset:number;nextOffset:number|null;items:RevisionObjectChange[];
};
