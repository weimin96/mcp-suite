import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { bindMutationOperation } from './mutation-operation.js'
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
