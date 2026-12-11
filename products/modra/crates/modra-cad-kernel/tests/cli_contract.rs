use std::collections::BTreeSet;
use std::f64::consts::PI;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{json, Value};

fn run(request: Value, args: &[&Path]) -> Value {
    run_bytes(&serde_json::to_vec(&request).unwrap(), args)
}

fn run_bytes(request: &[u8], args: &[&Path]) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_modra-cad-kernel"))
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(request).unwrap();
    let output = child.wait_with_output().unwrap();
    let response: Value = serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
        panic!(
            "{error}; status {}; stdout {}; stderr {}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )
    });
    assert_eq!(response["version"], 1);
    let ok = response["ok"].as_bool().unwrap();
    assert_eq!(output.status.code(), Some(if ok { 0 } else { 1 }));
    response
}

fn box_command() -> Value {
    json!({"op":"box","id":"plate","size":[20,20,4],"origin":[0,0,0]})
}

fn close(actual: &Value, expected: f64) {
    let actual = actual.as_f64().unwrap();
    assert!((actual - expected).abs() < 1e-7, "{actual} != {expected}");
}

#[test]
fn batch_exposes_exact_measurements_topology_and_lineage() {
    let response = run(
        json!({"version":1,"commands":[
            {"op":"kernel_info"},
            box_command(),
            {"op":"topology","id":"plate"},
            {"op":"cylinder","id":"drill","radius":2,"height":6,"origin":[10,10,-1]},
            {"op":"boolean","id":"drilled","operation":"subtract","target":"plate","tools":["drill"]},
            {"op":"inspect","id":"drilled"},
            {"op":"fillet","id":"rounded","source":"plate","edges":["plate/edge/0"],"radius":0.5},
            {"op":"inspect","id":"rounded"},
            {"op":"chamfer","id":"bevelled","source":"plate","edges":["plate/edge/0"],"distance":0.5},
            {"op":"inspect","id":"bevelled"},
            {"op":"cone","id":"cone","base_radius":3,"top_radius":0,"height":4,"origin":[0,0,0]},
            {"op":"inspect","id":"cone"},
            {"op":"sphere","id":"sphere","radius":2,"center":[10,0,0]},
            {"op":"inspect","id":"sphere"},
            {"op":"torus","id":"torus","major_radius":3,"minor_radius":1,"center":[20,0,0]},
            {"op":"inspect","id":"torus"}
        ]}),
        &[],
    );
    assert_eq!(response["ok"], true, "{response}");
    let results = response["results"].as_array().unwrap();
    assert_eq!(results[0]["engine"], "OCCT");
    assert_eq!(results[0]["version"], "8.0.2");
    assert_eq!(results[2]["faces"].as_array().unwrap().len(), 6);
    assert_eq!(results[2]["edges"][0]["id"], "plate/edge/0");
    assert_eq!(results[2]["edges"][0]["curve_kind"], "line");
    for index in [4, 6, 8] {
        assert!(!results[index]["changes"].as_array().unwrap().is_empty());
        assert_eq!(results[index + 1]["valid"], true);
    }
    close(&results[5]["volume"], 1600.0 - 16.0 * PI);
    for index in [7, 9] {
        assert!(results[index]["volume"].as_f64().unwrap() < 1600.0);
    }
    close(&results[11]["volume"], 12.0 * PI);
    close(&results[13]["volume"], 32.0 * PI / 3.0);
    close(&results[15]["volume"], 6.0 * PI * PI);
}

struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn exact_step_roundtrip_only_uses_trusted_paths_and_never_overwrites() {
    let path = std::env::temp_dir().join(format!("modra-cad-step-{}", std::process::id()));
    fs::create_dir(&path).unwrap();
    let scratch = Scratch(path);
    let step = scratch.0.join("plate.step");
    let export = json!({"version":1,"commands":[box_command(),{"op":"export_step","id":"plate"}]});
    let export_args = [Path::new("--step-out"), step.as_path()];
    let response = run(export.clone(), &[]);
    assert_eq!(response["error"]["code"], "invalid_input");
    let response = run(export.clone(), &export_args);
    assert_eq!(response["ok"], true, "{response}");
    let bytes = fs::read(&step).unwrap();
    assert!(bytes.starts_with(b"ISO-10303-21"));
    assert_eq!(response["results"][1]["byte_length"], bytes.len());

    let response = run(export, &export_args);
    assert_eq!(response["error"]["code"], "io_error");
    assert_eq!(fs::read(&step).unwrap(), bytes);

    let response = run(
        json!({"version":1,"commands":[
            {"op":"import_step","id":"restored"},
            {"op":"inspect","id":"restored"}
        ]}),
        &[Path::new("--step-in"), step.as_path()],
    );
    assert_eq!(response["ok"], true, "{response}");
    assert_eq!(response["results"][1]["valid"], true);
    close(&response["results"][1]["volume"], 1600.0);

    let response = run(
        json!({"version":1,"commands":[
            {"op":"import_step","id":"restored","path":step}
        ]}),
        &[],
    );
    assert_eq!(response["error"]["code"], "invalid_request");

    let malformed = scratch.0.join("malformed.step");
    fs::write(&malformed, b"invalid STEP data").unwrap();
    let response = run(
        json!({"version":1,"commands":[{"op":"import_step","id":"bad"}]}),
        &[Path::new("--step-in"), &malformed],
    );
    assert_eq!(response["error"]["code"], "kernel_failure");
    assert_eq!(response["error"]["command_index"], 0);

    let unused = scratch.0.join("unused.step");
    let response = run(
        json!({"version":1,"commands":[
            box_command(), {"op":"export_step","id":"plate"},{"op":"inspect","id":"plate"}
        ]}),
        &[Path::new("--step-out"), &unused],
    );
    assert_eq!(response["error"]["command_index"], 1);
    assert!(!unused.exists());
}

#[test]
fn protocol_rejects_unsupported_inputs_and_reports_command_failure() {
    for (request, code) in [
        (
            json!({"version":2,"commands":[{"op":"future"}]}),
            "unsupported_version",
        ),
        (
            json!({"version":1,"commands":[{"op":"mesh","id":"plate"}]}),
            "invalid_request",
        ),
        (
            json!({"version":1,"commands":vec![json!({"op":"kernel_info"});65]}),
            "invalid_input",
        ),
        (
            json!({"version":1,"commands":[{"op":"sphere","id":"bad","radius":-1,"center":[0,0,0]}]}),
            "invalid_input",
        ),
        (
            json!({"version":1,"commands":[{"op":"inspect","id":"plate"}]}),
            "shape_not_found",
        ),
    ] {
        let response = run(request, &[]);
        assert_eq!(response["error"]["code"], code, "{response}");
    }
    let response = run_bytes(b"{", &[]);
    assert_eq!(response["error"]["code"], "invalid_request");
    let response = run_bytes(&vec![b' '; 256 * 1024 + 1], &[]);
    assert_eq!(response["error"]["code"], "limit_exceeded");
    let response = run(
        json!({"version":1,"commands":[
            box_command(),
            {"op":"fillet","id":"bad","source":"plate","edges":["plate/face/0"],"radius":0.5}
        ]}),
        &[],
    );
    assert_eq!(response["error"]["code"], "topology_not_found");
    assert_eq!(response["error"]["command_index"], 1);
    assert!(response.get("results").is_none());
}

fn coordinates(actual: &Value, expected: [f64; 3]) {
    assert_eq!(actual.as_array().unwrap().len(), 3);
    for (component, expected) in actual.as_array().unwrap().iter().zip(expected) {
        close(component, expected);
    }
}

fn transformed_box_commands() -> [Value; 4] {
    [
        json!({"op":"box","id":"source","size":[2,3,4],"origin":[0,0,0]}),
        json!({"op":"translate","id":"moved","source":"source","offset":[5,-2,1]}),
        json!({"op":"rotate","id":"turned","source":"moved","origin":[5,-2,1],"axis":[0,0,2],"angle_radians":PI/2.0}),
        json!({"op":"scale","id":"scaled","source":"turned","center":[5,-2,1],"factor":2}),
    ]
}

fn assert_box_inspection(value: &Value, volume: f64, min: [f64; 3], max: [f64; 3]) {
    assert_eq!(value["valid"], true);
    close(&value["volume"], volume);
    coordinates(&value["bounds"]["min"], min);
    coordinates(&value["bounds"]["max"], max);
}

