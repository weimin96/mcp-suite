import type { CesiumToolContract, JsonSchema } from './types'
import { resolveCesiumToolMetadata } from './metadata'
import {
  createCesiumLayerStyleJsonSchema,
  createCesiumLayerStylePropertyJsonSchema,
} from './layer-capabilities'

const stringSchema: JsonSchema = { type: 'string', minLength: 1, maxLength: 500 }
const idSchema: JsonSchema = { type: 'string', minLength: 1, maxLength: 200 }
const urlSchema: JsonSchema = { type: 'string', minLength: 1, maxLength: 4096 }
const numberSchema: JsonSchema = { type: 'number' }
const booleanSchema: JsonSchema = { type: 'boolean' }
const colorSchema: JsonSchema = { type: 'string', minLength: 1, maxLength: 64 }
const longitudeSchema: JsonSchema = { type: 'number', minimum: -180, maximum: 180 }
const latitudeSchema: JsonSchema = { type: 'number', minimum: -90, maximum: 90 }
const heightSchema: JsonSchema = { type: 'number', minimum: -12000, maximum: 50000000 }
const durationSchema: JsonSchema = { type: 'number', minimum: 0, maximum: 86400 }
const positionTupleSchema: JsonSchema = {
  type: 'array',
  prefixItems: [longitudeSchema, latitudeSchema, heightSchema],
  items: numberSchema,
  minItems: 2,
  maxItems: 3,
}
const positionObjectSchema: JsonSchema = {
  type: 'object',
  properties: {
    longitude: longitudeSchema,
    latitude: latitudeSchema,
    height: heightSchema,
  },
  required: ['longitude', 'latitude'],
  additionalProperties: false,
}
const positionsSchema: JsonSchema = {
  type: 'array',
  items: positionObjectSchema,
  minItems: 2,
  maxItems: 10000,
}
const orientationSchema: JsonSchema = {
  type: 'object',
  properties: {
    heading: numberSchema,
    pitch: numberSchema,
    roll: numberSchema,
  },
  required: ['heading', 'pitch', 'roll'],
  additionalProperties: false,
}
const materialSchema: JsonSchema = {
  oneOf: [
    colorSchema,
    {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['color', 'image', 'checkerboard', 'stripe', 'grid'] },
        color: colorSchema,
        image: urlSchema,
        evenColor: colorSchema,
        oddColor: colorSchema,
        orientation: { type: 'string', enum: ['horizontal', 'vertical'] },
        cellAlpha: { type: 'number', minimum: 0, maximum: 1 },
      },
      required: ['type'],
      additionalProperties: true,
    },
  ],
}
const bridgeResultSchema: JsonSchema = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
    data: {},
    message: { type: 'string' },
    error: { type: 'string' },
  },
  required: ['success'],
  additionalProperties: false,
}

/** 与 `bridgeResultSchema` 同形，但把 `data` 收窄成具体结构，供 outputSchema 校验用。 */
function bridgeResultSchemaFor(data: JsonSchema): JsonSchema {
  return {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      data,
      message: { type: 'string' },
      error: { type: 'string' },
    },
    required: ['success'],
    additionalProperties: false,
  }
}

/** 经纬度矩形 `[west, south, east, north]`。跨 180° 经线时 west > east。 */
const boundsTupleSchema: JsonSchema = {
  type: 'array',
  prefixItems: [longitudeSchema, latitudeSchema, longitudeSchema, latitudeSchema],
  items: numberSchema,
  minItems: 4,
  maxItems: 4,
}
const boundsObjectSchema: JsonSchema = {
  type: 'object',
  properties: {
    west: longitudeSchema,
    south: latitudeSchema,
    east: longitudeSchema,
    north: latitudeSchema,
  },
  required: ['west', 'south', 'east', 'north'],
  additionalProperties: false,
}
const areaMetricSchema: JsonSchema = {
  type: 'object',
  properties: {
    value: { type: 'number', minimum: 0 },
    unit: { type: 'string', enum: ['m', 'km', 'm²', 'km²'] },
  },
  required: ['value', 'unit'],
  additionalProperties: false,
}
const selectedFeatureSchema: JsonSchema = {
  type: 'object',
  properties: {
    layerId: { type: 'string' },
    featureIndex: { type: 'integer', minimum: 0 },
    id: { type: 'string' },
    label: { type: 'string' },
    geometryType: { type: 'string' },
    distanceMeters: { type: 'number', minimum: 0 },
  },
  required: ['layerId', 'featureIndex', 'geometryType'],
  additionalProperties: false,
}

