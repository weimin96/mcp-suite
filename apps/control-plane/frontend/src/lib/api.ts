import type {ControlProduct} from '@mcp-suite/control-contracts'
export type {ControlProduct, RuntimeObservation, RuntimeMonitorOverview} from '@mcp-suite/control-contracts'
export type {ShareLinkRecord, ShareCreatedResult, ShareCapability} from '@mcp-suite/share-contracts'
export type KeyRecord={id:string; name:string; keyHint:string; spaceId:string; enabled:boolean; createdAt:string; grants:ControlProduct[]}
export type Session={credential:string;products:ControlProduct[]}
export type Request=<T=unknown>(path:string,method?:string,payload?:unknown,signal?:AbortSignal,headers?:Record<string,string>)=>Promise<T>
export class ApiError extends Error {constructor(message:string,readonly status:number){super(message)}}
export function errorMessage(error:unknown){return error instanceof Error?error.message:'请求失败'}
export async function api<T>(credential:string,path:string,method='GET',payload?:unknown,signal?:AbortSignal,headers?:Record<string,string>):Promise<T>{
  const blob=payload instanceof Blob
  const contentType=blob?(payload instanceof File&&payload.name.toLowerCase().endsWith('.mcpoffline')?'application/vnd.mcp-suite.offline':'application/vnd.mcp-suite.plugin+gzip'):'application/json'
  const response=await fetch(path,{method,signal,cache:'no-store',headers:{...headers,authorization:'Bearer '+credential,...(payload!==undefined?{'content-type':contentType}:{})},body:blob?payload:payload===undefined?undefined:JSON.stringify(payload)})
  if(response.status===204)return undefined as T
  let data:unknown
  try{data=await response.json()}catch(error){if(signal?.aborted)throw error;throw new ApiError('管理接口返回无效数据（HTTP '+response.status+'）',response.status)}
  if(!response.ok)throw new ApiError(typeof data==='object'&&data!==null&&'error' in data&&typeof data.error==='string'?data.error:'请求失败（HTTP '+response.status+'）',response.status)
  return data as T
}
export const productNames:Record<ControlProduct,string>={modra:'Modra',cesium:'Cesium',openlayers:'OpenLayers'}
export function formatDate(value:string|null){return value?new Date(value).toLocaleString():'—'}
