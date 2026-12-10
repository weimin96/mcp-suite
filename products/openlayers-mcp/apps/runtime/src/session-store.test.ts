import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { bindMutationOperation, canonical, sha } from './mutation-operation.js'
import { SessionStore } from './session-store.js'

function readOnly<T>(path:string, read:(db:DatabaseSync)=>T):T {
  const db=new DatabaseSync(path,{readOnly:true})
  try { return read(db) } finally { db.close() }
}
const snapshot = (id='feature-layer'): MapSessionSnapshot => ({
  version:1,view:{center:[113.32123456789012,22.65432109876543],zoom:10.5,rotation:0.125},
  layers:[{id,name:'精细几何',type:'geojson',visible:false,style:{color:'#33cc88',width:0.5,fillOpacity:0},data:{
    type:'FeatureCollection',features:[
      {type:'Feature',id:0,properties:{name:'XY ZM',nested:[null,true,{geometry:'attribute'}]},geometry:{type:'LineString',coordinates:[
        [113.32123456789012,22.65432109876543,-1.0000000001,0],[115,23,4,51]]}},
      {type:'Feature',id:'null-geometry',properties:null,geometry:null},
    ],
  }}],
})
describe('durable OpenLayers session store', () => {
  let dir: string, path: string, store: SessionStore
  beforeEach(() => {
    dir=mkdtempSync(join(tmpdir(),'ol-store-')); path=join(dir,'private','sessions.sqlite')
    store=new SessionStore(path)
  })
  afterEach(() => { store.close(); rmSync(dir,{recursive:true,force:true}) })
  it('reopens exact WGS84, camera, layer order, styles, visibility, IDs, null/Z/M after process restart', () => {
    const s=snapshot()
    s.layers.push({...s.layers[0]!,id:'second',type:'drawing',visible:true})
    expect(store.load('A')).toEqual({revision:0,snapshot:null,canUndo:false,canRedo:false})
    expect(store.commit('A',0,'create',s)).toEqual({revision:1,replayed:false,canUndo:true,canRedo:false})
    s.layers.reverse()
    store.commit('A',1,'order',s)
    store.close(); store=new SessionStore(path)
    expect(store.load('A')).toEqual({revision:2,snapshot:s,canUndo:true,canRedo:false})
    if (process.platform!=='win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(statSync(join(dir,'private')).mode & 0o777).toBe(0o700)
    }
  })
  it('serializes independent writers, fences stale commits and survives ACK loss without overwriting', () => {
    const other=new SessionStore(path)
    try {
      const s=snapshot()
      store.commit('one',0,'initial',s)
      expect(()=>other.commit('one',0,'loser',snapshot('different'))).toThrow(expect.objectContaining({code:'REVISION_CONFLICT',currentRevision:1}))
      other.commit('one',1,'second',snapshot('new'))
      const reordered={layers:s.layers,view:{zoom:s.view.zoom,rotation:s.view.rotation,center:s.view.center},version:s.version}
      expect(other.commit('one',0,'initial',reordered)).toMatchObject({revision:1,replayed:true})
      expect(()=>store.commit('one',0,'initial',snapshot('replacement'))).toThrow(expect.objectContaining({code:'COMMIT_ID_REUSE'}))
      expect(store.load('one')).toMatchObject({revision:2,snapshot:snapshot('new')})
      expect(other.status('two')).toEqual({revision:0,canUndo:false,canRedo:false})
      other.commit('two',0,'initial',snapshot('independent'))
      expect(store.load('two').snapshot?.layers[0]?.id).toBe('independent')
    } finally { other.close() }
  })
  it('never partially applies invalid snapshots or malformed write identifiers', () => {
    const s=snapshot(); store.commit('one',0,'initial',s)
    for (const bad of [
      {...s,version:2}, {...s,foreign:'other-session'}, {...s,view:{...s.view,center:[240,1]}},
      {...s,layers:[s.layers[0],s.layers[0]]}, {...s,layers:[{...s.layers[0],style:{fillOpacity:-1}}]},
      {...s,layers:[{...s.layers[0],data:{type:'FeatureCollection',features:[{type:'Feature',geometry:null}]}}]},
      {...s,layers:[{...s.layers[0],data:{type:'FeatureCollection',features:[
        {type:'Feature',id:1,geometry:null},{type:'Feature',id:'1',geometry:null},
      ]}}]}, {...s,layers:[{...s.layers[0],style:{color:'url(https://invalid.example/e)'},visible:true}]},
      {...s,layers:[{...s.layers[0],data:{type:'FeatureCollection',features:[
        {type:'Feature',id:'bad',geometry:{type:'Point',coordinates:[181,90]}},
      ]}}]},
    ]) expect(()=>store.commit('one',1,'bad',bad)).toThrow(expect.objectContaining({code:'INVALID_SNAPSHOT'}))
    expect(()=>store.commit('one',1,'a'.repeat(129),s)).toThrow(expect.objectContaining({code:'INVALID_COMMIT'}))
    expect(()=>store.commit('../other-session',0,'x',s)).toThrow(expect.objectContaining({code:'INVALID_COMMIT'}))
    expect(()=>store.commit('one',NaN,'x',s)).toThrow(expect.objectContaining({code:'INVALID_COMMIT'}))
    expect(store.load('one')).toMatchObject({revision:1,snapshot:s})
  })
  it('persists undo/redo, retains the camera, ignores pure navigation and invalidates a branched redo', () => {
    const s=snapshot(), next=snapshot('next')
    store.commit('a',0,'a0',s); store.commit('a',1,'a1',next)
    next.view.zoom=20; store.commit('a',2,'pan',next)
    expect(store.moveHistory('a',3,'u','undo')).toEqual({revision:4,replayed:false,canUndo:true,canRedo:true})
    expect(store.load('a').snapshot).toEqual({...s,view:next.view})
    store.close(); store=new SessionStore(path)
    expect(store.moveHistory('a',3,'u','undo')).toMatchObject({revision:4,replayed:true})
    expect(()=>store.moveHistory('b',0,'u','undo')).toThrow(expect.objectContaining({code:'NO_HISTORY'}))
    expect(()=>store.moveHistory('a',3,'stale','redo')).toThrow(expect.objectContaining({code:'REVISION_CONFLICT'}))
    expect(()=>store.moveHistory('a',3,'u','redo')).toThrow(expect.objectContaining({code:'COMMIT_ID_REUSE'}))
    expect(store.moveHistory('a',4,'r','redo')).toMatchObject({revision:5,canRedo:false})
    expect(store.load('a').snapshot).toEqual(next)
    store.moveHistory('a',5,'u2','undo')
    store.commit('a',6,'branch',snapshot('branch'))
    expect(store.status('a')).toEqual({revision:7,canRedo:false,canUndo:true})
    expect(()=>store.moveHistory('a',7,'not-available','redo')).toThrow(expect.objectContaining({code:'NO_HISTORY'}))
    expect(store.status('a').revision).toBe(7)
  })
  it('commits a camera-only view without layers, layer hash or undo/redo changes', () => {
    const s=snapshot()
    store.commit('cam',0,'seed',s)
    const layersBefore=readOnly(path,db=>db.prepare('SELECT layers_json,layers_hash FROM ol_session WHERE sid=?').get('cam'))
    const historyBefore=readOnly(path,db=>db.prepare('SELECT direction,COUNT(*) n FROM ol_history WHERE sid=? GROUP BY direction').all('cam'))
    const view={center:[114.5,22.25] as [number,number],zoom:12.5,rotation:0.25}
    expect(store.commitView('cam',1,'pan',view)).toEqual({revision:2,replayed:false,canUndo:true,canRedo:false})
    expect(store.load('cam')).toEqual({revision:2,canUndo:true,canRedo:false,snapshot:{...s,view}})
    expect(readOnly(path,db=>db.prepare('SELECT layers_json,layers_hash FROM ol_session WHERE sid=?').get('cam'))).toEqual(layersBefore)
    expect(readOnly(path,db=>db.prepare('SELECT direction,COUNT(*) n FROM ol_history WHERE sid=? GROUP BY direction').all('cam'))).toEqual(historyBefore)
    expect(store.commitView('cam',1,'pan',view)).toMatchObject({revision:2,replayed:true})
    expect(()=>store.commitView('cam',1,'stale',view)).toThrow(expect.objectContaining({code:'REVISION_CONFLICT',currentRevision:2}))
    expect(()=>store.commitView('cam',1,'pan',{...view,zoom:13})).toThrow(expect.objectContaining({code:'COMMIT_ID_REUSE'}))
    for (const [index,bad] of [{...view,center:[181,0]},{...view,zoom:NaN},{...view,rotation:Infinity},{...view,extra:true},{center:[1,2],zoom:3}].entries())
      expect(()=>store.commitView('cam',2,'bad-'+index,bad)).toThrow(expect.objectContaining({code:'INVALID_SNAPSHOT'}))
    expect(store.load('cam')).toMatchObject({revision:2,snapshot:{view,layers:s.layers}})
    // Undo restores content but retains the latest camera.
    store.moveHistory('cam',2,'undo','undo')
    expect(store.load('cam')).toMatchObject({snapshot:{view,layers:[]}})
  })
  it('opens a session from a camera-only commit and restores its view after restart', () => {
    const view={center:[1.25,2.5] as [number,number],zoom:3.5,rotation:0.5}
    expect(store.commitView('fresh',0,'first',view)).toEqual({revision:1,replayed:false,canUndo:false,canRedo:false})
    expect(store.load('fresh')).toEqual({revision:1,canUndo:false,canRedo:false,snapshot:{version:1,view,layers:[]}})
    store.close(); store=new SessionStore(path)
    expect(store.load('fresh')).toEqual({revision:1,canUndo:false,canRedo:false,snapshot:{version:1,view,layers:[]}})
  })
  it('retains at most 20 undo entries and cannot apply a stale replay evicted from dedupe', () => {
    for(let n=0;n<65;n++) store.commit('s',n,'id-'+n,snapshot('layer-'+n))
    expect(()=>store.commit('s',0,'id-0',snapshot('layer-0'))).toThrow(expect.objectContaining({code:'REVISION_CONFLICT'}))
    let rev=65; while(store.status('s').canUndo) { store.moveHistory('s',rev,'undo-'+rev,'undo'); rev++ }
    expect(rev).toBe(85); expect(store.load('s').snapshot?.layers[0]?.id).toBe('layer-44')
  })
  it('installs receipts on a v1 database and prunes them with the original commit window', () => {
    store.commit('s',0,'legacy',snapshot())
    store.close()
    const db = new DatabaseSync(path)
    try { db.exec('DROP TABLE ol_mutation_receipt') }
    finally { db.close() }
    store = new SessionStore(path)
    expect(store.load('s').snapshot).toEqual(snapshot())
    const operation = bindMutationOperation('operation',1,'add_marker',{longitude:2,latitude:3})
    expect(store.commitOperation('s',1,snapshot('new'),operation,{layerId:'new'}).receipt).toMatchObject({status:'committed',revision:2})
    for (let revision=2;revision<65;revision++) store.commit('s',revision,'moving-'+revision,snapshot('new'))
    expect(store.mutationReceipt('s','operation')).toMatchObject({status:'committed',revision:2})
    store.commit('s',65,'evict',snapshot('new'))
    expect(store.mutationReceipt('s','operation')).toEqual({status:'unknown',operationId:'operation'})
    expect(()=>store.checkOperation('s',operation)).toThrow(expect.objectContaining({code:'REVISION_CONFLICT',currentRevision:66}))
  })
  it('replays the winning receipt across independent writers and fences a concurrent unrelated edit', () => {
    const other = new SessionStore(path)
    try {
      const operation = bindMutationOperation('op',0,'add_marker',{longitude:2,latitude:3})
      expect(store.checkOperation('s',operation)).toBeUndefined()
      expect(other.checkOperation('s',operation)).toBeUndefined()
      const first = store.commitOperation('s',0,snapshot('winner'),operation,{layerId:'winner'})
      expect(other.commitOperation('s',0,snapshot('second-projection'),operation,{layerId:'second-projection'}))
        .toMatchObject({revision:1,replayed:true,receipt:first.receipt})
      expect(other.load('s').snapshot).toEqual(snapshot('winner'))
      const next = bindMutationOperation('next',1,'add_marker',{longitude:2,latitude:3})
      expect(other.checkOperation('s',next)).toBeUndefined()
      store.commit('s',1,'unrelated',snapshot('new-head'))
      expect(()=>other.commitOperation('s',2,snapshot('stale'),next,null)).toThrow(expect.objectContaining({code:'REVISION_CONFLICT'}))
      expect(other.load('s').snapshot).toEqual(snapshot('new-head'))
    } finally { other.close() }
  })
  it('rolls back the map, history and commit row if the receipt insert fails', () => {
    const operation = bindMutationOperation('op',0,'add_marker',{longitude:2,latitude:3})
    expect(()=>store.commitOperation('s',0,snapshot(),operation,'区'.repeat(400_000))).toThrow(/1 MiB/)
    const db = new DatabaseSync(path)
    try {
      db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON ol_mutation_receipt BEGIN SELECT RAISE(ABORT,'fixture'); END")
      expect(()=>store.commitOperation('s',0,snapshot(),operation,null)).toThrow(/fixture/)
      expect(store.load('s')).toEqual({revision:0,canUndo:false,canRedo:false,snapshot:null})
      expect(store.mutationReceipt('s','op')).toMatchObject({status:'unknown'})
      expect(db.prepare('SELECT COUNT(*) AS n FROM ol_commit').get()?.n).toBe(0)
      db.exec('DROP TRIGGER reject_receipt')
      expect(store.commitOperation('s',0,snapshot(),operation,null).receipt).toMatchObject({status:'committed',revision:1,result:null})
    } finally { db.close() }
  })
  it('prunes by actual UTF-8 bytes across both stacks, not JS code units or row count alone', () => {
    const s=snapshot(), body='区'.repeat(4*1024*1024) // each retained edit is just over 12 MiB
    s.layers[0]!.data.features[0]!.properties={body}
    for (let i=0;i<4;i++) {
      s.layers[0]!.id='v'+i
      store.commit('large',i,'write-'+i,s)
    }
    const db=new DatabaseSync(path,{readOnly:true})
    try {
      const row=db.prepare('SELECT COUNT(*) n, SUM(bytes) bytes FROM ol_history WHERE sid=?').get('large')
      expect(row?.n).toBe(2)
      expect(row?.bytes).toBeGreaterThan(24*1024*1024)
      expect(row?.bytes).toBeLessThanOrEqual(32*1024*1024)
    } finally { db.close() }
  })
  it('will not initialize an unrelated database, symlink, shared-mode file or relative path', () => {
    const foreign=join(dir,'foreign.db'); writeFileSync(foreign,'',{mode:0o600})
    const db=new DatabaseSync(foreign)
    try {
      db.exec('CREATE TABLE preserve_me(id INTEGER); INSERT INTO preserve_me VALUES(123)')
      expect(()=>new SessionStore(foreign)).toThrow(/refusing/)
      expect(db.prepare('SELECT id FROM preserve_me').get()?.id).toBe(123)
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'ol_%'").all()).toEqual([])
    } finally { db.close() }
    if (process.platform!=='win32') {
      const link=join(dir,'link'); symlinkSync(path,link); expect(()=>new SessionStore(link)).toThrow()
      chmodSync(foreign,0o644); expect(()=>new SessionStore(foreign)).toThrow(/private/)
    }
    expect(()=>new SessionStore('relative.sqlite')).toThrow(/absolute/)
  })
})

