use std::{collections::HashSet, f64::consts::PI};

use modra_cad_kernel::{
    BooleanOperation, CadError, CadMesh, CadSession, CadShapeKind, CadTessellationOptions,
    CadTopologySnapshot, TopologyId, TopologyRelation, MAX_MESH_TRIANGLES, MAX_MESH_VERTICES,
};

fn assert_unique_output_ids(topology: &CadTopologySnapshot) -> HashSet<&TopologyId> {
    let output_ids = topology
        .faces
        .iter()
        .map(|face| &face.id)
        .chain(topology.edges.iter().map(|edge| &edge.id))
        .chain(topology.vertices.iter().map(|vertex| &vertex.id));
    let mut unique_ids = HashSet::new();
    for id in output_ids {
        assert!(unique_ids.insert(id), "duplicate output ID {id}");
    }
    unique_ids
}

fn close(actual: f64, expected: f64, tolerance: f64) {
    assert!(
        (actual - expected).abs() <= tolerance,
        "actual {actual}, expected {expected} ± {tolerance}"
    );
}

#[test]
fn exact_primitives_expose_measurements_and_topology() {
    let mut session = CadSession::new().expect("OCCT module should be ready");
    assert_eq!(session.kernel_info().engine, "OCCT");
    assert_eq!(session.kernel_info().version, "8.0.2");

    session
        .create_box("block", [10.0, 20.0, 30.0], [1.0, 2.0, 3.0])
        .unwrap();
    let report = session.inspect("block").unwrap();
    assert!(report.valid);
    close(report.volume, 6_000.0, 1e-8);
    close(report.area, 2_200.0, 1e-8);
    assert_eq!(report.bounds.min, [1.0, 2.0, 3.0]);
    assert_eq!(report.bounds.max, [11.0, 22.0, 33.0]);
    assert_eq!(report.topology.faces, 6);
    assert_eq!(report.topology.edges, 12);
    assert_eq!(report.topology.vertices, 8);

    let topology = session.topology("block").unwrap();
    assert_eq!(topology.faces.len(), 6);
    assert_eq!(topology.edges.len(), 12);
    assert_eq!(topology.vertices.len(), 8);
    assert!(topology.edges.iter().all(|edge| edge.length > 0.0));
}

#[test]
fn cone_sphere_and_torus_use_exact_analytic_volumes() {
    let mut session = CadSession::new().unwrap();
    session
        .create_cone("cone", 3.0, 0.0, 4.0, [0.0; 3])
        .unwrap();
    session
        .create_sphere("sphere", 2.0, [10.0, 0.0, 0.0])
        .unwrap();
    session
        .create_torus("torus", 3.0, 1.0, [20.0, 0.0, 0.0])
        .unwrap();

    close(session.inspect("cone").unwrap().volume, 12.0 * PI, 1e-8);
    close(
        session.inspect("sphere").unwrap().volume,
        32.0 * PI / 3.0,
        1e-8,
    );
    close(
        session.inspect("torus").unwrap().volume,
        6.0 * PI * PI,
        1e-7,
    );
}

#[test]
fn exact_boolean_cut_preserves_volume_and_produces_a_closed_mesh() {
    let mut session = CadSession::new().unwrap();
    session
        .create_box("plate", [20.0, 20.0, 4.0], [0.0; 3])
        .unwrap();
    session
        .create_cylinder("drill", 2.0, 6.0, [10.0, 10.0, -1.0])
        .unwrap();

    let lineage = session
        .boolean("drilled", BooleanOperation::Subtract, "plate", &["drill"])
        .unwrap();
    assert!(!lineage.is_empty());

    let report = session.inspect("drilled").unwrap();
    assert!(report.valid);
    close(report.volume, 1_600.0 - 16.0 * PI, 1e-7);

    let mesh = session.mesh("drilled", 0.05).unwrap();
    assert!(mesh.triangle_count() > 0);
    assert_eq!(mesh.positions.len(), mesh.normals.len());
    assert_eq!(mesh.indices.len() % 3, 0);
    close(mesh.signed_volume(), report.volume, 0.5);
}