#[test]
fn transforms_preserve_source_and_index_result_topology() {
    let mut commands = Vec::from(transformed_box_commands());
    commands
        .extend(["source", "moved", "turned", "scaled"].map(|id| json!({"op":"inspect","id":id})));
    commands.push(json!({"op":"topology","id":"scaled"}));
    let response = run(json!({"version":1,"commands":commands}), &[]);
    assert_eq!(response["ok"], true, "{response}");
    let results = response["results"].as_array().unwrap();

    for (index, id) in ["moved", "turned", "scaled"].into_iter().enumerate() {
        assert_eq!(results[index + 1], json!({"id":id}));
    }
    assert_box_inspection(&results[4], 24.0, [0.0, 0.0, 0.0], [2.0, 3.0, 4.0]);
    assert_box_inspection(&results[5], 24.0, [5.0, -2.0, 1.0], [7.0, 1.0, 5.0]);
    assert_box_inspection(&results[6], 24.0, [2.0, -2.0, 1.0], [5.0, 0.0, 5.0]);
    assert_box_inspection(&results[7], 192.0, [-1.0, -2.0, 1.0], [5.0, 2.0, 9.0]);
    let vertices = results[8]["vertices"].as_array().unwrap();
    assert_eq!(vertices.len(), 8);
    for (index, vertex) in vertices.iter().enumerate() {
        assert_eq!(vertex["id"], format!("scaled/vertex/{index}"));
        for (component, (low, high)) in
            vertex["point"]
                .as_array()
                .unwrap()
                .iter()
                .zip([(-1.0, 5.0), (-2.0, 2.0), (1.0, 9.0)])
        {
            let component = component.as_f64().unwrap();
            assert!((component - low).abs() < 1e-7 || (component - high).abs() < 1e-7);
        }
    }
}

#[test]
fn distance_reports_shortest_witnesses_for_separation_touch_and_overlap() {
    let response = run(
        json!({"version":1,"commands":[
            {"op":"box","id":"a","size":[1,1,1],"origin":[0,0,0]},
            {"op":"translate","id":"apart","source":"a","offset":[4,5,1]},
            {"op":"translate","id":"touch","source":"a","offset":[1,0,0]},
            {"op":"translate","id":"overlap","source":"a","offset":[0.5,0.5,0.5]},
            {"op":"distance","a":"a","b":"apart"},
            {"op":"distance","a":"apart","b":"a"},
            {"op":"distance","a":"a","b":"touch"},
            {"op":"distance","a":"a","b":"overlap"}
        ]}),
        &[],
    );
    assert_eq!(response["ok"], true, "{response}");
    let results = response["results"].as_array().unwrap();
    let on_a = [1.0, 1.0, 1.0];
    let on_b = [4.0, 5.0, 1.0];
    for (result, first, second) in [(&results[4], on_a, on_b), (&results[5], on_b, on_a)] {
        close(&result["distance"], 5.0);
        coordinates(&result["on_a"], first);
        coordinates(&result["on_b"], second);
    }
    for (result, min) in [(&results[6], [1.0, 0.0, 0.0]), (&results[7], [0.5; 3])] {
        close(&result["distance"], 0.0);
        let first = result["on_a"].as_array().unwrap();
        let second = result["on_b"].as_array().unwrap();
        for ((a, b), low) in first.iter().zip(second).zip(min) {
            let point = a.as_f64().unwrap();
            assert!((low..=1.0).contains(&point));
            close(b, point);
        }
    }
}

#[test]
fn transform_and_distance_commands_reject_invalid_inputs() {
    for (command, code) in [
        (
            json!({"op":"distance","a":"plate","b":"missing"}),
            "shape_not_found",
        ),
        (
            json!({"op":"translate","id":"plate","source":"plate","offset":[0,0,0]}),
            "shape_already_exists",
        ),
        (
            json!({"op":"translate","id":"moved","source":"plate","offset":[1000001,0,0]}),
            "invalid_input",
        ),
        (
            json!({"op":"rotate","id":"turned","source":"plate","origin":[0,0,0],"axis":[0,0,0],"angle_radians":1}),
            "invalid_input",
        ),
        (
            json!({"op":"rotate","id":"turned","source":"plate","origin":[0,0,0],"axis":[1000001,0,0],"angle_radians":1}),
            "invalid_input",
        ),
        (
            json!({"op":"rotate","id":"turned","source":"plate","origin":[0,0,0],"axis":[0,0,1],"angle_radians":1000001}),
            "invalid_input",
        ),
        (
            json!({"op":"scale","id":"scaled","source":"plate","center":[0,0,0],"factor":0}),
            "invalid_input",
        ),
        (
            json!({"op":"scale","id":"scaled","source":"plate","center":[0,0,0],"factor":-2}),
            "invalid_input",
        ),
        (
            json!({"op":"scale","id":"scaled","source":"plate","center":[0,0,0],"factor":1000001}),
            "invalid_input",
        ),
    ] {
        let response = run(
            json!({"version":1,"commands":[box_command(), command]}),
            &[],
        );
        assert_eq!(response["error"]["code"], code, "{response}");
        assert_eq!(response["error"]["command_index"], 1);
    }
    let response = run_bytes(
        br#"{"version":1,"commands":[{"op":"scale","id":"x","source":"plate","center":[0,0,0],"factor":1e400}]}"#,
        &[],
    );
    assert_eq!(response["error"]["code"], "invalid_request");
}

