import {canonical, digest} from './plugin-encoding.js';

type Item = Record<string,unknown>;
export type ToolShape = {hash:string;rest:string;properties:Map<string,string>;required:Set<string>};
type ToolProof = {tools:ReadonlyMap<string,ToolShape>};
const object=(value:unknown):value is Item=>!!value&&typeof value==='object'&&!Array.isArray(value);
const toolName=/^[A-Za-z0-9_.-]{1,128}$/;
export function isMcpToolName(pluginId:string,name:unknown):name is string {
  return typeof name==='string'&&toolName.test(name)&&toolName.test(pluginId+'--'+name);
}

// The standalone SDK and the release gate must agree on what a breaking
// change is. Keep only hashes: no descriptions, default values or samples.
const hash=(value:string)=>digest(Buffer.from(value));
function validateSchema(value:unknown):asserts value is Item {
  if(!object(value)||value.type!=='object')throw Error('工具输入或输出必须为对象合同');
  const {properties={},required=[]}=value;
  if(!object(properties)||!Array.isArray(required)||!required.every(key=>typeof key==='string')||
    new Set(required).size!==required.length||
    !Object.values(properties).every(child=>object(child)||typeof child==='boolean'))
    throw Error('工具参数合同无效');
  if(Object.keys(properties).length>512||required.length>512)throw Error('工具参数数量超限');
}
export function fingerprintToolSchema(schema:unknown,output?:unknown):ToolShape {
  validateSchema(schema);
  if(output!==undefined)validateSchema(output);
  const {properties={},required=[],...rest}=schema;
  return {
    hash:hash(canonical([schema,output??null])),rest:hash(canonical([rest,output??null])),
    properties:new Map(Object.entries(properties as Item).map(([key,child])=>[hash(key),hash(canonical(child))])),
    required:new Set((required as string[]).map(hash)),
  };
}

export function toolDiff(before:ToolProof,after:ToolProof){
  const added=[...after.tools.keys()].filter(key=>!before.tools.has(key)).sort();
  const removed=[...before.tools.keys()].filter(key=>!after.tools.has(key)).sort();
  const changed:string[]=[],incompatible:string[]=[];
  for(const [name,previous] of before.tools){
    const next=after.tools.get(name);
    if(!next||next.hash===previous.hash)continue;
    changed.push(name);
    // Conservative: only added optional parameters and relaxed required lists
    // are automatically compatible. Unknown schema rewrites require review.
    if(previous.rest!==next.rest||[...next.required].some(key=>!previous.required.has(key))||
      [...previous.properties].some(([key,hash])=>next.properties.get(key)!==hash))incompatible.push(name);
  }
  return {added,removed,changed:changed.sort(),incompatible:incompatible.sort()};
}
