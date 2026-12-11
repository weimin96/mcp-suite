//! Reusable exact CAD operations for Modra.
//!
//! This crate is the boundary between Modra's feature/document model and the exact
//! geometry implementation. OCCT types are kept private to the adapter; callers work
//! with Modra-owned IDs, measurements, topology descriptors and triangle buffers.
//!
//! A [`CadSession`] is deliberately single-thread-affine. The current OCCT bridge owns
//! native topology handles and serializes access to its kernel module. Keep one session
//! inside one geometry worker; transfer plain [`CadMesh`], STEP bytes and reports between
//! workers rather than sharing live shapes.

mod error;
mod session;
mod topology;
mod types;

pub use error::CadError;
pub use session::CadSession;
pub use types::{
    BooleanOperation, CadBounds, CadCurveKind, CadDistance, CadEdge, CadFace, CadInspection,
    CadKernelInfo, CadMesh, CadShapeKind, CadSurfaceKind, CadTessellation, CadTessellationOptions,
    CadTopologyCounts, CadTopologySnapshot, CadVertex, TopologyChange, TopologyId, TopologyKind,
    TopologyRelation, MAX_ANGULAR_DEFLECTION, MAX_LINEAR_DEFLECTION, MAX_MESH_TRIANGLES,
    MAX_MESH_VERTICES, MAX_TESSELLATION_DIVISIONS, MIN_ANGULAR_DEFLECTION, MIN_LINEAR_DEFLECTION,
};
