//! Versioned JSON mesh evaluation shared by the native CLI and WASM.

use super::{generate, MeshResult, Scene};
use serde::Serialize;
use serde_json::Value;
use std::io::{self, Write};

pub const MAX_INPUT_BYTES: usize = 256 * 1024;
const MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
const MAX_OBJECTS: usize = 16;
const MAX_MODIFIERS: usize = 4;

#[derive(Serialize)]
struct Failure<'a> {
    code: &'static str,
    message: &'a str,
}

#[derive(Serialize)]
struct Response<T> {
    version: u32,
    #[serde(flatten)]
    body: T,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Outcome<'a> {
    Mesh(&'a MeshResult),
    Error(Failure<'a>),
}

fn failure(code: &'static str, message: &str) -> Vec<u8> {
    serde_json::to_vec(&Response {
        version: 1,
        body: Outcome::Error(Failure { code, message }),
    })
    .expect("error envelopes contain only strings and a version")
}

struct Output(Vec<u8>);

impl Write for Output {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > MAX_OUTPUT_BYTES - self.0.len() {
            return Err(io::Error::other("mesh response exceeds the byte limit"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Evaluates a UTF-8 JSON request and returns a UTF-8 JSON response.
pub fn evaluate_mesh_json(input: &[u8]) -> Vec<u8> {
    if input.len() > MAX_INPUT_BYTES {
        return failure("input_limit", "request exceeds 256 KiB");
    }
    let mut request: Value = match serde_json::from_slice(input) {
        Ok(value) => value,
        Err(_) => return failure("invalid_json", "request must be valid UTF-8 JSON"),
    };
    match request.get("version").and_then(Value::as_u64) {
        Some(1) => {}
        Some(_) => return failure("unsupported_version", "only version 1 is supported"),
        None => return failure("invalid_request", "version must be an unsigned integer"),
    }
    let scene: Scene = match serde_json::from_value(request["scene"].take()) {
        Ok(scene) => scene,
        Err(_) => return failure("invalid_request", "scene does not match the mesh schema"),
    };
    if scene.objects.len() > MAX_OBJECTS {
        return failure("scene_limit", "at most 16 objects are supported");
    }
    let mut expensive_objects = 0;
    for object in &scene.objects {
        if !matches!(
            object.kind.as_str(),
            "box" | "sphere" | "cylinder" | "cone" | "tube" | "torus"
        ) {
            return failure(
                "unsupported_geometry",
                "version 1 supports solid primitives only",
            );
        }
        let params = &object.params;
        if !(3..=128).contains(&params.segments) {
            return failure("invalid_request", "segments must be between 3 and 128");
        }
        let dimensions = [
            params.width,
            params.depth,
            params.height,
            params.radius,
            params.top_radius,
            params.inner_radius,
            params.bevel,
        ];
        if dimensions
            .into_iter()
            .chain(object.position)
            .chain(object.rotation)
            .chain(object.scale)
            .any(|value| !value.is_finite() || value.abs() > 10_000.)
            || object.scale.contains(&0.)
        {
            return failure(
                "invalid_request",
                "geometry values must be finite and within ±10000, with nonzero scale",
            );
        }
        if object.modifiers.len() > MAX_MODIFIERS {
            return failure(
                "scene_limit",
                "at most four Boolean modifiers per object are supported",
            );
        }
        if object
            .modifiers
            .iter()
            .any(|modifier| modifier.enabled != Some(false))
            || (object.kind == "box" && params.bevel > 0.)
        {
            expensive_objects += 1;
        }
    }
    if expensive_objects > 1 {
        return failure(
            "scene_limit",
            "at most one Boolean or beveled box object is supported",
        );
    }
    let mesh = match generate(scene) {
        Ok(mesh) => mesh,
        Err(message) => return failure("evaluation_failed", &message),
    };
    if mesh.parts.iter().any(|part| {
        part.positions
            .iter()
            .chain(&part.normals)
            .any(|value| !value.is_finite())
    }) {
        return failure(
            "evaluation_failed",
            "mesh contains non-finite coordinates or normals",
        );
    }
    let mut output = Output(Vec::new());
    if serde_json::to_writer(
        &mut output,
        &Response {
            version: 1,
            body: Outcome::Mesh(&mesh),
        },
    )
    .is_err()
    {
        return failure("output_limit", "mesh response exceeds 16 MiB");
    }
    output.0
}
