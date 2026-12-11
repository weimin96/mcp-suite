import type {TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

export const rootFor=(t:TestContext)=>{
  const root=mkdtempSync(join(tmpdir(),'modra-control-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));return root;
};

export async function api(t:TestContext,environment:Record<string,string>){
  const root=rootFor(t);
  // Deliberately whitelist the environment: never inherit real credentials, production URLs or storage.
  const child=spawn(process.execPath,['--import','tsx','src/index.ts'],{
    cwd:fileURLToPath(new URL('../',import.meta.url)),
    env:{PATH:process.env.PATH,HOST:'127.0.0.1',PORT:'0',MODRA_WORKERS:'1',
      MODRA_KERNEL_BIN:process.env.MODRA_KERNEL_BIN,MODRA_PROJECT_ROOT:join(root,'projects'),
      MODRA_API_KEYS_FILE:join(root,'keys.json'),...environment},
    stdio:['ignore','pipe','pipe']});
  const exited=once(child,'exit');
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){child.kill();await exited;}});
  child.stderr.resume();
  const lines=createInterface({input:child.stdout});
  let base='';
  for await(const line of lines){
    const match=/listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(line);
    if(match){base=match[1];break;}
  }
  assert.ok(base,'test service did not start');
  return (path:string,method='GET',credential?:string,body?:unknown,extra:Record<string,string>={})=>{
    const binary=body instanceof Uint8Array||body instanceof ArrayBuffer;
    return fetch(base+path,{method,redirect:'manual',headers:{
      ...(body!==undefined?{'content-type':binary?'application/octet-stream':'application/json'}:{}),
      ...(credential?{authorization:'Bearer '+credential}:{}),...extra},
      body:body===undefined?undefined:binary?body as BodyInit:JSON.stringify(body),
      signal:AbortSignal.timeout(8000)});
  };
}
