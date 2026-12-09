import { parseFeatureCollection, type GeoJsonFeatureCollection } from '@openlayers-mcp/core'
import proj4 from 'proj4'
import { parseShp } from 'shpjs'
import { readShapefileParts } from './shapefile-import-archive.js'
import { readDbf } from './shapefile-import-dbf.js'

/** Fail closed on unknown/local datums. Do not pass a PRJ to shpjs: its parser silently
 * treats unsupported projection definitions as unprojected longitude/latitude. */
function sourceProjection(bytes: Uint8Array) {
  const definition=new TextDecoder('utf-8',{fatal:true}).decode(bytes).trim()
  // Preserve exact long/lat when no transformation is needed (no radians round trip).
  if(/^EPSG:4326$/i.test(definition)) return { forward: (xy: [number,number])=>xy }
  const epsg=/^EPSG:(4326|3857|32[67](?:0[1-9]|[1-5]\d|60))$/i.test(definition)
  const wkt=/^(?:GEOGCS|PROJCS)\s*\[/i.test(definition) && /\bDATUM\s*\[\s*"(?:D_)?(?:WGS[_ ]?(?:19)?84|World[ _]Geodetic[ _]System[ _]1984)"/i.test(definition)
    && /\bSPHEROID\s*\[/i.test(definition) && !/\b(?:EXTENSION|VERT_CS|COMPD_CS)\s*\[/i.test(definition)
  if(!epsg && !wkt) throw new Error('Unsupported .prj: use WGS84-based WKT, EPSG:4326, EPSG:3857 or WGS84 UTM')
  try { return proj4(epsg?definition.toUpperCase():definition,'EPSG:4326') }
  catch { throw new Error('Unsupported coordinate system in .prj') }
}

/** Only advertise 2D shapes. Validate lengths/counts before the parser reads nested records.
 * Besides bounding work, this prevents truncated input from becoming a partial successful import. */
function inspectShapes(bytes: Uint8Array) {
  const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength), n=bytes.length
  if(n<100 || v.getUint32(0)!==9994 || v.getUint32(24)*2!==n || v.getUint32(28,true)!==1000)
    throw new Error('Invalid or incomplete SHP file header')
  const type=v.getUint32(32,true)
  if(![1,3,5,8].includes(type)) throw new Error('Only 2D Point, MultiPoint, PolyLine and Polygon shapefiles are supported')
  let total=0
  const counts: number[]=[]
  for(let pos=100;pos<n;) {
    if (counts.length >= 30000) throw new RangeError('Shapefile exceeds 30000 feature limit')
    if (pos+12>n) throw new Error('Incomplete SHP record header')
    const len=v.getUint32(pos+4)*2, start=pos+8, kind=v.getUint32(start,true)
    if(len<4 || len>n-start || (kind!==0 && kind!==type)) throw new Error('Invalid SHP record bounds or geometry type')
    let points=0
    if(kind===0 || kind===1) {
      if(len!==(kind===0?4:20)) throw new Error('Invalid SHP point/null record length')
      points=kind===1?1:0
    } else if(kind===8) {
      if(len<40) throw new Error('Incomplete SHP MultiPoint')
      points=v.getUint32(start+36,true)
      if(!points || 40+16*points!==len) throw new Error('Invalid SHP MultiPoint length')
    } else {
      if(len<44) throw new Error('Incomplete SHP poly geometry')
      const parts=v.getUint32(start+36,true)
      points=v.getUint32(start+40,true)
      if(!parts || parts>256 || 44+4*parts+16*points!==len) throw new Error('Invalid SHP parts/vertices or >256 parts in one feature')
      let next=points
      for(let i=parts-1;i>=0;i--) {
        const first=v.getUint32(start+44+i*4,true)
        if(first>=next || next-first<(kind===5?4:2) || (i===0 && first!==0)) throw new Error('Invalid SHP part index')
        next=first
      }
    }
    if((total+=points)>150000) throw new RangeError('Shapefile exceeds 150000 total vertices')
    counts.push(points)
    pos=start+len
  }
  return counts
}

/** Reads only a user-selected local ZIP. Successful output is an ordinary WGS84 layer; original
 * ZIP/SHP paths, source coordinates, bboxes and bytes are not retained or sent to the runtime. */
export async function importShapefileZip(file: Blob): Promise<GeoJsonFeatureCollection> {
  const parts=await readShapefileParts(file), shp=parts.get('shp')!
  const projection=sourceProjection(parts.get('prj')!), counts=inspectShapes(shp)
  const attributes=readDbf(parts.get('dbf')!,parts.get('cpg'),counts.length)
  const geometries=parseShp(shp.buffer)
  if(geometries.length!==counts.length) throw new Error('Incomplete SHP geometry records')
  const features: GeoJsonFeatureCollection['features']=[]
  for(let i=0;i<geometries.length;i++) {
    const g=geometries[i], props=attributes[i]
    if(props===null) continue // dBASE deletion marker, geometry indexes stay aligned
    let transformed=0
    const project=(coords: unknown): unknown => {
      if(!Array.isArray(coords)) throw new Error('Invalid shapefile coordinates')
      if(typeof coords[0]!=='number') return coords.map(project)
      if(coords.length!==2 || !coords.every(Number.isFinite)) throw new Error('Invalid shapefile position')
      transformed++
      return projection.forward([coords[0],coords[1]])
    }
    const geometry=g && 'coordinates' in g ? {type:g.type,coordinates:project(g.coordinates)} : null
    if(transformed!==counts[i]) throw new Error('Unsupported or incomplete geometry; conversion would lose vertices')
    features.push({type:'Feature',geometry,properties:props!})
  }
  return parseFeatureCollection({type:'FeatureCollection',features})
}
