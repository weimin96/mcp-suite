import {spawn} from 'node:child_process'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {rmSync} from 'node:fs'
const origin=process.env.CESIUM_RUNTIME_ORIGIN
const port=await new Promise((resolve,reject)=>{const s=createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p))})})
const session='identify-cluster-browser-'+process.pid
const userDir=join(tmpdir(),'cesium-cluster-chrome-'+process.pid)
const chrome=spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',[
'--headless=new','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-extensions','--enable-unsafe-swiftshader','--window-size=1280,800',`--remote-debugging-port=${port}`,`--user-data-dir=${userDir}`,'about:blank'],{stdio:['ignore','ignore','pipe']})
let logs='';chrome.stderr.on('data',c=>{logs=(logs+c).slice(-4000)})
let ws
try{
  let tabs
  for(let i=0;i<100;i++){try{const response=await fetch(`http://127.0.0.1:${port}/json`);if(response.ok){tabs=await response.json();break}}catch{};if(chrome.exitCode!==null)throw Error('Chrome exited: '+logs);await sleep(150)}
  if(!tabs)throw Error('Chrome did not start: '+logs)
  ws=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl)
  await new Promise((res,rej)=>{ws.addEventListener('open',res,{once:true});ws.addEventListener('error',rej,{once:true})})
  let nextId=0;const pending=new Map()
  ws.addEventListener('message',ev=>{const m=JSON.parse(ev.data);if(!m.id)return;const job=pending.get(m.id);if(!job)return;pending.delete(m.id);m.error?job.reject(new Error(JSON.stringify(m.error))):job.resolve(m.result)})
  const cdp=(method,params={})=>new Promise((resolve,reject)=>{const id=++nextId;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}))})
  const evalJs=async expression=>{const r=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value}
  const wait=async(label,fn,timeout=18000)=>{const until=Date.now()+timeout;let last;while(Date.now()<until){try{last=await fn();if(last)return last}catch(e){last=String(e)}await sleep(250)}throw Error('Timeout '+label+' '+JSON.stringify(last)+' '+logs)}
  const invoke=async(action,params)=>{const response=await fetch(origin+'/api/relay',{method:'POST',headers:{'Content-Type':'application/json','X-Cesium-Session-Id':session},body:JSON.stringify({action,params,sessionId:session})});const json=await response.json();if(!response.ok||!json.ok||json.result?.success===false)throw Error('invoke '+action+' '+JSON.stringify(json));return json.result}
  await cdp('Page.enable');await cdp('Runtime.enable');await cdp('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false})
  await cdp('Page.navigate',{url:origin+'/?session='+session})
  await wait('Viewer loaded',()=>evalJs('Boolean(window.Cesium&&document.querySelector(".cesium-widget canvas")&&document.querySelector("#boot")?.style.display==="none")'),45000)
  await wait('ready',async()=>{const r=await fetch(origin+'/api/status');const data=await r.json();return data.readiness?.[session]==='ready'})
  const location=[114.0579,22.5431]
  const features=[
    {type:'Feature',properties:{'项目名称':'测试项目甲','等级':'A','状态':'在建',
      ...Object.fromEntries(Array.from({length:30},(_,i)=>['扩展字段'+String(i+1).padStart(2,'0'),'属性值'+i]))},
      geometry:{type:'Point',coordinates:location}},
    {type:'Feature',properties:{'项目名称':'测试项目乙','等级':'B','状态':'已交付'},geometry:{type:'Point',coordinates:location}},
    {type:'Feature',properties:{'项目名称':'测试项目丙','等级':'A','状态':'暂停'},geometry:{type:'Point',coordinates:location}},
  ]
  await invoke('addGeoJsonLayer',{id:'identify-cluster-e2e-layer',name:'聚合识别验收',
    data:{type:'FeatureCollection',features},
    style:{color:'#ef4444',pointSize:16,category:{field:'等级',colors:['#0ea5e9','#f97316']}},
    cluster:{enabled:true,pixelRange:80,minimumClusterSize:2},autoFlyTo:false})
  await invoke('flyTo',{longitude:location[0],latitude:location[1],height:9000,pitch:-90,duration:0})
  await sleep(1400)
  await evalJs('document.querySelector("[data-quick=identify-note]").click();true')
  const status=()=>evalJs('({pressed:document.querySelector("[data-quick=identify-note]").getAttribute("aria-pressed"),active:document.querySelector("[data-quick=identify-note]").classList.contains("active"),popup:document.querySelector("#identifyClusterPicker").classList.contains("show"),groupCount:document.querySelectorAll("#identifyClusterGroups .identify-cluster-group-label").length,groups:Array.from(document.querySelectorAll("#identifyClusterGroups .identify-cluster-group-label")).map(x=>x.textContent),name:document.querySelector("#annotationContext").textContent,visible:document.querySelector("#annotationBar").classList.contains("show"),rows:document.querySelectorAll("#annotationFeatureDetails .annotation-feature-row").length,details:document.querySelector("#annotationFeatureDetails").textContent})')
  const rect=await evalJs('document.querySelector(".cesium-widget canvas").getBoundingClientRect().toJSON()')
  const x=Math.round(rect.x+rect.width/2),y=Math.round(rect.y+rect.height/2)
  const click=async()=>{await cdp('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',clickCount:1});await cdp('Input.dispatchMouseEvent',{type:'mouseReleased',x,y,button:'left',clickCount:1})}
  await click()
  const grouped=await wait('actual clustered point picks all three members', async()=>{const s=await status();return s.popup&&s.groupCount===2?s:null},20000)
  if(!grouped.active||grouped.pressed!=='true'||!grouped.groups.some(x=>x.includes('A · 2 个'))||!grouped.groups.some(x=>x.includes('B · 1 个'))){
    throw Error('Cluster groups mismatch: '+JSON.stringify(grouped))
  }
  await evalJs('document.querySelector("#identifyClusterSearch").value="测试项目甲";document.querySelector("#identifyClusterSearch").dispatchEvent(new Event("input",{bubbles:true}));true')
  const labels=await evalJs('Array.from(document.querySelectorAll("[data-identify-index]")).map(x=>x.textContent)')
  if(labels.length!==1||!labels[0].includes('测试项目甲'))throw Error('Name search mismatch: '+JSON.stringify(labels))
  await evalJs('document.querySelector("[data-identify-index]").click();true')
  const first=await wait('full project details not limited to first 12 properties',async()=>{const s=await status();return s.visible&&s.name.includes('测试项目甲')&&s.details.includes('扩展字段30')?s:null},16000)
  if(first.rows<33||!first.details.includes('几何类型')||!first.details.includes('扩展字段30')||first.popup){
    throw Error('Full property inspection mismatch: '+JSON.stringify(first))
  }
  await click()
  await wait('reopen cluster',async()=>{const s=await status();return s.popup?s:null},9000)
  await evalJs('document.querySelector("#identifyClusterSearch").value="测试项目乙";document.querySelector("#identifyClusterSearch").dispatchEvent(new Event("input",{bubbles:true}));document.querySelector("[data-identify-index]").click();true')
  const second=await wait('select another member from same cluster',async()=>{const s=await status();return s.visible&&s.name.includes('测试项目乙')?s:null},14000)
  if(!second.details.includes('已交付')||!second.details.includes('B')||!second.active)throw Error('Second cluster item mismatch: '+JSON.stringify(second))
  await evalJs('document.querySelector("[data-quick=identify-note]").click();true')
  if((await status()).active)throw Error('Identify mode did not exit after clicking again')
  // Ordinary overlapping points do not form a Cesium EntityCluster; they
  // must still open the same picker through real scene.drillPick().
  const overlap=[114.16,22.65]
  await invoke('addGeoJsonLayer',{
    id:'identify-overlap-e2e-layer',name:'屏幕重叠要素验收',
    data:{type:'FeatureCollection',features:[
      {type:'Feature',properties:{'项目名称':'重叠项目甲','等级':'C'},geometry:{type:'Point',coordinates:overlap}},
      {type:'Feature',properties:{'项目名称':'重叠项目乙','等级':'D'},geometry:{type:'Point',coordinates:overlap}},
    ]},style:{pointSize:22,category:{field:'等级',colors:['#0ea5e9','#fb923c']}},autoFlyTo:false,
  })
  await invoke('flyTo',{longitude:overlap[0],latitude:overlap[1],height:9000,pitch:-90,duration:0})
  await evalJs('document.querySelector("#annotationCancel").click();document.querySelector("[data-quick=identify-note]").click();true')
  await sleep(1000)
  await click()
  const overlapResult=await wait('unclustered overlapping points opened a multi-picker',async()=>{
    const s=await status();return s.popup&&s.groups.join(' ').includes('C')&&s.groups.join(' ').includes('D')?s:null
  },18000)
  if(overlapResult.groupCount!==2)throw Error('Overlapping point groups mismatch: '+JSON.stringify(overlapResult))
  await evalJs('document.querySelector("#identifyClusterSearch").value="重叠项目乙";document.querySelector("#identifyClusterSearch").dispatchEvent(new Event("input",{bubbles:true}));document.querySelector("[data-identify-index]").click();true')
  const overlapDetails=await wait('overlapped entity selection yields its own properties',async()=>{
    const s=await status();return s.visible&&s.name.includes('重叠项目乙')?s:null
  },15000)
  if(!overlapDetails.details.includes('D'))throw Error('Overlapped entity attributes wrong: '+JSON.stringify(overlapDetails))
  console.log('[cluster] PASS real Chrome WebGL: clustered + unclustered overlap, category/color grouping, search, 30+ properties, continuous identify')
}catch(e){console.error('[identify] FAILED '+(e?.stack||e));process.exitCode=1}
finally{try{ws?.close()}catch{};chrome.kill('SIGTERM');await sleep(700);try{rmSync(userDir,{recursive:true,force:true})}catch{}}
