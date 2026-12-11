//! Rational B-spline geometry: f64 homogeneous de Boor evaluation.
//! Control nets are canonical. Tessellation is only for preview/mesh export,
//! not a replacement for the parametric curve or surface.
use serde::Deserialize;
#[cfg(not(target_arch = "wasm32"))]
use serde::Serialize;
use std::collections::{HashMap,HashSet};
use super::{cross, norm, subtract, Builder, MeshPart, Object, Point};

#[derive(Clone,Deserialize)]
pub(super) struct Control {
    pub point:[f64;3],
    pub weight:f64,
}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
pub(super) struct Curve {
    pub degree:usize,
    pub knots:Vec<f64>,
    pub controls:Vec<Control>,
}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
pub(super) struct Surface {
    pub degree_u:usize,
    pub degree_v:usize,
    pub knots_u:Vec<f64>,
    pub knots_v:Vec<f64>,
    /// [u][v] grid: u axis indexes rows.
    pub controls:Vec<Vec<Control>>,
    #[serde(default)]
    pub trim_loops:Vec<TrimLoop>,
}
#[derive(Deserialize)]
pub(super) struct TrimVertex{
    id:String,
    uv:[f64;2],
}
#[derive(Deserialize)]
pub(super) struct TrimLoop{
    id:String,
    role:String,
    vertices:Vec<TrimVertex>,
}
type Homogeneous=[f64;4];
fn homogeneous(control:&Control)->Homogeneous{
    [control.point[0]*control.weight,control.point[1]*control.weight,
        control.point[2]*control.weight,control.weight]
}
fn validate_axis(count:usize,degree:usize,knots:&[f64])->Result<(),String>{
    if count<2||count>24||degree<1||degree>5||degree>=count
        ||knots.len()!=count+degree+1{
        return Err("NURBS 次数、控制点数量或节点数无效".into());
    }
    if knots.iter().any(|k|!k.is_finite())||
        knots.windows(2).any(|k|k[0]>k[1])||
        knots[count]<=knots[degree]{
        return Err("NURBS 节点向量必须非递减且参数区间非空".into());
    }
    if (0..=degree).any(|i|
        knots[i]!=knots[degree]||knots[count+i]!=knots[count]){
        return Err("当前仅支持两端夹持的 NURBS".into());
    }
    let mut i=degree+1;
    while i<count{
        let mut j=i+1;
        while j<count&&knots[i]==knots[j]{j+=1;}
        if j-i>degree{return Err("NURBS 内部节点重复次数过高".into());}
        i=j;
    }
    Ok(())
}
fn validate_control(controls:&[Control])->Result<(),String>{
    if controls.iter().any(|c|c.weight<0.01||c.weight>100.||
        !c.weight.is_finite()||c.point.iter().any(|p|!p.is_finite()||p.abs()>100000.)){
        return Err("NURBS 控制点坐标或权重无效".into());
    }
    Ok(())
}
impl Curve{
    pub(super) fn validate(&self)->Result<(),String>{
        validate_axis(self.controls.len(),self.degree,&self.knots)?;
        validate_control(&self.controls)
    }
    pub(super) fn at(&self,u:f64)->Result<[f64;3],String>{
        self.validate()?;
        let values=self.controls.iter().map(homogeneous).collect::<Vec<_>>();
        project(de_boor(&values,self.degree,&self.knots,u)?)
    }
}
impl Surface{
    pub(super) fn validate(&self)->Result<(),String>{
        let width=self.controls.len();
        let height=self.controls.first().map_or(0,Vec::len);
        if width>16||height>16||self.controls.iter().any(|row|row.len()!=height){
            return Err("NURBS 曲面必须是最多 16×16 的规则控制网".into());
        }
        validate_axis(width,self.degree_u,&self.knots_u)?;
        validate_axis(height,self.degree_v,&self.knots_v)?;
        for row in &self.controls {validate_control(row)?;}
        validate_trims(self)?;
        Ok(())
    }
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn at(&self,u:f64,v:f64)->Result<[f64;3],String>{
        self.validate()?;
        self.at_validated(u,v)
    }
    pub(super) fn at_validated(&self,u:f64,v:f64)->Result<[f64;3],String>{
        let mut intermediate=Vec::with_capacity(self.controls[0].len());
        for j in 0..self.controls[0].len(){
            let column=self.controls.iter()
                .map(|row|homogeneous(&row[j])).collect::<Vec<_>>();
            intermediate.push(de_boor(&column,self.degree_u,&self.knots_u,u)?);
        }
        project(de_boor(&intermediate,self.degree_v,&self.knots_v,v)?)
    }
}

