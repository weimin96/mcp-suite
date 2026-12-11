mod csg;
mod conformal;
mod curves;
mod nurbs;
mod mesh_output;
mod sketch;
mod tower;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap,HashSet};
use std::f32::consts::PI;
use std::io::{self, Read, Write};

type Point = [f32; 3];

#[derive(Deserialize)]
struct Scene { objects: Vec<Object> }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Object {
    id: String,
    name: String,
    kind: String,
    params: Params,
    position: Point,
    rotation: Point,
    scale: Point,
    color: String,
    visible: bool,
    #[serde(default)]
    modifiers: Vec<BooleanModifier>,
    #[serde(default)]
    sketch:Vec<[f32;2]>,
    #[serde(default)]
    path:Vec<Point>,
    #[serde(default,rename="pathMode")]
    path_mode:Option<String>,
    #[serde(default)]
    sections:Vec<LoftSection>,
    #[serde(default)]
    nurbs_curve:Option<nurbs::Curve>,
    #[serde(default)]
    nurbs_surface:Option<nurbs::Surface>,
    #[serde(default, rename = "sketchHoles")]
    sketch_holes:Vec<Vec<[f32;2]>>,
    #[serde(default)]
    tower:Option<TowerParams>,
    #[serde(default,rename="towerLayers")]
    tower_layers:HashMap<String,TowerLayerStyle>,
    #[serde(default,rename="towerFloorOverrides")]
    tower_floor_overrides:HashMap<String,TowerFloorOverride>,
}
#[derive(Deserialize)]
struct LoftSection{
    height:f32,
    points:Vec<[f32;2]>
}
#[derive(Default,Deserialize)]
#[serde(rename_all="camelCase")]
struct TowerFloorOverride{
    visible:Option<bool>,
    offset:Option<f32>,
    radius_ratio:Option<f32>,
    thickness:Option<f32>,
    color:Option<String>,
    opacity:Option<f32>,
}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct TowerLayerStyle{
    visible:bool,
    color:String,
    opacity:f32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BooleanModifier {
    id: String,
    tool_id: String,
    operation: String,
    #[serde(default)]
    enabled: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Params {
    width: f32,
    depth: f32,
    height: f32,
    radius: f32,
    top_radius: f32,
    inner_radius: f32,
    segments: usize,
    #[serde(default)]
    bevel: f32,
}

#[derive(Deserialize,Clone)]
#[serde(rename_all = "camelCase")]
struct TowerParams {
    body_height:f32,
    antenna_height:f32,
    base_radius_x:f32,
    base_radius_z:f32,
    waist_radius_x:f32,
    waist_radius_z:f32,
    top_radius_x:f32,
    top_radius_z:f32,
    waist_level:f32,
    twist_degrees:f32,
    column_count:usize,
    ring_count:usize,
    column_radius:f32,
    ring_radius:f32,
    core_radius_x:f32,
    core_radius_z:f32,
    #[serde(default="default_floor_count")]
    floor_count:usize,
    #[serde(default="default_floor_thickness")]
    floor_thickness:f32,
    #[serde(default="default_floor_ratio")]
    floor_radius_ratio:f32,
}
fn default_floor_count()->usize{72}
fn default_floor_thickness()->f32{0.42}
fn default_floor_ratio()->f32{0.80}

#[derive(Serialize,Deserialize)]
struct MeshPart {
    id: String,
    name: String,
    #[serde(skip_serializing_if="Option::is_none",rename="ownerId")]
    owner_id:Option<String>,
    #[serde(skip_serializing_if="Option::is_none")]
    component:Option<String>,
    #[serde(skip_serializing_if="Option::is_none")]
    floor:Option<usize>,
    #[serde(skip_serializing_if="Option::is_none")]
    opacity:Option<f32>,
    positions: Vec<f32>,
    normals: Vec<f32>,
    indices: Vec<u32>,
    color: String,
}

#[derive(Serialize,Deserialize)]
struct Bounds { min: Point, max: Point }

#[derive(Serialize,Deserialize)]
struct MeshResult {
    parts: Vec<MeshPart>,
    triangles: usize,
    bounds: Option<Bounds>,
}

fn subtract(a: Point, b: Point) -> Point { [a[0] - b[0], a[1] - b[1], a[2] - b[2]] }
fn cross(a: Point, b: Point) -> Point {
    [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]]
}
fn dot(a: Point, b: Point) -> f32 { a[0]*b[0] + a[1]*b[1] + a[2]*b[2] }
fn norm(v: Point) -> Point {
    let len = dot(v, v).sqrt();
    if len < 1e-8 { [0., 1., 0.] } else { [v[0]/len, v[1]/len, v[2]/len] }
}

struct Builder<'a> { object: &'a Object, part: MeshPart }

impl<'a> Builder<'a> {
    fn new(object: &'a Object) -> Self {
        Self { object, part: MeshPart {
            id: object.id.clone(), name: object.name.clone(), color: object.color.clone(),
            owner_id:None,component:None,floor:None,opacity:None,
            positions: Vec::new(), normals: Vec::new(), indices: Vec::new(),
        }}
    }