#[test]
fn transformed_step_roundtrip_retains_volume_and_bounds() {
    let path = std::env::temp_dir().join(format!("modra-cad-transformed-{}", std::process::id()));
    fs::create_dir(&path).unwrap();
    let scratch = Scratch(path);
    let step = scratch.0.join("transformed.step");
    let mut commands = Vec::from(transformed_box_commands());
    commands.push(json!({"op":"export_step","id":"scaled"}));
    let exported = run(
        json!({"version":1,"commands":commands}),
        &[Path::new("--step-out"), step.as_path()],
    );
    assert_eq!(exported["ok"], true, "{exported}");
    let imported = run(
        json!({"version":1,"commands":[
            {"op":"import_step","id":"restored"},
            {"op":"inspect","id":"restored"}
        ]}),
        &[Path::new("--step-in"), step.as_path()],
    );
    assert_eq!(imported["ok"], true, "{imported}");
    assert_box_inspection(
        &imported["results"][1],
        192.0,
        [-1.0, -2.0, 1.0],
        [5.0, 2.0, 9.0],
    );
}

fn mesh_arrays(result: &Value, id: &str) -> (Vec<[f64; 3]>, Vec<[f64; 3]>, Vec<u32>) {
    let object = result
        .as_object()
        .unwrap_or_else(|| panic!("tessellation result is not an object: {result}"));
    let keys: BTreeSet<&str> = object.keys().map(String::as_str).collect();
    assert_eq!(
        keys,
        BTreeSet::from(["id", "positions", "normals", "indices"]),
        "{result}"
    );
    assert_eq!(result["id"], id);
    let positions = result["positions"]
        .as_array()
        .unwrap()
        .iter()
        .map(triple)
        .collect::<Vec<_>>();
    let normals = result["normals"]
        .as_array()
        .unwrap()
        .iter()
        .map(triple)
        .collect::<Vec<_>>();
    let indices = result["indices"]
        .as_array()
        .unwrap()
        .iter()
        .map(|index| u32::try_from(index.as_u64().unwrap()).unwrap())
        .collect::<Vec<_>>();
    assert!(!positions.is_empty());
    assert!(!indices.is_empty());
    assert_eq!(positions.len(), normals.len());
    assert_eq!(indices.len() % 3, 0);
    assert!(indices
        .iter()
        .all(|index| (*index as usize) < positions.len()));
    assert!(positions.iter().flatten().all(|value| value.is_finite()));
    assert!(normals.iter().flatten().all(|value| value.is_finite()));
    for normal in &normals {
        let length = (normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]).sqrt();
        assert!((length - 1.0).abs() < 1e-5, "normal {normal:?}");
    }
    (positions, normals, indices)
}

fn triple(value: &Value) -> [f64; 3] {
    let values = value.as_array().unwrap();
    assert_eq!(values.len(), 3);
    [
        values[0].as_f64().unwrap(),
        values[1].as_f64().unwrap(),
        values[2].as_f64().unwrap(),
    ]
}

fn mesh_bounds(positions: &[[f64; 3]]) -> ([f64; 3], [f64; 3]) {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for position in positions {
        for axis in 0..3 {
            min[axis] = min[axis].min(position[axis]);
            max[axis] = max[axis].max(position[axis]);
        }
    }
    (min, max)
}

