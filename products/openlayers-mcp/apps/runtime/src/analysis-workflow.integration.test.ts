import {createServer} from 'node:http'
import {once,on} from 'node:events'
import {WebSocket} from 'ws'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {expect,it,vi} from 'vitest'
import {SessionStore} from './session-store.js'
import type {RuntimeHandle} from './server.js'

const ref=(layer:string)=>({layer})
const steps=(name:string,s:object[])=>({schemaVersion:1,name,steps:s})
const nearest=steps('Nearest care site by district',[
  {id:'nearest-hub',op:'nearest',source:ref('residents'),target:ref('hubs')},
  {id:'by-zone',op:'zonal_summary',source:{step:'nearest-hub'},zones:ref('zones'),field:'distanceMeters',groupBy:'targetId'}])
const catchment=steps('Survey of clinics inside a clipped service area',[
  {id:'buffer',op:'buffer',source:ref('hubs'),featureId:7,distanceMeters:5000},
  {id:'clipped',op:'clip',source:{step:'buffer'},featureId:7,target:ref('zones'),targetFeatureId:'central'},
  {id:'members',op:'spatial_join',source:ref('residents'),zones:{step:'clipped'},sourceFields:['activity']}])
const point=(id:string|number,x:number,activity:number)=>({type:'Feature',id,geometry:{type:'Point',coordinates:[x,20]},properties:{activity}})
const layer=(id:string,features:unknown[])=>({id,type:'geojson',name:id,visible:true,style:{},data:{type:'FeatureCollection',features}})
const scene=(n=12)=>({version:1,view:{center:[100,20],zoom:9,rotation:0},layers:[
  layer('hubs',[point(7,100,0),point('east',101,1)]),layer('residents',[point('a',100.01,n),point(2,101,33)]),
  layer('zones',[{type:'Feature',id:'central',geometry:{type:'Polygon',coordinates:[[[99,19],[102,19],[102,21],[99,21],[99,19]]]},properties:{}}]),
  {...layer('wfs',[]),type:'remote-vector',sourceId:'approved-wfs'}]})