fn cross2(a:[f64;2],b:[f64;2],c:[f64;2])->f64{
    (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])
}
fn area(poly:&[[f64;2]])->f64{
    poly.iter().enumerate().map(|(i,a)|{
        let b=poly[(i+1)%poly.len()];
        a[0]*b[1]-b[0]*a[1]
    }).sum::<f64>()/2.
}
fn on_segment(a:[f64;2],b:[f64;2],p:[f64;2],eps:f64)->bool{
    cross2(a,b,p).abs()<=eps*eps&&
        p[0]>=a[0].min(b[0])-eps&&p[0]<=a[0].max(b[0])+eps&&
        p[1]>=a[1].min(b[1])-eps&&p[1]<=a[1].max(b[1])+eps
}
fn segments_intersect(a:[f64;2],b:[f64;2],c:[f64;2],d:[f64;2],eps:f64)->bool{
    let ab1=cross2(a,b,c);let ab2=cross2(a,b,d);
    let cd1=cross2(c,d,a);let cd2=cross2(c,d,b);
    let opposite=|x:f64,y:f64|(x>eps*eps&&y< -eps*eps)||(x< -eps*eps&&y>eps*eps);
    (opposite(ab1,ab2)&&opposite(cd1,cd2))||
        on_segment(a,b,c,eps)||on_segment(a,b,d,eps)||
        on_segment(c,d,a,eps)||on_segment(c,d,b,eps)
}
fn strictly_inside(point:[f64;2],ring:&[[f64;2]],eps:f64)->bool{
    let mut winding=0;
    for i in 0..ring.len(){
        let a=ring[i];let b=ring[(i+1)%ring.len()];
        if on_segment(a,b,point,eps){return false;}
        if a[1]<=point[1]&&b[1]>point[1]&&cross2(a,b,point)>0.{winding+=1;}
        if a[1]>point[1]&&b[1]<=point[1]&&cross2(a,b,point)<0.{winding-=1;}
    }
    winding!=0
}
fn rings_separate(a:&[[f64;2]],b:&[[f64;2]],eps:f64)->bool{
    (0..a.len()).all(|i|(0..b.len()).all(|j|
        !segments_intersect(a[i],a[(i+1)%a.len()],b[j],b[(j+1)%b.len()],eps)))
}
fn validate_trims(surface:&Surface)->Result<(),String>{
    if surface.trim_loops.is_empty(){return Ok(());}
    if surface.trim_loops.len()>9{return Err("修剪环数量超出限制".into());}
    let u0=surface.knots_u[surface.degree_u];
    let u1=surface.knots_u[surface.controls.len()];
    let v0=surface.knots_v[surface.degree_v];
    let v1=surface.knots_v[surface.controls[0].len()];
    let eps=(u1-u0).max(v1-v0).mul_add(1e-9,0.).max(1e-11);
    let min_area=((u1-u0)*(v1-v0)*1e-10).max(1e-16);
    let mut loops=HashSet::new();let mut vertices=HashSet::new();let mut rings=Vec::new();
    for (index,ring) in surface.trim_loops.iter().enumerate(){
        if ring.role!=if index==0{"outer"}else{"hole"} {
            return Err("修剪边界必须先外环后内孔".into());
        }
        if !loops.insert(&ring.id){return Err("修剪环 ID 重复".into());}
        if !(3..=32).contains(&ring.vertices.len()){
            return Err("修剪环顶点数必须在 3 到 32 之间".into());
        }
        let coords=ring.vertices.iter().map(|v|{
            if !vertices.insert(&v.id){return Err("修剪顶点 ID 重复".to_string());}
            let [u,vv]=v.uv;
            if !u.is_finite()||!vv.is_finite()||
                u<u0||u>u1||vv<v0||vv>v1{
                return Err("修剪顶点超出曲面节点参数域".to_string());
            }
            Ok([u,vv])
        }).collect::<Result<Vec<_>,String>>()?;
        let a=area(&coords);
        if a.abs()<=min_area||if index==0{a<=0.}else{a>=0.}{
            return Err("修剪环面积、方向或环次序无效".into());
        }
        for i in 0..coords.len(){
            let first=coords[i];let second=coords[(i+1)%coords.len()];
            if first[0].hypot(first[1]).is_nan()||
                (first[0]-second[0]).hypot(first[1]-second[1])<=eps{
                return Err("修剪环具有重复相邻顶点".into());
            }
            for j in i+1..coords.len(){
                if j==i+1||(i==0&&j==coords.len()-1){continue;}
                if segments_intersect(first,second,coords[j],coords[(j+1)%coords.len()],eps){
                    return Err("修剪环存在自交".into());
                }
            }
        }
        rings.push(coords);
    }
    for i in 1..rings.len(){
        if !rings[i].iter().all(|p|strictly_inside(*p,&rings[0],eps))||
            !rings_separate(&rings[i],&rings[0],eps){
            return Err("修剪内孔未完全位于外环内部".into());
        }
        for j in 1..i{
            if !rings_separate(&rings[i],&rings[j],eps)||
                strictly_inside(rings[i][0],&rings[j],eps)||
                strictly_inside(rings[j][0],&rings[i],eps){
                return Err("修剪内孔交叉、重叠或嵌套".into());
            }
        }
    }
    Ok(())
}
fn de_boor(controls:&[Homogeneous],degree:usize,knots:&[f64],t:f64)
    ->Result<Homogeneous,String>{
    let count=controls.len();
    let minimum=knots[degree];
    let maximum=knots[count];
    if !t.is_finite()||t<minimum||t>maximum{return Err("NURBS 参数超出节点域".into());}
    let span=if t==maximum{count-1}else{
        (degree..count).find(|&i|t>=knots[i]&&t<knots[i+1])
            .ok_or("找不到有效的 NURBS 节点区间")?
    };
    let mut values=(0..=degree).map(|i|controls[span-degree+i])
        .collect::<Vec<_>>();
    for r in 1..=degree{
        for j in (r..=degree).rev(){
            let i=span-degree+j;
            let denominator=knots[i+degree+1-r]-knots[i];
            let ratio=if denominator==0.{0.}else{(t-knots[i])/denominator};
            for component in 0..4{
                values[j][component]=(1.-ratio)*values[j-1][component]
                    +ratio*values[j][component];
            }
        }
    }
    Ok(values[degree])
}
fn project(p:Homogeneous)->Result<[f64;3],String>{
    if p[3]<=0.||!p.iter().all(|v|v.is_finite()){
        return Err("NURBS 有理分母无效".into());
    }
    Ok([p[0]/p[3],p[1]/p[3],p[2]/p[3]])
}
fn to_mesh_point(point:[f64;3])->Point{point.map(|axis|axis as f32)}
#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone,Serialize)]
#[serde(rename_all="camelCase")]
pub(super) struct BoundarySample{
    edge_id:String,
    #[serde(skip_serializing_if="Option::is_none")]
    parent_edge_id:Option<String>,
    object_id:String,
    face_id:String,
    loop_id:String,
    loop_role:String,
    start_vertex_id:String,
    end_vertex_id:String,
    uv_start:[f64;2],
    uv_end:[f64;2],
    positions:Vec<[f64;3]>,
    normals:Vec<Option<[f64;3]>>,
}
#[cfg(not(target_arch = "wasm32"))]
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
pub(super) struct BoundaryResponse{
    samples:Vec<BoundarySample>,
    source_edge_count:usize,
    virtual_cuts:usize,
}
#[cfg(not(target_arch = "wasm32"))]
fn vec3_cross(a:[f64;3],b:[f64;3])->[f64;3]{
    [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]]
}
#[cfg(not(target_arch = "wasm32"))]
fn vec3_sub(a:[f64;3],b:[f64;3])->[f64;3]{
    [a[0]-b[0],a[1]-b[1],a[2]-b[2]]
}
#[cfg(not(target_arch = "wasm32"))]
fn vec3_normal(v:[f64;3])->Option<[f64;3]>{
    let length=v.iter().map(|x|x*x).sum::<f64>().sqrt();
    if length<1e-12||!length.is_finite(){return None;}
    Some(v.map(|x|x/length))
}
#[cfg(not(target_arch = "wasm32"))]
pub(super) fn world_point(object:&Object,local:[f64;3])->[f64;3]{
    let [x,y,z]=local;
    let [x,y,z]=[x*object.scale[0] as f64,y*object.scale[1] as f64,z*object.scale[2] as f64];
    let [rx,ry,rz]=object.rotation.map(|v|(v as f64).to_radians());
    let (sx,cx)=rx.sin_cos();let (sy,cy)=ry.sin_cos();let (sz,cz)=rz.sin_cos();
    let (y,z)=(y*cx-z*sx,y*sx+z*cx);
    let (x,z)=(x*cy+z*sy,-x*sy+z*cy);
    let (x,y)=(x*cz-y*sz,x*sz+y*cz);
    [x+object.position[0] as f64,y+object.position[1] as f64,z+object.position[2] as f64]
}
#[cfg(not(target_arch = "wasm32"))]
fn boundary_normal(object:&Object,surface:&Surface,uv:[f64;2])->Result<Option<[f64;3]>,String>{
    let bounds=[
        [surface.knots_u[surface.degree_u],surface.knots_u[surface.controls.len()]],
        [surface.knots_v[surface.degree_v],surface.knots_v[surface.controls[0].len()]],
    ];
    let mut tangents=[[0.;3];2];
    for axis in 0..2{
        let step=(bounds[axis][1]-bounds[axis][0])*1e-5;
        let a=(uv[axis]-step).max(bounds[axis][0]);
        let b=(uv[axis]+step).min(bounds[axis][1]);
        if b<=a{return Ok(None);}
        let mut uv0=uv;uv0[axis]=a;
        let mut uv1=uv;uv1[axis]=b;
        let at0=world_point(object,surface.at_validated(uv0[0],uv0[1])?);
        let at1=world_point(object,surface.at_validated(uv1[0],uv1[1])?);
        tangents[axis]=vec3_sub(at1,at0);
    }
    // The mesh preview follows +dV × +dU, so normals agree with exported faces.
    Ok(vec3_normal(vec3_cross(tangents[1],tangents[0])))
}
/** Interpolated UV coordinates must stay *inside* their knot interval, even
 * at a fixed axis (a=b). The weighted-sum form can round 20*(1-t)+20*t to
 * 20+1 ULP and incorrectly reject a valid clamped NURBS boundary. */
