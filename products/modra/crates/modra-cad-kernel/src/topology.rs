use std::collections::{HashMap, HashSet};

use occt::{Edge, Face, History, Shape, Vertex};

use crate::{
    CadCurveKind, CadEdge, CadError, CadFace, CadSurfaceKind, CadTopologySnapshot, CadVertex,
    TopologyChange, TopologyId, TopologyKind, TopologyRelation,
};

#[derive(Clone)]
pub(crate) struct TopologyEntry {
    pub id: TopologyId,
    pub shape: Shape,
}

#[derive(Clone, Default)]
pub(crate) struct TopologyIndex {
    pub faces: Vec<TopologyEntry>,
    pub edges: Vec<TopologyEntry>,
    pub vertices: Vec<TopologyEntry>,
}

struct OutputEntry {
    kind: TopologyKind,
    index: usize,
    shape: Shape,
}

impl TopologyIndex {
    pub fn from_shape(feature_id: &str, shape: &Shape) -> Result<Self, CadError> {
        let faces = shape
            .faces()?
            .enumerate()
            .map(|(index, face)| TopologyEntry {
                id: TopologyId::new(feature_id, TopologyKind::Face, index),
                shape: Shape::from(face),
            })
            .collect();
        let edges = shape
            .edges()?
            .enumerate()
            .map(|(index, edge)| TopologyEntry {
                id: TopologyId::new(feature_id, TopologyKind::Edge, index),
                shape: Shape::from(edge),
            })
            .collect();
        let vertices = shape
            .vertices()?
            .enumerate()
            .map(|(index, vertex)| TopologyEntry {
                id: TopologyId::new(feature_id, TopologyKind::Vertex, index),
                shape: Shape::from(vertex),
            })
            .collect();
        Ok(Self {
            faces,
            edges,
            vertices,
        })
    }

    pub fn from_history(
        feature_id: &str,
        result: &Shape,
        history: &History,
        inputs: &[super::session::CadShape],
    ) -> Result<(Self, Vec<TopologyChange>), CadError> {
        let mut output = Vec::new();
        output.extend(
            result
                .faces()?
                .enumerate()
                .map(|(index, face)| OutputEntry {
                    kind: TopologyKind::Face,
                    index,
                    shape: Shape::from(face),
                }),
        );
        output.extend(
            result
                .edges()?
                .enumerate()
                .map(|(index, edge)| OutputEntry {
                    kind: TopologyKind::Edge,
                    index,
                    shape: Shape::from(edge),
                }),
        );
        output.extend(
            result
                .vertices()?
                .enumerate()
                .map(|(index, vertex)| OutputEntry {
                    kind: TopologyKind::Vertex,
                    index,
                    shape: Shape::from(vertex),
                }),
        );

        let output_by_shape: HashMap<_, _> =
            output.iter().map(|entry| (&entry.shape, entry)).collect();
        // Removing and reusing a feature ID can leave its IDs in the operands' lineage.
        let reserved_ids: HashSet<_> = output
            .iter()
            .flat_map(|entry| {
                [
                    TopologyId::new(feature_id, entry.kind, entry.index),
                    TopologyId::generated(feature_id, entry.kind, entry.index),
                ]
            })
            .collect();
        let mut assigned = HashMap::<Shape, TopologyId>::new();
        let mut inherited_ids = HashSet::new();
        let mut changes = Vec::new();

        for input in inputs {
            for source in input.topology.entries() {
                let traced = history.trace(&source.shape);
                let mut seen_traces = HashSet::new();
                let traced_targets = traced
                    .iter()
                    .filter(|shape| seen_traces.insert(*shape))
                    .filter_map(|shape| output_by_shape.get(shape).copied())
                    .collect::<Vec<_>>();
                let generated_targets = history
                    .generated(&source.shape)
                    .iter()
                    .filter_map(|shape| output_by_shape.get(shape).copied());

                let mut target_ids = Vec::new();
                for entry in &traced_targets {
                    let id = assigned.entry(entry.shape.clone()).or_insert_with(|| {
                        // One result may inherit an ID, even when operands share ancestry.
                        if !reserved_ids.contains(&source.id) && inherited_ids.insert(&source.id) {
                            source.id.clone()
                        } else {
                            TopologyId::new(feature_id, entry.kind, entry.index)
                        }
                    });
                    target_ids.push(id.clone());
                }
                for entry in generated_targets {
                    let id = assigned.entry(entry.shape.clone()).or_insert_with(|| {
                        TopologyId::generated(feature_id, entry.kind, entry.index)
                    });
                    if !target_ids.contains(id) {
                        target_ids.push(id.clone());
                    }
                }

                let relation = if traced_targets.len() > 1 {
                    TopologyRelation::Split
                } else if history.is_deleted(&source.shape) && !target_ids.is_empty() {
                    TopologyRelation::Replaced
                } else if history.is_deleted(&source.shape) {
                    TopologyRelation::Deleted
                } else if !history.modified(&source.shape).is_empty() {
                    TopologyRelation::Modified
                } else if !traced_targets.is_empty() {
                    TopologyRelation::Preserved
                } else if !target_ids.is_empty() {
                    TopologyRelation::Generated
                } else {
                    TopologyRelation::Deleted
                };
                changes.push(TopologyChange {
                    source_id: source.id.clone(),
                    relation,
                    target_ids,
                });
            }
        }

        let mut index = Self::default();
        for entry in output {
            let id = assigned
                .remove(&entry.shape)
                .unwrap_or_else(|| TopologyId::new(feature_id, entry.kind, entry.index));
            let target = TopologyEntry {
                id,
                shape: entry.shape,
            };
            match entry.kind {
                TopologyKind::Face => index.faces.push(target),
                TopologyKind::Edge => index.edges.push(target),
                TopologyKind::Vertex => index.vertices.push(target),
            }
        }
        Ok((index, changes))
    }

