import Collection from 'ol/Collection.js'
import { MCP_EXPORT_BYTES, propertiesOf, readFeatureGeometry, replaceFeatureGeometry, readLayerFeatures, writeLayerFeatures } from './geojson-layer.js'
import OlMap from 'ol/Map.js'
import View from 'ol/View.js'
import Feature from 'ol/Feature.js'
import GeoJSON from 'ol/format/GeoJSON.js'
import type Geometry from 'ol/geom/Geometry.js'
import Point from 'ol/geom/Point.js'
import LineString from 'ol/geom/LineString.js'
import Polygon from 'ol/geom/Polygon.js'
import TileLayer from 'ol/layer/Tile.js'
import VectorLayer from 'ol/layer/Vector.js'
import OSM from 'ol/source/OSM.js'
import VectorSource from 'ol/source/Vector.js'
import Draw from 'ol/interaction/Draw.js'
import DragBox from 'ol/interaction/DragBox.js'
import Select from 'ol/interaction/Select.js'
import type Interaction from 'ol/interaction/Interaction.js'
import { always } from 'ol/events/condition.js'
import { fromLonLat, toLonLat, transformExtent } from 'ol/proj.js'
import { getArea, getLength } from 'ol/sphere.js'
import { Circle as CircleStyle, Fill, Stroke, Style, Text } from 'ol/style.js'
import type { Coordinate, MapLayerSummary, MapToolName, MapViewState } from '@openlayers-mcp/contracts'
import { createStableId, parseFeatureCollection } from '@openlayers-mcp/core'

export interface OpenLayersAdapterOptions {
  target: HTMLElement
  onEvent?: (event: MapViewerEvent) => void
}

export interface MapViewerEvent {
  type: 'map:ready' | 'map:state' | 'map:pointer' | 'feature:edit' | 'feature:selected' | 'drawing:created' | 'measurement:completed'
  data?: unknown
}

export type MapInteractionMode =
  | 'none'
  | 'select'
  | 'edit-geometry'
  | 'box-select'
  | 'draw-point'
  | 'draw-line'
  | 'draw-polygon'
  | 'measure-distance'
  | 'measure-area'

interface ManagedLayer {
  summary: MapLayerSummary
  layer: VectorLayer<VectorSource<Feature<Geometry>>>
}

type CommandParams = Record<string, unknown>

const DEFAULT_CENTER: Coordinate = [114.0579, 22.5431]

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function makeStyle(color: string, options: { width?: number; fillOpacity?: number; name?: string } = {}): Style {
  const width = options.width ?? 3
  const fillColor = color.startsWith('#') && color.length === 7
    ? `${color}${Math.round((options.fillOpacity ?? 0.18) * 255).toString(16).padStart(2, '0')}`
    : color

  return new Style({
    image: new CircleStyle({
      radius: 7,
      fill: new Fill({ color }),
      stroke: new Stroke({ color: '#ffffff', width: 2 }),
    }),
    stroke: new Stroke({ color, width }),
    fill: new Fill({ color: fillColor }),
    ...(options.name ? {
      text: new Text({
        text: options.name,
        offsetY: -16,
        font: '12px system-ui, sans-serif',
        fill: new Fill({ color: '#172033' }),
        stroke: new Stroke({ color: '#ffffff', width: 3 }),
      }),
    } : {}),
  })
}

export class OpenLayersMapAdapter {
  private readonly map: OlMap

  private readonly managedLayers = new Map<string, ManagedLayer>()
  private readonly onEvent: ((event: MapViewerEvent) => void) | undefined
  private activeInteractions: Interaction[] = []
  private measurementLayer?: VectorLayer<VectorSource<Feature<Geometry>>>