describe('metadata-only layer patches', () => {
  let dir: string, path: string, store: SessionStore
  const twoLayers = (): MapSessionSnapshot => {
    const s = snapshot()
    s.layers.push({...s.layers[0]!, id:'second', name:'second', type:'drawing', visible:true, opacity:0.5,
      style:{fieldStyle:{field:'kind',categories:[{value:'a',color:'#112233'}],fallback:'#445566'}},
      data:{type:'FeatureCollection',features:[{type:'Feature',id:9,geometry:null}]}})
    return s
  }
  const row = (sid='p') => readOnly(path, db =>
    db.prepare('SELECT layers_json,layers_hash,view_json FROM ol_session WHERE sid=?').get(sid))
  const history = (sid='p') => readOnly(path, db =>
    db.prepare('SELECT direction,COUNT(*) n FROM ol_history WHERE sid=? GROUP BY direction ORDER BY direction').all(sid))
  beforeEach(() => {
    dir=mkdtempSync(join(tmpdir(),'ol-layer-patch-')); path=join(dir,'private','sessions.sqlite')
    store=new SessionStore(path)
  })
  afterEach(() => { store.close(); rmSync(dir,{recursive:true,force:true}) })

  it('changes only the target layer, recomputes the hash and restores it with undo/redo', () => {
    const s=twoLayers(); store.commit('p',0,'seed',s)
    const before=row() as {layers_json:string;layers_hash:string;view_json:string}
    const outcome=store.commitLayerPatch('p',1,'patch-visible',
      {layerId:'feature-layer',visible:true,opacity:0.4,name:'改名'})
    expect(outcome).toMatchObject({revision:2,replayed:false,canUndo:true,canRedo:false})
    expect(outcome.layers).toEqual([
      {id:'feature-layer',name:'改名',type:'geojson',visible:true,index:0,opacity:0.4},
      {id:'second',name:'second',type:'drawing',visible:true,index:1,opacity:0.5,
        fieldStyle:{field:'kind',categories:[{value:'a',color:'#112233'}],fallback:'#445566'}},
    ])
    const after=row() as {layers_json:string;layers_hash:string;view_json:string}
    const beforeLayers=JSON.parse(before.layers_json) as unknown[]
    const afterLayers=JSON.parse(after.layers_json) as Record<string,unknown>[]
    expect(after.layers_hash).not.toBe(before.layers_hash)
    expect(after.view_json).toBe(before.view_json)
    expect(JSON.stringify(afterLayers[1])).toBe(JSON.stringify(beforeLayers[1]))
    expect(afterLayers[0]).toMatchObject({visible:true,opacity:0.4,name:'改名'})
    expect(sha(canonical(afterLayers))).toBe(after.layers_hash)
    // The seed commit and the metadata patch each retain one undo document.
    expect(history()).toEqual([{direction:'undo',n:2}])

    store.moveHistory('p',2,'undo-1','undo')
    expect(store.load('p')).toEqual({revision:3,canUndo:true,canRedo:true,snapshot:s})
    expect(store.load('p').snapshot?.layers[1]).toMatchObject({opacity:0.5})
    store.moveHistory('p',3,'redo-1','redo')
    expect(store.load('p').snapshot?.layers[0]).toMatchObject({visible:true,opacity:0.4,name:'改名'})
    expect(store.status('p')).toEqual({revision:4,canUndo:true,canRedo:false})
  })

  it('rejects stale bases, unknown layers and illegal fields without writing', () => {
    const s=twoLayers(); store.commit('p',0,'seed',s)
    const before=row()
    expect(()=>store.commitLayerPatch('p',0,'stale',{layerId:'feature-layer',visible:false}))
      .toThrow(expect.objectContaining({code:'REVISION_CONFLICT',currentRevision:1}))
    const illegal = [
      {layerId:'missing',visible:false},
      {layerId:'feature-layer',data:{type:'FeatureCollection',features:[]}},
      {layerId:'feature-layer',type:'raster'},
      {layerId:'feature-layer',sourceId:'other'},
      {layerId:'feature-layer',opacity:1.1},
      {layerId:'feature-layer',index:2},
      {layerId:'feature-layer',name:'   '},
      {layerId:'feature-layer',visible:'yes'},
      {layerId:'feature-layer'},
      {layerId:'feature-layer',visible:true,unknown:true},
    ]
    for (const [index,patch] of illegal.entries())
      expect(()=>store.commitLayerPatch('p',1,'bad-'+index,patch))
        .toThrow(expect.objectContaining({code:'INVALID_PATCH'}))
    expect(row()).toEqual(before)
    expect(store.status('p')).toEqual({revision:1,canUndo:true,canRedo:false})
    store.commitLayerPatch('p',1,'same',{layerId:'feature-layer',opacity:0.5})
    expect(()=>store.commitLayerPatch('p',2,'same',{layerId:'feature-layer',opacity:0.6}))
      .toThrow(expect.objectContaining({code:'COMMIT_ID_REUSE'}))
    expect(store.commitLayerPatch('p',1,'same',{layerId:'feature-layer',opacity:0.5}))
      .toMatchObject({revision:2,replayed:true})
    expect(store.status('p').revision).toBe(2)
  })

  it('keeps the camera across a patch and restores metadata after restart', () => {
    const s=twoLayers(); store.commit('p',0,'seed',s)
    const view={center:[115,23] as [number,number],zoom:11.5,rotation:0.2}
    store.commitView('p',1,'pan',view)
    store.commitLayerPatch('p',2,'patch-opacity',{layerId:'second',opacity:0.2,fieldStyle:null})
    expect(store.load('p')).toMatchObject({revision:3,snapshot:{view}})
    expect(store.load('p').snapshot?.layers[1]).toMatchObject({id:'second',opacity:0.2,style:{}})
    store.close(); store=new SessionStore(path)
    expect(store.load('p')).toMatchObject({revision:3,snapshot:{view}})
    expect(store.load('p').snapshot?.layers[1]).toMatchObject({id:'second',opacity:0.2,style:{}})
    expect(store.load('p').snapshot?.layers[0]).toEqual(s.layers[0])
  })

  it('clears a branched redo when a metadata patch follows an undo', () => {
    const s=twoLayers(); store.commit('p',0,'seed',s)
    store.commitLayerPatch('p',1,'first',{layerId:'feature-layer',opacity:0.4})
    store.moveHistory('p',2,'undo-1','undo')
    expect(store.status('p')).toEqual({revision:3,canUndo:true,canRedo:true})
    store.commitLayerPatch('p',3,'branch',{layerId:'feature-layer',visible:true})
    expect(store.status('p')).toEqual({revision:4,canUndo:true,canRedo:false})
    expect(history().some(row=>row.direction==='redo')).toBe(false)
    expect(store.load('p').snapshot?.layers[0]).toMatchObject({visible:true})
    expect(store.load('p').snapshot?.layers[0]).not.toHaveProperty('opacity')
  })

  it('moves a layer and commits through the operation receipt path exactly once', () => {
    const s=twoLayers(); store.commit('p',0,'seed',s)
    const operation=bindMutationOperation('move-op',1,'move_layer',{id:'feature-layer',index:1})
    const outcome=store.commitLayerPatchOperation('p',1,{layerId:'feature-layer',index:1},operation,
      {id:'feature-layer',index:1})
    expect(outcome).toMatchObject({revision:2,replayed:false,receipt:{status:'committed',revision:2,action:'move_layer'}})
    expect(store.load('p').snapshot?.layers.map(layer=>layer.id)).toEqual(['second','feature-layer'])
    expect(store.mutationReceipt('p','move-op')).toMatchObject({status:'committed',revision:2})
    expect(store.commitLayerPatchOperation('p',1,{layerId:'feature-layer',index:1},operation,
      {id:'feature-layer',index:1})).toMatchObject({revision:2,replayed:true})
    expect(store.status('p').revision).toBe(2)
    expect(history()).toEqual([{direction:'undo',n:2}])
  })
})

