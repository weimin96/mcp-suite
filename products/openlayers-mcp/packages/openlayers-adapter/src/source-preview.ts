import {get as getProjection} from 'ol/proj.js'
import type TileLayer from 'ol/layer/Tile.js'
import type TileImage from 'ol/source/TileImage.js'
import type {BusinessSourceDefinition, MapViewState} from '@openlayers-mcp/contracts'
import {loadWfsViewport} from './remote-vector-transport.js'
import {viewportBox} from './viewport-vectors.js'

export type BusinessSourcePreview =
  | {kind:'image'; blob:Blob; width:number; height:number}
  | {kind:'features'; count:number; partial:boolean; rows:{id:string|number;geometry:string;fields:string[]}[]}
type Raster = Exclude<BusinessSourceDefinition,{kind:'wfs'}>
const MAX_IMAGE_BYTES=512*1024
function imageSize(bytes:Uint8Array,mime:string) {
  const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  let width=0,height=0
  if(mime==='image/png'&&bytes.length>=24&&v.getUint32(0)===0x89504e47&&v.getUint32(4)===0x0d0a1a0a&&v.getUint32(8)===13&&v.getUint32(12)===0x49484452){
    width=v.getUint32(16);height=v.getUint32(20)
  } else if(mime==='image/jpeg'&&bytes[0]===255&&bytes[1]===216){
    for(let i=2;i+4<=bytes.length;){
      if(bytes[i++]!==255)break
      while(bytes[i]===255)i++
      const marker=bytes[i++]
      if(marker===undefined||marker===0xda||marker===0xd9||i+2>bytes.length)break
      const n=v.getUint16(i)
      if(n<2||i+n>bytes.length)break
      if([0xc0,0xc1,0xc2].includes(marker)&&n>=8){height=v.getUint16(i+3);width=v.getUint16(i+5);break}
      i+=n
    }
  }
  if(!width||!height||width>1024||height>1024)throw new Error('预览仅接受有效的 PNG/JPEG 瓦片，最长边 1024 像素')
  return {width,height}
}
export async function readPreviewTile(response:Response){
  if(!response.ok)throw new Error('瓦片服务返回 HTTP '+response.status)
  const mime=response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()??''
  if(!['image/png','image/jpeg'].includes(mime)||!response.body)throw new Error('响应不是 PNG/JPEG 瓦片')
  const reader=response.body.getReader(),chunks:Uint8Array[]=[]
  let bytes=0
  try {
    if(Number(response.headers.get('content-length'))>MAX_IMAGE_BYTES)throw new Error('预览瓦片超过 512 KiB')
    for(;;){const r=await reader.read();if(r.done)break
      bytes+=r.value.byteLength;if(bytes>MAX_IMAGE_BYTES)throw new Error('预览瓦片超过 512 KiB');chunks.push(r.value)}
  }finally{try{await reader.cancel()}finally{reader.releaseLock()}}
  const all=new Uint8Array(bytes);let offset=0
  for(const chunk of chunks){all.set(chunk,offset);offset+=chunk.byteLength}
  const dimensions=imageSize(all,mime),blob=new Blob([all.buffer],{type:mime})
  // Validate the compressed payload, not only Content-Type and the dimensions in the header.
  const bitmap=await createImageBitmap(blob)
  try {if(bitmap.width!==dimensions.width||bitmap.height!==dimensions.height)throw new Error('瓦片尺寸与文件头不符')}
  finally{bitmap.close()}
  return {kind:'image' as const,blob,...dimensions}
}
// Caller resolves a source exclusively from the validated local catalog; no URL parameter in UI or MCP.
export async function previewBusinessSource(source:BusinessSourceDefinition,camera:MapViewState,
  center:number[],makeTile:(s:Raster)=>TileLayer,signal:AbortSignal):Promise<BusinessSourcePreview>{
  signal.throwIfAborted()
  if(source.kind==='wfs'){
    const extent=viewportBox(camera)
    if('hint' in extent)throw new Error(extent.hint)
    const r=await loadWfsViewport(source,extent.bbox,{signal,limits:{pageSize:3,maxFeatures:3,maxPages:1,maxBytes:192*1024,timeoutMs:5000}})
    return {kind:'features',count:r.data.features.length,partial:r.status==='partial',rows:r.data.features.map(f=>({
      id:f.id!,geometry:f.geometry?.type??'未提供',fields:Object.keys(f.properties??{}).slice(0,8)
    }))}
  }
  const tile=makeTile(source)
  try {
    const gridSource=tile.getSource() as TileImage|null,p=getProjection('EPSG:3857')!
    if(!gridSource)throw new Error('无法构建瓦片图源')
    const grid=gridSource.getTileGridForProjection(p),z=Math.max(grid.getMinZoom(),Math.min(grid.getMaxZoom(),Math.round(camera.zoom)))
    const tc=grid.getTileCoordForCoordAndZ(center,z)
    const url=gridSource.getTileUrlFunction()(tc,1,p)
    if(!url)throw new Error('此位置没有可预览的瓦片')
    const r=await fetch(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(5000)]),credentials:'omit',redirect:'error',
      referrerPolicy:'no-referrer',cache:'no-store',mode:'cors',headers:{Accept:'image/png,image/jpeg'}})
    return await readPreviewTile(r)
  }finally{tile.getSource()?.dispose();tile.dispose()}
}
