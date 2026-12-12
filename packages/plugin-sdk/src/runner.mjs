import {spawn} from 'node:child_process';
import {readFileSync,statSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {z,configFromEnv,runPlugin} from './index.mjs';
const MAX=256*1024;
const descriptorSchema=z.strictObject({
 name:z.string().min(1).max(80),version:z.string().min(1).max(128),
 engine:z.enum(['binary','wasm']),entry:z.string().refine(isAbsolute),timeoutMs:z.number().int().min(100).max(30000).default(10000),
 tools:z.array(z.strictObject({name:z.string().regex(/^[A-Za-z0-9_.-]{1,80}$/),description:z.string().min(1).max(512)})).min(1).max(32)
}).refine(d=>new Set(d.tools.map(t=>t.name)).size===d.tools.length);
export function readDescriptor(path){
 const st=statSync(path);if(!st.isFile()||st.size>16384)throw Error('Invalid runner descriptor');
 const descriptor=descriptorSchema.parse(JSON.parse(readFileSync(path,'utf8')));
 const entry=statSync(descriptor.entry);if(!entry.isFile()||entry.size>64*1024*1024)throw Error('Invalid guest executable/module');
 return descriptor;
}
export function createGuestInvoker(descriptor){
 let active=0;
 return async(name,args)=>{
  if(active>=4)return {isError:true,content:[{type:'text',text:'Guest execution busy'}]};
  const input=JSON.stringify({tool:name,arguments:args});
  if(Buffer.byteLength(input)>MAX)return {isError:true,content:[{type:'text',text:'Guest input too large'}]};
  active++;
  try{
   const output=await new Promise((resolve,reject)=>{
    const wasm=descriptor.engine==='wasm';
    const child=spawn(wasm?process.execPath:descriptor.entry,wasm?[fileURLToPath(new URL('wasi-worker.mjs',import.meta.url)),descriptor.entry]:[],{
      shell:false,detached:process.platform!=='win32',env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8'},stdio:['pipe','pipe','ignore']
    });
    let size=0,settled=false;const chunks=[];
    const kill=()=>{try{if(process.platform==='win32')child.kill('SIGKILL');else process.kill(-child.pid,'SIGKILL');}catch{}};
    const done=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);kill();error?reject(error):resolve(value);};
    const timer=setTimeout(()=>done(Error('Guest execution timed out')),descriptor.timeoutMs);
    child.once('error',()=>done(Error('Guest startup failed')));
    child.stdin.on('error',()=>done(Error('Guest input failed')));
    child.stdout.on('data',chunk=>{size+=chunk.length;if(size>MAX)done(Error('Guest output too large'));else chunks.push(chunk);});
    child.once('close',code=>code===0?done(null,Buffer.concat(chunks).toString('utf8')):done(Error('Guest execution failed')));
    child.stdin.end(input);
   });
   const result=JSON.parse(output);
   if(!result||typeof result!=='object'||Array.isArray(result))throw Error('Guest returned invalid JSON');
   // The guest returns business JSON, not arbitrary MCP transport frames.
   return {content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result};
  }catch(error){return {isError:true,content:[{type:'text',text:error instanceof SyntaxError?'Guest returned invalid JSON':error.message}]};}
  finally{active--;}
 };
}
export async function startGuest(path){
 const descriptor=readDescriptor(path),invoke=createGuestInvoker(descriptor);
 return runPlugin({...configFromEnv(),name:descriptor.name,version:descriptor.version,register(server){
  for(const tool of descriptor.tools)server.registerTool(tool.name,{description:tool.description,inputSchema:z.record(z.string(),z.unknown())},args=>invoke(tool.name,args));
 }});
}
if(process.argv[1]===fileURLToPath(import.meta.url))await startGuest(process.argv[2]??'/plugin/runner.json');