    pub fn entries(&self) -> impl Iterator<Item = &TopologyEntry> {
        self.faces
            .iter()
            .chain(self.edges.iter())
            .chain(self.vertices.iter())
    }

    pub fn edge(&self, id: &TopologyId, shape_id: &str) -> Result<Edge, CadError> {
        let entry = self
            .edges
            .iter()
            .find(|entry| entry.id == *id)
            .ok_or_else(|| CadError::TopologyNotFound {
                shape_id: shape_id.to_owned(),
                topology_id: id.clone(),
            })?;
        Ok(Edge::try_from(entry.shape.clone())?)
    }

    pub fn snapshot(&self) -> Result<CadTopologySnapshot, CadError> {
        let faces = self
            .faces
            .iter()
            .enumerate()
            .map(|(index, entry)| {
                let face = Face::try_from(entry.shape.clone())?;
                Ok(CadFace {
                    id: entry.id.clone(),
                    index,
                    area: face.area()?,
                    center: point(face.center_of_mass()?),
                    surface_kind: surface_kind(face.surface_kind()?),
                })
            })
            .collect::<Result<Vec<_>, CadError>>()?;
        let edges = self
            .edges
            .iter()
            .enumerate()
            .map(|(index, entry)| {
                let edge = Edge::try_from(entry.shape.clone())?;
                Ok(CadEdge {
                    id: entry.id.clone(),
                    index,
                    length: edge.length()?,
                    center: point(edge.center_of_mass()?),
                    curve_kind: curve_kind(edge.curve_kind()?),
                })
            })
            .collect::<Result<Vec<_>, CadError>>()?;
        let vertices = self
            .vertices
            .iter()
            .enumerate()
            .map(|(index, entry)| {
                let vertex = Vertex::try_from(entry.shape.clone())?;
                Ok(CadVertex {
                    id: entry.id.clone(),
                    index,
                    point: point(vertex.point()?),
                })
            })
            .collect::<Result<Vec<_>, CadError>>()?;
        Ok(CadTopologySnapshot {
            faces,
            edges,
            vertices,
        })
    }
}

fn point(value: occt::Point3) -> [f64; 3] {
    [value.x, value.y, value.z]
}

fn surface_kind(value: occt::SurfaceKind) -> CadSurfaceKind {
    match value {
        occt::SurfaceKind::Plane => CadSurfaceKind::Plane,
        occt::SurfaceKind::Cylinder => CadSurfaceKind::Cylinder,
        occt::SurfaceKind::Cone => CadSurfaceKind::Cone,
        occt::SurfaceKind::Sphere => CadSurfaceKind::Sphere,
        occt::SurfaceKind::Torus => CadSurfaceKind::Torus,
        occt::SurfaceKind::Spline => CadSurfaceKind::Spline,
        _ => CadSurfaceKind::Other,
    }
}

fn curve_kind(value: occt::CurveKind) -> CadCurveKind {
    match value {
        occt::CurveKind::Line => CadCurveKind::Line,
        occt::CurveKind::Circle => CadCurveKind::Circle,
        occt::CurveKind::Ellipse => CadCurveKind::Ellipse,
        occt::CurveKind::Spline => CadCurveKind::Spline,
        _ => CadCurveKind::Other,
    }
}