#[test]
fn through_cut_assigns_unique_ids_to_split_topology() {
    let mut session = CadSession::new().unwrap();
    session.create_box("block", [10.0; 3], [0.0; 3]).unwrap();
    session
        .create_box("slab", [2.0, 12.0, 12.0], [4.0, -1.0, -1.0])
        .unwrap();
    let lineage = session
        .boolean("halves", BooleanOperation::Subtract, "block", &["slab"])
        .unwrap();

    let report = session.inspect("halves").unwrap();
    assert!(report.valid);
    assert_eq!(report.kind, CadShapeKind::Compound);
    assert_eq!(report.topology.faces, 12);
    close(report.volume, 800.0, 1e-8);

    let topology = session.topology("halves").unwrap();
    let unique_output_ids = assert_unique_output_ids(&topology);

    let mut split_count = 0;
    for change in lineage
        .iter()
        .filter(|change| change.relation == TopologyRelation::Split)
    {
        split_count += 1;
        let targets: HashSet<_> = change.target_ids.iter().collect();
        assert!(targets.len() >= 2, "split lost a target: {change:?}");
        assert_eq!(targets.len(), change.target_ids.len());
        assert!(targets.is_subset(&unique_output_ids));
        if change.source_id.as_str().starts_with("block/") {
            assert!(targets.contains(&change.source_id));
            assert!(targets.iter().any(|id| id.as_str().starts_with("halves/")));
        }
    }
    assert!(
        split_count > 0,
        "the through cut must split source topology"
    );
    assert!(lineage
        .iter()
        .flat_map(|change| &change.target_ids)
        .all(|id| unique_output_ids.contains(id)));
}

#[test]
fn reusing_a_removed_feature_id_keeps_output_topology_unique() {
    let mut session = CadSession::new().unwrap();
    session.create_box("block", [10.0; 3], [0.0; 3]).unwrap();
    session
        .create_box("x-slab", [2.0, 12.0, 12.0], [4.0, -1.0, -1.0])
        .unwrap();
    session
        .create_box("y-slab", [12.0, 2.0, 12.0], [-1.0, 4.0, -1.0])
        .unwrap();
    session
        .boolean("halves", BooleanOperation::Subtract, "block", &["x-slab"])
        .unwrap();
    session.remove("block").unwrap();

    let lineage = session
        .boolean("block", BooleanOperation::Subtract, "halves", &["y-slab"])
        .unwrap();
    let report = session.inspect("block").unwrap();
    assert!(report.valid);
    assert_eq!(report.topology.faces, 24);
    close(report.volume, 640.0, 1e-8);

    let topology = session.topology("block").unwrap();
    let output_ids = assert_unique_output_ids(&topology);
    assert!(lineage
        .iter()
        .flat_map(|change| &change.target_ids)
        .all(|id| output_ids.contains(id)));
}

#[test]
fn exact_boolean_union_and_intersection_match_analytic_volumes() {
    let mut session = CadSession::new().unwrap();
    session.create_box("a", [2.0; 3], [0.0; 3]).unwrap();
    session.create_box("b", [2.0; 3], [1.0, 0.0, 0.0]).unwrap();

    session
        .boolean("union", BooleanOperation::Union, "a", &["b"])
        .unwrap();
    session
        .boolean("intersection", BooleanOperation::Intersect, "a", &["b"])
        .unwrap();

    close(session.inspect("union").unwrap().volume, 12.0, 1e-8);
    close(session.inspect("intersection").unwrap().volume, 4.0, 1e-8);
}

#[test]
fn fillet_uses_topology_ids_and_returns_feature_lineage() {
    let mut session = CadSession::new().unwrap();
    session.create_box("base", [10.0; 3], [0.0; 3]).unwrap();
    let source = session.topology("base").unwrap();
    let selected = source.edges[0].id.clone();

    let changes = session
        .fillet("rounded", "base", std::slice::from_ref(&selected), 1.0)
        .unwrap();

    let report = session.inspect("rounded").unwrap();
    assert!(report.valid);
    assert!(report.volume < 1_000.0);
    assert!(changes.iter().any(|change| {
        change.source_id == selected
            && !change.target_ids.is_empty()
            && matches!(
                change.relation,
                TopologyRelation::Modified
                    | TopologyRelation::Split
                    | TopologyRelation::Replaced
                    | TopologyRelation::Generated
            )
    }));

    let result_ids = session
        .topology("rounded")
        .unwrap()
        .edges
        .into_iter()
        .map(|edge| edge.id)
        .collect::<Vec<_>>();
    assert!(changes.iter().any(|change| {
        change.relation == TopologyRelation::Preserved
            && change.target_ids.iter().any(|id| result_ids.contains(id))
    }));
}