#[cfg(not(target_arch = "wasm32"))]
fn lerp_param(a:f64,b:f64,t:f64)->f64{
    if t<=0.{return a;}
    if t>=1.{return b;}
    (a+(b-a)*t).clamp(a.min(b),a.max(b))
}
#[cfg(not(target_arch = "wasm32"))]
pub(super) fn sample_boundaries(objects:&[Object],selected:&[String])
    ->Result<Vec<BoundarySample>,String>{
    if selected.len()<2||selected.len()>16{return Err("B-rep 壳体需要 2 至 16 个曲面".into());}
    let mut results=Vec::new();
    let mut budget=0_usize;
    for id in selected{
        let object=objects.iter().find(|o|o.id==*id).ok_or("B-rep 曲面对象不存在")?;
        if object.kind!="nurbsSurface"{return Err("B-rep 壳体只能包含 NURBS 曲面".into());}
        let surface=object.nurbs_surface.as_ref().ok_or("NURBS 曲面参数不存在")?;
        surface.validate()?;
        let rings=if surface.trim_loops.is_empty(){
            let u0=surface.knots_u[surface.degree_u];
            let u1=surface.knots_u[surface.controls.len()];
            let v0=surface.knots_v[surface.degree_v];
            let v1=surface.knots_v[surface.controls[0].len()];
            vec![TrimLoop{id:object.id.clone()+":domain",role:"outer".into(),
                vertices:[[u0,v0],[u1,v0],[u1,v1],[u0,v1]].iter().enumerate()
                    .map(|(index,&uv)|TrimVertex{
                        id:object.id.clone()+":domain:v"+&index.to_string(),uv
                    }).collect()}]
        }else{
            surface.trim_loops.iter().map(|loop_item|TrimLoop{
                id:loop_item.id.clone(),role:loop_item.role.clone(),
                vertices:loop_item.vertices.iter().map(|v|TrimVertex{
                    id:v.id.clone(),uv:v.uv
                }).collect()
            }).collect()
        };
        for ring in rings{
            for i in 0..ring.vertices.len(){
                budget+=9;
                if budget>16000{return Err("B-rep 壳体边界采样预算超限".into());}
                let a=&ring.vertices[i];
                let b=&ring.vertices[(i+1)%ring.vertices.len()];
                let mut positions=Vec::with_capacity(9);
                for j in 0..=8{
                    let t=j as f64/8.;
                    let uv=[lerp_param(a.uv[0],b.uv[0],t),
                        lerp_param(a.uv[1],b.uv[1],t)];
                    positions.push(world_point(object,surface.at_validated(uv[0],uv[1])?));
                }
                let mut normals=Vec::with_capacity(3);
                for t in [0.25,0.5,0.75]{
                    let uv=[lerp_param(a.uv[0],b.uv[0],t),
                        lerp_param(a.uv[1],b.uv[1],t)];
                    normals.push(boundary_normal(object,surface,uv)?);
                }
                results.push(BoundarySample{
                    edge_id:ring.id.clone()+":edge:"+&a.id,
                    parent_edge_id:None,
                    object_id:object.id.clone(),face_id:object.id.clone()+":face",
                    loop_id:ring.id.clone(),loop_role:ring.role.clone(),
                    start_vertex_id:a.id.clone(),end_vertex_id:b.id.clone(),
                    uv_start:a.uv,uv_end:b.uv,
                    positions,normals
                });
            }
        }
    }
    Ok(results)
}

