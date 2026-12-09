// Disposable compiled Runtime, Chromium, WGS84 session and SQLite. No external services.
import assert from 'node:assert/strict'
import {execFile,spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp,rm,access} from 'node:fs/promises'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setTimeout as sleep} from 'node:timers/promises'
import {promisify} from 'node:util'
const exec=promisify(execFile),cli=fileURLToPath(new URL('../apps/runtime/dist/cli.js',import.meta.url))
await access(cli);await access(new URL('../apps/viewer/dist/index.html',import.meta.url))
assert.equal(await access(new URL('../.env',import.meta.url)).then(()=>true,()=>false),false,'use an isolated checkout, not a configured service')
const tmp=await mkdtemp(join(tmpdir(),'ol-review-e2e-')),host='127.0.0.1',browsers=new Set()
let proc,exited,origin,id=0
async function wait(label,fn){let last;for(const end=Date.now()+15000;Date.now()<end;){try{const v=await fn();if(v)return v}catch(e){last=e}await sleep(80)}throw new Error('Timeout: '+label,{cause:last})}
async function start(){
 const probe=createServer().listen(0,host);await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r))
 origin='http://'+host+':'+port
 proc=spawn(process.execPath,[cli],{cwd:tmp,stdio:['ignore','ignore','inherit'],env:{PATH:process.env.PATH,HOME:tmp,NODE_ENV:'production',OPENLAYERS_HOST:host,OPENLAYERS_RUNTIME_PORT:String(port),OPENLAYERS_VIEWER_ORIGIN:origin,OPENLAYERS_STATE_PATH:join(tmp,'review.sqlite')}});exited=once(proc,'exit')
 await wait('health',async()=>(await (await fetch(origin+'/health')).json()).name==='openlayers-mcp')
}
async function stop(){if(!proc)return;proc.kill('SIGTERM');await exited;proc=undefined}
async function browser(b,...args){
 const {stdout}=await exec('agent-browser',['--session',b,'--allowed-domains',host,'--args','--password-store=basic,--use-mock-keychain',...args],{timeout:20000,env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:tmp}})
 return stdout.trim()
}
async function enter(){const b='ol-review-'+randomUUID().slice(0,10);browsers.add(b);await browser(b,'open',origin+'/?sessionId=reviewer');await browser(b,'wait','#connection-dot.connected');return b}
async function leave(b){if(browsers.delete(b))await browser(b,'close')}
async function tool(name,args={},sid='reviewer'){
 const res=await fetch(origin+'/mcp?sessionId='+sid,{method:'POST',headers:{accept:'application/json, text/event-stream','content-type':'application/json','mcp-protocol-version':'2025-11-25'},body:JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}})})
 const raw=await res.text();assert.equal(res.status,200,raw)
 const packet=JSON.parse(raw.match(/^data:\s*([^\n]+)/m)?.[1]??raw);assert.equal(packet.error,undefined,JSON.stringify(packet.error));return packet.result
}
async function ok(name,args,sid){const r=await tool(name,args,sid);assert.ok(!r.isError,r.content?.[0]?.text);return r.structuredContent}
const rows=async()=>(await ok('export_layer_geojson',{id:'survey'})).features
const revision=async()=>(await ok('get_runtime_status')).revision
const data={type:'FeatureCollection',features:[{type:'Feature',id:7,geometry:{type:'Point',coordinates:[1,2,3,4]},properties:{state:'old'}}]}
try{
 await start();const b=await enter()
 await ok('add_geojson_layer',{id:'survey',name:'Survey',data})
 await browser(b,'click','#review-open');await browser(b,'click','#review-new')
 await browser(b,'fill','#review-name','Review survey');await browser(b,'fill','#review-layer','survey')
 await browser(b,'fill','#review-json',JSON.stringify([{op:'patch',featureId:7,set:{state:'new'}}]))
 await browser(b,'click','#review-form [type=submit]');await browser(b,'wait','#review-actions [data-action="submit"]')
 assert.ok((await browser(b,'get','text','#review-label')).includes('草稿'));assert.equal((await rows())[0].properties.state,'old')
 const doc=(await ok('list_edit_reviews')).items[0];assert.equal(doc.title,'Review survey')
 await browser(b,'click','#review-diff summary');assert.ok((await browser(b,'get','text','#review-diff')).includes('"state": "old"'))
 await browser(b,'click','#review-actions [data-action="submit"]');await browser(b,'wait','#review-actions [data-action="approve"]')
 const other=await enter();await browser(other,'click','#review-open');await browser(other,'wait','#review-actions [data-action="approve"]')
 await browser(other,'click','#review-actions [data-action="approve"]')
 await wait('durable approval',async()=>(await rows())[0].properties.state==='new')
 const current=()=>ok('get_edit_review',{reviewId:doc.id})
 const approved=await current();assert.equal(approved.status,'approved');assert.equal(approved.audit.length,3)
 assert.equal(approved.audit.at(-1).via,'viewer')
 assert.equal((await tool('get_edit_review',{reviewId:doc.id},'other')).isError,true)
 assert.deepEqual(await ok('list_edit_reviews',{},'other'),{items:[],nextOffset:null})
 await leave(b);await leave(other);await stop();await start()
 assert.equal((await current()).status,'approved');const head=await revision()
 const receipt=await ok('transition_edit_review',{reviewId:doc.id,expectedVersion:2,action:'approve'})
 assert.equal(receipt.replayed,true);assert.equal(await revision(),head)
 const reopened=await enter();await browser(reopened,'click','#review-open');await browser(reopened,'wait','#review-actions [data-action="revert"]')
 await browser(reopened,'click','#review-actions [data-action="revert"]')
 await wait('head-only revert',async()=>(await rows())[0].properties.state==='old');assert.equal((await current()).status,'reverted')
 const make=async title=>ok('create_edit_review',{requestId:randomUUID(),title,layerId:'survey',expectedRevision:await revision(),changes:[{op:'patch',featureId:7,set:{state:title}}]})
 const d=await make('Concurrent');await ok('transition_edit_review',{reviewId:d.id,expectedVersion:1,action:'submit'})
 const choice=await Promise.all(['approve','reject'].map(action=>tool('transition_edit_review',{reviewId:d.id,expectedVersion:2,action})))
 assert.equal(choice.filter(r=>r.isError).length,1);const state=await ok('get_edit_review',{reviewId:d.id})
 assert.ok(['approved','rejected'].includes(state.status));assert.equal((await rows())[0].properties.state,state.status==='approved'?'Concurrent':'old')
 await leave(reopened)
 console.log('PASS: real Chromium draft/diff/submit, replacement Viewer approval, SQLite restart and idempotent receipt, revert, isolated sessions, competing MCP approve/reject.')
}finally{try{for(const b of [...browsers])await leave(b)}finally{try{await stop()}finally{await rm(tmp,{recursive:true,force:true})}}}