    fn transform(&self, p: Point) -> Point {
        let [x, y, z] = [
            p[0] * self.object.scale[0],
            p[1] * self.object.scale[1],
            p[2] * self.object.scale[2],
        ];
        let [rx, ry, rz] = self.object.rotation.map(f32::to_radians);
        let (sx,cx) = rx.sin_cos();
        let (sy,cy) = ry.sin_cos();
        let (sz,cz) = rz.sin_cos();
        let (y,z) = (y*cx-z*sx, y*sx+z*cx);
        let (x,z) = (x*cy+z*sy, -x*sy+z*cy);
        let (x,y) = (x*cz-y*sz, x*sz+y*cz);
        [x+self.object.position[0], y+self.object.position[1], z+self.object.position[2]]
    }

    // The expected outward direction makes primitive winding independent of
    // vertex ordering. All normals are recomputed after non-uniform transforms.
    fn triangle(&mut self, a: Point, b: Point, c: Point, outward: Point) {
        let mut b = b;
        let mut c = c;
        if dot(cross(subtract(b,a),subtract(c,a)),outward) < 0. {
            std::mem::swap(&mut b, &mut c);
        }
        let [a,b,c] = [a,b,c].map(|p| self.transform(p));
        let normal = norm(cross(subtract(b,a),subtract(c,a)));
        if dot(cross(subtract(b,a),subtract(c,a)),cross(subtract(b,a),subtract(c,a))) < 1e-12 { return; }
        let start = self.part.indices.len() as u32;
        for p in [a,b,c] {
            self.part.positions.extend(p);
            self.part.normals.extend(normal);
        }
        self.part.indices.extend([start, start+1, start+2]);
    }

    fn quad(&mut self, a: Point, b: Point, c: Point, d: Point, outward: Point) {
        self.triangle(a,b,c,outward);
        self.triangle(a,c,d,outward);
    }

    fn build(mut self) -> Result<MeshPart,String> {
        let p = &self.object.params;
        let n = p.segments;
        if n < 3 || n > 128 { return Err("segments must be between 3 and 128".into()); }
        match self.object.kind.as_str() {
            "box" => {
                let (x,y,z) = (p.width/2.,p.height/2.,p.depth/2.);
                let v = [
                    [-x,-y,-z], [x,-y,-z], [x,y,-z], [-x,y,-z],
                    [-x,-y,z], [x,-y,z], [x,y,z], [-x,y,z]
                ];
                for (face,outward) in [
                    ([0,3,2,1],[0.,0.,-1.]),([4,5,6,7],[0.,0.,1.]),
                    ([0,4,7,3],[-1.,0.,0.]),([1,2,6,5],[1.,0.,0.]),
                    ([3,7,6,2],[0.,1.,0.]),([0,1,5,4],[0.,-1.,0.])
                ] {
                    self.quad(v[face[0]],v[face[1]],v[face[2]],v[face[3]],outward);
                }
            },
            "cylinder" | "cone" | "tube" => {
                let top = if self.object.kind == "cone" {p.top_radius} else {p.radius};
                let bottom = p.radius;
                let inner = if self.object.kind == "tube" {p.inner_radius} else {0.};
                let h = p.height/2.;
                for i in 0..n {
                    let a = 2.*PI*i as f32/n as f32;
                    let b = 2.*PI*(i+1) as f32/n as f32;
                    let (ca,sa,cb,sb) = (a.cos(),a.sin(),b.cos(),b.sin());
                    let outward = norm([(ca+cb)/2.,(bottom-top)/p.height,(sa+sb)/2.]);
                    self.quad([bottom*ca,-h,bottom*sa],[bottom*cb,-h,bottom*sb],
                              [top*cb,h,top*sb],[top*ca,h,top*sa],outward);
                    if self.object.kind == "tube" {
                        self.quad([inner*ca,-h,inner*sa],[inner*ca,h,inner*sa],
                                  [inner*cb,h,inner*sb],[inner*cb,-h,inner*sb],
                                  [-outward[0],0.,-outward[2]]);
                        self.quad([inner*ca,h,inner*sa],[top*ca,h,top*sa],
                                  [top*cb,h,top*sb],[inner*cb,h,inner*sb],[0.,1.,0.]);
                        self.quad([bottom*ca,-h,bottom*sa],[inner*ca,-h,inner*sa],
                                  [inner*cb,-h,inner*sb],[bottom*cb,-h,bottom*sb],[0.,-1.,0.]);
                    } else {
                        if top > 0. { self.triangle([0.,h,0.],[top*ca,h,top*sa],
                                                    [top*cb,h,top*sb],[0.,1.,0.]); }
                        self.triangle([0.,-h,0.],[bottom*ca,-h,bottom*sa],
                                      [bottom*cb,-h,bottom*sb],[0.,-1.,0.]);
                    }
                }
            },
            "sphere" => {
                let rings = n/2;
                for j in 0..rings {
                    let t1 = PI*j as f32/rings as f32;
                    let t2 = PI*(j+1) as f32/rings as f32;
                    for i in 0..n {
                        let a = 2.*PI*i as f32/n as f32;
                        let b = 2.*PI*(i+1) as f32/n as f32;
                        let point = |t:f32,phi:f32| -> Point {
                            [p.radius*t.sin()*phi.cos(),p.radius*t.cos(),p.radius*t.sin()*phi.sin()]
                        };
                        let (v1,v2,v3,v4) = (point(t1,a),point(t1,b),point(t2,b),point(t2,a));
                        if j > 0 { self.triangle(v1,v2,v3,norm(v2)); }
                        if j+1 < rings { self.triangle(v1,v3,v4,norm(v4)); }
                    }
                }
            },
            "torus" => {
                let minor = p.inner_radius;
                for i in 0..n {
                    let a = 2.*PI*i as f32/n as f32;
                    let b = 2.*PI*(i+1) as f32/n as f32;
                    for j in 0..n/2 {
                        let c = 2.*PI*j as f32/(n/2) as f32;
                        let d = 2.*PI*(j+1) as f32/(n/2) as f32;
                        let point = |theta:f32,phi:f32| -> Point {
                            [(p.radius+minor*phi.cos())*theta.cos(),
                             minor*phi.sin(),
                             (p.radius+minor*phi.cos())*theta.sin()]
                        };
                        let midpoint = (a+b)/2.;
                        let center:Point = [p.radius*midpoint.cos(),0.,p.radius*midpoint.sin()];
                        let outward = norm(subtract(point(midpoint,(c+d)/2.),center));
                        self.quad(point(a,c),point(b,c),point(b,d),point(a,d),outward);
                    }
                }
            },
            "extrusion" => return sketch::extrude(self.object),
            "polyline" | "spline" | "profile" | "revolve" | "loft" | "sweep" =>
                return curves::build(self.object),
            "nurbsCurve" | "nurbsSurface" => return nurbs::build(self.object),
            "latticeTower" => return Err("建筑网架应按构件分层生成".into()),
            _ => return Err(format!("unsupported primitive: {}", self.object.kind))
        }
        Ok(self.part)
    }
}