  constructor(options: OpenLayersAdapterOptions) {
    this.onEvent = options.onEvent
    this.map = new OlMap({
      target: options.target,
      layers: [new TileLayer({
        source: new OSM(),
        properties: { id: 'basemap-osm', name: 'OpenStreetMap', managed: false },
      })],
      view: new View({
        center: fromLonLat(DEFAULT_CENTER),
        zoom: 10,
        minZoom: 2,
        maxZoom: 22,
      }),
    })

    this.map.on('moveend', () => {
      this.onEvent?.({ type: 'map:state', data: this.getMapState() })
    })
    this.map.on('pointermove', event => {
      if (event.dragging) return
      const coordinate = toLonLat(event.coordinate)
      this.onEvent?.({ type: 'map:pointer', data: { longitude: coordinate[0], latitude: coordinate[1] } })
    })
    this.onEvent?.({ type: 'map:ready', data: this.getMapState() })
  }

  setInteractionMode(mode: MapInteractionMode): void {
    this.clearInteractions()
    if (mode === 'none') return

    if (mode === 'select' || mode === 'edit-geometry') {
      const interaction = new Select({ layers: layer => layer.get('managed') === true })
      interaction.on('select', event => {
        const feature = event.selected[0]
        if (!feature) return
        const layer = interaction.getLayer(feature)
        const layerId = layer?.get('id') as string | undefined
        const managed = layerId === undefined ? undefined : this.managedLayers.get(layerId)
        if (!managed || layerId === undefined) return
        if (mode === 'edit-geometry') {
          const featureId = feature.getId()
          interaction.getFeatures().clear() // allow reopening the same point after cancel
          if (featureId !== undefined) this.onEvent?.({type:'feature:edit',data:{layerId,featureId}})
          return
        }
        const properties = propertiesOf(feature as Feature<Geometry>)
        this.onEvent?.({
          type: 'feature:selected',
          data: {
            layerId,
            layerName: managed.summary.name,
            featureId: feature.getId() ?? null,
            geometryType: feature.getGeometry()?.getType() ?? null,
            properties,
          },
        })
      })
      this.addInteraction(interaction)
      return
    }

    if (mode === 'box-select') {
      const interaction = new DragBox({ condition: always })
      interaction.on('boxend', () => {
        const extent = interaction.getGeometry().getExtent()
        const bounds = transformExtent(extent, 'EPSG:3857', 'EPSG:4326')
        const result = this.selectByArea({ bbox: bounds })
        this.onEvent?.({ type: 'feature:selected', data: result })
      })
      this.addInteraction(interaction)
      return
    }

    const isMeasurement = mode === 'measure-distance' || mode === 'measure-area'
    const source = isMeasurement
      ? this.ensureMeasurementLayer().getSource()!
      : this.ensureDrawingLayer().layer.getSource()!
    const drawType = mode === 'draw-point'
      ? 'Point'
      : mode === 'draw-polygon' || mode === 'measure-area'
        ? 'Polygon'
        : 'LineString'
    const interaction = new Draw({ source, type: drawType })
    interaction.on('drawend', event => {
      const feature = event.feature as Feature<Geometry>
      const geometry = feature.getGeometry()
      if (!geometry) return
      const format = new GeoJSON()
      const geoJsonGeometry = format.writeGeometryObject(geometry, {
        dataProjection: 'EPSG:4326',
        featureProjection: 'EPSG:3857',
      })

      if (isMeasurement) {
        const result = this.measure({ geometry: geoJsonGeometry })
        this.onEvent?.({ type: 'measurement:completed', data: result })
        return
      }

      const drawing = this.ensureDrawingLayer()
      const featureId = createStableId('feature')
      feature.setId(featureId)
      queueMicrotask(() => {
        drawing.summary.featureCount = drawing.layer.getSource()?.getFeatures().length ?? 0
        this.onEvent?.({
          type: 'drawing:created',
          data: {
            layerId: drawing.summary.id,
            featureId,
            geometry: geoJsonGeometry,
            properties: propertiesOf(feature),
          },
        })
      })
    })
    this.addInteraction(interaction)
  }

  zoomBy(delta: number): number {
    if (!Number.isFinite(delta)) throw new TypeError('Zoom delta must be a finite number')
    const view = this.map.getView()
    const nextZoom = Math.min(22, Math.max(2, (view.getZoom() ?? 10) + delta))
    view.animate({ zoom: nextZoom, duration: 160 })
    return nextZoom
  }

