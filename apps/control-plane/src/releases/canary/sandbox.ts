import {randomBytes} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runDocker} from '../../plugin-docker.js';
import {requireVerified,type Review,type ReviewedSlot,type Side} from './review.js';

export type Exchange={body?:unknown;session?:string;protocol?:string;probe?:'anonymous'|'invalid'};
export interface Slot {
  readonly spec:ReviewedSlot;
  exchange(input:Exchange):Promise<Response>;
  check():Promise<void>;
}

const label='io.mcp-suite.readonly-canary';
const root='/mcp-canary-fixture';
const hex=/^[a-f0-9]{64}$/;
const bytes=64*1024;

// The MCP server has no network except its own private loopback. The fixed
// relay receives a bounded request on stdin; neither secrets nor arguments
// enter process argv. It never follows redirects or retries a business call.
const relay=[
  "import {randomBytes} from 'node:crypto';",
  "let raw='';for await(const b of process.stdin)raw+=b;",
  "const {port,path,body,session,protocol,probe}=JSON.parse(raw);",
  "const headers={'content-type':'application/json',accept:'application/json, text/event-stream'};",
  "if(probe!=='anonymous')headers.authorization='Bearer '+(probe==='invalid'?randomBytes(32).toString('base64url'):process.env.MCP_UPSTREAM_TOKEN);",
  "if(session)headers['mcp-session-id']=session;",
  "if(protocol)headers['mcp-protocol-version']=protocol;",
  "const once=()=>fetch('http://127.0.0.1:'+port+path,{method:body?'POST':'DELETE',headers,redirect:'error',",
  "body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(3500)});",
  "let response;for(let n=0;;n++){try{response=await once();break;}catch(e){",
  "if(probe!=='anonymous'||n>=15||e.cause?.code!=='ECONNREFUSED')throw e;await new Promise(r=>setTimeout(r,100));}}",
  "const parts=[];let length=0;if(response.body)for await(const part of response.body){",
  "if((length+=part.byteLength)>65536)throw Error('limit');parts.push(part);}",
  "console.log(JSON.stringify({status:response.status,body:Buffer.concat(parts).toString('base64'),",
  "type:response.headers.get('content-type'),session:response.headers.get('mcp-session-id')}));",
].join('\n');

const fields=['.Id','.Image','.Config.User','.HostConfig.NetworkMode','.HostConfig.ReadonlyRootfs','.HostConfig.Privileged',
  '.HostConfig.CapDrop','.HostConfig.SecurityOpt','.Mounts','.State.StartedAt','.State.Running','.HostConfig.PortBindings',
  '.HostConfig.LogConfig.Type','.HostConfig.Memory','.HostConfig.PidsLimit','.HostConfig.NanoCpus'];
const proof=fields.map(field=>'{{json '+field+'}}').join('\n')+'\n{{index .Config.Labels "'+label+'"}}';

export function inspectSlot(output:string,lease:string,id:string,image:string,running:boolean){
  const lines=output.split('\n');
  if(lines.length!==fields.length+1||lines.pop()!==lease)throw Error('slot_ownership_mismatch');
  const [actual,img,user,network,readonly,privileged,drop,security,mounts,start,active,ports,log,memory,pids,cpu]=
    lines.map(line=>JSON.parse(line));
  const volume=mounts?.[0];
  if(actual!==id||img!==image||network!=='none'||readonly!==true||privileged!==false||user!=='1000:1000'||
     !Array.isArray(drop)||!drop.includes('ALL')||!Array.isArray(security)||!security.includes('no-new-privileges=true')||
     !Array.isArray(mounts)||mounts.length!==1||volume?.Type!=='volume'||volume.Driver!=='local'||!hex.test(volume.Name)||
     volume.RW!==false||volume.Destination!==root||Object.keys(ports??{}).length||log!=='none'||
     memory!==192*1024*1024||pids!==64||cpu!==500_000_000||active!==running||typeof start!=='string')
    throw Error('unverified_slot_isolation');
  return {volume:volume.Name as string,start};
}

async function imageId(cmd:typeof runDocker,spec:ReviewedSlot){
  const data=await cmd(['image','inspect','--format','{{.Id}}\n{{json (index .Config "Volumes")}}',spec.image]);
  const [image,volumes]=data.split('\n');
  if(!/^sha256:[a-f0-9]{64}$/.test(image)||Object.keys(JSON.parse(volumes)??{}).length)
    throw Error('unexpected_image_or_volumes');
  return image;
}

