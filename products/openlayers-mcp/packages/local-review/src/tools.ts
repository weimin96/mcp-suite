import type {McpServer} from '@modelcontextprotocol/server'
import {z} from 'zod'
import {reviewSchemas,type ReviewTool} from './ledger.js'
export interface ReviewGateway{review:(sid:string,tool:ReviewTool,params:unknown,via:'viewer'|'mcp')=>unknown}
const descriptions:Record<ReviewTool,string>={
  create_edit_review:'Create a durable draft in this session from a local layer, up to 100 typed patch/insert/delete edits. Use get_runtime_status for expectedRevision and a fresh UUID requestId; reuse the exact request after a lost reply. Returns exact before/after. No live changes. WFS is read-only.',
  get_edit_review:'Read this session’s exact review diff, state, version and decision history. This is local owner review, not individual identity verification.',
  list_edit_reviews:'Page the review register of the authorized map session, newest update first.',
  transition_edit_review:'Submit a draft, reject it, approve all reviewed changes atomically, or revert an approved head with no intervening map change. Supply expectedVersion. Repeat the same action/version/note to recover its saved receipt rather than applying twice. Any holder of the authenticated session may review; direct edits are not forced through approval.',
}
export function registerEditReviewTools(server:McpServer,sid:string,broker:ReviewGateway){
  for(const name of Object.keys(reviewSchemas) as ReviewTool[])server.registerTool(name,{
    description:descriptions[name],inputSchema:reviewSchemas[name] as z.ZodType,
    annotations:{readOnlyHint:name==='get_edit_review'||name==='list_edit_reviews',destructiveHint:name==='transition_edit_review',idempotentHint:true,openWorldHint:false},
  },async params=>{
    try{
      const value=broker.review(sid,name,params,'mcp') as Record<string,unknown>
      return {content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value}
    }catch(e){return {isError:true,content:[{type:'text',text:e instanceof Error?e.message:'审核操作未完成'}]}}
  })
}