  async execute(action: MapToolName, params: CommandParams): Promise<unknown> {
    switch (action) {
      case 'get_map_state':
        return this.getMapState()
      case 'set_view':
        return this.setView(params)
      case 'add_marker':
        return this.addGeometryLayer('marker', params, new Point(fromLonLat([
          asNumber(params.longitude, 0),
          asNumber(params.latitude, 0),
        ])))
      case 'add_polyline':
        return this.addGeometryLayer('line', params, new LineString(this.projectCoordinates(params.coordinates)))
      case 'add_polygon':
        return this.addGeometryLayer('polygon', params, new Polygon(this.projectRings(params.coordinates)))
      case 'add_geojson_layer':
        return this.addGeoJsonLayer(params)
      case 'get_feature_geometry':
      case 'replace_feature_geometry': {
        const {layerId, featureId} = params
        if (typeof layerId !== 'string' || (typeof featureId !== 'string' && typeof featureId !== 'number'))
          throw new TypeError('A layer ID and typed feature ID are required')
        const managed = this.managedLayers.get(layerId)
        if (!managed) throw new Error('Layer not found: ' + layerId)
        const feature = managed.layer.getSource()?.getFeatureById(featureId)
        if (!feature || Array.isArray(feature) || feature.getId() !== featureId) throw new Error('Feature not found: ' + featureId)
        const fixedType = {marker:'Point', line:'LineString', polygon:'Polygon', drawing:undefined, geojson:undefined}[managed.summary.type]
        return {layerId,featureId,...(action === 'get_feature_geometry' ? readFeatureGeometry(feature)
          : replaceFeatureGeometry(feature,params.expectedRevision,params.geometry,fixedType,params.allowDimensionLoss === true))}
      }
      case 'export_layer_geojson':
        return this.exportLayer(String(params.id), MCP_EXPORT_BYTES)
      case 'list_layers':
        return this.listLayers()
      case 'set_layer_visibility':
        return this.setLayerVisibility(params)
      case 'remove_layer':
        return this.removeLayer(params)
      case 'select_by_area':
        return this.selectByArea(params)
      case 'measure':
        return this.measure(params)
      default: {
        const exhaustive: never = action
        throw new Error(`Unsupported map command: ${String(exhaustive)}`)
      }
    }
  }

  getMapState(): MapViewState {
    const view = this.map.getView()
    const center = view.getCenter()
    const size = this.map.getSize() ?? [1024, 768]
    const extent = view.calculateExtent(size)
    const geographicBounds = transformExtent(extent, 'EPSG:3857', 'EPSG:4326')
    const geographicCenter = center ? toLonLat(center) : DEFAULT_CENTER

    return {
      center: [geographicCenter[0] ?? DEFAULT_CENTER[0], geographicCenter[1] ?? DEFAULT_CENTER[1]],
      zoom: view.getZoom() ?? 0,
      rotation: view.getRotation(),
      bounds: [
        geographicBounds[0] ?? -180,
        geographicBounds[1] ?? -90,
        geographicBounds[2] ?? 180,
        geographicBounds[3] ?? 90,
      ],
      projection: 'EPSG:3857',
    }
  }

  private setView(params: CommandParams): { center: Coordinate; zoom: number } {
    const longitude = asNumber(params.longitude, DEFAULT_CENTER[0])
    const latitude = asNumber(params.latitude, DEFAULT_CENTER[1])
    const view = this.map.getView()
    const targetZoom = asNumber(params.zoom, view.getZoom() ?? 10)
    const duration = asNumber(params.durationMs, 500)
    const center = fromLonLat([longitude, latitude])

    if (duration > 0) {
      view.animate({ center, zoom: targetZoom, duration })
    } else {
      view.setCenter(center)
      view.setZoom(targetZoom)
    }

    return { center: [longitude, latitude], zoom: targetZoom }
  }

