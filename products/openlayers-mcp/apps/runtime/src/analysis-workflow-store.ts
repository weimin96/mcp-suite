import {createHash} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {analysisWorkflowTools,analysisWorkflowSchema,type AnalysisWorkflowTool,type AnalysisWorkflow,type MapSessionSnapshot} from '@openlayers-mcp/contracts'
import {executeAnalysisWorkflow,WORKFLOW_ENGINE} from '@openlayers-mcp/core'

export function installWorkflowTables(db:DatabaseSync){
  db.exec(`CREATE TABLE IF NOT EXISTS ol_analysis_workflow(
    sid TEXT NOT NULL REFERENCES ol_session(sid), workflow TEXT NOT NULL, version INTEGER NOT NULL,
    definition TEXT NOT NULL, PRIMARY KEY(sid,workflow,version)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ol_analysis_run(
    sid TEXT NOT NULL REFERENCES ol_session(sid), run TEXT NOT NULL, fingerprint TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(sid,run)
  ) STRICT;`)
}
function stable(value:unknown):string {
  return JSON.stringify(value,(_k,v:unknown)=>v&&typeof v==='object'&&!Array.isArray(v)?
    Object.fromEntries(Object.keys(v).sort().map(k=>[k,(v as Record<string,unknown>)[k]])):v)
}
function digest(value:unknown){return createHash('sha256').update(stable(value)).digest('hex')}
type State={revision:number;snapshot:MapSessionSnapshot|null}

