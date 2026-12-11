use super::{color, cross3, delta, encoding, triangle, vertex, Aabb, MeshResult, Vec3};
use std::fmt::Write as _;

#[derive(Clone, Copy)]
enum View {
    Top,
    Front,
    Right,
    Isometric,
}

fn dot(a: Vec3, b: Vec3) -> f64 {
    a.into_iter().zip(b).map(|(x, y)| x * y).sum()
}

impl View {
    fn project(self, [x, y, z]: Vec3) -> Vec3 {
        // Positive depth points toward the viewer. The second coordinate follows screen Y.
        match self {
            Self::Top => [x, z, y],
            Self::Front => [x, -y, z],
            Self::Right => [-z, -y, x],
            Self::Isometric => [
                (x - z) / 2.0_f64.sqrt(),
                (x + z - 2.0 * y) / 6.0_f64.sqrt(),
                (x + z + y) / 3.0_f64.sqrt(),
            ],
        }
    }

    fn bounds(self, mesh: &MeshResult) -> Aabb {
        let mut bounds = Aabb::at(self.project(vertex(&mesh.parts[0], mesh.parts[0].indices[0])));
        for part in &mesh.parts {
            for &index in &part.indices {
                bounds.include(Aabb::at(self.project(vertex(part, index))));
            }
        }
        bounds
    }
}

struct Frame {
    bounds: Aabb,
    center: [f64; 2],
    scale: f64,
}

impl Frame {
    fn new(bounds: Aabb, width: f64, height: f64) -> Self {
        let [dx, dy, _] = std::array::from_fn(|i| bounds.max[i] - bounds.min[i]);
        let scale = if dx > 0.0 || dy > 0.0 {
            (width / dx).min(height / dy)
        } else {
            1.0
        };
        Self {
            bounds,
            center: [width / 2.0, height / 2.0],
            scale,
        }
    }

    fn screen(&self, [x, y, z]: Vec3) -> Vec3 {
        [
            (x - self.bounds.min[0] - (self.bounds.max[0] - self.bounds.min[0]) / 2.0) * self.scale
                + self.center[0],
            (y - self.bounds.min[1] - (self.bounds.max[1] - self.bounds.min[1]) / 2.0) * self.scale
                + self.center[1],
            z - self.bounds.min[2],
        ]
    }
}

fn edge(a: Vec3, b: Vec3, x: f64, y: f64) -> f64 {
    (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])
}

fn shade([a, b, c]: [Vec3; 3], rgb: [u8; 3]) -> [u8; 3] {
    let normal = cross3(delta(b, a), delta(c, a));
    let length = dot(normal, normal).sqrt();
    let intensity = 0.4 + 0.6 * (dot(normal, [-0.48, -0.36, 0.8]) / length).abs();
    rgb.map(|c| (f64::from(c) * intensity).round() as u8)
}

pub(super) fn render(mesh: &MeshResult, size: usize) -> Result<Vec<u8>, String> {
    let width = size * 2;
    let mut pixels = vec![245; width * width * 3];
    let mut depth = vec![f64::NEG_INFINITY; size * size];
    // Bound the actual raster loop, including extreme stacks of screen-filling faces.
    let mut remaining = 120_000_000usize;
    for (tile, view) in [View::Top, View::Front, View::Right, View::Isometric]
        .into_iter()
        .enumerate()
    {
        depth.fill(f64::NEG_INFINITY);
        let mut frame = Frame::new(view.bounds(mesh), size as f64 * 0.84, size as f64 * 0.84);
        frame.center = [size as f64 / 2.0; 2];
        for part in &mesh.parts {
            let rgb = color(&part.color).unwrap_or([99, 130, 153]);
            for face in part.indices.chunks_exact(3) {
                let projected = triangle(part, face).map(|point| view.project(point));
                let [a, b, c] = projected.map(|point| frame.screen(point));
                let area = edge(a, b, c[0], c[1]);
                if area == 0.0 {
                    continue;
                }
                let range = |axis: usize| {
                    let min = a[axis].min(b[axis]).min(c[axis]).floor() as usize;
                    let max = a[axis].max(b[axis]).max(c[axis]).ceil() as usize;
                    min.min(size)..max.min(size)
                };
                let (xs, ys) = (range(0), range(1));
                remaining = remaining.checked_sub(xs.len() * ys.len()).ok_or(
                    "render exceeds raster work limit; use smaller tiles or a simpler mesh",
                )?;
                let rgb = shade(projected, rgb);
                for y in ys {
                    for x in xs.clone() {
                        let (px, py) = (x as f64 + 0.5, y as f64 + 0.5);
                        let wa = edge(b, c, px, py) / area;
                        let wb = edge(c, a, px, py) / area;
                        let wc = edge(a, b, px, py) / area;
                        if wa < 0.0 || wb < 0.0 || wc < 0.0 {
                            continue;
                        }
                        let z = wa * a[2] + wb * b[2] + wc * c[2];
                        let index = y * size + x;
                        if z > depth[index] {
                            depth[index] = z;
                            let offset =
                                ((y + (tile / 2) * size) * width + x + (tile % 2) * size) * 3;
                            pixels[offset..offset + 3].copy_from_slice(&rgb);
                        }
                    }
                }
            }
        }
    }
    Ok(encoding::png(width, width, &pixels))
}

