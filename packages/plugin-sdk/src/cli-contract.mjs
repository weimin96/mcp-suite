import {readFileSync,statSync} from 'node:fs';
import {validatePluginManifest,isImmutablePluginImage} from '../dist/plugin-manifest.js';
import {canonical,digest,fingerprintToolSchema,isMcpToolName,toolDiff,dataCompatibility} from '../dist/plugin-release.js';

const hash=value=>digest(Buffer.from(canonical(value)));
const ordered=items=>[...(items??[])].sort();
const changes=(before,after)=>({added:after.filter(v=>!before.includes(v)),removed:before.filter(v=>!after.includes(v))});

// Inspect the validated contract only. Config defaults/options, credentials and
// registry locations are not part of the human-readable inspection report.
export function inspectManifest(manifest){
  const {id,name,version,capabilities,runtime,permissions,resources,dataSchema,readiness}=manifest;
  const targets=ordered(permissions?.calls);
  const notices=[];
  if(permissions?.network==='outbound')notices.push('outbound_network');
  if(targets.length)notices.push('requires_call_grants');
  if(resources?.services?.length)notices.push('requires_service_bindings');
  if(resources?.storage&&!dataSchema)notices.push('storage_without_data_schema');
  if(runtime.kind==='container'&&!isImmutablePluginImage(runtime.image))notices.push('image_pin_required_before_signing');
  if(runtime.identity==='scoped-v2')notices.push('no_inbound_service_grants');
  return {id,name,version,capabilities,engine:runtime.engine??runtime.kind,
    immutableImage:runtime.kind==='container'?isImmutablePluginImage(runtime.image):undefined,
    network:permissions?.network,targets,resources,dataSchema,readiness,notices,
    config:(manifest.config??[]).map(({key,type,required})=>({key,type,required:!!required}))};
}

// Only local JS projects can produce a live probe. Retain enough validated
// declaration metadata to compare two probes offline, not their config values.
export function contractSnapshot(manifest){
  const config=(manifest.config??[]).map(({label,...field})=>field).sort((a,b)=>a.key.localeCompare(b.key));
  return {format:1,manifest:{...manifest,config:inspectManifest(manifest).config},configDigest:hash(config)};
}

function proof(snapshot){
  const {contract,id,version,tools}=snapshot??{};
  if(contract?.format!==1||!Array.isArray(tools)||tools.length>512||!Array.isArray(snapshot.uiResources)||
    typeof contract.configDigest!=='string'||!/^[a-f0-9]{64}$/.test(contract.configDigest))throw Error('Invalid contract snapshot: run mcp-plugin test again');
  const manifest=validatePluginManifest(contract.manifest);
  if(manifest.id!==id||manifest.version!==version||manifest.runtime.kind!=='container'||manifest.runtime.engine||
    manifest.runtime.identity==='scoped-v2'||(manifest.capabilities.includes('mcp')&&!tools.length))throw Error('Inconsistent local MCP contract snapshot');
  const shapes=new Map();
  for(const tool of tools){
    if(!isMcpToolName(id,tool?.name)||shapes.has(tool.name))throw Error('Invalid or duplicate tool name');
    shapes.set(tool.name,fingerprintToolSchema(tool.inputSchema,tool.outputSchema));
  }
  const resources=new Map();
  for(const ui of snapshot.uiResources){
    if(typeof ui?.uri!=='string'||!/^ui:\/\/[^\s\u0000-\u001f\u007f]{1,1019}$/.test(ui.uri)||
      typeof ui.sha256!=='string'||!/^[a-f0-9]{64}$/.test(ui.sha256)||resources.has(ui.uri))throw Error('Invalid or duplicate App resource');
    resources.set(ui.uri,ui.sha256);
  }
  for(const tool of tools)if(tool.uiResource!==undefined&&!resources.has(tool.uiResource))throw Error('Tool references an unknown App resource');
  for(const name of manifest.readiness?.requiredTools??[])if(!shapes.has(name))throw Error('Missing required tool: '+name);
  for(const uri of manifest.readiness?.uiResources??[])if(!resources.has(uri))throw Error('Missing App resource: '+uri);
  return {manifest,tools:shapes,resources,config:contract.configDigest};
}

export function compareSnapshots(baseline,candidate){
  const prev=proof(baseline),next=proof(candidate);
  const before=prev.manifest,after=next.manifest;
  if(before.id!==after.id)throw Error('Cannot compare snapshots for different plugin IDs');
  const tools=toolDiff(prev,next);
  const appBindings=new Map(candidate.tools.map(({name,uiResource})=>[name,uiResource]));
  const changedBindings=baseline.tools.filter(({name,uiResource})=>uiResource&&appBindings.get(name)!==uiResource).map(t=>t.name).sort();
  const appResources={changedBindings,...changes(ordered(prev.resources.keys()),ordered(next.resources.keys())),
    changed:ordered([...prev.resources].filter(([uri,sha])=>next.resources.has(uri)&&next.resources.get(uri)!==sha).map(([uri])=>uri))};
  const capabilities=changes(ordered(before.capabilities),ordered(after.capabilities));
  const calls=changes(ordered(before.permissions?.calls),ordered(after.permissions?.calls));
  const permissions={calls,network:{from:before.permissions?.network??null,to:after.permissions?.network??null}};
  const resources=m=>({...m.resources,services:ordered(m.resources?.services)});
  const resourcesChanged=hash(resources(before))!==hash(resources(after));
  const configChanged=prev.config!==next.config;
  const data=dataCompatibility(before,after);
  const review=[];
  if(tools.removed.length||tools.incompatible.length)review.push('tool_contract');
  if(appResources.removed.length)review.push('app_resource_removed');
  if(changedBindings.length)review.push('app_binding');
  if(capabilities.removed.length)review.push('capability_removed');
  if(calls.added.length||calls.removed.length||permissions.network.from!==permissions.network.to)review.push('permissions');
  if(configChanged)review.push('configuration');
  if(resourcesChanged)review.push('resources');
  if(data.status==='migration_required'||data.status==='unknown')review.push('data_schema');
  if(data.requiresCheckpoint)review.push('checkpoint');
  if(hash(before.artifacts??null)!==hash(after.artifacts??null))review.push('artifacts');
  if(hash(before.readiness??null)!==hash(after.readiness??null))review.push('readiness');
  return {scope:'local-contracts-only',id:before.id,fromVersion:before.version,toVersion:after.version,
    tools,appResources,capabilities,permissions,resourcesChanged,configChanged,data,review,requiresReview:review.length>0};
}

export function readSnapshot(path){
  const stat=statSync(path);
  if(!stat.isFile()||stat.size>16*1024*1024)throw Error('Expected a JSON contract snapshot of at most 16 MiB');
  try{return JSON.parse(readFileSync(path,'utf8'));}
  catch{throw Error('Invalid JSON contract snapshot');}
}