async function create(cmd:typeof runDocker,lease:string,side:Side,spec:ReviewedSlot,image:string,token:string){
  // Engine 20.10 rejects read-only anonymous volumes. Give each slot a
  // random, lease-labelled local volume, and verify ownership before use.
  const name=randomBytes(32).toString('hex');
  const created=await cmd(['volume','create','--driver','local','--label',label+'='+lease,name]);
  const owner=await cmd(['volume','inspect','--format','{{.Driver}} {{index .Labels "'+label+'"}} {{if .Options}}1{{else}}0{{end}}',name]);
  if(created!==name||owner!=='local '+lease+' 0')throw Error('unexpected_canary_volume');
  const id=await cmd(['create','--pull=never','--rm','--name','mcp-canary-'+lease+'-'+side,'--label',label+'='+lease,
    '--network','none','--read-only','--user','1000:1000','--cap-drop','ALL','--security-opt','no-new-privileges=true',
    '--ipc','none','--no-healthcheck','--log-driver','none','--memory','192m','--pids-limit','64','--cpus','0.5',
    '--mount','type=volume,source='+name+',destination='+root+',readonly','--env-file','/dev/stdin',image],
    'PLUGIN_HOST=127.0.0.1\nPLUGIN_PORT='+spec.port+'\nMCP_UPSTREAM_TOKEN='+token+'\n',15000);
  if(!hex.test(id))throw Error('invalid_canary_container');
  const inspect=async(started:boolean)=>inspectSlot(await cmd(['container','inspect','--format',proof,id]),lease,id,image,started);
  const {volume}=await inspect(false);
  if(volume!==name)throw Error('unexpected_canary_volume');
  await cmd(['start',id],undefined,15000);
  const first=await inspect(true);
  if(first.volume!==volume)throw Error('replaced_slot_volume');
  const slot:Slot={
    spec,
    async check(){
      const current=await inspect(true);
      if(current.volume!==volume||current.start!==first.start)throw Error('replaced_slot_generation');
    },
    async exchange(input){
      const packet=JSON.stringify({...input,path:spec.path,port:spec.port});
      if(Buffer.byteLength(packet)>bytes)throw Error('canary_request_too_large');
      const result=await cmd(['exec','-i',id,'node','--input-type=module','-e',relay],packet,8000);
      const {status,type,session,body}=JSON.parse(result);
      if(typeof body!=='string'||!Number.isInteger(status)||status<200||status>=600)throw Error('invalid_slot_response');
      const data=Buffer.from(body,'base64');
      if(data.length>bytes)throw Error('canary_response_too_large');
      return new Response(data.length?data:null,{status,headers:{...(type&&{'content-type':type}),...(session&&{'mcp-session-id':session})}});
    },
  };
  return {volume,slot};
}

/** This is an offline operator action, not an extension of the live Runner.
 * No access to the control DB, host paths, mounts or the product network. */
export async function withSlots<T>(plan:Review,socket:string,run:(slots:Record<Side,Slot>)=>Promise<T>,signal?:AbortSignal){
  requireVerified(plan);
  if(!/^unix:\/\/\/[^\s?#]+$/.test(socket))throw Error('local_unix_socket_required');
  const cfg=await mkdtemp(join(tmpdir(),'canary-docker-'));
  const docker:typeof runDocker=async(args,input,timeout)=>{
    try{return await runDocker(['--config',cfg,'--host',socket,...args],input,timeout);}
    catch{throw Error('docker_'+args[0]+(args[0]==='container'?'_'+args[1]:'')+'_failed');}
  };
  // Cancel admission and new exchanges, never the supervisor's teardown.
  const cmd:typeof runDocker=async(args,input,timeout)=>{
    signal?.throwIfAborted();
    return docker(args,input,timeout);
  };
  const lease=randomBytes(16).toString('hex');
  try{
    const stableImage=await imageId(cmd,plan.stable),candidateImage=await imageId(cmd,plan.candidate);
    if(stableImage===candidateImage)throw Error('identical_image_ids');
    const a=randomBytes(32).toString('base64url'),b=randomBytes(32).toString('base64url');
    if(a===b)throw Error('duplicate_slot_credentials');
    const stable=await create(cmd,lease,'stable',plan.stable,stableImage,a);
    const candidate=await create(cmd,lease,'candidate',plan.candidate,candidateImage,b);
    if(stable.volume===candidate.volume)throw Error('shared_slot_volume');
    return await run({stable:stable.slot,candidate:candidate.slot});
  }finally{
    try{
      const ids=async()=>(await docker(['container','ls','-aq','--no-trunc','--filter','label='+label+'='+lease])).split('\n').filter(Boolean);
      const owned=await ids();
      if(owned.length>2||!owned.every(id=>hex.test(id)))throw Error('unexpected_canary_ownership');
      if(owned.length)await docker(['rm','-f','-v',...owned],undefined,15000);
      if((await ids()).length)throw Error('canary_cleanup_incomplete');
      const volumes=async()=>(await docker(['volume','ls','-q','--filter','label='+label+'='+lease])).split('\n').filter(Boolean);
      const names=await volumes();
      if(names.length>2||!names.every(name=>hex.test(name)))throw Error('unexpected_canary_ownership');
      if(names.length)await docker(['volume','rm',...names],undefined,15000);
      if((await volumes()).length)throw Error('canary_cleanup_incomplete');
    }finally{await rm(cfg,{recursive:true,force:true});}
  }
}