  private addGeometryLayer(
    type: 'marker' | 'line' | 'polygon',
    params: CommandParams,
    geometry: Geometry,
  ): { layerId: string; featureId: string; featureCount: number } {
    const layerId = createStableId(type, typeof params.id === 'string' ? params.id : undefined)
    const featureId = `${layerId}:feature:1`
    const name = typeof params.name === 'string' && params.name.trim() ? params.name.trim() : layerId
    const color = typeof params.color === 'string' ? params.color : '#2563eb'
    const feature = new Feature({ geometry, name })
    feature.setId(featureId)
    const source = new VectorSource<Feature<Geometry>>({ features: [feature] })
    const layer = new VectorLayer({ source, style: makeStyle(color, {
      width: asNumber(params.width, 3),
      fillOpacity: asNumber(params.fillOpacity, 0.18),
      ...(type === 'marker' ? { name } : {}),
    }) })

    this.registerLayer({ id: layerId, name, type, visible: true, featureCount: 1 }, layer)
    return { layerId, featureId, featureCount: 1 }
  }

  private addGeoJsonLayer(params: CommandParams): { layerId: string; featureCount: number } {
    const data = parseFeatureCollection(params.data)
    const layerId = createStableId('geojson', typeof params.id === 'string' ? params.id : undefined)
    const name = typeof params.name === 'string' && params.name.trim() ? params.name.trim() : layerId
    const color = typeof params.color === 'string' ? params.color : '#2563eb'
    const features = readLayerFeatures(data, layerId)
    const source = new VectorSource({ features: new Collection(features) })
    const layer = new VectorLayer({ source, style: makeStyle(color) })
    this.registerLayer({
      id: layerId,
      name,
      type: 'geojson',
      visible: true,
      featureCount: features.length,
    }, layer)

    const extent = source.getExtent()
    if (features.length > 0 && extent && extent.every(Number.isFinite)) {
      this.map.getView().fit(extent, { padding: [72, 72, 72, 72], maxZoom: 17, duration: 350 })
    }

    return { layerId, featureCount: features.length }
  }

  private registerLayer(summary: MapLayerSummary, layer: VectorLayer<VectorSource<Feature<Geometry>>>): void {
    if (this.managedLayers.has(summary.id)) throw new Error(`Layer already exists: ${summary.id}`)
    layer.set('id', summary.id)
    layer.set('name', summary.name)
    layer.set('managed', true)
    layer.setZIndex(10 + this.managedLayers.size)
    this.map.addLayer(layer)
    this.managedLayers.set(summary.id, { summary, layer })
  }

  private ensureDrawingLayer(): ManagedLayer {
    const existing = this.managedLayers.get('ui-drawings')
    if (existing) return existing
    const summary: MapLayerSummary = {
      id: 'ui-drawings',
      name: '手绘要素',
      type: 'drawing',
      visible: true,
      featureCount: 0,
    }
    const layer = new VectorLayer({ source: new VectorSource<Feature<Geometry>>(), style: makeStyle('#0f766e') })
    this.registerLayer(summary, layer)
    return this.managedLayers.get(summary.id)!
  }

  private ensureMeasurementLayer(): VectorLayer<VectorSource<Feature<Geometry>>> {
    if (this.measurementLayer) return this.measurementLayer
    this.measurementLayer = new VectorLayer({
      source: new VectorSource<Feature<Geometry>>(),
      style: makeStyle('#d97706', { width: 2, fillOpacity: 0.12 }),
    })
    this.measurementLayer.set('managed', false)
    this.map.addLayer(this.measurementLayer)
    return this.measurementLayer
  }

  private addInteraction(interaction: Interaction): void {
    this.activeInteractions.push(interaction)
    this.map.addInteraction(interaction)
  }

  private clearInteractions(): void {
    for (const interaction of this.activeInteractions) this.map.removeInteraction(interaction)
    this.activeInteractions = []
    this.measurementLayer?.getSource()?.clear()
  }

  exportLayer(id: string, maxBytes?: number) {
    const managed = this.managedLayers.get(id)
    if (!managed) throw new Error('Layer not found: ' + id)
    const source = managed.layer.getSource()
    if (!source) throw new Error('Layer source unavailable: ' + id)
    return writeLayerFeatures(source.getFeatures(), maxBytes)
  }

