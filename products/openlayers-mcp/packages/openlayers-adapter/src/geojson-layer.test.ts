import { expect, it } from 'vitest'
import Point from 'ol/geom/Point.js'
import { parseFeatureCollection } from '@openlayers-mcp/core'
import { readLayerFeatures, writeLayerFeatures, readFeatureGeometry, replaceFeatureGeometry } from './geojson-layer.js'

const point = (id: unknown, properties: unknown = {}) => ({
  type: 'Feature', id, properties, geometry: {type:'Point', coordinates:[113.5, 22.5, 100]},
})
const collection = (features: unknown[]) => parseFeatureCollection({type:'FeatureCollection', features})
it('re-exports WGS84 instead of display metres; business id, altitude and user attributes survive round trips', () => {
  const properties = { name:'河道', geometry:'水渠', layerId:9, tags:[1,true] }
  const data = collection([point(0,properties),{type:'Feature',id:'none',properties:null,geometry:null}])
  const features = readLayerFeatures(data,'water')
  expect(features[0]!.getGeometry()?.getExtent()[0]).toBeGreaterThan(1_000_000)
  const exported = writeLayerFeatures(features)
  const p = exported.features[0]!
  expect(p.id).toBe(0);expect(p.properties).toEqual(properties)
  const c = p.geometry!.coordinates as number[]
  expect(c[0]).toBeCloseTo(113.5, 8);expect(c[1]).toBeCloseTo(22.5, 8);expect(c[2]).toBe(100)
  expect(exported.features[1]).toEqual(data.features[1])
  expect(writeLayerFeatures(readLayerFeatures(exported,'again')).features.map(x=>x.id)).toEqual([0,'none'])
})
it('avoids generated ID collisions and rejects input that OL would silently deduplicate', () => {
  const input = collection([point(undefined), point('road:feature:1'), point(undefined)])
  const ids=writeLayerFeatures(readLayerFeatures(input,'road')).features.map(x=>x.id)
  expect(new Set(ids).size).toBe(3);expect(ids[1]).toBe('road:feature:1')
  expect(()=>readLayerFeatures(collection([point(1),point('1')]),'road')).toThrow(/Duplicate/)
})
it('enforces export byte cap without returning partial collections, and supports empty layers', () => {
  const features=readLayerFeatures(collection([point(1,{multibyte:'河'.repeat(100)})]),'r')
  const expected=writeLayerFeatures(features),limit=new TextEncoder().encode(JSON.stringify(expected)).length
  expect(writeLayerFeatures(features,limit)).toEqual(expected)
  expect(()=>writeLayerFeatures(features,limit-1)).toThrow(/download/)
  expect(writeLayerFeatures([])).toEqual({type:'FeatureCollection',features:[]})
})
it('rejects projected data and malformed geometry rather than exporting wrong coordinates', () => {
  expect(()=>collection([{...point(1),geometry:{type:'Point',coordinates:[12000000,2500000]}}])).toThrow(/WGS84/)
  expect(()=>collection([{...point(1),geometry:{type:'Polygon',coordinates:[[[1,1],[2,2],[3,3],[4,4]]]}}])).toThrow()
  expect(()=>parseFeatureCollection({type:'FeatureCollection',features:[],crs:{type:'name',properties:{name:'EPSG:3857'}}})).toThrow(/reproject/)
})

it('keeps unedited WGS84 XYZM exact but observes later geometry changes instead of exporting a stale copy', () => {
  const coordinates = [179.99999999871234, 89.999997582361, 702.125, 42.75]
  const original = collection([{...point(5), geometry:{type:'Point', coordinates}}])
  const features = readLayerFeatures(original,'survey')
  const output = writeLayerFeatures(features)
  expect(output).toEqual(original)
  ;(output.features[0]!.geometry!.coordinates as number[])[0] = 0
  expect(writeLayerFeatures(features)).toEqual(original)
  ;(features[0]!.getGeometry() as Point).setCoordinates([0,0,3,4], 'XYZM')
  expect(writeLayerFeatures(features).features[0]!.geometry!.coordinates).toEqual([0,0,3,4])
  features[0]!.setGeometry(new Point([0,0]))
  expect(writeLayerFeatures(features).features[0]!.geometry!.coordinates).toEqual([0,0])
})

