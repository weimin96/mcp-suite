// Local real compiled Runtime + Chromium Viewer. All services and data are private to this run.
import assert from 'node:assert/strict'
import {execFile,spawn} from 'node:child_process'
import {once} from 'node:events'
import {cp,mkdtemp,rm,writeFile} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {randomUUID} from 'node:crypto'
import {makeGrid} from './benchmark-large-layers-fixture.mjs'
const cli=fileURLToPath(new URL('../apps/runtime/dist/cli.js',import.meta.url)),assets=fileURLToPath(new URL('../apps/viewer/dist/',import.meta.url))
assert.ok(existsSync(cli)&&existsSync(join(assets,'index.html')),'Run npm run build:openlayers first')
const tmp=await mkdtemp(join(tmpdir(),'ol-p8-')),dist=join(tmp,'viewer'),exec=promisify(execFile),host='127.0.0.1'
const trials=3,output=[],traffic=[]
let grid,origin,providerUrl,runtime,exited,session,serial=0
async function listen(s){s.listen(0,host);await once(s,'listening');return 'http://'+host+':'+s.address().port}
async function until(f){const start=Date.now();let last
  do{try{const r=await f();if(r)return r}catch(e){last=e}await sleep(20)}while(Date.now()-start<15000);throw new Error('Wait failed',{cause:last})}
