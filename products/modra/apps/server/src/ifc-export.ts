import {createHash} from 'node:crypto';
import type {MeshPart,MeshResult,Project} from '@modra/shared';

const maxParts=2_000;
const maxVertices=500_000;
const maxTriangles=250_000;
const maxBytes=32*1024*1024;
const ifcAlphabet='0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$';

function globalId(projectId:string,role:string,objectId?:string){
  const bytes=createHash('sha256').update(JSON.stringify(['modra-ifc',projectId,role,objectId])).digest().subarray(0,16);
  let value=BigInt('0x'+bytes.toString('hex'));
  let result='';
  for(let i=0;i<22;i++){
    result=ifcAlphabet[Number(value&63n)]+result;
    value>>=6n;
  }
  return result;
}

function stepString(value:string){
  // STEP delimiters and reverse solidi are doubled. Encode all non-basic characters,
  // including control characters, so data cannot inject physical records.
  return "'"+value.replace(/['\\]|[^\x20-\x7e]/gu,char=>{
    if(char==="'"||char==='\\')return char+char;
    const code=char.codePointAt(0)!;
    const width=code>0xffff?8:4;
    return (width===8?'\\X4\\':'\\X2\\')+code.toString(16).toUpperCase().padStart(width,'0')+'\\X0\\';
  })+"'";
}

function real(value:number){
  if(!Number.isFinite(value))throw new Error('IFC 坐标或属性必须为有限数');
  const [mantissa,exponent]=String(value).split('e');
  return (mantissa!.includes('.')?mantissa:mantissa+'.')+(exponent===undefined?'':'E'+exponent);
}

function faceSet(part:MeshPart,add:(entity:string)=>string){
  const {positions,indices}=part;
  const count=positions.length/3;
  const points:string[]=[];
  for(let i=0;i<positions.length;i+=3){
    // Right-handed rotation from Modra world coordinates (Y-up) to IFC (Z-up).
    points.push('('+[real(positions[i]!),real(-positions[i+2]!),real(positions[i+1]!)].join(',')+')');
  }
  const triangles:string[]=[];
  for(let i=0;i<indices.length;i+=3){
    const a=indices[i]!,b=indices[i+1]!,c=indices[i+2]!;
    if(![a,b,c].every(index=>Number.isInteger(index)&&index>=0&&index<count))
      throw new Error('IFC 网格包含无效的三角面索引');
    const ax=positions[a*3]!,ay=positions[a*3+1]!,az=positions[a*3+2]!;
    const ux=positions[b*3]!-ax,uy=positions[b*3+1]!-ay,uz=positions[b*3+2]!-az;
    const vx=positions[c*3]!-ax,vy=positions[c*3+1]!-ay,vz=positions[c*3+2]!-az;
    const area=Math.hypot(uy*vz-uz*vy,uz*vx-ux*vz,ux*vy-uy*vx);
    if(!Number.isFinite(area)||area===0)throw new Error('IFC 网格包含退化或超出数值范围的三角面');
    triangles.push(`(${a+1},${b+1},${c+1})`);
  }
  const coordinates=add(`IFCCARTESIANPOINTLIST3D((${points.join(',')}))`);
  // The render mesh can split vertices at seams and does not certify a closed
  // manifold for each exported part. Preserve its winding and leave Closed unset.
  return add(`IFCTRIANGULATEDFACESET(${coordinates},$,$,(${triangles.join(',')}),$)`);
}

