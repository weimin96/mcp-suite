// Shared by isolated smoke tests only. No inherited application settings,
// external origins, supplied credentials or pre-existing process handles.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

export const token=()=>randomBytes(32).toString('hex');
export const checkOrigin=origin=>{
  if(!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin))throw new Error('fixture only accepts ephemeral loopback endpoints');
  return origin;
};
export async function http(origin,path,credential,body,session,method='POST',headers={}){
  const response=await fetch(checkOrigin(origin)+path,{method,redirect:'error',signal:AbortSignal.timeout(10_000),
    headers:{'content-type':'application/json',accept:'application/json, text/event-stream',authorization:'Bearer '+credential,
      ...(session?{'mcp-session-id':session}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});
  const text=await response.text();
  let data;
  if(text&&response.headers.get('content-type')?.includes('application/json'))data=JSON.parse(text);
  else if(text&&response.headers.get('content-type')?.includes('text/event-stream')){
    const messages=text.split(/\r?\n\r?\n/).map(frame=>frame.split(/\r?\n/).filter(line=>line.startsWith('data:'))
      .map(line=>line.slice(5).trimStart()).join('\n')).filter(Boolean).map(raw=>JSON.parse(raw));
    data=messages.find(entry=>entry.id===body?.id);
  }
  return {status:response.status,data,session:response.headers.get('mcp-session-id'),trace:response.headers.get('x-mcp-trace-id'),etag:response.headers.get('etag')};
}
export async function initialize(origins,key,route='/mcp'){
  const response=await http(origins[0],route,key,{jsonrpc:'2.0',method:'initialize',id:1,params:{
    protocolVersion:'2025-11-25',clientInfo:{name:'suite-isolated',version:'1'},capabilities:{}}});
  assert.equal(response.status,200,'initialize');
  assert.ok(response.session&&response.data?.result,'expected a new initialized session');
  const ready=await http(origins.at(-1),route,key,{jsonrpc:'2.0',method:'notifications/initialized'},response.session);
  assert.equal(ready.status,202);
  return response.session;
}
export async function laboratory(){
  const root=await mkdtemp('/tmp/mcp-matrix-');
  const registry=join(root,'control.sqlite'),socket=join(root,'mcp.sock'),adminKey=token();
  const children=new Set();
  async function launch(entry,env,match){
    const proc=spawn(process.execPath,['apps/control-plane/dist/'+entry+'.js'],{
      env:{PATH:process.env.PATH,...env},stdio:['ignore','pipe','pipe']});
    children.add(proc);
    const closed=once(proc,'close');
    proc.once('close',()=>children.delete(proc));
    let output='';
    proc.stdout.on('data',chunk=>{output=(output+chunk).slice(-1024);});
    // Never print credential-bearing child environments or request bodies.
    proc.stderr.resume();
    for(let n=0;n<150;n++){
      const found=match.exec(output);
      if(found)return {origin:found[1],proc,stop:()=>stop(proc,closed)};
      if(proc.exitCode!==null||proc.signalCode!==null)break;
      await sleep(100);
    }
    throw new Error(entry+' did not start (exit '+proc.exitCode+')');
  }
  async function stop(proc,closed){
    if(!children.has(proc))return;
    proc.kill('SIGTERM');
    const timer=setTimeout(()=>{if(children.has(proc))proc.kill('SIGKILL');},8000);
    try{await closed;}finally{clearTimeout(timer);}
  }
  async function control(extra={}){
    const server=await launch('main',{MCP_CONTROL_HOST:'127.0.0.1',MCP_CONTROL_PORT:'0',MCP_CONTROL_SQLITE_PATH:registry,
      MCP_CONTROL_MCP_SOCKET:socket,MCP_CONTROL_ADMIN_TOKEN:adminKey,...extra},/Control Plane listening at (http:\/\/127\.0\.0\.1:\d+)/);
    const admin=async(path,method='GET',body,expected=200)=>{
      const endpoint='/api/admin/'+path;
      const id=/^plugins\/([^/]+)/.exec(path)?.[1];
      const headers={};
      if(id&&method!=='GET'){
        const latest=await http(server.origin,'/api/admin/plugins/'+id,adminKey,undefined,undefined,'GET');
        assert.equal(latest.status,200);
        assert.ok(latest.etag);
        headers['if-match']=latest.etag;
      }
      const reply=await http(server.origin,endpoint,adminKey,body,undefined,method,headers);
      assert.equal(reply.status,expected,method+' '+path+' status='+reply.status);
      return reply.data;
    };
    const wait=async(id,wanted,ms=25_000)=>{
      const end=Date.now()+ms;
      let state;
      do{
        state=await admin('plugins/'+id);
        if(state.observedState===wanted)return state;
        await sleep(100);
      }while(Date.now()<end);
      throw new Error(id+' expected '+wanted+' got '+state.observedState+': '+String(state.lastError??'').slice(0,100));
    };
    const intent=(id,enabled)=>admin('plugins/'+id+'/desired-state','PUT',{desiredState:enabled?'enabled':'disabled'});
    return {...server,admin,wait,intent};
  }
  const edge=()=>launch('plugin-ingress',{MCP_CONTROL_MCP_SOCKET:socket,MCP_INGRESS_PORT:'0'},/MCP ingress listening at (http:\/\/127\.0\.0\.1:\d+)/);
  const close=async()=>{
    await Promise.all([...children].map(proc=>stop(proc,once(proc,'close'))));
    await rm(root,{recursive:true,force:true});
  };
  return {root,registry,socket,control,edge,launch,close};
}
