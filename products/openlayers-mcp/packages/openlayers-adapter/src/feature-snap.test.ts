import {expect,it} from 'vitest'
import LineString from 'ol/geom/LineString.js'
import Point from 'ol/geom/Point.js'
import {fromLonLat} from 'ol/proj.js'
import {parseFeatureCollection} from '@openlayers-mcp/core'
import {readLayerFeatures,writeLayerFeatures} from './geojson-layer.js'
import {originalVertices,writeGestureGeometry} from './feature-snap.js'

it('retains untouched WGS84 vertices on insertion and snaps exactly to the XY of a 4D reference without importing its Z/M',()=>{
  const [a,b,c]=[[12.12345678901234,60.98765432109876],[13.00000000000001,59.99999999999997],[-.125,10.12345678901234]]
  const data=parseFeatureCollection({type:'FeatureCollection',features:[
    {type:'Feature',id:'draft',geometry:{type:'LineString',coordinates:[a,b]},properties:null},
    {type:'Feature',id:'survey',geometry:{type:'Point',coordinates:[...c!,120.3,99.43]},properties:null},
  ]})
  const [line,witness]=readLayerFeatures(data,'survey')
  const positions=[a!,c!,b!].map(p=>fromLonLat(p))
  expect(writeGestureGeometry(new LineString(positions),originalVertices(line!),originalVertices(witness!)))
    .toEqual({type:'LineString',coordinates:[a,c,b]})
  expect(writeGestureGeometry(new Point(positions[1]!),undefined,originalVertices(witness!))).toEqual({type:'Point',coordinates:c})
  expect(writeLayerFeatures([line!,witness!])).toEqual(data)
})
