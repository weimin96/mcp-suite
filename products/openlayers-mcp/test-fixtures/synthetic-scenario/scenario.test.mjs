import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {startSyntheticWfs} from './wfs.mjs'

const load = async file => JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'))
const m = await load('manifest.json')
const collections = Object.fromEntries(await Promise.all(m.layers.map(async l => [l.id,await load(l.file)])))
const {districts,road,residents,services} = collections
const crs = 'urn:ogc:def:crs:OGC:1.3:CRS84'

function contains(ring, [x,y]) {
  let inside=false
  for (let i=0,j=ring.length-1; i<ring.length; j=i++) {
    const [a,b]=ring[i], [c,d]=ring[j]
    if ((b>y)!==(d>y) && x<(c-a)*(y-b)/(d-b)+a) inside=!inside
  }
  return inside
}
// Haversine's monotone intermediate value suffices to order true spherical distances.
function distance([x,y], [u,v]) {
  const rad=Math.PI/180
  return Math.sin((v-y)*rad/2)**2+Math.cos(y*rad)*Math.cos(v*rad)*Math.sin((u-x)*rad/2)**2
}
function query(w, type, overrides={}) {
  const url=new URL(w.url)
  url.search=new URLSearchParams({
    service:'WFS',version:'2.0.0',request:'GetFeature',typeNames:w.typeNames[type],
    outputFormat:'application/json',srsName:crs,bbox:[...m.extent,crs].join(','),
    startIndex:'0',count:'250',...overrides,
  })
  return url
}

test('four directly importable layers, stable IDs, WGS84 geometry and explicit reversible source IDs',() => {
  assert.equal(m.schemaVersion,1); assert.equal(m.synthetic,true); assert.equal(m.crs,'OGC:CRS84')
  assert.deepEqual(m.layers.map(l=>l.id),['districts','road','residents','services'])
  const [w,s,e,n]=m.extent
  assert.ok(-180<=w && w<e && e<=180 && -90<=s && s<n && n<=90)
  assert.ok(w<m.view.longitude && m.view.longitude<e && s<m.view.latitude && m.view.latitude<n)
  for (const [layer,collection] of Object.entries(collections)) {
    assert.equal(collection.type,'FeatureCollection')
    assert.equal(collection.features.length,{districts:2,road:1,residents:4,services:2}[layer])
    assert.equal(new Set(collection.features.map(f=>String(f.id))).size,collection.features.length,layer+' local OL ID collision')
    for (const f of collection.features) {
      assert.equal(f.type,'Feature')
      const {type,coordinates:c}=f.geometry
      assert.equal(type,{districts:'Polygon',road:'LineString',residents:'Point',services:'Point'}[layer])
      const vertices=type==='Point'?[c]:type==='Polygon'?c[0]:c
      for (const [x,y] of vertices) assert.ok(Number.isFinite(x)&&Number.isFinite(y)&&w<=x&&x<=e&&s<=y&&y<=n)
      if (type==='Polygon') {
        assert.equal(c.length,1); assert.equal(vertices.length,5)
        assert.deepEqual(vertices[0],vertices.at(-1))
        assert.equal(new Set(vertices.slice(0,-1).map(p=>p.join(','))).size,4)
        assert.ok(vertices.slice(1).every(([x,y],i)=> (x===vertices[i][0])!==(y===vertices[i][1])))
        assert.ok(vertices.slice(1).reduce((a,[x,y],i)=>a+vertices[i][0]*y-x*vertices[i][1],0)>0,
          'exterior polygon rings must be counterclockwise')
      }
    }
  }
  assert.deepEqual(m.localIdOverrides.residents,[{sourceId:'7',localId:'R-7'}])
  const overrides=new Map(m.localIdOverrides.residents.map(p=>[p.sourceId,p.localId]))
  assert.deepEqual(residents.features.map(f=>f.properties.sourceId),[7,'7',8,9])
  for(const f of residents.features)
    assert.equal(f.id,overrides.get(f.properties.sourceId)??f.properties.sourceId)
})