#[cfg(not(target_arch = "wasm32"))]
fn boundary_uv(sample:&BoundarySample,t:f64)->[f64;2]{
    [lerp_param(sample.uv_start[0],sample.uv_end[0],t),
     lerp_param(sample.uv_start[1],sample.uv_end[1],t)]
}
#[cfg(not(target_arch = "wasm32"))]
fn point_on_boundary(object:&Object,surface:&Surface,sample:&BoundarySample,t:f64)
    ->Result<[f64;3],String>{
    let uv=boundary_uv(sample,t);
    Ok(world_point(object,surface.at_validated(uv[0],uv[1])?))
}
#[cfg(not(target_arch = "wasm32"))]
fn vec3_distance_sq(a:[f64;3],b:[f64;3])->f64{
    a.iter().zip(b).map(|(x,y)|(x-y)*(x-y)).sum()
}

/** Invert a source UV boundary segment numerically in world-space. First
 * bracket the closest parameter among 33 f64 evaluations, then minimize the
 * squared Euclidean residual inside its neighboring interval. This handles
 * *curved*, rational NURBS edges and arbitrary knot-space parameter domains.
 * A 1D local minimum is only a candidate: all 9 samples of the derived
 * child edge must still pass the independent cross-face G0 seam test.
 * This is numerical projection, not exact algebraic curve intersection.
 */
