import type {McpServer} from '@modelcontextprotocol/server'
import type {z} from 'zod'
import {analysisWorkflowTools,type AnalysisWorkflowTool} from '@openlayers-mcp/contracts'
import type {MapCommandBroker} from './command-broker.js'

const descriptions:Record<AnalysisWorkflowTool,string>={
  preview_analysis_workflow:'Run a bounded GIS recipe on complete committed local vector layers without saving. Steps may reference earlier outputs. Supports point nearest (spherical meters), polygon spatial join and grouped zonal statistics, buffer/clip/overlay. Refuses raster/WFS, partial results, excess work and stale map revisions.',
  save_analysis_workflow:'Save a versioned analysis recipe scoped to this SQLite map session; expectedVersion=0 creates. Values and units are explicit. Keeps the newest 16 definitions per workflow; saved runs retain their recipe.',
  list_analysis_workflows:'List saved workflow IDs and their latest immutable definition version for this session.',
  get_analysis_workflow:'Read one saved recipe, optionally at an explicit retained version, in this session.',
  run_analysis_workflow:'Execute and persist a specific version against expectedMapRevision. Reuse runId for retry, or provide a fresh runId and requireSameInputsAsRun to verify the same recipe, engine and source hashes. Returns bounded final GeoJSON, recipe, input hashes, map revision and step counts. Does not change map layers or undo history.',
  get_analysis_run:'Read a saved workflow result including original recipe, source hashes and revision, even after the map is edited or Runtime restarted.',
  delete_analysis_run:'Explicitly remove one saved result from this session. It no longer supports replay; does not delete its definition or change any map layer.',
}
export function registerAnalysisWorkflowTools(server:McpServer,broker:MapCommandBroker,sid:string){
  if(!broker.durable)return
  for(const name of Object.keys(analysisWorkflowTools) as AnalysisWorkflowTool[]){
    const readOnly=['preview_analysis_workflow','get_analysis_workflow','list_analysis_workflows','get_analysis_run'].includes(name)
    server.registerTool(name,{description:descriptions[name],inputSchema:analysisWorkflowTools[name] as z.ZodType,
      annotations:{readOnlyHint:readOnly,destructiveHint:name==='delete_analysis_run',idempotentHint:readOnly||name==='run_analysis_workflow',openWorldHint:false}},
    async(params)=>{
      try{const data=broker.analysisWorkflow(sid,name,params);return {content:[{type:'text' as const,text:JSON.stringify(data)}],structuredContent:data}}
      catch(e){return {isError:true,content:[{type:'text' as const,text:e instanceof Error?e.message:'Analysis workflow failed'}]}}
    })
  }
}
