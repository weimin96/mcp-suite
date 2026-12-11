use std::collections::HashMap;

use occt::prelude::*;
use occt::{Boolean, BooleanOp, EdgeChamfer, EdgeFillet, Shape};

use crate::topology::TopologyIndex;
use crate::{
    BooleanOperation, CadBounds, CadDistance, CadError, CadInspection, CadKernelInfo, CadMesh,
    CadShapeKind, CadTessellation, CadTessellationOptions, CadTopologyCounts, CadTopologySnapshot,
    TopologyChange, TopologyId, MAX_TESSELLATION_DIVISIONS, MIN_LINEAR_DEFLECTION,
};

/// One isolated, in-memory CAD evaluation session.
///
/// Shape IDs are supplied by the caller and should be Modra feature IDs. The session
/// stores immutable exact shapes; each operation creates a new feature result and leaves
/// its source shapes untouched.
pub struct CadSession {
    shapes: HashMap<String, CadShape>,
    kernel_info: CadKernelInfo,
}

#[derive(Clone)]
pub(crate) struct CadShape {
    pub shape: Shape,
    pub topology: TopologyIndex,
}

impl CadSession {
    /// Loads and verifies the native OCCT module.
    pub fn new() -> Result<Self, CadError> {
        occt::ready()?;
        let version = occt::kernel_version()?;
        Ok(Self {
            shapes: HashMap::new(),
            kernel_info: CadKernelInfo {
                engine: "OCCT".to_owned(),
                version,
                license_notice: occt::notice().to_owned(),
            },
        })
    }

    /// Returns engine metadata and the attribution notice required by the backend.
    pub fn kernel_info(&self) -> &CadKernelInfo {
        &self.kernel_info
    }

    /// Creates a box with its minimum corner at `origin`.
    pub fn create_box(
        &mut self,
        id: &str,
        size: [f64; 3],
        origin: [f64; 3],
    ) -> Result<(), CadError> {
        self.ensure_new_id(id)?;
        let solid = Cuboid::new(size).at(origin).build()?;
        self.insert_new(id, Shape::from(solid))
    }

    /// Creates a cylinder whose base centre is `origin` and whose axis is +Z.
    pub fn create_cylinder(
        &mut self,
        id: &str,
        radius: f64,
        height: f64,
        origin: [f64; 3],
    ) -> Result<(), CadError> {
        self.ensure_new_id(id)?;
        let axis = Axis::new(origin.into(), Dir3::Z);
        let solid = Cylinder::new(radius, height).along(axis).build()?;
        self.insert_new(id, Shape::from(solid))
    }

    /// Creates a cone or frustum whose base centre is `origin` and whose axis is +Z.
    pub fn create_cone(
        &mut self,
        id: &str,
        base_radius: f64,
        top_radius: f64,
        height: f64,
        origin: [f64; 3],
    ) -> Result<(), CadError> {
        self.ensure_new_id(id)?;
        let axis = Axis::new(origin.into(), Dir3::Z);
        let solid = Cone::new(base_radius, top_radius, height)
            .along(axis)
            .build()?;
        self.insert_new(id, Shape::from(solid))
    }

    /// Creates a sphere centred at `center`.
    pub fn create_sphere(
        &mut self,
        id: &str,
        radius: f64,
        center: [f64; 3],
    ) -> Result<(), CadError> {
        self.ensure_new_id(id)?;
        let solid = Sphere::new(radius).at(center).build()?;
        self.insert_new(id, Shape::from(solid))
    }

    /// Creates a torus centred at `center`, with its axis along +Z.
    pub fn create_torus(
        &mut self,
        id: &str,
        major_radius: f64,
        minor_radius: f64,
        center: [f64; 3],
    ) -> Result<(), CadError> {
        self.ensure_new_id(id)?;
        let solid = Torus::new(major_radius, minor_radius).at(center).build()?;
        self.insert_new(id, Shape::from(solid))
    }

