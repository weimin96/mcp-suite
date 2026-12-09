//! Shared-seam-driven NURBS tessellation for trimmed face wires.
//! Each paired topological halfedge uses the same world-coordinate samples.
//! The interior is evaluated on its own f64 rational surface. This is a
//! numerical surface mesh; it neither mutates source controls nor creates
//! algebraically exact B-rep edges.
use crate::{Bounds,MeshPart,MeshResult,Object,Point};
use crate::nurbs::{world_point,Surface};
use serde::{Deserialize,Serialize};
use std::collections::{HashMap,HashSet};

// Boundary samples are globally shared. Interior edge subdivision is local to
// a face, with coordinated midpoint splits across neighboring triangles.
const BORDER_DIVISIONS:usize=2;
const MAX_EDGE_STEPS:usize=64;
const MAX_VALIDATED_TRIANGLES:usize=29_000;
const MAX_INTERIOR_ROUNDS:usize=16;

#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
pub(super) struct ShellMeshRequest{
    objects:Vec<Object>,
    topology:ShellTopology,
    tolerance:f64,
}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct ShellTopology{
    faces:Vec<ShellFace>,
    loops:Vec<ShellLoop>,
    half_edges:Vec<ShellHalfEdge>,
    edges:Vec<ShellEdge>,
    vertices:Vec<ShellVertex>,
}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct ShellFace{
    id:String,
    object_id:String,
    loop_ids:Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct ShellLoop{
    id:String,
    face_id:String,
    role:String,
    half_edge_ids:Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct ShellHalfEdge{
    id:String,
    face_id:String,
    loop_id:String,
    edge_id:String,
    start_vertex_id:String,
    end_vertex_id:String,
    uv_start:[f64;2],
    uv_end:[f64;2],
}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct ShellEdge{
    id:String,
    status:String,
    half_edge_ids:Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct ShellVertex{
    id:String,
    position:[f64;3],
    source_vertex_ids:Vec<String>,
}
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
pub(super) struct ShellMeshResult{
    mesh:MeshResult,
    shared_boundary_segments:usize,
    max_boundary_chord_error_mm:f64,
    boundary_divisions:usize,
    max_interior_error_mm:f64,
    interior_refinement_rounds:usize,
}

fn dist(a:[f64;3],b:[f64;3])->f64{
    ((a[0]-b[0]).powi(2)+(a[1]-b[1]).powi(2)+(a[2]-b[2]).powi(2)).sqrt()
}
fn lerp3(a:[f64;3],b:[f64;3],t:f64)->[f64;3]{
    [a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t,a[2]+(b[2]-a[2])*t]
}
fn lerp_uv(a:[f64;2],b:[f64;2],t:f64)->[f64;2]{
    if t<=0.{return a;}
    if t>=1.{return b;}
    [a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t]
}
fn uv_edge(edge:&ShellHalfEdge,t:f64)->[f64;2]{
    lerp_uv(edge.uv_start,edge.uv_end,t)
}
fn cross2(a:[f64;2],b:[f64;2],c:[f64;2])->f64{
    (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])
}
fn object_of<'a>(half:&ShellHalfEdge,faces:&HashMap<&str,&ShellFace>,
    objects:&HashMap<&str,&'a Object>)->Result<&'a Object,String>{
    let face=faces.get(half.face_id.as_str()).ok_or("B-rep 面引用不存在")?;
    objects.get(face.object_id.as_str()).copied().ok_or("B-rep 曲面对象不存在".into())
}
fn eval_edge(half:&ShellHalfEdge,t:f64,faces:&HashMap<&str,&ShellFace>,
    objects:&HashMap<&str,&Object>)->Result<[f64;3],String>{
    let object=object_of(half,faces,objects)?;
    let surface=object.nurbs_surface.as_ref().ok_or("B-rep 缺少 NURBS 曲面")?;
    let uv=uv_edge(half,t);
    Ok(world_point(object,surface.at_validated(uv[0],uv[1])?))
}
fn edge_key(a:usize,b:usize)->(usize,usize){
    if a<b{(a,b)}else{(b,a)}
}

#[derive(Clone,Copy)]
struct Vertex{
    uv:[f64;2],
    point:Point,
}
fn surface_at(object:&Object,surface:&Surface,uv:[f64;2])->Result<Point,String>{
    Ok(world_point(object,surface.at_validated(uv[0],uv[1])?).map(|p|p as f32))
}
fn deviation(a:Point,b:Point,real:Point)->f64{
    let halfway=[
        (a[0] as f64+b[0] as f64)*0.5,
        (a[1] as f64+b[1] as f64)*0.5,
        (a[2] as f64+b[2] as f64)*0.5
    ];
    dist(halfway,real.map(|p|p as f64))
}

/** Earcut may elide collinear boundary points. Reinstate *all* points of the
 * canonical shared ring before adaptive refinement. Otherwise two surfaces
 * might accidentally appear closed only because both silently discarded
 * their prescribed intermediate seam samples.
 */
fn restore_seam_vertices(triangles:&mut Vec<[usize;3]>,
    rings:&[Vec<usize>])->Result<(),String>{
    let used=triangles.iter().flat_map(|t|*t).collect::<HashSet<_>>();
    let mut comparisons=0_usize;
    for ring in rings{
        let present=ring.iter().copied().filter(|i|used.contains(i)).collect::<Vec<_>>();
        if present.len()<3{return Err("B-rep 约束修剪环有效顶点不足".into());}
        let positions=ring.iter().enumerate().map(|(offset,&index)|(index,offset))
            .collect::<HashMap<_,_>>();
        for k in 0..present.len(){
            let start=present[k];let end=present[(k+1)%present.len()];
            let mut cursor=(positions[&start]+1)%ring.len();
            let mut missing=Vec::new();
            while ring[cursor]!=end{
                missing.push(ring[cursor]);
                cursor=(cursor+1)%ring.len();
                if missing.len()>ring.len(){return Err("B-rep 边界顶点序列不连续".into());}
            }
            if missing.is_empty(){continue;}
            let mut found=None;
            for (index,triangle) in triangles.iter().enumerate(){
                comparisons+=3;
                if comparisons>2_000_000{
                    return Err("B-rep 保留共享边界样点超过检查预算".into());
                }
                for side in 0..3{
                    let a=triangle[side];let b=triangle[(side+1)%3];
                    if (a==start&&b==end)||(a==end&&b==start){
                        if found.is_some(){
                            return Err("B-rep 采样边意外成为内部共享边".into());
                        }
                        found=Some((index,side,a==start));
                    }
                }
            }
            let (index,side,forward)=found.ok_or("B-rep 约束三角网格丢失原始边界边")?;
            let source=triangles[index];
            let opposite=source[(side+2)%3];
            let mut path=Vec::with_capacity(missing.len()+2);
            path.push(source[side]);
            if forward{path.extend(missing);}else{path.extend(missing.into_iter().rev());}
            path.push(source[(side+1)%3]);
            triangles[index]=[path[0],path[1],opposite];
            for window in path[1..].windows(2){
                triangles.push([window[0],window[1],opposite]);
            }
        }
    }
    if triangles.len()>MAX_VALIDATED_TRIANGLES{
        return Err("B-rep 保留共享边界采样导致三角面超出检查预算".into());
    }
    Ok(())
}

/** Use topology-preserving edge midpoint refinement. Boundary edges are
 * never split: every face has already received the same canonical seam
 * samples. An interior edge is split on both adjacent triangles in one pass.
 * Face-centroid refinement catches interior bulges with nearly straight
 * boundary/chord tests. Each round is verified against f64 surface samples.
 */
fn refine_face(object:&Object,surface:&Surface,vertices:&mut Vec<Vertex>,
    triangles:&mut Vec<[usize;3]>,boundary:&HashSet<(usize,usize)>,
    tolerance:f64)->Result<(usize,f64),String>{
    // The contract for the *interior* is the requested world-space tolerance.
    // Seam sampling already reserves a stricter tolerance/2 on boundaries.
    let target=tolerance;
    let mut final_error=0.;
    for round in 0..=MAX_INTERIOR_ROUNDS{
        let mut candidates=HashSet::<(usize,usize)>::new();
        let mut centers=HashMap::<usize,Vertex>::new();
        let mut visited=HashSet::<(usize,usize)>::new();
        let mut maximum=0_f64;
        for (index,tri) in triangles.iter().enumerate(){
            for side in 0..3{
                let a=tri[side];let b=tri[(side+1)%3];
                let key=edge_key(a,b);
                if !visited.insert(key){continue;}
                let uv=lerp_uv(vertices[a].uv,vertices[b].uv,0.5);
                let real=surface_at(object,surface,uv)?;
                let gap=deviation(vertices[a].point,vertices[b].point,real);
                maximum=maximum.max(gap);
                if gap>target{
                    if boundary.contains(&key){
                        return Err("B-rep 边界弦高误差超过内网格生成容差".into());
                    }
                    candidates.insert(key);
                }
            }
            let uv=[0,1].map(|axis|tri.iter().map(|&vertex|
                vertices[vertex].uv[axis]/3.).sum::<f64>());
            let real=surface_at(object,surface,uv)?;
            let interpolated=[0,1,2].map(|axis|tri.iter().map(|&vertex|
                vertices[vertex].point[axis] as f64/3.).sum::<f64>());
            let gap=dist(interpolated,real.map(|value|value as f64));
            maximum=maximum.max(gap);
            if gap>target{centers.insert(index,Vertex{uv,point:real});}
        }
        if candidates.is_empty()&&centers.is_empty(){
            final_error=maximum;
            return Ok((round,final_error));
        }
        if round>=MAX_INTERIOR_ROUNDS{
            return Err("B-rep NURBS 内部自适应剖分超过 16 轮预算".into());
        }
        let mut midpoint=HashMap::<(usize,usize),usize>::new();
        let mut ordered_candidates=candidates.into_iter().collect::<Vec<_>>();
        ordered_candidates.sort_unstable();
        for (a,b) in ordered_candidates{
            let uv=lerp_uv(vertices[a].uv,vertices[b].uv,0.5);
            let point=surface_at(object,surface,uv)?;
            let next=vertices.len();vertices.push(Vertex{uv,point});
            midpoint.insert((a,b),next);
        }
        let mut updated=Vec::with_capacity(triangles.len()*3);
        for (index,tri) in triangles.iter().enumerate(){
            // Earcut intentionally drops collinear vertices and is unsuitable
            // for red/green refinement. The fixed 1/2/3-edge templates retain
            // *every* midpoint shared with adjacent triangles, without T's.
            let [a,b,c]=*tri;
            let [m0,m1,m2]=[
                midpoint.get(&edge_key(a,b)).copied(),
                midpoint.get(&edge_key(b,c)).copied(),
                midpoint.get(&edge_key(c,a)).copied()
            ];
            match (m0,m1,m2){
                (None,None,None)=>{
                    if let Some(&center)=centers.get(&index){
                        let middle=vertices.len();vertices.push(center);
                        updated.extend([[a,b,middle],[b,c,middle],[c,a,middle]]);
                    }else{updated.push(*tri);}
                },
                (Some(x),None,None)=>updated.extend([[a,x,c],[x,b,c]]),
                (None,Some(y),None)=>updated.extend([[a,b,y],[a,y,c]]),
                (None,None,Some(z))=>updated.extend([[a,b,z],[z,b,c]]),
                (Some(x),Some(y),None)=>updated.extend([[a,x,c],[x,y,c],[x,b,y]]),
                (None,Some(y),Some(z))=>updated.extend([[b,y,a],[y,z,a],[y,c,z]]),
                (Some(x),None,Some(z))=>updated.extend([[c,z,b],[z,x,b],[z,a,x]]),
                (Some(x),Some(y),Some(z))=>updated.extend([
                    [a,x,z],[b,y,x],[c,z,y],[x,y,z]
                ])
            }
        }
        if updated.len()>MAX_VALIDATED_TRIANGLES{
            return Err("B-rep NURBS 自适应三角面超过完整质量检查预算".into());
        }
        *triangles=updated;
        final_error=maximum;
    }
    Ok((MAX_INTERIOR_ROUNDS,final_error))
}
fn push_triangle(part:&mut MeshPart,a:Point,b:Point,c:Point)->Result<(),String>{
    let ab=[b[0]-a[0],b[1]-a[1],b[2]-a[2]];
    let ac=[c[0]-a[0],c[1]-a[1],c[2]-a[2]];
    let raw=[
        ab[1]*ac[2]-ab[2]*ac[1],
        ab[2]*ac[0]-ab[0]*ac[2],
        ab[0]*ac[1]-ab[1]*ac[0]
    ];
    let length=(raw.iter().map(|v|v*v).sum::<f32>()).sqrt();
    if !length.is_finite()||length<=1e-9{
        return Err("B-rep 自适应曲面三角剖分产生退化三角形".into());
    }
    let normal=raw.map(|v|v/length);
    let index=part.positions.len() as u32/3;
    for p in [a,b,c]{
        part.positions.extend(p);
        part.normals.extend(normal);
    }
    part.indices.extend([index,index+1,index+2]);
    Ok(())
}

/// Any validated polygonal trim with an outer loop and optional independent
/// holes can be triangulated here. Surface sampling stays on its own NURBS,
/// while every G0-connected border takes its canonical shared vertices.
pub(super) fn build_shell_mesh(request:&ShellMeshRequest)->Result<ShellMeshResult,String>{
    let topology=&request.topology;
    let tol=request.tolerance;
    if !tol.is_finite()||!(1e-6..=1.).contains(&tol){
        return Err("B-rep 共享边网格生成容差无效".into());
    }
    if !(2..=16).contains(&topology.faces.len())||topology.edges.len()>16000{
        return Err("B-rep 壳体共享边规模超限".into());
    }
    let objects:HashMap<&str,&Object>=request.objects.iter()
        .map(|o|(o.id.as_str(),o)).collect();
    if objects.len()!=request.objects.len(){return Err("B-rep 对象 ID 重复".into());}
    let faces:HashMap<&str,&ShellFace>=topology.faces.iter()
        .map(|face|(face.id.as_str(),face)).collect();
    let halfs:HashMap<&str,&ShellHalfEdge>=topology.half_edges.iter()
        .map(|half|(half.id.as_str(),half)).collect();
    let loops:HashMap<&str,&ShellLoop>=topology.loops.iter()
        .map(|ring|(ring.id.as_str(),ring)).collect();
    let vertices:HashMap<&str,&ShellVertex>=topology.vertices.iter()
        .map(|v|(v.id.as_str(),v)).collect();
    let mut source_vertices=HashMap::<&str,&ShellVertex>::new();
    for vertex in &topology.vertices{
        for source in &vertex.source_vertex_ids{
            if source_vertices.insert(source.as_str(),vertex).is_some(){
                return Err("B-rep 原始顶点重复归属不同的拓扑顶点".into());
            }
        }
    }
    if halfs.len()!=topology.half_edges.len()||
       faces.len()!=topology.faces.len()||
       loops.len()!=topology.loops.len()||
       vertices.len()!=topology.vertices.len(){
        return Err("B-rep 共享拓扑存在重复 ID".into());
    }
    let mut boundary:HashMap<String,Vec<Point>>=HashMap::new();
    let mut steps_by_edge:HashMap<&str,usize>=HashMap::new();
    let mut maximum_error=0_f64;
    let mut maximum_interior_error=0_f64;
    let mut refinement_rounds=0_usize;
    let mut shared_segments=0_usize;
    for edge in &topology.edges{
        if edge.status!="shared"||edge.half_edge_ids.len()!=2{
            return Err("B-rep 共享边尚未闭合，禁止自适应网格生成".into());
        }
        let a=halfs.get(edge.half_edge_ids[0].as_str())
            .ok_or("B-rep 共享边缺少第一半边")?;
        let b=halfs.get(edge.half_edge_ids[1].as_str())
            .ok_or("B-rep 共享边缺少第二半边")?;
        if a.edge_id!=edge.id||b.edge_id!=edge.id||a.face_id==b.face_id{
            return Err("B-rep 共享拓扑半边归属不一致".into());
        }
        let start=source_vertices.get(a.start_vertex_id.as_str())
            .ok_or("B-rep 共享边起点不存在")?;
        let end=source_vertices.get(a.end_vertex_id.as_str())
            .ok_or("B-rep 共享边终点不存在")?;
        let opposite_start=source_vertices.get(b.end_vertex_id.as_str())
            .ok_or("B-rep 共享边反向起点不存在")?;
        let opposite_end=source_vertices.get(b.start_vertex_id.as_str())
            .ok_or("B-rep 共享边反向终点不存在")?;
        if start.id!=opposite_start.id||end.id!=opposite_end.id{
            return Err("B-rep 共享边未反向定向".into());
        }
        let mut steps=1_usize;
        loop{
            let mut worst=0_f64;
            for j in 0..steps{
                let t0=j as f64/steps as f64;
                let t1=(j+1) as f64/steps as f64;
                let tm=(t0+t1)*0.5;
                for half in [*a,*b]{
                    let p=eval_edge(half,t0,&faces,&objects)?;
                    let q=eval_edge(half,t1,&faces,&objects)?;
                    let middle=eval_edge(half,tm,&faces,&objects)?;
                    worst=worst.max(dist(middle,lerp3(p,q,0.5)));
                }
            }
            if worst<=tol*0.5{maximum_error=maximum_error.max(worst);break;}
            if steps>=MAX_EDGE_STEPS{
                return Err("B-rep 共享 NURBS 边曲率超过自适应采样预算".into());
            }
            steps*=2;
        }
        let total=steps*BORDER_DIVISIONS;
        let mut primary=Vec::with_capacity(total+1);
        for j in 0..=total{
            let t=j as f64/total as f64;
            let canonical=if j==0{start.position}else if j==total{end.position}else{
                eval_edge(a,t,&faces,&objects)?
            };
            let first=eval_edge(a,t,&faces,&objects)?;
            let second=eval_edge(b,1.-t,&faces,&objects)?;
            if dist(canonical,first)>tol||dist(canonical,second)>tol{
                return Err("B-rep 共享曲面边界在自适应采样处超过缝合容差".into());
            }
            primary.push(canonical.map(|v|v as f32));
        }
        let opposite=primary.iter().rev().copied().collect::<Vec<_>>();
        boundary.insert(a.id.clone(),primary);
        boundary.insert(b.id.clone(),opposite);
        steps_by_edge.insert(edge.id.as_str(),steps);
        shared_segments+=total;
    }

    let mut mesh_parts=Vec::new();
    let mut bounds:Option<Bounds>=None;
    let mut triangles=0;
    let mut visited=HashSet::new();
    for face in &topology.faces{
        if !visited.insert(&face.object_id){return Err("B-rep 曲面对象重复".into());}
        if face.loop_ids.is_empty()||face.loop_ids.len()>9{
            return Err("B-rep 参数网格必须具有一条外环及至多八条内孔".into());
        }
        let object=objects.get(face.object_id.as_str()).copied()
            .ok_or("B-rep 曲面对象不存在")?;
        if object.kind!="nurbsSurface"||!object.modifiers.is_empty(){
            return Err("B-rep 壳体只能包含独立 NURBS 曲面".into());
        }
        let surface=object.nurbs_surface.as_ref().ok_or("B-rep 曲面定义不存在")?;
        surface.validate()?;
        let mut vertices:Vec<Vertex>=Vec::new();
        let mut holes=Vec::new();
        let mut rings:Vec<Vec<usize>>=Vec::new();
        let mut uv_flat=Vec::new();
        let mut boundary_edges=HashSet::<(usize,usize)>::new();
        let mut seen_edges=HashSet::new();
        for (ring_index,ring_id) in face.loop_ids.iter().enumerate(){
            let ring=loops.get(ring_id.as_str()).ok_or("B-rep 修剪环不存在")?;
            if ring.face_id!=face.id||ring.role!=if ring_index==0{"outer"}else{"hole"}{
                return Err("B-rep 修剪环归属或环次序无效".into());
            }
            let start=vertices.len();
            if ring_index>0{holes.push(start);}
            for id in &ring.half_edge_ids{
                let half=halfs.get(id.as_str()).ok_or("B-rep 修剪环半边不存在")?;
                if half.face_id!=face.id||half.loop_id!=ring.id||
                    !seen_edges.insert(id){return Err("B-rep 修剪环边归属无效".into());}
                let steps=*steps_by_edge.get(half.edge_id.as_str())
                    .ok_or("B-rep 共享半边没有采样方案")?;
                let samples=boundary.get(id).ok_or("B-rep 缝合边采样缺失")?;
                if samples.len()!=steps*BORDER_DIVISIONS+1{
                    return Err("B-rep 共享采样步数无效".into());
                }
                for j in 0..steps*BORDER_DIVISIONS{
                    let t=j as f64/(steps*BORDER_DIVISIONS) as f64;
                    let uv=uv_edge(half,t);
                    vertices.push(Vertex{uv,point:samples[j]});
                    uv_flat.extend(uv);
                }
            }
            let count=vertices.len()-start;
            if count<3||count>8192{return Err("B-rep 修剪环采样顶点数量无效".into());}
            rings.push((start..vertices.len()).collect());
            for index in start..vertices.len(){
                let next=if index+1==vertices.len(){start}else{index+1};
                boundary_edges.insert(edge_key(index,next));
            }
        }
        if vertices.len()>20_000{return Err("B-rep 修剪环采样顶点超过预算".into());}
        let triangulated=earcutr::earcut(&uv_flat,&holes,2)
            .map_err(|e|format!("B-rep 凹面或内孔约束剖分失败：{e}"))?;
        if triangulated.len()<3||triangulated.len()%3!=0{
            return Err("B-rep 凹面或内孔未产生有效三角网格".into());
        }
        let mut face_triangles=triangulated.chunks_exact(3).map(|ids|
            [ids[0],ids[1],ids[2]]).collect::<Vec<_>>();
        restore_seam_vertices(&mut face_triangles,&rings)?;
        let (rounds,interior_error)=refine_face(object,surface,&mut vertices,
            &mut face_triangles,&boundary_edges,tol)?;
        refinement_rounds=refinement_rounds.max(rounds);
        maximum_interior_error=maximum_interior_error.max(interior_error);
        let mut part=MeshPart{
            id:object.id.clone(),name:object.name.clone(),color:object.color.clone(),
            owner_id:None,component:None,floor:None,opacity:None,
            positions:Vec::new(),normals:Vec::new(),indices:Vec::new(),
        };
        for tri in face_triangles{
            let a=vertices[tri[0]].point;
            let b=vertices[tri[1]].point;
            let c=vertices[tri[2]].point;
            let orientation=cross2(vertices[tri[0]].uv,vertices[tri[1]].uv,
                vertices[tri[2]].uv);
            if orientation.abs()<1e-16{
                return Err("B-rep UV 三角网格存在退化面".into());
            }
            // The existing kernel uses dV × dU, opposite to UV CCW.
            if orientation>0.{push_triangle(&mut part,a,c,b)?;}
            else{push_triangle(&mut part,a,b,c)?;}
        }
        for point in part.positions.chunks_exact(3){
            match &mut bounds{
                Some(bound)=>for axis in 0..3{
                    bound.min[axis]=bound.min[axis].min(point[axis]);
                    bound.max[axis]=bound.max[axis].max(point[axis]);
                },
                None=>bounds=Some(Bounds{min:[point[0],point[1],point[2]],
                    max:[point[0],point[1],point[2]]}),
            }
        }
        triangles+=part.indices.len()/3;
        if triangles>MAX_VALIDATED_TRIANGLES{
            return Err("B-rep 自适应壳体网格超过完整质量校验的三角面预算".into());
        }
        mesh_parts.push(part);
    }
    Ok(ShellMeshResult{
        mesh:MeshResult{parts:mesh_parts,triangles,bounds},
        shared_boundary_segments:shared_segments,
        max_boundary_chord_error_mm:maximum_error,
        boundary_divisions:BORDER_DIVISIONS,
        max_interior_error_mm:maximum_interior_error,
        interior_refinement_rounds:refinement_rounds
    })
}
