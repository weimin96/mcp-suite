//! Parametric architectural lattice tower. The default proportions are a
//! 1:1000 conceptual Canton Tower study, not a structural engineering model.
//! Each column/ring/brace is a closed swept tube; intersections are not B-Rep
//! unions. Exported mesh is for visualization, not 3D printing or construction.
use super::{
    cross, norm, subtract, Builder, MeshPart, Object, Point, TowerFloorOverride, TowerParams,
};
use std::f32::consts::PI;

fn smoothstep(value: f32) -> f32 {
    let v = value.clamp(0., 1.);
    v * v * (3. - 2. * v)
}
fn profile(t: f32, p: &TowerParams) -> (f32, f32) {
    if t <= p.waist_level {
        let q = smoothstep(t / p.waist_level);
        (
            p.base_radius_x * (1. - q) + p.waist_radius_x * q,
            p.base_radius_z * (1. - q) + p.waist_radius_z * q,
        )
    } else {
        let q = smoothstep((t - p.waist_level) / (1. - p.waist_level));
        (
            p.waist_radius_x * (1. - q) + p.top_radius_x * q,
            p.waist_radius_z * (1. - q) + p.top_radius_z * q,
        )
    }
}

fn envelope(t: f32, angle: f32, p: &TowerParams) -> Point {
    let (rx, rz) = profile(t, p);
    [
        rx * angle.cos(),
        (t - 0.5) * p.body_height,
        rz * angle.sin(),
    ]
}

fn add(a: Point, b: Point) -> Point {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}
fn times(a: Point, t: f32) -> Point {
    [a[0] * t, a[1] * t, a[2] * t]
}

fn make_pipe(builder: &mut Builder<'_>, path: &[Point], radius: f32, closed: bool) {
    let length = path.len();
    if length < 2 {
        return;
    }
    const SIDES: usize = 7;
    let mut sections = Vec::with_capacity(length);
    let mut tangents = Vec::with_capacity(length);
    for i in 0..length {
        let before = path[if i == 0 {
            if closed {
                length - 1
            } else {
                0
            }
        } else {
            i - 1
        }];
        let after = path[if i + 1 == length {
            if closed {
                0
            } else {
                length - 1
            }
        } else {
            i + 1
        }];
        let tangent = norm(subtract(after, before));
        let axis = if tangent[1].abs() < 0.9 {
            [0., 1., 0.]
        } else {
            [1., 0., 0.]
        };
        let u = norm(cross(tangent, axis));
        let v = norm(cross(tangent, u));
        tangents.push(tangent);
        let mut section = Vec::with_capacity(SIDES);
        for j in 0..SIDES {
            let theta = 2. * PI * j as f32 / SIDES as f32;
            section.push(add(
                path[i],
                times(add(times(u, theta.cos()), times(v, theta.sin())), radius),
            ));
        }
        sections.push(section);
    }
    for i in 0..(if closed { length } else { length - 1 }) {
        let next = (i + 1) % length;
        for k in 0..SIDES {
            let j = (k + 1) % SIDES;
            let (a, b, c, d) = (
                sections[i][k],
                sections[i][j],
                sections[next][j],
                sections[next][k],
            );
            let radial = subtract(a, path[i]);
            builder.quad(a, b, c, d, radial);
        }
    }
    if !closed {
        for j in 0..SIDES {
            let k = (j + 1) % SIDES;
            builder.triangle(
                path[0],
                sections[0][k],
                sections[0][j],
                times(tangents[0], -1.),
            );
            builder.triangle(
                path[length - 1],
                sections[length - 1][j],
                sections[length - 1][k],
                tangents[length - 1],
            );
        }
    }
}

fn core(builder: &mut Builder<'_>, p: &TowerParams) {
    const N: usize = 32;
    let bottom = -p.body_height * 0.5;
    let top = p.body_height * 0.5;
    for i in 0..N {
        let a = 2. * PI * i as f32 / N as f32;
        let b = 2. * PI * (i + 1) as f32 / N as f32;
        let point = |theta: f32, y: f32| {
            [
                p.core_radius_x * theta.cos(),
                y,
                p.core_radius_z * theta.sin(),
            ]
        };
        builder.quad(
            point(a, bottom),
            point(b, bottom),
            point(b, top),
            point(a, top),
            [a.cos(), 0., a.sin()],
        );
        builder.triangle(
            [0., bottom, 0.],
            point(b, bottom),
            point(a, bottom),
            [0., -1., 0.],
        );
        builder.triangle([0., top, 0.], point(a, top), point(b, top), [0., 1., 0.]);
    }
}