test('independent geometry answers: district membership, public demand, nearest service and crossing road',() => {
  const members=districts.features.map(z=>({
    zoneId:z.id,residentIds:residents.features.filter(r=>contains(z.geometry.coordinates[0],r.geometry.coordinates)).map(r=>r.id),
  }))
  assert.deepEqual(members,m.expected.districtMembers)
  const west=members.find(z=>z.zoneId==='west')
  assert.deepEqual(west.residentIds,m.expected.westSelection)
  assert.deepEqual(m.expected.westSelection,[7,'R-7'])
  const membership=members.flatMap(z=>z.residentIds)
  assert.equal(new Set(membership).size,4); assert.equal(membership.length,4,'exactly one zone per resident')
  assert.deepEqual(Object.fromEntries(members.map(z=>[z.zoneId,residents.features.filter(r=>z.residentIds.includes(r.id))
    .reduce((sum,r)=>sum+r.properties.demand,0)])),m.expected.demandTotals)
  assert.deepEqual(m.expected.demandTotals,{west:3,east:7})
  const nearest=residents.features.map(r=>{
    const ordered=services.features.map(s=>({id:s.id,d:distance(r.geometry.coordinates,s.geometry.coordinates)})).sort((a,b)=>a.d-b.d)
    assert.ok(ordered[0].d<ordered[1].d,'tie would invalidate single nearest ground truth')
    return {sourceId:r.id,targetId:ordered[0].id}
  })
  assert.deepEqual(nearest,m.expected.nearest)
  const line=road.features[0]; assert.equal(line.id,m.expected.crossingRoadId)
  assert.equal(line.geometry.coordinates.length,2)
  const [a,b]=line.geometry.coordinates
  assert.ok(a[0]<b[0] && a[1]===b[1],'fixture road crosses west to east horizontally')
  assert.deepEqual([a,b].map(p=>districts.features.filter(z=>contains(z.geometry.coordinates[0],p)).map(z=>z.id)),[['west'],['east']])
})

test('loopback fixture provisions all source features, typed IDs, true bbox controls, paging and read-only HTTP',async t => {
  const w=await startSyntheticWfs(); t.after(()=>w.close())
  assert.equal(new URL(w.url).hostname,'127.0.0.1')
  const origin='http://127.0.0.1:43210', get=(type,q)=>fetch(query(w,type,q),{headers:{Origin:origin}})
  for(const [name,collection] of Object.entries(collections)) {
    const r=await get(name); assert.equal(r.status,200); assert.equal(r.headers.get('access-control-allow-origin'),origin)
    const page=await r.json()
    assert.deepEqual(page.features,collection.features.map(f=>name==='residents'?{...f,id:f.properties.sourceId}:f))
    assert.equal(page.numberMatched,collection.features.length); assert.equal(page.numberReturned,collection.features.length)
  }
  const westBox={bbox:[m.extent[0],m.extent[1],m.view.longitude,m.extent[3],crs].join(','),count:'1'}
  const pages=await Promise.all([0,1,2].map(async i=>(await get('residents',{...westBox,startIndex:String(i)})).json()))
  assert.deepEqual(pages.map(p=>p.features.map(f=>f.id)),[[7],['7'],[]])
  assert.deepEqual(pages.map(p=>p.numberMatched),[2,2,2])
  const seam={bbox:[-31.0001,11.9999,-30.9999,12.0001,crs].join(',')}
  for(const [type,ids] of [['districts',['west','east']],['road',['connector']],['residents',[]],['services',[]]]) {
    const page=await (await get(type,seam)).json(); assert.deepEqual(page.features.map(f=>f.id),ids)
  }
  const url=query(w,'residents')
  assert.equal((await fetch(url,{method:'POST'})).status,405)
  assert.equal((await fetch(url,{headers:{Origin:'https://external.invalid'}})).status,403)
  for(const q of [{count:'0'},{bbox:'1,1,0,2,'+crs},{request:'Transaction'},{filter:'ALL'},{srsName:'EPSG:3857'}])
    assert.equal((await get('residents',q)).status,400)
  assert.equal((await get('residents',{typeNames:'synthetic:no-layer'})).status,404)
  const after=await (await get('residents')).json()
  assert.deepEqual(after.features.map(f=>[f.id,f.properties.demand]),[[7,1],['7',2],[8,3],[9,4]])
  assert.ok(w.requests.some(r=>r.method==='POST')); assert.ok(w.requests.some(r=>r.typeName==='synthetic:residents'&&r.startIndex===1))
})
