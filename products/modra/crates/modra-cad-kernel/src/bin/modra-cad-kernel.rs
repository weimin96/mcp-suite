use std::collections::HashSet;
use std::ffi::OsString;
use std::fs::{self, File};
use std::hash::Hash;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use modra_cad_kernel::{
    BooleanOperation, CadDistance, CadError, CadInspection, CadKernelInfo, CadSession,
    CadTessellation, CadTessellationOptions, CadTopologySnapshot, TopologyChange, TopologyId,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, value::RawValue};

const VERSION: u32 = 1;
const MAX_REQUEST: usize = 256 * 1024;
const MAX_RESPONSE: usize = 8 * 1024 * 1024;
const MAX_STEP: usize = 32 * 1024 * 1024;
const MAX_COMMANDS: usize = 64;
const MAX_SELECTION: usize = 32;
const MAX_MM: f64 = 1_000_000.0;
const MAX_TRANSFORM_SCALAR: f64 = 1_000_000.0;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request<'a> {
    version: u32,
    #[serde(borrow)]
    commands: &'a RawValue,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Command {
    KernelInfo,
    Box {
        id: String,
        size: [f64; 3],
        origin: [f64; 3],
    },
    Cylinder {
        id: String,
        radius: f64,
        height: f64,
        origin: [f64; 3],
    },
    Cone {
        id: String,
        base_radius: f64,
        top_radius: f64,
        height: f64,
        origin: [f64; 3],
    },
    Sphere {
        id: String,
        radius: f64,
        center: [f64; 3],
    },
    Torus {
        id: String,
        major_radius: f64,
        minor_radius: f64,
        center: [f64; 3],
    },
    Boolean {
        id: String,
        operation: BooleanOperation,
        target: String,
        tools: Vec<String>,
    },
    Fillet {
        id: String,
        source: String,
        edges: Vec<TopologyId>,
        radius: f64,
    },
    Chamfer {
        id: String,
        source: String,
        edges: Vec<TopologyId>,
        distance: f64,
    },
    Distance {
        a: String,
        b: String,
    },
    Translate {
        id: String,
        source: String,
        offset: [f64; 3],
    },
    Rotate {
        id: String,
        source: String,
        origin: [f64; 3],
        axis: [f64; 3],
        angle_radians: f64,
    },
    Scale {
        id: String,
        source: String,
        center: [f64; 3],
        factor: f64,
    },
    Inspect {
        id: String,
    },
    Topology {
        id: String,
    },
    Tessellate {
        id: String,
        linear_deflection: f64,
        angular_deflection: f64,
    },
    ImportStep {
        id: String,
    },
    ExportStep {
        id: String,
    },
}

#[derive(Serialize)]
#[serde(untagged)]
enum CommandResult {
    Shape {
        id: String,
    },
    Modeled {
        id: String,
        changes: Vec<TopologyChange>,
    },
    Step {
        byte_length: usize,
    },
    Distance(CadDistance),
    Info(CadKernelInfo),
    Inspection(CadInspection),
    Topology(CadTopologySnapshot),
    Tessellation(CadTessellation),
}

struct ResponseBuffer(Vec<u8>);

impl Write for ResponseBuffer {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > MAX_RESPONSE - self.0.len() {
            return Err(io::Error::from(io::ErrorKind::FileTooLarge));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[derive(Default)]
struct Paths {
    step_in: Option<PathBuf>,
    step_out: Option<PathBuf>,
}

#[derive(Debug, Serialize)]
struct Error {
    code: &'static str,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    command_index: Option<usize>,
}

impl Error {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        let mut message = message.into();
        if message.chars().count() > 512 {
            message = message.chars().take(512).collect();
        }
        Self {
            code,
            message,
            command_index: None,
        }
    }

