import {digest,fingerprintToolSchema,isMcpToolName,type ToolShape} from '@mcp-suite/control-contracts/plugin-release';
import {object,PROTOCOLS,readRpc,supported} from '../../plugin-gateway-protocol.js';
import {discard,upstreamSession} from '../../plugin-gateway-transport.js';
import type {Slot} from './sandbox.js';
import {fields,type Sample} from './review.js';

const initialize={protocolVersion:PROTOCOLS[0],capabilities:{},clientInfo:{name:'signed-read-only-canary',version:'1.0.0'}};

// Prove the fixture actually consumes the disposable upstream credential.
// Only this unauthenticated bootstrap probe tolerates connection-refused startup.
export async function checkCredential(slot:Slot){
  for(const probe of ['anonymous','invalid'] as const){
    const reply=await slot.exchange({probe,body:{jsonrpc:'2.0',id:0,method:'initialize',params:initialize}});
    discard(reply);
    if(reply.status!==401&&reply.status!==403)throw Error('missing_slot_authentication');
  }
}

export async function connect(slot:Slot,samples:readonly Sample[]){
  let callId=0,session:string|undefined,protocol:string|undefined;
  const tools=new Map<string,ToolShape>();
  const trustedTools=new Set(samples.map(sample=>sample.tool));
  async function rpc(method:'initialize'|'notifications/initialized'|'tools/list'|'tools/call',params?:unknown){
    const notify=method==='notifications/initialized';
    const id=++callId,body={jsonrpc:'2.0',method,...(!notify&&{id}),...(params!==undefined&&{params})};
    const reply=await slot.exchange({session,protocol,body});
    try{
      const returned=upstreamSession(reply);
      if(method==='initialize'){
        if(!returned)throw Error('missing_slot_session');
        session=returned;
      }
      else if(returned&&returned!==session)throw Error('unexpected_slot_session');
      if(notify){
        if(![202,204].includes(reply.status))throw Error('unconfirmed_slot_initialization');
        return {};
      }
      if(reply.status!==200)throw Error('slot_unavailable');
      const message=await readRpc(reply,id),result=object(message.result);
      if(message.error!==undefined||!result)throw Error('invalid_slot_result');
      return result;
    }finally{discard(reply);}
  }
  const close=async()=>{
    if(!session)return;
    const reply=await slot.exchange({session,protocol});
    discard(reply);
    session=undefined;
    if(![200,202,204,404].includes(reply.status))throw Error('slot_close_unconfirmed');
  };
  try{
    await slot.check();
    const hello=await rpc('initialize',initialize),info=object(hello.serverInfo);
    if(!supported(hello.protocolVersion)||!object(object(hello.capabilities)?.tools)||
      info?.name!==slot.spec.id||info.version!==slot.spec.version)throw Error('slot_identity_mismatch');
    protocol=hello.protocolVersion;
    await rpc('notifications/initialized');
    const seen=new Set<string>();
    let cursor:string|undefined;
    do{
      const result=await rpc('tools/list',cursor?{cursor}:{});
      if(!Array.isArray(result.tools)||result.tools.length+tools.size>128)throw Error('unsupported_tool_list');
      for(const item of result.tools){
        const tool=object(item),name=tool?.name;
        if(!tool||!isMcpToolName(slot.spec.id,name)||tools.has(name))throw Error('invalid_canary_tool');
        const annotations=object(tool.annotations);
        // Hints are a veto, never permission: the signed samples, immutable
        // image and real read-only, networkless sandbox are also mandatory.
        if(trustedTools.has(name)&&(annotations?.readOnlyHint!==true||annotations.destructiveHint!==undefined&&annotations.destructiveHint!==false||
          annotations.openWorldHint!==false))throw Error('unsafe_canary_tool');
        tools.set(name,fingerprintToolSchema(tool.inputSchema,tool.outputSchema));
      }
      if(result.nextCursor===undefined)break;
      if(typeof result.nextCursor!=='string'||!result.nextCursor||result.nextCursor.length>256||
        seen.has(result.nextCursor)||seen.size>=3)throw Error('invalid_canary_pagination');
      seen.add(result.nextCursor);cursor=result.nextCursor;
    }while(cursor);
    if(slot.spec.required.some(name=>!tools.has(name)))throw Error('missing_required_tool');
    for(const sample of samples){
      const shape=tools.get(sample.tool),supplied=new Set(Object.keys(sample.arguments).map(k=>digest(Buffer.from(k))));
      if(!shape||[...supplied].some(k=>!shape.properties.has(k))||[...shape.required].some(k=>!supplied.has(k)))
        throw Error('invalid_sample_shape');
    }
    const invoke=async(sample:Sample)=>{
      if(!samples.includes(sample))throw Error('unreviewed_sample');
      await slot.check();
      const result=await rpc('tools/call',{name:sample.tool,arguments:sample.arguments});
      await slot.check();
      const item=Array.isArray(result.content)&&result.content.length===1?result.content[0]:undefined;
      if(Object.keys(result).some(key=>key!=='content'&&key!=='isError')||
        result.isError!==undefined&&result.isError!==false||!fields(item,'type','text')||
        item.type!=='text'||typeof item.text!=='string'||digest(Buffer.from(item.text))!==sample.expected)
        throw Error('sample_mismatch');
    };
    return {tools,invoke,close,session};
  }catch(error){await close();throw error;}
}
export type Channel=Awaited<ReturnType<typeof connect>>;