#[test]
fn chamfer_is_exact_and_step_roundtrips_without_losing_volume() {
    let mut session = CadSession::new().unwrap();
    session.create_box("base", [10.0; 3], [0.0; 3]).unwrap();
    let edge_id = session.topology("base").unwrap().edges[0].id.clone();
    session
        .chamfer("bevelled", "base", &[edge_id], 1.0)
        .unwrap();
    let report = session.inspect("bevelled").unwrap();
    assert!(report.valid);
    assert!(report.volume < 1_000.0);

    let bytes = session.export_step("bevelled").unwrap();
    assert!(bytes.starts_with(b"ISO-10303-21"));
    session.import_step("reloaded", &bytes).unwrap();
    let restored = session.inspect("reloaded").unwrap();
    assert!(restored.valid);
    close(restored.volume, report.volume, 1e-7);
}

#[test]
fn session_rejects_invalid_ids_duplicate_shapes_and_foreign_edges() {
    let mut session = CadSession::new().unwrap();
    assert!(matches!(
        session.create_box("bad/id", [1.0; 3], [0.0; 3]),
        Err(CadError::InvalidInput(_))
    ));

    session.create_box("left", [10.0; 3], [0.0; 3]).unwrap();
    session
        .create_box("right", [10.0; 3], [20.0, 0.0, 0.0])
        .unwrap();
    assert!(matches!(
        session.create_box("left", [1.0; 3], [0.0; 3]),
        Err(CadError::ShapeAlreadyExists(_))
    ));

    let foreign_edge = session.topology("right").unwrap().edges[0].id.clone();
    assert!(matches!(
        session.fillet("invalid", "left", &[foreign_edge], 1.0),
        Err(CadError::TopologyNotFound { .. })
    ));
    let local_edge = session.topology("left").unwrap().edges[0].id.clone();
    assert!(session
        .fillet("too-large", "left", &[local_edge], 100.0)
        .is_err());
    assert!(!session.contains("invalid"));
    assert!(!session.contains("too-large"));
}

#[test]
fn transforms_reject_nonfinite_inputs_without_inserting_a_shape() {
    let mut session = CadSession::new().unwrap();
    session.create_box("source", [1.0; 3], [0.0; 3]).unwrap();
    let before = session.inspect("source").unwrap();
    let axis = [0.0, 0.0, 1.0];

    for result in [
        session.translate("bad", "source", [f64::NAN, 0.0, 0.0]),
        session.rotate("bad", "source", [f64::INFINITY; 3], axis, 1.0),
        session.rotate("bad", "source", [0.0; 3], [f64::NAN; 3], 1.0),
        session.rotate("bad", "source", [0.0; 3], axis, f64::INFINITY),
        session.scale("bad", "source", [f64::NAN; 3], 1.0),
        session.scale("bad", "source", [0.0; 3], f64::INFINITY),
    ] {
        assert!(
            matches!(result, Err(CadError::InvalidInput(_))),
            "{result:?}"
        );
    }
    assert!(!session.contains("bad"));
    assert_eq!(session.inspect("source").unwrap(), before);
}