it('executes two real HTTP MCP recipes over SQLite; persists version, provenance and isolated run history across restart',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'ol-workflow-mcp-')),statePath=join(directory,'map.sqlite')
  const keys={mcpctl_workflow_a:'11111111-1111-4111-8111-111111111111',mcpctl_workflow_b:'22222222-2222-4222-8222-222222222222'}
  const a='mcpctl_workflow_a',b='mcpctl_workflow_b'
  const control=createServer(async(req,res)=>{
    if(req.method==='POST'&&req.headers.authorization==='Bearer workflow-test-service'){
      const chunks=[];for await(const c of req)chunks.push(c)
      const payload=JSON.parse(Buffer.concat(chunks).toString()),{apiKey,product}=payload,spaceId=keys[apiKey as keyof typeof keys]
      if(req.url==='/api/control/v1/introspect'){
        res.end(JSON.stringify({active:product==='openlayers'&&Object.values(keys).includes(payload.spaceId)&&payload.keyId==='44444444-4444-4444-8444-444444444444'}));return
      }
      if(req.url==='/api/control/v1/authorize'&&product==='openlayers'&&spaceId){res.end(JSON.stringify({spaceId,keyId:'44444444-4444-4444-8444-444444444444'}));return}
    }
    res.writeHead(403).end()
  })
  let app:RuntimeHandle|undefined,id=0
  try{
    control.listen(0,'127.0.0.1');await once(control,'listening')
    const addr=control.address();if(!addr||typeof addr==='string')throw new Error('No loopback address')
    for(const [k,v] of Object.entries({OPENLAYERS_HOST:'127.0.0.1',OPENLAYERS_AUTH_TOKEN:'private-legacy-test-token',
      OPENLAYERS_SERVE_VIEWER:'false',OPENLAYERS_VIEWER_ORIGINS:'http://127.0.0.1:5180',OPENLAYERS_VIEWER_ORIGIN:'http://127.0.0.1:5180',MCP_CONTROL_URL:'http://127.0.0.1:'+addr.port,MCP_CONTROL_ADAPTER_TOKEN:'workflow-test-service'}))vi.stubEnv(k,v)
    const {startRuntime}=await import('./server.js')
    app=await startRuntime({port:0,statePath})
    const rpc=async(key:string,method:string,params:object)=>{
      const response=await fetch(app!.origin+'/mcp?sessionId=same-external',{method:'POST',headers:{authorization:'Bearer '+key,
        'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2025-11-25'},
        body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params}),signal:AbortSignal.timeout(5000)})
      const text=await response.text();expect(response.status,text).toBe(200)
      const packet=JSON.parse(text.match(/^data:\s*([^\n]+)/m)?.[1]??text);expect(packet.error).toBeUndefined();return packet.result
    }
    const call=(name:string,args:object,key=a)=>rpc(key,'tools/call',{name,arguments:args})
    const ok=async(name:string,args:object,key=a)=>{const r=await call(name,args,key);expect(r.isError,r.content[0]?.text).not.toBe(true);return r.structuredContent}
    const rejects=async(name:string,args:object,pattern:RegExp,key=a)=>{const r=await call(name,args,key);expect(r.isError).toBe(true);expect(r.content[0].text).toMatch(pattern)}
    const viewerUrl=async(k:string)=>new URL((await rpc(k,'resources/read',{uri:'ui://openlayers/map-viewer'})).contents[0].text.match(/src="([^"]+)"/)[1])
    const [va,vb]=await Promise.all([viewerUrl(a),viewerUrl(b)])
    const alice=va.searchParams.get('sessionId')!,bob=vb.searchParams.get('sessionId')!;expect(alice).not.toBe(bob)
    let seed=new SessionStore(statePath)
    try{seed.commit(alice,0,'seed',scene());seed.commit(bob,0,'seed',scene(99))}finally{seed.close()}
    const listing=await rpc(a,'tools/list',{})
    for(const name of ['save_analysis_workflow','run_analysis_workflow','get_analysis_run','preview_analysis_workflow'])
      expect(listing.tools.some((x:{name:string})=>x.name===name)).toBe(true)
    for(const [workflowId,recipe] of [['access',nearest],['survey',catchment]] as const)
      expect(await ok('save_analysis_workflow',{workflowId,recipe,expectedVersion:0})).toMatchObject({version:1})
    await rejects('save_analysis_workflow',{workflowId:'access',recipe:catchment,expectedVersion:0},/stale/i)
    const run={workflowId:'access',version:1,runId:'audit1',expectedMapRevision:1}
    const first=await ok('run_analysis_workflow',run)
    expect(first).toMatchObject({engine:'ol-analysis/v1',sourceMapRevision:1,recipe:nearest,crs:'OGC:CRS84',trace:[{featureCount:2},{featureCount:1}]})
    expect(first.inputs).toHaveLength(3);expect(first.inputs[0].sha256).toMatch(/^[0-9a-f]{64}$/)
    const groups=first.result.features[0].properties.groups
    expect(groups.map((g:{value:unknown})=>g.value)).toEqual([7,'east'])
    expect(groups[0].numeric.sum).toBeCloseTo(1044.89,-1)
    const second=await ok('run_analysis_workflow',{...run,workflowId:'survey',runId:'audit2'})
    expect(second.trace.map((s:{featureCount:number})=>s.featureCount)).toEqual([1,1,1]);expect(second.result.features[0].properties).toEqual({sourceId:'a',zoneId:7,source_activity:12})
    expect((await ok('list_analysis_workflows',{},b)).workflows).toEqual([])
    await rejects('get_analysis_run',{runId:'audit1'},/not found/i,b)
    await rejects('get_analysis_workflow',{workflowId:'access'},/not found/i,b)
    await rejects('run_analysis_workflow',run,/not found/i,b)
    // The same opaque IDs can exist independently in the other space.
    await ok('save_analysis_workflow',{workflowId:'access',expectedVersion:0,recipe:catchment},b)
    expect((await ok('run_analysis_workflow',run,b)).result.features[0].properties.source_activity).toBe(99)
    for(const recipe of [steps('bad-left',[{...nearest.steps[0],source:ref('wfs')}]),steps('bad-right',[{...nearest.steps[0],target:ref('wfs')}]),
      steps('bad-second',[nearest.steps[0]!,{...nearest.steps[1],zones:ref('wfs')}])]){
      await rejects('preview_analysis_workflow',{recipe,expectedMapRevision:1},/complete local|WFS/i)
    }
    // A ready, ticketed viewer may hold a partial WFS cache. These tools must
    // not send it a command or treat the reference-only SQLite layer as empty.
    const socket=new WebSocket(app.origin.replace('http:','ws:')+'/viewer?sessionId='+encodeURIComponent(alice),
      ['openlayers-mcp','ticket.'+new URLSearchParams(va.hash.slice(1)).get('ticket')],{headers:{Origin:'http://127.0.0.1:5180'}})
    try{
      await once(socket,'open');const messages=on(socket,'message')
      socket.send(JSON.stringify({type:'ready',sessionId:alice,engine:'openlayers',protocolVersion:1,persistence:true}))
      const msg=JSON.parse((await messages.next()).value![0].toString());expect(msg.type).toBe('session_sync')
      socket.send(JSON.stringify({type:'session_hydrated',revision:msg.revision}))
      await expect.poll(async()=>(await ok('get_runtime_status',{})).connected).toBe(true)
      let forwarded=false;socket.on('message',()=>{forwarded=true})
      const badRecipe=steps('partial WFS is never a complete input',[nearest.steps[0]!,{...nearest.steps[1],zones:ref('wfs')}])
      await ok('save_analysis_workflow',{workflowId:'wfs-template',expectedVersion:0,recipe:badRecipe})
      await rejects('run_analysis_workflow',{workflowId:'wfs-template',version:1,runId:'partial',expectedMapRevision:1},/complete local|WFS/i)
      await rejects('get_analysis_run',{runId:'partial'},/not found/i)
      expect(forwarded).toBe(false)
    }finally{if(socket.readyState===WebSocket.OPEN){const ended=once(socket,'close');socket.close();await ended}else socket.terminate()}
    expect((await ok('get_runtime_status',{})).revision).toBe(1)
    await app.close();app=undefined;app=await startRuntime({port:0,statePath})
    expect(await ok('get_analysis_run',{runId:'audit1'})).toEqual(first)
    expect(await ok('run_analysis_workflow',run)).toEqual(first)
    const repeat=await ok('run_analysis_workflow',{...run,runId:'audit3',requireSameInputsAsRun:'audit1'})
    expect(repeat.result).toEqual(first.result);expect(repeat.inputs).toEqual(first.inputs)
    seed=new SessionStore(statePath);try{seed.commit(alice,1,'modified',scene(100))}finally{seed.close()}
    await rejects('run_analysis_workflow',{...run,runId:'old-map'},/stale map/i)
    await rejects('run_analysis_workflow',{...run,runId:'changed',expectedMapRevision:2,requireSameInputsAsRun:'audit1'},/differs/i)
    await rejects('get_analysis_run',{runId:'changed'},/not found/i)
    expect(await ok('get_analysis_run',{runId:'audit1'})).toEqual(first)
    expect((await ok('save_analysis_workflow',{workflowId:'access',expectedVersion:1,recipe:catchment})).version).toBe(2)
    expect((await ok('get_analysis_workflow',{workflowId:'access',version:1})).recipe).toEqual(nearest)
    await ok('delete_analysis_run',{runId:'audit2'})
    await rejects('get_analysis_run',{runId:'audit2'},/not found/i)
  } finally{
    try{await app?.close()}finally{control.closeAllConnections();await new Promise<void>(r=>control.close(()=>r()));vi.unstubAllEnvs();await rm(directory,{recursive:true,force:true})}
  }
},30_000)
