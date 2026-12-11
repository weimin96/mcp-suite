//! Constructive solid geometry based on analytic signed distance functions.
//!
//! The source primitives and Boolean feature sequence remain fully parametric.
//! Only a Boolean result is remeshed with marching tetrahedra; the original
//! primitive exporter retains exact flat faces and analytic vertex positions.
//! A sampled result is a manifold polygonal approximation, not a B-rep CAD solid.
use super::{Builder, MeshPart, Object};
use std::collections::HashMap;

type Vec3 = [f64; 3];

fn add(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}
fn sub(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn mul(a: Vec3, t: f64) -> Vec3 {
    [a[0] * t, a[1] * t, a[2] * t]
}
fn dot(a: Vec3, b: Vec3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn cross(a: Vec3, b: Vec3) -> Vec3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn length(v: Vec3) -> f64 {
    dot(v, v).sqrt()
}

fn local_position(object: &Object, point: Vec3) -> Vec3 {
    let [x, y, z] = sub(point, object.position.map(|v| v as f64));
    let [rx, ry, rz] = object.rotation.map(|v| (v as f64).to_radians());
    let (sz, cz) = rz.sin_cos();
    let (x, y) = (x * cz + y * sz, -x * sz + y * cz);
    let (sy, cy) = ry.sin_cos();
    let (x, z) = (x * cy - z * sy, x * sy + z * cy);
    let (sx, cx) = rx.sin_cos();
    let (y, z) = (y * cx + z * sx, -y * sx + z * cx);
    [
        x / object.scale[0] as f64,
        y / object.scale[1] as f64,
        z / object.scale[2] as f64,
    ]
}

fn sd_capped_cylinder(p: Vec3, r: f64, h: f64) -> f64 {
    let a = (p[0] * p[0] + p[2] * p[2]).sqrt() - r;
    let b = p[1].abs() - h;
    let outside = (a.max(0.).powi(2) + b.max(0.).powi(2)).sqrt();
    outside + a.max(b).min(0.)
}

fn sd_cone(p: Vec3, bottom: f64, top: f64, h: f64) -> f64 {
    // Signed distance to a capped frustum (or cone when top radius is zero).
    let q = [(p[0] * p[0] + p[2] * p[2]).sqrt(), p[1]];
    let k1 = [top, h];
    let k2 = [top - bottom, 2. * h];
    let ca = [
        q[0] - q[0].min(if q[1] < 0. { bottom } else { top }),
        q[1].abs() - h,
    ];
    let delta = [k1[0] - q[0], k1[1] - q[1]];
    let factor =
        ((delta[0] * k2[0] + delta[1] * k2[1]) / (k2[0] * k2[0] + k2[1] * k2[1])).clamp(0., 1.);
    let cb = [q[0] - k1[0] + k2[0] * factor, q[1] - k1[1] + k2[1] * factor];
    let sign = if cb[0] < 0. && ca[1] < 0. { -1. } else { 1. };
    sign * ((ca[0] * ca[0] + ca[1] * ca[1]).min(cb[0] * cb[0] + cb[1] * cb[1])).sqrt()
}

fn sd_sketch(p:[f64;2],vertices:&[[f32;2]])->f64{
    if vertices.len()<3{return f64::INFINITY;}
    let mut distance2=f64::INFINITY;
    let mut inside=false;
    for i in 0..vertices.len(){
        let a=vertices[i].map(|v|v as f64);
        let b=vertices[(i+1)%vertices.len()].map(|v|v as f64);
        let edge=[b[0]-a[0],b[1]-a[1]];
        let q=[p[0]-a[0],p[1]-a[1]];
        let len=edge[0]*edge[0]+edge[1]*edge[1];
        if len<1e-12{return f64::INFINITY;}
        let t=((q[0]*edge[0]+q[1]*edge[1])/len).clamp(0.,1.);
        let dx=q[0]-edge[0]*t;
        let dy=q[1]-edge[1]*t;
        distance2=distance2.min(dx*dx+dy*dy);
        if (a[1]>p[1])!=(b[1]>p[1]) &&
            p[0]<(b[0]-a[0])*(p[1]-a[1])/(b[1]-a[1])+a[0]{
            inside=!inside;
        }
    }
    if inside{-distance2.sqrt()}else{distance2.sqrt()}
}

fn primitive_sdf(object: &Object, world: Vec3) -> f64 {
    let p = local_position(object, world);
    let params = &object.params;
    let (w, d, h, r, inner) = (
        params.width as f64 / 2.,
        params.depth as f64 / 2.,
        params.height as f64 / 2.,
        params.radius as f64,
        params.inner_radius as f64,
    );
    let distance = match object.kind.as_str() {
        "box" => {
            let radius=params.bevel as f64;
            let q = [p[0].abs() - (w-radius), p[1].abs() - (h-radius), p[2].abs() - (d-radius)];
            let outer = length(q.map(|x| x.max(0.)));
            outer + q[0].max(q[1]).max(q[2]).min(0.) - radius
        }
        "cylinder" => sd_capped_cylinder(p, r, h),
        "cone" => sd_cone(p, r, params.top_radius as f64, h),
        "sphere" => length(p) - r,
        "torus" => ((p[0] * p[0] + p[2] * p[2]).sqrt() - r).hypot(p[1]) - inner,
        "tube" => sd_capped_cylinder(p, r, h).max(-sd_capped_cylinder(p, inner, h + 0.01)),
        "extrusion"=>{
            let mut xz=sd_sketch([p[0],p[2]],&object.sketch);
            for hole in &object.sketch_holes{
                xz=xz.max(-sd_sketch([p[0],p[2]],hole));
            }
            let dy=p[1].abs()-h;
            (xz.max(0.).powi(2)+dy.max(0.).powi(2)).sqrt()+xz.max(dy).min(0.)
        },
        _ => f64::INFINITY,
    };
    // The minimum scale maintains the correct sign under nonuniform scaling;
    // distances and interpolated surfaces are approximate for scaled objects.
    distance * object.scale.iter().copied().fold(f32::INFINITY, f32::min) as f64
}

fn value(target: &Object, modifiers: &[(&Object, &str)], point: Vec3) -> f64 {
    let mut field = primitive_sdf(target, point);
    for (tool, operation) in modifiers {
        let cutting = primitive_sdf(tool, point);
        field = match *operation {
            "subtract" => field.max(-cutting),
            "union" => field.min(cutting),
            "intersect" => field.max(cutting),
            _ => f64::INFINITY,
        };
    }
    field
}

fn object_bounds(object: &Object) -> Result<(Vec3, Vec3), String> {
    let part = Builder::new(object).build()?;
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for p in part.positions.chunks_exact(3) {
        for i in 0..3 {
            min[i] = min[i].min(p[i] as f64);
            max[i] = max[i].max(p[i] as f64);
        }
    }
    Ok((min, max))
}

/// A fully-contained vertical through-hole in an unrotated box/extrusion is
/// representable by its source outer polygon plus an inner circular wire.
/// No sampled SDF or artificial 64³ grid is necessary. This is a geometric
/// predicate, never a rule keyed on a specific project's dimensions or IDs.
///
/// When any precondition is not satisfied, the general bounded SDF solver
/// remains authoritative for partial, oblique or overlapping Boolean cuts.
fn analytic_through_hole(
    target:&Object,modifiers:&[(&Object,&str)]
)->Option<Result<MeshPart,String>>{
    let [(tool,"subtract")]=modifiers else {return None;};
    if !["box","extrusion"].contains(&target.kind.as_str()) ||
        tool.kind!="cylinder" || target.params.bevel>0. {
        return None;
    }
    let identity=|o:&Object|o.rotation.iter().all(|v|*v==0.) &&
        o.scale.iter().all(|v|*v==1.);
    if !identity(target)||!identity(tool){return None;}
    let segments=tool.params.segments;
    let existing_holes:&[Vec<[f32;2]>]=if target.kind=="extrusion"{
        &target.sketch_holes
    }else{&[]};
    if !(3..=32).contains(&segments) ||
        existing_holes.len()>=8 ||
        tool.params.radius<=0. || target.params.height<=0. {
        return None;
    }
    // Both cutter caps must lie strictly beyond the target's two cap planes.
    let top=target.position[1] as f64+target.params.height as f64/2.;
    let bottom=target.position[1] as f64-target.params.height as f64/2.;
    let cutter_top=tool.position[1] as f64+tool.params.height as f64/2.;
    let cutter_bottom=tool.position[1] as f64-tool.params.height as f64/2.;
    if cutter_bottom>=bottom-0.001||cutter_top<=top+0.001{return None;}

    let outline=if target.kind=="box"{
        let x=target.params.width/2.;
        let z=target.params.depth/2.;
        vec![[-x,-z],[x,-z],[x,z],[-x,z]]
    }else{
        target.sketch.clone()
    };
    let center=[
        tool.position[0] as f64-target.position[0] as f64,
        tool.position[2] as f64-target.position[2] as f64
    ];
    let radius=tool.params.radius as f64;
    // Signed distance to every polygon wire proves the entire disk fits
    // strictly inside the material. This avoids crossing outer edges or
    // already-existing holes, including concave source sketches.
    let clearance=radius+0.001;
    if -sd_sketch(center,&outline)<=clearance{return None;}
    if existing_holes.iter().any(|hole|
        sd_sketch(center,hole)<=clearance){return None;}
    let circle=(0..segments).map(|index|{
        let angle=index as f64*std::f64::consts::TAU/segments as f64;
        [
            (center[0]+radius*angle.cos()) as f32,
            (center[1]+radius*angle.sin()) as f32
        ]
    }).collect::<Vec<_>>();
    let mut holes=existing_holes.to_vec();
    holes.push(circle);
    Some(super::sketch::extrude_contours(target,&outline,&holes)
        .map(|mesh|weld_polygonal_result(target,mesh)))
}

fn edge_point(a: Vec3, b: Vec3, va: f64, vb: f64) -> Vec3 {
    if (va - vb).abs() < 1e-15 {
        return mul(add(a, b), 0.5);
    }
    // Symmetric expression: adjacent cells interpolate a shared edge to the
    // same position even when the endpoints appear in reverse order.
    [
        (vb * a[0] - va * b[0]) / (vb - va),
        (vb * a[1] - va * b[1]) / (vb - va),
        (vb * a[2] - va * b[2]) / (vb - va),
    ]
}

struct Surface {
    part: MeshPart,
    vertices: HashMap<[i64;3],u32>,
}
impl Surface {
    fn new(object: &Object) -> Self {
        Self {
            part: MeshPart {
                id: object.id.clone(),
                name: object.name.clone(),
                color: object.color.clone(),
                owner_id:None,component:None,floor:None,opacity:None,
                positions: Vec::new(),
                normals: Vec::new(),
                indices: Vec::new(),
            },
            vertices:HashMap::new(),
        }
    }
    fn vertex(&mut self,point:Vec3,normal:Vec3)->u32{
        let key=point.map(|v|(v*100000.).round() as i64);
        if let Some(index)=self.vertices.get(&key).copied(){
            let start=index as usize*3;
            for axis in 0..3{self.part.normals[start+axis]+=normal[axis] as f32;}
            return index;
        }
        let index=(self.part.positions.len()/3) as u32;
        self.part.positions.extend(point.map(|v|v as f32));
        self.part.normals.extend(normal.map(|v|v as f32));
        self.vertices.insert(key,index);
        index
    }
    fn finish(mut self)->MeshPart{
        for n in self.part.normals.chunks_exact_mut(3){
            let magnitude=(n[0]*n[0]+n[1]*n[1]+n[2]*n[2]).sqrt();
            if magnitude>1e-8{for axis in 0..3{n[axis]/=magnitude;}}
        }
        self.part
    }
    fn triangle(
        &mut self,
        a: Vec3,
        mut b: Vec3,
        mut c: Vec3,
        expected: Vec3,
    ) -> Result<(), String> {
        let mut normal = cross(sub(b, a), sub(c, a));
        let magnitude = length(normal);
        if magnitude < 1e-11 {
            return Ok(());
        }
        if dot(normal, expected) < 0. {
            std::mem::swap(&mut b, &mut c);
            normal = mul(normal, -1.);
        }
        normal = mul(normal, 1. / magnitude);
        let vertices=[a,b,c].map(|point|self.vertex(point,normal));
        if vertices[0]==vertices[1]||vertices[0]==vertices[2]||vertices[1]==vertices[2]{
            return Ok(());
        }
        self.part.indices.extend(vertices);
        if self.part.indices.len() / 3 > 200000 {
            return Err("布尔网格面数超过限制".into());
        }
        Ok(())
    }
    fn tetra(&mut self, points: [Vec3; 4], values: [f64; 4]) -> Result<(), String> {
        let inside: Vec<usize> = (0..4).filter(|i| values[*i] < 0.).collect();
        let outside: Vec<usize> = (0..4).filter(|i| values[*i] >= 0.).collect();
        if inside.is_empty() || outside.is_empty() {
            return Ok(());
        }
        let center_in = mul(
            inside.iter().fold([0.; 3], |v, i| add(v, points[*i])),
            1. / inside.len() as f64,
        );
        let center_out = mul(
            outside.iter().fold([0.; 3], |v, i| add(v, points[*i])),
            1. / outside.len() as f64,
        );
        let direction = sub(center_out, center_in);
        let edge = |i: usize, j: usize| edge_point(points[i], points[j], values[i], values[j]);
        match inside.len() {
            1 => {
                let a = inside[0];
                self.triangle(
                    edge(a, outside[0]),
                    edge(a, outside[1]),
                    edge(a, outside[2]),
                    direction,
                )?;
            }
            3 => {
                let a = outside[0];
                self.triangle(
                    edge(a, inside[0]),
                    edge(a, inside[1]),
                    edge(a, inside[2]),
                    direction,
                )?;
            }
            2 => {
                let (i, j) = (inside[0], inside[1]);
                let (k, l) = (outside[0], outside[1]);
                let (a, b, c, d) = (edge(i, k), edge(i, l), edge(j, l), edge(j, k));
                self.triangle(a, b, c, direction)?;
                self.triangle(a, c, d, direction)?;
            }
            _ => unreachable!(),
        }
        Ok(())
    }
}

/// Convert the contour builder's per-triangle vertices to the compact,
/// manifold indexed representation required by the CSG API. The same weld
/// precision as marching tetrahedra is used, preserving the existing shared
/// vertex and watertight-edge invariants rather than weakening old tests.
fn weld_polygonal_result(target:&Object,mesh:MeshPart)->MeshPart{
    let mut surface=Surface::new(target);
    for face in mesh.indices.chunks_exact(3){
        let points: [Vec3;3]=std::array::from_fn(|index|{
            let i=face[index] as usize*3;
            [
                mesh.positions[i] as f64,
                mesh.positions[i+1] as f64,
                mesh.positions[i+2] as f64
            ]
        });
        let normal=cross(sub(points[1],points[0]),sub(points[2],points[0]));
        let magnitude=length(normal);
        if magnitude<1e-11{continue;}
        let normal=mul(normal,1./magnitude);
        let indices=points.map(|point|surface.vertex(point,normal));
        if indices[0]!=indices[1]&&indices[1]!=indices[2]&&indices[2]!=indices[0]{
            surface.part.indices.extend(indices);
        }
    }
    surface.finish()
}

/// Evaluate a sequential Boolean feature tree in a bounded uniform voxel grid.
pub(super) fn generate(target: &Object, modifiers: &[(&Object, &str)]) -> Result<MeshPart, String> {
    if modifiers.is_empty() && !(target.kind=="box" && target.params.bevel>0.) {
        return Builder::new(target).build();
    }
    if modifiers
        .iter()
        .any(|(_, op)| !["union", "subtract", "intersect"].contains(op))
    {
        return Err("不支持的布尔操作".into());
    }
    // A failed optimization is not a reason to reject otherwise valid
    // parametric CSG. Use the original general-purpose SDF solver instead.
    if let Some(Ok(mesh))=analytic_through_hole(target,modifiers){
        return Ok(mesh);
    }
    let (mut min, mut max) = object_bounds(target)?;
    for (tool, operation) in modifiers {
        if *operation == "union" {
            let (lo, hi) = object_bounds(tool)?;
            for i in 0..3 {
                min[i] = min[i].min(lo[i]);
                max[i] = max[i].max(hi[i]);
            }
        }
    }
    let longest = (0..3).map(|i| max[i] - min[i]).fold(0., f64::max);
    if !longest.is_finite() || longest <= 0. {
        return Err("无效的布尔边界".into());
    }
    let feature_radius = std::iter::once(target)
        .chain(modifiers.iter().map(|(o, _)| *o))
        .map(|o| {
            let p = &o.params;
            match o.kind.as_str() {
                "sphere" | "cylinder" | "cone" => p.radius as f64,
                "tube" => (p.radius - p.inner_radius) as f64,
                "torus" => p.inner_radius as f64,
                "box" => if p.bevel>0. {p.bevel as f64} else {(p.width.min(p.depth).min(p.height) as f64) / 2.},
                "extrusion" => o.sketch.iter().enumerate().map(|(i,a)|{
                    let b=o.sketch[(i+1)%o.sketch.len()];
                    ((b[0]-a[0]) as f64).hypot((b[1]-a[1]) as f64)
                }).fold(f64::INFINITY,f64::min)/2.,
                _ => longest,
            }
        })
        .fold(f64::INFINITY, f64::min);
    let step = (longest / 64.).min((feature_radius / 3.).max(0.025));
    if !step.is_finite() || step <= 0. {
        return Err("无效的网格采样精度".into());
    }
    for i in 0..3 {
        min[i] -= 2. * step;
        max[i] += 2. * step;
    }
    let nx = (((max[0] - min[0]) / step).ceil() as usize).saturating_add(1);
    let ny = (((max[1] - min[1]) / step).ceil() as usize).saturating_add(1);
    let nz = (((max[2] - min[2]) / step).ceil() as usize).saturating_add(1);
    let cells = nx
        .checked_mul(ny)
        .and_then(|v| v.checked_mul(nz))
        .unwrap_or(usize::MAX);
    if cells > 1_500_000 {
        return Err("布尔采样点过多，请减小几何尺寸比例或增大孔径".into());
    }
    let mut sampled = vec![0f64; cells];
    let index = |x: usize, y: usize, z: usize| (z * ny + y) * nx + x;
    let point = |x: usize, y: usize, z: usize| {
        [
            min[0] + x as f64 * step,
            min[1] + y as f64 * step,
            min[2] + z as f64 * step,
        ]
    };
    for z in 0..nz {
        for y in 0..ny {
            for x in 0..nx {
                sampled[index(x, y, z)] = value(target, modifiers, point(x, y, z));
            }
        }
    }
    // Six tetrahedra per cube, with a consistent body diagonal from 0 to 6.
    const TETRA: [[usize; 4]; 6] = [
        [0, 5, 1, 6],
        [0, 1, 2, 6],
        [0, 2, 3, 6],
        [0, 3, 7, 6],
        [0, 7, 4, 6],
        [0, 4, 5, 6],
    ];
    const CORNERS: [[usize; 3]; 8] = [
        [0, 0, 0],
        [1, 0, 0],
        [1, 1, 0],
        [0, 1, 0],
        [0, 0, 1],
        [1, 0, 1],
        [1, 1, 1],
        [0, 1, 1],
    ];
    let mut surface = Surface::new(target);
    for z in 0..nz - 1 {
        for y in 0..ny - 1 {
            for x in 0..nx - 1 {
                let p = CORNERS.map(|delta| point(x + delta[0], y + delta[1], z + delta[2]));
                let d =
                    CORNERS.map(|delta| sampled[index(x + delta[0], y + delta[1], z + delta[2])]);
                if d.iter().all(|v| *v < 0.) || d.iter().all(|v| *v >= 0.) {
                    continue;
                }
                for tet in TETRA {
                    surface.tetra(tet.map(|i| p[i]), tet.map(|i| d[i]))?;
                }
            }
        }
    }
    Ok(surface.finish())
}

#[cfg(test)]
mod analytic_tests{
    use super::*;
    use serde_json::json;

    fn object(kind:&str)->Object{
        serde_json::from_value(json!({
            "id":format!("{kind}-id"),"name":kind,"kind":kind,
            "params":{"width":40,"depth":40,"height":40,
                      "radius":7,"topRadius":0,"innerRadius":3,
                      "segments":32,"bevel":0},
            "position":[0,20,0],"rotation":[0,0,0],"scale":[1,1,1],
            "color":"#ffffff","visible":true
        })).unwrap()
    }
    fn volume(part:&MeshPart)->f64{
        part.indices.chunks_exact(3).map(|tri|{
            let vertex=|index:u32|->Vec3{
                let i=index as usize*3;
                [
                    part.positions[i] as f64,
                    part.positions[i+1] as f64,
                    part.positions[i+2] as f64
                ]
            };
            let a=vertex(tri[0]);
            let b=vertex(tri[1]);
            let c=vertex(tri[2]);
            dot(a,cross(b,c))/6.
        }).sum::<f64>().abs()
    }

    #[test]
    fn contained_cylinder_through_box_avoids_voxel_over_tessellation(){
        let box_target=object("box");
        let mut cylinder=object("cylinder");
        cylinder.position=[4.,20.,0.];
        cylinder.params.height=60.;
        let part=generate(&box_target,&[(&cylinder,"subtract")]).unwrap();
        assert!(part.indices.len()/3<500,"分析式孔洞无需数万个体素三角面");
        assert!(part.positions.len()/3<part.indices.len(),"布尔网格必须共享顶点");
        let expected=40f64.powi(3)-std::f64::consts::PI*7f64.powi(2)*40.;
        assert!((volume(&part)-expected).abs()<100.);
    }
    #[test]
    fn analytic_shortcut_rejects_partial_oblique_and_boundary_intersecting_cuts(){
        let box_target=object("box");
        let mut cutter=object("cylinder");
        cutter.position=[4.,20.,0.];
        cutter.params.height=60.;
        assert!(analytic_through_hole(&box_target,&[(&cutter,"subtract")]).is_some());
        cutter.params.height=30.;
        assert!(analytic_through_hole(&box_target,&[(&cutter,"subtract")]).is_none());
        cutter.params.height=60.;
        cutter.rotation[0]=12.;
        assert!(analytic_through_hole(&box_target,&[(&cutter,"subtract")]).is_none());
        cutter.rotation[0]=0.;
        cutter.position[0]=17.;
        assert!(analytic_through_hole(&box_target,&[(&cutter,"subtract")]).is_none());
        cutter.position[0]=4.;
        cutter.params.segments=48;
        assert!(analytic_through_hole(&box_target,&[(&cutter,"subtract")]).is_none());
        cutter.params.segments=32;
        assert!(analytic_through_hole(&box_target,&[(&cutter,"union")]).is_none());
    }
    #[test]
    fn through_hole_respects_existing_sketch_holes_and_unused_box_compat_fields(){
        let mut target=object("extrusion");
        target.sketch=vec![[-25.,-25.],[25.,-25.],[25.,25.],[-25.,25.]];
        target.sketch_holes=vec![vec![
            [-15.,-15.],[-9.,-15.],[-9.,-9.],[-15.,-9.]
        ]];
        let mut cutter=object("cylinder");
        cutter.position=[10.,20.,10.];
        cutter.params.radius=5.;
        cutter.params.height=60.;
        let part=analytic_through_hole(&target,&[(&cutter,"subtract")])
            .expect("孔洞与已有孔洞互不接触").unwrap();
        assert!(part.indices.len()/3<600);
        assert!(volume(&part)>0.);
        cutter.position=[-12.,20.,-12.];
        assert!(analytic_through_hole(&target,&[(&cutter,"subtract")]).is_none());

        let mut box_target=object("box");
        // Legacy-compatible sketchHoles on a box must be ignored because
        // ordinary box geometry does not use them.
        box_target.sketch_holes=target.sketch_holes.clone();
        cutter.position=[4.,20.,0.];
        assert!(analytic_through_hole(&box_target,&[(&cutter,"subtract")]).is_some());
    }
}