const fixture=createServer((req,res)=>{
  try{
    const url=new URL(req.url,'http://'+host),q=Object.fromEntries([...url.searchParams].map(([k,v])=>[k.toLowerCase(),v]))
    let data,mime
    if(url.pathname==='/wfs'&&q.request==='GetFeature'){
      const b=q.bbox.split(',').slice(0,4).map(Number);assert.ok(b.length===4&&b.every(Number.isFinite));assert.ok(Number(q.count)>0&&Number(q.count)<=250)
      data=Buffer.from(JSON.stringify(grid.page(b,Number(q.startIndex??q.startindex),Number(q.count))));mime='application/geo+json'
    }else if(url.pathname==='/wms'&&q.request?.toLowerCase()==='getmap'){
      const b=q.bbox.split(',').map(Number);assert.ok(b.length===4&&b.every(Number.isFinite));data=grid.tile(b);mime='image/png'
    }else{res.writeHead(404);res.end();return}
    assert.equal(req.headers.origin,origin);assert.equal(req.headers.cookie,undefined)
    traffic.push({path:url.pathname,bytes:data.length,count:Number(q.count)||undefined})
    res.writeHead(200,{'Content-Type':mime,'Content-Length':data.length,'Access-Control-Allow-Origin':origin,'Cache-Control':'no-store'});res.end(data)
  }catch(e){res.writeHead(400);res.end(String(e))}
})
async function browser(...args){
  const {stdout}=await exec('agent-browser',['--session',session,'--allowed-domains',host,'--args','--password-store=basic,--use-mock-keychain,--enable-precise-memory-info',...args],
    {timeout:60000,maxBuffer:1024*1024,env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:tmp}})
  return stdout.trim()
}
async function rpc(name,args){
  const r=await fetch(origin+'/mcp?sessionId='+session,{method:'POST',headers:{accept:'application/json,text/event-stream','content-type':'application/json','mcp-protocol-version':'2025-11-25'},
    body:JSON.stringify({jsonrpc:'2.0',id:++serial,method:'tools/call',params:{name,arguments:args}})})
  const raw=await r.text();assert.equal(r.status,200,raw);const out=JSON.parse(raw.match(/^data:\s*([^\n]+)/m)?.[1]??raw)
  assert.ok(!out.error&&!out.result.isError,JSON.stringify(out));return out.result.structuredContent
}
const snap=()=>traffic.reduce((r,x)=>({requests:r.requests+1,bytes:r.bytes+x.bytes}),{bytes:0,requests:0})
async function evaluate(fn,...args){return browser('eval','('+fn.toString()+')('+args.map(x=>JSON.stringify(x)).join(',')+')')}
async function readHeap(){return Number(await evaluate(()=>performance.memory?.usedJSHeapSize??0))||null}
async function waitPaint(point,overview=false){
  if(!overview)await until(()=>rpc('get_feature',{layerId:'points',featureId:point.id}).then(r=>r.feature.id===point.id))
  // The loop is inside Chromium: ensure the observed feature was also painted at screen center.
  const ready=await evaluate(async(over)=>{
    for(let f=0;f<180;f++){
      await new Promise(requestAnimationFrame)
      const m=document.querySelector('#map').getBoundingClientRect()
      for(const c of document.querySelectorAll('#map .ol-layer canvas')){
        const r=c.getBoundingClientRect();if(!r.width||!r.height)continue
        const x=Math.round((m.left+m.width/2-r.left)*c.width/r.width),y=Math.round((m.top+m.height/2-r.top)*c.height/r.height)
        const d=c.getContext('2d').getImageData(x-2,y-2,5,5).data
        for(let i=0;i<d.length;i+=4){
          const color=over?(Math.abs(d[i]-50)<5&&d[i+1]>=128&&Math.abs(d[i+2]-80)<5)
            :(Math.abs(d[i]-37)<5&&Math.abs(d[i+1]-99)<5&&Math.abs(d[i+2]-235)<5)
          if(color&&d[i+3]>80)return true
        }
      }
    }
    return false
  },overview)
  assert.equal(ready,'true','viewport center must be rendered')
}
const pan=(p,z=12)=>rpc('set_view',{longitude:p.x,latitude:p.y,zoom:z,durationMs:0})
async function previewUI(catalog){
  await browser('click','#layer-toggle');await browser('wait','--fn','document.querySelector("#layer-toggle").getAttribute("aria-expanded") === "true"')
  await browser('click','#choose-feature-file')
  await browser('select','#layer-import[open] #layer-import-source','catalog')
  const panel='#layer-import-catalog'
  const sel=panel+' [data-role=approved-source]',test=panel+' [data-action=preview-source]'
  const previewOutput=panel+' .source-preview'
  await browser('wait',test)
  async function preview(id,expected){
    await until(async()=>(await browser('get','count',sel+' option[value="'+id+'"]'))==='1')
    await browser('select',sel,id);await browser('click',test)
    await until(async()=>(await browser('get','text',previewOutput)).includes(expected))
  }
  await preview('raster','256 × 256');assert.equal(await evaluate(selector=>document.querySelector(selector).naturalWidth,previewOutput+' img'),'256')
  await preview('wfs','条样本')
  assert.ok(!((await rpc('list_layers',{})).result??[]).length,'preview is read-only')
  const before=snap();assert.equal(traffic.filter(t=>t.path==='/wfs').at(-1)?.count,3)
  await writeFile(join(dist,'business-layers.json'),JSON.stringify([{...catalog[0],url:'/invalid?token=do-not-use'}]))
  const clickReload=()=>browser('find','role','button','click','--name','刷新图源')
  const previewDisabled=()=>evaluate(selector=>document.querySelector(selector).disabled,test)
  await clickReload();await until(async()=>(await browser('get','text',panel)).includes('目录'))
  await until(async()=>(await previewDisabled())==='true')
  assert.deepEqual(snap(),before,'invalid catalog triggered provider traffic')
  await writeFile(join(dist,'business-layers.json'),JSON.stringify(catalog));await clickReload()
  await until(async()=>(await previewDisabled())==='false')
  await browser('click','#layer-import-close')
}
try{
  providerUrl=await listen(fixture);const free=createServer();origin=await listen(free);await new Promise(done=>free.close(done))
  await cp(assets,dist,{recursive:true});const catalog=[{id:'raster',name:'Grid overview',kind:'wms',url:providerUrl+'/wms',layers:'grid',version:'1.3.0'},
    {id:'wfs',name:'Grid detail',kind:'wfs',url:providerUrl+'/wfs',typeName:'bench:grid'}]
  await writeFile(join(dist,'business-layers.json'),JSON.stringify(catalog))
  runtime=spawn(process.execPath,[cli],{cwd:tmp,stdio:['ignore','ignore','inherit'],env:{HOME:tmp,PATH:process.env.PATH,NODE_ENV:'production',OPENLAYERS_HOST:host,
    OPENLAYERS_RUNTIME_PORT:new URL(origin).port,OPENLAYERS_VIEWER_DIST:dist,OPENLAYERS_VIEWER_ORIGIN:origin,OPENLAYERS_STATE_PATH:join(tmp,'bench.sqlite')}})
  exited=once(runtime,'exit');await until(async()=>(await(await fetch(origin+'/health')).json()).name==='openlayers-mcp')
  for(const n of [100000,1000000]){
    grid=makeGrid(n)
    for(let trial=1;trial<=trials;trial++){
      session='ol-p8-'+randomUUID().slice(0,10);await browser('open',origin+'/?sessionId='+session);await browser('wait','#connection-dot.connected')
      const center=grid.centers[0];await pan(center)
      if(n===100000&&trial===1)await previewUI(catalog)
      const emptyHeap=await readHeap();traffic.length=0
      const view=await rpc('get_map_state',{});assert.ok(view.bounds||view.result?.bounds)
      const measures=[],initial=performance.now()
      await rpc('add_business_layer',{sourceId:'wfs',id:'points'});await waitPaint(center)
      measures.push({kind:'first',ms:Math.round(performance.now()-initial),...snap()})
      const lookups=[]
      for(const point of grid.centers.slice(1)){
        const t=performance.now(),start=snap();await pan(point);await waitPaint(point)
        const elapsed=performance.now()-t,end=snap()
        measures.push({kind:'pan',ms:Math.round(elapsed),bytes:end.bytes-start.bytes,requests:end.requests-start.requests})
        for(let j=0;j<5;j++){
          const from=performance.now();const f=await rpc('get_feature',{layerId:'points',featureId:point.id})
          lookups.push(Number((performance.now()-from).toFixed(2)));assert.equal(f.feature.properties.reference,'grid-'+point.id)
        }
        assert.deepEqual(end,snap(),'attribute lookup must not refetch')
      }
      const detail=await rpc('query_viewport_features',{layerId:'points',limit:1,fields:[]})
      assert.equal(detail.viewport.state,'ready','dense/partial detail requires a closer zoom')
      const finalHeap=await readHeap(),size=JSON.parse(await browser('eval','[innerWidth,innerHeight,devicePixelRatio]'))
      await pan(center,4);traffic.length=0
      const startOverview=performance.now();await rpc('add_business_layer',{sourceId:'raster',id:'overview'});await waitPaint(center,true)
      const overviewMs=Math.round(performance.now()-startOverview)
      assert.ok(traffic.some(r=>r.path==='/wms')&&!traffic.some(r=>r.path==='/wfs'),'overview must not download WFS features')
      measures.push({kind:'overview',ms:overviewMs,...snap()})
      output.push({dataset:n,trial,columnBytes:grid.columnBytes,viewport:size,emptyHeap,finalHeap,overviewHeap:await readHeap(),
        detailCount:detail.viewport.count,measures,lookupMs:lookups})
      await browser('close');session=undefined
    }
  }
  const thresholds={worstObservedPaintMs:1500,lookupP95Ms:100,maxViewPayloadBytes:4*1024*1024}
  const decisions=[100000,1000000].map(dataset=>{
    const cases=output.filter(o=>o.dataset===dataset),windows=cases.flatMap(o=>o.measures),lookups=cases.flatMap(o=>o.lookupMs).sort((a,b)=>a-b)
    const metrics={worstObservedPaintMs:Math.max(...windows.map(m=>m.ms)),lookupP95Ms:lookups[Math.ceil(lookups.length*.95)-1],maxViewPayloadBytes:Math.max(...windows.map(m=>m.bytes))}
    return {dataset,metrics,withinLocalBudget:Object.entries(metrics).every(([k,v])=>v<=thresholds[k])}
  })
  console.log(JSON.stringify({thresholds,decisions,output}))
}finally{
  if(session)await browser('close').catch(()=>{})
  if(runtime){runtime.kill('SIGTERM');const timer=setTimeout(()=>runtime.kill('SIGKILL'),8000);try{await exited}finally{clearTimeout(timer)}}
  fixture.closeAllConnections();await new Promise(done=>fixture.close(done));await rm(tmp,{recursive:true,force:true})
}
