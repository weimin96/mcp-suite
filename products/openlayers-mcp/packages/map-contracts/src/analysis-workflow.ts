import {z} from 'zod'

const key=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/)
const fid=z.union([z.string().min(1).max(512),z.number().finite()])
const field=z.string().min(1).max(128)
const revision=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const ref=z.union([z.strictObject({layer:z.string().min(1).max(128)}),z.strictObject({step:key})])
const fields=z.array(field).max(12).refine(v=>new Set(v).size===v.length,'Duplicate field')
const steps=z.discriminatedUnion('op',[
  z.strictObject({id:key,op:z.literal('buffer'),source:ref,featureId:fid,distanceMeters:z.number().positive().max(100_000)}),
  z.strictObject({id:key,op:z.literal('clip'),source:ref,featureId:fid,target:ref,targetFeatureId:fid}),
  z.strictObject({id:key,op:z.literal('overlay'),source:ref,featureId:fid,target:ref,targetFeatureId:fid,operation:z.enum(['intersection','union','difference'])}),
  z.strictObject({id:key,op:z.literal('spatial_join'),source:ref,zones:ref,sourceFields:fields.optional(),zoneFields:fields.optional()}),
  z.strictObject({id:key,op:z.literal('nearest'),source:ref,target:ref,maxDistanceMeters:z.number().nonnegative().max(20_020_000).optional()}),
  z.strictObject({id:key,op:z.literal('zonal_summary'),source:ref,zones:ref,field:field.optional(),groupBy:field.optional()}),
])
export const analysisWorkflowSchema=z.strictObject({schemaVersion:z.literal(1),name:z.string().trim().min(1).max(120),steps:z.array(steps).min(1).max(8)}).superRefine((recipe,ctx)=>{
  const seen=new Set<string>()
  for(const [i,s] of recipe.steps.entries()){
    if(seen.has(s.id))ctx.addIssue({code:'custom',path:['steps',i,'id'],message:'Step IDs must be unique'})
    for(const r of [s.source,...('target' in s?[s.target]:'zones' in s?[s.zones]:[])])
      if('step' in r&&!seen.has(r.step))ctx.addIssue({code:'custom',path:['steps',i],message:'Refer only to previous steps'})
    seen.add(s.id)
  }
})
export const analysisWorkflowTools={
  preview_analysis_workflow:z.strictObject({recipe:analysisWorkflowSchema,expectedMapRevision:revision}),
  save_analysis_workflow:z.strictObject({workflowId:key,expectedVersion:revision,recipe:analysisWorkflowSchema}),
  list_analysis_workflows:z.strictObject({}),
  get_analysis_workflow:z.strictObject({workflowId:key,version:revision.positive().optional()}),
  run_analysis_workflow:z.strictObject({workflowId:key,version:revision.positive(),runId:key,expectedMapRevision:revision,requireSameInputsAsRun:key.optional()}),
  get_analysis_run:z.strictObject({runId:key}),
  delete_analysis_run:z.strictObject({runId:key}),
} as const
export type AnalysisWorkflow=z.infer<typeof analysisWorkflowSchema>
export type AnalysisWorkflowTool=keyof typeof analysisWorkflowTools
export type AnalysisRef=z.infer<typeof ref>
