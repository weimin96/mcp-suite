import Collection from 'ol/Collection.js'
import { geometryVersion, MCP_EXPORT_BYTES, propertiesOf, readFeatureGeometry, replaceFeatureGeometry, readLayerFeatures, writeLayerFeatures } from './geojson-layer.js'
import {ViewportVectors,remoteReadOnlyError} from './viewport-vectors.js'
import {mapToolSchemas} from '@openlayers-mcp/contracts'
import {BusinessLayers} from './business-layer.js'
import {DefaultMapLayers} from './default-layers.js'
import {isSpatialAnalysisTool} from '@openlayers-mcp/contracts'
import {assertEditableTopology,diagnoseTopology,runSpatialAnalysis} from '@openlayers-mcp/core'
import {executeFeatureWorkflow, featureAt, selectedGeoJson} from './feature-workflow.js'
import {installVertexEditor} from './feature-workflow-vertices.js'
import {FeatureSnap, writeGestureGeometry} from './feature-snap.js'
import {executeBatchAttributes} from './p6-editing.js'
import OlMap from 'ol/Map.js'
import View from 'ol/View.js'
import Feature from 'ol/Feature.js'
import GeoJSON from 'ol/format/GeoJSON.js'
import type Geometry from 'ol/geom/Geometry.js'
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
import type { Coordinate, MapLayerSummary, MapToolName, MapViewState, MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { createStableId, parseFeatureCollection, parseSessionSnapshot } from '@openlayers-mcp/core'

export interface OpenLayersAdapterOptions {
  target: HTMLElement
  onEvent?: (event: MapViewerEvent) => void
}

export interface MapViewerEvent {
  type: 'viewport:changed' | 'viewport:selected' | 'map:ready' | 'map:state' | 'map:pointer' | 'feature:edit' | 'feature:vertices' | 'feature:hint' | 'feature:snap' | 'feature:box' | 'feature:selected' | 'drawing:created' | 'measurement:completed'
  data?: unknown
}

export type MapInteractionMode =
  | 'none'
  | 'select'
  | 'edit-geometry'
  | 'vertices'
  | 'box-select'
  | 'draw-point'
  | 'draw-line'
  | 'draw-polygon'
  | 'measure-distance'
  | 'measure-area'

interface ManagedLayer {
  summary: MapLayerSummary
  style: MapSessionSnapshot['layers'][number]['style']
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
  readonly defaultLayers: DefaultMapLayers
  private readonly map: OlMap

  private readonly remote:ViewportVectors
  private readonly business:BusinessLayers
  private readonly managedLayers = new Map<string, ManagedLayer>()
  private readonly onEvent: ((event: MapViewerEvent) => void) | undefined
  private releaseVertexEditor?: () => void
  private snapEnabled=true
  private snap?:FeatureSnap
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

    const vectorStyle=(color:string,summary:MapLayerSummary,style:ManagedLayer['style'])=>
      makeStyle(color,{...style,...(summary.type==='marker'?{name:summary.name}:{})})
    this.defaultLayers = new DefaultMapLayers(this.map)
    this.remote=new ViewportVectors({
      map:this.map,camera:()=>this.getMapState(),lookup:id=>this.business.wfs(id),
      style:s=>makeStyle(s.color??'#2563eb',s),changed:id=>this.onEvent?.({type:'viewport:changed',data:id}),
    })
    this.business=new BusinessLayers(this.map,{
      getVector:id=>this.managedLayers.get(id)??this.remote.get(id),
      addViewport:doc=>this.remote.add(doc),
      baseStyle:(summary,style)=>vectorStyle(style.color??'#2563eb',summary,style),
      colorStyle:vectorStyle,
    })
    this.map.getView().on(['change:center','change:resolution','change:rotation'],()=>this.remote.update())
    this.map.on('change:size',()=>this.remote.update())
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

  configureBusinessSources(value:unknown):void { this.business.configure(value);this.remote.update(true) }
  previewBusinessSource(id:string,signal:AbortSignal){return this.business.preview(id,this.getMapState(),signal)}
  setViewportSessionActive(active:boolean){this.remote.setActive(active)}
  refreshViewport(id:string){this.remote.retry(id)}

  setVertexSnapping(enabled:boolean):void {
    this.snapEnabled=enabled
    this.snap?.setActive(enabled)
    if(!enabled)this.onEvent?.({type:'feature:snap',data:false})
  }

  private createSnap():FeatureSnap {
    const snap=new FeatureSnap(()=>[...this.managedLayers.values()].flatMap(({layer})=>{
      const source=layer.getSource()
      return layer.getVisible()&&layer.getOpacity()>0&&source?[source]:[]
    }))
    snap.setActive(this.snapEnabled)
    snap.on('snap',()=>this.onEvent?.({type:'feature:snap',data:true}))
    snap.on('unsnap',()=>this.onEvent?.({type:'feature:snap',data:false}))
    this.snap=snap
    return snap
  }

  selectionRevisions(layerId:string, ids:(string|number)[]) {
    const source=this.managedLayers.get(layerId)?.layer.getSource()
    if(!source)throw new Error('找不到矢量图层：'+layerId)
    return ids.map(featureId=>({featureId,expectedRevision:geometryVersion(featureAt(source,featureId))}))
  }

  setInteractionMode(mode: MapInteractionMode): void {
    this.clearInteractions()
    if (mode === 'none') return

    if (mode === 'vertices') {
      const snap=this.createSnap()
      this.releaseVertexEditor = installVertexEditor(this.map,makeStyle('#d97706'),snap,data=>this.onEvent?.({type:'feature:vertices',data}),
        data=>this.onEvent?.({type:'feature:hint',data}))
      this.addInteraction(snap) // last added receives pointer events before Modify
      return
    }
    if (mode === 'select' || mode === 'edit-geometry') {
      const interaction = new Select({ layers: layer => layer.get('managed') === true && (mode==='select'||!layer.get('readOnlyViewport')) })
      interaction.on('select', event => {
        const feature = event.selected[0]
        if (!feature) return
        const layer = interaction.getLayer(feature)
        const layerId = layer?.get('id') as string | undefined
        if(mode==='select' && layerId && this.remote.get(layerId)){
          const picked=feature as Feature<Geometry>
          interaction.getFeatures().clear()
          this.onEvent?.({type:'viewport:selected',data:{...this.remote.identify(layerId,picked),properties:propertiesOf(picked)}})
          return
        }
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
        this.onEvent?.({ type: 'feature:box', data: {bbox:bounds} })
      })
      this.addInteraction(interaction)
      return
    }

    const isMeasurement = mode === 'measure-distance' || mode === 'measure-area'
    // Keep provisional sketches out of the authoritative layer until the Viewer
    // can serialize the edit with concurrent MCP commands. Measurements are local.
    const source = isMeasurement ? this.ensureMeasurementLayer().getSource()! : undefined
    const drawType = mode === 'draw-point'
      ? 'Point'
      : mode === 'draw-polygon' || mode === 'measure-area'
        ? 'Polygon'
        : 'LineString'
    const interaction = new Draw({ ...(source ? {source} : {}), type: drawType })
    const snap=isMeasurement?undefined:this.createSnap()
    interaction.on('drawend', event => {
      const feature = event.feature as Feature<Geometry>
      const geometry = feature.getGeometry()
      if (!geometry) return
      if (isMeasurement) {
        const geoJsonGeometry = new GeoJSON().writeGeometryObject(geometry, {
          dataProjection:'EPSG:4326',featureProjection:'EPSG:3857',
        })
        const result = this.measure({ geometry: geoJsonGeometry })
        this.onEvent?.({ type: 'measurement:completed', data: result })
        return
      }

      const exact=writeGestureGeometry(geometry,undefined,snap?.captured)
      snap?.captured.clear()
      this.onEvent?.({ type: 'drawing:created', data: { geometry: exact } })
    })
    this.addInteraction(interaction)
    if(snap)this.addInteraction(snap)
  }

  zoomBy(delta: number): number {
    if (!Number.isFinite(delta)) throw new TypeError('Zoom delta must be a finite number')
    const view = this.map.getView()
    const nextZoom = Math.min(22, Math.max(2, (view.getZoom() ?? 10) + delta))
    view.animate({ zoom: nextZoom, duration: 160 })
    return nextZoom
  }

  async execute(action: MapToolName, params: CommandParams, animate = true): Promise<unknown> {
    const ref=String(params.layerId??params.id??'')
    if(action==='query_viewport_features')return this.remote.query(mapToolSchemas[action].parse(params))
    const remote=this.remote.get(ref)
    if(remote){
      if(action==='get_feature'){const p=mapToolSchemas[action].parse(params);return this.remote.readOne(ref,p.featureId)}
      if(action==='export_selected_geojson'){const p=mapToolSchemas[action].parse(params);return this.remote.selected(ref,p.featureIds,MCP_EXPORT_BYTES-4096)}
      if(action==='set_layer_visibility'){
        const {visible}=mapToolSchemas[action].parse(params);remote.layer.setVisible(visible);this.remote.update();return {id:ref,visible}
      }
      if(action==='remove_layer'){this.remote.remove(ref);return {id:ref,removed:true}}
      if(action==='set_layer_opacity'){const result=this.business.execute(action,params);this.remote.update();return result}
      if(!['move_layer','set_layer_field_style'].includes(action))throw remoteReadOnlyError()
    }
    if(isSpatialAnalysisTool(action)) return runSpatialAnalysis(action,params,id=>this.exportLayer(id))
    switch (action) {
      case 'query_saved_features': case 'aggregate_saved_features': case 'save_analysis_layer':
        throw new Error('This operation requires the persistent Runtime')
      case 'validate_feature_topology': return diagnoseTopology(params.geometry)
      case 'preview_batch_attributes': case 'apply_batch_attributes': {
        const source=this.managedLayers.get(String(params.layerId))?.layer.getSource()
        if(!source)throw new Error('Vector layer not found: '+params.layerId)
        return executeBatchAttributes(action,params,source)
      }
      case 'list_business_sources': case 'add_business_layer': case 'move_layer': case 'set_layer_opacity': case 'set_layer_field_style':
        return this.business.execute(action,params)
      case 'get_feature': case 'query_features': case 'insert_feature': case 'delete_feature':
      case 'update_feature_properties': case 'export_selected_geojson': {
        const managed=this.managedLayers.get(String(params.layerId)), source=managed?.layer.getSource()
        if (!managed || !source) throw new Error('Vector layer not found: '+params.layerId)
        const fixed=managed.summary.type==='marker'?'Point':managed.summary.type==='line'?'LineString':managed.summary.type==='polygon'?'Polygon':undefined
        return executeFeatureWorkflow(action,params,source,fixed)
      }
      case 'get_map_state':
        return this.getMapState()
      case 'set_view':
        return this.setView(animate ? params : {...params,durationMs:0})
      case 'add_marker':
        return this.addGeometryLayer('marker', params, {type:'Point', coordinates:[params.longitude, params.latitude]})
      case 'add_polyline':
        return this.addGeometryLayer('line', params, {type:'LineString', coordinates:params.coordinates})
      case 'add_polygon':
        return this.addGeometryLayer('polygon', params, {type:'Polygon', coordinates:params.coordinates})
      case 'add_geojson_layer':
        return this.addGeoJsonLayer(params, animate)
      case 'get_feature_geometry':
      case 'replace_feature_geometry': {
        const {layerId, featureId} = params
        if (typeof layerId !== 'string' || (typeof featureId !== 'string' && typeof featureId !== 'number'))
          throw new TypeError('A layer ID and typed feature ID are required')
        const managed = this.managedLayers.get(layerId)
        if (!managed) throw new Error('Layer not found: ' + layerId)
        const feature = managed.layer.getSource()?.getFeatureById(featureId)
        if (!feature || Array.isArray(feature) || feature.getId() !== featureId) throw new Error('Feature not found: ' + featureId)
        const fixedType = managed.summary.type==='marker'?'Point':managed.summary.type==='line'?'LineString':managed.summary.type==='polygon'?'Polygon':undefined
        return {layerId,featureId,...(action === 'get_feature_geometry' ? readFeatureGeometry(feature)
          : replaceFeatureGeometry(feature,params.expectedRevision,params.geometry,fixedType,params.allowDimensionLoss === true))}
      }
      case 'export_layer_geojson':
        return this.exportLayer(String(params.id), MCP_EXPORT_BYTES)
      case 'list_layers':
        return this.listLayers()
      case 'set_layer_visibility':
        return this.business.hasRaster(String(params.id)) ? this.business.execute(action,params) : this.setLayerVisibility(params)
      case 'remove_layer':
        return this.business.hasRaster(String(params.id)) ? this.business.execute(action,params) : this.removeLayer(params)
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

    view.cancelAnimations()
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
    geometry: unknown,
  ): { layerId: string; featureId: string; featureCount: number } {
    const layerId = createStableId(type, typeof params.id === 'string' ? params.id : undefined)
    const featureId = `${layerId}:feature:1`
    const name = typeof params.name === 'string' && params.name.trim() ? params.name.trim() : layerId
    const style = {color: typeof params.color === 'string' ? params.color : '#2563eb',
      width: asNumber(params.width, 3), fillOpacity: asNumber(params.fillOpacity, 0.18)}
    const data = parseFeatureCollection({type:'FeatureCollection',features:[
      {type:'Feature',id:featureId,properties:{name},geometry},
    ]})
    assertEditableTopology(geometry)
    const layer = this.makeVectorLayer(data, layerId, name, type, style)
    this.registerLayer({ id: layerId, name, type, visible: true, featureCount: 1 }, layer, style)
    return { layerId, featureId, featureCount: 1 }
  }

  private addGeoJsonLayer(params: CommandParams, animate: boolean): { layerId: string; featureCount: number } {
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
    }, layer, {color})

    const extent = source.getExtent()
    if (features.length > 0 && extent && extent.every(Number.isFinite)) {
      this.map.getView().fit(extent, { padding: [72, 72, 72, 72], maxZoom: 17, ...(animate ? {duration:350} : {}) })
    }

    return { layerId, featureCount: features.length }
  }

  private registerLayer(summary: MapLayerSummary, layer: VectorLayer<VectorSource<Feature<Geometry>>>, style: ManagedLayer['style']): void {
    if (this.managedLayers.has(summary.id) || this.business.hasRaster(summary.id) || this.remote.get(summary.id)) throw new Error(`Layer already exists: ${summary.id}`)
    layer.set('id', summary.id)
    layer.set('name', summary.name)
    layer.set('managed', true)
    layer.setZIndex(10) // identical z-index preserves managed-layer collection order after removals
    this.map.addLayer(layer)
    this.managedLayers.set(summary.id, { summary, layer, style })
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
    const layer = new VectorLayer({ source: new VectorSource({features:new Collection<Feature<Geometry>>()}), style: makeStyle('#0f766e') })
    this.registerLayer(summary, layer, {color:'#0f766e'})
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
    this.releaseVertexEditor?.(); delete this.releaseVertexEditor
    if(this.snap){delete this.snap;this.onEvent?.({type:'feature:snap',data:false})}
    for (const interaction of this.activeInteractions) this.map.removeInteraction(interaction)
    this.activeInteractions = []
    this.measurementLayer?.getSource()?.clear()
  }

  exportSelection(id:string,featureIds:(string|number)[]) {
    if(this.remote.get(id))return this.remote.selected(id,featureIds)
    const source=this.managedLayers.get(id)?.layer.getSource()
    if(!source) throw new Error('Vector layer not found: '+id)
    return selectedGeoJson(source,featureIds)
  }

  exportLayer(id: string, maxBytes?: number) {
    if(this.remote.get(id))throw remoteReadOnlyError()
    if(this.business.hasRaster(id)) throw new Error('Raster layers have no vector features to export: '+id)
    const managed = this.managedLayers.get(id)
    if (!managed) throw new Error('Layer not found: ' + id)
    const source = managed.layer.getSource()
    if (!source) throw new Error('Layer source unavailable: ' + id)
    return writeLayerFeatures(source.getFeaturesCollection()?.getArray() ?? source.getFeatures(), maxBytes)
  }

  private listLayers(): MapLayerSummary[] {
    return this.business.joinSummaries([...this.remote.summaries(),...[...this.managedLayers.values()].map(({ summary, layer }) => ({
      ...summary,
      visible: layer.getVisible(),
      featureCount: layer.getSource()?.getFeatures().length ?? 0,
    }))])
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

    const excludedViewportLayerIds=this.remote.summaries().map(r=>r.id)
    return { bbox, matches, count: matches.length, ...(excludedViewportLayerIds.length?{scope:'local-layers',excludedViewportLayerIds}:{}) }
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

  private makeVectorLayer(data: ReturnType<typeof parseFeatureCollection>, id: string, name: string,
    type: MapLayerSummary['type'], style: ManagedLayer['style']) {
    const features = readLayerFeatures(data, id)
    return new VectorLayer({ source: new VectorSource({ features: new Collection(features) }),
      style: makeStyle(style.color ?? '#2563eb', {...style, ...(type === 'marker' ? {name} : {})}) })
  }

  addDrawing(geometry: unknown): string {
    assertEditableTopology(geometry)
    const layerId = 'ui-drawings', featureId = createStableId('feature')
    const [feature] = readLayerFeatures(parseFeatureCollection({type:'FeatureCollection',features:[
      {type:'Feature',id:featureId,geometry,properties:null},
    ]}), layerId)
    if (!feature) throw new Error('Invalid drawing')
    const layer = this.ensureDrawingLayer()
    if (layer.summary.type !== 'drawing') throw new Error('Layer ID ui-drawings is already in use')
    layer.layer.getSource()!.addFeature(feature)
    return featureId
  }

  snapshot(): MapSessionSnapshot {
    const {center,zoom,rotation} = this.getMapState()
    return {version:1,view:{center,zoom,rotation},layers:this.business.joinSnapshots([...this.remote.documents(),...[...this.managedLayers.values()].map(({summary,layer,style}) => ({
      id:summary.id,name:summary.name,type:summary.type,visible:layer.getVisible(),style:structuredClone(style),
      data:this.exportLayer(summary.id),
    }))])}
  }

  /** Prepare layers first; hydration never partially clears the current map, animates or auto-fits. */
  restore(snapshot: MapSessionSnapshot | null): void {
    if (snapshot) parseSessionSnapshot(snapshot)
    const layers = (snapshot?.layers ?? []).map(doc => {
      if(doc.type==='remote-vector')return {remote:doc}
      if(doc.type==='raster') return {raster:this.business.prepareRaster(doc)}
      const {id,name,type,visible,data,opacity}=doc, style=structuredClone(doc.style)
      const layer=this.makeVectorLayer(data,id,name,type,style)
      layer.setVisible(visible);layer.setOpacity(opacity??1)
      return {vector:{summary:{id,name,type,visible,featureCount:data.features.length},style,layer}}
    })
    this.clearInteractions()
    this.remote.clear()
    this.business.clearRasters()
    for (const {layer} of this.managedLayers.values()) this.map.removeLayer(layer)
    this.managedLayers.clear()
    for (const record of layers) {
      if(record.remote){this.remote.add(record.remote);if(record.remote.style.fieldStyle)this.business.applyVectorStyle(record.remote.id);continue}
      if(record.raster){this.business.attachRaster(record.raster);continue}
      const {summary,style,layer}=record.vector!
      this.registerLayer(summary,layer,style)
      if(style.fieldStyle) this.business.applyVectorStyle(summary.id)
    }
    const view = this.map.getView(), state = snapshot?.view ?? {center:DEFAULT_CENTER,zoom:10,rotation:0}
    view.cancelAnimations()
    view.setRotation(state.rotation)
    view.setCenter(fromLonLat(state.center))
    view.setZoom(state.zoom)
  }

  dispose(): void {
    this.defaultLayers.dispose()
    this.clearInteractions()
    this.remote.clear()
    this.business.clearRasters()
    this.managedLayers.clear()
    this.map.setTarget(undefined)
  }
}