/** Invoked inside one SessionStore transaction. sid comes from the authenticated MCP binding, never tool input. */
export function useWorkflowTables(db:DatabaseSync,sid:string,tool:AnalysisWorkflowTool,raw:unknown,load:()=>State){
  function current(id:string){return Number(db.prepare('SELECT MAX(version) v FROM ol_analysis_workflow WHERE sid=? AND workflow=?').get(sid,id)?.v??0)}
  function get(id:string,v:number){
    const row=db.prepare('SELECT definition FROM ol_analysis_workflow WHERE sid=? AND workflow=? AND version=?').get(sid,id,v)
    if(!row)throw new Error('Saved workflow version not found in this session')
    return analysisWorkflowSchema.parse(JSON.parse(String(row.definition)))
  }
  function checkedMap(rev:number){
    const state=load()
    if(state.revision!==rev)throw new Error('Stale map revision; read the current revision before running this workflow')
    if(!state.snapshot)throw new Error('Workflow requires committed map data')
    return {snapshot:state.snapshot,revision:state.revision}
  }
  function inputHashes(def:AnalysisWorkflow,state:ReturnType<typeof checkedMap>){
    const ids=new Set<string>()
    for(const s of def.steps)
      for(const r of [s.source,...('target' in s?[s.target]:'zones' in s?[s.zones]:[])])if('layer' in r)ids.add(r.layer)
    return [...ids].map(layerId=>{
      const l=state.snapshot.layers.find(row=>row.id===layerId)
      if(!l)throw new Error('Local input layer not found: '+layerId)
      if(l.type==='remote-vector'||l.type==='raster')throw new Error('Requires complete local vectors; WFS and raster inputs are not full vector layers')
      if(l.data.features.length>10_000)throw new Error('Workflow input exceeds 10000 rows; narrow it explicitly')
      return {layerId,sha256:digest(l.data)}
    })
  }
  function run(def:AnalysisWorkflow,state:ReturnType<typeof checkedMap>,inputs=inputHashes(def,state)){
    const {sources:_,...body}=executeAnalysisWorkflow(def,state.snapshot)
    return {...body,inputs,sourceMapRevision:state.revision}
  }
  if(tool==='list_analysis_workflows'){
    analysisWorkflowTools[tool].parse(raw)
    return {workflows:db.prepare('SELECT workflow AS workflowId, MAX(version) AS version FROM ol_analysis_workflow WHERE sid=? GROUP BY workflow ORDER BY workflow').all(sid)}
  }
  if(tool==='get_analysis_workflow'){
    const p=analysisWorkflowTools[tool].parse(raw),version=p.version??current(p.workflowId)
    return {workflowId:p.workflowId,version,recipe:get(p.workflowId,version)}
  }
  if(tool==='save_analysis_workflow'){
    const p=analysisWorkflowTools[tool].parse(raw),latest=current(p.workflowId)
    if(!db.prepare('SELECT 1 FROM ol_session WHERE sid=?').get(sid))throw new Error('Save map data in this session first')
    if(latest!==p.expectedVersion)throw new Error('Stale workflow version; reload the definition before editing')
    if(!latest&&Number(db.prepare('SELECT count(DISTINCT workflow) n FROM ol_analysis_workflow WHERE sid=?').get(sid)?.n)>=32)
      throw new Error('Workflow limit reached (32 per session)')
    const json=JSON.stringify(p.recipe);if(Buffer.byteLength(json)>32*1024)throw new Error('Recipe exceeds 32 KiB')
    const version=latest+1
    db.prepare('INSERT INTO ol_analysis_workflow(sid,workflow,version,definition) VALUES(?,?,?,?)').run(sid,p.workflowId,version,json)
    db.prepare('DELETE FROM ol_analysis_workflow WHERE sid=? AND workflow=? AND version<=?').run(sid,p.workflowId,version-16)
    return {workflowId:p.workflowId,version,recipe:p.recipe}
  }
  if(tool==='get_analysis_run'||tool==='delete_analysis_run'){
    const p=analysisWorkflowTools[tool].parse(raw)
    if(tool==='delete_analysis_run'){
      const n=db.prepare('DELETE FROM ol_analysis_run WHERE sid=? AND run=?').run(sid,p.runId)
      if(!n.changes)throw new Error('Saved analysis run not found in this session')
      return {runId:p.runId,deleted:true}
    }
    const row=db.prepare('SELECT payload FROM ol_analysis_run WHERE sid=? AND run=?').get(sid,p.runId)
    if(!row)throw new Error('Saved analysis run not found in this session')
    return JSON.parse(String(row.payload)) as Record<string,unknown>
  }
  if(tool==='preview_analysis_workflow'){
    const p=analysisWorkflowTools[tool].parse(raw)
    return run(p.recipe,checkedMap(p.expectedMapRevision))
  }
  const p=analysisWorkflowTools.run_analysis_workflow.parse(raw),fingerprint=digest(p)
  const old=db.prepare('SELECT fingerprint,payload FROM ol_analysis_run WHERE sid=? AND run=?').get(sid,p.runId)
  if(old){
    if(old.fingerprint!==fingerprint)throw new Error('Run ID already used for a different request')
    return JSON.parse(String(old.payload)) as Record<string,unknown>
  }
  const recipe=get(p.workflowId,p.version),state=checkedMap(p.expectedMapRevision),inputs=inputHashes(recipe,state)
  if(p.requireSameInputsAsRun){
    const row=db.prepare('SELECT payload FROM ol_analysis_run WHERE sid=? AND run=?').get(sid,p.requireSameInputsAsRun)
    if(!row)throw new Error('Reference run not found in this session')
    const previous=JSON.parse(String(row.payload))
    if(previous.workflowId!==p.workflowId||previous.version!==p.version||previous.engine!==WORKFLOW_ENGINE||
       stable(previous.inputs)!==stable(inputs))throw new Error('Reference run differs in recipe, analysis engine or committed inputs')
  }
  if(Number(db.prepare('SELECT count(*) n FROM ol_analysis_run WHERE sid=?').get(sid)?.n)>=64)
    throw new Error('64 saved runs in this session; explicitly delete an old run before saving another')
  const record={workflowId:p.workflowId,version:p.version,runId:p.runId,createdAt:new Date().toISOString(),recipe,...run(recipe,state,inputs)}
  const json=JSON.stringify(record);if(Buffer.byteLength(json)>320*1024)throw new Error('Saved workflow result exceeds 320 KiB')
  db.prepare('INSERT INTO ol_analysis_run(sid,run,fingerprint,payload) VALUES(?,?,?,?)').run(sid,p.runId,fingerprint,json)
  return record
}
