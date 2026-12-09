import type {MeshPart,MeshResult} from './index.js';

type PartHeader={
  id:string;name:string;color:string;
  ownerId?:string;component?:MeshPart['component'];floor?:number;opacity?:number;
  positionCount:number;normalCount:number;indexCount:number;
};
type MeshHeader={
  parts:PartHeader[];
  triangles:number;
  bounds:MeshResult['bounds'];
};
const encoder=new TextEncoder();
const decoder=new TextDecoder();
const magic=[77,83,72,49]; // MSH1
const aligned=(size:number)=>(size+3)&~3;

/** Network-only format: small JSON header followed by tightly packed numeric arrays. */
export function encodeMeshBinary(mesh:MeshResult):Uint8Array{
  const header:MeshHeader={
    triangles:mesh.triangles,bounds:mesh.bounds,
    parts:mesh.parts.map(part=>({
      id:part.id,name:part.name,color:part.color,
      ownerId:part.ownerId,component:part.component,floor:part.floor,opacity:part.opacity,
      positionCount:part.positions.length,normalCount:part.normals.length,indexCount:part.indices.length
    }))
  };
  const metadata=encoder.encode(JSON.stringify(header));
  const headSize=aligned(8+metadata.length);
  const floatCount=mesh.parts.reduce((n,p)=>n+p.positions.length+p.normals.length+p.indices.length,0);
  const total=headSize+floatCount*4;
  if(!Number.isSafeInteger(total)||total>96*1024*1024)throw new Error('网格二进制超出允许大小');
  const bytes=new Uint8Array(total);
  bytes.set(magic,0);
  const view=new DataView(bytes.buffer);
  view.setUint32(4,metadata.length,true);
  bytes.set(metadata,8);
  let offset=headSize;
  for(const part of mesh.parts){
    for(const values of [part.positions,part.normals]){
      for(const v of values){view.setFloat32(offset,v,true);offset+=4;}
    }
    for(const index of part.indices){view.setUint32(offset,index,true);offset+=4;}
  }
  return bytes;
}

export function decodeMeshBinary(buffer:ArrayBuffer):MeshResult{
  const bytes=new Uint8Array(buffer);
  if(bytes.length<8||magic.some((v,i)=>bytes[i]!==v))throw new Error('无效的网格格式');
  const view=new DataView(buffer);
  const headerSize=view.getUint32(4,true);
  const start=aligned(8+headerSize);
  if(headerSize>1024*1024||start>buffer.byteLength)throw new Error('网格头部长度无效');
  let header:MeshHeader;
  try{header=JSON.parse(decoder.decode(bytes.subarray(8,8+headerSize))) as MeshHeader;}
  catch{throw new Error('网格头部解析失败');}
  if(!Array.isArray(header.parts)||header.parts.length>200||!Number.isSafeInteger(header.triangles)){
    throw new Error('网格元数据无效');
  }
  let offset=start;
  const read=(count:number,type:'float'|'index')=>{
    if(!Number.isSafeInteger(count)||count<0||count>5_000_000||offset+count*4>buffer.byteLength){
      throw new Error('网格数据长度无效');
    }
    const result=type==='float'?new Float32Array(buffer,offset,count):new Uint32Array(buffer,offset,count);
    offset+=count*4;
    return result;
  };
  const parts:MeshPart[]=header.parts.map(item=>{
    if(typeof item.id!=='string'||typeof item.name!=='string'||typeof item.color!=='string'){
      throw new Error('网格对象信息无效');
    }
    const positions=read(item.positionCount,'float') as Float32Array;
    const normals=read(item.normalCount,'float') as Float32Array;
    const indices=read(item.indexCount,'index') as Uint32Array;
    if(positions.length%3||normals.length!==positions.length||indices.length%3){
      throw new Error('网格顶点或索引长度不匹配');
    }
    return {id:item.id,name:item.name,color:item.color,
      ownerId:item.ownerId,component:item.component,floor:item.floor,opacity:item.opacity,
      positions,normals,indices};
  });
  if(offset!==buffer.byteLength)throw new Error('网格二进制包含多余数据');
  return {parts,triangles:header.triangles,bounds:header.bounds};
}
