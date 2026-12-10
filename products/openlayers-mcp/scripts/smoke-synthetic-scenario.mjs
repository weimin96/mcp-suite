// Full synthetic scenario, built Runtime and Viewer, real MCP/Chromium/SQLite. No configured services.
import assert from 'node:assert/strict'
import {execFile, spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {existsSync} from 'node:fs'
import {access, cp, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {callSyntheticTool, readSyntheticScenario} from './synthetic-tools.mjs'
import {startSyntheticWfs} from '../test-fixtures/synthetic-scenario/wfs.mjs'

const absolute=s=>fileURLToPath(new URL(s,import.meta.url))
const cli=absolute('../apps/runtime/dist/cli.js'), assets=absolute('../apps/viewer/dist/'), snapshotCli=absolute('../../../scripts/openlayers-snapshot.mjs')
await Promise.all([access(cli),access(join(assets,'index.html'))])
assert.ok(!existsSync(absolute('../.env')),'Run in a checkout without an OpenLayers .env')
const {manifest,layers:sources}=await readSyntheticScenario()
const session='scenario-a',other='scenario-b',remote='residents-live',host='127.0.0.1',run=promisify(execFile)
const tmp=await mkdtemp(join(tmpdir(),'ol-synthetic-')),dist=join(tmp,'viewer'),original=join(tmp,'original.sqlite'),backup=join(tmp,'backup.sqlite'),restored=join(tmp,'restored.sqlite')
let wfs,runtime,origin,browserId
async function until(label,fn) {
  let last
  for(const end=Date.now()+20_000;Date.now()<end;){try{const value=await fn();if(value)return value}catch(e){last=e}await sleep(110)}
  throw Error('Timeout: '+label,{cause:last})
}
async function start(db) {
  const probe=createServer().listen(0,host);await once(probe,'listening')
  const port=probe.address().port;await new Promise(r=>probe.close(r));origin='http://'+host+':'+port
  const child=spawn(process.execPath,[cli],{cwd:tmp,stdio:['ignore','ignore','inherit'],env:{
    PATH:process.env.PATH,HOME:tmp,NODE_ENV:'production',OPENLAYERS_HOST:host,OPENLAYERS_RUNTIME_PORT:String(port),
    OPENLAYERS_VIEWER_ORIGIN:origin,OPENLAYERS_VIEWER_DIST:dist,OPENLAYERS_STATE_PATH:db,
  }})
  runtime={child,exited:once(child,'exit')}
  await until('standalone Runtime',async()=>(await(await fetch(origin+'/health',{signal:AbortSignal.timeout(1200)})).json()).name==='openlayers-mcp')
}
async function stop(){
  if(!runtime)return
  const {child,exited}=runtime;runtime=undefined
  const timer=setTimeout(()=>child.kill('SIGKILL'),6000)
  try{child.kill('SIGTERM');const [code,signal]=await exited;assert.equal(code,0,'Runtime exit: '+(signal??code))}finally{clearTimeout(timer)}
}
async function browser(...args) {
  const {stdout}=await run('agent-browser',['--session',browserId,'--allowed-domains',host,'--args','--password-store=basic,--use-mock-keychain',...args],
    {timeout:25_000,env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:tmp}})
  return stdout.trim()
}
async function enter() {
  browserId='ol-syn-'+randomUUID().slice(0,12);await browser('open',origin+'/?sessionId='+session)
  await browser('wait','#connection-dot.connected')
}
async function leave(){if(browserId)try{await browser('close')}finally{browserId=undefined}}
const tool=(name,args={},sid=session)=>callSyntheticTool(origin,name,args,sid)
async function ok(name,args,sid){const r=await tool(name,args,sid);assert.ok(!r.isError,name+': '+r.content?.[0]?.text);return r.structuredContent}
async function rejects(name,args,re,sid){const r=await tool(name,args,sid);assert.equal(r.isError,true,name+' should reject');assert.match(r.content[0].text,re)}
const revision=async()=>(await ok('get_runtime_status')).revision
const geo=id=>ok('export_layer_geojson',{id})
const draft=(layerId,expectedRevision)=>({layerId,expectedRevision,title:'Synthetic demand correction',requestId:randomUUID(),changes:[{op:'patch',featureId:7,set:{demand:11}}]})
const recipe=(name,step)=>({schemaVersion:1,name,steps:[step]})
const nearest=recipe('Nearest synthetic clinic',{id:'nearest',op:'nearest',source:{layer:'residents'},target:{layer:'services'}})
const summary=recipe('Demand by synthetic district',{id:'demand',op:'zonal_summary',source:{layer:'residents'},zones:{layer:'districts'},field:'demand'})
async function saveAndRun(id,r,mapRev){
  const saved=await ok('save_analysis_workflow',{workflowId:id,expectedVersion:0,recipe:r});assert.equal(saved.version,1)
  return ok('run_analysis_workflow',{workflowId:id,version:1,runId:id+'-before',expectedMapRevision:mapRev})
}
function sums(record) {
  return Object.fromEntries(record.result.features.map(f=>[f.properties.zoneId,{count:f.properties.count,sum:f.properties.numeric.sum}]))
}
const demand=async()=>(await geo('residents')).features.find(f=>f.id===7).properties.demand
const live=id=>until('live resident '+JSON.stringify(id),async()=>(await ok('get_feature',{layerId:remote,featureId:id})).feature)
async function reachWfs() {
  return until('actual WFS viewport',async()=>{
    const page=await ok('query_viewport_features',{layerId:remote,fields:['sourceId','demand'],limit:50})
    return page.scope==='viewport'&&page.readOnly===true&&page.viewport.state==='ready'&&page.rows.some(r=>r.featureId===7)&&page.rows.some(r=>r.featureId==='7')&&page
  })
}
async function checkIsolation(reviewId) {
  assert.deepEqual((await ok('list_layers',{},other)).result,[])
  assert.deepEqual((await ok('list_edit_reviews',{},other)).items,[])
  assert.deepEqual((await ok('list_analysis_workflows',{},other)).workflows,[])
  await rejects('get_analysis_run',{runId:'district-before'},/not found/i,other)
  await rejects('get_edit_review',{reviewId},/没有该审核单|not found/i,other)
}
const snap=(src,dst)=>run(process.execPath,[snapshotCli,src,dst],{cwd:tmp,timeout:20_000,env:{PATH:process.env.PATH,HOME:tmp}})
try{
  wfs=await startSyntheticWfs()
  await cp(assets,dist,{recursive:true})
  await writeFile(join(dist,'business-layers.json'),JSON.stringify([{id:remote,name:'Residents WFS',kind:'wfs',profile:'geoserver',typeName:wfs.typeNames.residents,url:wfs.url}]))
  await start(original);await enter()
  await ok('set_view',{...manifest.view,durationMs:0})
  await ok('add_business_layer',{sourceId:remote,id:remote})
  await reachWfs()
  await browser('click','#layer-toggle')
  await browser('wait','--fn','document.querySelector("#layer-toggle").getAttribute("aria-expanded") === "true"')
  const [longitude,latitude]=sources.get('residents').features.find(f=>f.id===7).geometry.coordinates
  await ok('set_view',{longitude,latitude,zoom:15,durationMs:0});await live(7)
  await browser('click','[data-mode="select"]')
  const [x,y]=JSON.parse(await browser('eval','(()=>{const r=document.querySelector("#map").getBoundingClientRect();return [Math.round(r.left+r.width/2),Math.round(r.top+r.height/2)]})()'))
  await browser('mouse','move',String(x),String(y));await browser('mouse','down','left');await browser('mouse','up','left')
  await browser('wait','#viewport-inspect[open]');assert.match(await browser('get','text','#viewport-target'),/ID 7$/)
  const visible=JSON.parse(await browser('eval',"Object.fromEntries([...document.querySelectorAll('#viewport-fields dt')].map(dt=>[dt.textContent,dt.nextElementSibling.textContent]))"))
  assert.equal(visible.demand,'1');await browser('click','#viewport-close')
  for(const [id,data] of sources)await ok('add_geojson_layer',{id,name:'Local '+id,data})
  await ok('set_view',{...manifest.view,durationMs:0});await reachWfs()
  // Verify every full local resident, not just a viewport copy; the renderer-safe string alias is explicit.
  for(const f of sources.get('residents').features){
    const typed=f.properties.sourceId,override=manifest.localIdOverrides.residents.find(x=>x.sourceId===typed)
    assert.equal(f.id,override?.localId??typed)
    const source=await live(typed)
    assert.deepEqual({...source,id:f.id},f)
  }
  assert.deepEqual(await geo('residents'),sources.get('residents'))
  await until('both WFS and editable rows visible',async()=>{
    const label=await browser('get','text','#layer-list')
    return label.includes('Residents WFS')&&label.includes('WFS · 只读')&&label.includes('Local residents')
  })
  const base=await revision()
  await rejects('create_edit_review',draft(remote,base),/远程|只读|remote/i)
  const remoteRecipe=structuredClone(nearest);remoteRecipe.steps[0].source.layer=remote
  await rejects('preview_analysis_workflow',{recipe:remoteRecipe,expectedMapRevision:base},/complete local|WFS/i)
  assert.equal(await revision(),base)
  console.log('PASS WFS is read-only in the real Viewer/MCP; distinct remote IDs 7 and "7" retain their source identity in the separate complete local copy.')

  const routes=await saveAndRun('clinics',nearest,base)
  assert.deepEqual(routes.result.features.map(({properties:{sourceId,targetId}})=>({sourceId,targetId})),manifest.expected.nearest)
  const report=await saveAndRun('district',summary,base)
  assert.deepEqual(sums(report),{west:{count:2,sum:3},east:{count:2,sum:7}})
  assert.equal(report.sourceMapRevision,base)
  assert.ok(report.inputs.every(i=>/^[0-9a-f]{64}$/.test(i.sha256)));assert.equal(report.inputs.length,2)
  // The two zone totals agree with independent known membership, including the mixed-type local IDs.
  const joined=await ok('preview_analysis_workflow',{expectedMapRevision:base,recipe:recipe('Known memberships',{id:'members',op:'spatial_join',source:{layer:'residents'},zones:{layer:'districts'}})})
  const memberSet=rows=>rows.map(({zoneId,sourceId})=>JSON.stringify([zoneId,sourceId])).sort()
  assert.deepEqual(memberSet(joined.result.features.map(f=>f.properties)),memberSet(manifest.expected.districtMembers.flatMap(({zoneId,residentIds})=>residentIds.map(sourceId=>({zoneId,sourceId})))))
  const roads=await ok('preview_analysis_workflow',{expectedMapRevision:base,recipe:recipe('Crossing road',{id:'crossing',op:'spatial_join',source:{layer:'road'},zones:{layer:'districts'}})})
  assert.deepEqual(memberSet(roads.result.features.map(f=>f.properties)),memberSet(manifest.expected.districtMembers.map(({zoneId})=>({zoneId,sourceId:manifest.expected.crossingRoadId}))))
  console.log('PASS four nearest-clinic assignments, four known district memberships and one road crossing both districts; initial west/east demand = 3/7.')

  const review=await ok('create_edit_review',draft('residents',base)),readReview=()=>ok('get_edit_review',{reviewId:review.id})
  await browser('click','#review-open');await browser('wait','#review-actions [data-action="submit"]')
  await browser('click','#review-diff summary')
  const shown=JSON.parse(await browser('eval',"[...document.querySelectorAll('#review-diff pre')].map(n=>JSON.parse(n.textContent).properties.demand)"))
  assert.deepEqual(shown,[1,11]);assert.equal(await demand(),1)
  await browser('click','#review-actions [data-action="submit"]');await browser('wait','#review-actions [data-action="approve"]')
  await browser('click','#review-actions [data-action="approve"]');await browser('wait','#review-actions [data-action="revert"]')
  assert.match(await browser('get','text','#review-label'),/已批准/)
  const approved=await readReview()
  assert.equal(approved.status,'approved');assert.deepEqual(approved.audit.map(x=>[x.action,x.via]),[['create','mcp'],['submit','viewer'],['approve','viewer']])
  assert.equal(await demand(),11);assert.equal((await live(7)).properties.demand,1)
  const after=await ok('run_analysis_workflow',{workflowId:'district',version:1,runId:'district-after',expectedMapRevision:approved.appliedRevision})
  assert.deepEqual(sums(after),{west:{count:2,sum:13},east:{count:2,sum:7}})
  assert.deepEqual(await ok('get_analysis_run',{runId:'district-before'}),report)
  assert.notDeepEqual(after.inputs,report.inputs)
  await browser('click','#review-close')
  await browser('click','[aria-label="属性表 Local residents"]');await browser('wait','#feature-rows tr')
  const displayedDemand=await browser('eval',`(()=>{const h=[...document.querySelectorAll('#feature-head th')].map(n=>n.textContent),r=[...document.querySelectorAll('#feature-rows tr')].find(tr=>tr.cells[h.indexOf('ID')].textContent==='7');return r?.cells[h.indexOf('demand')].textContent})()`)
  assert.equal(JSON.parse(displayedDemand),'11');await browser('click','#feature-close')
  const output='reviewed-buffer'
  const result=await ok('save_analysis_layer',{outputLayerId:output,name:'Reviewed buffer',expectedRevision:approved.appliedRevision,analysis:{tool:'buffer_feature',params:{layerId:'residents',featureId:7,distance:100,unit:'meters'}}})
  assert.equal(result.created,true);const buffered=await geo(output);assert.equal(buffered.features[0].geometry.type,'Polygon')
  const revert={reviewId:review.id,expectedVersion:approved.version,action:'revert'},head=await revision()
  await rejects('transition_edit_review',revert,/地图版本已改变|后续改动/)
  assert.equal(await revision(),head);assert.deepEqual(await readReview(),approved);assert.deepEqual(await geo(output),buffered)
  await checkIsolation(review.id)
  console.log('PASS Viewer diff/submit/approve changed only the local resident (1 → 11); totals now 13/7. Later buffer preserved on refused stale rollback; independent session empty.')

  // Online snapshot, advance ONLY the source, then restore to a third, initially absent path.
  await snap(original,backup)
  const marker='after-backup-only'
  await ok('add_geojson_layer',{id:marker,name:'Only on live source',data:sources.get('road')})
  assert.ok((await ok('list_layers')).result.some(l=>l.id===marker))
  await leave();await stop()
  await snap(backup,restored);await start(restored)
  assert.equal(await revision(),head)
  assert.ok(!(await ok('list_layers')).result.some(l=>l.id===marker))
  assert.deepEqual(await readReview(),approved);assert.deepEqual(await geo(output),buffered);assert.equal(await demand(),11)
  for(const [id,record] of [['clinics-before',routes],['district-before',report],['district-after',after]])assert.deepEqual(await ok('get_analysis_run',{runId:id}),record)
  assert.deepEqual((await ok('get_analysis_workflow',{workflowId:'district'})).recipe,summary)
  await checkIsolation(review.id)
  const hits=wfs.requests.length
  await enter();await reachWfs();assert.equal((await live(7)).properties.demand,1)
  assert.ok(wfs.requests.length>hits,'restored Viewer refetched live rows; no viewport data restored from SQLite')
  await browser('click','#layer-toggle')
  await browser('wait','--fn','document.querySelector("#layer-toggle").getAttribute("aria-expanded") === "true"')
  const dataRequests=wfs.requests.filter(r=>r.typeName===wfs.typeNames.residents)
  assert.ok(dataRequests.length>=2)
  assert.ok(dataRequests.every(r=>r.method==='GET'&&String(r.request).toLowerCase()==='getfeature'))
  assert.ok(wfs.requests.every(r=>r.method==='GET'||r.method==='HEAD'),'no upstream writes')
  console.log('PASS live SQLite snapshot → separate restored Runtime: pre/post-edit reports, recipe, review audit, approved copy and buffered map survived; later source-only layer absent; WFS view freshly fetched.')
}finally{
  try{await leave()}finally{try{await stop()}finally{try{await wfs?.close()}finally{await rm(tmp,{recursive:true,force:true})}}}
}
