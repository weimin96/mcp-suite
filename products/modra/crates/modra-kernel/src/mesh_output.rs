mod encoding;
mod views;

use crate::{MeshPart, MeshResult};
use std::{collections::BTreeMap, fmt::Write as _, io::Read};

const INPUT_LIMIT: usize = 32 * 1024 * 1024;
const TRIANGLE_LIMIT: usize = 500_000;
const VERTEX_LIMIT: usize = 1_500_000;
const PART_LIMIT: usize = 2048;
type Vec3 = [f64; 3];

pub(super) fn is_operation(mode: &str) -> bool {
    matches!(
        mode,
        "pack-render-v1" | "pack-svg-v1" | "pack-3mf-v1" | "pack-clearance-v1"
    )
}

pub(super) fn read_input(reader: impl Read) -> Result<String, String> {
    let mut input = String::new();
    reader
        .take(INPUT_LIMIT as u64 + 1)
        .read_to_string(&mut input)
        .map_err(|e| e.to_string())?;
    if input.len() > INPUT_LIMIT {
        return Err("mesh input exceeds 32 MiB".into());
    }
    Ok(input)
}

fn vertex(part: &MeshPart, index: u32) -> Vec3 {
    let start = index as usize * 3;
    std::array::from_fn(|axis| f64::from(part.positions[start + axis]))
}

fn triangle(part: &MeshPart, indices: &[u32]) -> [Vec3; 3] {
    std::array::from_fn(|i| vertex(part, indices[i]))
}

#[derive(Clone, Copy, serde::Serialize)]
struct Aabb {
    min: Vec3,
    max: Vec3,
}

impl Aabb {
    fn at(point: Vec3) -> Self {
        Self {
            min: point,
            max: point,
        }
    }

    fn include(&mut self, other: Self) {
        for axis in 0..3 {
            self.min[axis] = self.min[axis].min(other.min[axis]);
            self.max[axis] = self.max[axis].max(other.max[axis]);
        }
    }
}

fn validate(mesh: &MeshResult) -> Result<Vec<Aabb>, String> {
    if mesh.parts.is_empty() || mesh.parts.len() > PART_LIMIT {
        return Err(format!("mesh must contain 1..={PART_LIMIT} parts"));
    }
    let mut triangles = 0;
    let mut vertices = 0;
    let mut bounds = Vec::with_capacity(mesh.parts.len());
    for (i, part) in mesh.parts.iter().enumerate() {
        let count = part.positions.len() / 3;
        if part.positions.len() % 3 != 0
            || part.indices.len() % 3 != 0
            || part.indices.is_empty()
            || part.positions.iter().any(|x| !x.is_finite())
            || part.indices.iter().any(|&index| index as usize >= count)
        {
            return Err(format!(
                "invalid positions or triangle indices in mesh part {i}"
            ));
        }
        triangles += part.indices.len() / 3;
        vertices += count;
        if triangles > TRIANGLE_LIMIT || vertices > VERTEX_LIMIT {
            return Err(format!(
                "mesh exceeds {TRIANGLE_LIMIT} triangles or {VERTEX_LIMIT} vertices"
            ));
        }
        let mut bound = Aabb::at(vertex(part, part.indices[0]));
        for &index in &part.indices[1..] {
            bound.include(Aabb::at(vertex(part, index)));
        }
        bounds.push(bound);
    }
    Ok(bounds)
}

pub(super) fn execute(mode: &str, args: &[String], mesh: &MeshResult) -> Result<Vec<u8>, String> {
    let bounds = validate(mesh)?;
    match (mode, args) {
        ("pack-render-v1", [size]) => {
            let size = size.parse::<usize>().ok().filter(|n| (64..=1024).contains(n))
                .ok_or("render tile size must be an integer in 64..=1024")?;
            views::render(mesh, size)
        }
        ("pack-svg-v1", [view]) => views::svg(mesh, view),
        ("pack-3mf-v1", []) => three_mf(mesh),
        ("pack-clearance-v1", [distance]) => {
            let distance = distance.parse::<f64>().ok().filter(|x| x.is_finite() && *x >= 0.0)
                .ok_or("clearance threshold must be a finite nonnegative number in mm")?;
            clearance(mesh, &bounds, distance)
        }
        _ => Err("expected pack-render-v1 <tile-px>, pack-svg-v1 <top|front|right>, pack-3mf-v1, or pack-clearance-v1 <mm>".into()),
    }
}

