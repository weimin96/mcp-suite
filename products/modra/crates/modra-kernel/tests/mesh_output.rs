use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Output, Stdio};

fn cli(args: &[&str], input: &Value) -> Output {
    let mut process = Command::new(env!("CARGO_BIN_EXE_modra-kernel"))
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    process
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(input).unwrap())
        .unwrap();
    process.wait_with_output().unwrap()
}

fn success(args: &[&str], input: &Value) -> Vec<u8> {
    let result = cli(args, input);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    result.stdout
}

fn part(id: &str, color: &str, origin: [f32; 3]) -> Value {
    let [x, y, z] = origin;
    json!({
        "id": id, "name": format!("{id}<&\""), "color": color,
        "positions": [x,y,z, x+12.0,y,z, x,y+7.0,z],
        "indices": [0,1,2], "normals": []
    })
}

fn mesh(parts: &[Value]) -> Value {
    // Summary fields are intentionally stale. All geometry must come from the mesh arrays.
    json!({"parts": parts, "triangles": 0, "bounds": null})
}

#[test]
fn png_uses_triangle_coverage_and_nearest_depth() {
    let mut near = part("near", "#ff0000", [0.0; 3]);
    near["positions"] = json!([0, 8, 0, 12, 8, 0, 0, 8, -7]);
    let mut far = part("far", "#0000ff", [0.0; 3]);
    far["positions"] = json!([0, 0, 0, 12, 0, 0, 0, 0, -7]);
    let first = success(
        &["pack-render-v1", "64"],
        &mesh(&[near.clone(), far.clone()]),
    );
    let second = success(&["pack-render-v1", "64"], &mesh(&[far, near]));
    assert_eq!(first, second);
    assert_eq!(&first[..8], b"\x89PNG\r\n\x1a\n");
    assert_eq!(&first[16..24], &[0, 0, 0, 128, 0, 0, 0, 128]);
    // At 64 px per tile this fits in one stored deflate block.
    assert_eq!(&first[37..44], b"IDAT\x78\x01\x01");
    let scanlines = &first[48..];
    let pixel = |x: usize, y: usize| {
        let i = y * (128 * 3 + 1) + 1 + x * 3;
        &scanlines[i..i + 3]
    };
    assert_eq!(pixel(12, 40), &[224, 0, 0]);
    assert_eq!(pixel(52, 20), &[245; 3]);
}

#[test]
fn svg_preserves_axis_dimensions() {
    let input = mesh(&[part("a", "#0066cc", [300.0, -150.0, 100.0])]);
    let svg = String::from_utf8(success(&["pack-svg-v1", "front"], &input)).unwrap();
    assert!(svg.contains("X 12 mm"));
    assert!(svg.contains("Y 7 mm"));
    assert!(svg.contains("M104.000000,514.000000L824.000000,514.000000L104.000000,94.000000Z"));
    let svg = String::from_utf8(success(&["pack-svg-v1", "right"], &input)).unwrap();
    assert!(svg.contains("Z 0 mm") && svg.contains("Y 7 mm"));
}

#[test]
fn three_mf_distinguishes_generated_solid_and_open_mesh() {
    let scene = json!({"objects": [{
        "id":"box", "name":"Box", "kind":"box", "color":"#aabbcc", "visible":true,
        "position":[0,0,0], "rotation":[0,0,0], "scale":[1,1,1],
        "params":{"width":40,"height":20,"depth":30,"radius":20,"topRadius":0,"innerRadius":10,"segments":32}
    }]});
    let evaluated: Value = serde_json::from_slice(&success(&["mesh"], &scene)).unwrap();
    let solid = success(&["pack-3mf-v1"], &evaluated);
    assert!(solid.starts_with(b"PK\x03\x04"));
    let end = solid.len() - 22;
    let directory = u32::from_le_bytes(solid[end + 16..end + 20].try_into().unwrap()) as usize;
    let mut entry = directory;
    for name in ["[Content_Types].xml", "_rels/.rels", "3D/3dmodel.model"] {
        assert_eq!(&solid[entry..entry + 4], b"PK\x01\x02");
        let local = u32::from_le_bytes(solid[entry + 42..entry + 46].try_into().unwrap()) as usize;
        assert_eq!(&solid[local..local + 4], b"PK\x03\x04");
        assert_eq!(&solid[entry + 46..entry + 46 + name.len()], name.as_bytes());
        entry += 46 + name.len();
    }
    assert_eq!(entry, end);

    let solid = String::from_utf8_lossy(&solid);
    assert!(solid.contains("unit=\"millimeter\""));
    assert!(solid.contains("type=\"model\" pid=\"1\" pindex=\"0\""));
    assert_eq!(solid.matches("<vertex ").count(), 8);
    assert_eq!(solid.matches("<triangle ").count(), 12);
    let open = success(
        &["pack-3mf-v1"],
        &mesh(&[part("open", "#aa3300", [0.0; 3])]),
    );
    let open = String::from_utf8_lossy(&open);
    assert!(open.contains("type=\"surface\""));
    assert!(open.contains("open&lt;&amp;&quot;"));
    assert!(open.contains("displaycolor=\"#AA3300\""));
}

#[test]
fn clearance_groups_owners_and_sorts_pairs() {
    let mut a = part("a-piece", "#003300", [0.0; 3]);
    a["ownerId"] = json!("a");
    let mut extension = part("a-extension", "#003300", [4.0, 0.0, 1.0]);
    extension["ownerId"] = json!("a");
    let b = part("b", "#003300", [19.0, 0.0, 0.0]);
    let c = part("c", "#003300", [2.0, 0.0, 0.5]);
    let input = mesh(&[c, extension, b, a]);
    let output: Value =
        serde_json::from_slice(&success(&["pack-clearance-v1", "3"], &input)).unwrap();
    assert_eq!(output["approximate"], true);
    assert_eq!(output["objectCount"], 3);
    assert_eq!(
        output["pairs"],
        json!([
            {"objectIds":["a","b"],"relation":"separated","clearanceMm":3.0},
            {"objectIds":["a","c"],"relation":"touching","clearanceMm":0.0}
        ])
    );
}

#[test]
fn invalid_indices_and_arguments_fail_without_output() {
    let mut invalid = part("invalid", "#000000", [0.0; 3]);
    invalid["indices"] = json!([0, 1, 3]);
    let result = cli(&["pack-3mf-v1"], &mesh(&[invalid]));
    assert!(!result.status.success() && result.stdout.is_empty());
    assert!(String::from_utf8_lossy(&result.stderr).contains("indices"));
    let valid = mesh(&[part("a", "#000000", [0.0; 3])]);
    for args in [
        ["pack-render-v1", "1025"],
        ["pack-svg-v1", "iso"],
        ["pack-clearance-v1", "NaN"],
    ] {
        let result = cli(&args, &valid);
        assert!(!result.status.success() && result.stdout.is_empty());
    }
}