fn triangle_mesh() -> CadMesh {
    CadMesh {
        positions: vec![[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
        normals: vec![[0.0, 0.0, 1.0]; 3],
        indices: vec![0, 1, 2],
    }
}

#[test]
fn tessellation_options_reject_non_finite_and_out_of_range_values() {
    for (linear, angular) in [
        (0.0, 0.1),
        (-1.0, 0.1),
        (f64::NAN, 0.1),
        (f64::INFINITY, 0.1),
        (1.0, 0.0),
        (1.0, -0.1),
        (1.0, f64::NAN),
        (1.0, f64::INFINITY),
        (1.0, 4.0),
    ] {
        let options = CadTessellationOptions::new(linear, angular);
        assert!(
            matches!(options.validate(), Err(CadError::InvalidInput(_))),
            "({linear}, {angular}) was accepted"
        );
    }
    assert!(CadTessellationOptions::new(0.5, 0.5).validate().is_ok());
}

#[test]
fn mesh_validation_rejects_bad_buffers_indices_and_caps() {
    assert!(triangle_mesh().validate().is_ok());

    let mut mesh = triangle_mesh();
    mesh.indices[2] = 3;
    assert!(matches!(mesh.validate(), Err(CadError::InvalidInput(_))));

    let mut mesh = triangle_mesh();
    mesh.indices.pop();
    assert!(matches!(mesh.validate(), Err(CadError::InvalidInput(_))));

    let mut mesh = triangle_mesh();
    mesh.normals.pop();
    assert!(matches!(mesh.validate(), Err(CadError::InvalidInput(_))));

    let mut mesh = triangle_mesh();
    mesh.positions[0][0] = f64::NAN;
    assert!(matches!(mesh.validate(), Err(CadError::InvalidInput(_))));

    let mut mesh = triangle_mesh();
    mesh.normals[0][1] = f64::INFINITY;
    assert!(matches!(mesh.validate(), Err(CadError::InvalidInput(_))));

    let vertices = MAX_MESH_VERTICES + 1;
    let mesh = CadMesh {
        positions: vec![[0.0; 3]; vertices],
        normals: vec![[0.0, 0.0, 1.0]; vertices],
        indices: Vec::new(),
    };
    assert!(matches!(mesh.validate(), Err(CadError::LimitExceeded(_))));

    let mut mesh = triangle_mesh();
    mesh.indices = vec![0; (MAX_MESH_TRIANGLES + 1) * 3];
    assert!(matches!(mesh.validate(), Err(CadError::LimitExceeded(_))));
}

#[test]
fn tessellation_uses_native_coordinates_and_both_tolerances() {
    let mut session = CadSession::new().unwrap();
    session
        .create_box("block", [2.0, 3.0, 4.0], [10.0, -2.0, 1.0])
        .unwrap();
    let block = session
        .tessellate("block", CadTessellationOptions::new(0.2, 0.2))
        .unwrap();
    assert_eq!(block.id, "block");
    assert_eq!(block.mesh.triangle_count(), 12);
    assert!(block
        .mesh
        .positions
        .iter()
        .flatten()
        .all(|value| value.is_finite()));
    let min = block
        .mesh
        .positions
        .iter()
        .fold([f64::INFINITY; 3], |min, point| {
            [
                min[0].min(point[0]),
                min[1].min(point[1]),
                min[2].min(point[2]),
            ]
        });
    let max = block
        .mesh
        .positions
        .iter()
        .fold([f64::NEG_INFINITY; 3], |max, point| {
            [
                max[0].max(point[0]),
                max[1].max(point[1]),
                max[2].max(point[2]),
            ]
        });
    assert_eq!(min, [10.0, -2.0, 1.0]);
    assert_eq!(max, [12.0, 1.0, 5.0]);
    close(block.mesh.signed_volume(), 24.0, 1e-7);

    session.create_sphere("ball", 2.0, [0.0; 3]).unwrap();
    let coarse = session
        .tessellate("ball", CadTessellationOptions::new(0.2, 0.5))
        .unwrap();
    let fine = session
        .tessellate("ball", CadTessellationOptions::new(0.2, 0.05))
        .unwrap();
    assert!(
        fine.mesh.triangle_count() > coarse.mesh.triangle_count(),
        "angular deflection did not refine the mesh: {} vs {}",
        fine.mesh.triangle_count(),
        coarse.mesh.triangle_count()
    );
}

#[test]
fn session_tessellation_rejects_unsafe_tolerances_and_missing_shapes() {
    let mut session = CadSession::new().unwrap();
    session
        .create_box("block", [20.0, 20.0, 4.0], [0.0; 3])
        .unwrap();
    for options in [
        CadTessellationOptions::new(0.001, 0.1),
        CadTessellationOptions::new(0.0, 0.1),
        CadTessellationOptions::new(0.1, 0.001),
    ] {
        assert!(
            matches!(
                session.tessellate("block", options),
                Err(CadError::InvalidInput(_))
            ),
            "{options:?} was accepted"
        );
    }
    assert!(matches!(
        session.tessellate("missing", CadTessellationOptions::new(0.5, 0.5)),
        Err(CadError::ShapeNotFound(_))
    ));
}