fn floor(
    builder: &mut Builder<'_>,
    p: &TowerParams,
    level: usize,
    settings: Option<&TowerFloorOverride>,
) {
    const N: usize = 32;
    let t = level as f32 / (p.floor_count + 1) as f32;
    let y = (t - 0.5) * p.body_height + settings.and_then(|s| s.offset).unwrap_or(0.);
    let (radius_x, radius_z) = profile(t, p);
    let ratio = settings
        .and_then(|s| s.radius_ratio)
        .unwrap_or(p.floor_radius_ratio);
    let rx = radius_x * ratio;
    let rz = radius_z * ratio;
    let inner_x = p.core_radius_x * 1.025;
    let inner_z = p.core_radius_z * 1.025;
    let half = settings
        .and_then(|s| s.thickness)
        .unwrap_or(p.floor_thickness)
        / 2.;
    let at = |angle: f32, x: f32, z: f32, level: f32| -> Point {
        [angle.cos() * x, level, angle.sin() * z]
    };
    for i in 0..N {
        let a = 2. * PI * i as f32 / N as f32;
        let b = 2. * PI * (i + 1) as f32 / N as f32;
        let (o0, o1) = (at(a, rx, rz, y + half), at(b, rx, rz, y + half));
        let (i0, i1) = (
            at(a, inner_x, inner_z, y + half),
            at(b, inner_x, inner_z, y + half),
        );
        builder.quad(o0, o1, i1, i0, [0., 1., 0.]);
        let (ob0, ob1) = (at(a, rx, rz, y - half), at(b, rx, rz, y - half));
        let (ib0, ib1) = (
            at(a, inner_x, inner_z, y - half),
            at(b, inner_x, inner_z, y - half),
        );
        builder.quad(ob1, ob0, ib0, ib1, [0., -1., 0.]);
        // Face normals point along the *mid-angle*, not the sum of the two
        // endpoints. Using a+b flips orientation across half the ring and
        // creates inconsistent winding at adjacent floor-wall triangles.
        let middle=(a+b)/2.;
        builder.quad(ob0, ob1, o1, o0, [middle.cos(), 0., middle.sin()]);
        builder.quad(ib1, ib0, i0, i1, [-middle.cos(), 0., -middle.sin()]);
    }
}

fn facade(builder: &mut Builder<'_>, p: &TowerParams) {
    const ANGULAR: usize = 48;
    // Render as a thin, translucent architectural skin just inside the frame.
    // It is a visualization surface, deliberately not a structural solid.
    for level in 0..p.ring_count - 1 {
        let t0 = level as f32 / (p.ring_count - 1) as f32;
        let t1 = (level + 1) as f32 / (p.ring_count - 1) as f32;
        for side in 0..ANGULAR {
            let angle = 2. * PI * side as f32 / ANGULAR as f32;
            let next = 2. * PI * (side + 1) as f32 / ANGULAR as f32;
            let point = |t: f32, a: f32| -> Point {
                let mut v = envelope(t, a, p);
                v[0] *= 0.946;
                v[2] *= 0.946;
                v
            };
            builder.quad(
                point(t0, angle),
                point(t0, next),
                point(t1, next),
                point(t1, angle),
                [angle.cos(), 0., angle.sin()],
            );
        }
    }
}