fn clearance(mesh: &MeshResult, bounds: &[Aabb], threshold: f64) -> Result<Vec<u8>, String> {
    let mut objects = BTreeMap::<&str, Aabb>::new();
    for (part, &bound) in mesh.parts.iter().zip(bounds) {
        let id = part.owner_id.as_deref().unwrap_or(&part.id);
        if id.is_empty() || id.len() > 256 {
            return Err("assembly object IDs must contain 1..=256 bytes".into());
        }
        objects
            .entry(id)
            .and_modify(|b| b.include(bound))
            .or_insert(bound);
    }
    if objects.len() > 256 {
        return Err("clearance supports at most 256 assembly objects".into());
    }
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Pair<'a> {
        object_ids: [&'a str; 2],
        relation: &'static str,
        clearance_mm: f64,
    }
    let mut pairs = Vec::new();
    for (&a_id, a) in &objects {
        for (&b_id, b) in
            objects.range::<&str, _>((std::ops::Bound::Excluded(a_id), std::ops::Bound::Unbounded))
        {
            let intersection: Vec3 =
                std::array::from_fn(|i| a.max[i].min(b.max[i]) - a.min[i].max(b.min[i]));
            let distance = intersection
                .iter()
                .map(|&x| (-x).max(0.0).powi(2))
                .sum::<f64>()
                .sqrt();
            if distance <= threshold {
                let relation = if distance > 0.0 {
                    "separated"
                } else if intersection.iter().all(|&x| x > 0.0) {
                    "overlapping"
                } else {
                    "touching"
                };
                pairs.push(Pair {
                    object_ids: [a_id, b_id],
                    relation,
                    clearance_mm: distance,
                });
            }
        }
    }
    serde_json::to_vec(&serde_json::json!({
        "version": 1, "method": "object-aabb", "approximate": true,
        "thresholdMm": threshold, "objectCount": objects.len(), "pairs": pairs
    }))
    .map_err(|e| e.to_string())
}

fn color(value: &str) -> Option<[u8; 3]> {
    let hex = value.strip_prefix('#')?;
    if hex.len() != 6 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(std::array::from_fn(|i| {
        u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).unwrap()
    }))
}

fn escape_xml(value: &str) -> String {
    let mut escaped = String::new();
    for c in value.chars() {
        match c {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\t'
            | '\n'
            | '\r'
            | ' '..='\u{d7ff}'
            | '\u{e000}'..='\u{fffd}'
            | '\u{10000}'..='\u{10ffff}' => escaped.push(c),
            _ => escaped.push('\u{fffd}'),
        }
    }
    escaped
}

fn delta(a: Vec3, b: Vec3) -> Vec3 {
    std::array::from_fn(|i| a[i] - b[i])
}

fn cross3([u, v, w]: Vec3, [x, y, z]: Vec3) -> Vec3 {
    [v * z - w * y, w * x - u * z, u * y - v * x]
}

fn three_mf(mesh: &MeshResult) -> Result<Vec<u8>, String> {
    use std::collections::HashMap;
    let mut model = String::from(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><basematerials id="1">"#,
    );
    for part in &mesh.parts {
        let [r, g, b] = color(&part.color).unwrap_or([128, 128, 128]);
        write!(
            model,
            r##"<base name="{}" displaycolor="#{r:02X}{g:02X}{b:02X}"/>"##,
            escape_xml(&part.name)
        )
        .unwrap();
    }
    model.push_str("</basematerials>");
    for (i, part) in mesh.parts.iter().enumerate() {
        let id = i + 2;
        // Flat normals can split one geometric vertex across several source indices.
        let mut unique = HashMap::new();
        let mut vertices = Vec::new();
        let mut faces = Vec::with_capacity(part.indices.len() / 3);
        let mut edges = HashMap::<(usize, usize), (u32, i32)>::new();
        let mut volume = 0.0;
        let origin = vertex(part, part.indices[0]);
        for face in part.indices.chunks_exact(3) {
            let points = triangle(part, face);
            let [a, b, c] = points.map(|point| {
                let key = point.map(|x| if x == 0.0 { 0 } else { (x as f32).to_bits() });
                *unique.entry(key).or_insert_with(|| {
                    vertices.push(point.map(|x| x as f32));
                    vertices.len() - 1
                })
            });
            let [p, q, r] = points;
            let normal = cross3(delta(q, p), delta(r, p));
            if normal == [0.0; 3] {
                return Err(format!("3MF mesh part {i} contains a degenerate triangle"));
            }
            volume += delta(p, origin)
                .into_iter()
                .zip(normal)
                .map(|(x, y)| x * y)
                .sum::<f64>();
            for (u, v) in [(a, b), (b, c), (c, a)] {
                let edge = edges.entry((u.min(v), u.max(v))).or_default();
                edge.0 += 1;
                edge.1 += if u < v { 1 } else { -1 };
            }
            faces.push([a, b, c]);
        }
        // Open or inconsistently wound meshes can be exchanged as 3MF surfaces.
        let object_type =
            if faces.len() >= 4 && volume > 0.0 && edges.values().all(|&edge| edge == (2, 0)) {
                "model"
            } else {
                "surface"
            };
        write!(model, r#"<object id="{id}" name="{}" type="{object_type}" pid="1" pindex="{i}"><mesh><vertices>"#,
            escape_xml(&part.name)).unwrap();
        for [x, up, depth] in vertices {
            // Rotate Modra Y-up into 3MF Z-up while preserving handedness and winding.
            let [x, y, z] = [x, -depth, up];
            write!(model, r#"<vertex x="{x}" y="{y}" z="{z}"/>"#).unwrap();
        }
        model.push_str("</vertices><triangles>");
        for [a, b, c] in faces {
            write!(model, r#"<triangle v1="{a}" v2="{b}" v3="{c}"/>"#).unwrap();
        }
        model.push_str("</triangles></mesh></object>");
    }
    model.push_str("</resources><build>");
    for i in 0..mesh.parts.len() {
        write!(model, r#"<item objectid="{}"/>"#, i + 2).unwrap();
    }
    model.push_str("</build></model>");
    Ok(encoding::zip(&[
        ("[Content_Types].xml", br#"<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>"#),
        ("_rels/.rels", br#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>"#),
        ("3D/3dmodel.model", model.as_bytes()),
    ]))
}
