use super::*;
use std::io::Read;

/// Dispatches native commands. The argument list includes the executable name.
pub fn run(args: &[String], mut input: impl Read) -> Result<Vec<u8>, String> {
    if args.get(1).map(String::as_str) == Some("mesh-v1") {
        if args.len() != 2 {
            return Err("mesh-v1 takes no arguments".into());
        }
        let mut bytes = Vec::new();
        input
            .by_ref()
            .take((portable::MAX_INPUT_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        return Ok(portable::evaluate_mesh_json(&bytes));
    }
    let mode = args.get(1).cloned().unwrap_or_else(|| "mesh".into());
    if mesh_output::is_operation(&mode) {
        let input = mesh_output::read_input(&mut input)?;
        let mesh =
            serde_json::from_str::<MeshResult>(&input).map_err(|e| format!("invalid mesh: {e}"))?;
        let bytes = mesh_output::execute(&mode, &args[2..], &mesh)?;
        return Ok(bytes);
    }
    let mut source = String::new();
    input
        .read_to_string(&mut source)
        .map_err(|e| e.to_string())?;
    if mode == "brep-boundaries" {
        let scene: Scene =
            serde_json::from_str(&source).map_err(|e| format!("invalid scene: {e}"))?;
        if args.get(2).map(String::as_str) != Some("--tolerance") || args.len() < 6 {
            return Err("B-rep 边界采样必须指定 --tolerance mm 和至少两个曲面 ID".into());
        }
        let tolerance = args[3].parse::<f64>().map_err(|_| "无效 B-rep 缝合容差")?;
        let selected = args.iter().skip(4).cloned().collect::<Vec<_>>();
        let source = nurbs::sample_boundaries(&scene.objects, &selected)?;
        let result = nurbs::split_boundaries(&scene.objects, source, tolerance)?;
        return serde_json::to_vec(&result).map_err(|e| e.to_string());
    }
    if mode == "brep-conformal-mesh" {
        let request: conformal::ShellMeshRequest = serde_json::from_str(&source)
            .map_err(|e| format!("invalid shell mesh request: {e}"))?;
        let result = conformal::build_shell_mesh(&request)?;
        return serde_json::to_vec(&result).map_err(|e| e.to_string());
    }
    if mode == "nurbs-evaluate" {
        if args.len() < 4 || args.len() > 5 {
            return Err("需要对象 ID、U 参数和可选的 V 参数".into());
        }
        let scene: Scene =
            serde_json::from_str(&source).map_err(|e| format!("invalid scene: {e}"))?;
        let object = scene
            .objects
            .iter()
            .find(|o| o.id == args[2])
            .ok_or("NURBS 对象不存在")?;
        let u = args[3].parse::<f64>().map_err(|_| "无效 U 参数")?;
        let point = match object.kind.as_str() {
            "nurbsCurve" => {
                if args.len() != 4 {
                    return Err("NURBS 曲线只能指定 U 参数".into());
                }
                object
                    .nurbs_curve
                    .as_ref()
                    .ok_or("缺少 NURBS 曲线定义")?
                    .at(u)?
            }
            "nurbsSurface" => {
                let v = args
                    .get(4)
                    .ok_or("NURBS 曲面必须指定 V 参数")?
                    .parse::<f64>()
                    .map_err(|_| "无效 V 参数")?;
                object
                    .nurbs_surface
                    .as_ref()
                    .ok_or("缺少 NURBS 曲面定义")?
                    .at(u, v)?
            }
            _ => return Err("对象类型不是 NURBS".into()),
        };
        let mut output = json!({"objectId":object.id,"localPoint":point,"u":u});
        if args.len() == 5 {
            output["v"] = json!(args[4].parse::<f64>().map_err(|_| "无效 V 参数")?);
        }
        return serde_json::to_vec(&output).map_err(|e| e.to_string());
    }
    let packing = mode.starts_with("pack-");
    let mut mesh = if packing {
        serde_json::from_str::<MeshResult>(&source).map_err(|e| format!("invalid mesh: {e}"))?
    } else {
        let scene: Scene =
            serde_json::from_str(&source).map_err(|e| format!("invalid scene: {e}"))?;
        generate(scene)?
    };
    if args.len() > 2 {
        if args.len() != 4 && args.len() != 5 {
            return Err("需要提供建筑对象 ID、构件类型及可选楼层编号".into());
        }
        let floor = if args.len() == 5 {
            Some(args[4].parse::<usize>().map_err(|_| "无效楼层编号")?)
        } else {
            None
        };
        mesh = select_component(mesh, &args[2], &args[3], floor)?;
    }
    let bytes = match mode.strip_prefix("pack-").unwrap_or(&mode) {
        "mesh" | "inspect" => serde_json::to_vec(&mesh).map_err(|e| e.to_string())?,
        "obj" => export_obj(&mesh),
        "stl" => export_stl(&mesh),
        "glb" => export_glb(&mesh)?,
        _ => return Err("expected mesh, inspect, obj, stl or glb".into()),
    };
    Ok(bytes)
}
