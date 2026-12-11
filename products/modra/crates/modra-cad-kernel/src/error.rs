use std::fmt;

use crate::TopologyId;

/// Errors returned by the Modra CAD boundary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CadError {
    InvalidInput(String),
    LimitExceeded(String),
    ShapeNotFound(String),
    ShapeAlreadyExists(String),
    TopologyNotFound {
        shape_id: String,
        topology_id: TopologyId,
    },
    OperationFailed {
        operation: String,
        message: String,
    },
}

impl fmt::Display for CadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInput(message) => write!(f, "invalid CAD input: {message}"),
            Self::LimitExceeded(message) => write!(f, "CAD limit exceeded: {message}"),
            Self::ShapeNotFound(id) => write!(f, "CAD shape not found: {id}"),
            Self::ShapeAlreadyExists(id) => write!(f, "CAD shape already exists: {id}"),
            Self::TopologyNotFound {
                shape_id,
                topology_id,
            } => write!(
                f,
                "topology {topology_id} does not belong to shape {shape_id}"
            ),
            Self::OperationFailed { operation, message } => {
                write!(f, "CAD operation {operation} failed: {message}")
            }
        }
    }
}

impl std::error::Error for CadError {}

impl From<occt::Error> for CadError {
    fn from(error: occt::Error) -> Self {
        match error {
            occt::Error::InvalidInput(message) => Self::InvalidInput(message),
            occt::Error::Operation { op, message } => Self::OperationFailed {
                operation: op.to_owned(),
                message,
            },
            other => Self::OperationFailed {
                operation: "kernel".to_owned(),
                message: other.to_string(),
            },
        }
    }
}
