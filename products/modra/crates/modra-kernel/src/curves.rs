//! Editable curve display and mesh-based revolve, loft and sweep operations.
//! The exported geometry is triangulated; source control points remain in the project.
use super::{cross, dot, norm, sketch, subtract, Builder, MeshPart, Object, Point};
use std::f32::consts::PI;

fn add(a:Point,b:Point)->Point{[a[0]+b[0],a[1]+b[1],a[2]+b[2]]}
fn mul(v:Point,s:f32)->Point{[v[0]*s,v[1]*s,v[2]*s]}

fn interpolate(points:&[Point])->Vec<Point>{
    let mut result=Vec::with_capacity((points.len()-1)*8+1);
    for i in 0..points.len()-1{
        let p0=points[i.saturating_sub(1)];
        let p1=points[i];
        let p2=points[i+1];
        let p3=points[(i+2).min(points.len()-1)];
        for step in 0..8{
            let t=step as f32/8.;
            let t2=t*t;let t3=t2*t;
            let point=std::array::from_fn(|axis|{
                0.5*((2.*p1[axis])+(-p0[axis]+p2[axis])*t+
                    (2.*p0[axis]-5.*p1[axis]+4.*p2[axis]-p3[axis])*t2+
                    (-p0[axis]+3.*p1[axis]-3.*p2[axis]+p3[axis])*t3)
            });
            result.push(point);
        }
    }
    result.push(*points.last().unwrap());
    result
}

/// Parallel-transport frames avoid a Frenet frame flipping at low curvature.
fn frames(path:&[Point])->Result<Vec<(Point,Point,Point)>,String>{
    if path.len()<2{return Err("扫掠路径至少需要两个点".into());}
    let mut result=Vec::with_capacity(path.len());
    let mut prev_t=[0.,0.,0.];
    let mut prev_u=[0.,0.,0.];
    for i in 0..path.len(){
        let diff=if i==0{subtract(path[1],path[0])}
            else if i==path.len()-1{subtract(path[i],path[i-1])}
            else{subtract(path[i+1],path[i-1])};
        if dot(diff,diff)<1e-8{return Err("路径存在回折或重复点，无法构建稳定截面".into());}
        let t=norm(diff);
        let u=if i==0{
            let base=if t[1].abs()>0.9{[1.,0.,0.]}else{[0.,1.,0.]};
            norm(cross(base,t))
        }else{
            let axis=cross(prev_t,t);
            let sine=dot(axis,axis).sqrt();
            let cosine=dot(prev_t,t).clamp(-1.,1.);
            if cosine < -0.9999{return Err("扫掠路径不能包含 180 度尖锐折返".into());}
            let rotated=if sine<1e-6{prev_u}else{
                let k=mul(axis,1./sine);
                add(add(mul(prev_u,cosine),mul(cross(k,prev_u),sine)),
                    mul(k,dot(k,prev_u)*(1.-cosine)))
            };
            norm(subtract(rotated,mul(t,dot(rotated,t))))
        };
        let v=norm(cross(t,u));
        result.push((t,u,v));
        prev_t=t;prev_u=u;
    }
    Ok(result)
}

fn sweep(builder:&mut Builder<'_>, profile:&[[f32;2]],path:&[Point],caps:bool)->Result<(),String>{
    let orientation=sketch::signed_area(profile).signum();
    let frames=frames(path)?;
    let at=|i:usize,p:[f32;2]|->Point{
        let (_,u,v)=frames[i];
        add(path[i],add(mul(u,p[0]),mul(v,p[1])))
    };
    for i in 0..path.len()-1{
        for j in 0..profile.len(){
            let next=(j+1)%profile.len();
            let delta=[profile[next][0]-profile[j][0],profile[next][1]-profile[j][1]];
            let (_,u,v)=frames[i];
            let normal=add(mul(u,delta[1]*orientation),mul(v,-delta[0]*orientation));
            builder.quad(at(i,profile[j]),at(i,profile[next]),
                at(i+1,profile[next]),at(i+1,profile[j]),normal);
        }
    }
    if caps{
        for [a,b,c] in sketch::triangulate(profile)?{
            let last=path.len()-1;
            builder.triangle(at(0,profile[a]),at(0,profile[b]),at(0,profile[c]),
                mul(frames[0].0,-1.));
            builder.triangle(at(last,profile[a]),at(last,profile[b]),at(last,profile[c]),
                frames[last].0);
        }
    }
    Ok(())
}

fn circle(radius:f32,segments:usize)->Vec<[f32;2]>{
    (0..segments).map(|i|{
        let a=2.*PI*i as f32/segments as f32;
        [radius*a.cos(),radius*a.sin()]
    }).collect()
}

