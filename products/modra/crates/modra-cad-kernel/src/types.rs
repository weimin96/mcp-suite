use std::fmt;

/// Boolean operation applied to exact B-rep shapes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BooleanOperation {
    Union,
    Subtract,
    Intersect,
}

/// Stable identifier assigned to a face, edge or vertex in a feature result.
#[derive(
    Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, serde::Serialize, serde::Deserialize,
)]
#[serde(transparent)]
pub struct TopologyId(String);

impl TopologyId {
    pub(crate) fn new(feature_id: &str, kind: TopologyKind, index: usize) -> Self {
        Self(format!("{feature_id}/{}/{index}", kind.as_str()))
    }

    pub(crate) fn generated(feature_id: &str, kind: TopologyKind, index: usize) -> Self {
        Self(format!("{feature_id}/generated/{}/{index}", kind.as_str()))
    }

    /// Returns the serialized identifier.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for TopologyId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Kind of a topological subshape.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TopologyKind {
    Face,
    Edge,
    Vertex,
}

impl TopologyKind {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Face => "face",
            Self::Edge => "edge",
            Self::Vertex => "vertex",
        }
    }
}

/// Relationship between a source subshape and the result of a feature operation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TopologyRelation {
    Preserved,
    Modified,
    Split,
    Replaced,
    Generated,
    Deleted,
}

/// Mapping from one source topology ID to the IDs in a feature result.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct TopologyChange {
    pub source_id: TopologyId,
    pub relation: TopologyRelation,
    pub target_ids: Vec<TopologyId>,
}

/// Exact-kernel metadata, including the required third-party attribution notice.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct CadKernelInfo {
    pub engine: String,
    pub version: String,
    pub license_notice: String,
}

/// Minimum shape distance and one pair of witness points, in millimeters.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
pub struct CadDistance {
    pub distance: f64,
    pub on_a: [f64; 3],
    pub on_b: [f64; 3],
}

/// Axis-aligned bounds in model millimeters.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
pub struct CadBounds {
    pub min: [f64; 3],
    pub max: [f64; 3],
}

/// Topological shape kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CadShapeKind {
    Compound,
    CompSolid,
    Solid,
    Shell,
    Face,
    Wire,
    Edge,
    Vertex,
}

/// Analytic or spline surface kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CadSurfaceKind {
    Plane,
    Cylinder,
    Cone,
    Sphere,
    Torus,
    Spline,
    Other,
}

/// Analytic or spline curve kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CadCurveKind {
    Line,
    Circle,
    Ellipse,
    Spline,
    Other,
}

/// Counts of distinct topological subshapes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct CadTopologyCounts {
    pub faces: usize,
    pub edges: usize,
    pub vertices: usize,
}

/// Basic exact geometry measurements.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct CadInspection {
    pub valid: bool,
    pub kind: CadShapeKind,
    pub volume: f64,
    pub area: f64,
    pub center_of_mass: [f64; 3],
    pub bounds: CadBounds,
    pub topology: CadTopologyCounts,
}

/// A face descriptor suitable for selection and downstream feature references.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct CadFace {
    pub id: TopologyId,
    pub index: usize,
    pub area: f64,
    pub center: [f64; 3],
    pub surface_kind: CadSurfaceKind,
}

/// An edge descriptor suitable for selection and downstream feature references.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct CadEdge {
    pub id: TopologyId,
    pub index: usize,
    pub length: f64,
    pub center: [f64; 3],
    pub curve_kind: CadCurveKind,
}

/// A vertex descriptor suitable for selection and downstream feature references.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct CadVertex {
    pub id: TopologyId,
    pub index: usize,
    pub point: [f64; 3],
}

/// Topology snapshot for one evaluated feature result.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
pub struct CadTopologySnapshot {
    pub faces: Vec<CadFace>,
    pub edges: Vec<CadEdge>,
    pub vertices: Vec<CadVertex>,
}

/// Plain indexed triangles detached from the native kernel.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CadMesh {
    pub positions: Vec<[f64; 3]>,
    pub normals: Vec<[f64; 3]>,
    pub indices: Vec<u32>,
}

impl CadMesh {
    /// Number of triangles in the mesh.
    pub fn triangle_count(&self) -> usize {
        self.indices.len() / 3
    }

    /// Signed volume; positive for a closed, outward-wound mesh.
    pub fn signed_volume(&self) -> f64 {
        let (triangles, _) = self.indices.as_chunks::<3>();
        triangles
            .iter()
            .map(|triangle| {
                let a = self.positions[triangle[0] as usize];
                let b = self.positions[triangle[1] as usize];
                let c = self.positions[triangle[2] as usize];
                let cross = [
                    b[1] * c[2] - b[2] * c[1],
                    b[2] * c[0] - b[0] * c[2],
                    b[0] * c[1] - b[1] * c[0],
                ];
                (a[0] * cross[0] + a[1] * cross[1] + a[2] * cross[2]) / 6.0
            })
            .sum()
    }
}