    fn at(mut self, index: usize) -> Self {
        self.command_index = Some(index);
        self
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid_input", message)
    }
}

impl From<CadError> for Error {
    fn from(error: CadError) -> Self {
        let code = match error {
            CadError::InvalidInput(_) => "invalid_input",
            CadError::LimitExceeded(_) => "limit_exceeded",
            CadError::ShapeNotFound(_) => "shape_not_found",
            CadError::ShapeAlreadyExists(_) => "shape_already_exists",
            CadError::TopologyNotFound { .. } => "topology_not_found",
            CadError::OperationFailed { .. } => "kernel_failure",
        };
        Self::new(code, error.to_string())
    }
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self::new("io_error", error.to_string())
    }
}

fn parse_paths(args: impl IntoIterator<Item = OsString>) -> Result<Paths, Error> {
    let mut args = args.into_iter();
    let mut paths = Paths::default();
    while let Some(flag) = args.next() {
        let slot = match flag.to_str() {
            Some("--step-in") => &mut paths.step_in,
            Some("--step-out") => &mut paths.step_out,
            _ => return Err(Error::invalid("expected --step-in FILE or --step-out FILE")),
        };
        if slot.is_some() {
            return Err(Error::invalid("duplicate STEP path flag"));
        }
        let path = args
            .next()
            .filter(|path| !path.is_empty() && !path.as_encoded_bytes().starts_with(b"-"))
            .ok_or_else(|| Error::invalid("missing STEP path"))?;
        *slot = Some(path.into());
    }
    Ok(paths)
}

fn bounded_read(reader: impl Read, max: usize) -> Result<Vec<u8>, Error> {
    let mut bytes = Vec::new();
    reader.take((max + 1) as u64).read_to_end(&mut bytes)?;
    if bytes.len() > max {
        return Err(Error::new(
            "limit_exceeded",
            format!("input exceeds {max} bytes"),
        ));
    }
    Ok(bytes)
}

fn dimension(value: f64) -> Result<(), Error> {
    if value > 0.0 && value <= MAX_MM {
        return Ok(());
    }
    Err(Error::invalid(
        "dimensions must be positive and at most 1000000 mm",
    ))
}

fn point(values: [f64; 3]) -> Result<(), Error> {
    if values.iter().all(|value| value.abs() <= MAX_MM) {
        return Ok(());
    }
    Err(Error::invalid(
        "coordinates must be between -1000000 and 1000000 mm",
    ))
}

fn selection<T: Eq + Hash>(values: &[T]) -> Result<(), Error> {
    if values.is_empty() || values.len() > MAX_SELECTION {
        return Err(Error::invalid("select 1–32 distinct IDs"));
    }
    let unique: HashSet<_> = values.iter().collect();
    if unique.len() != values.len() {
        return Err(Error::invalid("duplicate selection"));
    }
    Ok(())
}

fn validate_edges(ids: &[TopologyId]) -> Result<(), Error> {
    selection(ids)?;
    if ids.iter().any(|id| id.as_str().len() > 192) {
        return Err(Error::invalid("edge ID exceeds 192 bytes"));
    }
    Ok(())
}

fn read_step(path: &Path) -> Result<Vec<u8>, Error> {
    if !fs::metadata(path)?.is_file() {
        return Err(Error::invalid("STEP input must be a regular file"));
    }
    bounded_read(File::open(path)?, MAX_STEP)
}

fn write_step(path: &Path, bytes: &[u8]) -> Result<(), Error> {
    let mut file = File::options().write(true).create_new(true).open(path)?;
    if let Err(error) = file.write_all(bytes) {
        drop(file);
        // The output is caller-owned scratch space. Remove a partial write when possible.
        return Err(match fs::remove_file(path) {
            Ok(()) => error.into(),
            Err(cleanup) => Error::new(
                "io_error",
                format!("{error}; partial STEP cleanup failed: {cleanup}"),
            ),
        });
    }
    Ok(())
}