fn layer(
    object: &Object,
    key: &str,
    label: &str,
    color: &str,
    default_opacity: f32,
    build: impl FnOnce(&mut Builder<'_>),
) -> Option<MeshPart> {
    let config = object.tower_layers.get(key);
    if config.is_some_and(|style| !style.visible) {
        return None;
    }
    let mut builder = Builder::new(object);
    build(&mut builder);
    if builder.part.indices.is_empty() {
        return None;
    }
    builder.part.id = format!("{}:{}", object.id, key);
    builder.part.name = format!("{} · {}", object.name, label);
    builder.part.owner_id = Some(object.id.clone());
    builder.part.component = Some(key.to_string());
    builder.part.color = config
        .map(|style| style.color.clone())
        .unwrap_or_else(|| color.into());
    builder.part.opacity = Some(config.map(|style| style.opacity).unwrap_or(default_opacity));
    Some(builder.part)
}

pub(super) fn build(object: &Object) -> Result<Vec<MeshPart>, String> {
    let p = object.tower.as_ref().ok_or("空间网架塔缺少几何参数")?;
    if p.column_count < 8 || p.column_count > 48 || p.ring_count < 4 || p.ring_count > 80 {
        return Err("建筑网架分段数量超限".into());
    }
    let mut parts = Vec::with_capacity(7);
    const VERTICAL_STEPS: usize = 64;
    for (key, label, color, side, phase, radius) in [
        ("columns", "承重钢柱", "#d5e1ec", 1., 0., p.column_radius),
        (
            "braces",
            "斜向支撑",
            "#8eb4ca",
            -0.8,
            PI / p.column_count as f32,
            p.column_radius * 0.52,
        ),
    ] {
        if let Some(part) = layer(object, key, label, color, 1., |builder| {
            for i in 0..p.column_count {
                let start = 2. * PI * i as f32 / p.column_count as f32;
                let points = (0..=VERTICAL_STEPS)
                    .map(|step| {
                        let t = step as f32 / VERTICAL_STEPS as f32;
                        let angle = start + phase + p.twist_degrees.to_radians() * t * side;
                        envelope(t, angle, p)
                    })
                    .collect::<Vec<_>>();
                make_pipe(builder, &points, radius, false);
            }
        }) {
            parts.push(part);
        }
    }
    const RING_SAMPLES: usize = 48;
    if let Some(part) = layer(object, "rings", "水平环梁", "#c4dbe8", 1., |builder| {
        for ring in 0..p.ring_count {
            let t = ring as f32 / (p.ring_count - 1) as f32;
            let angle = p.twist_degrees.to_radians() * t;
            let points = (0..RING_SAMPLES)
                .map(|i| envelope(t, angle + 2. * PI * i as f32 / RING_SAMPLES as f32, p))
                .collect::<Vec<_>>();
            make_pipe(builder, &points, p.ring_radius, true);
        }
    }) {
        parts.push(part);
    }
    if let Some(part) = layer(object, "core", "核心筒", "#6a8498", 1., |builder| {
        core(builder, p)
    }) {
        parts.push(part);
    }
    if object
        .tower_layers
        .get("floors")
        .is_none_or(|layer| layer.visible)
    {
        for level in 1..=p.floor_count {
            let key = level.to_string();
            let settings = object.tower_floor_overrides.get(&key);
            if settings.is_some_and(|setting| setting.visible == Some(false)) {
                continue;
            }
            if let Some(mut part) = layer(
                object,
                "floors",
                &format!("楼层板 F{level}"),
                "#dac5a6",
                1.,
                |builder| floor(builder, p, level, settings),
            ) {
                part.id = format!("{}:floors:{level}", object.id);
                part.floor = Some(level);
                if let Some(setting) = settings {
                    if let Some(color) = &setting.color {
                        part.color = color.clone();
                    }
                    if let Some(opacity) = setting.opacity {
                        part.opacity = Some(opacity);
                    }
                }
                parts.push(part);
            }
        }
    }
    if let Some(part) = layer(
        object,
        "facade",
        "玻璃幕墙",
        "#77b5d1",
        0.18,
        |builder| facade(builder, p),
    ) {
        parts.push(part);
    }
    // A stepped antenna occupies the 146 mm upper part of the 1:1000 model.
    const MAST_SECTIONS: usize = 3;
    if let Some(part) = layer(object, "antenna", "顶部天线", "#e1e7eb", 1., |builder| {
        for i in 0..MAST_SECTIONS {
            let y0 = p.body_height * 0.5 + p.antenna_height * i as f32 / MAST_SECTIONS as f32;
            let y1 = p.body_height * 0.5 + p.antenna_height * (i + 1) as f32 / MAST_SECTIONS as f32;
            let radius = (p.column_radius * 2.2) * (1. - 0.23 * i as f32).max(0.3);
            make_pipe(builder, &[[0., y0, 0.], [0., y1, 0.]], radius, false);
        }
    }) {
        parts.push(part);
    }
    if parts
        .iter()
        .map(|part| part.indices.len() / 3)
        .sum::<usize>()
        > 250_000
    {
        return Err("建筑网架超过最大三角面数".into());
    }
    if parts
        .iter()
        .any(|part| part.positions.iter().any(|v| !v.is_finite()))
    {
        return Err("建筑网架无法生成有效网格".into());
    }
    Ok(parts)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profile_has_narrow_waist() {
        let p = TowerParams {
            body_height: 454.,
            antenna_height: 146.,
            base_radius_x: 25.,
            base_radius_z: 40.,
            waist_radius_x: 10.325,
            waist_radius_z: 13.75,
            top_radius_x: 21.,
            top_radius_z: 30.,
            waist_level: 0.55,
            twist_degrees: 85.,
            column_count: 24,
            ring_count: 46,
            column_radius: 0.6,
            ring_radius: 0.34,
            core_radius_x: 7.,
            core_radius_z: 8.5,
            floor_count: 72,
            floor_thickness: 0.42,
            floor_radius_ratio: 0.8,
        };
        assert_eq!(profile(0., &p), (25., 40.));
        assert_eq!(profile(p.waist_level, &p), (10.325, 13.75));
        assert_eq!(profile(1., &p), (21., 30.));
    }
}