export function exportIfc(project:Project,mesh:MeshResult):Buffer{
  const owners=new Map(project.objects.map(object=>[object.id,object]));
  const grouped=new Map<string,MeshPart[]>();
  let vertices=0,triangles=0;
  if(mesh.parts.length>maxParts)throw new Error('IFC 网格部件超过导出上限');
  for(const part of mesh.parts){
    if(!part.positions.length||part.positions.length%3||!part.indices.length||part.indices.length%3)
      throw new Error('IFC 网格部件缺少有效的顶点或三角面');
    vertices+=part.positions.length/3;
    triangles+=part.indices.length/3;
    if(vertices>maxVertices||triangles>maxTriangles)throw new Error('IFC 网格顶点或三角面超过导出上限');
    const id=part.ownerId??part.id;
    if(!owners.has(id))throw new Error('IFC 网格部件缺少所属对象');
    const parts=grouped.get(id);
    if(parts)parts.push(part);
    else grouped.set(id,[part]);
  }

  const lines=[
    'ISO-10303-21;','HEADER;',
    "FILE_DESCRIPTION(('IFC4 tessellated geometry'),'2;1');",
    `FILE_NAME('model.ifc',${stepString(project.updatedAt)},(''),(''),'Modra','Modra','');`,
    "FILE_SCHEMA(('IFC4'));",'ENDSEC;','DATA;'
  ];
  let bytes=lines.join('\n').length+'\nENDSEC;\nEND-ISO-10303-21;\n'.length;
  let next=1;
  const add=(entity:string)=>{
    const reference='#'+next++;
    const line=reference+'='+entity+';';
    bytes+=line.length+1; // Serialized STEP is ASCII.
    if(bytes>maxBytes)throw new Error('IFC 文件超过 32 MiB 导出上限');
    lines.push(line);
    return reference;
  };
  const id=(role:string,objectId?:string)=>stepString(globalId(project.id,role,objectId));
  const origin=add('IFCCARTESIANPOINT((0.,0.,0.))');
  const axis=add(`IFCAXIS2PLACEMENT3D(${origin},$,$)`);
  const context=add(`IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-5,${axis},$)`);
  const body=add(`IFCGEOMETRICREPRESENTATIONSUBCONTEXT('Body','Model',*,*,*,*,${context},$,.MODEL_VIEW.,$)`);
  const length=add('IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.)');
  const units=add(`IFCUNITASSIGNMENT((${length}))`);
  const model=add(`IFCPROJECT(${id('project')},$,${stepString(project.name)},$,$,$,$,(${context}),${units})`);
  const placement=(parent='$')=>add(`IFCLOCALPLACEMENT(${parent},${axis})`);
  const sitePlacement=placement();
  const site=add(`IFCSITE(${id('site')},$,'Site',$,$,${sitePlacement},$,$,.ELEMENT.,$,$,$,$,$)`);
  const buildingPlacement=placement(sitePlacement);
  const building=add(`IFCBUILDING(${id('building')},$,'Building',$,$,${buildingPlacement},$,$,.ELEMENT.,$,$,$)`);
  const storeyPlacement=placement(buildingPlacement);
  const storey=add(`IFCBUILDINGSTOREY(${id('storey')},$,'Storey',$,$,${storeyPlacement},$,$,.ELEMENT.,$)`);
  for(const [role,parent,child] of [['site',model,site],['building',site,building],['storey',building,storey]])
    add(`IFCRELAGGREGATES(${id('aggregate:'+role)},$,$,$,${parent},(${child}))`);

  const elements:string[]=[];
  for(const [objectId,parts] of grouped){
    const object=owners.get(objectId)!;
    const items=parts.map(part=>faceSet(part,add));
    const shape=add(`IFCSHAPEREPRESENTATION(${body},'Body','Tessellation',(${items.join(',')}))`);
    const representation=add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${shape}))`);
    const element=add(`IFCBUILDINGELEMENTPROXY(${id('element',objectId)},$,${stepString(object.name)},$,$,${placement(storeyPlacement)},${representation},${stepString(objectId)},.NOTDEFINED.)`);
    elements.push(element);
    const property=(name:string,value:string)=>add(`IFCPROPERTYSINGLEVALUE(${stepString(name)},$,${value},$)`);
    // Source parameters retain their Modra meaning; they do not imply IFC construction semantics.
    const properties=[
      property('ObjectId',`IFCIDENTIFIER(${stepString(objectId)})`),
      property('Kind',`IFCLABEL(${stepString(object.kind)})`),
      property('Color',`IFCLABEL(${stepString(object.color)})`),
      ...Object.entries(object.params).map(([name,value])=>property('Parameter.'+name,`IFCREAL(${real(value)})`))
    ];
    const pset=add(`IFCPROPERTYSET(${id('properties',objectId)},$,'ModraObject',$,(${properties.join(',')}))`);
    add(`IFCRELDEFINESBYPROPERTIES(${id('property-relation',objectId)},$,$,$,(${element}),${pset})`);
  }
  if(elements.length)
    add(`IFCRELCONTAINEDINSPATIALSTRUCTURE(${id('containment')},$,$,$,(${elements.join(',')}),${storey})`);
  return Buffer.from([...lines,'ENDSEC;','END-ISO-10303-21;',''].join('\n'),'ascii');
}