fn generate(scene:Scene) -> Result<MeshResult,String> {
    let mut parts = Vec::new();
    let mut bounds:Option<Bounds> = None;
    let mut triangles = 0;
    let by_id:HashMap<&str,&Object>=scene.objects.iter().map(|object|(object.id.as_str(),object)).collect();
    if by_id.len()!=scene.objects.len(){return Err("重复的对象 ID".into());}
    let mut tools=HashSet::new();
    for object in &scene.objects{
        for feature in &object.modifiers{
            if feature.tool_id==object.id || !by_id.contains_key(feature.tool_id.as_str()){
                return Err(format!("布尔特征 {} 的工具对象无效",feature.id));
            }
            if !tools.insert(feature.tool_id.as_str()){return Err("重复的布尔工具对象".into());}
        }
    }
    for object in scene.objects.iter().filter(|o| o.visible&&!tools.contains(o.id.as_str())) {
        let mut modifiers=Vec::with_capacity(object.modifiers.len());
        for feature in &object.modifiers{
            let tool=by_id[feature.tool_id.as_str()];
            if !tool.modifiers.is_empty(){return Err("布尔工具对象不允许包含其他布尔特征".into());}
            if feature.enabled != Some(false){
                modifiers.push((tool,feature.operation.as_str()));
            }
        }
        let generated=if object.kind=="latticeTower"{
            tower::build(object)?
        }else{
            vec![csg::generate(object,&modifiers)?]
        };
        for mesh in generated{
            if mesh.indices.is_empty(){continue;}
            for p in mesh.positions.chunks_exact(3) {
                match &mut bounds {
                    Some(b) => for axis in 0..3 {
                        b.min[axis] = b.min[axis].min(p[axis]);
                        b.max[axis] = b.max[axis].max(p[axis]);
                    },
                    None => bounds = Some(Bounds { min:[p[0],p[1],p[2]],max:[p[0],p[1],p[2]] }),
                }
            }
            triangles += mesh.indices.len()/3;
            parts.push(mesh);
        }
    }
    Ok(MeshResult { parts, triangles, bounds })
}

fn select_component(model:MeshResult,owner:&str,component:&str,floor:Option<usize>)->Result<MeshResult,String>{
    let parts=model.parts.into_iter().filter(|part|
        part.owner_id.as_deref()==Some(owner)&&part.component.as_deref()==Some(component)&&
            floor.is_none_or(|number|part.floor==Some(number))
    ).collect::<Vec<_>>();
    if parts.is_empty(){return Err("指定的建筑构件或楼层不存在或不可见".into());}
    let mut bounds:Option<Bounds>=None;
    for position in parts.iter().flat_map(|part|part.positions.chunks_exact(3)){
        match &mut bounds{
            Some(b)=>for axis in 0..3{
                b.min[axis]=b.min[axis].min(position[axis]);
                b.max[axis]=b.max[axis].max(position[axis]);
            },
            None=>bounds=Some(Bounds{min:[position[0],position[1],position[2]],
                max:[position[0],position[1],position[2]]}),
        }
    }
    let triangles=parts.iter().map(|part|part.indices.len()/3).sum();
    Ok(MeshResult{parts,triangles,bounds})
}

fn export_obj(result:&MeshResult) -> Vec<u8> {
    let mut out=String::from("# Modra - independent Rust mesh kernel\n");
    let mut offset=1usize;
    for part in &result.parts {
        out.push_str(&format!("o {}\n",part.name.replace('\n'," ")));
        for p in part.positions.chunks_exact(3) {out.push_str(&format!("v {} {} {}\n",p[0],p[1],p[2]));}
        for p in part.normals.chunks_exact(3) {out.push_str(&format!("vn {} {} {}\n",p[0],p[1],p[2]));}
        for tri in part.indices.chunks_exact(3) {
            out.push_str("f");
            for i in tri {let n=offset+*i as usize;out.push_str(&format!(" {0}//{0}",n));}
            out.push('\n');
        }
        offset+=part.positions.len()/3;
    }
    out.into_bytes()
}

