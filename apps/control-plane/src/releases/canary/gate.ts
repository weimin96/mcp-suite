import {randomUUID} from 'node:crypto';
import {toolDiff} from '@mcp-suite/control-contracts/plugin-release';
import {fields,hash,requireVerified,type Review,type Side} from './review.js';
import {checkCredential,connect,type Channel} from './channel.js';
import type {Slot} from './sandbox.js';

type Binding={side:Side;channel:Channel};
type Outcome={ok:boolean;[key:string]:unknown};
const deny=(error:string,side?:Side):Outcome=>({ok:false,error,...(side&&{side})});
const sides=['stable','candidate'] as const;
const counters=()=>({admitted:0,attempted:0,passed:0,failed:0,revoked:0});

/** Single operator stream; no production key space or live session can enter.
 * Allocation is performed exactly once, before a session's MCP handshake. */
export async function openCanary(review:Review,slots:Record<Side,Slot>){
  requireVerified(review);
  const {samples}=review.statement;
  if(slots.stable.spec!==review.stable||slots.candidate.spec!==review.candidate)throw Error('wrong_canary_slots');
  const proof={} as Record<Side,Channel>;
  const ids={stable:new Set<string>(),candidate:new Set<string>()};
  const bind=(side:Side,channel:Channel)=>{
    if(!channel.session)return;
    if(ids[side].has(channel.session))throw Error('duplicate_upstream_session');
    ids[side].add(channel.session);
  };
  // No traffic before BOTH identities, tool contracts and all explicit expected
  // outcomes pass. The baseline is never inferred from an observed response.
  try{
    for(const side of sides){
      await checkCredential(slots[side]);
      const channel=await connect(slots[side],samples);
      bind(side,channel);proof[side]=channel;
    }
    const diff=toolDiff(proof.stable,proof.candidate);
    if(diff.removed.length||diff.incompatible.length)throw Error('incompatible_canary_contracts');
    for(const sample of samples)for(const side of sides)await proof[side].invoke(sample);
  }finally{
    // Slot teardown on bootstrap failure is guaranteed by the outer sandbox.
    for(const side of sides)await proof[side]?.close();
  }

  const stats={stable:counters(),candidate:counters()};
  const live=new Map<string,Binding>();
  const receipt=hash(review.statement);
  let percent=0,credit=0,busy=false;
  let state:'ready'|'rolled_back'|'candidate_failed'|'stable_failed'='ready';
  const status=()=>({state,candidatePercent:percent,activeSessions:live.size,checkedPerSlot:samples.length,
    receipt,stable:review.stable.version,candidate:review.candidate.version,metrics:structuredClone(stats)});
  const stop=(reason:Exclude<typeof state,'ready'>)=>{
    state=reason;percent=0;credit=0;
    // Never reuse or move a failed session. Quarantined containers cannot
    // receive more calls; the outer supervisor destroys them on shutdown.
    for(const [id,entry] of live)if(entry.side==='candidate'||reason==='stable_failed'){
      stats[entry.side].revoked++;
      live.delete(id);
    }
  };
  const failure=(side:Side)=>{
    stats[side].failed++;
    stop(side==='candidate'?'candidate_failed':'stable_failed');
    return deny('slot_failed',side);
  };

  async function handle(input:unknown):Promise<Outcome>{
    if(fields(input,'op')&&input.op==='status')return {ok:true,...status()};
    if(state==='stable_failed')return deny('stable_unavailable');
    if(fields(input,'op')&&input.op==='rollback'){
      if(state==='ready')stop('rolled_back');
      return {ok:true,...status()};
    }
    if(fields(input,'op','candidatePercent')&&input.op==='traffic'){
      const value=input.candidatePercent;
      if(typeof value!=='number'||!Number.isInteger(value)||value<0||value>100)return deny('invalid_percentage');
      if(state!=='ready'&&value!==0)return deny('candidate_quarantined');
      if(percent!==value){percent=value;credit=0;}
      return {ok:true,...status()};
    }
    if(fields(input,'op')&&input.op==='open'){
      if(live.size>=32)return deny('session_limit');
      // Bresenham-style weighting: exactly p candidate sessions in every
      // uninterrupted block of 100 opens, without caller-controlled bucketing.
      credit+=percent;
      const side:Side=credit>=100?'candidate':'stable';
      if(side==='candidate')credit-=100;
      try{
        const channel=await connect(slots[side],samples);
        bind(side,channel);
        const diff=toolDiff(proof[side],channel);
        if(diff.removed.length||diff.changed.length||diff.added.length)throw Error('slot_contract_changed');
        const session=randomUUID();
        live.set(session,{side,channel});stats[side].admitted++;
        return {ok:true,session,side,version:review[side].version};
      }catch{return failure(side);}
    }
    const close=fields(input,'op','session')&&input.op==='close';
    if(!close&&(!fields(input,'op','session','sample')||input.op!=='sample'))return deny('invalid_command');
    if(!input||typeof input!=='object'||!('session' in input)||typeof input.session!=='string')return deny('invalid_session');
    const binding=live.get(input.session);
    if(!binding)return deny('invalid_session');
    const {side,channel}=binding;
    if(close){
      live.delete(input.session);
      try{await channel.close();return {ok:true,side};}catch{return failure(side);}
    }
    const sample=samples.find(item=>'sample' in input&&item.id===input.sample);
    if(!sample)return deny('unreviewed_sample');
    stats[side].attempted++;
    try{
      await channel.invoke(sample);stats[side].passed++;
      return {ok:true,side,version:review[side].version,matched:true};
    }catch{return failure(side);}
  }

  return async(input:unknown):Promise<Outcome>=>{
    if(busy)return deny('operation_in_progress');
    busy=true;
    try{return await handle(input);}finally{busy=false;}
  };
}
