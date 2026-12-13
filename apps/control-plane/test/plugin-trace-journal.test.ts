import assert from 'node:assert/strict';
import {chmod,mkdtemp,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test,type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {GatewayTraces} from '../src/plugin-gateway-trace.js';

async function fixture(t:TestContext){
  const dir=await mkdtemp(join(tmpdir(),'mcp-trace-journal-'));
  const database=join(dir,'fixture.sqlite'),filename=database+'.gateway-traces.sqlite';
  await writeFile(database,'',{mode:0o600});
  const opened:GatewayTraces[]=[];
  const start=async(env:NodeJS.ProcessEnv={})=>{
    const ledger=await GatewayTraces.start(database,env);
    opened.push(ledger);
    return ledger;
  };
  t.after(async()=>{
    await Promise.all(opened.map(ledger=>ledger.close()));
    await rm(dir,{recursive:true,force:true});
  });
  return {database,filename,start};
}
async function drained(ledger:GatewayTraces){
  for(let i=0;i<200;i++){
    const status=ledger.status().storage;
    if('pending' in status&&!status.pending)return status;
    await delay(5);
  }
  throw Error('journal did not acknowledge writes');
}
function record(ledger:GatewayTraces){
  const trace=ledger.open('direct',true);
  trace.method('tools/call');
  trace.plugin('fixture.trace','1.2.3',1);
  trace.dispatched('fixture.trace','sensitive_tool_name');
  trace.begin('upstream','fixture.trace')();
  trace.finish(200);
  return trace.id;
}

test('SQLite journal stays private, bounded and current across restart; invalid records never reach the API',async t=>{
  const f=await fixture(t);
  const ledger=await f.start();
  assert.equal(ledger.status().storage.mode,'sqlite');
  const {capacity,retentionMs}=ledger.status();
  assert.equal(capacity,512);
  assert.equal(retentionMs,900_000);
  const ids:string[]=[];
  for(let i=0;i<capacity+8;i++){
    ids.push(record(ledger));
    if((i+1)%64===0)assert.equal((await drained(ledger)).dropped,0);
  }
  await ledger.close();
  if(process.platform!=='win32')assert.equal((await stat(f.filename)).mode&0o077,0);
  const db=new DatabaseSync(f.filename);
  try{
    const rows=db.prepare('SELECT seq,payload FROM gateway_traces ORDER BY seq').all();
    assert.equal(rows.length,capacity);
    assert.equal(JSON.parse(String(rows[0].payload)).traceId,ids[8]);
    assert.ok(!JSON.stringify(rows).includes('sensitive_tool_name'));
    const stamp=db.prepare('UPDATE gateway_traces SET recorded_at=? WHERE seq=?');
    stamp.run(Date.now()-retentionMs,Number(rows[0].seq));
    stamp.run(Date.now()+retentionMs,Number(rows[1].seq));
    const corrupt=db.prepare('UPDATE gateway_traces SET payload=? WHERE seq=?');
    corrupt.run('{malformed',Number(rows[2].seq));
    const injected=JSON.parse(String(rows[3].payload));
    injected.plugins[0].url='must-never-be-read-back';
    corrupt.run(JSON.stringify(injected),Number(rows[3].seq));
  }finally{db.close();}
  const restarted=await f.start();
  assert.equal(restarted.status().restored,capacity-4);
  assert.equal(restarted.status().skipped,2);
  assert.equal(restarted.recent({pluginId:'fixture.trace',limit:'1'})[0].traceId,ids.at(-1));
  for(const traceId of ids.slice(0,12))assert.deepEqual(restarted.recent({traceId}),[]);
  await restarted.close();
  const check=new DatabaseSync(f.filename,{readOnly:true});
  try{assert.equal(check.prepare('SELECT count(*) AS n FROM gateway_traces').get()?.n,capacity-2);}
  finally{check.close();}
});

test('disk failures and queue saturation remain observable and cannot fail a completed response',async t=>{
  const f=await fixture(t),ledger=await f.start();
  const db=new DatabaseSync(f.filename);
  try{
    db.exec("CREATE TRIGGER refuse_trace BEFORE INSERT ON gateway_traces BEGIN SELECT RAISE(ABORT,'private-storage-error'); END");
    const first=record(ledger);
    assert.equal(ledger.recent({traceId:first}).length,1);
    const failed=await drained(ledger);
    assert.equal(failed.dropped,1);
    assert.equal(failed.degraded,true);
    assert.ok(!JSON.stringify(ledger.status()).includes('private-storage-error'));
    db.exec('DROP TRIGGER refuse_trace');
    // No event-loop turn between offers: at most 64 entries can be pending.
    for(let i=0;i<80;i++)record(ledger);
    const recovered=await drained(ledger);
    assert.equal(recovered.delivered,64);
    assert.equal(recovered.dropped,17);
    assert.equal(recovered.degraded,false);
    assert.equal(ledger.status().retained,81);
    assert.equal(db.prepare('SELECT count(*) AS n FROM gateway_traces').get()?.n,64);
  }finally{db.close();}
});

test('foreign database, a symlink or invalid settings cannot silently repurpose another store',async t=>{
  const f=await fixture(t);
  const memory=await f.start({MCP_CONTROL_TRACE_STORAGE:'memory'});
  assert.equal(memory.status().storage.mode,'memory');
  assert.equal((await f.start({MCP_CONTROL_TRACE_STORAGE:'wrong'})).status().storage.mode,'invalid');
  await assert.rejects(stat(f.filename),{code:'ENOENT'});
  const other=new DatabaseSync(f.filename);
  other.exec('CREATE TABLE keep(id INTEGER);INSERT INTO keep VALUES(1)');
  other.close();
  // Ensure a real foreign file passes the mode guard before the owner check.
  await chmod(f.filename,0o600);
  const offline=await f.start();
  const status=offline.status().storage;
  assert.equal(status.mode,'unavailable');
  assert.ok('reason' in status&&status.reason==='worker_failed');
  record(offline);
  assert.equal((await drained(offline)).dropped,1);
  const check=new DatabaseSync(f.filename,{readOnly:true});
  try{
    assert.equal(check.prepare('SELECT id FROM keep').get()?.id,1);
    assert.equal(check.prepare('PRAGMA application_id').get()?.application_id,0);
    assert.equal(check.prepare("SELECT 1 FROM sqlite_schema WHERE name='gateway_traces'").get(),undefined);
  }finally{check.close();}
  if(process.platform!=='win32'){
    const link=await fixture(t);
    await symlink(f.filename,link.filename);
    const refused=(await link.start()).status().storage;
    assert.equal(refused.mode,'unavailable');
    assert.ok('reason' in refused&&refused.reason==='file_unavailable');
  }
});

test('an elapsed retention window hides records even when the monotonic clock was suspended',t=>{
  const ledger=new GatewayTraces();
  let at=Date.now();
  t.mock.method(Date,'now',()=>at);
  const traceId=record(ledger);
  assert.equal(ledger.recent({traceId}).length,1);
  at+=ledger.status().retentionMs;
  assert.deepEqual(ledger.recent({traceId}),[]);
});