fn mesh_volume(positions: &[[f64; 3]], indices: &[u32]) -> f64 {
    indices
        .chunks_exact(3)
        .map(|triangle| {
            let a = positions[triangle[0] as usize];
            let b = positions[triangle[1] as usize];
            let c = positions[triangle[2] as usize];
            let cross = [
                b[1] * c[2] - b[2] * c[1],
                b[2] * c[0] - b[0] * c[2],
                b[0] * c[1] - b[1] * c[0],
            ];
            (a[0] * cross[0] + a[1] * cross[1] + a[2] * cross[2]) / 6.0
        })
        .sum()
}

fn assert_close3(actual: [f64; 3], expected: [f64; 3], tolerance: f64) {
    for axis in 0..3 {
        assert!(
            (actual[axis] - expected[axis]).abs() <= tolerance,
            "{actual:?} != {expected:?} ± {tolerance}"
        );
    }
}

#[test]
fn tessellate_returns_validated_native_meshes_for_box_boolean_and_curved_solid() {
    let response = run(
        json!({"version":1,"commands":[
            box_command(),
            {"op":"tessellate","id":"plate","linear_deflection":0.5,"angular_deflection":0.5},
            {"op":"inspect","id":"plate"},
            {"op":"cylinder","id":"drill","radius":2,"height":6,"origin":[10,10,-1]},
            {"op":"boolean","id":"drilled","operation":"subtract","target":"plate","tools":["drill"]},
            {"op":"tessellate","id":"drilled","linear_deflection":0.2,"angular_deflection":0.2},
            {"op":"inspect","id":"drilled"},
            {"op":"sphere","id":"ball","radius":2,"center":[10,0,0]},
            {"op":"tessellate","id":"ball","linear_deflection":0.02,"angular_deflection":0.1},
            {"op":"inspect","id":"ball"}
        ]}),
        &[],
    );
    assert_eq!(response["ok"], true, "{response}");
    let results = response["results"].as_array().unwrap();

    let (positions, _, indices) = mesh_arrays(&results[1], "plate");
    assert_eq!(indices.len() / 3, 12);
    let (min, max) = mesh_bounds(&positions);
    assert_close3(min, [0.0, 0.0, 0.0], 1e-9);
    assert_close3(max, [20.0, 20.0, 4.0], 1e-9);
    assert!((mesh_volume(&positions, &indices) - 1600.0).abs() < 1e-6);

    let (positions, _, indices) = mesh_arrays(&results[5], "drilled");
    assert!(indices.len() / 3 > 12);
    let (min, max) = mesh_bounds(&positions);
    assert_close3(min, [0.0, 0.0, 0.0], 1e-7);
    assert_close3(max, [20.0, 20.0, 4.0], 1e-7);
    let expected = 1600.0 - 16.0 * PI;
    close(&results[6]["volume"], expected);
    assert!((mesh_volume(&positions, &indices) - expected).abs() < 1.0);

    let (positions, normals, indices) = mesh_arrays(&results[8], "ball");
    assert!(indices.len() / 3 > 100);
    let (min, max) = mesh_bounds(&positions);
    assert_close3(min, [8.0, -2.0, -2.0], 0.05);
    assert_close3(max, [12.0, 2.0, 2.0], 0.05);
    let expected = 32.0 * PI / 3.0;
    close(&results[9]["volume"], expected);
    assert!((mesh_volume(&positions, &indices) - expected).abs() < 0.1);
    for (position, normal) in positions.iter().zip(&normals) {
        let offset = [position[0] - 10.0, position[1], position[2]];
        let radius = (offset[0] * offset[0] + offset[1] * offset[1] + offset[2] * offset[2]).sqrt();
        assert!((radius - 2.0).abs() < 0.03, "radius {radius}");
        let radial = [offset[0] / radius, offset[1] / radius, offset[2] / radius];
        let alignment = radial[0] * normal[0] + radial[1] * normal[1] + radial[2] * normal[2];
        assert!(alignment > 0.99, "normal {normal:?} at {position:?}");
    }
}