    /// Applies an exact Boolean operation and stores its result under `output_id`.
    ///
    /// `target_id` is the primary operand; `tool_ids` are the secondary operands. The
    /// operation returns topology lineage for all inputs, allowing the feature layer to
    /// update face/edge/vertex references without exposing OCCT handles.
    pub fn boolean(
        &mut self,
        output_id: &str,
        operation: BooleanOperation,
        target_id: &str,
        tool_ids: &[&str],
    ) -> Result<Vec<TopologyChange>, CadError> {
        self.ensure_new_id(output_id)?;
        if tool_ids.is_empty() {
            return Err(CadError::InvalidInput(
                "a Boolean operation requires at least one tool shape".to_owned(),
            ));
        }
        let target = self.get(target_id)?.clone();
        let tools = tool_ids
            .iter()
            .map(|id| self.get(id).cloned())
            .collect::<Result<Vec<_>, _>>()?;
        let operation = match operation {
            BooleanOperation::Union => BooleanOp::Fuse,
            BooleanOperation::Subtract => BooleanOp::Cut,
            BooleanOperation::Intersect => BooleanOp::Common,
        };
        let modeled = Boolean::new(operation, [&target.shape])
            .tools(tools.iter().map(|item| &item.shape))
            .unify()
            .build()?;
        let mut inputs = Vec::with_capacity(tools.len() + 1);
        inputs.push(target);
        inputs.extend(tools);
        self.insert_modeled(output_id, modeled, &inputs)
    }

    /// Fillets selected edges by a constant radius and returns topology lineage.
    pub fn fillet(
        &mut self,
        output_id: &str,
        source_id: &str,
        edge_ids: &[TopologyId],
        radius: f64,
    ) -> Result<Vec<TopologyChange>, CadError> {
        self.ensure_new_id(output_id)?;
        if edge_ids.is_empty() {
            return Err(CadError::InvalidInput(
                "fillet requires at least one selected edge".to_owned(),
            ));
        }
        let source = self.get(source_id)?.clone();
        let edges = edge_ids
            .iter()
            .map(|id| source.topology.edge(id, source_id))
            .collect::<Result<Vec<_>, _>>()?;
        let mut builder = EdgeFillet::on(&source.shape);
        for edge in &edges {
            builder = builder.radius(edge, radius);
        }
        let modeled = builder.build()?;
        self.insert_modeled(output_id, modeled, &[source])
    }

    /// Chamfers selected edges by a constant equal distance and returns topology lineage.
    pub fn chamfer(
        &mut self,
        output_id: &str,
        source_id: &str,
        edge_ids: &[TopologyId],
        distance: f64,
    ) -> Result<Vec<TopologyChange>, CadError> {
        self.ensure_new_id(output_id)?;
        if edge_ids.is_empty() {
            return Err(CadError::InvalidInput(
                "chamfer requires at least one selected edge".to_owned(),
            ));
        }
        let source = self.get(source_id)?.clone();
        let edges = edge_ids
            .iter()
            .map(|id| source.topology.edge(id, source_id))
            .collect::<Result<Vec<_>, _>>()?;
        let mut builder = EdgeChamfer::on(&source.shape);
        for edge in &edges {
            builder = builder.equal(edge, distance);
        }
        let modeled = builder.build()?;
        self.insert_modeled(output_id, modeled, &[source])
    }

    /// Measures the shortest distance and returns one pair of OCCT witness points.
    pub fn distance(&self, a: &str, b: &str) -> Result<CadDistance, CadError> {
        let distance = self.get(a)?.shape.distance_to(&self.get(b)?.shape)?;
        Ok(CadDistance {
            distance: distance.value,
            on_a: [distance.on_a.x, distance.on_a.y, distance.on_a.z],
            on_b: [distance.on_b.x, distance.on_b.y, distance.on_b.z],
        })
    }

    /// Stores a translated copy with its own topology IDs.
    pub fn translate(&mut self, id: &str, source: &str, offset: [f64; 3]) -> Result<(), CadError> {
        self.ensure_new_id(id)?;
        let shape = self.get(source)?.shape.translated(offset)?;
        self.insert_new(id, shape)
    }

