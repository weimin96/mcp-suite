import {gunzipSync} from 'node:zlib';
import {createReadStream,readFileSync,statSync} from 'node:fs';

export async function install(dir,args){
 const [gateway]=args;const token=process.env.MCP_CONTROL_ADMIN_TOKEN;
 if(!gateway||!token)throw Error('install <signed-envelope> <control-origin>; set MCP_CONTROL_ADMIN_TOKEN');
 const endpoint=new URL(gateway);
 if(!['http:','https:'].includes(endpoint.protocol)||endpoint.username||endpoint.password||endpoint.pathname!=='/'||endpoint.hash||endpoint.search)throw Error('Invalid control origin');
 if(dir.endsWith('.mcpoffline')){
  const size=statSync(dir).size;
  if(size>2*1024*1024*1024+256*1024+12)throw Error('Offline package exceeds limit');
  const response=await fetch(new URL('/api/admin/plugin-packages/offline',endpoint),{method:'POST',redirect:'error',signal:AbortSignal.timeout(30*60_000),headers:{authorization:'Bearer '+token,'content-type':'application/vnd.mcp-suite.offline','content-length':String(size)},body:createReadStream(dir),duplex:'half'});
  const result=await response.json();if(!response.ok)throw Error(result.error??'Offline install failed');console.log(JSON.stringify(result,null,2));
 }else{
  if(statSync(dir).size>24*1024*1024)throw Error('Package exceeds limit');
  const response=await fetch(new URL('/api/admin/plugin-packages',endpoint),{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({package:JSON.parse((dir.endsWith('.mcpplug')?gunzipSync(readFileSync(dir),{maxOutputLength:Math.ceil(16*1024*1024*4/3)+16384}):readFileSync(dir)).toString('utf8'))})});
  const result=await response.json();if(!response.ok)throw Error(result.error??'Install failed');console.log(JSON.stringify(result,null,2));
 }
}
