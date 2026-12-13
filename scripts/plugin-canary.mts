// Operator-only, one bounded JSON-lines stream. Never mount this on /mcp.
import {sign} from 'node:crypto';
import {constants} from 'node:fs';
import {open,writeFile} from 'node:fs/promises';
import {canonical,MAX_ENVELOPE} from '@mcp-suite/control-contracts/plugin-release';
import {reviewPair,verifyReview} from '../apps/control-plane/src/releases/canary/review.ts';
import {withSlots} from '../apps/control-plane/src/releases/canary/sandbox.ts';
import {openCanary} from '../apps/control-plane/src/releases/canary/gate.ts';

async function read(path:string,max:number,privateKey=false){
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=await file.stat();
    if(!stat.isFile()||stat.size>max||privateKey&&(stat.mode&0o077))throw Error('invalid_input_file');
    return await file.readFile('utf8');
  }finally{await file.close();}
}
const json=async(path:string,max:number):Promise<unknown>=>JSON.parse(await read(path,max));
const emit=(data:unknown)=>process.stdout.write(JSON.stringify(data)+'\n');

// Bound unfinished lines as bytes arrive, not only after a newline.
async function* readCommands(){
  let pending=Buffer.alloc(0),remaining=1024;
  for await(const part of process.stdin){
    const chunk=Buffer.from(part);
    let start=0;
    while(start<chunk.length){
      const end=chunk.indexOf(10,start);
      const bytes=chunk.subarray(start,end<0?chunk.length:end);
      if(pending.length+bytes.length>2048||!remaining)throw Error('operator_stream_limit');
      pending=Buffer.concat([pending,bytes]);
      if(end<0)break;
      yield pending.toString('utf8');remaining--;
      pending=Buffer.alloc(0);start=end+1;
    }
  }
  if(pending.length)yield pending.toString('utf8');
}

async function main(){
  const [action,...args]=process.argv.slice(2);
  const trusted=process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS??'[]';
  if(action==='sign'&&args.length===4){
    const key=process.env.MCP_CANARY_SIGNING_KEY_FILE;
    if(!key)throw Error('signing_key_required');
    const stable=await json(args[0],MAX_ENVELOPE),candidate=await json(args[1],MAX_ENVELOPE),samples=await json(args[2],32768);
    const pair=reviewPair(stable,candidate,samples,trusted);
    const signature=sign(null,Buffer.from(canonical(pair.statement)),await read(key,8192,true)).toString('base64');
    const plan={stable,candidate,samples,signature};
    verifyReview(plan,trusted);
    await writeFile(args[3],JSON.stringify(plan)+'\n',{flag:'wx',mode:0o600});
    emit({ok:true,reviewed:pair.statement.samples.length});
    return;
  }
  if(action!=='run'||args.length!==1)throw Error('usage_sign_stable_candidate_samples_output_or_run_plan');
  const plan=verifyReview(await json(args[0],2*MAX_ENVELOPE+65536),trusted);
  const socket=process.env.MCP_CONTROL_PLUGIN_DOCKER_HOST??'unix:///var/run/docker.sock';
  const controller=new AbortController(),{signal}=controller;
  const stop=()=>{controller.abort(Error('operator_stream_interrupted'));process.stdin.destroy();};
  process.on('SIGINT',stop);process.on('SIGTERM',stop);process.stdout.on('error',stop);
  const deadline=setTimeout(stop,10*60_000);
  try{
    await withSlots(plan,socket,async slots=>{
      const command=await openCanary(plan,slots);
      signal.throwIfAborted();
      emit(await command({op:'status'}));
      try{
        for await(const line of readCommands()){
          signal.throwIfAborted();
          let request:unknown;
          try{request=JSON.parse(line);}catch{emit({ok:false,error:'invalid_json'});continue;}
          const response=await command(request);
          signal.throwIfAborted();
          emit(response);
        }
      }catch(error){signal.throwIfAborted();throw error;}
    },signal);
    signal.throwIfAborted();
  }finally{clearTimeout(deadline);process.stdin.destroy();}
}

main().catch(error=>{
  // Never print Docker stderr, file contents, upstream responses or arguments.
  const code=error instanceof Error&&/^[a-z][a-z_]{1,79}$/.test(error.message)?error.message:'canary_setup_failed';
  process.stderr.write(JSON.stringify({ok:false,error:code})+'\n');
  process.exitCode=1;
});