describe('content-only feature patches', () => {
  let dir: string, path: string, store: SessionStore
  const editable = (): MapSessionSnapshot => ({
    version:1,view:{center:[114,22],zoom:8,rotation:0},
    layers:[
      {id:'sites',name:'sites',type:'geojson',visible:true,style:{},data:{type:'FeatureCollection',features:[
        {type:'Feature',id:1,geometry:{type:'Point',coordinates:[114,22]},properties:{city:'深圳'}},
        {type:'Feature',id:'two',geometry:null,properties:{city:'广州'}},
      ]}},
      {id:'other',name:'other',type:'drawing',visible:true,style:{},data:{type:'FeatureCollection',features:[
        {type:'Feature',id:9,geometry:null,properties:{a:1}},
      ]}},
    ],
  })
  const row = (sid='p') => readOnly(path, db =>
    db.prepare('SELECT layers_json,layers_hash,view_json FROM ol_session WHERE sid=?').get(sid)) as
    {layers_json:string;layers_hash:string;view_json:string} | undefined
  const history = (sid='p') => readOnly(path, db =>
    db.prepare('SELECT direction,COUNT(*) n FROM ol_history WHERE sid=? GROUP BY direction ORDER BY direction').all(sid))
  const layersOf = (value:string) => JSON.parse(value) as {id:string;data:{features:{id?:string|number;properties?:unknown;geometry?:unknown}[]}}[]
  beforeEach(() => {
    dir=mkdtempSync(join(tmpdir(),'ol-feature-patch-')); path=join(dir,'private','sessions.sqlite')
    store=new SessionStore(path)
  })
  afterEach(() => { store.close(); rmSync(dir,{recursive:true,force:true}) })

  it('changes one feature, keeps every other byte, and restores it with undo/redo', () => {
    const s=editable(); store.commit('p',0,'seed',s)
    const before=row()!
    const outcome=store.commitFeaturePatch('p',1,'props',{op:'properties',layerId:'sites',featureId:1,
      expectedRevision:randomUUID(),properties:{city:'深圳市'}})
    expect(outcome).toMatchObject({revision:2,replayed:false,canUndo:true,canRedo:false})
    const after=row()!
    const beforeLayers=layersOf(before.layers_json), afterLayers=layersOf(after.layers_json)
    expect(after.view_json).toBe(before.view_json)
    expect(after.layers_hash).not.toBe(before.layers_hash)
    expect(sha(canonical(afterLayers))).toBe(after.layers_hash)
    expect(afterLayers[0]!.data.features[0]).toEqual({type:'Feature',id:1,properties:{city:'深圳市'},
      geometry:{type:'Point',coordinates:[114,22]}})
    expect(JSON.stringify(afterLayers[0]!.data.features[1])).toBe(JSON.stringify(beforeLayers[0]!.data.features[1]))
    expect(JSON.stringify(afterLayers[1])).toBe(JSON.stringify(beforeLayers[1]))
    expect(history()).toEqual([{direction:'undo',n:2}])

    store.moveHistory('p',2,'undo-1','undo')
    expect(store.load('p')).toEqual({revision:3,canUndo:true,canRedo:true,snapshot:s})
    store.moveHistory('p',3,'redo-1','redo')
    expect(store.load('p').snapshot?.layers[0]!.data.features[0]!.properties).toEqual({city:'深圳市'})
    expect(store.status('p')).toEqual({revision:4,canUndo:true,canRedo:false})
  })

  it('inserts, deletes and batch-edits without rewriting untouched layers', () => {
    const s=editable(); store.commit('p',0,'seed',s)
    store.commitFeaturePatch('p',1,'insert',{op:'insert',layerId:'sites',feature:{type:'Feature',id:3,
      geometry:{type:'Point',coordinates:[114.5,22.5]},properties:{city:'东莞'}}})
    expect(store.load('p').snapshot?.layers[0]!.data.features).toHaveLength(3)
    expect(store.load('p').snapshot?.layers[0]!.data.features[2]).toEqual({type:'Feature',id:3,
      properties:{city:'东莞'},geometry:{type:'Point',coordinates:[114.5,22.5]}})
    const revision=randomUUID()
    store.commitFeaturePatch('p',2,'batch',{op:'attributes',layerId:'sites',
      targets:[{featureId:1,expectedRevision:revision},{featureId:'two',expectedRevision:revision}],
      set:{verified:true},unset:['city']})
    const features=store.load('p').snapshot!.layers[0]!.data.features
    expect(features[0]!.properties).toEqual({verified:true})
    expect(features[1]!.properties).toEqual({verified:true})
    expect(features[2]!.properties).toEqual({city:'东莞'})
    expect(store.load('p').snapshot?.layers[1]).toEqual(s.layers[1])
    store.commitFeaturePatch('p',3,'delete',{op:'delete',layerId:'sites',featureId:'two',expectedRevision:revision})
    expect(store.load('p').snapshot?.layers[0]!.data.features.map(feature=>feature.id)).toEqual([1,3])
    // The seed and each of the three patches keep exactly one undo document.
    expect(history()).toEqual([{direction:'undo',n:4}])
  })

  it('rejects a stale base, an unknown layer or feature, aliased IDs and illegal content without writing', () => {
    const s=editable(); store.commit('p',0,'seed',s)
    const before=row()
    const revision=randomUUID()
    expect(()=>store.commitFeaturePatch('p',0,'stale',{op:'properties',layerId:'sites',featureId:1,
      expectedRevision:revision,properties:null}))
      .toThrow(expect.objectContaining({code:'REVISION_CONFLICT',currentRevision:1}))
    const illegal: unknown[] = [
      {op:'properties',layerId:'missing',featureId:1,expectedRevision:revision,properties:null},
      {op:'properties',layerId:'sites',featureId:404,expectedRevision:revision,properties:null},
      // Typed identity: "1" is not feature 1.
      {op:'delete',layerId:'sites',featureId:'1',expectedRevision:revision},
      {op:'properties',layerId:'sites',featureId:1,expectedRevision:revision,properties:5},
      {op:'geometry',layerId:'sites',featureId:1,expectedRevision:revision,geometry:{type:'Point',coordinates:[200,22]}},
      {op:'attributes',layerId:'sites',targets:[{featureId:1,expectedRevision:revision}],set:5},
      {op:'attributes',layerId:'sites',targets:[],set:{a:1}},
      {op:'attributes',layerId:'sites',targets:[{featureId:1,expectedRevision:revision},
        {featureId:1,expectedRevision:revision}],set:{a:1}},
      {op:'insert',layerId:'sites',feature:{type:'Feature',id:1,geometry:null}},
      {op:'delete',layerId:'sites',featureId:1,expectedRevision:revision,data:{}},
      {op:'replace-layer',layerId:'sites'},
      {op:'properties',layerId:'sites',featureId:1,expectedRevision:'not-a-uuid',properties:null},
    ]
    for (const [index, patch] of illegal.entries())
      expect(()=>store.commitFeaturePatch('p',1,'bad-'+index,patch))
        .toThrow(expect.objectContaining({code:'INVALID_PATCH'}))
    expect(row()).toEqual(before)
    expect(store.status('p')).toEqual({revision:1,canUndo:true,canRedo:false})
    expect(history()).toEqual([{direction:'undo',n:1}])
    store.commitFeaturePatch('p',1,'same',{op:'properties',layerId:'sites',featureId:1,
      expectedRevision:revision,properties:{city:'甲'}})
    expect(()=>store.commitFeaturePatch('p',2,'same',{op:'properties',layerId:'sites',featureId:1,
      expectedRevision:revision,properties:{city:'乙'}}))
      .toThrow(expect.objectContaining({code:'COMMIT_ID_REUSE'}))
    expect(store.commitFeaturePatch('p',1,'same',{op:'properties',layerId:'sites',featureId:1,
      expectedRevision:revision,properties:{city:'甲'}})).toMatchObject({revision:2,replayed:true})
    expect(store.status('p').revision).toBe(2)
    // A patch that changes nothing advances the revision without a new undo step.
    store.commitFeaturePatch('p',2,'noop',{op:'properties',layerId:'sites',featureId:1,
      expectedRevision:revision,properties:{city:'甲'}})
    expect(store.status('p')).toEqual({revision:3,canUndo:true,canRedo:false})
    expect(history()).toEqual([{direction:'undo',n:2}])
  })

  it('commits a content patch through the operation receipt path exactly once', () => {
    const s=editable(); store.commit('p',0,'seed',s)
    const revision=randomUUID()
    const patch={op:'properties',layerId:'sites',featureId:1,expectedRevision:revision,properties:{city:'甲'}}
    const operation=bindMutationOperation('feature-op',1,'update_feature_properties',
      {layerId:'sites',featureId:1,expectedRevision:revision,properties:{city:'甲'}})
    const outcome=store.commitFeaturePatchOperation('p',1,patch,operation,{layerId:'sites',featureId:1})
    expect(outcome).toMatchObject({revision:2,replayed:false,
      receipt:{status:'committed',revision:2,action:'update_feature_properties'}})
    expect(store.mutationReceipt('p','feature-op')).toMatchObject({status:'committed',revision:2})
    expect(store.commitFeaturePatchOperation('p',1,patch,operation,{layerId:'sites',featureId:1}))
      .toMatchObject({revision:2,replayed:true})
    expect(store.status('p').revision).toBe(2)
    expect(history()).toEqual([{direction:'undo',n:2}])
  })
})
