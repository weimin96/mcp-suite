import type {PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
export function dataCompatibility(current:PluginManifest,target:PluginManifest){
  const before=current.dataSchema,after=target.dataSchema;
  const from=before?.writeVersion??null,to=after?.writeVersion??null;
  if(!before&&!after)return {status:'legacy' as const,from,to,requiresCheckpoint:false};
  if(!before||!after)return {status:'unknown' as const,from,to,requiresCheckpoint:true};
  const reversible=after.readVersions.includes(before.writeVersion)&&before.readVersions.includes(after.writeVersion);
  if(!reversible)return {status:'migration_required' as const,from,to,requiresCheckpoint:true};
  return {status:'compatible' as const,from,to,requiresCheckpoint:from!==to};
}
