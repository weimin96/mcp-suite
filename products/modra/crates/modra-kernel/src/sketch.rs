//! Editable extrusion of simple contours in the XZ plane.
//! Contours with holes use polygon triangulation; side walls remain exact planes.
use super::{Builder, MeshPart, Object};

pub(super) fn signed_area(poly:&[[f32;2]])->f32{
    poly.iter().enumerate().map(|(i,p)|{
        let q=poly[(i+1)%poly.len()];
        p[0]*q[1]-q[0]*p[1]
    }).sum::<f32>()/2.
}

fn cross(a:[f32;2],b:[f32;2],c:[f32;2])->f32{
    (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])
}

pub(super) fn triangulate(poly:&[[f32;2]])->Result<Vec<[usize;3]>,String>{
    if !(3..=32).contains(&poly.len()){return Err("草图顶点数必须在 3 至 32 之间".into());}
    let area=signed_area(poly);
    if !area.is_finite()||area.abs()<1e-5{return Err("草图轮廓面积无效".into());}
    let winding=area.signum();
    let mut remainder:Vec<usize>=(0..poly.len()).collect();
    let mut faces=Vec::with_capacity(poly.len()-2);
    while remainder.len()>3{
        let mut ear=None;
        for i in 0..remainder.len(){
            let a=remainder[(i+remainder.len()-1)%remainder.len()];
            let b=remainder[i];
            let c=remainder[(i+1)%remainder.len()];
            if cross(poly[a],poly[b],poly[c])*winding<=1e-5{continue;}
            let contains_other=remainder.iter().any(|k|{
                if *k==a||*k==b||*k==c{return false;}
                let x=poly[*k];
                cross(poly[a],poly[b],x)*winding>=-1e-5&&
                cross(poly[b],poly[c],x)*winding>=-1e-5&&
                cross(poly[c],poly[a],x)*winding>=-1e-5
            });
            if !contains_other {ear=Some((i,[a,b,c]));break;}
        }
        let Some((i,face))=ear else{return Err("草图无效：无法三角化，可能存在自交或重复顶点".into());};
        faces.push(face);
        remainder.remove(i);
    }
    faces.push([remainder[0],remainder[1],remainder[2]]);
    Ok(faces)
}

pub(super) fn extrude(object:&Object)->Result<MeshPart,String>{
    extrude_contours(object,&object.sketch,&object.sketch_holes)
}

/// Analytic contour extrusion, shared by ordinary sketch extrusions and
/// simple through-hole CSG. Polygonized circular cutter walls are tessellated
/// at the cutter's own segment count rather than at voxel-grid resolution.
pub(super) fn extrude_contours(
    object:&Object,
    points:&[[f32;2]],
    holes:&[Vec<[f32;2]>],
)->Result<MeshPart,String>{
    let mut points_flat=points.to_vec();
    let mut hole_indices=Vec::new();
    for hole in holes{
        if !(3..=32).contains(&hole.len()){return Err("草图内孔顶点数必须在 3 至 32 之间".into());}
        hole_indices.push(points_flat.len());
        points_flat.extend_from_slice(hole);
    }
    let faces:Vec<[usize;3]>=if holes.is_empty(){
        triangulate(points)?
    }else{
        let coords:Vec<f64>=points_flat.iter().flat_map(|p|[p[0] as f64,p[1] as f64]).collect();
        let indices=earcutr::earcut(&coords,&hole_indices,2)
            .map_err(|e|format!("带孔草图三角化失败: {e}"))?;
        if indices.len()%3!=0||indices.is_empty(){return Err("带孔草图没有生成有效表面".into());}
        indices.chunks_exact(3).map(|face|[face[0],face[1],face[2]]).collect()
    };
    let half=object.params.height/2.;
    let mut builder=Builder::new(object);
    for [a,b,c] in faces {
        let [a,b,c]=[points_flat[a],points_flat[b],points_flat[c]];
        let at=|v:[f32;2],y:f32|[v[0],y,v[1]];
        builder.triangle(at(a,half),at(b,half),at(c,half),[0.,1.,0.]);
        builder.triangle(at(a,-half),at(c,-half),at(b,-half),[0.,-1.,0.]);
    }
    for (ring_index,ring) in std::iter::once(points).chain(holes.iter().map(Vec::as_slice)).enumerate(){
        let winding=signed_area(ring).signum() * if ring_index==0 {1.} else {-1.};
        for (i,a) in ring.iter().enumerate(){
            let b=ring[(i+1)%ring.len()];
            let delta=[b[0]-a[0],b[1]-a[1]];
            if delta[0].hypot(delta[1])<1e-4{return Err("草图含重复相邻顶点".into());}
            let normal=[delta[1]*winding,0.,-delta[0]*winding];
            builder.quad([a[0],-half,a[1]],[b[0],-half,b[1]],
                         [b[0],half,b[1]],[a[0],half,a[1]],normal);
        }
    }
    Ok(builder.part)
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn triangulates_concave_outline(){
        let polygon=[[-20.,-20.],[20.,-20.],[20.,0.],[0.,0.],[0.,20.],[-20.,20.]];
        assert_eq!(triangulate(&polygon).unwrap().len(),4);
        let reversed:Vec<_>=polygon.into_iter().rev().collect();
        assert_eq!(triangulate(&reversed).unwrap().len(),4);
    }
    #[test]
    fn rejects_degenerate_outline(){
        assert!(triangulate(&[[0.,0.],[1.,0.],[2.,0.]]).is_err());
    }
}
