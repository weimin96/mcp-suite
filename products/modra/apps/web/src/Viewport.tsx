import {useEffect,useMemo,useRef} from 'react';
import {Canvas,ThreeEvent,useFrame,useThree} from '@react-three/fiber';
import {Edges,GizmoHelper,GizmoViewport,Grid,OrbitControls,PerspectiveCamera,TransformControls} from '@react-three/drei';
import * as THREE from 'three';
import type {MeshPart,MeshResult,ModelObject,NativeRenderPlan,TowerLayerKind,Vec3} from '@modra/shared';
import {NativeInstancedParts} from './NativeInstancedParts';

export type GizmoMode='translate'|'rotate'|'scale'|null;
type TransformPatch=Partial<Pick<ModelObject,'position'|'rotation'|'scale'>>;

function Part({part,object,selected,mode,ghost=false,onSelect,onTransform}:{
  part:MeshPart;object:ModelObject;selected:boolean;mode:GizmoMode;ghost?:boolean;
  onSelect:(id:string,component:TowerLayerKind|null,floor:number|null)=>void;
  onTransform:(id:string,patch:TransformPatch)=>void;
}){
  const origin=object.position;
  // Rust applies local scale, then X/Y/Z rotations. This is the ZYX Euler
  // composition convention in Three.js. Undo the baked orientation before
  // putting the mesh under a transformable group at its world-space pivot.
  const orientation=useMemo(()=>new THREE.Euler(
    THREE.MathUtils.degToRad(object.rotation[0]),
    THREE.MathUtils.degToRad(object.rotation[1]),
    THREE.MathUtils.degToRad(object.rotation[2]),
    'ZYX'
  ),[object.rotation[0],object.rotation[1],object.rotation[2]]);
  const geometry=useMemo(()=>{
    const g=new THREE.BufferGeometry();
    g.setAttribute('position',new THREE.Float32BufferAttribute(part.positions,3));
    g.setAttribute('normal',new THREE.Float32BufferAttribute(part.normals,3));
    g.setIndex(part.indices instanceof Uint32Array?
      new THREE.BufferAttribute(part.indices,1):part.indices);
    g.translate(-origin[0],-origin[1],-origin[2]);
    const inverse=new THREE.Quaternion().setFromEuler(orientation).invert();
    g.applyQuaternion(inverse);
    g.computeBoundingSphere();
    return g;
  },[part,origin[0],origin[1],origin[2],orientation]);
  useEffect(()=>()=>geometry.dispose(),[geometry]);
  const click=(event:ThreeEvent<MouseEvent>)=>{
    event.stopPropagation();
    onSelect(part.ownerId??part.id,part.component??null,part.floor??null);
  };
  const opacity=ghost?0.38:part.opacity??1;
  const content=(
    <mesh geometry={geometry} onClick={click}>
      <meshStandardMaterial color={ghost?'#e9ad60':part.color} roughness={0.62} metalness={0.1} side={THREE.DoubleSide}
        transparent={opacity<1} opacity={opacity} depthWrite={opacity>=1}
        emissive={selected?'#174465':'#000000'} emissiveIntensity={selected?0.26:0}/>
      {selected&&object.kind!=='latticeTower'&&<Edges color={ghost?'#ffc67b':'#6fbef5'} threshold={18}/>}
    </mesh>
  );
  const canManipulate=selected&&mode&&(!object.modifiers?.length||mode==='translate')&&
    (object.kind!=='latticeTower'||part.component==='columns');
  if(canManipulate)return <TransformControls mode={mode} position={origin} rotation={orientation}
    size={0.78} space="local" translationSnap={1} rotationSnap={THREE.MathUtils.degToRad(5)} scaleSnap={0.1}
    onMouseUp={event=>{
      const subject=(event?.target as unknown as {object?:THREE.Object3D}|undefined)?.object;
      if(!subject)return;
      const rounded=(v:number)=>Math.round(v*1000)/1000;
      if(mode==='translate'){
        const position:Vec3=[subject.position.x,subject.position.y,subject.position.z].map(rounded) as Vec3;
        if(position.some((value,i)=>Math.abs(value-origin[i])>0.0001))onTransform(object.id,{position});
      }else if(mode==='rotate'){
        const euler=new THREE.Euler().setFromQuaternion(subject.quaternion,'ZYX');
        const rotation:Vec3=[euler.x,euler.y,euler.z].map(v=>rounded(THREE.MathUtils.radToDeg(v))) as Vec3;
        if(rotation.some((value,i)=>Math.abs(value-object.rotation[i])>0.001))onTransform(object.id,{rotation});
      }else if(mode==='scale'){
        const scale:Vec3=[subject.scale.x,subject.scale.y,subject.scale.z]
          .map((factor,i)=>rounded(Math.max(0.001,factor*object.scale[i]))) as Vec3;
        if(scale.some((value,i)=>Math.abs(value-object.scale[i])>0.001))onTransform(object.id,{scale});
      }
    }}>{content}</TransformControls>;
  return <group position={origin} rotation={orientation}>{content}</group>;
}