    /// Stores a copy rotated about an axis by the right-hand rule.
    pub fn rotate(
        &mut self,
        id: &str,
        source: &str,
        origin: [f64; 3],
        axis: [f64; 3],
        angle_radians: f64,
    ) -> Result<(), CadError> {
        self.ensure_new_id(id)?;
        if !axis.iter().all(|component| component.is_finite()) {
            return Err(CadError::InvalidInput(
                "rotation axis must be finite".to_owned(),
            ));
        }
        let max = axis.into_iter().map(f64::abs).fold(0.0, f64::max);
        if max == 0.0 {
            return Err(CadError::InvalidInput(
                "rotation axis must be nonzero".to_owned(),
            ));
        }
        // Rescale first so the direction norm cannot overflow or underflow.
        let direction = Dir3::new(axis.map(|component| component / max))
            .map_err(|error| CadError::InvalidInput(error.to_string()))?;
        let shape = self.get(source)?.shape.rotated(
            Axis::new(origin.into(), direction),
            Angle::radians(angle_radians),
        )?;
        self.insert_new(id, shape)
    }

    /// Stores a copy uniformly scaled about a center by a positive factor.
    pub fn scale(
        &mut self,
        id: &str,
        source: &str,
        center: [f64; 3],
        factor: f64,
    ) -> Result<(), CadError> {
        self.ensure_new_id(id)?;
        let shape = self.get(source)?.shape.scaled(center, factor)?;
        self.insert_new(id, shape)
    }

    /// Imports a STEP solid or assembly as a new feature result.
    pub fn import_step(&mut self, id: &str, bytes: &[u8]) -> Result<(), CadError> {
        self.ensure_new_id(id)?;
        let shape = Shape::from_step(bytes)?;
        self.insert_new(id, shape)
    }

    /// Exports the exact shape as STEP bytes.
    pub fn export_step(&self, id: &str) -> Result<Vec<u8>, CadError> {
        Ok(self.get(id)?.shape.to_step()?)
    }

    /// Inspects exact dimensions, volume, area and topology counts.
    pub fn inspect(&self, id: &str) -> Result<CadInspection, CadError> {
        let item = self.get(id)?;
        let shape = &item.shape;
        let bounds = shape.bounding_box()?;
        let center = shape.center_of_mass()?;
        Ok(CadInspection {
            valid: shape.is_valid()?,
            kind: shape_kind(shape.kind()?),
            volume: shape.volume()?,
            area: shape.area()?,
            center_of_mass: [center.x, center.y, center.z],
            bounds: CadBounds {
                min: [bounds.min.x, bounds.min.y, bounds.min.z],
                max: [bounds.max.x, bounds.max.y, bounds.max.z],
            },
            topology: CadTopologyCounts {
                faces: item.topology.faces.len(),
                edges: item.topology.edges.len(),
                vertices: item.topology.vertices.len(),
            },
        })
    }

    /// Returns selectable faces, edges and vertices with their current feature IDs.
    pub fn topology(&self, id: &str) -> Result<CadTopologySnapshot, CadError> {
        self.get(id)?.topology.snapshot()
    }

    /// Tessellates an exact shape using an absolute chordal deflection in millimeters.
    pub fn mesh(&self, id: &str, deflection_mm: f64) -> Result<CadMesh, CadError> {
        let mesh = self
            .get(id)?
            .shape
            .mesh(MeshOptions::default().absolute(deflection_mm))?;
        Ok(CadMesh {
            positions: mesh
                .positions
                .into_iter()
                .map(|point| [point.x, point.y, point.z])
                .collect(),
            normals: mesh
                .normals
                .into_iter()
                .map(|normal| [normal.x, normal.y, normal.z])
                .collect(),
            indices: mesh.indices.into_iter().flatten().collect(),
        })
    }

