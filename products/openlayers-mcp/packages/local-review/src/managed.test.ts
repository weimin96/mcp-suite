import {it,expect,vi} from 'vitest'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {mkdtemp,rm} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {scopedSessionId} from '@mcp-suite/map-connection/server'
import {SessionStore} from '../../../apps/runtime/src/session-store.js'
import type {RuntimeHandle} from '../../../apps/runtime/src/server.js'

it('keeps approvals isolated across two real HTTP MCP callers using the same external session and IDs',async()=>{
 const a='11111111-1111-4111-8111-111111111111',b='22222222-2222-4222-8222-222222222222'
 const keys=new Map([['mcpctl_review_a',a],['mcpctl_review_b',b]])
 const control=createServer(async(req,res)=>{
   const body=[];for await(const chunk of req)body.push(chunk);const p=JSON.parse(Buffer.concat(body).toString()||'{}')
   if(req.url==='/api/control/v1/authorize'&&req.headers.authorization==='Bearer review-adapter'&&p.product==='openlayers'&&keys.has(p.apiKey)){res.end(JSON.stringify({spaceId:keys.get(p.apiKey),keyId:'44444444-4444-4444-8444-444444444444'}));return}
   res.writeHead(403).end()
 })
 const tmp=await mkdtemp(join(tmpdir(),'ol-review-managed-')),path=join(tmp,'private.sqlite');let runtime:RuntimeHandle|undefined
 try{
  control.listen(0,'127.0.0.1');await once(control,'listening');const addr=control.address();if(!addr||typeof addr==='string')throw new Error('Missing port')
  for(const [k,v] of Object.entries({OPENLAYERS_HOST:'127.0.0.1',OPENLAYERS_AUTH_TOKEN:'standalone-review',OPENLAYERS_SERVE_VIEWER:'false',MCP_CONTROL_URL:'http://127.0.0.1:'+addr.port,MCP_CONTROL_ADAPTER_TOKEN:'review-adapter'}))vi.stubEnv(k,v)
  const store=new SessionStore(path)
  try{for(const sid of [a,b])store.commit(scopedSessionId('openlayers',sid,'common'),0,'seed',{version:1,view:{center:[1,1],zoom:7,rotation:0},layers:[{id:'roads',name:'Survey',type:'geojson',visible:true,style:{},data:{type:'FeatureCollection',features:[{type:'Feature',id:7,geometry:{type:'Point',coordinates:[1,1]},properties:{state:'old'}}]}}]})}finally{store.close()}
  runtime=await(await import('../../../apps/runtime/src/server.js')).startRuntime({port:0,statePath:path})
  let n=0;const rpc=async(key:string,name:string,args:object)=>{
   const response=await fetch(runtime!.origin+'/mcp?sessionId=common',{method:'POST',headers:{accept:'application/json, text/event-stream','content-type':'application/json',authorization:'Bearer '+key,'mcp-protocol-version':'2025-11-25'},body:JSON.stringify({jsonrpc:'2.0',id:++n,method:'tools/call',params:{name,arguments:args}})})
   const text=await response.text();expect(response.status).toBe(200);return JSON.parse(text.match(/^data:\s*([^\n]+)/m)?.[1]??text).result
  }
  const req={requestId:randomUUID(),title:'Only A',layerId:'roads',expectedRevision:1,changes:[{op:'patch',featureId:7,set:{state:'updated'}}]}
  const first=(await rpc('mcpctl_review_a','create_edit_review',req)).structuredContent
  expect(first.status).toBe('draft')
  expect((await rpc('mcpctl_review_b','get_edit_review',{reviewId:first.id})).isError).toBe(true)
  expect((await rpc('mcpctl_review_b','list_edit_reviews',{})).structuredContent.items).toEqual([])
  expect((await rpc('mcpctl_review_b','transition_edit_review',{reviewId:first.id,expectedVersion:1,action:'submit'})).isError).toBe(true)
  const second=(await rpc('mcpctl_review_b','create_edit_review',{...req,title:'Only B'})).structuredContent;expect(second.id).not.toBe(first.id)
  await rpc('mcpctl_review_a','transition_edit_review',{reviewId:first.id,expectedVersion:1,action:'submit'})
  expect((await rpc('mcpctl_review_a','transition_edit_review',{reviewId:first.id,expectedVersion:2,action:'approve'})).structuredContent.appliedRevision).toBe(2)
  expect((await rpc('mcpctl_review_b','export_layer_geojson',{id:'roads'})).structuredContent.features[0].properties.state).toBe('old')
  const result=await rpc('mcpctl_review_a','save_analysis_layer',{outputLayerId:'buf',name:'Buffer',expectedRevision:2,analysis:{tool:'buffer_feature',params:{layerId:'roads',featureId:7,distance:100,unit:'meters'}}})
  expect(result.structuredContent.created).toBe(true)
  expect((await rpc('mcpctl_review_a','transition_edit_review',{reviewId:first.id,expectedVersion:3,action:'revert'})).isError).toBe(true)
  expect((await rpc('mcpctl_review_a','export_layer_geojson',{id:'buf'})).structuredContent.features).toHaveLength(1)
 }finally{await runtime?.close();await new Promise<void>(done=>control.close(()=>done()));vi.unstubAllEnvs();await rm(tmp,{recursive:true,force:true})}
})
