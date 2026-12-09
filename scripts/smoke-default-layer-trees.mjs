// Black-box local acceptance: isolated credentials, SQLite, profiles, ports and imagery.
// Prerequisites/build commands: docs/default-layer-trees.md. No runtime is deployed.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'

const root = fileURLToPath(new URL('../',import.meta.url))
const only = process.argv.slice(2)
assert.ok(!only.length || (only.length===1 && ['--openlayers-only','--managed-only'].includes(only[0])),'Usage: node scripts/smoke-default-layer-trees.mjs [--openlayers-only|--managed-only]')
const standaloneOnly = only[0]==='--openlayers-only'
const olCli=join(root,'products/openlayers-mcp/apps/runtime/dist/cli.js')
const olDist=join(root,'products/openlayers-mcp/apps/viewer/dist')
const cpCli=join(root,'apps/control-plane/dist/main.js')
const csCli=join(root,'products/cesium-mcp/packages/cesium-mcp-runtime/dist/cli.js')
for(const f of [olCli,join(olDist,'index.html'),...(standaloneOnly?[]:[csCli,cpCli])])
  await access(f).catch(()=>{throw Error('Missing compiled product: '+f)})
// These runtimes can load dotenv relative to the compiled product. Do not use operator config.
for(const p of ['openlayers-mcp',...(standaloneOnly?[]:['cesium-mcp'])])
  await assert.rejects(access(join(root,'products',p,'.env')),{code:'ENOENT'},'Use a clean worktree without product .env')
const tmp=await mkdtemp(join(tmpdir(),'mcp-default-layers-'))
const host='127.0.0.1', children=new Set(),servers=new Set(),tabs=new Set(),hits=new Set()
const secret=()=>randomBytes(32).toString('base64url')
const token={admin:secret(),openlayers:secret(),cesium:secret()}
const chrome=process.env.CHROME_PATH || process.env.CESIUM_CHROME_PATH ||
  (process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'google-chrome')
let chromeBase,tiles,ol,cp,csWs,cs,assetDir
const urlFor=p=>'http://'+host+':'+p
const check=(name)=>console.log('PASS '+name)
async function listen(server){servers.add(server);server.listen(0,host);await once(server,'listening');return server.address().port}
async function closeServer(s){if(servers.delete(s)){s.closeAllConnections();await new Promise(r=>s.close(r))}}
async function vacant(n){
  const probes=[],out=[]
  try {for(let i=0;i<n;i++){const s=createServer();probes.push(s);out.push(await listen(s))}return out}
  finally {await Promise.all(probes.map(closeServer))}
}
function launch(exe,args,env={}){
  const p=spawn(exe,args,{cwd:tmp,env:{PATH:process.env.PATH,HOME:tmp,TMPDIR:tmp,LANG:'C',...env},stdio:['ignore','ignore','pipe']})
  children.add(p);p.stderr.on('data',()=>{});p.on('error',()=>{})
  p.done=new Promise(r=>p.once('close',()=>{children.delete(p);r()}));return p
}
async function stop(p){
  if(!children.has(p))return
  p.kill('SIGTERM');const timer=setTimeout(()=>p.kill('SIGKILL'),3000)
  try{await p.done}finally{clearTimeout(timer)}
}
async function until(label,fn,ms=25000){
  const end=Date.now()+ms;let last
  do{try{const v=await fn();if(v)return v}catch(e){last=e}await sleep(160)}while(Date.now()<end)
  throw Error('Timed out: '+label,{cause:last})
}
const req=(url,method='GET',body,key)=>fetch(url,{method,redirect:'error',signal:AbortSignal.timeout(8000),headers:{
  ...(key?{Authorization:'Bearer '+key}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})})
