/**
 * 选区几何内核。
 *
 * 分层：`predicates` 与 `measure` 只依赖 `bounds`，`selection` 把三者编成
 * 一次查询。整层不 import Cesium、不碰 DOM，因此可以脱离浏览器单测。
 */
export {
  GEOMETRY_EPSILON,
} from './types'
export type {
  AreaSelection,
  FeatureLike,
  GeoBounds,
  GeoPosition,
  GeoRing,
  GeometryLike,
  SelectedFeatureRef,
  SelectionAreaKind,
  SelectionResult,
  SpatialMetric,
  SpatialPredicate,
} from './types'

export {
  alignPointToFrame,
  boundsCenter,
  boundsContains,
  boundsIntersect,
  boundsToRing,
  featureCollectionBounds,
  forEachPosition,
  geometryBounds,
  lonIntervals,
  mergeBounds,
  mergeIntervals,
  normalizeRing,
  ringBounds,
  toCommonFrame,
  unwrapRing,
  wrapLongitude,
} from './bounds'
export type { RingBoundsResult } from './bounds'

export {
  cross,
  edgesOf,
  geometryCentroid,
  geometryContainsRing,
  geometryIntersectsRing,
  geometryWithinRing,
  lineIntersectsRing,
  matchesPredicate,
  pointInPolygon,
  pointInRing,
  pointInRingInterior,
  pointOnSegment,
  polygonIntersectsRing,
  polylinesIntersect,
  ringContainsRing,
  ringEdges,
  ringsIntersect,
  segmentsIntersect,
  segmentsProperlyIntersect,
} from './predicates'
export type { Edge } from './predicates'

export {
  EARTH_RADIUS_METERS,
  areaMetric,
  geometryAreaMeters2,
  geometryLengthMeters,
  geometryToRingMeters,
  haversineMeters,
  lengthMetric,
  lineLengthMeters,
  pointToRingMeters,
  pointToSegmentMeters,
  ringPerimeterMeters,
  ringToRingMeters,
  sphericalRingAreaMeters2,
} from './measure'

export {
  MAX_SELECTED_FEATURES,
  buildSelectionRing,
  collectionBounds,
  expandRingByMeters,
  featureKey,
  featureLabel,
  featureMatches,
  matchedFeatureBounds,
  selectFeatures,
} from './selection'
export type { FeatureSource, SelectFeaturesOptions } from './selection'
