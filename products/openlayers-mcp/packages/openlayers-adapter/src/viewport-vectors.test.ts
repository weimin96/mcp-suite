import {afterEach,describe,expect,it,vi} from 'vitest'
import type OlMap from 'ol/Map.js'
import Style from 'ol/style/Style.js'
import type {BusinessSourceDefinition,MapViewState} from '@openlayers-mcp/contracts'
import {viewportBox,ViewportVectors} from './viewport-vectors.js'
import type {loadWfsViewport} from './remote-vector-transport.js'
type Res=Awaited<ReturnType<typeof loadWfsViewport>>
const source:Extract<BusinessSourceDefinition,{kind:'wfs'}>={kind:'wfs',id:'parcels',name:'Parcel',url:'/fixture/wfs',typeName:'test:parcel'}
const result=(ids:(number|string)[],partial=false):Res=>({data:{type:'FeatureCollection',features:ids.map(id=>({type:'Feature',id,
  properties:{name:typeof id+'-'+id},geometry:{type:'Point',coordinates:[113,22]}}))},pages:1,...(partial?{status:'partial' as const,reason:'feature-limit' as const}:{status:'complete' as const})})
function setup(){
  vi.useFakeTimers()
  let bounds:MapViewState['bounds']=[112,20,114,24],approved=true
  const jobs:{signal:AbortSignal;resolve:(v:Res)=>void;reject:(err:Error)=>void}[]=[]
  const load:typeof loadWfsViewport=(_s,_b,o)=>new Promise((resolve,reject)=>jobs.push({signal:o!.signal!,resolve,reject}))
  const remote=new ViewportVectors({map:{addLayer(){},removeLayer(){}} as unknown as OlMap,camera:()=>({bounds,zoom:9}),
    lookup:()=>approved?source:undefined,changed:()=>{},style:()=>new Style(),load,debounce:30})
  const add=(id='v')=>remote.add({id,type:'remote-vector',sourceId:'parcels',name:'Visible parcels',visible:true,style:{},data:{type:'FeatureCollection',features:[]}})
  const tick=()=>vi.advanceTimersByTimeAsync(31)
  const move=()=>{bounds=[112.5,20,113.5,22.5];remote.update()}
  return {remote,add,jobs,tick,move,revoke:()=>{approved=false;remote.update(true)}}
}
afterEach(()=>vi.useRealTimers())
describe('bounded viewport lifecycle',()=>{
  it('gates tiny zooms, globe-sized boxes and date-line ambiguity; normalizes a single wrapped world',()=>{
    expect(viewportBox({zoom:4,bounds:[100,20,101,21]})).toHaveProperty('hint')
    expect(viewportBox({zoom:6,bounds:[-170,-80,170,80]})).toHaveProperty('hint')
    expect(viewportBox({zoom:8,bounds:[179,20,182,22]})).toHaveProperty('hint')
    expect(viewportBox({zoom:8,bounds:[460,20,461,21]})).toEqual({bbox:[100,20,101,21]})
  })
  it('never fetches before session approval and drops late completions even if fetch ignores abort',async()=>{
    const {remote,jobs,add,tick,move}=setup();add();await tick();expect(jobs).toHaveLength(0)
    remote.setActive(true);await tick();expect(jobs).toHaveLength(1)
    move();expect(jobs[0]!.signal.aborted).toBe(true);await tick()
    jobs[1]!.resolve(result(['new']));await tick()
    jobs[0]!.resolve(result(['old']));await tick()
    expect(remote.readOne('v','new').feature?.id).toBe('new')
    expect(()=>remote.readOne('v','old')).toThrow(/not found/)
    remote.setActive(false);expect(remote.summaries()[0]?.viewport).toMatchObject({state:'idle',count:0})
    expect(()=>remote.readOne('v','new')).toThrow(/not ready/)
  })
  it('keeps typed IDs distinct, reports partial counts, persists no rows, and exports only explicit selection',async()=>{
    const {remote,jobs,tick,add}=setup();add();remote.setActive(true);await tick()
    jobs[0]!.resolve(result([7,'7','constructor'],true));await tick()
    const sum=remote.summaries()[0]!
    expect(sum.featureCount).toBeNull();expect(sum.viewport).toMatchObject({state:'partial',count:3})
    expect(remote.readOne('v','7')).toMatchObject({scope:'viewport',readOnly:true,feature:{id:'7',properties:{name:'string-7'}}})
    expect(remote.readOne('v',7).feature?.id).toBe(7)
    expect(remote.readOne('v','constructor').feature?.id).toBe('constructor')
    const q=remote.query({layerId:'v',fields:['name'],limit:2})
    expect(q).toMatchObject({matchedCount:3,hasMore:true,scope:'viewport'});expect(q.rows).toHaveLength(2)
    expect(q.rows[0]).not.toHaveProperty('revision')
    const out=remote.selected('v',[7,'7'])
    expect(out.scope).toBe('viewport-selection');expect(out.features.map(f=>f.id)).toEqual([7,'7'])
    const doc=remote.documents()[0]!
    expect(doc.data.features).toEqual([]);expect(doc.sourceId).toBe('parcels')
    expect(JSON.stringify(doc)).not.toMatch(/constructor|fixture|partial|typeName/)
  })
  it('does not expose an out-of-window row even when the provider returns it',async()=>{
    const {remote,jobs,tick,add}=setup();add();remote.setActive(true);await tick()
    const page=result([1,2]);page.data.features[1]!.geometry={type:'Point',coordinates:[0,0]}
    jobs[0]!.resolve(page);await tick()
    expect(remote.query({layerId:'v'}).rows.map(r=>r.featureId)).toEqual([1])
    expect(()=>remote.readOne('v',2)).toThrow(/not found/)
  })
  it('cancels on hide, discards revoked sources, ignores delayed failure after removal',async()=>{
    const {remote,jobs,tick,add,revoke}=setup();add();remote.setActive(true);await tick()
    remote.get('v')!.layer.setVisible(false);remote.update();expect(jobs[0]!.signal.aborted).toBe(true)
    jobs[0]!.resolve(result(['old']));await tick();expect(remote.summaries()[0]?.viewport?.state).toBe('idle')
    remote.get('v')!.layer.setVisible(true);remote.update();await tick()
    revoke();expect(jobs[1]!.signal.aborted).toBe(true);expect(remote.summaries()[0]?.viewport?.state).toBe('unavailable')
    remote.remove('v');jobs[1]!.reject(new Error('late'));await tick()
    expect(remote.summaries()).toEqual([]);expect(remote.documents()).toEqual([])
  })
  it('caps simultaneous loads across visible layers and skips removed requests still in the queue',async()=>{
    const {remote,jobs,tick,add}=setup();for(let i=0;i<6;i++)add('v'+i)
    remote.setActive(true);await tick();expect(jobs).toHaveLength(4)
    remote.remove('v4');jobs[0]!.resolve(result([0]));await tick();expect(jobs).toHaveLength(5)
    jobs[4]!.resolve(result([5]));await tick();expect(remote.readOne('v5',5).feature?.id).toBe(5)
    remote.clear()
  })
  it('discarded view rows never masquerade as current during loading or errors; retry recovers',async()=>{
    const {remote,jobs,tick,add,move}=setup();add();remote.setActive(true);await tick()
    jobs[0]!.resolve(result([1]));await tick();move()
    expect(()=>remote.readOne('v',1)).toThrow(/not ready/)
    await tick();jobs[1]!.reject(new Error('fixture unavailable'));await tick()
    expect(remote.summaries()[0]?.viewport).toMatchObject({state:'error',count:0})
    remote.retry('v');await tick();jobs[2]!.resolve(result([2]));await tick()
    expect(remote.readOne('v',2).feature?.id).toBe(2)
  })
})