pub(super) fn svg(mesh: &MeshResult, name: &str) -> Result<Vec<u8>, String> {
    let (view, horizontal, vertical) = match name {
        "top" => (View::Top, "X", "Z"),
        "front" => (View::Front, "X", "Y"),
        "right" => (View::Right, "Z", "Y"),
        _ => return Err("SVG view must be top, front or right".into()),
    };
    if mesh
        .parts
        .iter()
        .map(|part| part.indices.len() / 3)
        .sum::<usize>()
        > 100_000
    {
        return Err("SVG supports at most 100000 triangles".into());
    }
    let bounds = view.bounds(mesh);
    let mut frame = Frame::new(bounds, 720.0, 440.0);
    frame.center = [464.0, 304.0];
    let [left, top, _] = frame.screen(bounds.min);
    let [right, bottom, _] = frame.screen(bounds.max);
    let dx = bounds.max[0] - bounds.min[0];
    let dy = bounds.max[1] - bounds.min[1];
    let mut svg = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 620" role="img"><title>{name} orthographic mesh projection</title><desc>Triangle edges and projected extents in millimeters</desc><rect width="960" height="620" fill="white"/><g fill="none" stroke-width="0.7">"#
    );
    for part in &mesh.parts {
        let [r, g, b] = color(&part.color).unwrap_or([51, 65, 85]);
        write!(svg, r##"<path stroke="#{r:02x}{g:02x}{b:02x}" d=""##).unwrap();
        for face in part.indices.chunks_exact(3) {
            let [[a, b, _], [c, d, _], [e, f, _]] =
                triangle(part, face).map(|point| frame.screen(view.project(point)));
            write!(svg, "M{a:.6},{b:.6}L{c:.6},{d:.6}L{e:.6},{f:.6}Z").unwrap();
        }
        svg.push_str("\"/>");
    }
    let x = left - 24.0;
    let y = bottom + 24.0;
    let mid_x = (left + right) / 2.0;
    let mid_y = (top + bottom) / 2.0;
    let label_y = y + 22.0;
    let label_x = x - 10.0;
    write!(svg, r##"</g><g stroke="#334155" fill="none">
<rect x="{left}" y="{top}" width="{}" height="{}" stroke-dasharray="4 4"/>
<path d="M{left},{bottom} V{y} H{right} V{bottom} M{left},{top} H{x} V{bottom} H{left}"/>
<path d="M{},{} h8 M{},{} h8 M{},{} v8 M{},{} v8"/>
</g><g fill="#0f172a" font-family="sans-serif" font-size="14" text-anchor="middle">
<text x="{mid_x}" y="{label_y}">{horizontal} {} mm</text>
<text x="{label_x}" y="{mid_y}" transform="rotate(-90 {label_x} {mid_y})">{vertical} {} mm</text></g></svg>"##,
        right-left, bottom-top, x-4.0, top, x-4.0, bottom, left, y-4.0, right, y-4.0,
        dimension(dx), dimension(dy)).unwrap();
    Ok(svg.into_bytes())
}

fn dimension(value: f64) -> String {
    if value != 0.0 && !(0.001..1e9).contains(&value) {
        format!("{value:.6e}")
    } else {
        format!("{value:.6}")
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_owned()
    }
}