function ReferencePart({part}:{part:MeshPart}){
  const geometry=useMemo(()=>{
    const result=new THREE.BufferGeometry();
    result.setAttribute('position',new THREE.Float32BufferAttribute(part.positions,3));
    result.setAttribute('normal',new THREE.Float32BufferAttribute(part.normals,3));
    result.setIndex(part.indices instanceof Uint32Array?
      new THREE.BufferAttribute(part.indices,1):part.indices);
    result.computeBoundingSphere();
    return result;
  },[part]);
  useEffect(()=>()=>geometry.dispose(),[geometry]);
  // A reference overlay never participates in native object selection or
  // transform handles; clicking it only prevents an empty-canvas deselect.
  return <mesh geometry={geometry} onClick={event=>event.stopPropagation()}>
    <meshStandardMaterial color={part.color} roughness={0.72} metalness={0.06}
      side={THREE.DoubleSide}/>
  </mesh>;
}

function AutoFrame({bounds,projectId,fitToken}:{  bounds:MeshResult['bounds'];projectId:string;fitToken:number;
}){
  const {size}=useThree();
  const last=useRef({projectId:'',span:0,fitToken:-1,aspect:0});
  const pending=useRef(0);
  useEffect(()=>{
    if(!bounds)return;
    const extent=new THREE.Vector3(
      bounds.max[0]-bounds.min[0],
      bounds.max[1]-bounds.min[1],
      bounds.max[2]-bounds.min[2]
    );
    const span=Math.max(extent.x,extent.y,extent.z,1);
    const previous=last.current;
    const aspect=size.width/Math.max(size.height,1);
    const shouldFit=previous.projectId!==projectId||previous.fitToken!==fitToken||
      span>previous.span*1.8||Math.abs(previous.aspect-aspect)>0.16;
    last.current={
      projectId,span:Math.max(span,previous.projectId===projectId?previous.span:0),
      fitToken,aspect
    };
    if(shouldFit)pending.current=2;
  },[bounds,projectId,fitToken,size.width,size.height]);
  useFrame(({camera,controls,invalidate,size})=>{
    if(!pending.current||!bounds||!(camera instanceof THREE.PerspectiveCamera)||!controls)return;
    // Apply the fit after both the custom camera and OrbitControls have been
    // registered; initial React effects can otherwise target the old camera.
    pending.current--;
    if(pending.current>0)return;
    const center=new THREE.Vector3(
      (bounds.min[0]+bounds.max[0])/2,
      (bounds.min[1]+bounds.max[1])/2,
      (bounds.min[2]+bounds.max[2])/2
    );
    const extent=new THREE.Vector3(
      bounds.max[0]-bounds.min[0],
      bounds.max[1]-bounds.min[1],
      bounds.max[2]-bounds.min[2]
    );
    const aspect=size.width/Math.max(size.height,1);
    camera.aspect=aspect;
    const vAngle=THREE.MathUtils.degToRad(camera.fov);
    const hAngle=2*Math.atan(Math.tan(vAngle/2)*camera.aspect);
    const depth=Math.max(extent.x,extent.z);
    const distance=Math.max(
      (extent.y+depth*0.2)/(2*Math.tan(vAngle/2)),
      (depth+extent.y*0.05)/(2*Math.tan(hAngle/2)),
      30
    )*1.3;
    camera.position.copy(center).addScaledVector(new THREE.Vector3(0.9,0.65,1).normalize(),distance);
    camera.near=Math.max(0.05,distance/10000);
    camera.far=Math.max(300000,distance*20);
    camera.lookAt(center);
    camera.updateProjectionMatrix();
    const orbit=controls as {target?:THREE.Vector3;update?:()=>void}|null;
    if(orbit?.target)orbit.target.copy(center);
    orbit?.update?.();
    invalidate();
  });
  return null;
}