fn execute(commands: Vec<Command>, paths: &Paths) -> Result<Vec<u8>, Error> {
    if commands.is_empty() || commands.len() > MAX_COMMANDS {
        return Err(Error::invalid("expected 1–64 commands"));
    }
    let mut session = CadSession::new()?;
    let mut response =
        ResponseBuffer(format!(r#"{{"version":{VERSION},"ok":true,"results":["#).into_bytes());
    let limit_error = || Error::new("limit_exceeded", "JSON response exceeds 8 MiB");
    let mut step = None;
    let last = commands.len() - 1;
    for (index, command) in commands.into_iter().enumerate() {
        let result = (|| {
            let value = match command {
                Command::ExportStep { id } => {
                    let path = paths
                        .step_out
                        .as_deref()
                        .filter(|_| index == last)
                        .ok_or_else(|| {
                            Error::invalid(
                                "export_step must be the final command and requires --step-out",
                            )
                        })?;
                    let bytes = session.export_step(&id)?;
                    if bytes.len() > MAX_STEP {
                        return Err(Error::new("limit_exceeded", "STEP output exceeds 32 MiB"));
                    }
                    let result = CommandResult::Step {
                        byte_length: bytes.len(),
                    };
                    step = Some((path, bytes));
                    result
                }
                command => evaluate(&mut session, command, paths)?,
            };
            if index != 0 {
                response.write_all(b",").map_err(|_| limit_error())?;
            }
            serde_json::to_writer(&mut response, &value).map_err(|error| {
                if error.io_error_kind() == Some(io::ErrorKind::FileTooLarge) {
                    limit_error()
                } else {
                    Error::new("serialization_error", error.to_string())
                }
            })?;
            Ok(())
        })();
        result.map_err(|error: Error| error.at(index))?;
    }
    response.write_all(b"]}\n").map_err(|_| limit_error())?;
    if let Some((path, bytes)) = step {
        write_step(path, &bytes).map_err(|error| error.at(last))?;
    }
    Ok(response.0)
}

fn evaluate(
    session: &mut CadSession,
    command: Command,
    paths: &Paths,
) -> Result<CommandResult, Error> {
    let id = match command {
        Command::KernelInfo => return Ok(CommandResult::Info(session.kernel_info().clone())),
        Command::Box { id, size, origin } => {
            for value in size {
                dimension(value)?;
            }
            point(origin)?;
            session.create_box(&id, size, origin)?;
            id
        }
        Command::Cylinder {
            id,
            radius,
            height,
            origin,
        } => {
            dimension(radius)?;
            dimension(height)?;
            point(origin)?;
            session.create_cylinder(&id, radius, height, origin)?;
            id
        }
        Command::Cone {
            id,
            base_radius,
            top_radius,
            height,
            origin,
        } => {
            if base_radius != 0.0 {
                dimension(base_radius)?;
            }
            if top_radius != 0.0 {
                dimension(top_radius)?;
            }
            if base_radius == top_radius {
                return Err(Error::invalid("cone radii must differ"));
            }
            dimension(height)?;
            point(origin)?;
            session.create_cone(&id, base_radius, top_radius, height, origin)?;
            id
        }
        Command::Sphere { id, radius, center } => {
            dimension(radius)?;
            point(center)?;
            session.create_sphere(&id, radius, center)?;
            id
        }
        Command::Torus {
            id,
            major_radius,
            minor_radius,
            center,
        } => {
            dimension(major_radius)?;
            dimension(minor_radius)?;
            if major_radius <= minor_radius {
                return Err(Error::invalid(
                    "torus major radius must exceed its minor radius",
                ));
            }
            point(center)?;
            session.create_torus(&id, major_radius, minor_radius, center)?;
            id
        }
        Command::Boolean {
            id,
            operation,
            target,
            tools,
        } => {
            selection(&tools)?;
            if tools.contains(&target) {
                return Err(Error::invalid("Boolean tools must differ from the target"));
            }
            let tools: Vec<_> = tools.iter().map(String::as_str).collect();
            let changes = session.boolean(&id, operation, &target, &tools)?;
            return Ok(CommandResult::Modeled { id, changes });
        }
        Command::Fillet {
            id,
            source,
            edges: selectors,
            radius,
        } => {
            dimension(radius)?;
            validate_edges(&selectors)?;
            let changes = session.fillet(&id, &source, &selectors, radius)?;
            return Ok(CommandResult::Modeled { id, changes });
        }
        Command::Chamfer {
            id,
            source,
            edges: selectors,
            distance,
        } => {
            dimension(distance)?;
            validate_edges(&selectors)?;
            let changes = session.chamfer(&id, &source, &selectors, distance)?;
            return Ok(CommandResult::Modeled { id, changes });
        }
        Command::Distance { a, b } => {
            return Ok(CommandResult::Distance(session.distance(&a, &b)?))
        }
        Command::Translate { id, source, offset } => {
            point(offset)?;
            session.translate(&id, &source, offset)?;
            id
        }
        Command::Rotate {
            id,
            source,
            origin,
            axis,
            angle_radians,
        } => {
            point(origin)?;
            if !axis
                .iter()
                .all(|component| component.abs() <= MAX_TRANSFORM_SCALAR)
            {
                return Err(Error::invalid(
                    "rotation axis components must be between -1000000 and 1000000",
                ));
            }
            if !(angle_radians.abs() <= MAX_TRANSFORM_SCALAR) {
                return Err(Error::invalid(
                    "rotation angle must be between -1000000 and 1000000 radians",
                ));
            }
            session.rotate(&id, &source, origin, axis, angle_radians)?;
            id
        }
        Command::Scale {
            id,
            source,
            center,
            factor,
        } => {
            point(center)?;
            if !(factor > 0.0 && factor <= MAX_TRANSFORM_SCALAR) {
                return Err(Error::invalid(
                    "scale factor must be positive and at most 1000000",
                ));
            }
            session.scale(&id, &source, center, factor)?;
            id
        }
        Command::Inspect { id } => return Ok(CommandResult::Inspection(session.inspect(&id)?)),
        Command::Topology { id } => return Ok(CommandResult::Topology(session.topology(&id)?)),
        Command::Tessellate {
            id,
            linear_deflection,
            angular_deflection,
        } => {
            let options = CadTessellationOptions::new(linear_deflection, angular_deflection);
            return Ok(CommandResult::Tessellation(
                session.tessellate(&id, options)?,
            ));
        }
        Command::ImportStep { id } => {
            let path = paths
                .step_in
                .as_deref()
                .ok_or_else(|| Error::invalid("import_step requires --step-in"))?;
            session.import_step(&id, &read_step(path)?)?;
            id
        }
        Command::ExportStep { .. } => unreachable!("export is handled by execute"),
    };
    Ok(CommandResult::Shape { id })
}

fn run() -> Result<Vec<u8>, Error> {
    let paths = parse_paths(std::env::args_os().skip(1))?;
    let bytes = bounded_read(io::stdin().lock(), MAX_REQUEST)?;
    let decode_error = |error: serde_json::Error| Error::new("invalid_request", error.to_string());
    let request: Request<'_> = serde_json::from_slice(&bytes).map_err(decode_error)?;
    if request.version != VERSION {
        return Err(Error::new(
            "unsupported_version",
            "expected protocol version 1",
        ));
    }
    let commands = serde_json::from_str(request.commands.get()).map_err(decode_error)?;
    execute(commands, &paths)
}

fn main() -> ExitCode {
    let (response, status) = match run() {
        Ok(bytes) => (bytes, ExitCode::SUCCESS),
        Err(error) => (
            format!(
                "{}\n",
                json!({ "version": VERSION, "ok": false, "error": error })
            )
            .into_bytes(),
            ExitCode::from(1),
        ),
    };
    if let Err(error) = io::stdout().lock().write_all(&response) {
        eprintln!("CAD response write failed: {error}");
        return ExitCode::from(1);
    }
    status
}
