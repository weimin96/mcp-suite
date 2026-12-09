// Run from a built OpenLayers checkout: node --import tsx scripts/verify-sqlite-recovery.mjs
import assert from 'node:assert/strict'
import {spawn,execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {existsSync} from 'node:fs'
import {mkdtemp,rm,link,symlink,chmod,writeFile,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createServer} from 'node:net'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as sleep} from 'node:timers/promises'
import {SessionStore} from '../products/openlayers-mcp/apps/runtime/src/session-store.ts'
import {snapshotOpenLayers} from './openlayers-snapshot.mjs'

const cli=fileURLToPath(new URL('../products/openlayers-mcp/apps/runtime/dist/cli.js',import.meta.url))
const snapshotTool=fileURLToPath(new URL('./openlayers-snapshot.mjs',import.meta.url))
assert.ok(existsSync(cli),'Build OpenLayers first')
assert.ok(!existsSync(new URL('../products/openlayers-mcp/.env',import.meta.url)),'Use an isolated checkout without a .env')
const dir=await mkdtemp(join(tmpdir(),'ol-recovery-')),live=join(dir,'source'),image=join(dir,'snapshot'),restored=join(dir,'restored')
const map=name=>({version:1,view:{center:[113,22],zoom:11,rotation:0},layers:[{id:'land',type:'geojson',name,visible:true,style:{},
  data:{type:'FeatureCollection',features:[{type:'Feature',id:7,geometry:{type:'Point',coordinates:[113,22]},properties:{name}}]}}]})
let child,ended,store
try{
  store=new SessionStore(live)
  store.commit('alpha',0,'one',map('old'));store.commit('alpha',1,'two',map('current'))
  store.commit('beta',0,'other',map('other-space'))
  const writer=new DatabaseSync(live)
  try {
    writer.exec("CREATE TABLE extension_fixture(id TEXT PRIMARY KEY) STRICT; INSERT INTO extension_fixture VALUES('committed'); BEGIN IMMEDIATE; INSERT INTO extension_fixture VALUES('uncommitted')")
    // Backup while the normal writer and an independent uncommitted write transaction are both open.
    execFileSync(process.execPath,[snapshotTool,live,image],{stdio:'inherit',timeout:12000})
    writer.exec('ROLLBACK')
  }finally{writer.close()}
  store.commit('alpha',2,'later',map('later than backup'));store.close();store=undefined
  await snapshotOpenLayers(image,restored)
  assert.equal((await stat(restored)).mode&0o077,0)
  for(const s of ['-wal','-shm','-journal'])assert.equal(existsSync(restored+s),false)
  const read=new DatabaseSync(restored,{readOnly:true})
  try{assert.equal(read.prepare('PRAGMA journal_mode').get().journal_mode,'delete')
    assert.deepEqual(read.prepare('SELECT id FROM extension_fixture ORDER BY id').all().map(x=>x.id),['committed'])}finally{read.close()}
  const before=await stat(image)
  await assert.rejects(snapshotOpenLayers(live,image)); assert.equal((await stat(image)).ino,before.ino)
  const no=join(dir,'never-created'),wrong=join(dir,'wrong')
  const alien=new DatabaseSync(wrong);alien.exec('PRAGMA application_id=1296257107;PRAGMA user_version=2');alien.close();await chmod(wrong,0o600)
  await assert.rejects(snapshotOpenLayers(wrong,no));await assert.rejects(snapshotOpenLayers(join(dir,'absent'),no))
  await symlink(live,join(dir,'sym'));await assert.rejects(snapshotOpenLayers(join(dir,'sym'),no))
  await link(live,join(dir,'hard'));await assert.rejects(snapshotOpenLayers(join(dir,'hard'),no));await rm(join(dir,'hard'))
  await chmod(live,0o644);await assert.rejects(snapshotOpenLayers(live,no));await chmod(live,0o600)
  await writeFile(no+'-wal','existing sidecar');await assert.rejects(snapshotOpenLayers(live,no));assert.equal(existsSync(no),false)
  const probe=createServer().listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port
  await new Promise(resolve=>probe.close(resolve));const origin='http://127.0.0.1:'+port
  child=spawn(process.execPath,[cli],{cwd:dir,stdio:['ignore','ignore','inherit'],env:{PATH:process.env.PATH,HOME:dir,
    OPENLAYERS_STATE_PATH:restored,OPENLAYERS_HOST:'127.0.0.1',OPENLAYERS_RUNTIME_PORT:String(port),OPENLAYERS_SERVE_VIEWER:'false'}})
  ended=once(child,'exit')
  let ready=false
  for(const end=Date.now()+10000; Date.now()<end && !ready;await sleep(60)){
    assert.equal(child.exitCode,null)
    try{ready=(await (await fetch(origin+'/health',{signal:AbortSignal.timeout(500)})).json()).name==='openlayers-mcp'}catch{}
  }
  assert.ok(ready,'Restored compiled OpenLayers Runtime must become healthy')
  let req=0
  async function tool(sid,name,args={}){
    const res=await fetch(origin+'/mcp?sessionId='+sid,{method:'POST',headers:{accept:'application/json, text/event-stream','content-type':'application/json','mcp-protocol-version':'2025-11-25'},
      body:JSON.stringify({jsonrpc:'2.0',id:++req,method:'tools/call',params:{name,arguments:args}}),signal:AbortSignal.timeout(4000)})
    assert.equal(res.status,200);const text=await res.text(),rpc=JSON.parse(text.match(/^data:\s*([^\n]+)/m)?.[1]??text)
    assert.equal(rpc.error,undefined);assert.ok(!rpc.result.isError,rpc.result.content?.[0]?.text);return rpc.result.structuredContent
  }
  const readName=async sid=>(await tool(sid,'query_saved_features',{layerId:'land',limit:1})).rows[0].properties.name
  assert.equal(await readName('alpha'),'current');assert.equal(await readName('beta'),'other-space')
  assert.equal((await tool('alpha','get_runtime_status')).revision,2)
  await tool('alpha','undo_map_edit',{expectedRevision:2,operationId:'undo-after-restore'})
  assert.equal(await readName('alpha'),'old');assert.equal(await readName('beta'),'other-space')
  await tool('alpha','redo_map_edit',{expectedRevision:3,operationId:'redo-after-restore'})
  assert.equal(await readName('alpha'),'current')
  console.log('PASS OpenLayers online WAL copy: committed history and extension tables only, isolated spaces, independent file and restored HTTP MCP read/undo/redo; rejected wrong DB, overwrite, sidecars and unsafe files.')
}finally{
  store?.close()
  if(child && child.exitCode===null && child.signalCode===null){child.kill('SIGTERM');const t=setTimeout(()=>child.kill('SIGKILL'),3000);try{await ended}finally{clearTimeout(t)}}
  await rm(dir,{recursive:true,force:true})
}