const SELECT_BY_AREA_DESCRIPTION =
  'Select loaded features by geometric area — a rectangle or a drawn polygon — using real '
  + 'topology rather than vertex tests: a line crossing the area, overlapping polygons, and '
  + 'areas crossing the 180° meridian all match. Supports contains/centroid predicates and a '
  + 'buffer distance, and reports the selection area plus the matched extent. '
  + 'Use it instead of queryEntities when the question is "what is inside this shape"; '
  + 'queryEntities only filters by name/type and compares bounding boxes. '
  + 'Returns { success, data: { matched, truncated, matchedCount, scannedCount, '
  + 'scannedLayerCount, area?, bounds?, matchedBounds?, predicate, kind }, message? }; '
  + 'each matched entry carries layerId and featureIndex, which feed directly into highlight.'

function objectSchema(
  properties: Record<string, JsonSchema>,
  required: string[] = [],
): JsonSchema {
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  }
}

function tool(
  name: string,
  description: string,
  properties: Record<string, JsonSchema> = {},
  required: string[] = [],
  annotations?: CesiumToolContract['annotations'],
): CesiumToolContract {
  const fullDescription = `${description} Returns { success: boolean, data?: unknown, message?: string, error?: string }.`
  return {
    name,
    description: fullDescription,
    inputSchema: objectSchema(properties, required),
    outputSchema: bridgeResultSchema,
    ...resolveCesiumToolMetadata(name, fullDescription, annotations),
  }
}

const entityName = { name: { ...stringSchema, maxLength: 200 } }
const entityPosition = {
  longitude: longitudeSchema,
  latitude: latitudeSchema,
  height: { ...heightSchema, default: 0 },
}
const entityAppearance = {
  material: materialSchema,
  outline: booleanSchema,
  outlineColor: colorSchema,
  fill: { ...booleanSchema, default: true },
}

