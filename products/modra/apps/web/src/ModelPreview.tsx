import {useEffect,useMemo} from 'react';
import {Canvas} from '@react-three/fiber';
import {Grid,OrbitControls,PerspectiveCamera} from '@react-three/drei';
import * as THREE from 'three';
import type {MeshPart,MeshResult} from '@modra/shared';

function PreviewPart({part}:{part:MeshPart}){
  const geometry=useMemo(()=>{
    const value=new THREE.BufferGeometry();
    value.setAttribute('position',new THREE.Float32BufferAttribute(part.positions,3));
    if(part.normals.length===part.positions.length)
      value.setAttribute('normal',new THREE.Float32BufferAttribute(part.normals,3));
    else value.computeVertexNormals();
    value.setIndex(part.indices instanceof Uint32Array?
      new THREE.BufferAttribute(part.indices,1):part.indices);
    value.computeBoundingSphere();
    return value;
  },[part]);
  useEffect(()=>()=>geometry.dispose(),[geometry]);
  return <mesh geometry={geometry}>
    <meshStandardMaterial color={part.color} roughness={0.58} metalness={0.08}
      side={THREE.DoubleSide} transparent={Boolean(part.opacity&&part.opacity<1)}
      opacity={part.opacity??1}/>
  </mesh>;
}

export function ModelPreview({mesh,projectId,revision}:{
  mesh:MeshResult;projectId:string;revision:number;
}){
  const bounds=mesh.bounds;
  const center: [number,number,number]=bounds?[
    (bounds.min[0]+bounds.max[0])/2,
    (bounds.min[1]+bounds.max[1])/2,
    (bounds.min[2]+bounds.max[2])/2
  ]:[0,0,0];
  const span=bounds?Math.max(...[0,1,2].map(i=>bounds.max[i]-bounds.min[i]),1):100;
  const distance=Math.max(span*1.9,12);
  const building=span>300;
  return <Canvas key={`${projectId}:${revision}`} dpr={[1,1.5]}
    gl={{antialias:true,alpha:false}}>
    <color attach="background" args={['#171d27']}/>
    <PerspectiveCamera makeDefault position={[center[0]+distance,center[1]+distance*.75,
      center[2]+distance]} fov={44} near={0.05} far={300000}/>
    <ambientLight intensity={1.35}/>
    <directionalLight position={[80,180,90]} intensity={2.2}/>
    <directionalLight position={[-80,50,-60]} intensity={0.5}/>
    <Grid infiniteGrid cellSize={building?50:10} sectionSize={building?200:50}
      sectionThickness={1} cellThickness={0.55} sectionColor="#3f5064"
      cellColor="#293645" fadeDistance={building?Math.max(1400,span*2.5):500}
      fadeStrength={1.5} position={[0,-0.05,0]}/>
    {mesh.parts.map(part=><PreviewPart key={part.id} part={part}/>)}
    <OrbitControls makeDefault target={center} enableDamping dampingFactor={0.12}
      minDistance={Math.max(2,span*.02)} maxDistance={Math.max(4000,span*20)}/>
  </Canvas>;
}
