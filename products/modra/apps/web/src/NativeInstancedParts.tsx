import {useEffect,useLayoutEffect,useMemo,useRef} from 'react';
import {ThreeEvent} from '@react-three/fiber';
import {Edges,TransformControls} from '@react-three/drei';
import * as THREE from 'three';
import type {MeshPart,NativeRenderPlan,Vec3} from '@modra/shared';

type Plan=Extract<NativeRenderPlan,{mode:'instanced'}>;
type Instance=Plan['instances'][number];
type Mode='translate'|'rotate'|'scale'|null;
type TransformPatch=Partial<Pick<Instance,'position'|'rotation'|'scale'>>;

/** Vertices are in the geometry definition's local coordinates, uploaded
 * only once per template. Shared scene nodes require per-instance matrices
 * and colors, not per-object BufferGeometries or world-baked vertex copies.
 */
function useTemplateGeometry(part:MeshPart){
  const geometry=useMemo(()=>{
    const g=new THREE.BufferGeometry();
    g.setAttribute('position',new THREE.Float32BufferAttribute(part.positions,3));
    g.setAttribute('normal',new THREE.Float32BufferAttribute(part.normals,3));
    g.setIndex(part.indices instanceof Uint32Array?
      new THREE.BufferAttribute(part.indices,1):part.indices);
    g.computeBoundingSphere();
    return g;
  },[part]);
  useEffect(()=>()=>geometry.dispose(),[geometry]);
  return geometry;
}
function orientation(instance:Instance){
  return new THREE.Euler(
    THREE.MathUtils.degToRad(instance.rotation[0]),
    THREE.MathUtils.degToRad(instance.rotation[1]),
    THREE.MathUtils.degToRad(instance.rotation[2]),'ZYX'
  );
}

function InstanceBatch({template,instances,onSelect}:{
  template:MeshPart;instances:Instance[];onSelect:(id:string)=>void;
}){
  const geometry=useTemplateGeometry(template);
  const ref=useRef<THREE.InstancedMesh|null>(null);
  useLayoutEffect(()=>{
    const mesh=ref.current;
    if(!mesh)return;
    const dummy=new THREE.Object3D();
    for(const [index,instance] of instances.entries()){
      dummy.position.fromArray(instance.position);
      dummy.rotation.copy(orientation(instance));
      dummy.scale.fromArray(instance.scale);
      dummy.updateMatrix();
      mesh.setMatrixAt(index,dummy.matrix);
      mesh.setColorAt(index,new THREE.Color(instance.color));
    }
    mesh.instanceMatrix.needsUpdate=true;
    if(mesh.instanceColor)mesh.instanceColor.needsUpdate=true;
    mesh.computeBoundingSphere();
  },[instances,geometry]);
  if(instances.length===0)return null;
  const click=(event:ThreeEvent<MouseEvent>)=>{
    if(event.instanceId===undefined)return;
    const owner=instances[event.instanceId];
    if(!owner)return;
    event.stopPropagation();
    onSelect(owner.id);
  };
  return <instancedMesh ref={ref} args={[geometry,undefined,instances.length]}
    onClick={click} frustumCulled>
    <meshStandardMaterial color="#ffffff" roughness={0.62} metalness={0.1}
      side={THREE.DoubleSide}/>
  </instancedMesh>;
}

/** The selected instance uses one editable mesh, removed from its instanced
 * batch to prevent z-fighting. Its transform is committed as scene metadata;
 * no shared geometry is mutated by the gizmo.
 */
function SelectedInstance({instance,part,mode,onSelect,onTransform}:{
  instance:Instance;part:MeshPart;mode:Mode;
  onSelect:(id:string)=>void;
  onTransform:(id:string,patch:TransformPatch)=>void;
}){
  const geometry=useTemplateGeometry(part);
  const euler=useMemo(()=>orientation(instance),[instance]);
  const content=<mesh geometry={geometry} onClick={event=>{
    event.stopPropagation();onSelect(instance.id);
  }}>
    <meshStandardMaterial color={instance.color} roughness={0.62} metalness={0.1}
      side={THREE.DoubleSide} emissive="#174465" emissiveIntensity={0.26}/>
    <Edges color="#6fbef5" threshold={18}/>
  </mesh>;
  if(!mode)return <group position={instance.position} rotation={euler}
    scale={instance.scale}>{content}</group>;
  const rounded=(value:number)=>Math.round(value*1000)/1000;
  return <TransformControls mode={mode} position={instance.position}
    rotation={euler} scale={instance.scale} space="local" size={0.78}
    translationSnap={1} rotationSnap={THREE.MathUtils.degToRad(5)}
    scaleSnap={0.1}
    onMouseUp={event=>{
      const target=(event?.target as unknown as {object?:THREE.Object3D}|undefined)?.object;
      if(!target)return;
      if(mode==='translate'){
        const position=target.position.toArray().map(rounded) as Vec3;
        if(position.some((v,i)=>Math.abs(v-instance.position[i])>0.0001))
          onTransform(instance.id,{position});
      }else if(mode==='rotate'){
        const rotation=new THREE.Euler().setFromQuaternion(target.quaternion,'ZYX');
        const values=[rotation.x,rotation.y,rotation.z]
          .map(v=>rounded(THREE.MathUtils.radToDeg(v))) as Vec3;
        if(values.some((v,i)=>Math.abs(v-instance.rotation[i])>0.001))
          onTransform(instance.id,{rotation:values});
      }else{
        const scale=target.scale.toArray().map(v=>
          rounded(Math.max(0.001,v))) as Vec3;
        if(scale.some((v,i)=>Math.abs(v-instance.scale[i])>0.001))
          onTransform(instance.id,{scale});
      }
    }}>{content}</TransformControls>;
}

export function NativeInstancedParts({plan,selectedId,mode,onSelect,onTransform}:{
  plan:Plan;selectedId:string|null;mode:Mode;
  onSelect:(id:string)=>void;
  onTransform:(id:string,patch:TransformPatch)=>void;
}){
  const selected=plan.instances.find(instance=>instance.id===selectedId);
  const template=plan.templates.find(item=>item.id===selected?.templateId);
  return <>
    {plan.templates.map(({id,part})=>
      <InstanceBatch key={id} template={part}
        instances={plan.instances.filter(instance=>
          instance.templateId===id&&instance.id!==selectedId)}
        onSelect={onSelect}/>)}
    {selected&&template&&<SelectedInstance key={selected.id} instance={selected}
      part={template.part} mode={mode} onSelect={onSelect}
      onTransform={onTransform}/>}
  </>;
}