#[test]
fn tessellate_rejects_invalid_tolerances_and_unknown_shapes() {
    let cases = [
        (
            json!({"op":"tessellate","id":"plate","linear_deflection":0,"angular_deflection":0.1}),
            "invalid_input",
        ),
        (
            json!({"op":"tessellate","id":"plate","linear_deflection":-0.1,"angular_deflection":0.1}),
            "invalid_input",
        ),
        (
            json!({"op":"tessellate","id":"plate","linear_deflection":0.001,"angular_deflection":0.1}),
            "invalid_input",
        ),
        (
            json!({"op":"tessellate","id":"plate","linear_deflection":1000001,"angular_deflection":0.1}),
            "invalid_input",
        ),
        (
            json!({"op":"tessellate","id":"plate","linear_deflection":0.1,"angular_deflection":0}),
            "invalid_input",
        ),
        (
            json!({"op":"tessellate","id":"plate","linear_deflection":0.1,"angular_deflection":0.001}),
            "invalid_input",
        ),
        (
            json!({"op":"tessellate","id":"plate","linear_deflection":0.1,"angular_deflection":4}),
            "invalid_input",
        ),
        (
            json!({"op":"tessellate","id":"plate","linear_deflection":0.1}),
            "invalid_request",
        ),
        (
            json!({"op":"tessellate","id":"plate","linear_deflection":0.1,"angular_deflection":0.1,"extra":1}),
            "invalid_request",
        ),
        (
            json!({"op":"tessellate","id":"ghost","linear_deflection":0.1,"angular_deflection":0.1}),
            "shape_not_found",
        ),
    ];
    for (command, code) in cases {
        let response = run(
            json!({"version":1,"commands":[box_command(), command]}),
            &[],
        );
        assert_eq!(response["error"]["code"], code, "{response}");
        if code == "invalid_request" {
            assert!(
                response["error"].get("command_index").is_none(),
                "{response}"
            );
        } else {
            assert_eq!(response["error"]["command_index"], 1, "{response}");
        }
    }

    let response = run_bytes(
        br#"{"version":1,"commands":[{"op":"tessellate","id":"plate","linear_deflection":1e400,"angular_deflection":0.1}]}"#,
        &[],
    );
    assert_eq!(response["error"]["code"], "invalid_request");
}

#[test]
fn tessellate_batch_enforces_aggregate_response_limit() {
    let seed = run(
        json!({"version":1,"commands":[
            {"op":"sphere","id":"ball","radius":100,"center":[0,0,0]},
            {"op":"tessellate","id":"ball","linear_deflection":0.05,"angular_deflection":0.05}
        ]}),
        &[],
    );
    assert_eq!(seed["ok"], true, "{seed}");
    let mesh_bytes = serde_json::to_vec(&seed["results"][1]).unwrap().len();
    assert!(
        mesh_bytes > 200_000,
        "single mesh is only {mesh_bytes} bytes"
    );
    assert!(mesh_bytes < 8 * 1024 * 1024);
    let repeats = (8 * 1024 * 1024 / mesh_bytes) + 2;
    assert!(repeats <= 64);

    let mut commands = Vec::new();
    for index in 0..repeats {
        let id = format!("ball{index}");
        commands.push(json!({"op":"sphere","id":id,"radius":100,"center":[0,0,0]}));
        commands.push(json!({
            "op":"tessellate",
            "id":id,
            "linear_deflection":0.05,
            "angular_deflection":0.05
        }));
    }
    let response = run(json!({"version":1,"commands":commands}), &[]);
    assert_eq!(
        response["ok"], false,
        "batch should exceed the response cap"
    );
    assert_eq!(response["error"]["code"], "limit_exceeded", "{response}");
    assert!(response["error"]["command_index"].as_u64().unwrap() >= 1);
}

#[test]
fn repeated_tessellation_does_not_reuse_a_stale_mesh() {
    let response = run(
        json!({"version":1,"commands":[
            {"op":"sphere","id":"ball","radius":2,"center":[0,0,0]},
            {"op":"tessellate","id":"ball","linear_deflection":0.2,"angular_deflection":0.5},
            {"op":"tessellate","id":"ball","linear_deflection":0.2,"angular_deflection":0.05}
        ]}),
        &[],
    );
    assert_eq!(response["ok"], true, "{response}");
    let results = response["results"].as_array().unwrap();
    let (_, _, coarse) = mesh_arrays(&results[1], "ball");
    let (_, _, fine) = mesh_arrays(&results[2], "ball");
    assert!(
        fine.len() > coarse.len() * 2,
        "the second request reused the coarse mesh: {} vs {}",
        fine.len() / 3,
        coarse.len() / 3
    );
}