it('keeps IDs, complete attributes, exact supplied coordinates and other features intact after replacing geometry', () => {
  const input = collection([point(0,{geometry:'attr',layerId:'still mine'}),point(1)])
  const features = readLayerFeatures(input,'roads'), feature=features[0]!
  const previous = readFeatureGeometry(feature)
  const geometry = {type:'Point',coordinates:[115.22222222222221,23.9876123456789,122]}
  const next = replaceFeatureGeometry(feature,previous.revision,geometry)
  expect(next.revision).not.toBe(previous.revision)
  expect(readFeatureGeometry(feature)).toEqual({...next,geometry})
  expect(writeLayerFeatures(features).features).toEqual([{...input.features[0],geometry},input.features[1]])
  geometry.coordinates[0] = 8
  expect((readFeatureGeometry(feature).geometry?.coordinates as number[])[0]).not.toBe(8)
})
it('rejects stale revisions (including a recreated feature), type mismatch and invalid coordinates atomically', () => {
  const data=collection([point('one')]), feature=readLayerFeatures(data,'l')[0]!, original=readFeatureGeometry(feature)
  const another = readLayerFeatures(data,'l')[0]!
  expect(()=>replaceFeatureGeometry(another,original.revision,null)).toThrow(/changed/)
  expect(()=>replaceFeatureGeometry(feature,original.revision,{type:'Point',coordinates:[181,1]})).toThrow(/WGS84/)
  expect(()=>replaceFeatureGeometry(feature,original.revision,null,'Point')).toThrow(/requires Point/)
  expect(()=>replaceFeatureGeometry(feature,original.revision,{type:'LineString',coordinates:[[2,2],[3,3]]},'Point')).toThrow(/requires Point/)
  expect(readFeatureGeometry(feature)).toEqual(original)
  const fresh = replaceFeatureGeometry(feature,original.revision,null)
  expect(()=>replaceFeatureGeometry(feature,original.revision,original.geometry)).toThrow(/changed/)
  expect(readFeatureGeometry(feature)).toEqual({...fresh,geometry:null})
  replaceFeatureGeometry(feature,fresh.revision,original.geometry)
  expect(writeLayerFeatures([feature])).toEqual(data)
})
it('requires explicit permission to drop higher ordinates, including GeometryCollection children', () => {
  const data=collection([{...point(2),geometry:{type:'GeometryCollection',geometries:[
    {type:'Point',coordinates:[1,2,3,9]}, {type:'Point',coordinates:[1,1]}]}}])
  const feature=readLayerFeatures(data,'survey')[0]!, saved=readFeatureGeometry(feature)
  const geometry={type:'GeometryCollection',geometries:[{type:'Point',coordinates:[1,2]}, {type:'Point',coordinates:[2,3]}]}
  expect(()=>replaceFeatureGeometry(feature,saved.revision,geometry)).toThrow(/Z.M/)
  expect(readFeatureGeometry(feature)).toEqual(saved)
  replaceFeatureGeometry(feature,saved.revision,geometry,undefined,true)
  expect(readFeatureGeometry(feature).geometry).toEqual(geometry)
})
it('treats selection/style as unrelated but detects edits made through the map engine', () => {
  const feature=readLayerFeatures(collection([point(1)]),'a')[0]!, initial=readFeatureGeometry(feature)
  feature.changed()
  expect(readFeatureGeometry(feature)).toEqual(initial)
  ;(feature.getGeometry() as Point).setCoordinates([1,2,3])
  expect(()=>replaceFeatureGeometry(feature,initial.revision,initial.geometry)).toThrow(/changed/)
})