  private listLayers(): MapLayerSummary[] {
    return [...this.managedLayers.values()].map(({ summary, layer }) => ({
      ...summary,
      visible: layer.getVisible(),
      featureCount: layer.getSource()?.getFeatures().length ?? 0,
    }))
  }

  private setLayerVisibility(params: CommandParams): { id: string; visible: boolean } {
    const id = String(params.id)
    const managed = this.managedLayers.get(id)
    if (!managed) throw new Error(`Layer not found: ${id}`)
    const visible = params.visible === true
    managed.layer.setVisible(visible)
    managed.summary.visible = visible
    return { id, visible }
  }

  private removeLayer(params: CommandParams): { id: string; removed: true } {
    const id = String(params.id)
    const managed = this.managedLayers.get(id)
    if (!managed) throw new Error(`Layer not found: ${id}`)
    this.map.removeLayer(managed.layer)
    this.managedLayers.delete(id)
    return { id, removed: true }
  }

  private selectByArea(params: CommandParams): { bbox: number[]; matches: unknown[]; count: number } {
    const bbox = params.bbox as [number, number, number, number]
    const extent = transformExtent(bbox, 'EPSG:4326', 'EPSG:3857')
    const matches: unknown[] = []

    for (const [layerId, managed] of this.managedLayers) {
      managed.layer.getSource()?.forEachFeatureIntersectingExtent(extent, feature => {
        const geometry = feature.getGeometry()
        const properties = propertiesOf(feature as Feature<Geometry>)
        matches.push({
          layerId,
          layerName: managed.summary.name,
          featureId: feature.getId() ?? null,
          geometryType: geometry?.getType() ?? null,
          properties,
        })
      })
    }

    return { bbox, matches, count: matches.length }
  }

  private measure(params: CommandParams): { geometryType: string; value: number; unit: 'm' | 'km' | 'm²' | 'km²' } {
    const format = new GeoJSON()
    const geometry = format.readGeometry(params.geometry, {
      dataProjection: 'EPSG:4326',
      featureProjection: 'EPSG:3857',
    })
    if (!geometry) throw new TypeError('GeoJSON geometry is empty')
    const type = geometry.getType()

    if (type === 'LineString' || type === 'MultiLineString') {
      const meters = getLength(geometry, { projection: 'EPSG:3857' })
      return meters >= 1000
        ? { geometryType: type, value: Number((meters / 1000).toFixed(3)), unit: 'km' }
        : { geometryType: type, value: Number(meters.toFixed(2)), unit: 'm' }
    }
    if (type === 'Polygon' || type === 'MultiPolygon') {
      const squareMeters = getArea(geometry, { projection: 'EPSG:3857' })
      return squareMeters >= 1_000_000
        ? { geometryType: type, value: Number((squareMeters / 1_000_000).toFixed(3)), unit: 'km²' }
        : { geometryType: type, value: Number(squareMeters.toFixed(2)), unit: 'm²' }
    }
    throw new TypeError(`Measurement is not supported for ${type}`)
  }

  private projectCoordinates(value: unknown): number[][] {
    if (!Array.isArray(value)) throw new TypeError('coordinates must be an array')
    return value.map((coordinate, index) => {
      if (!Array.isArray(coordinate) || coordinate.length < 2
        || typeof coordinate[0] !== 'number' || typeof coordinate[1] !== 'number') {
        throw new TypeError(`Invalid coordinate at index ${index}`)
      }
      return fromLonLat([coordinate[0], coordinate[1]])
    })
  }

  private projectRings(value: unknown): number[][][] {
    if (!Array.isArray(value)) throw new TypeError('coordinates must be an array of rings')
    return value.map((ring, index) => {
      const projected = this.projectCoordinates(ring)
      if (projected.length < 4) throw new TypeError(`Polygon ring ${index} must contain at least four positions`)
      const first = projected[0]
      const last = projected.at(-1)
      if (!first || !last || first[0] !== last[0] || first[1] !== last[1]) {
        throw new TypeError(`Polygon ring ${index} must be closed`)
      }
      return projected
    })
  }

  dispose(): void {
    this.clearInteractions()
    this.managedLayers.clear()
    this.map.setTarget(undefined)
  }
}

