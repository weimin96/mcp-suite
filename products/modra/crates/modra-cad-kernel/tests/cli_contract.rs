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