fn export_stl(result:&MeshResult) -> Vec<u8> {
    let mut out=vec![0u8;80];
    let header=b"Modra | Rust mesh kernel";
    out[..header.len()].copy_from_slice(header);
    out.extend_from_slice(&(result.triangles as u32).to_le_bytes());
    for part in &result.parts {
        for tri in part.indices.chunks_exact(3) {
            let mut vertices=[[0f32;3];3];
            for (i,index) in tri.iter().enumerate(){
                let start=*index as usize*3;
                vertices[i]=[part.positions[start],part.positions[start+1],part.positions[start+2]];
            }
            let normal=norm(cross(subtract(vertices[1],vertices[0]),subtract(vertices[2],vertices[0])));
            for val in normal {out.extend_from_slice(&val.to_le_bytes());}
            for index in tri {
                let p=*index as usize*3;
                for val in &part.positions[p..p+3] {out.extend_from_slice(&val.to_le_bytes());}
            }
            out.extend_from_slice(&0u16.to_le_bytes());
        }
    }
    out
}

fn pad(buf:&mut Vec<u8>, byte:u8) { while buf.len()%4!=0 {buf.push(byte);} }

fn export_glb(result:&MeshResult)->Result<Vec<u8>,String> {
    let mut bin=Vec::new();
    let mut views:Vec<Value>=Vec::new();
    let mut accessors:Vec<Value>=Vec::new();
    let mut materials:Vec<Value>=Vec::new();
    let mut meshes:Vec<Value>=Vec::new();
    let mut nodes:Vec<Value>=Vec::new();
    for part in &result.parts {
        let mut attr=Vec::new();
        for values in [&part.positions,&part.normals] {
            let offset=bin.len();
            for v in values {bin.extend_from_slice(&v.to_le_bytes());}
            pad(&mut bin,0);
            views.push(json!({"buffer":0,"byteOffset":offset,"byteLength":values.len()*4,"target":34962}));
            let view=views.len()-1;
            let mut accessor=json!({"bufferView":view,"componentType":5126,"count":values.len()/3,"type":"VEC3"});
            if std::ptr::eq(values,&part.positions) {
                let mut min=[f32::MAX;3];let mut max=[f32::MIN;3];
                for p in values.chunks_exact(3) {for i in 0..3 {min[i]=min[i].min(p[i]);max[i]=max[i].max(p[i]);}}
                accessor["min"]=json!(min);accessor["max"]=json!(max);
            }
            accessors.push(accessor);
            attr.push(accessors.len()-1);
        }
        let offset=bin.len();
        for i in &part.indices {bin.extend_from_slice(&i.to_le_bytes());}
        pad(&mut bin,0);
        views.push(json!({"buffer":0,"byteOffset":offset,"byteLength":part.indices.len()*4,"target":34963}));
        accessors.push(json!({"bufferView":views.len()-1,"componentType":5125,"count":part.indices.len(),"type":"SCALAR"}));
        let color=part.color.trim_start_matches('#');
        let channel=|at:usize| u8::from_str_radix(color.get(at..at+2).unwrap_or("80"),16).unwrap_or(128) as f32/255.;
        let alpha=part.opacity.unwrap_or(1.);
        materials.push(json!({"pbrMetallicRoughness":{"baseColorFactor":[channel(0),channel(2),channel(4),alpha],"metallicFactor":0.05,"roughnessFactor":0.65},"doubleSided":true,"alphaMode":if alpha<1.{"BLEND"}else{"OPAQUE"}}));
        meshes.push(json!({"name":part.name,"primitives":[{"attributes":{"POSITION":attr[0],"NORMAL":attr[1]},"indices":accessors.len()-1,"material":materials.len()-1}]}));
        nodes.push(json!({"name":part.name,"mesh":meshes.len()-1,"extras":{
            "objectId":part.owner_id.as_ref().unwrap_or(&part.id),"component":part.component,
            "floor":part.floor}}));
    }
    let mut root=json!({
        "asset":{"version":"2.0","generator":"Modra Rust mesh kernel"},
        "scene":0,"scenes":[{"nodes":(0..nodes.len()).collect::<Vec<_>>()}],
        "nodes":nodes,"meshes":meshes,"materials":materials,"bufferViews":views,"accessors":accessors,
        "buffers":[{"byteLength":bin.len()}]
    });
    // An empty scene is a legal glTF; avoid accessor ranges for empty data.
    if result.parts.is_empty() {
        for key in ["materials","meshes","bufferViews","accessors","buffers"] {root.as_object_mut().unwrap().remove(key);}
    }
    let mut json_bytes=serde_json::to_vec(&root).map_err(|e|e.to_string())?;
    pad(&mut json_bytes,b' ');
    let len=12+8+json_bytes.len()+if bin.is_empty(){0}else{8+bin.len()};
    let mut out=Vec::with_capacity(len);
    out.extend_from_slice(b"glTF");
    out.extend_from_slice(&2u32.to_le_bytes());
    out.extend_from_slice(&(len as u32).to_le_bytes());
    out.extend_from_slice(&(json_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&0x4E4F534Au32.to_le_bytes());
    out.extend_from_slice(&json_bytes);
    if !bin.is_empty(){
        out.extend_from_slice(&(bin.len() as u32).to_le_bytes());
        out.extend_from_slice(&0x004E4942u32.to_le_bytes());
        out.extend_from_slice(&bin);
    }
    Ok(out)
}

fn run()->Result<(),String> {
    let args=std::env::args().collect::<Vec<_>>();
    let mode=args.get(1).cloned().unwrap_or_else(||"mesh".into());
    if mesh_output::is_operation(&mode) {
        let input = mesh_output::read_input(io::stdin().lock())?;
        let mesh = serde_json::from_str::<MeshResult>(&input)
            .map_err(|e| format!("invalid mesh: {e}"))?;
        let bytes = mesh_output::execute(&mode, &args[2..], &mesh)?;
        return io::stdout().write_all(&bytes).map_err(|e| e.to_string());
    }
    let mut input=String::new();
    io::stdin().read_to_string(&mut input).map_err(|e|e.to_string())?;
    if mode=="brep-boundaries"{
        let scene:Scene=serde_json::from_str(&input).map_err(|e|format!("invalid scene: {e}"))?;
        if args.get(2).map(String::as_str)!=Some("--tolerance")||args.len()<6{
            return Err("B-rep 边界采样必须指定 --tolerance mm 和至少两个曲面 ID".into());
        }
        let tolerance=args[3].parse::<f64>().map_err(|_|"无效 B-rep 缝合容差")?;
        let selected=args.iter().skip(4).cloned().collect::<Vec<_>>();
        let source=nurbs::sample_boundaries(&scene.objects,&selected)?;
        let result=nurbs::split_boundaries(&scene.objects,source,tolerance)?;
        io::stdout().write_all(&serde_json::to_vec(&result).map_err(|e|e.to_string())?)
            .map_err(|e|e.to_string())?;
        return Ok(());
    }
    if mode=="brep-conformal-mesh"{
        let request:conformal::ShellMeshRequest=serde_json::from_str(&input)
            .map_err(|e|format!("invalid shell mesh request: {e}"))?;
        let result=conformal::build_shell_mesh(&request)?;
        io::stdout().write_all(&serde_json::to_vec(&result).map_err(|e|e.to_string())?)
            .map_err(|e|e.to_string())?;
        return Ok(());
    }
    if mode=="nurbs-evaluate"{
        if args.len()<4||args.len()>5{return Err("需要对象 ID、U 参数和可选的 V 参数".into());}
        let scene:Scene=serde_json::from_str(&input)
            .map_err(|e|format!("invalid scene: {e}"))?;
        let object=scene.objects.iter().find(|o|o.id==args[2])
            .ok_or("NURBS 对象不存在")?;
        let u=args[3].parse::<f64>().map_err(|_|"无效 U 参数")?;
        let point=match object.kind.as_str(){
            "nurbsCurve"=>{
                if args.len()!=4{return Err("NURBS 曲线只能指定 U 参数".into());}
                object.nurbs_curve.as_ref().ok_or("缺少 NURBS 曲线定义")?.at(u)?
            },
            "nurbsSurface"=>{
                let v=args.get(4).ok_or("NURBS 曲面必须指定 V 参数")?
                    .parse::<f64>().map_err(|_|"无效 V 参数")?;
                object.nurbs_surface.as_ref().ok_or("缺少 NURBS 曲面定义")?
                    .at(u,v)?
            },
            _=>return Err("对象类型不是 NURBS".into())
        };
        let mut output=json!({"objectId":object.id,"localPoint":point,"u":u});
        if args.len()==5{
            output["v"]=json!(args[4].parse::<f64>().map_err(|_|"无效 V 参数")?);
        }
        io::stdout().write_all(&serde_json::to_vec(&output).map_err(|e|e.to_string())?)
            .map_err(|e|e.to_string())?;
        return Ok(());
    }
    let packing=mode.starts_with("pack-");
    let mut mesh=if packing{
        serde_json::from_str::<MeshResult>(&input).map_err(|e|format!("invalid mesh: {e}"))?
    }else{
        let scene:Scene=serde_json::from_str(&input).map_err(|e|format!("invalid scene: {e}"))?;
        generate(scene)?
    };
    if args.len()>2{
        if args.len()!=4&&args.len()!=5{return Err("需要提供建筑对象 ID、构件类型及可选楼层编号".into());}
        let floor=if args.len()==5{
            Some(args[4].parse::<usize>().map_err(|_|"无效楼层编号")?)
        }else{None};
        mesh=select_component(mesh,&args[2],&args[3],floor)?;
    }
    let bytes=match mode.strip_prefix("pack-").unwrap_or(&mode){
        "mesh" | "inspect" => serde_json::to_vec(&mesh).map_err(|e|e.to_string())?,
        "obj" => export_obj(&mesh),
        "stl" => export_stl(&mesh),
        "glb" => export_glb(&mesh)?,
        _ => return Err("expected mesh, inspect, obj, stl or glb".into())
    };
    io::stdout().write_all(&bytes).map_err(|e|e.to_string())?;
    Ok(())
}

fn main() {
    if let Err(error)=run() { eprintln!("{error}"); std::process::exit(1); }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn object(kind:&str)->Object {
        Object{id:"a".into(),name:"Test".into(),kind:kind.into(),
            params:Params{width:40.,depth:40.,height:20.,radius:20.,top_radius:0.,inner_radius:10.,segments:32,bevel:0.},
            position:[0.,0.,0.],rotation:[0.,0.,0.],scale:[1.,1.,1.],
        color:"#aabbcc".into(),visible:true,modifiers:Vec::new(),sketch:Vec::new(),path:Vec::new(),path_mode:None,sections:Vec::new(),nurbs_curve:None,nurbs_surface:None,sketch_holes:Vec::new(),tower:None,tower_layers:HashMap::new(),tower_floor_overrides:HashMap::new()}
    }
    #[test]
    fn primitives_generate_valid_triangles() {
        for kind in ["box","cylinder","cone","sphere","tube","torus"] {
            let m=generate(Scene{objects:vec![object(kind)]}).unwrap();
            assert!(m.triangles>0,"{kind}");
            assert_eq!(m.parts[0].positions.len(),m.triangles*9);
            assert!(m.parts[0].positions.iter().all(|x|x.is_finite()));
        }
    }
    #[test]
    fn procedural_curves_and_sections_generate_real_meshes(){
        let mut line=object("polyline");
        line.params.radius=0.7;
        line.path=vec![[0.,0.,0.],[0.,40.,0.],[20.,75.,0.]];
        let plain=generate(Scene{objects:vec![line]}).unwrap();
        assert!(plain.triangles>0);
        let mut spline=object("spline");
        spline.params.radius=0.7;
        spline.path=vec![[0.,0.,0.],[0.,40.,0.],[20.,75.,0.]];
        let smooth=generate(Scene{objects:vec![spline]}).unwrap();
        assert!(smooth.triangles>plain.triangles);
        let mut profile=object("profile");
        profile.params.radius=0.7;
        profile.sketch=vec![[-10.,-10.],[10.,-10.],[10.,10.],[-10.,10.]];
        let result=generate(Scene{objects:vec![profile]}).unwrap();
        assert!(result.triangles>0);
        assert_eq!(unmatched_edges(&result),0,"closed Profile tube must not have an open seam");
    }
    #[test]
    fn architectural_floor_ring_has_consistent_closed_edge_orientation(){
        let mut shape=canton_tower();
        shape.tower.as_mut().unwrap().floor_count=1;
        shape.tower.as_mut().unwrap().ring_count=4;
        shape.tower.as_mut().unwrap().column_count=8;
        shape.tower_layers=HashMap::from([
            ("columns".into(),TowerLayerStyle{visible:false,color:"#aaaaaa".into(),opacity:1.}),
            ("braces".into(),TowerLayerStyle{visible:false,color:"#aaaaaa".into(),opacity:1.}),
            ("rings".into(),TowerLayerStyle{visible:false,color:"#aaaaaa".into(),opacity:1.}),
            ("core".into(),TowerLayerStyle{visible:false,color:"#aaaaaa".into(),opacity:1.}),
            ("facade".into(),TowerLayerStyle{visible:false,color:"#aaaaaa".into(),opacity:1.}),
            ("antenna".into(),TowerLayerStyle{visible:false,color:"#aaaaaa".into(),opacity:1.})
        ]);
        let mesh=generate(Scene{objects:vec![shape]}).unwrap();
        assert_eq!(mesh.parts.len(),1);
        assert_eq!(unmatched_edges(&mesh),0,"a floor ring must be manifold");
        assert_eq!(inconsistent_winding_edges(&mesh),0,
            "adjacent floor triangles must use opposing edge directions");
    }
    #[test]
    fn revolve_loft_and_sweep_have_correct_volume_and_closed_edges(){
        let mut revolved=object("revolve");
        revolved.params.segments=64;
        revolved.sketch=vec![[0.,-20.],[16.,-20.],[16.,20.],[0.,20.]];
        let mesh=generate(Scene{objects:vec![revolved]}).unwrap();
        assert!((volume(&mesh)-PI as f64*16.*16.*40.).abs()<100.);
        assert_eq!(unmatched_edges(&mesh),0,"revolve must be watertight");

        let mut loft=object("loft");
        loft.sections=vec![
            LoftSection{height:-20.,points:vec![[-15.,-15.],[15.,-15.],[15.,15.],[-15.,15.]]},
            LoftSection{height:20.,points:vec![[-8.,-8.],[8.,-8.],[8.,8.],[-8.,8.]]}
        ];
        let mesh=generate(Scene{objects:vec![loft]}).unwrap();
        assert!(volume(&mesh)>9000.);
        assert_eq!(unmatched_edges(&mesh),0,"loft must be watertight");

        let mut swept=object("sweep");
        swept.sketch=vec![[-10.,-10.],[10.,-10.],[10.,10.],[-10.,10.]];
        swept.path=vec![[0.,0.,0.],[0.,40.,0.]];
        let mesh=generate(Scene{objects:vec![swept]}).unwrap();
        assert!((volume(&mesh)-16000.).abs()<0.1,"straight sweep volume {}",volume(&mesh));
        assert_eq!(unmatched_edges(&mesh),0,"sweep must be watertight");
    }
    #[test]
    fn glb_header_and_length() {
        let mesh=generate(Scene{objects:vec![object("box")]}).unwrap();
        let b=export_glb(&mesh).unwrap();
        assert_eq!(&b[..4],b"glTF");
        assert_eq!(u32::from_le_bytes(b[8..12].try_into().unwrap()) as usize,b.len());
    }
    fn canton_tower()->Object{
        let tower=serde_json::from_value::<TowerParams>(json!({
            "bodyHeight":454,"antennaHeight":146,
            "baseRadiusX":25,"baseRadiusZ":40,
            "waistRadiusX":10.325,"waistRadiusZ":13.75,
            "topRadiusX":21,"topRadiusZ":30,
            "waistLevel":0.55,"twistDegrees":85,
            "columnCount":24,"ringCount":46,
            "columnRadius":0.6,"ringRadius":0.34,
            "coreRadiusX":7,"coreRadiusZ":8.5
        })).unwrap();
        let mut object=object("latticeTower");
        object.tower=Some(tower);
        object.position=[0.,227.,0.];
        object
    }
    #[test]
    fn architectural_tower_has_narrow_waist_full_height_and_valid_export(){
        let scene=Scene{objects:vec![canton_tower()]};
        let result=generate(scene).unwrap();
        assert_eq!(result.parts.len(),78);
        assert!(result.triangles>70_000&&result.triangles<140_000,
            "architectural lattice must be detailed but bounded: {}",result.triangles);
        let bounds=result.bounds.as_ref().unwrap();
        assert!((bounds.min[1]-0.).abs()<2.,"tower base: {:?}",bounds.min);
        assert!((bounds.max[1]-600.).abs()<2.,"tower spire: {:?}",bounds.max);
        for part in &result.parts{
            assert!(part.positions.iter().all(|v|v.is_finite()));
            assert!(part.normals.iter().all(|v|v.is_finite()));
            assert!(part.indices.iter().all(|i|(*i as usize)<part.positions.len()/3));
            assert_eq!(part.owner_id.as_deref(),Some("a"));
            assert!(part.component.is_some());
        }
        let layer=select_component(generate(Scene{objects:vec![canton_tower()]}).unwrap(),"a","floors",None).unwrap();
        assert_eq!(layer.parts.len(),72);
        assert!(layer.triangles>10_000);
        let single=select_component(generate(Scene{objects:vec![canton_tower()]}).unwrap(),"a","floors",Some(12)).unwrap();
        assert_eq!(single.parts.len(),1);
        assert_eq!(single.parts[0].floor,Some(12));
        assert!(select_component(result_from_other(),"a","unknown",None).is_err());
        let glb=export_glb(&result).unwrap();
        assert_eq!(&glb[..4],b"glTF");
        assert_eq!(u32::from_le_bytes(glb[8..12].try_into().unwrap()) as usize,glb.len());
    }
    fn result_from_other()->MeshResult{
        generate(Scene{objects:vec![object("box")]}).unwrap()
    }
    #[test]
    fn architectural_twist_changes_geometry_without_changing_topology(){
        let original=canton_tower();
        let before=generate(Scene{objects:vec![original]}).unwrap();
        let mut changed=canton_tower();
        changed.tower.as_mut().unwrap().twist_degrees=130.;
        let after=generate(Scene{objects:vec![changed]}).unwrap();
        assert_eq!(before.triangles,after.triangles);
        assert_ne!(before.parts[0].positions,after.parts[0].positions);
    }
    #[test]
    fn extrudes_concave_sketch_with_correct_volume_and_closed_edges(){
        let mut shape=object("extrusion");
        shape.params.height=12.;
        shape.sketch=vec![[-20.,-20.],[20.,-20.],[20.,0.],[0.,0.],[0.,20.],[-20.,20.]];
        let mesh=generate(Scene{objects:vec![shape]}).unwrap();
        assert_eq!(mesh.triangles,20);
        assert!((volume(&mesh)-14400.).abs()<0.01,"concave L section must be area 1200 x height 12");
        assert_eq!(unmatched_edges(&mesh),0);
    }
    #[test]
    fn extrudes_sketch_with_two_independent_holes(){
        let mut shape=object("extrusion");
        shape.params.height=12.;
        shape.sketch=vec![[-20.,-20.],[20.,-20.],[20.,20.],[-20.,20.]];
        shape.sketch_holes=vec![
            vec![[-12.,-8.],[-2.,-8.],[-2.,2.],[-12.,2.]],
            vec![[4.,-8.],[14.,-8.],[14.,2.],[4.,2.]]
        ];
        let model=generate(Scene{objects:vec![shape]}).unwrap();
        assert_eq!(model.parts.len(),1);
        assert!((volume(&model)-16800.).abs()<0.05,"holes must subtract area: {}",volume(&model));
        assert_eq!(unmatched_edges(&model),0,"holes must produce a watertight triangulated mesh");
    }
    #[test]
    fn box_bevel_reduces_volume_and_stays_manifold(){
        let regular=generate(Scene{objects:vec![object("box")]}).unwrap();
        let mut rounded=object("box");
        rounded.params.bevel=3.;
        let beveled=generate(Scene{objects:vec![rounded]}).unwrap();
        assert!(beveled.triangles>regular.triangles);
        assert!(volume(&beveled)>0.);
        assert!(volume(&beveled)<volume(&regular));
        assert_eq!(unmatched_edges(&beveled),0);
    }
    #[test]
    fn extrusion_can_be_combined_with_boolean_cut(){
        let mut shape=object("extrusion");
        shape.sketch=vec![[-20.,-20.],[20.,-20.],[20.,0.],[0.,0.],[0.,20.],[-20.,20.]];
        shape.modifiers.push(BooleanModifier{id:"feature".into(),tool_id:"b".into(),operation:"subtract".into(),enabled:None});
        let mut cutter=object("cylinder");
        cutter.id="b".into();cutter.params.radius=4.;cutter.params.height=30.;
        cutter.position=[-10.,0.,-10.];
        let result=generate(Scene{objects:vec![shape,cutter]}).unwrap();
        assert_eq!(result.parts.len(),1);
        assert!(result.triangles>0);
        assert_eq!(unmatched_edges(&result),0);
    }
    fn volume(mesh:&MeshResult)->f64{
        let mut value=0.;
        for part in &mesh.parts{
            for t in part.indices.chunks_exact(3){
                let p=[t[0],t[1],t[2]].map(|index|{
                    let start=index as usize*3;
                    [part.positions[start] as f64,part.positions[start+1] as f64,part.positions[start+2] as f64]
                });
                let cross=[
                    p[1][1]*p[2][2]-p[1][2]*p[2][1],
                    p[1][2]*p[2][0]-p[1][0]*p[2][2],
                    p[1][0]*p[2][1]-p[1][1]*p[2][0],
                ];
                value+=(p[0][0]*cross[0]+p[0][1]*cross[1]+p[0][2]*cross[2])/6.;
            }
        }
        value
    }
    #[test]
    fn boolean_box_operations_have_expected_volume(){
        for (operation,expected) in [("subtract",64000.-22500.),("union",64000.+27000.-22500.),("intersect",22500.)]{
            let mut target=object("box");
            target.params.height=40.;
            target.modifiers.push(BooleanModifier{id:"m".into(),tool_id:"b".into(),operation:operation.into(),enabled:None});
            let mut tool=object("box");
            tool.id="b".into();
            tool.params.width=30.;tool.params.height=30.;tool.params.depth=30.;
            tool.position=[10.,0.,0.];
            let mesh=generate(Scene{objects:vec![target,tool]}).unwrap();
            assert_eq!(mesh.parts.len(),1,"{operation}: tool must be consumed");
            let found=volume(&mesh);
            assert!((found-expected).abs()/expected<0.01,"{operation} volume {found} vs {expected}");
        }
    }
    #[test]
    fn subtracting_cylinder_creates_real_hole(){
        let mut target=object("box");
        target.params.height=40.;
        target.modifiers.push(BooleanModifier{id:"m".into(),tool_id:"b".into(),operation:"subtract".into(),enabled:None});
        let mut tool=object("cylinder");
        tool.id="b".into();
        tool.params.radius=6.;tool.params.height=60.;
        let mesh=generate(Scene{objects:vec![target,tool]}).unwrap();
        let estimated=64000.-std::f64::consts::PI*36.*40.;
        assert!((volume(&mesh)-estimated).abs()<150.,"cylindrical hole volume {}",volume(&mesh));
        assert!(mesh.triangles>12,"hole must add geometry");
        assert!(mesh.bounds.is_some());
        let part=&mesh.parts[0];
        assert_eq!(part.positions.len(),part.normals.len());
        assert!(part.positions.len()/3 < part.indices.len()/2,"布尔网格应复用共享顶点");
        assert!(part.indices.iter().all(|i|(*i as usize)<part.positions.len()/3));
    }
    fn unmatched_edges(mesh:&MeshResult)->usize {
        use std::collections::HashMap;
        let mut edges=HashMap::new();
        for part in &mesh.parts{
            for t in part.indices.chunks_exact(3){
                let coords:Vec<[i64;3]>=t.iter().map(|index|{
                    let s=*index as usize*3;
                    [0,1,2].map(|i|(part.positions[s+i] as f64*10000.).round() as i64)
                }).collect();
                for i in 0..3{
                    let (mut a,mut b)=(coords[i],coords[(i+1)%3]);
                    if a>b{std::mem::swap(&mut a,&mut b);}
                    *edges.entry((a,b)).or_insert(0usize)+=1;
                }
            }
        }
        edges.values().filter(|count|**count!=2).count()
    }
    fn inconsistent_winding_edges(mesh:&MeshResult)->usize{
        let mut edges:HashMap<([i64;3],[i64;3]),Vec<i32>>=HashMap::new();
        for part in &mesh.parts{
            for triangle in part.indices.chunks_exact(3){
                let positions:Vec<[i64;3]>=triangle.iter().map(|index|{
                    let offset=*index as usize*3;
                    [0,1,2].map(|axis|(part.positions[offset+axis] as f64*10000.).round() as i64)
                }).collect();
                for i in 0..3{
                    let a=positions[i];let b=positions[(i+1)%3];
                    if a==b{continue;}
                    let (key,sign)=if a<b{((a,b),1)}else{((b,a),-1)};
                    edges.entry(key).or_default().push(sign);
                }
            }
        }
        edges.values().filter(|directions|directions.len()==2&&directions[0]==directions[1]).count()
    }
    #[test]
    fn boolean_operations_produce_closed_triangle_meshes(){
        for (operation,kind) in [
            ("subtract","cylinder"),("union","box"),("intersect","box"),("subtract","sphere")
        ]{
            let mut target=object("box");
            target.params.height=40.;
            target.modifiers.push(BooleanModifier{
                id:"m".into(),tool_id:"b".into(),operation:operation.into(),enabled:None
            });
            let mut tool=object(kind);
            tool.id="b".into();tool.params.radius=6.;tool.params.height=60.;
            tool.position=[7.,0.,0.];tool.rotation=[0.,22.,0.];
            let mesh=generate(Scene{objects:vec![target,tool]}).unwrap();
            assert!(mesh.triangles>0,"{operation}/{kind}: result cannot be empty");
            assert_eq!(unmatched_edges(&mesh),0,"{operation}/{kind}: all edges must be paired");
        }
    }
}