#[cfg(not(target_arch = "wasm32"))]
fn project_endpoint(object:&Object,surface:&Surface,sample:&BoundarySample,
    target:[f64;3])->Result<(f64,f64),String>{
    const GRID:usize=32;
    let mut best_i=0;
    let mut best_distance=f64::INFINITY;
    for i in 0..=GRID{
        let t=i as f64/GRID as f64;
        let point=if i%4==0{sample.positions[i/4]}else{
            point_on_boundary(object,surface,sample,t)?
        };
        let d=vec3_distance_sq(point,target);
        if d<best_distance{best_distance=d;best_i=i;}
    }
    let mut lo=(best_i.saturating_sub(1)) as f64/GRID as f64;
    let mut hi=(best_i+1).min(GRID) as f64/GRID as f64;
    const GOLDEN:f64=0.6180339887498949;
    let mut left=hi-GOLDEN*(hi-lo);
    let mut right=lo+GOLDEN*(hi-lo);
    let mut dl=vec3_distance_sq(point_on_boundary(object,surface,sample,left)?,target);
    let mut dr=vec3_distance_sq(point_on_boundary(object,surface,sample,right)?,target);
    for _ in 0..40{
        if dl<=dr{
            hi=right;right=left;dr=dl;
            left=hi-GOLDEN*(hi-lo);
            dl=vec3_distance_sq(point_on_boundary(object,surface,sample,left)?,target);
        }else{
            lo=left;left=right;dl=dr;
            right=lo+GOLDEN*(hi-lo);
            dr=vec3_distance_sq(point_on_boundary(object,surface,sample,right)?,target);
        }
    }
    let t=(lo+hi)*0.5;
    let residual=vec3_distance_sq(point_on_boundary(object,surface,sample,t)?,target).sqrt();
    Ok((t,residual))
}

