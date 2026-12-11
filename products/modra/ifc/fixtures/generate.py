"""Generate the small IFC fixtures used by the parser tests.

Run this with the isolated IfcOpenShell Python, never from the parser itself.
The fixtures are committed so normal tests do not need to regenerate them.
"""

from pathlib import Path

import ifcopenshell
import ifcopenshell.api
import ifcopenshell.guid
from ifcopenshell.api import aggregate, context, geometry, project, pset, root, spatial, unit


HERE = Path(__file__).resolve().parent


def _base_model(schema: str):
    model = project.create_file(schema)
    project_entity = root.create_entity(model, "IfcProject", name="T32 IFC Parser Fixture")
    unit.assign_unit(model, length={"is_metric": True, "raw": "MILLIMETERS"})
    model_context = context.add_context(
        model,
        context_type="Model",
        context_identifier="Body",
        target_view="MODEL_VIEW",
    )
    site = root.create_entity(model, "IfcSite", name="Fixture site")
    building = root.create_entity(model, "IfcBuilding", name="Fixture building")
    storey = root.create_entity(model, "IfcBuildingStorey", name="Level 1")
    aggregate.assign_object(model, products=[site], relating_object=project_entity)
    aggregate.assign_object(model, products=[building], relating_object=site)
    aggregate.assign_object(model, products=[storey], relating_object=building)
    return model, project_entity, model_context, storey


def _valid_ifc4():
    model, project_entity, model_context, storey = _base_model("IFC4")

    wall = root.create_entity(model, "IfcWall", name="Fixture wall", predefined_type="SOLIDWALL")
    wall_representation = geometry.add_wall_representation(
        model,
        context=model_context,
        length=4.0,
        height=2.5,
        thickness=0.2,
    )
    geometry.assign_representation(model, product=wall, representation=wall_representation)
    spatial.assign_container(model, products=[wall], relating_structure=storey)
    wall_pset = pset.add_pset(model, product=wall, name="Pset_WallCommon")
    pset.edit_pset(
        model,
        pset=wall_pset,
        properties={
            "IsExternal": True,
            "FireRating": "2h",
            "Reference": "W-1",
            "ThermalTransmittance": 0.24,
        },
    )

    slab = root.create_entity(model, "IfcSlab", name="Fixture slab", predefined_type="FLOOR")
    slab_representation = geometry.add_slab_representation(
        model,
        context=model_context,
        depth=0.2,
        polyline=[(-1.0, -1.0), (5.0, -1.0), (5.0, 4.0), (-1.0, 4.0), (-1.0, -1.0)],
    )
    geometry.assign_representation(model, product=slab, representation=slab_representation)
    spatial.assign_container(model, products=[slab], relating_structure=storey)
    slab_pset = pset.add_pset(model, product=slab, name="Pset_SlabCommon")
    pset.edit_pset(model, pset=slab_pset, properties={"IsExternal": False, "LoadBearing": True})

    # Move the slab up so tests can verify that world placements are applied.
    import numpy as np

    matrix = np.eye(4)
    matrix[2, 3] = 3.0
    geometry.edit_object_placement(model, product=slab, matrix=matrix, is_si=True)

    model.write(HERE / "valid-IFC4.ifc")
    return model


def _unsupported_geometry():
    model, project_entity, model_context, storey = _base_model("IFC4")
    beam = root.create_entity(model, "IfcBeam", name="Fixture beam without geometry")
    spatial.assign_container(model, products=[beam], relating_structure=storey)
    # Keep the project/unit setup valid while making one IfcElement impossible
    # to tessellate. The parser must report it instead of inventing a shape.
    model.write(HERE / "unsupported-no-geometry.ifc")
    return model


def _unsupported_schema():
    # root.create_entity() adds an owner history in IFC2X3 and needs API user
    # setup. A raw project is enough to exercise the parser's schema gate.
    model = ifcopenshell.file(schema="IFC2X3")
    model.create_entity(
        "IfcProject",
        GlobalId=ifcopenshell.guid.new(),
        OwnerHistory=None,
        Name="Unsupported IFC2X3 fixture",
    )
    model.write(HERE / "unsupported-IFC2X3.ifc")
    return model


def main():
    _valid_ifc4()
    _unsupported_geometry()
    _unsupported_schema()
    (HERE / "rejected-not-ifc.ifc").write_text(
        "Not an ISO-10303-21 physical file.\n", encoding="utf-8"
    )


if __name__ == "__main__":
    main()
