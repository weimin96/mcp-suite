import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {afterEach,beforeEach,describe,it,expect} from 'vitest'
import {SessionStore} from '../../../apps/runtime/src/session-store.js'
import type {MapSessionSnapshot} from '@openlayers-mcp/contracts'
type Doc={id:string;status:string;version:number;changes:unknown[];appliedRevision:number;audit:unknown[];replayed?:boolean}
const point=(id:number|string,x=1)=>({type:'Feature' as const,id,geometry:{type:'Point',coordinates:[x,2,3,4]},properties:{name:'old',nested:{v:1},value:null}})
const scene:MapSessionSnapshot={version:1,view:{center:[0,0],zoom:6,rotation:0},layers:[
  {id:'sites',name:'Sites',type:'geojson',visible:true,style:{},data:{type:'FeatureCollection',features:[point(7),point('other')]}},
  {id:'remote',name:'WFS',type:'remote-vector',sourceId:'wfs',style:{},visible:true,data:{type:'FeatureCollection',features:[]}},
]}
let temp:string,path:string,s:SessionStore,t:SessionStore
const create=(changes:unknown[]= [{op:'patch',featureId:7,set:{name:'new'},unset:['value']}],layerId='sites',requestId=randomUUID())=>s.review('alice','create_edit_review',{requestId,title:'Survey',layerId,expectedRevision:s.status('alice').revision,changes},'viewer') as Doc
const transition=(doc:Doc,action:string,store=s)=>store.review('alice','transition_edit_review',{reviewId:doc.id,expectedVersion:doc.version,action},'mcp') as Doc
beforeEach(()=>{temp=mkdtempSync(join(tmpdir(),'ol-review-'));path=join(temp,'private.sqlite');s=new SessionStore(path);t=new SessionStore(path);s.commit('alice',0,'init',structuredClone(scene));s.commit('bob',0,'init',structuredClone(scene))})
afterEach(()=>{s.close();t.close();rmSync(temp,{recursive:true,force:true})})
describe('durable local edit review',()=>{
  it('returns exact typed before/after and enforces immutable proposal, lifecycle, private session and no WFS',()=>{
    const a=create();expect(a.changes).toMatchObject([{featureId:7,before:{properties:{name:'old',value:null}},after:{properties:{name:'new',nested:{v:1}}}}])
    expect(s.load('alice').revision).toBe(1)
    expect(()=>transition(a,'approve')).toThrow(/状态/)
    expect(()=>s.review('bob','get_edit_review',{reviewId:a.id},'mcp')).toThrow(/此会话/)
    expect(s.review('bob','list_edit_reviews',{},'mcp')).toEqual({items:[],nextOffset:null})
    expect(()=>create([{op:'delete',featureId:'7'}])).toThrow(/不存在|类型/)
    expect(()=>create([{op:'delete',featureId:7}],'remote')).toThrow(/远程/)
    expect(()=>create([{op:'patch',featureId:7,geometry:{type:'Point',coordinates:[1,2]}}])).toThrow(/Z\/M/)
    const sub=transition(a,'submit'),reject=transition(sub,'reject',t)
    expect(reject.status).toBe('rejected');expect(()=>transition(sub,'approve')).toThrow(/版本/)
    expect(s.load('alice').snapshot).toEqual(scene)
  })
  it('keeps create and approve receipts past map replay eviction and restart, rejects reordered decisions',()=>{
    const requestId=randomUUID();const input={requestId,title:'Receipt',layerId:'sites',expectedRevision:1,changes:[{op:'patch',featureId:7,set:{name:'new'}}]}
    const a=s.review('alice','create_edit_review',input,'mcp') as Doc,sub=transition(a,'submit'),approved=transition(sub,'approve',t)
    expect(approved.appliedRevision).toBe(2);expect(s.load('alice').snapshot!.layers[0]!.data.features[0]!.properties?.name).toBe('new')
    for(let i=0;i<70;i++){const st=s.load('alice');st.snapshot!.view.zoom=i%10;s.commit('alice',st.revision,'camera-'+i,st.snapshot)}
    s.close();s=new SessionStore(path);expect((s.review('alice','create_edit_review',input,'mcp') as Doc).id).toBe(a.id)
    expect(transition(sub,'approve')).toMatchObject({replayed:true,appliedRevision:2,audit:approved.audit})
    expect(s.status('alice').revision).toBe(72);expect(()=>transition(approved,'revert')).toThrow(/后地图版本/)
    expect(()=>s.review('alice','create_edit_review',{...input,title:'Changed'},'mcp')).toThrow(/请求 ID/)
    expect(()=>transition(sub,'reject')).toThrow(/冲突/)
  })
  it('supports atomic multi-edit, topology rejection, a single undo, and deliberate head-only revert',()=>{
    const before=structuredClone(scene.layers[0]!.data.features)
    const d=create([{op:'insert',featureId:9,geometry:point(9).geometry,properties:{ok:true}},{op:'delete',featureId:'other'},{op:'patch',featureId:7,set:{'__literal':1},geometry:point(7,3).geometry}])
    const a=transition(transition(d,'submit'),'approve');expect(s.status('alice').revision).toBe(2)
    expect(s.load('alice').snapshot!.layers[0]!.data.features.map(f=>f.id)).toEqual([7,9])
    const rev=transition(a,'revert');expect(rev.status).toBe('reverted');expect(s.status('alice').revision).toBe(3)
    expect(s.load('alice').snapshot!.layers[0]!.data.features).toEqual(before)
    expect(transition(a,'revert').replayed).toBe(true);expect(s.status('alice').revision).toBe(3)
    s.moveHistory('alice',3,'undo-revert','undo');expect(s.load('alice').snapshot!.layers[0]!.data.features.map(f=>f.id)).toEqual([7,9])
    s.moveHistory('alice',4,'undo-approval','undo');expect(s.load('alice').snapshot!.layers[0]!.data.features).toEqual(before)
    expect(()=>create([{op:'insert',featureId:'bad',geometry:{type:'Polygon',coordinates:[[[0,0],[2,2],[0,2],[2,0],[0,0]]]}}])).toThrow(/拓扑/)
  })
  it('rejects conflicts on the final feature without applying earlier features; approval+audit use same rollback boundary',()=>{
    const doc=transition(create([{op:'patch',featureId:7,set:{x:1}},{op:'delete',featureId:'other'}]),'submit')
    const state=t.load('alice');state.snapshot!.layers[0]!.data.features[1]!.properties={name:'changed externally'}
    t.commit('alice',state.revision,'elsewhere',state.snapshot);expect(()=>transition(doc,'approve')).toThrow(/冲突/)
    expect(s.load('alice').snapshot!.layers[0]!.data.features[0]!.properties).not.toHaveProperty('x')
    const clean=transition(create(),'submit'),db=new DatabaseSync(path);db.exec("CREATE TRIGGER reject_review BEFORE UPDATE ON ol_edit_review BEGIN SELECT RAISE(ABORT,'simulated unavailable'); END");db.close()
    expect(()=>transition(clean,'approve')).toThrow();expect(s.status('alice').revision).toBe(2)
    expect(s.review('alice','get_edit_review',{reviewId:clean.id},'mcp')).toMatchObject({version:2,status:'submitted'})
    expect(s.load('alice').snapshot!.layers[0]!.data.features[0]!.properties?.name).toBe('old')
  })
})