/** Virtual parametric edge splitting for unmatched T junctions. The original
 * source wire and surface controls remain authoritative. Each child is
 * evaluated again by the f64 rational kernel, including its surface normals
 * at the correct child parameter. No 3D chord interpolation or invented G1.
 * Candidate endpoints are filtered by sample bounds, but true geometry is
 * always re-evaluated for projection and seam verification.
 */
#[cfg(not(target_arch = "wasm32"))]
pub(super) fn split_boundaries(objects:&[Object],samples:Vec<BoundarySample>,
    tolerance:f64)->Result<BoundaryResponse,String>{
    if !tolerance.is_finite()||!(1e-6..=1.).contains(&tolerance){
        return Err("B-rep 壳体的缝合容差必须为 1e-6 至 1 mm".into());
    }
    let source_edge_count=samples.len();
    let endpoints=samples.iter().flat_map(|sample|[
        (sample.object_id.as_str(),sample.start_vertex_id.as_str(),sample.positions[0]),
        (sample.object_id.as_str(),sample.end_vertex_id.as_str(),sample.positions[8])
    ]).collect::<Vec<_>>();
    let mut result=Vec::new();
    let mut virtual_cuts=0;
    for sample in &samples{
        let object=objects.iter().find(|o|o.id==sample.object_id)
            .ok_or("B-rep 曲面对象不存在")?;
        let surface=object.nurbs_surface.as_ref().ok_or("NURBS 曲面参数不存在")?;
        let length=sample.positions.windows(2)
            .map(|window|vec3_distance_sq(window[0],window[1]).sqrt())
            .sum::<f64>();
        if length<=2.*tolerance{result.push(sample.clone());continue;}
        let mut bounds=[[f64::INFINITY;3],[f64::NEG_INFINITY;3]];
        for p in &sample.positions{
            for axis in 0..3{
                bounds[0][axis]=bounds[0][axis].min(p[axis]);
                bounds[1][axis]=bounds[1][axis].max(p[axis]);
            }
        }
        let pad=tolerance+sample.positions.windows(2).map(|window|
            vec3_distance_sq(window[0],window[1]).sqrt()
        ).fold(0_f64,f64::max);
        let mut hits:Vec<(f64,String)>=Vec::new();
        for (other_id,vertex_id,point) in &endpoints{
            if *other_id==sample.object_id{continue;}
            if (0..3).any(|axis|point[axis]<bounds[0][axis]-pad||
                point[axis]>bounds[1][axis]+pad){continue;}
            let (t,residual)=project_endpoint(object,surface,sample,*point)?;
            // Exclude neighborhoods of source endpoints by param and length.
            // A projected corner at t=0 or 1 is NOT a T junction.
            let inset=(tolerance/length).max(1e-8);
            if residual>tolerance||t<=inset||t>=1.-inset{continue;}
            let source=serde_json::to_string(&(other_id,vertex_id))
                .map_err(|e|e.to_string())?;
            hits.push((t,sample.edge_id.clone()+":cut:"+&source));
        }
        if hits.is_empty(){result.push(sample.clone());continue;}
        hits.sort_by(|a,b|a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        let mut cuts:Vec<(f64,String)>=Vec::new();
        for (t,id) in hits{
            if let Some(previous)=cuts.last_mut(){
                if (t-previous.0)*length<=tolerance{
                    if id<previous.1{previous.1=id;}
                    continue;
                }
            }
            if cuts.len()>=64{return Err("B-rep 单边虚拟拆分超过 64 处".into());}
            cuts.push((t,id));
        }
        virtual_cuts+=cuts.len();
        let mut steps=vec![0.];
        steps.extend(cuts.iter().map(|cut|cut.0));
        steps.push(1.);
        let mut corners=vec![sample.start_vertex_id.clone()];
        corners.extend(cuts.into_iter().map(|cut|cut.1));
        corners.push(sample.end_vertex_id.clone());
        for i in 0..steps.len()-1{
            let start=steps[i];let end=steps[i+1];
            let at=|fraction:f64|start*(1.-fraction)+end*fraction;
            let mut fragment=sample.clone();
            fragment.edge_id=sample.edge_id.clone()+":fragment:"+&corners[i];
            fragment.parent_edge_id=Some(sample.edge_id.clone());
            fragment.start_vertex_id=corners[i].clone();
            fragment.end_vertex_id=corners[i+1].clone();
            fragment.uv_start=boundary_uv(sample,start);
            fragment.uv_end=boundary_uv(sample,end);
            fragment.positions=(0..=8).map(|j|
                point_on_boundary(object,surface,sample,at(j as f64/8.))
            ).collect::<Result<Vec<_>,_>>()?;
            fragment.normals=[0.25,0.5,0.75].iter().map(|&t|{
                let uv=boundary_uv(sample,at(t));
                boundary_normal(object,surface,uv)
            }).collect::<Result<Vec<_>,_>>()?;
            result.push(fragment);
        }
    }
    if result.len()>16000{return Err("B-rep 虚拟边数超过 16000 条".into());}
    Ok(BoundaryResponse{samples:result,source_edge_count,virtual_cuts})
}
/// Triangulate parametric UV wires (including holes) then refine *inside each
/// triangle*. Every preview vertex is evaluated on the exact rational surface,
/// not linearly interpolated in 3D. All polygons share the same barycentric
/// step count, so adjacent triangle borders are sampled consistently.
fn tessellate_trimmed_surface(object:&Object,surface:&Surface)
    ->Result<MeshPart,String>{
    let mut uv=Vec::<[f64;2]>::new();
    let mut hole_starts=Vec::<usize>::new();
    for (i,ring) in surface.trim_loops.iter().enumerate(){
        if i!=0{hole_starts.push(uv.len());}
        uv.extend(ring.vertices.iter().map(|vertex|vertex.uv));
    }
    let flattened=uv.iter().flat_map(|p|[p[0],p[1]]).collect::<Vec<_>>();
    let indices=earcutr::earcut(&flattened,&hole_starts,2)
        .map_err(|e|format!("NURBS 修剪边界三角剖分失败：{e}"))?;
    if indices.len()<3||indices.len()%3!=0{
        return Err("修剪边界没有有效的可见区域".into());
    }
    // 1..64 sampling precision, 4..16 substeps per UV triangle. A 32-point
    // border with eight 32-point holes remains within the 250k model limit.
    let divisions=(object.params.segments/2).clamp(4,16);
    let mut builder=Builder::new(object);
    let mut samples=HashMap::<(i64,i64),Point>::new();
    let mut at=|uv:[f64;2]|->Result<Point,String>{
        let key=((uv[0]*1e9).round() as i64,(uv[1]*1e9).round() as i64);
        if let Some(point)=samples.get(&key){return Ok(*point);}
        let u0=surface.knots_u[surface.degree_u];
        let u1=surface.knots_u[surface.controls.len()];
        let v0=surface.knots_v[surface.degree_v];
        let v1=surface.knots_v[surface.controls[0].len()];
        // Barycentric interpolation can drift a few ULP outside an endpoint.
        // Source trim vertices were already validated inside the knot domain.
        let point=to_mesh_point(surface.at_validated(
            uv[0].clamp(u0,u1),uv[1].clamp(v0,v1))?);
        samples.insert(key,point);
        Ok(point)
    };
    for face in indices.chunks_exact(3){
        let a=uv[face[0]];
        let mut b=uv[face[1]];
        let mut c=uv[face[2]];
        if cross2(a,b,c)<0.{std::mem::swap(&mut b,&mut c);}
        let interpolated=|i:usize,j:usize|->Result<[f64;2],String>{
            let u=i as f64/divisions as f64;
            let v=j as f64/divisions as f64;
            Ok([
                a[0]+u*(b[0]-a[0])+v*(c[0]-a[0]),
                a[1]+u*(b[1]-a[1])+v*(c[1]-a[1])
            ])
        };
        for i in 0..divisions{
            for j in 0..divisions-i{
                let p=at(interpolated(i,j)?)?;
                let q=at(interpolated(i+1,j)?)?;
                let r=at(interpolated(i,j+1)?)?;
                let normal=norm(cross(subtract(r,p),subtract(q,p)));
                // Match the untrimmed surface's dV×dU orientation.
                builder.triangle(p,r,q,normal);
                if i+j+1<divisions{
                    let s=at(interpolated(i+1,j+1)?)?;
                    let second_normal=norm(cross(subtract(r,q),subtract(s,q)));
                    builder.triangle(q,r,s,second_normal);
                }
            }
        }
    }
    Ok(builder.part)
}
pub(super) fn build(object:&Object)->Result<MeshPart,String>{
    match object.kind.as_str(){
        "nurbsCurve"=>{
            let curve=object.nurbs_curve.as_ref().ok_or("NURBS 曲线参数不存在")?;
            curve.validate()?;
            let steps=object.params.segments;
            let a=curve.knots[curve.degree];
            let b=curve.knots[curve.controls.len()];
            let mut sampled=Vec::with_capacity(steps+1);
            for i in 0..=steps{
                let u=a+(b-a)*(i as f64/steps as f64);
                sampled.push(to_mesh_point(curve.at(u)?));
            }
            super::curves::tessellate_curve(object,&sampled)
        }
        "nurbsSurface"=>{
            let surface=object.nurbs_surface.as_ref().ok_or("NURBS 曲面参数不存在")?;
            surface.validate()?;
            if !surface.trim_loops.is_empty(){
                return tessellate_trimmed_surface(object,surface);
            }
            let steps=object.params.segments.min(64);
            let u0=surface.knots_u[surface.degree_u];
            let u1=surface.knots_u[surface.controls.len()];
            let v0=surface.knots_v[surface.degree_v];
            let v1=surface.knots_v[surface.controls[0].len()];
            let mut grid=Vec::with_capacity((steps+1)*(steps+1));
            for i in 0..=steps{
                let u=u0+(u1-u0)*(i as f64/steps as f64);
                for j in 0..=steps{
                    let v=v0+(v1-v0)*(j as f64/steps as f64);
                    grid.push(to_mesh_point(surface.at_validated(u,v)?));
                }
            }
            let mut builder=Builder::new(object);
            for i in 0..steps{
                for j in 0..steps{
                    let index=|u:usize,v:usize|grid[u*(steps+1)+v];
                    let a=index(i,j);
                    let b=index(i,j+1);
                    let c=index(i+1,j+1);
                    let d=index(i+1,j);
                    let outward=norm(cross(subtract(b,a),subtract(d,a)));
                    builder.quad(a,b,c,d,outward);
                }
            }
            Ok(builder.part)
        }
        _=>Err("不是 NURBS 几何对象".into())
    }
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn rational_quadratic_circle_quarter_is_exact_at_midpoint(){
        let curve=Curve{degree:2,knots:vec![0.,0.,0.,1.,1.,1.],
            controls:vec![
                Control{point:[1.,0.,0.],weight:1.},
                Control{point:[1.,1.,0.],weight:std::f64::consts::FRAC_1_SQRT_2},
                Control{point:[0.,1.,0.],weight:1.}
            ]};
        assert_eq!(curve.at(0.).unwrap(),[1.,0.,0.]);
        assert_eq!(curve.at(1.).unwrap(),[0.,1.,0.]);
        let half=curve.at(0.5).unwrap();
        assert!((half[0]-std::f64::consts::FRAC_1_SQRT_2).abs()<1e-14);
        assert!((half[1]-std::f64::consts::FRAC_1_SQRT_2).abs()<1e-14);
    }
    #[test]
    fn weighted_surface_is_rational_not_bilinear(){
        let surface=Surface{degree_u:1,degree_v:1,
            knots_u:vec![0.,0.,1.,1.],knots_v:vec![0.,0.,1.,1.],
            trim_loops:vec![],
            controls:vec![
                vec![Control{point:[0.,0.,0.],weight:1.},
                    Control{point:[0.,0.,2.],weight:1.}],
                vec![Control{point:[2.,0.,0.],weight:1.},
                    Control{point:[2.,4.,2.],weight:2.}]
            ]};
        assert_eq!(surface.at(0.,0.).unwrap(),[0.,0.,0.]);
        assert_eq!(surface.at(1.,1.).unwrap(),[2.,4.,2.]);
        let half=surface.at(0.5,0.5).unwrap();
        assert!((half[0]-1.2).abs()<1e-14);
        assert!((half[1]-1.6).abs()<1e-14);
        assert!((half[2]-1.2).abs()<1e-14);
    }
    #[test]
    fn repeated_internal_knots_and_outside_domain_are_handled(){
        let curve=Curve{degree:2,knots:vec![0.,0.,0.,0.5,0.5,1.,1.,1.],
            controls:(0..5).map(|i|Control{point:[i as f64,0.,0.],weight:1.})
                .collect()};
        assert!((curve.at(0.5).unwrap()[0]-2.).abs()<1e-14);
        assert!(curve.at(1.1).is_err());
        let mut invalid=curve;
        invalid.knots[4]=-1.;
        assert!(invalid.validate().is_err());
    }
}