async function asJson(response,code=200){const r=await response;assert.equal(r.status,code);return r.json()}
function png(rgb){
  const chunk=(type,bytes)=>{const length=Buffer.alloc(4),tag=Buffer.from(type),crc=Buffer.alloc(4);length.writeUInt32BE(bytes.length);crc.writeUInt32BE(crc32(Buffer.concat([tag,bytes])));return Buffer.concat([length,tag,bytes,crc])}
  const h=Buffer.alloc(13);h.writeUInt32BE(256);h.writeUInt32BE(256,4);h[8]=8;h[9]=2
  const row=Buffer.alloc(769);for(let i=0;i<256;i++)row.set(rgb,1+i*3)
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',h),chunk('IDAT',deflateSync(Buffer.concat(Array(256).fill(row)))),chunk('IEND',Buffer.alloc(0))])
}
const colors={standalone:[91,57,135],openlayers:[27,80,148],cesium:[58,124,82],new:[127,98,31],wms:[142,87,72],wmts:[84,150,137],forbidden:[201,53,35]}
const images=Object.fromEntries(Object.entries(colors).map(([k,v])=>[k,png(v)]))
async function fixture(){
  return urlFor(await listen(createServer(async(req,res)=>{
    try{
      const u=new URL(req.url,'http://localhost')
      let key=/^\/tile\/([a-z]+)\/\d+\/\d+\/\d+\.png$/.exec(u.pathname)?.[1]
      const params=Object.fromEntries([...u.searchParams].map(([k,v])=>[k.toLowerCase(),v]))
      if(u.pathname==='/wms'&&params.request?.toLowerCase()==='getmap'&&params.layers==='smoke:local'&&params.bbox)key='wms'
      if(u.pathname==='/wmts'&&params.request?.toLowerCase()==='gettile'&&params.tilematrixset==='WebMercatorQuad'&&params.tilematrix!=null)key='wmts'
      if(key&&images[key]){
        hits.add(key);res.writeHead(200,{'Content-Type':'image/png','Access-Control-Allow-Origin':'*','Cache-Control':'no-store'}).end(images[key]);return
      }
      // Replace only Cesium's CDN presentation assets with its installed npm distribution.
      // Its original Viewer HTML, data paths, auth and real runtime WS are used.
      if(csWs&&(u.pathname==='/'||u.pathname==='/bridge.js')){
        const r=await fetch(csWs+u.pathname+u.search,{redirect:'error',signal:AbortSignal.timeout(6000)})
        let text=await r.text()
        if(u.pathname==='/'){
          const cdn=/https:\/\/cesium\.com\/downloads\/cesiumjs\/releases\/[^/]+\/Build\/Cesium\//g
          assert.match(text,cdn)
          text=text.replace(cdn,'/cesium-assets/').replace('</head>','<script>window.__CESIUM_MCP_RUNTIME_ORIGIN__='+JSON.stringify(csWs)+'</script></head>')
        }
        res.writeHead(r.status,{'Content-Type':u.pathname==='/'?'text/html; charset=utf-8':'application/javascript'}).end(text);return
      }
      if(assetDir&&u.pathname.startsWith('/cesium-assets/')){
        const path=resolve(assetDir,'.'+decodeURIComponent(u.pathname.slice('/cesium-assets'.length)))
        if(!path.startsWith(assetDir+sep)){res.writeHead(403).end();return}
        const bytes=await readFile(path)
        res.writeHead(200,{'Content-Type':({'.js':'application/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.svg':'image/svg+xml','.wasm':'application/wasm'})[extname(path)]??'application/octet-stream','Access-Control-Allow-Origin':'*'}).end(bytes);return
      }
      res.writeHead(404).end()
    }catch{res.writeHead(404).end()}
  })))
}
async function startBrowser(){
  const profile=join(tmp,'chrome')
  const p=launch(chrome,['--headless=new','--no-first-run','--no-default-browser-check','--disable-extensions','--disable-background-networking',
    '--disable-renderer-backgrounding','--disable-background-timer-throttling','--disable-backgrounding-occluded-windows','--enable-unsafe-swiftshader','--use-angle=swiftshader',
    '--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=localhost;127.0.0.1','--remote-debugging-port=0','--remote-debugging-address='+host,'--window-size=1366,900','--user-data-dir='+profile,'about:blank'])
  chromeBase=await until('local Chromium (set CHROME_PATH to Chrome/Chromium)',async()=>{
    assert.ok(children.has(p));const port=Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);if(port)return urlFor(port)
  })
}
async function newTab(){
  const target=await asJson(req(chromeBase+'/json/new?about:blank','PUT'))
  const socket=new WebSocket(target.webSocketDebuggerUrl);await once(socket,'open')
  const pending=new Map();let nextId=0
  const call=(method,params={})=>new Promise((ok,no)=>{
    const id=++nextId,timer=setTimeout(()=>{pending.delete(id);no(Error('Chromium command timed out: '+method))},30000)
    pending.set(id,m=>{clearTimeout(timer);m.error?no(Error(method+': '+m.error.message)):ok(m.result)})
    socket.send(JSON.stringify({id,method,params}))
  })
  socket.addEventListener('message',({data})=>{const m=JSON.parse(data);if(m.id){pending.get(m.id)?.(m);pending.delete(m.id)}})
  const tab={call,socket, async go(url){
    // Schedule navigation and let readiness assertions wait on the actual page, not the CDP navigation event.
    await call('Runtime.evaluate',{expression:'setTimeout(()=>location.assign('+JSON.stringify(url)+'),0);true'})
  },async js(expression){
    const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true})
    if(r.exceptionDetails)throw Error('Viewer: '+r.exceptionDetails.text)
    return r.result.value
  }, async close(){tabs.delete(tab);socket.close();await req(chromeBase+'/json/close/'+target.id)}}
  tabs.add(tab);await call('Page.enable');return tab
}
async function olRuntime(port,localFile,control){
  ol=urlFor(port)
  const env={OPENLAYERS_HOST:host,OPENLAYERS_RUNTIME_PORT:String(port),OPENLAYERS_SERVE_VIEWER:'true',OPENLAYERS_VIEWER_ORIGIN:ol,OPENLAYERS_VIEWER_DIST:olDist,
    OPENLAYERS_DEFAULT_LAYERS_PATH:localFile,OPENLAYERS_STATE_PATH:join(tmp,control?'ol-managed.sqlite':'ol-standalone.sqlite'),
    ...(control?{OPENLAYERS_AUTH_TOKEN:secret(),MCP_CONTROL_URL:cp,MCP_CONTROL_ADAPTER_TOKEN:token.openlayers}:{})}
  const p=launch(process.execPath,[olCli],env)
  await until('OpenLayers runtime',async()=>children.has(p)&&(await req(ol+'/health')).ok)
  return p
}
async function control(port,enableCesium){
  cp=urlFor(port)
  const p=launch(process.execPath,[cpCli],{MCP_CONTROL_HOST:host,MCP_CONTROL_PORT:String(port),MCP_CONTROL_SQLITE_PATH:join(tmp,'control.sqlite'),MCP_CONTROL_ADMIN_TOKEN:token.admin,MCP_CONTROL_OPENLAYERS_TOKEN:token.openlayers,...(enableCesium?{MCP_CONTROL_CESIUM_TOKEN:token.cesium}:{})})
  await until('ready control',async()=>children.has(p)&&(await req(cp+'/readyz')).ok);return p
}
const session='default-layer-smoke'
async function rpc(product,key,method,params){
  const cesium=product==='cesium',ver=cesium?'2026-07-28':'2025-11-25',name=params.uri??params.name
  const response=await fetch((cesium?cs:ol)+'/mcp'+(cesium?'':'?sessionId='+session),{method:'POST',signal:AbortSignal.timeout(15000),headers:{
    accept:'application/json, text/event-stream','content-type':'application/json','mcp-protocol-version':ver,...(key?{authorization:'Bearer '+key}:{}),
    ...(cesium?{'X-Cesium-Session-Id':session,'Mcp-Method':method,'Mcp-Name':name}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:{...params,...(cesium?{_meta:{'io.modelcontextprotocol/protocolVersion':ver,'io.modelcontextprotocol/clientInfo':{name:'local-tree-smoke',version:'1'},'io.modelcontextprotocol/clientCapabilities':{}}}:{})}})})
  assert.equal(response.status,200,'MCP '+method+' '+name)
  const text=await response.text(),msg=JSON.parse(text.match(/^data:\s*(.*)$/m)?.[1]??text)
  assert.ok(!msg.error&&!msg.result.isError,'MCP failed: '+name);return msg.result
}
async function viewerUrl(product,key){
  const cs=product==='cesium',uri=cs?'ui://cesium/viewer':'ui://openlayers/map-viewer'
  const {contents}=await rpc(product,key,'resources/read',{uri})
  const html=contents[0].text;assert.ok(!html.includes(key))
  if(!cs)return new URL(html.match(/src="([^"]+)"/)[1].replaceAll('&amp;','&'))
  const session=JSON.parse(html.match(/var SESSION_ID = ("[^"]+")/)[1]),ticket=JSON.parse(html.match(/var PARENT_TOKEN = ("[^"]+")/)[1])
  const u=new URL(csWs);u.searchParams.set('session',session);u.searchParams.set('parentTransport','mcp-app');u.hash=new URLSearchParams({parentToken:ticket});return u
}
const admin=(path,method,body)=>req(cp+'/api/admin/'+path,method,body,token.admin)
const cat=(product,suffix='')=>'default-layers/'+product+suffix
const release=p=>asJson(req(cp+'/api/control/v1/default-layers/'+p,'GET',undefined,token[p]))
async function publish(tree){
  const path=cat(tree.product),state=await asJson(admin(path))
  const draft=await asJson(admin(path+'/draft','PUT',{expectedRevision:state.draft.revision,tree}))
  return asJson(admin(path+'/publish','POST',{expectedRevision:draft.draft.revision}))
}
const layer=(id,name,source,visible=true)=>({kind:'layer',id,name,visible,opacity:1,source})
const xyz=k=>({kind:'xyz',url:tiles+'/tile/'+k+'/{z}/{x}/{y}.png',maxZoom:16})
const tree=(product,name,key)=>({schemaVersion:1,product,nodes:[{kind:'group',id:'maps',name,children:[layer('shared-id',key,xyz(key))]}]})
const olGroup='#default-layer-tree details[data-default-group-id="maps"] > summary'
const csGroup='#defaultLayerTree details[data-default-group="maps"] > summary'
const olCheck=id=>'[data-default-layer-id="'+id+'"] input[type=checkbox]'
const prop=(s,k)=>'document.querySelector('+JSON.stringify(s)+')?.'+k
const waitText=(tab,sel,str)=>until('Viewer group '+str,()=>tab.js(prop(sel,'textContent')+'?.includes('+JSON.stringify(str)+')'),45000)
const click=(tab,s)=>tab.js('document.querySelector('+JSON.stringify(s)+').click()')
const olTool=async(key,name,args={})=>(await rpc('openlayers',key,'tools/call',{name,arguments:args})).structuredContent
async function pixel(tab,color){
  // Sample the displayed 2D tile canvas; requests without attached, painted layers are not enough.
  await until('OpenLayers canvas RGB '+color,()=>tab.js(`(()=>{for(const c of document.querySelectorAll('#map .ol-layer canvas')){try{const rgba=c.getContext('2d')?.getImageData(Math.floor(c.width/2),Math.floor(c.height/2),1,1).data;if(rgba&&rgba[3]===255&&[0,1,2].every(i=>Math.abs(rgba[i]-${JSON.stringify(color)}[i])<3))return true}catch{}}return false})()`))
}
async function standalone(){
  const [port]=await vacant(1)
  const file=join(tmp,'standalone.json'),doc=tree('openlayers','Standalone only','standalone')
  doc.nodes[0].children.push(layer('ogc-wms','WMS',{kind:'wms',url:tiles+'/wms',layers:'smoke:local',version:'1.3.0'},false),
    layer('ogc-wmts','WMTS',{kind:'wmts',url:tiles+'/wmts',layer:'local',style:'default',matrixSet:'WebMercatorQuad',matrixIds:Array.from({length:19},(_,i)=>String(i))},false))
  await writeFile(file,JSON.stringify(doc))
  // No Control Plane, Cesium or Modra process is running during this phase.
  const p=await olRuntime(port,file,false),tab=await newTab()
  await tab.go(ol+'/?sessionId='+session);await waitText(tab,olGroup,'Standalone only')
  await until('XYZ tile request',()=>hits.has('standalone'));await pixel(tab,colors.standalone)
  for(const kind of ['wms','wmts']){
    await click(tab,olCheck('ogc-'+kind))
    await until('valid '+kind+' tile request',()=>hits.has(kind));await pixel(tab,colors[kind])
    await click(tab,olCheck('ogc-'+kind))
  }
  check('OpenLayers alone: local tree, actual XYZ / WMS GetMap / WMTS GetTile requests and painted pixels')
  await tab.close();await stop(p)
}
async function cesiumTab(key){
  const url=await viewerUrl('cesium',key),tab=await newTab()
  // Same-origin npm presentation assets; session/ticket and WebSocket go to the real runtime.
  await tab.go(tiles+'/'+url.search+url.hash);return tab
}
async function managed(){
  assetDir=resolve(dirname(createRequire(import.meta.url).resolve('cesium/package.json')),'Build/Cesium')
  const [cpPort,olPort,csPort,wsPort]=await vacant(4)
  let c=await control(cpPort,false)
  const index=await asJson(admin('default-layers'));assert.deepEqual(index.products,['openlayers'])
  assert.equal((await admin(cat('cesium'))).status,404)
  const operator=await newTab()
  await operator.go(cp+'/admin/default-layers')
  await until('operator login JS initialized',()=>operator.js('typeof document.querySelector("#login")?.onsubmit === "function"'),60000)
  await operator.js('document.querySelector("#token").value='+JSON.stringify(token.admin)+';document.querySelector("#login").requestSubmit()')
  const options=await until('product selector',()=>operator.js('document.querySelector("#catalog select") && Array.from(document.querySelector("#catalog select").options,o=>o.value)'))
  assert.deepEqual(options,['openlayers'])
  await operator.js('Array.from(document.querySelectorAll("#catalog button")).find(b=>b.textContent==="+ 分组").click()')
  await operator.js('const n=document.querySelector("[data-name]");n.value="Operator draft";n.dispatchEvent(new Event("input",{bubbles:true}));document.querySelector("[data-save]").click()')
  await until('draft saved from admin UI',async()=>(await asJson(admin(cat('openlayers')))).draft.tree.nodes[0]?.name==='Operator draft')
  assert.equal((await req(cp+'/api/control/v1/default-layers/openlayers','GET',undefined,token.openlayers)).status,204)
  await operator.close();await stop(c)
  check('single-product control: no Cesium menu/route, operator saves a draft without publishing it')
  c=await control(cpPort,true)
  const key=(await asJson(admin('keys','POST',{name:'Isolated smoke',grants:['openlayers','cesium']}),201)).key
  assert.deepEqual((await asJson(admin('default-layers'))).products.sort(),['cesium','openlayers'])
  for(const bearer of [undefined,token.cesium,key]){
    assert.equal((await req(cp+'/api/control/v1/default-layers/openlayers','GET',undefined,bearer)).status,401)
  }
  assert.equal((await req(cp+'/api/admin/default-layers')).status,401)
  const forbidden=join(tmp,'not-for-managed.json')
  await writeFile(forbidden,JSON.stringify(tree('openlayers','Forbidden local fallback','forbidden')))
  const op=await olRuntime(olPort,forbidden,true),ot=await newTab()
  const u=await viewerUrl('openlayers',key)
  await ot.go(String(u))
  await waitText(ot,'#default-layer-tree','尚未发布')
  assert.equal(await ot.js('document.querySelectorAll("[data-default-layer-id]").length'),0);assert.ok(!hits.has('forbidden'))
  const first=tree('openlayers','OpenLayers release one','openlayers')
  first.nodes[0].children.push(layer('removed','Will be retired',xyz('openlayers'),false))
  const firstState=await publish(first), ct0=tree('cesium','Cesium exclusive','cesium')
  await publish(ct0)
  assert.equal((await admin(cat('openlayers','/publish'),'POST',{expectedRevision:0})).status,409)
  await click(ot,'#refresh-default-layers');await waitText(ot,olGroup,'OpenLayers release one')
  await until('managed openlayers tile',()=>hits.has('openlayers'));await pixel(ot,colors.openlayers)
  const localCs=join(tmp,'unused-cesium.json')
  await writeFile(localCs,JSON.stringify(tree('cesium','Forbidden local fallback','forbidden')))
  cs=urlFor(csPort);csWs=urlFor(wsPort)
  const csp=launch(process.execPath,[csCli,'--transport','http','--port',String(csPort)],{CESIUM_HOST:host,CESIUM_WS_PORT:String(wsPort),CESIUM_MCP_PUBLIC_ORIGIN:csWs,CESIUM_AUTH_TOKEN:secret(),CESIUM_STATE_DIR:join(tmp,'cs-state'),MCP_CONTROL_URL:cp,MCP_CONTROL_ADAPTER_TOKEN:token.cesium,CESIUM_DEFAULT_LAYER_TREE_FILE:localCs})
  await until('Cesium runtime',async()=>children.has(csp)&&(await req(csWs+'/api/control/v1/status','GET',undefined,token.cesium)).ok)
  const ct=await cesiumTab(key)
  try { await waitText(ct,csGroup,'Cesium exclusive') }
  catch (e) {
    const diagnostics=await ct.js('({title:document.title,engine:typeof window.Cesium,canvas:!!document.querySelector("canvas"),status:document.querySelector("#defaultLayerStatus")?.textContent,page:document.body?.innerText?.slice(0,300)})')
    const counters=await asJson(req(csWs+'/api/control/v1/status','GET',undefined,token.cesium))
    throw Error('Cesium viewer did not render: '+JSON.stringify({diagnostics,connected:counters.viewerConnected,ready:counters.viewerReady}),{cause:e})
  }
  await until('Cesium WebGL Viewer requests its own XYZ tiles',()=>hits.has('cesium'))
  assert.equal(await ct.js('document.querySelector("#defaultLayerTree").textContent.includes("OpenLayers release")'),false)
  const baseline=await release('cesium');assert.deepEqual(baseline.tree,ct0)
  check('both authenticated real Viewers render different releases (same stable IDs, different tiles)')
  await ot.call('Page.bringToFront')
  await olTool(key,'add_marker',{id:'personal',name:'User marker',longitude:2,latitude:3})
  const personal=async()=>(await olTool(key,'list_layers')).result
  assert.ok((await personal()).some(x=>x.id==='personal'))
  await click(ot,olCheck('shared-id'));assert.equal(await ot.js(prop(olCheck('shared-id'),'checked')),false)
  const changed=tree('openlayers','OpenLayers release two','openlayers')
  changed.nodes[0].children.push(layer('additional','Published later',xyz('new')))
  const second=await publish(changed)
  // No refresh or reload: running Viewer must discover the publish by itself.
  await waitText(ot,olGroup,'OpenLayers release two')
  assert.equal(await ot.js(prop(olCheck('shared-id'),'checked')),false)
  assert.equal(await ot.js('!!document.querySelector('+JSON.stringify(olCheck('removed'))+')'),false)
  await until('newly published tile',()=>hits.has('new'))
  assert.ok((await personal()).some(x=>x.id==='personal'))
  assert.deepEqual(await release('cesium'),baseline)
  const restored=await asJson(admin(cat('openlayers','/rollback'),'POST',{expectedRevision:second.draft.revision,revision:firstState.publishedRevision}))
  assert.equal(restored.publishedRevision,second.publishedRevision+1)
  assert.deepEqual(restored.draft.tree,changed);assert.deepEqual((await release('openlayers')).tree,first)
  await click(ot,'#refresh-default-layers');await waitText(ot,olGroup,'OpenLayers release one')
  assert.equal(await ot.js(prop(olCheck('shared-id'),'checked')),false)
  assert.ok(await ot.js('!!document.querySelector('+JSON.stringify(olCheck('removed'))+')'))
  assert.equal(await ot.js('!!document.querySelector('+JSON.stringify(olCheck('additional'))+')'),false)
  assert.ok((await personal()).some(x=>x.id==='personal'));assert.deepEqual(await release('cesium'),baseline)
  assert.ok(!hits.has('forbidden'));await waitText(ct,csGroup,'Cesium exclusive')
  check('live update and product-local rollback; removed defaults reconciled; user marker and visibility override survive')
  await ot.close();await ct.close();await stop(op);await stop(csp);await stop(c)
  // Data persisted through real process shutdown, not just in a runtime cache.
  await control(cpPort,true);assert.deepEqual((await release('openlayers')).tree,first);assert.deepEqual(await release('cesium'),baseline)
  check('independent published heads survive a SQLite/control process restart')
}
try{
  tiles=await fixture();await startBrowser();if(only[0]!=='--managed-only')await standalone()
  if(!standaloneOnly)await managed()
}finally{
  for(const t of tabs)t.socket.close()
  await Promise.all([...children].map(stop));await Promise.all([...servers].map(closeServer))
  await rm(tmp,{recursive:true,force:true,maxRetries:3})
}
