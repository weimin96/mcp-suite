import {createPublicKey,verify} from 'node:crypto';
import {canonical,digest,isMcpToolName,parsePluginReleasePackage} from '@mcp-suite/control-contracts/plugin-release';
import {PLUGIN_UPSTREAM_TOKEN_KEY} from '@mcp-suite/control-contracts/plugin-manifest';

export type Side='stable'|'candidate';
export type Sample=Readonly<{id:string;tool:string;readOnly:true;arguments:Readonly<Record<string,string|number|boolean>>;expected:string}>;
export const PURPOSE='mcp-suite/reviewed-read-only-fixtures/v1';
export const hash=(value:unknown)=>digest(Buffer.from(canonical(value)));

export function fields(value:unknown,...keys:string[]):value is Record<string,unknown>{
  return !!value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&
    keys.every(key=>Object.hasOwn(value,key));
}
const invalid=(code:string):never=>{throw Error(code);};
const id=(value:unknown):value is string=>typeof value==='string'&&/^[a-z][a-z0-9_-]{0,47}$/.test(value);
const scalar=(value:unknown)=>typeof value==='boolean'||Number.isSafeInteger(value)||
  typeof value==='string'&&/^fixture-[a-z0-9_-]{1,64}$/.test(value);

// The only argument source is a finite, manually reviewed, signed suite.
// No interpolation, file paths, trace lookups, credentials or free text.
function samples(input:unknown,plugin:string):readonly Sample[]{
  if(!Array.isArray(input)||input.length<1||input.length>16)return invalid('invalid_sample_count');
  const seen=new Set<string>();
  return Object.freeze(input.map((item):Sample=>{
    if(!fields(item,'id','tool','readOnly','arguments','expected')||item.readOnly!==true||!id(item.id)||seen.has(item.id)||
      !isMcpToolName(plugin,item.tool)||typeof item.expected!=='string'||!/^[a-f0-9]{64}$/.test(item.expected))
      return invalid('invalid_sample');
    const args=item.arguments;
    if(!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).length>16||
      Object.entries(args).some(([k,v])=>!/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(k)||k==='constructor'||
        /password|secret|token|authorization|cookie|credential/i.test(k)||!scalar(v)))
      return invalid('invalid_fixture_arguments');
    seen.add(item.id);
    return Object.freeze({id:item.id,tool:item.tool,readOnly:true,arguments:Object.freeze({...args}) as Sample['arguments'],expected:item.expected});
  }));
}

function release(input:unknown,trusted:string){
  const pkg=parsePluginReleasePackage(input,trusted);
  const {id,version,runtime,capabilities,config,resources,permissions,artifacts,readiness}=pkg.manifest;
  if(runtime.kind!=='container'||!runtime.port||runtime.identity||capabilities.length!==1||capabilities[0]!=='mcp'||
    resources?.services?.length||resources?.storage||permissions?.network||permissions?.calls?.length||artifacts||
    readiness?.selfTest||readiness?.uiResources?.length||config?.some(field=>field.key!==PLUGIN_UPSTREAM_TOKEN_KEY))
    return invalid('unsupported_canary_capabilities');
  return Object.freeze({id,version,image:runtime.image,port:runtime.port,path:'/'+(runtime.mcpPath??'mcp').replace(/^\//,''),
    required:Object.freeze([...(readiness?.requiredTools??[])]),digest:pkg.digest,publicKey:pkg.publicKey});
}
export type ReviewedSlot=ReturnType<typeof release>;

export function reviewPair(stable:unknown,candidate:unknown,cases:unknown,trusted:string){
  const before=release(stable,trusted),after=release(candidate,trusted);
  if(before.publicKey!==after.publicKey||before.id!==after.id||before.version===after.version||before.image===after.image)
    return invalid('invalid_signed_pair');
  const statement=Object.freeze({purpose:PURPOSE,stable:before.digest,candidate:after.digest,samples:samples(cases,before.id)});
  return Object.freeze({stable:before,candidate:after,statement});
}

declare const verified:unique symbol;
export type Review=ReturnType<typeof reviewPair>&{readonly [verified]:true};
const verifiedPlans=new WeakSet<Review>();
export function requireVerified(review:Review){
  if(!verifiedPlans.has(review))throw Error('unreviewed_canary_plan');
}

export function verifyReview(input:unknown,trusted:string):Review{
  if(!fields(input,'stable','candidate','samples','signature')||typeof input.signature!=='string'||
    !/^[A-Za-z0-9+/]{86}==$/.test(input.signature))return invalid('invalid_canary_plan');
  const plan=reviewPair(input.stable,input.candidate,input.samples,trusted);
  const key=createPublicKey({format:'der',type:'spki',key:Buffer.from(plan.stable.publicKey,'base64')});
  if(!verify(null,Buffer.from(canonical(plan.statement)),key,Buffer.from(input.signature,'base64')))
    return invalid('unreviewed_canary_plan');
  const approved=plan as Review;
  verifiedPlans.add(approved);
  return approved;
}
