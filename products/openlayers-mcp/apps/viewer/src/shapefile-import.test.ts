import { describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { importShapefileZip } from './shapefile-import.js'
import { MAX_SHP_ZIP_BYTES } from './shapefile-import-archive.js'
import { pointShapefileParts, pointShapefileZip } from './shapefile-import-fixture.js'

const zip=(parts:Record<string,Uint8Array>)=>new Blob([new Uint8Array(zipSync(parts))])
describe('local Shapefile import',()=>{
  it('decodes real projected SHP/DBF records and reprojects to WGS84 instead of assigning a CRS label',async()=>{
    const out=await importShapefileZip(new Blob([pointShapefileZip()]))
    expect(out.features).toHaveLength(1)
    expect(out.features[0]?.properties).toEqual({NAME:'sample'})
    const g=out.features[0]?.geometry
    expect(g?.type).toBe('Point')
    const coord=g?.coordinates as number[]
    expect(coord[0]).toBeCloseTo(10,8)
    expect(coord[1]).toBeCloseTo(20,8)
    expect(g).not.toHaveProperty('bbox')
  })
  it('accepts one dataset in a subdirectory, mixed-case suffixes, non-ASCII DBF with .cpg and optional index',async()=>{
    const p=pointShapefileParts(113,23,'EPSG:4326')
    p['sample.dbf'].set(strToU8('广州  '),66)
    const out=await importShapefileZip(zip({'folder/map.SHP':p['sample.shp'],'folder/map.DbF':p['sample.dbf'],
      'folder/map.PRJ':p['sample.prj'],'folder/map.cpg':strToU8('65001'),'folder/map.shx':new Uint8Array()}))
    expect(out.features[0]).toEqual({type:'Feature',geometry:{type:'Point',coordinates:[113,23]},properties:{NAME:'广州'}})
  })
  it('omits DBF-deleted rows rather than shifting geometry/property alignment',async()=>{
    const p=pointShapefileParts()
    p['sample.dbf'][65]=42
    expect((await importShapefileZip(zip(p))).features).toEqual([])
  })
  it.each([
    [3,'LineString',[[10,20],[12,22]]],
    [5,'Polygon',[[10,20],[10,22],[12,22],[10,20]]],
    [8,'MultiPoint',[[10,20],[12,22]]],
  ] as const)('reads complete 2D SHP type %i with its original vertices',async(kind,name,points)=>{
    const p=pointShapefileParts(10,20,'EPSG:4326'), body=kind===8?40:48, len=body+points.length*16
    const shp=new Uint8Array(108+len), v=new DataView(shp.buffer)
    shp.set(p['sample.shp'].subarray(0,108))
    v.setInt32(24,shp.length/2);v.setInt32(32,kind,true);v.setInt32(104,len/2);v.setInt32(108,kind,true)
    for(const [i,val] of [10,20,12,22].entries()) {v.setFloat64(36+i*8,val,true);v.setFloat64(112+i*8,val,true)}
    if(kind===8) v.setInt32(144,points.length,true)
    else {v.setInt32(144,1,true);v.setInt32(148,points.length,true);v.setInt32(152,0,true)}
    points.forEach(([x,y],i)=>{v.setFloat64(108+body+16*i,x,true);v.setFloat64(116+body+16*i,y,true)})
    const out=await importShapefileZip(zip({...p,'sample.shp':shp}))
    expect(out.features[0]?.geometry).toEqual({type:name,coordinates:kind===5?[points]:points})
  })
  it('rejects missing or unknown PRJ even when the source coordinates resemble longitude/latitude',async()=>{
    const p=pointShapefileParts(1,1,'LOCAL_CS["Engineering metres"]')
    await expect(importShapefileZip(zip(p))).rejects.toThrow(/Unsupported .prj/i)
    await expect(importShapefileZip(zip({'sample.shp':p['sample.shp'],'sample.dbf':p['sample.dbf']}))).rejects.toThrow(/missing .prj/i)
  })
  it('rejects missing attributes, unsupported encodings, and mismatched attribute counts',async()=>{
    const p=pointShapefileParts()
    await expect(importShapefileZip(zip({'sample.shp':p['sample.shp'],'sample.prj':p['sample.prj']}))).rejects.toThrow(/missing .dbf/i)
    await expect(importShapefileZip(zip({...p,'sample.cpg':strToU8('not-an-encoding')}))).rejects.toThrow(/encoding/i)
    new DataView(p['sample.dbf'].buffer).setUint32(4,2,true)
    await expect(importShapefileZip(zip(p))).rejects.toThrow(/count mismatch/i)
  })
  it('rejects a second shapefile or alternative layer instead of silently selecting the first',async()=>{
    const p=pointShapefileParts()
    await expect(importShapefileZip(zip({...p,'alt.shp':p['sample.shp']}))).rejects.toThrow(/more than one/)
    await expect(importShapefileZip(zip({...p,'alternative.geojson':strToU8('{}')}))).rejects.toThrow(/only one shapefile/)
  })
  it('checks compressed size, declared expanded sidecar size and number of archive entries before parsing',async()=>{
    await expect(importShapefileZip(new Blob([new Uint8Array(MAX_SHP_ZIP_BYTES+1)]))).rejects.toThrow(/8 MiB/)
    const p=pointShapefileParts()
    await expect(importShapefileZip(zip({...p,'sample.prj':strToU8(' '.repeat(17000))}))).rejects.toThrow(/prj exceeds size/)
    const extra=Object.fromEntries(Array.from({length:32},(_,i)=>['__MACOSX/resource'+i,new Uint8Array()]))
    await expect(importShapefileZip(zip({...p,...extra}))).rejects.toThrow(/entry limits/)
  })
  it('rejects incomplete and unsupported dimensional SHP input rather than returning a partial layer',async()=>{
    const p=pointShapefileParts()
    await expect(importShapefileZip(zip({...p,'sample.shp':p['sample.shp'].subarray(0,126)}))).rejects.toThrow(/incomplete SHP/i)
    new DataView(p['sample.shp'].buffer).setUint32(32,11,true)
    await expect(importShapefileZip(zip(p))).rejects.toThrow(/Only 2D/)
  })
})