pub(super) fn tessellate_curve(object:&Object,path:&[Point])->Result<MeshPart,String>{
    let mut builder=Builder::new(object);
    sweep(&mut builder,&circle(object.params.radius,12),path,true)?;
    Ok(builder.part)
}

/// A closed planar Profile uses cyclic tangents and a fixed world-up frame.
/// Repeating its first point in the open-path sweep would produce a different
/// terminal tangent and leave a non-watertight seam at closure.
fn closed_profile_tube(builder:&mut Builder<'_>,profile:&[[f32;2]],radius:f32){
    let n=profile.len();
    let ring=circle(radius,12);
    let frames=(0..n).map(|i|{
        let previous=profile[(i+n-1)%n];
        let next=profile[(i+1)%n];
        let tangent=norm([next[0]-previous[0],0.,next[1]-previous[1]]);
        let up=[0.,1.,0.];
        let side=norm(cross(tangent,up));
        (up,side)
    }).collect::<Vec<_>>();
    let at=|i:usize,j:usize|->Point{
        let center=profile[i];
        let (up,side)=frames[i];
        add([center[0],0.,center[1]],
            add(mul(up,ring[j][0]),mul(side,ring[j][1])))
    };
    for i in 0..n{
        let next=(i+1)%n;
        for j in 0..ring.len(){
            let next_ring=(j+1)%ring.len();
            let (up,side)=frames[i];
            let normal=add(mul(up,ring[j][0]+ring[next_ring][0]),
                mul(side,ring[j][1]+ring[next_ring][1]));
            builder.quad(at(i,j),at(i,next_ring),at(next,next_ring),at(next,j),normal);
        }
    }
}

fn revolve(builder:&mut Builder<'_>,profile:&[[f32;2]],segments:usize){
    let winding=sketch::signed_area(profile).signum();
    for j in 0..profile.len(){
        let a=profile[j];let b=profile[(j+1)%profile.len()];
        let dr=b[0]-a[0];let dy=b[1]-a[1];
        for i in 0..segments{
            let angle=2.*PI*i as f32/segments as f32;
            let next=2.*PI*(i+1) as f32/segments as f32;
            let at=|p:[f32;2],t:f32|[p[0]*t.cos(),p[1],p[0]*t.sin()];
            let middle=(angle+next)/2.;
            let normal=[dy*middle.cos()*winding,-dr*winding,dy*middle.sin()*winding];
            builder.quad(at(a,angle),at(a,next),at(b,next),at(b,angle),normal);
        }
    }
}

fn loft(builder:&mut Builder<'_>)->Result<(),String>{
    let sections=&builder.object.sections;
    if sections.len()<2{return Err("放样至少需要两个截面".into());}
    let first=&sections[0].points;
    let orientation=sketch::signed_area(first).signum();
    for i in 0..sections.len()-1{
        let lower=&sections[i];let upper=&sections[i+1];
        if lower.points.len()!=upper.points.len(){return Err("放样截面顶点数不一致".into());}
        for j in 0..first.len(){
            let next=(j+1)%first.len();
            let a=lower.points[j];let b=lower.points[next];
            let c=upper.points[next];let d=upper.points[j];
            let normal=[(b[1]-a[1])*orientation,0.,(a[0]-b[0])*orientation];
            builder.quad([a[0],lower.height,a[1]],[b[0],lower.height,b[1]],
                [c[0],upper.height,c[1]],[d[0],upper.height,d[1]],normal);
        }
    }
    let bottom=&sections[0];let top=sections.last().unwrap();
    for [a,b,c] in sketch::triangulate(first)?{
        for (section,outward) in [(bottom,[0.,-1.,0.]),(top,[0.,1.,0.])]{
            let at=|i:usize|[section.points[i][0],section.height,section.points[i][1]];
            builder.triangle(at(a),at(b),at(c),outward);
        }
    }
    Ok(())
}

pub(super) fn build(object:&Object)->Result<MeshPart,String>{
    let mut builder=Builder::new(object);
    match object.kind.as_str(){
        "revolve"=>revolve(&mut builder,&object.sketch,object.params.segments),
        "loft"=>loft(&mut builder)?,
        "sweep"=>{
            let path=if object.path_mode.as_deref()==Some("spline"){
                interpolate(&object.path)
            }else{object.path.clone()};
            sweep(&mut builder,&object.sketch,&path,true)?;
        },
        "polyline"|"spline"=>{
            let path=if object.kind=="spline"{interpolate(&object.path)}else{object.path.clone()};
            sweep(&mut builder,&circle(object.params.radius,12),&path,true)?;
        },
        "profile"=>{
            closed_profile_tube(&mut builder,&object.sketch,object.params.radius);
        },
        _=>return Err("不支持的曲线或截面类型".into())
    }
    Ok(builder.part)
}