    /// Tessellates an exact shape with bounded absolute linear and angular deflection.
    ///
    /// Positions use the shape's native model coordinates in millimeters, with no
    /// translation or unit conversion. Both tolerances shape the result. The mesh is
    /// rejected instead of approximated when it fails integrity checks or caps.
    pub fn tessellate(
        &self,
        id: &str,
        options: CadTessellationOptions,
    ) -> Result<CadTessellation, CadError> {
        options.validate()?;
        let item = self.get(id)?;
        let bounds = item.shape.bounding_box()?;
        let extent = (bounds.max.x - bounds.min.x)
            .max(bounds.max.y - bounds.min.y)
            .max(bounds.max.z - bounds.min.z);
        if !extent.is_finite() {
            return Err(CadError::OperationFailed {
                operation: "tessellate".to_owned(),
                message: "shape bounds are not finite".to_owned(),
            });
        }
        let minimum = (extent / MAX_TESSELLATION_DIVISIONS).max(MIN_LINEAR_DEFLECTION);
        if options.linear_deflection < minimum {
            return Err(CadError::InvalidInput(format!(
                "linear deflection {} mm is too fine for a shape with bounding-box extent \
                 {extent} mm; the minimum is {minimum} mm",
                options.linear_deflection
            )));
        }
        // OCCT stores the triangulation on the shape and an incremental remesh can
        // reuse it. Copying through a zero transform drops that cache, so a later
        // request cannot silently return a mesh built with different tolerances.
        let mesh = item.shape.translated([0.0; 3])?.mesh(
            MeshOptions::default()
                .absolute(options.linear_deflection)
                .angular(Angle::radians(options.angular_deflection)),
        )?;
        let mesh = CadMesh {
            positions: mesh
                .positions
                .into_iter()
                .map(|point| [point.x, point.y, point.z])
                .collect(),
            normals: mesh
                .normals
                .into_iter()
                .map(|normal| [normal.x, normal.y, normal.z])
                .collect(),
            indices: mesh.indices.into_iter().flatten().collect(),
        };
        if mesh.positions.is_empty() || mesh.indices.is_empty() {
            return Err(CadError::OperationFailed {
                operation: "tessellate".to_owned(),
                message: "shape has no tessellatable triangles".to_owned(),
            });
        }
        mesh.validate()?;
        Ok(CadTessellation {
            id: id.to_owned(),
            mesh,
        })
    }

    /// Removes a temporary evaluated shape from this session.
    pub fn remove(&mut self, id: &str) -> Result<(), CadError> {
        self.shapes
            .remove(id)
            .map(|_| ())
            .ok_or_else(|| CadError::ShapeNotFound(id.to_owned()))
    }

    /// Whether a shape ID is present in this session.
    pub fn contains(&self, id: &str) -> bool {
        self.shapes.contains_key(id)
    }

    fn ensure_new_id(&self, id: &str) -> Result<(), CadError> {
        validate_id(id)?;
        if self.shapes.contains_key(id) {
            return Err(CadError::ShapeAlreadyExists(id.to_owned()));
        }
        Ok(())
    }

    fn insert_new(&mut self, id: &str, shape: Shape) -> Result<(), CadError> {
        let topology = TopologyIndex::from_shape(id, &shape)?;
        self.shapes
            .insert(id.to_owned(), CadShape { shape, topology });
        Ok(())
    }

    fn insert_modeled(
        &mut self,
        id: &str,
        modeled: occt::Modeled,
        inputs: &[CadShape],
    ) -> Result<Vec<TopologyChange>, CadError> {
        let (topology, changes) =
            TopologyIndex::from_history(id, &modeled.shape, &modeled.history, inputs)?;
        self.shapes.insert(
            id.to_owned(),
            CadShape {
                shape: modeled.shape,
                topology,
            },
        );
        Ok(changes)
    }

    fn get(&self, id: &str) -> Result<&CadShape, CadError> {
        self.shapes
            .get(id)
            .ok_or_else(|| CadError::ShapeNotFound(id.to_owned()))
    }
}

fn validate_id(id: &str) -> Result<(), CadError> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(CadError::InvalidInput(
            "feature IDs must contain 1–128 ASCII letters, digits, '-' or '_'".to_owned(),
        ));
    }
    Ok(())
}

fn shape_kind(kind: occt::ShapeKind) -> CadShapeKind {
    match kind {
        occt::ShapeKind::Compound => CadShapeKind::Compound,
        occt::ShapeKind::CompSolid => CadShapeKind::CompSolid,
        occt::ShapeKind::Solid => CadShapeKind::Solid,
        occt::ShapeKind::Shell => CadShapeKind::Shell,
        occt::ShapeKind::Face => CadShapeKind::Face,
        occt::ShapeKind::Wire => CadShapeKind::Wire,
        occt::ShapeKind::Edge => CadShapeKind::Edge,
        occt::ShapeKind::Vertex => CadShapeKind::Vertex,
        _ => CadShapeKind::Compound,
    }
}
