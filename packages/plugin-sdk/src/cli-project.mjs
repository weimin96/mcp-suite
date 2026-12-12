import {execFileSync} from 'node:child_process';
import {mkdirSync,readFileSync,writeFileSync,renameSync,statSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {validatePluginManifest} from '../dist/plugin-manifest.js';

const sdkDirectory=fileURLToPath(new URL('../',import.meta.url));
const run=(bin,argv,cwd)=>execFileSync(bin,argv,{cwd,stdio:'inherit',timeout:300000});
const output=(bin,argv,cwd)=>execFileSync(bin,argv,{cwd,encoding:'utf8',timeout:300000}).trim();
const write=(path,value)=>writeFileSync(path,JSON.stringify(value,null,2)+'\n',{flag:'wx'});
const template=`import {configFromEnv,runPlugin,z,registerAppTool,registerAppResource,RESOURCE_MIME_TYPE} from '@mcp-suite/plugin-sdk';
const uri='ui://example/echo.html';
const html=\`<!doctype html><html><meta charset="utf-8"><style>body{font:14px system-ui;padding:12px}</style><p id="result"></p><input id="value" aria-label="Text"><button id="echo">Echo</button><script>
let seq=0;const pending=new Map();
const rpc=(method,params)=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});parent.postMessage({jsonrpc:'2.0',id,method,params},'*')});
addEventListener('message',e=>{if(e.source!==parent||e.data?.jsonrpc!=='2.0')return;const m=e.data;if(m.id&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(m.error):p.resolve(m.result)}else if(m.method==='ui/notifications/tool-result'){document.getElementById('result').textContent=JSON.stringify(m.params.structuredContent??m.params.content)}});
rpc('ui/initialize',{appInfo:{name:'Echo',version:'0.1.0'},appCapabilities:{},protocolVersion:'2026-01-26'}).then(()=>parent.postMessage({jsonrpc:'2.0',method:'ui/notifications/initialized'},'*')).catch(()=>{document.getElementById('result').textContent='Host unavailable'});
document.getElementById('echo').onclick=async()=>{try{const result=await rpc('tools/call',{name:'echo',arguments:{text:document.getElementById('value').value}});document.getElementById('result').textContent=JSON.stringify(result.structuredContent??result.content)}catch{document.getElementById('result').textContent='Call failed'}};
</script></html>\`;
await runPlugin({...configFromEnv(),name:'example-plugin',version:'0.1.0',register(server){
 registerAppResource(server,'Echo UI',uri,{mimeType:RESOURCE_MIME_TYPE},async()=>({contents:[{uri,mimeType:RESOURCE_MIME_TYPE,text:html}]}));
 registerAppTool(server,'echo',{description:'Echo text',inputSchema:z.object({text:z.string().max(2048)}),_meta:{ui:{resourceUri:uri}}},async({text})=>({content:[{type:'text',text}],structuredContent:{text}}));
}});
`;
const goSource=`package main
import("encoding/json";"os")
func main(){var request struct{Tool string \`json:"tool"\`; Arguments map[string]any \`json:"arguments"\`};if json.NewDecoder(os.Stdin).Decode(&request)!=nil {os.Exit(1)};if request.Tool!="echo" {os.Exit(2)};json.NewEncoder(os.Stdout).Encode(map[string]any{"echo":request.Arguments})}
`;
export function createProject(dir,args){
 if(args.length<1||args.length>2)throw Error('create <directory> <plugin-id> [js|binary|wasm]');
 const [id,engine='js']=args;if(!['js','binary','wasm'].includes(engine))throw Error('engine must be js, binary or wasm');
 const manifest=validatePluginManifest({schemaVersion:1,id,version:'0.1.0',name:id,capabilities:['mcp'],runtime:{kind:'container',image:'mcp-suite/'+id+':0.1.0',port:8080,healthPath:'/health',...(engine==='js'?{}:{engine})},config:[{key:'MCP_UPSTREAM_TOKEN',type:'secret',required:true}],permissions:{network:'private'},resources:{cpuMillis:1000,memoryMiB:256}});
 mkdirSync(dir);
 try{
  mkdirSync(join(dir,'package'));
  write(join(dir,'package','plugin-manifest.json'),manifest);
  write(join(dir,'package.json'),{name:id,version:'0.1.0',private:true,type:'module',dependencies:{'@mcp-suite/plugin-sdk':'file:./sdk.tgz'},scripts:{dev:engine==='js'?'node app.mjs':'node launch.mjs'}});
  // Re-pack this installed artifact only; never run source-workspace prepack hooks.
  // The scaffold can now build offline from sdk.tgz without a local Suite checkout.
  const packed=JSON.parse(output('npm',['pack','--ignore-scripts','--workspaces=false','--pack-destination',dir,'--json',sdkDirectory],dir));
  renameSync(join(dir,packed[0].filename),join(dir,'sdk.tgz'));
  writeFileSync(join(dir,'.dockerignore'),'node_modules\npackage/\n*.key\n*.pem\n*.json.tmp\n.git\n.env*\n');
  const common='FROM node:24-bookworm-slim\nWORKDIR /plugin\nCOPY package.json sdk.tgz ./\nRUN npm install --omit=dev --no-audit --no-fund\nENV PLUGIN_HOST=0.0.0.0 PLUGIN_PORT=8080\n';
  if(engine==='js'){
   writeFileSync(join(dir,'app.mjs'),template.replace('example-plugin',id));
   writeFileSync(join(dir,'Dockerfile'),common+'COPY app.mjs ./\nUSER node\nCMD ["node","app.mjs"]\n');
  }else{
   const entry=engine==='wasm'?'guest.wasm':'guest';
   writeFileSync(join(dir,'main.go'),goSource);
   write(join(dir,'runner.json'),{name:id,version:'0.1.0',engine,entry:'/plugin/'+entry,timeoutMs:10000,tools:[{name:'echo',description:'Echo JSON arguments'}]});
   writeFileSync(join(dir,'launch.mjs'),"import {startGuest} from '@mcp-suite/plugin-sdk/runner';\nawait startGuest(new URL('runner.json',import.meta.url).pathname);\n");
   writeFileSync(join(dir,'Dockerfile'),common+'COPY runner.json '+entry+' ./\nCOPY launch.mjs ./\nUSER node\nCMD ["node","launch.mjs"]\n');
  }
  console.log('Initialized '+id+' ('+engine+') at '+dir);
 }catch(error){rmSync(dir,{recursive:true,force:true});throw error;}
}

export function buildProject(dir,manifest,check){
 if(manifest.runtime.kind!=='container')throw Error('Only container plugin builds are supported');
 if(check){
  if(!statSync(join(dir,'Dockerfile')).isFile())throw Error('Missing Dockerfile');
  if(manifest.runtime.engine){
   const descriptor=JSON.parse(readFileSync(join(dir,'runner.json'),'utf8'));
   if(descriptor.engine!==manifest.runtime.engine||descriptor.name!==manifest.id)throw Error('Runner descriptor does not match manifest');
   if(!statSync(join(dir,'main.go')).isFile())throw Error('Missing main.go');
  }
  run(process.execPath,['--check',manifest.runtime.engine?'launch.mjs':'app.mjs'],dir);
  console.log(JSON.stringify({id:manifest.id,checked:true,imageBuilt:false}));
  return;
 }
 if(manifest.runtime.engine){
  const target=manifest.runtime.engine==='wasm'?'guest.wasm':'guest';
  const env={...process.env,GOOS:manifest.runtime.engine==='wasm'?'wasip1':'linux',GOARCH:manifest.runtime.engine==='wasm'?'wasm':output('docker',['version','--format','{{.Server.Arch}}']).replace('x86_64','amd64').replace('aarch64','arm64'),CGO_ENABLED:'0',GO111MODULE:'off'};
  execFileSync('go',['build','-trimpath','-o',target,'main.go'],{cwd:dir,env,stdio:'inherit',timeout:300000});
 }
 const image=manifest.runtime.image.split('@')[0];
 run('docker',['build','-t',image,dir]);
 const digests=JSON.parse(output('docker',['image','inspect','--format','{{json .RepoDigests}}',image]));
 const repo=image.replace(/:[^/:]+$/,'');
 const pinned=digests?.find(v=>v.startsWith(repo+'@')||v.startsWith('docker.io/'+repo+'@'));
 if(!pinned)throw Error('Image lacks repository digest; publish it to the trusted registry and pin the digest before signing');
 const path=join(dir,'package','plugin-manifest.json');
 const normalized=validatePluginManifest({...manifest,runtime:{...manifest.runtime,image:pinned}});
 const tmp=path+'.tmp';write(tmp,normalized);renameSync(tmp,path);console.log(pinned);
}