export const cesiumExtendedToolContracts: readonly CesiumToolContract[] = [
  // View
  tool('zoomToExtent', 'Animate the camera to a west/south/east/north bounding box.', {
    bbox: {
      type: 'array',
      prefixItems: [longitudeSchema, latitudeSchema, longitudeSchema, latitudeSchema],
      items: numberSchema,
      minItems: 4,
      maxItems: 4,
    },
    duration: { type: 'number', minimum: 0, maximum: 60, default: 1.5 },
  }, ['bbox']),
  tool('setSceneMode', 'Switch the Cesium scene between 2D map and 3D globe modes.', {
    mode: { type: 'string', enum: ['2D', '3D'] },
    duration: { type: 'number', minimum: 0, maximum: 10, default: 0.8 },
  }, ['mode']),
  tool('getSceneMode', 'Get the current Cesium scene dimension mode.', {}, [], { readOnlyHint: true }),
  tool('saveViewpoint', 'Save the current camera state under a page-local name.', {
    name: { ...stringSchema, maxLength: 100 },
  }, ['name']),
  tool('loadViewpoint', 'Restore a previously saved page-local camera state.', {
    name: { ...stringSchema, maxLength: 100 },
    duration: { type: 'number', minimum: 0, maximum: 60, default: 2 },
  }, ['name']),
  tool('listViewpoints', 'List camera viewpoints saved in the current page.', {}, [], { readOnlyHint: true }),
  tool('exportScene', 'Export the current view, layer, and entity state as JSON.', {}, [], { readOnlyHint: true }),

  // Entity
  tool('addModel', 'Add a glTF or GLB model at geographic coordinates.', {
    ...entityPosition,
    url: urlSchema,
    scale: { type: 'number', exclusiveMinimum: 0, maximum: 100000, default: 1 },
    heading: { ...numberSchema, default: 0 },
    pitch: { ...numberSchema, default: 0 },
    roll: { ...numberSchema, default: 0 },
    label: { type: 'string', maxLength: 200 },
  }, ['longitude', 'latitude', 'url'], { untrustedContentHint: true }),
  tool('updateEntity', 'Update an entity in place, including the full vertex list of a line or simple polygon.', {
    entityId: idSchema,
    position: positionObjectSchema,
    coordinates: { type: 'array', items: positionTupleSchema, minItems: 2, maxItems: 10000 },
    label: { type: 'string', maxLength: 200 },
    color: colorSchema,
    scale: { type: 'number', minimum: 0, maximum: 100000 },
    show: booleanSchema,
  }, ['entityId']),
  tool('batchAddEntities', 'Add multiple supported entities in one page operation.', {
    entities: {
      type: 'array',
      minItems: 1,
      maxItems: 1000,
      items: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['marker', 'polyline', 'polygon', 'model', 'billboard', 'box', 'cylinder', 'ellipse', 'rectangle', 'wall', 'corridor'],
          },
        },
        required: ['type'],
        additionalProperties: true,
      },
    },
  }, ['entities']),
  tool('queryEntities', 'Query page entities by name, type, or geographic extent.', {
    name: { type: 'string', maxLength: 200 },
    type: { type: 'string', maxLength: 100 },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 1000,
      default: 1000,
      description: 'Maximum entity results to return.',
    },
    bbox: {
      type: 'array',
      prefixItems: [longitudeSchema, latitudeSchema, longitudeSchema, latitudeSchema],
      items: numberSchema,
      minItems: 4,
      maxItems: 4,
    },
  }, [], { readOnlyHint: true }),
  tool('getEntityProperties', 'Read the properties and graphics metadata for one entity.', {
    entityId: idSchema,
  }, ['entityId'], { readOnlyHint: true }),

  // Layer
  tool('addGeoJsonPrimitive', 'Render GeoJSON as Cesium primitives for large browser datasets.', {
    id: idSchema,
    name: { ...stringSchema, maxLength: 200 },
    data: { type: 'object' },
    url: urlSchema,
    allowPicking: booleanSchema,
    show: booleanSchema,
  }, [], { untrustedContentHint: true }),
  tool('listLayers', 'List all layers currently managed by the page.', {}, [], { readOnlyHint: true }),
  tool('listOrderedLayers', 'List managed Cesium layers in their real render order and label reorderable layer groups.', {}, [], { readOnlyHint: true }),
  tool('reorderLayers', 'Reorder layers within one Cesium render collection (top first); cross-collection reorders are unsupported.', {
    layerIds: { type: 'array', items: idSchema, minItems: 2, maxItems: 256 },
  }, ['layerIds']),

  tool('getLayerCapabilities', 'List supported layer families. Without capabilityId returns a compact index; with capabilityId returns the full editable controls, ranges, and style buckets for that family.', {
    capabilityId: { ...stringSchema, maxLength: 100 },
  }, [], { readOnlyHint: true }),
  tool('getLayerSchema', 'Inspect fields, entity counts, metadata, and editable style capabilities for a layer.', {
    layerId: idSchema,
  }, ['layerId'], { readOnlyHint: true }),
  tool('removeLayer', 'Remove a managed layer from the page.', {
    id: idSchema,
  }, ['id']),
  tool('setLayerVisibility', 'Show or hide a managed layer.', {
    id: idSchema,
    visible: booleanSchema,
  }, ['id', 'visible']),
  tool('updateLayerStyle', 'Update vector, imagery, primitive, or 3D Tiles styling for a layer.', {
    layerId: idSchema,
    labelStyle: { type: 'object', additionalProperties: true },
    layerStyle: { type: 'object', additionalProperties: true },
    imageryStyle: { type: 'object', additionalProperties: true },
    primitiveStyle: { type: 'object', additionalProperties: true },
    heatmapStyle: createCesiumLayerStyleJsonSchema('heatmapStyle'),
    clusterStyle: createCesiumLayerStyleJsonSchema('clusterStyle'),
    trajectoryStyle: createCesiumLayerStyleJsonSchema('trajectoryStyle'),
    flowStyle: createCesiumLayerStyleJsonSchema('flowStyle'),
    barStyle: createCesiumLayerStyleJsonSchema('barStyle'),
    pulseStyle: createCesiumLayerStyleJsonSchema('pulseStyle'),
    symbolStyle: createCesiumLayerStyleJsonSchema('symbolStyle'),
    extrusionStyle: createCesiumLayerStyleJsonSchema('extrusionStyle'),
    tileStyle: { type: 'object', additionalProperties: true },
  }, ['layerId']),

  // Camera
  tool('lookAtTransform', 'Aim the camera at a geographic target with heading, pitch, and range.', {
    ...entityPosition,
    heading: { ...numberSchema, default: 0 },
    pitch: { ...numberSchema, default: -45 },
    range: { type: 'number', minimum: 0, maximum: 50000000, default: 1000 },
  }, ['longitude', 'latitude']),
  tool('startOrbit', 'Start continuous camera orbit around the current target.', {
    speed: { type: 'number', minimum: 0.001, maximum: 360, default: 0.005 },
    clockwise: { ...booleanSchema, default: true },
  }),
  tool('stopOrbit', 'Stop a camera orbit started by startOrbit.'),
  tool('setCameraOptions', 'Configure Cesium camera input and zoom constraints.', {
    enableRotate: booleanSchema,
    enableTranslate: booleanSchema,
    enableZoom: booleanSchema,
    enableTilt: booleanSchema,
    enableLook: booleanSchema,
    enableInputs: booleanSchema,
    minimumZoomDistance: { type: 'number', minimum: 0 },
    maximumZoomDistance: { type: 'number', minimum: 0 },
  }),

  // Extended entity types
  tool('addBillboard', 'Add an image billboard at geographic coordinates.', {
    ...entityPosition,
    ...entityName,
    image: urlSchema,
    scale: { type: 'number', exclusiveMinimum: 0, maximum: 1000, default: 1 },
    color: colorSchema,
    pixelOffset: objectSchema({ x: numberSchema, y: numberSchema }, ['x', 'y']),
    horizontalOrigin: { type: 'string', enum: ['CENTER', 'LEFT', 'RIGHT'] },
    verticalOrigin: { type: 'string', enum: ['CENTER', 'TOP', 'BOTTOM', 'BASELINE'] },
    heightReference: { type: 'string', enum: ['NONE', 'CLAMP_TO_GROUND', 'RELATIVE_TO_GROUND'] },
  }, ['longitude', 'latitude', 'image'], { untrustedContentHint: true }),
  tool('addBox', 'Add a three-dimensional box entity.', {
    ...entityPosition,
    ...entityName,
    dimensions: objectSchema({
      width: { type: 'number', exclusiveMinimum: 0 },
      length: { type: 'number', exclusiveMinimum: 0 },
      height: { type: 'number', exclusiveMinimum: 0 },
    }, ['width', 'length', 'height']),
    ...entityAppearance,
    outline: { ...booleanSchema, default: true },
    orientation: orientationSchema,
    heightReference: { type: 'string', enum: ['NONE', 'CLAMP_TO_GROUND', 'RELATIVE_TO_GROUND'] },
  }, ['longitude', 'latitude', 'dimensions']),
  tool('addCorridor', 'Add a corridor with a geographic centerline and width.', {
    ...entityName,
    positions: positionsSchema,
    width: { type: 'number', exclusiveMinimum: 0 },
    ...entityAppearance,
    outline: { ...booleanSchema, default: false },
    cornerType: { type: 'string', enum: ['ROUNDED', 'MITERED', 'BEVELED'] },
    height: heightSchema,
    extrudedHeight: heightSchema,
  }, ['positions', 'width']),
  tool('addCylinder', 'Add a cylinder or cone entity.', {
    ...entityPosition,
    ...entityName,
    length: { type: 'number', exclusiveMinimum: 0 },
    topRadius: { type: 'number', minimum: 0 },
    bottomRadius: { type: 'number', minimum: 0 },
    ...entityAppearance,
    outline: { ...booleanSchema, default: true },
    orientation: orientationSchema,
    numberOfVerticalLines: { type: 'integer', minimum: 0, maximum: 1024, default: 16 },
    slices: { type: 'integer', minimum: 3, maximum: 4096, default: 128 },
  }, ['longitude', 'latitude', 'length', 'topRadius', 'bottomRadius']),
  tool('addEllipse', 'Add an ellipse or circle entity.', {
    ...entityPosition,
    ...entityName,
    semiMajorAxis: { type: 'number', exclusiveMinimum: 0 },
    semiMinorAxis: { type: 'number', exclusiveMinimum: 0 },
    ...entityAppearance,
    outline: { ...booleanSchema, default: false },
    extrudedHeight: heightSchema,
    rotation: numberSchema,
    stRotation: numberSchema,
    numberOfVerticalLines: { type: 'integer', minimum: 0, maximum: 1024, default: 16 },
  }, ['longitude', 'latitude', 'semiMajorAxis', 'semiMinorAxis']),
  tool('addRectangle', 'Add a geographic rectangle entity.', {
    ...entityName,
    west: longitudeSchema,
    south: latitudeSchema,
    east: longitudeSchema,
    north: latitudeSchema,
    ...entityAppearance,
    outline: { ...booleanSchema, default: false },
    height: heightSchema,
    extrudedHeight: heightSchema,
    rotation: numberSchema,
    stRotation: numberSchema,
  }, ['west', 'south', 'east', 'north']),
  tool('addWall', 'Add a wall along geographic positions.', {
    ...entityName,
    positions: positionsSchema,
    minimumHeights: { type: 'array', items: heightSchema, maxItems: 10000 },
    maximumHeights: { type: 'array', items: heightSchema, maxItems: 10000 },
    ...entityAppearance,
    outline: { ...booleanSchema, default: false },
  }, ['positions']),

  // Animation
  tool('createAnimation', 'Create a time-dynamic entity moving through ISO-timestamped waypoints.', {
    ...entityName,
    waypoints: {
      type: 'array',
      minItems: 2,
      maxItems: 10000,
      items: objectSchema({
        ...entityPosition,
        time: { type: 'string', format: 'date-time' },
      }, ['longitude', 'latitude', 'time']),
    },
    modelUri: urlSchema,
    showPath: { ...booleanSchema, default: true },
    pathWidth: { type: 'number', minimum: 0, maximum: 64, default: 2 },
    pathColor: { ...colorSchema, default: '#00FF00' },
    pathLeadTime: { ...durationSchema, default: 0 },
    pathTrailTime: { type: 'number', minimum: 0, maximum: 1e12, default: 1e10 },
    multiplier: { type: 'number', minimum: 0, maximum: 100000, default: 1 },
    shouldAnimate: { ...booleanSchema, default: true },
  }, ['waypoints'], { untrustedContentHint: true }),
  tool('controlAnimation', 'Play or pause the Cesium clock animation.', {
    action: { type: 'string', enum: ['play', 'pause'] },
  }, ['action']),
  tool('removeAnimation', 'Remove one animated entity.', {
    entityId: idSchema,
  }, ['entityId']),
  tool('listAnimations', 'List animated entities in the current page.', {}, [], { readOnlyHint: true }),
  tool('updateAnimationPath', 'Update the path appearance of an animated entity.', {
    entityId: idSchema,
    width: { type: 'number', minimum: 0, maximum: 64 },
    color: colorSchema,
    leadTime: durationSchema,
    trailTime: durationSchema,
    show: booleanSchema,
  }, ['entityId']),
  tool('trackEntity', 'Track an entity with the Cesium camera, or stop tracking when entityId is omitted.', {
    entityId: idSchema,
    heading: { ...numberSchema, default: 0 },
    pitch: { ...numberSchema, default: -30 },
    range: { type: 'number', minimum: 0, maximum: 50000000, default: 500 },
  }),
  tool('controlClock', 'Configure Cesium simulation time, current time, speed, or range.', {
    action: { type: 'string', enum: ['configure', 'setTime', 'setMultiplier'] },
    startTime: { type: 'string', format: 'date-time' },
    stopTime: { type: 'string', format: 'date-time' },
    currentTime: { type: 'string', format: 'date-time' },
    time: { type: 'string', format: 'date-time' },
    multiplier: { type: 'number', minimum: 0, maximum: 100000 },
    shouldAnimate: booleanSchema,
    clockRange: { type: 'string', enum: ['UNBOUNDED', 'CLAMPED', 'LOOP_STOP'] },
  }, ['action']),
  tool('setGlobeLighting', 'Configure globe lighting and atmosphere lighting.', {
    enableLighting: booleanSchema,
    dynamicAtmosphereLighting: booleanSchema,
    dynamicAtmosphereLightingFromSun: booleanSchema,
  }),

  // Scene
  tool('setSceneOptions', 'Configure fog, atmosphere, shadows, celestial bodies, terrain depth testing, and background.', {
    fogEnabled: booleanSchema,
    fogDensity: { type: 'number', minimum: 0, maximum: 1 },
    fogMinimumBrightness: { type: 'number', minimum: 0, maximum: 1 },
    skyAtmosphereShow: booleanSchema,
    skyAtmosphereHueShift: numberSchema,
    skyAtmosphereSaturationShift: numberSchema,
    skyAtmosphereBrightnessShift: numberSchema,
    groundAtmosphereShow: booleanSchema,
    shadowsEnabled: booleanSchema,
    shadowsSoftShadows: booleanSchema,
    shadowsDarkness: { type: 'number', minimum: 0, maximum: 1 },
    sunShow: booleanSchema,
    sunGlowFactor: { type: 'number', minimum: 0 },
    moonShow: booleanSchema,
    depthTestAgainstTerrain: booleanSchema,
    backgroundColor: colorSchema,
  }),
  tool('setPostProcess', 'Configure bloom, ambient occlusion, and FXAA post-processing.', {
    bloom: booleanSchema,
    bloomContrast: numberSchema,
    bloomBrightness: numberSchema,
    bloomDelta: numberSchema,
    bloomSigma: numberSchema,
    bloomStepSize: numberSchema,
    bloomGlowOnly: booleanSchema,
    ambientOcclusion: booleanSchema,
    aoIntensity: numberSchema,
    aoBias: numberSchema,
    aoLengthCap: numberSchema,
    aoStepSize: numberSchema,
    fxaa: booleanSchema,
  }),

  // Tiles and external data
  tool('load3dTiles', 'Load a 3D Tiles tileset from a URL or Cesium ion asset.', {
    id: idSchema,
    name: { ...stringSchema, maxLength: 200 },
    url: urlSchema,
    ionAssetId: { type: 'integer', minimum: 1 },
    maximumScreenSpaceError: { type: 'number', minimum: 0, default: 16 },
    heightOffset: { ...numberSchema, default: 0 },
  }, [], { untrustedContentHint: true }),
  tool('load3dGaussianSplat', 'Load a 3D Gaussian Splat tileset from a URL.', {
    id: idSchema,
    name: { ...stringSchema, maxLength: 200 },
    url: urlSchema,
    maximumScreenSpaceError: { type: 'number', minimum: 0, default: 16 },
    show: { ...booleanSchema, default: true },
  }, ['url'], { untrustedContentHint: true }),
  tool('loadTerrain', 'Switch the Cesium terrain provider.', {
    provider: { type: 'string', enum: ['cesiumion', 'arcgis', 'flat'] },
    url: urlSchema,
    cesiumIonAssetId: { type: 'integer', minimum: 1 },
  }, ['provider'], { untrustedContentHint: true }),
  tool('loadImageryService', 'Load WMS, WMTS, XYZ, ArcGIS MapServer, or ion imagery.', {
    id: idSchema,
    name: { ...stringSchema, maxLength: 200 },
    url: urlSchema,
    ionAssetId: { type: 'integer', minimum: 1 },
    serviceType: { type: 'string', enum: ['wms', 'wmts', 'xyz', 'arcgis_mapserver', 'ion'] },
    layerName: { type: 'string', maxLength: 500 },
    opacity: { type: 'number', minimum: 0, maximum: 1, default: 1 },
  }, [], { untrustedContentHint: true }),
  tool('loadCzml', 'Load CZML data from inline packets or a URL.', {
    id: idSchema,
    name: { ...stringSchema, maxLength: 200 },
    data: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      maxItems: 10000,
    },
    url: urlSchema,
    sourceUri: urlSchema,
    clampToGround: booleanSchema,
    flyTo: booleanSchema,
  }, [], { untrustedContentHint: true }),
  tool('loadKml', 'Load KML or KMZ data from inline text or a URL.', {
    id: idSchema,
    name: { ...stringSchema, maxLength: 200 },
    url: urlSchema,
    data: { type: 'string', maxLength: 10000000 },
    sourceUri: urlSchema,
    clampToGround: booleanSchema,
    flyTo: booleanSchema,
  }, [], { untrustedContentHint: true }),
  tool('setEdgeDisplayMode', 'Set surface and edge rendering mode for one or all 3D Tiles layers.', {
    tilesetId: idSchema,
    mode: { type: 'string', enum: ['surfaces_only', 'surfaces_and_edges', 'edges_only'] },
  }, ['mode']),

  // Specialized visualization
  tool('playTrajectory', 'Play a moving entity along geographic coordinate tuples.', {
    id: idSchema,
    name: { ...stringSchema, maxLength: 200 },
    coordinates: { type: 'array', items: positionTupleSchema, minItems: 2, maxItems: 10000 },
    durationSeconds: { ...durationSchema, default: 10 },
    trailSeconds: { ...durationSchema, default: 2 },
    label: { type: 'string', maxLength: 200 },
  }, ['coordinates']),
  tool('addHeatmap', 'Add a heatmap from GeoJSON point features.', {
    id: idSchema,
    name: { ...stringSchema, maxLength: 200 },
    data: { type: 'object' },
    radius: createCesiumLayerStylePropertyJsonSchema('heatmapStyle', 'radius', { default: 30 }),
    gradient: { type: 'object', additionalProperties: colorSchema },
    blur: createCesiumLayerStylePropertyJsonSchema('heatmapStyle', 'blur', { default: 0.85 }),
    maxOpacity: createCesiumLayerStylePropertyJsonSchema('heatmapStyle', 'maxOpacity', { default: 0.8 }),
    minOpacity: createCesiumLayerStylePropertyJsonSchema('heatmapStyle', 'minOpacity', { default: 0 }),
    resolution: createCesiumLayerStylePropertyJsonSchema('heatmapStyle', 'resolution'),
    intensity: createCesiumLayerStylePropertyJsonSchema('heatmapStyle', 'intensity', { default: 1 }),
    weightField: { type: 'string', minLength: 1, maxLength: 200 },
    mode: { type: 'string', enum: ['kernel', 'grid', 'hex'], default: 'kernel' },
    cellSize: createCesiumLayerStylePropertyJsonSchema('heatmapStyle', 'cellSize', { default: 36 }),
  }, ['data']),
  tool('addFlowLineLayer', 'Render animated flow or OD migration lines from GeoJSON LineString features.', {
    id: idSchema,
    name: { ...stringSchema, maxLength: 200 },
    data: { type: 'object' },
    mode: { type: 'string', enum: ['flow', 'od'], default: 'flow' },
    color: colorSchema,
    width: createCesiumLayerStylePropertyJsonSchema('flowStyle', 'width', { default: 3 }),
    glowPower: createCesiumLayerStylePropertyJsonSchema('flowStyle', 'glowPower', { default: 0.25 }),
    arcHeight: createCesiumLayerStylePropertyJsonSchema('flowStyle', 'arcHeight', { default: 12000 }),
    speed: createCesiumLayerStylePropertyJsonSchema('flowStyle', 'speed', { default: 0.35 }),
    pointSize: createCesiumLayerStylePropertyJsonSchema('flowStyle', 'pointSize', { default: 7 }),
  }, ['data']),
  tool('addBarChartLayer', 'Render a 3D bar thematic layer from GeoJSON Point features.', {
    id: idSchema,
    name: { ...stringSchema, maxLength: 200 },
    data: { type: 'object' },
    valueField: { type: 'string', minLength: 1, maxLength: 200 },
    color: colorSchema,
    opacity: createCesiumLayerStylePropertyJsonSchema('barStyle', 'opacity', { default: 0.85 }),
    width: createCesiumLayerStylePropertyJsonSchema('barStyle', 'width', { default: 600 }),
    maxHeight: createCesiumLayerStylePropertyJsonSchema('barStyle', 'maxHeight', { default: 12000 }),
  }, ['data']),
  tool('addPulsePointLayer', 'Render animated pulse points from GeoJSON Point features.', {
    id: idSchema,
    name: { ...stringSchema, maxLength: 200 },
    data: { type: 'object' },
    valueField: { type: 'string', minLength: 1, maxLength: 200 },
    color: colorSchema,
    opacity: createCesiumLayerStylePropertyJsonSchema('pulseStyle', 'opacity', { default: 0.9 }),
    pointSize: createCesiumLayerStylePropertyJsonSchema('pulseStyle', 'pointSize', { default: 9 }),
    pulseScale: createCesiumLayerStylePropertyJsonSchema('pulseStyle', 'pulseScale', { default: 2.2 }),
    speed: createCesiumLayerStylePropertyJsonSchema('pulseStyle', 'speed', { default: 0.8 }),
  }, ['data']),
  tool('addProportionalSymbolLayer', 'Render proportional symbols from GeoJSON Point features.', {
    id: idSchema,
    name: { ...stringSchema, maxLength: 200 },
    data: { type: 'object' },
    valueField: { type: 'string', minLength: 1, maxLength: 200 },
    color: colorSchema,
    opacity: createCesiumLayerStylePropertyJsonSchema('symbolStyle', 'opacity', { default: 0.85 }),
    minPointSize: createCesiumLayerStylePropertyJsonSchema('symbolStyle', 'minPointSize', { default: 6 }),
    maxPointSize: createCesiumLayerStylePropertyJsonSchema('symbolStyle', 'maxPointSize', { default: 36 }),
    outlineWidth: createCesiumLayerStylePropertyJsonSchema('symbolStyle', 'outlineWidth', { default: 1 }),
  }, ['data']),
  tool('addExtrudedPolygonLayer', 'Render 3D extruded thematic polygons from GeoJSON Polygon features.', {
    id: idSchema,
    name: { ...stringSchema, maxLength: 200 },
    data: { type: 'object' },
    valueField: { type: 'string', minLength: 1, maxLength: 200 },
    color: colorSchema,
    opacity: createCesiumLayerStylePropertyJsonSchema('extrusionStyle', 'opacity', { default: 0.8 }),
    minHeight: createCesiumLayerStylePropertyJsonSchema('extrusionStyle', 'minHeight', { default: 0 }),
    maxHeight: createCesiumLayerStylePropertyJsonSchema('extrusionStyle', 'maxHeight', { default: 12000 }),
  }, ['data']),

  // Spatial selection
  {
    name: 'selectByArea',
    description: SELECT_BY_AREA_DESCRIPTION,
    inputSchema: objectSchema({
      selection: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['bbox', 'polygon'],
            description: 'bbox=a rectangle, polygon=a drawn outer ring',
          },
          bbox: {
            ...boundsTupleSchema,
            description: '[west, south, east, north] in degrees; set west > east to span the 180° meridian',
          },
          polygon: {
            type: 'array',
            items: {
              type: 'array',
              prefixItems: [longitudeSchema, latitudeSchema],
              items: numberSchema,
              minItems: 2,
              maxItems: 2,
            },
            minItems: 3,
            maxItems: 10000,
            description: 'Outer ring as [[lon, lat], ...]; at least 3 vertices, closure optional',
          },
          bufferMeters: {
            type: 'number',
            minimum: 0,
            maximum: 1000000,
            description: 'Grow the selection outward by this many meters before testing (for "within N m of ...")',
          },
        },
        required: ['kind'],
        additionalProperties: false,
      },
      layerIds: {
        type: 'array',
        items: idSchema,
        maxItems: 200,
        description: 'Restrict the search to these layers; omit to scan every layer that has features',
      },
      predicate: {
        type: 'string',
        enum: ['intersects', 'contains', 'centroid-in'],
        default: 'intersects',
        description: 'intersects=any overlap (includes a line crossing the area), contains=fully inside, centroid-in=feature center inside',
      },
      limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum matched entries to return (default 200)' },
    }, ['selection']),
    outputSchema: bridgeResultSchemaFor({
      type: 'object',
      properties: {
        matched: { type: 'array', items: selectedFeatureSchema },
        truncated: { type: 'boolean' },
        matchedCount: { type: 'integer', minimum: 0 },
        scannedCount: { type: 'integer', minimum: 0 },
        scannedLayerCount: { type: 'integer', minimum: 0 },
        area: areaMetricSchema,
        bounds: boundsObjectSchema,
        matchedBounds: boundsObjectSchema,
        predicate: { type: 'string', enum: ['intersects', 'contains', 'centroid-in'] },
        kind: { type: 'string', enum: ['bbox', 'polygon'] },
      },
      required: [
        'matched',
        'truncated',
        'matchedCount',
        'scannedCount',
        'scannedLayerCount',
        'predicate',
        'kind',
      ],
      additionalProperties: false,
    }),
    ...resolveCesiumToolMetadata('selectByArea', SELECT_BY_AREA_DESCRIPTION, { readOnlyHint: true }),
  },
]