export function Viewport({mesh,ghostMesh,objects,selectedId,selectedComponent,selectedFloor,mode,projectId,fitToken,onSelect,onTransform,nativePlan,referenceMeshes}:{
  mesh:MeshResult|null;ghostMesh:MeshResult|null;objects:ModelObject[];selectedId:string|null;mode:GizmoMode;
  selectedComponent:TowerLayerKind|null;selectedFloor:number|null;
  projectId:string;fitToken:number;
  onSelect:(id:string|null,component?:TowerLayerKind|null,floor?:number|null)=>void;
  onTransform:(id:string,patch:TransformPatch)=>void;
  nativePlan?:Extract<NativeRenderPlan,{mode:'instanced'}>|null;
  referenceMeshes?:Array<{id:string;name:string;mesh:MeshResult}>;
}){
  const byId=new Map(objects.map(o=>[o.id,o]));
  const overlayBounds=useMemo(()=>{
    let result:MeshResult['bounds']=null;
    for(const reference of referenceMeshes??[]){
      const candidate=reference.mesh.bounds;
      if(!candidate)continue;
      if(!result){result={min:[...candidate.min] as Vec3,max:[...candidate.max] as Vec3};continue;}
      for(let axis=0;axis<3;axis++){
        if(candidate.min[axis]<result.min[axis])result.min[axis]=candidate.min[axis];
        if(candidate.max[axis]>result.max[axis])result.max[axis]=candidate.max[axis];
      }
    }
    return result;
  },[referenceMeshes]);
  const nativeBounds=nativePlan?.bounds??mesh?.bounds??null;
  const bounds=(()=>{
    if(!nativeBounds)return overlayBounds;
    if(!overlayBounds)return nativeBounds;
    const min=[...nativeBounds.min] as Vec3,max=[...nativeBounds.max] as Vec3;
    for(let axis=0;axis<3;axis++){
      if(overlayBounds.min[axis]<min[axis])min[axis]=overlayBounds.min[axis];
      if(overlayBounds.max[axis]>max[axis])max[axis]=overlayBounds.max[axis];
    }
    return {min,max};
  })();
  const span=bounds?Math.max(...[0,1,2].map(i=>bounds.max[i]-bounds.min[i])):0;
  const building=span>300;
  return (
    <Canvas dpr={[1,2]} gl={{antialias:true,alpha:false}} onPointerMissed={()=>onSelect(null)}>
      <color attach="background" args={['#171d27']}/>
      <PerspectiveCamera makeDefault position={[145,135,160]} fov={44} near={0.1} far={300000}/>
      <ambientLight intensity={1.45}/>
      <directionalLight position={[80,180,90]} intensity={2.4}/>
      <directionalLight position={[-80,50,-60]} intensity={0.55}/>
      <Grid infiniteGrid cellSize={building?50:10} sectionSize={building?200:50}
        sectionThickness={1} cellThickness={0.55}
        sectionColor="#3f5064" cellColor="#293645"
        fadeDistance={building?Math.max(1400,span*2.5):500} fadeStrength={1.5}
        position={[0,-0.05,0]}/>
      {nativePlan&&<NativeInstancedParts plan={nativePlan} selectedId={selectedId}
        mode={mode} onSelect={id=>onSelect(id)} onTransform={onTransform}/>}
      {!nativePlan&&mesh?.parts.map(part=>{
        const owner=byId.get(part.ownerId??part.id);
        if(!owner)return null;
        return <Part key={part.id} part={part} object={owner}
          selected={selectedId===owner.id&&(!selectedComponent||part.component===selectedComponent)&&
            (selectedFloor===null||part.floor===selectedFloor)}
          mode={selectedComponent?null:mode} onSelect={onSelect} onTransform={onTransform}/>;
      })}
      {ghostMesh?.parts.map(part=>byId.has(part.ownerId??part.id)&&<Part key={'tool-'+part.id} part={part} ghost
        selected={selectedId===(part.ownerId??part.id)} object={byId.get(part.ownerId??part.id)!} mode={mode}
        onSelect={onSelect} onTransform={onTransform}/>)}
      {referenceMeshes?.map(reference=>reference.mesh.parts.map(part=>
        <ReferencePart key={'ifc-'+reference.id+'-'+part.id} part={part}/>))}
      <OrbitControls makeDefault enableDamping dampingFactor={0.12} minDistance={5} maxDistance={4000}/>
      <AutoFrame bounds={bounds} projectId={projectId} fitToken={fitToken}/>
      <GizmoHelper alignment="bottom-right" margin={[84,74]}>
        <GizmoViewport labelColor="#f0f4f8" axisHeadScale={0.85}/>
      </GizmoHelper>
    </Canvas>
  );
}
