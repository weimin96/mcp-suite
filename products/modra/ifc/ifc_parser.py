#!/usr/bin/env python3
"""Optional Modra IFC parser CLI.

The process reads one IFC STEP physical file from stdin, tessellates its
IfcElement products with IfcOpenShell, and writes one versioned JSON object to
stdout. It never accepts a file path and never writes temporary files.

The parser is intentionally independent from the Node server. If IfcOpenShell
is not installed it reports an explicit unsupported outcome instead of
pretending that a model was imported.
"""

from __future__ import annotations

import json
import math
import sys
from typing import Any, Iterable

FORMAT = "modra-ifc-parser"
VERSION = 1

MAX_INPUT_BYTES = 32 * 1024 * 1024
MAX_OUTPUT_BYTES = 64 * 1024 * 1024
MAX_ELEMENTS = 2_000
MAX_SPATIAL_NODES = 2_000
MAX_VERTICES = 500_000
MAX_TRIANGLES = 250_000
MAX_PROPERTY_SETS = 10_000
MAX_PROPERTIES = 100_000

DEFAULT_COLOR = "#b8c0cc"
EXIT_OK = 0
EXIT_REJECTED = 1
EXIT_UNSUPPORTED = 2

COORDINATE_TRANSFORM = "ifc(x,y,z) -> modra(x*1000,z*1000,-y*1000)"


class ParseFailure(Exception):
    def __init__(
        self,
        outcome: str,
        code: str,
        message: str,
        details: Any = None,
    ) -> None:
        super().__init__(message)
        self.outcome = outcome
        self.code = code
        self.message = message
        self.details = details


def _rejected(code: str, message: str, details: Any = None) -> ParseFailure:
    return ParseFailure("rejected", code, message, details)


def _unsupported(code: str, message: str, details: Any = None) -> ParseFailure:
    return ParseFailure("unsupported", code, message, details)


def _load_ifcopenshell():
    try:
        import ifcopenshell
        import ifcopenshell.geom
        import ifcopenshell.util.unit
    except Exception as exc:  # ImportError is expected in the optional setup.
        raise _unsupported(
            "ifcopenshell_unavailable",
            "IfcOpenShell is not available in this Python environment.",
            {"exception": type(exc).__name__},
        ) from exc

    return ifcopenshell


def _text(value: Any) -> str | None:
    if value is None:
        return None
    return str(value)


def _strings(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        return [value] if value else []
    if isinstance(value, (list, tuple)):
        return [str(item) for item in value if item is not None and str(item)]
    text = str(value)
    return [text] if text else []


def _number(value: Any, context: str) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise _rejected("invalid_ifc", f"{context} is not numeric.") from exc
    if not math.isfinite(number):
        raise _rejected("invalid_ifc", f"{context} is not finite.")
    return number


def _round(value: float, digits: int = 9) -> float:
    result = round(value, digits)
    return 0.0 if result == 0 else result


def _global_id(entity: Any) -> str:
    value = getattr(entity, "GlobalId", None)
    if not isinstance(value, str) or not value:
        raise _rejected("invalid_identity", "An IFC root entity is missing its GlobalId.")
    return value


def _entity_ref(entity: Any) -> dict[str, str]:
    result = {"ifcClass": entity.is_a()}
    global_id = getattr(entity, "GlobalId", None)
    if isinstance(global_id, str) and global_id:
        result["globalId"] = global_id
    name = getattr(entity, "Name", None)
    if isinstance(name, str) and name:
        result["name"] = name
    return result


def _json_value(value: Any) -> Any:
    """Convert IFC value wrappers, entity references and primitive sequences."""
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("non-finite IFC value")
        return value
    if isinstance(value, (list, tuple)):
        return [_json_value(item) for item in value]
    wrapped = getattr(value, "wrappedValue", None)
    if wrapped is not None and wrapped is not value:
        return _json_value(wrapped)
    if hasattr(value, "is_a") and callable(value.is_a):
        return _entity_ref(value)
    return str(value)


def _source_header(model: Any) -> dict[str, Any]:
    header = getattr(model, "header", None)
    file_name = getattr(header, "file_name", None)
    # Do not expose FILE_NAME: it can contain a local path and the parser does
    # not use paths at all.
    return {
        "schema": model.schema,
        "timeStamp": _text(getattr(file_name, "time_stamp", None)),
        "originatingSystem": _text(getattr(file_name, "originating_system", None)),
        "preprocessorVersion": _text(getattr(file_name, "preprocessor_version", None)),
        "author": _strings(getattr(file_name, "author", None)),
        "organization": _strings(getattr(file_name, "organization", None)),
    }


def _length_unit(model: Any, project: Any, ifcopenshell: Any) -> dict[str, Any]:
    context = getattr(project, "UnitsInContext", None)
    units = getattr(context, "Units", None) if context is not None else None
    if not units:
        raise _unsupported("unsupported_units", "IfcProject has no unit assignment.")
    matching = [unit for unit in units if _text(getattr(unit, "UnitType", None)) == "LENGTHUNIT"]
    if len(matching) != 1:
        raise _unsupported(
            "unsupported_units",
            "IfcProject must declare exactly one length unit.",
            {"lengthUnits": len(matching)},
        )
    unit = matching[0]
    try:
        scale_to_m = ifcopenshell.util.unit.calculate_unit_scale(model, "LENGTHUNIT")
    except Exception as exc:
        raise _unsupported(
            "unsupported_units",
            "The IFC length unit cannot be converted to millimetres.",
            {"exception": type(exc).__name__},
        ) from exc
    scale_to_m = _number(scale_to_m, "length unit scale")
    if scale_to_m <= 0:
        raise _unsupported("unsupported_units", "The IFC length unit scale must be positive.")
    return {
        "ifcClass": unit.is_a(),
        "name": _text(getattr(unit, "Name", None)),
        "prefix": _text(getattr(unit, "Prefix", None)),
        "scaleToMm": _round(scale_to_m * 1000.0, 12),
    }


def _property_value(prop: Any) -> tuple[Any, str | None, bool]:
    if prop.is_a("IfcPropertySingleValue"):
        nominal = getattr(prop, "NominalValue", None)
        return _json_value(nominal), getattr(nominal, "is_a", lambda: None)() if nominal is not None else None, False
    if prop.is_a("IfcPropertyEnumeratedValue"):
        values = getattr(prop, "EnumerationValues", None) or ()
        return [_json_value(value) for value in values], "IfcPropertyEnumeratedValue", False
    if prop.is_a("IfcPropertyListValue"):
        values = getattr(prop, "ListValues", None) or ()
        return [_json_value(value) for value in values], "IfcPropertyListValue", False
    if prop.is_a("IfcPropertyBoundedValue"):
        result = {}
        for key, attr in (
            ("lower", "LowerBoundValue"),
            ("upper", "UpperBoundValue"),
            ("setPoint", "SetPointValue"),
        ):
            value = getattr(prop, attr, None)
            if value is not None:
                result[key] = _json_value(value)
        return result, "IfcPropertyBoundedValue", False
    if prop.is_a("IfcPropertyTableValue"):
        defining = getattr(prop, "DefiningValues", None) or ()
        defined = getattr(prop, "DefinedValues", None) or ()
        table = []
        for index, value in enumerate(defining):
            table.append(
                {
                    "defining": _json_value(value),
                    "defined": _json_value(defined[index]) if index < len(defined) else None,
                }
            )
        return table, "IfcPropertyTableValue", False
    if prop.is_a("IfcComplexProperty"):
        nested = getattr(prop, "HasProperties", None) or ()
        return [_property(property_entity) for property_entity in nested], "IfcComplexProperty", False
    if prop.is_a("IfcPropertyReferenceValue"):
        return _json_value(getattr(prop, "PropertyReference", None)), "IfcPropertyReferenceValue", False
    return None, prop.is_a(), True


def _property(prop: Any) -> dict[str, Any]:
    result: dict[str, Any] = {
        "name": _text(getattr(prop, "Name", None)) or "",
        "ifcClass": prop.is_a(),
    }
    description = _text(getattr(prop, "Description", None))
    if description is not None:
        result["description"] = description
    try:
        value, value_type, unsupported = _property_value(prop)
    except (TypeError, ValueError) as exc:
        value, value_type, unsupported = None, prop.is_a(), True
        result["valueError"] = str(exc)
    result["valueType"] = value_type
    result["value"] = value
    if unsupported:
        result["valueStatus"] = "unsupported"
    unit = getattr(prop, "Unit", None)
    if unit is not None:
        result["unit"] = _entity_ref(unit)
    return result


def _quantity_value(quantity: Any) -> Any:
    candidates = {
        "IfcQuantityLength": "LengthValue",
        "IfcQuantityArea": "AreaValue",
        "IfcQuantityVolume": "VolumeValue",
        "IfcQuantityCount": "CountValue",
        "IfcQuantityWeight": "WeightValue",
        "IfcQuantityTime": "TimeValue",
    }
    attr = candidates.get(quantity.is_a())
    if attr is None:
        for name in getattr(quantity, "get_attribute_names", lambda: ())():
            if name.endswith("Value"):
                attr = name
                break
    if attr is None:
        return None
    return _json_value(getattr(quantity, attr, None))


def _quantity(quantity: Any) -> dict[str, Any]:
    result: dict[str, Any] = {
        "name": _text(getattr(quantity, "Name", None)) or "",
        "ifcClass": quantity.is_a(),
        "value": _quantity_value(quantity),
    }
    formula = _text(getattr(quantity, "Formula", None))
    if formula is not None:
        result["formula"] = formula
    unit = getattr(quantity, "Unit", None)
    if unit is not None:
        result["unit"] = _entity_ref(unit)
    return result


def _property_set(pset: Any) -> dict[str, Any]:
    properties = [_property(prop) for prop in (getattr(pset, "HasProperties", None) or ())]
    properties.sort(key=lambda item: (item["name"], item["ifcClass"]))
    result = {
        "globalId": _global_id(pset),
        "ifcClass": pset.is_a(),
        "name": _text(getattr(pset, "Name", None)),
        "properties": properties,
    }
    description = _text(getattr(pset, "Description", None))
    if description is not None:
        result["description"] = description
    return result


def _element_quantity(quantity_set: Any) -> dict[str, Any]:
    quantities = [_quantity(item) for item in (getattr(quantity_set, "Quantities", None) or ())]
    quantities.sort(key=lambda item: (item["name"], item["ifcClass"]))
    result = {
        "globalId": _global_id(quantity_set),
        "ifcClass": quantity_set.is_a(),
        "name": _text(getattr(quantity_set, "Name", None)),
        "methodOfMeasurement": _text(getattr(quantity_set, "MethodOfMeasurement", None)),
        "quantities": quantities,
    }
    description = _text(getattr(quantity_set, "Description", None))
    if description is not None:
        result["description"] = description
    return result


def _definitions(definitions: Iterable[Any]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    property_sets: list[dict[str, Any]] = []
    quantities: list[dict[str, Any]] = []
    for definition in definitions:
        if definition is None:
            continue
        if definition.is_a("IfcPropertySet"):
            property_sets.append(_property_set(definition))
        elif definition.is_a("IfcElementQuantity"):
            quantities.append(_element_quantity(definition))
    property_sets.sort(key=lambda item: (item["name"] or "", item["globalId"]))
    quantities.sort(key=lambda item: (item["name"] or "", item["globalId"]))
    return property_sets, quantities


def _element_property_sets(element: Any) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    definitions = []
    for relation in getattr(element, "IsDefinedBy", None) or ():
        definition = getattr(relation, "RelatingPropertyDefinition", None)
        if definition is not None:
            definitions.append(definition)
    return _definitions(definitions)


def _type_object(element: Any) -> dict[str, Any] | None:
    types = []
    for relation in getattr(element, "IsTypedBy", None) or ():
        type_entity = getattr(relation, "RelatingType", None)
        if type_entity is not None:
            types.append(type_entity)
    if len(types) > 1:
        raise _rejected("invalid_ifc", "An IFC element has more than one type object.")
    if not types:
        return None
    type_entity = types[0]
    property_sets, quantities = _definitions(getattr(type_entity, "HasPropertySets", None) or ())
    result = {
        "globalId": _global_id(type_entity),
        "ifcClass": type_entity.is_a(),
        "name": _text(getattr(type_entity, "Name", None)),
        "description": _text(getattr(type_entity, "Description", None)),
        "predefinedType": _text(getattr(type_entity, "PredefinedType", None)),
        "propertySets": property_sets,
        "quantities": quantities,
    }
    return result


def _aggregate_parents(model: Any) -> tuple[dict[str, str], dict[str, str]]:
    """Return child global id -> parent global id for aggregate and containment."""
    aggregate_parent: dict[str, str] = {}
    contained_by: dict[str, str] = {}

    for relation in model.by_type("IfcRelAggregates"):
        parent = getattr(relation, "RelatingObject", None)
        if parent is None:
            continue
        parent_id = _global_id(parent)
        for child in getattr(relation, "RelatedObjects", None) or ():
            child_id = _global_id(child)
            previous = aggregate_parent.get(child_id)
            if previous is not None and previous != parent_id:
                raise _rejected(
                    "invalid_spatial_hierarchy",
                    "An IFC object has more than one aggregate parent.",
                    {"globalId": child_id, "parents": sorted({previous, parent_id})},
                )
            aggregate_parent[child_id] = parent_id

    for relation in model.by_type("IfcRelContainedInSpatialStructure"):
        structure = getattr(relation, "RelatingStructure", None)
        if structure is None:
            continue
        structure_id = _global_id(structure)
        for child in getattr(relation, "RelatedElements", None) or ():
            child_id = _global_id(child)
            previous = contained_by.get(child_id)
            if previous is not None and previous != structure_id:
                raise _rejected(
                    "ambiguous_container",
                    "An IFC element is contained in more than one spatial structure.",
                    {"globalId": child_id, "containers": sorted({previous, structure_id})},
                )
            contained_by[child_id] = structure_id

    return aggregate_parent, contained_by


def _spatial_tree(model: Any, project: Any, aggregate_parent: dict[str, str], contained_by: dict[str, str]):
    project_id = _global_id(project)
    spatial = [project, *model.by_type("IfcSpatialElement")]
    by_id: dict[str, Any] = {}
    for entity in spatial:
        entity_id = _global_id(entity)
        if entity_id in by_id:
            raise _rejected("invalid_identity", "An IFC GlobalId is duplicated in the spatial tree.")
        by_id[entity_id] = entity

    spatial_ids = set(by_id)
    if len(spatial_ids) > MAX_SPATIAL_NODES:
        raise _rejected(
            "limit_exceeded",
            f"The IFC model has more than {MAX_SPATIAL_NODES} spatial nodes.",
        )

    parents: dict[str, str | None] = {}
    for entity_id in spatial_ids:
        if entity_id == project_id:
            if entity_id in aggregate_parent:
                raise _rejected("invalid_spatial_hierarchy", "IfcProject cannot have a parent.")
            parents[entity_id] = None
            continue
        aggregate = aggregate_parent.get(entity_id)
        containment = contained_by.get(entity_id)
        if aggregate is not None and containment is not None and aggregate != containment:
            raise _rejected(
                "ambiguous_container",
                "A spatial element has conflicting aggregate and containment parents.",
                {"globalId": entity_id, "parents": sorted({aggregate, containment})},
            )
        parent = aggregate if aggregate is not None else containment
        if parent is not None and parent not in spatial_ids:
            raise _rejected(
                "invalid_spatial_hierarchy",
                "A spatial element is nested under a non-spatial object.",
                {"globalId": entity_id, "parent": parent},
            )
        if parent is None:
            raise _rejected(
                "orphan_spatial_structure",
                "A spatial element is not connected to IfcProject.",
                {"globalId": entity_id},
            )
        parents[entity_id] = parent

    children: dict[str, list[str]] = {entity_id: [] for entity_id in spatial_ids}
    for entity_id, parent_id in parents.items():
        if parent_id is not None:
            children[parent_id].append(entity_id)
    for values in children.values():
        values.sort()

    ordered: list[str] = []
    visiting: set[str] = set()
    visited: set[str] = set()

    def visit(entity_id: str) -> None:
        if entity_id in visiting:
            raise _rejected("invalid_spatial_hierarchy", "The IFC spatial hierarchy contains a cycle.")
        if entity_id in visited:
            return
        visiting.add(entity_id)
        ordered.append(entity_id)
        for child_id in children[entity_id]:
            visit(child_id)
        visiting.remove(entity_id)
        visited.add(entity_id)

    visit(project_id)
    if len(visited) != len(spatial_ids):
        missing = sorted(spatial_ids - visited)
        raise _rejected(
            "orphan_spatial_structure",
            "Some spatial elements are disconnected from IfcProject.",
            {"globalIds": missing[:32]},
        )

    nodes = []
    for entity_id in ordered:
        entity = by_id[entity_id]
        node = {
            "globalId": entity_id,
            "ifcClass": entity.is_a(),
            "name": _text(getattr(entity, "Name", None)),
            "description": _text(getattr(entity, "Description", None)),
            "parentGlobalId": parents[entity_id],
            "children": list(children[entity_id]),
            "elements": [],
        }
        if entity.is_a("IfcBuildingStorey"):
            elevation = getattr(entity, "Elevation", None)
            if elevation is not None:
                node["elevation"] = _number(elevation, "storey elevation")
        nodes.append(node)
    return {
        "rootGlobalId": project_id,
        "nodes": nodes,
    }


def _material_color(geometry: Any) -> str:
    materials = getattr(geometry, "materials", None) or ()
    for material in materials:
        diffuse = getattr(material, "diffuse", None)
        components = getattr(diffuse, "components", None)
        if not components or len(components) < 3:
            continue
        channels = []
        for value in components[:3]:
            try:
                channel = float(value)
            except (TypeError, ValueError):
                break
            if not math.isfinite(channel):
                break
            channels.append(max(0.0, min(1.0, channel)))
        if len(channels) == 3:
            return "#" + "".join(f"{round(channel * 255):02x}" for channel in channels)
    return DEFAULT_COLOR


def _tessellation(geometry: Any) -> dict[str, Any]:
    verts = getattr(geometry, "verts", None) or ()
    faces = getattr(geometry, "faces", None) or ()
    if not verts or not faces:
        raise _rejected("unsupported_geometry", "The IFC shape has no tessellation.")
    if len(verts) % 3 or len(faces) % 3:
        raise _rejected("unsupported_geometry", "The IFC tessellation is not triangle based.")

    vertex_count = len(verts) // 3
    converted: list[tuple[float, float, float]] = []
    for index in range(vertex_count):
        x = _number(verts[index * 3], "tessellation vertex")
        y = _number(verts[index * 3 + 1], "tessellation vertex")
        z = _number(verts[index * 3 + 2], "tessellation vertex")
        # IfcOpenShell returns geometry in metres and IFC Z-up. Modra uses
        # millimetres and Y-up. This is a right-handed rotation, so winding is
        # preserved.
        converted.append((x * 1000.0, z * 1000.0, -y * 1000.0))

    triangles: list[tuple[int, int, int]] = []
    dropped = 0
    for index in range(0, len(faces), 3):
        triangle = (faces[index], faces[index + 1], faces[index + 2])
        if not all(isinstance(value, int) and 0 <= value < vertex_count for value in triangle):
            raise _rejected("unsupported_geometry", "The IFC tessellation has an invalid triangle index.")
        a, b, c = triangle
        ax, ay, az = converted[a]
        bx, by, bz = converted[b]
        cx, cy, cz = converted[c]
        ux, uy, uz = bx - ax, by - ay, bz - az
        vx, vy, vz = cx - ax, cy - ay, cz - az
        if not all(math.isfinite(value) for value in (ux, uy, uz, vx, vy, vz)):
            raise _rejected("unsupported_geometry", "The IFC tessellation has a non-finite triangle.")
        if (
            abs(uy * vz - uz * vy) < 1e-12
            and abs(uz * vx - ux * vz) < 1e-12
            and abs(ux * vy - uy * vx) < 1e-12
        ):
            dropped += 1
            continue
        triangles.append((a, b, c))
    if not triangles:
        raise _rejected("unsupported_geometry", "The IFC shape only contains degenerate triangles.")

    # Keep only vertices referenced by retained triangles. This also removes
    # unused vertices produced by some representation paths.
    remap: dict[int, int] = {}
    used_order: list[int] = []
    remapped_triangles: list[tuple[int, int, int]] = []
    for triangle in triangles:
        new_triangle = []
        for old_index in triangle:
            new_index = remap.get(old_index)
            if new_index is None:
                new_index = len(used_order)
                remap[old_index] = new_index
                used_order.append(old_index)
            new_triangle.append(new_index)
        remapped_triangles.append(tuple(new_triangle))  # type: ignore[arg-type]

    positions: list[float] = []
    for old_index in used_order:
        x, y, z = converted[old_index]
        positions.extend((_round(x), _round(y), _round(z)))

    normals_sums = [[0.0, 0.0, 0.0] for _ in used_order]
    for a, b, c in remapped_triangles:
        ax, ay, az = positions[a * 3], positions[a * 3 + 1], positions[a * 3 + 2]
        bx, by, bz = positions[b * 3], positions[b * 3 + 1], positions[b * 3 + 2]
        cx, cy, cz = positions[c * 3], positions[c * 3 + 1], positions[c * 3 + 2]
        ux, uy, uz = bx - ax, by - ay, bz - az
        vx, vy, vz = cx - ax, cy - ay, cz - az
        nx, ny, nz = uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx
        for index in (a, b, c):
            normals_sums[index][0] += nx
            normals_sums[index][1] += ny
            normals_sums[index][2] += nz

    normals: list[float] = []
    for nx, ny, nz in normals_sums:
        length = math.sqrt(nx * nx + ny * ny + nz * nz)
        if length <= 1e-12:
            nx, ny, nz = 0.0, 1.0, 0.0
        else:
            nx, ny, nz = nx / length, ny / length, nz / length
        normals.extend((_round(nx), _round(ny), _round(nz)))

    indices: list[int] = []
    for triangle in remapped_triangles:
        indices.extend(triangle)

    xs = positions[0::3]
    ys = positions[1::3]
    zs = positions[2::3]
    return {
        "positions": positions,
        "normals": normals,
        "indices": indices,
        "color": _material_color(geometry),
        "vertices": len(used_order),
        "triangles": len(remapped_triangles),
        "droppedDegenerateTriangles": dropped,
        "bounds": {
            "min": [_round(min(xs)), _round(min(ys)), _round(min(zs))],
            "max": [_round(max(xs)), _round(max(ys)), _round(max(zs))],
        },
    }


def _geometry_settings(ifcopenshell: Any):
    settings = ifcopenshell.geom.settings()
    # IfcOpenShell emits SI metres by default. Keep that contract explicit and
    # apply the single metres -> millimetres conversion in _tessellation().
    settings.set("use-world-coords", True)
    settings.set("convert-back-units", False)
    settings.set("weld-vertices", True)
    return settings


def _elements(model: Any, project: Any, ifcopenshell: Any, aggregate_parent: dict[str, str], contained_by: dict[str, str]):
    candidates = []
    for element in model.by_type("IfcElement"):
        # Openings and projections are feature subtractive/additional geometry,
        # not independently placed building elements.
        if element.is_a("IfcFeatureElement") or element.is_a("IfcVirtualElement"):
            continue
        candidates.append(element)
    candidates.sort(key=_global_id)
    candidate_ids = [_global_id(element) for element in candidates]
    if len(candidate_ids) != len(set(candidate_ids)):
        raise _rejected("invalid_identity", "An IFC GlobalId is duplicated across elements.")
    if len(candidates) > MAX_ELEMENTS:
        raise _rejected(
            "limit_exceeded",
            f"The IFC model has more than {MAX_ELEMENTS} elements.",
            {"elements": len(candidates)},
        )

    settings = _geometry_settings(ifcopenshell)
    elements: list[dict[str, Any]] = []
    unsupported: list[dict[str, Any]] = []
    total_vertices = 0
    total_triangles = 0
    total_property_sets = 0
    total_properties = 0

    for element in candidates:
        element_id = _global_id(element)
        if getattr(element, "Representation", None) is None:
            unsupported.append(
                {
                    "globalId": element_id,
                    "ifcClass": element.is_a(),
                    "reason": "no_representation",
                }
            )
            continue
        try:
            shape = ifcopenshell.geom.create_shape(settings, element)
            geometry = getattr(shape, "geometry", None)
            if geometry is None:
                raise ValueError("shape has no geometry")
            tessellation = _tessellation(geometry)
        except ParseFailure as failure:
            unsupported.append(
                {
                    "globalId": element_id,
                    "ifcClass": element.is_a(),
                    "reason": failure.code,
                    "message": failure.message,
                }
            )
            continue
        except Exception as exc:
            unsupported.append(
                {
                    "globalId": element_id,
                    "ifcClass": element.is_a(),
                    "reason": "tessellation_failed",
                    "message": f"{type(exc).__name__}: {exc}"[:500],
                }
            )
            continue

        total_vertices += tessellation["vertices"]
        total_triangles += tessellation["triangles"]
        if total_vertices > MAX_VERTICES or total_triangles > MAX_TRIANGLES:
            raise _rejected(
                "limit_exceeded",
                "The IFC tessellation exceeds the vertex or triangle limit.",
                {"vertices": total_vertices, "triangles": total_triangles},
            )

        property_sets, quantities = _element_property_sets(element)
        type_object = _type_object(element)
        pset_count = len(property_sets) + (len(type_object["propertySets"]) if type_object else 0)
        property_count = sum(len(pset["properties"]) for pset in property_sets)
        if type_object:
            property_count += sum(len(pset["properties"]) for pset in type_object["propertySets"])
        total_property_sets += pset_count
        total_properties += property_count
        if total_property_sets > MAX_PROPERTY_SETS or total_properties > MAX_PROPERTIES:
            raise _rejected(
                "limit_exceeded",
                "The IFC property data exceeds the parser limit.",
                {"propertySets": total_property_sets, "properties": total_properties},
            )

        element_record = {
            "globalId": element_id,
            "ifcClass": element.is_a(),
            "name": _text(getattr(element, "Name", None)),
            "description": _text(getattr(element, "Description", None)),
            "objectType": _text(getattr(element, "ObjectType", None)),
            "predefinedType": _text(getattr(element, "PredefinedType", None)),
            "tag": _text(getattr(element, "Tag", None)),
            "propertySets": property_sets,
            "quantities": quantities,
            "typeObject": type_object,
            "tessellation": tessellation,
        }
        elements.append(element_record)

    if unsupported:
        raise _unsupported(
            "unsupported_geometry",
            "Some IFC elements cannot be represented by the tessellated parser.",
            {"elements": unsupported},
        )

    # Resolve each element's spatial container after tessellation succeeded.
    spatial_ids = {_global_id(project)}
    spatial_ids.update(_global_id(entity) for entity in model.by_type("IfcSpatialElement"))
    element_containers: dict[str, str | None] = {}
    for element in candidates:
        element_id = _global_id(element)
        aggregate = _nearest_spatial(element_id, aggregate_parent, spatial_ids)
        containment = contained_by.get(element_id)
        if aggregate is not None and containment is not None and aggregate != containment:
            raise _rejected(
                "ambiguous_container",
                "An IFC element has conflicting aggregate and containment containers.",
                {"globalId": element_id, "containers": sorted({aggregate, containment})},
            )
        element_containers[element_id] = containment if containment is not None else aggregate

    for element_record in elements:
        element_record["containerGlobalId"] = element_containers[element_record["globalId"]]
        element_record["spatialPath"] = (
            _spatial_path(element_containers[element_record["globalId"]], aggregate_parent, contained_by, spatial_ids)
            if element_containers[element_record["globalId"]] is not None
            else []
        )

    return elements, element_containers, {
        "elements": len(elements),
        "propertySets": total_property_sets,
        "vertices": total_vertices,
        "triangles": total_triangles,
    }


def _nearest_spatial(
    start_id: str,
    aggregate_parent: dict[str, str],
    spatial_ids: set[str],
) -> str | None:
    current = aggregate_parent.get(start_id)
    seen: set[str] = set()
    while current is not None:
        if current in seen:
            raise _rejected("invalid_spatial_hierarchy", "The IFC aggregate hierarchy contains a cycle.")
        seen.add(current)
        if current in spatial_ids:
            return current
        current = aggregate_parent.get(current)
    return None


def _spatial_path(
    container_id: str,
    aggregate_parent: dict[str, str],
    contained_by: dict[str, str],
    spatial_ids: set[str],
) -> list[str]:
    result = []
    current: str | None = container_id
    seen: set[str] = set()
    while current is not None:
        if current in seen:
            raise _rejected("invalid_spatial_hierarchy", "The IFC spatial hierarchy contains a cycle.")
        seen.add(current)
        result.append(current)
        parent = aggregate_parent.get(current)
        if parent is None:
            parent = contained_by.get(current)
        if parent is not None and parent not in spatial_ids:
            parent = None
        current = parent
    result.reverse()
    return result


def _add_spatial_elements(spatial: dict[str, Any], element_containers: dict[str, str | None]) -> None:
    by_id = {node["globalId"]: node for node in spatial["nodes"]}
    for element_id, container_id in element_containers.items():
        if container_id is None:
            continue
        node = by_id.get(container_id)
        if node is not None:
            node["elements"].append(element_id)
    for node in spatial["nodes"]:
        node["elements"].sort()


def parse_bytes(data: bytes) -> dict[str, Any]:
    if not data:
        raise _rejected("empty_input", "No IFC bytes were provided on stdin.")
    if len(data) > MAX_INPUT_BYTES:
        raise _rejected(
            "input_too_large",
            f"IFC input exceeds the {MAX_INPUT_BYTES} byte limit.",
            {"bytes": len(data), "maxBytes": MAX_INPUT_BYTES},
        )
    if data.startswith(b"\xef\xbb\xbf"):
        data = data[3:]
    prefix = data.lstrip(b" \t\r\n")
    if not prefix.startswith(b"ISO-10303-21;"):
        raise _rejected("not_ifc", "Input is not an ISO-10303-21 STEP physical file.")

    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise _rejected("invalid_encoding", "IFC input is not valid UTF-8 STEP text.") from exc

    ifcopenshell = _load_ifcopenshell()
    try:
        model = ifcopenshell.file.from_string(text)
    except Exception as exc:
        raise _rejected(
            "invalid_ifc",
            "IfcOpenShell could not parse the IFC input.",
            {"exception": type(exc).__name__, "message": str(exc)[:500]},
        ) from exc

    schema = getattr(model, "schema", None)
    if not isinstance(schema, str) or not schema.startswith("IFC4"):
        raise _unsupported(
            "unsupported_schema",
            "Only IFC4-family models can be parsed.",
            {"schema": schema, "supportedSchemas": ["IFC4"]},
        )

    projects = model.by_type("IfcProject")
    if len(projects) != 1:
        raise _rejected(
            "invalid_ifc",
            "An IFC model must contain exactly one IfcProject.",
            {"projects": len(projects)},
        )
    project = projects[0]
    project_id = _global_id(project)
    length_unit = _length_unit(model, project, ifcopenshell)
    aggregate_parent, contained_by = _aggregate_parents(model)
    spatial = _spatial_tree(model, project, aggregate_parent, contained_by)
    elements, element_containers, mesh_counts = _elements(
        model, project, ifcopenshell, aggregate_parent, contained_by
    )
    _add_spatial_elements(spatial, element_containers)

    payload = {
        "format": FORMAT,
        "version": VERSION,
        "ok": True,
        "outcome": "parsed",
        "output": {
            "upAxis": "Y",
            "lengthUnit": "mm",
            "coordinateSystem": "Y_UP_MM",
            "ifcToModra": COORDINATE_TRANSFORM,
        },
        "source": _source_header(model),
        "project": {
            "globalId": project_id,
            "ifcClass": project.is_a(),
            "name": _text(getattr(project, "Name", None)),
            "description": _text(getattr(project, "Description", None)),
            "lengthUnit": length_unit,
        },
        "spatial": spatial,
        "elements": elements,
        "counts": {
            **mesh_counts,
            "spatialNodes": len(spatial["nodes"]),
        },
    }
    return payload


def _failure_payload(failure: ParseFailure) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "format": FORMAT,
        "version": VERSION,
        "ok": False,
        "outcome": failure.outcome,
        "error": {"code": failure.code, "message": failure.message},
    }
    if failure.details is not None:
        payload["error"]["details"] = failure.details
    return payload


def encode_result(payload: dict[str, Any]) -> str:
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    if len(text.encode("utf-8")) > MAX_OUTPUT_BYTES:
        raise _rejected(
            "limit_exceeded",
            f"JSON output exceeds the {MAX_OUTPUT_BYTES} byte limit.",
        )
    return text + "\n"


def _read_stdin() -> bytes:
    data = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
    if len(data) > MAX_INPUT_BYTES:
        raise _rejected(
            "input_too_large",
            f"IFC input exceeds the {MAX_INPUT_BYTES} byte limit.",
            {"maxBytes": MAX_INPUT_BYTES},
        )
    return data


def _write(payload: dict[str, Any]) -> None:
    sys.stdout.write(encode_result(payload))
    sys.stdout.flush()


def _version_payload() -> dict[str, Any]:
    try:
        import ifcopenshell

        version = getattr(ifcopenshell, "version", None)
    except Exception:
        version = None
    return {
        "format": FORMAT,
        "version": VERSION,
        "ok": True,
        "outcome": "version",
        "ifcopenshell": version,
    }


HELP = f"""modra-ifc-parser {VERSION}

Reads one IFC4-family ISO-10303-21 file from stdin and writes versioned JSON
to stdout. The parser does not accept file paths and never creates temporary
files.

Usage:
  python ifc_parser.py < model.ifc
  python ifc_parser.py --version

Output:
  {FORMAT} version {VERSION}; tessellation is Y-up millimetres converted from
  IfcOpenShell world coordinates. Elements retain their source IFC class,
  GlobalId, property sets and spatial hierarchy.

Exit codes:
  {EXIT_OK} parsed
  {EXIT_REJECTED} rejected
  {EXIT_UNSUPPORTED} unsupported
"""


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args in (["-h"], ["--help"]):
        sys.stdout.write(HELP)
        return EXIT_OK
    if args == ["--version"]:
        _write(_version_payload())
        return EXIT_OK
    if args:
        _write(
            _failure_payload(
                _rejected(
                    "invalid_arguments",
                    "This CLI reads IFC bytes from stdin; file path arguments are not accepted.",
                )
            )
        )
        return EXIT_REJECTED

    try:
        payload = parse_bytes(_read_stdin())
    except ParseFailure as failure:
        _write(_failure_payload(failure))
        return EXIT_UNSUPPORTED if failure.outcome == "unsupported" else EXIT_REJECTED
    except Exception as exc:
        _write(
            _failure_payload(
                _rejected(
                    "internal_error",
                    "The IFC parser encountered an unexpected error.",
                    {"exception": type(exc).__name__, "message": str(exc)[:500]},
                )
            )
        )
        return EXIT_REJECTED

    try:
        _write(payload)
    except ParseFailure as failure:
        _write(_failure_payload(failure))
        return EXIT_REJECTED
    except Exception as exc:
        _write(
            _failure_payload(
                _rejected(
                    "serialization_error",
                    "The IFC parser could not serialize its result.",
                    {"exception": type(exc).__name__, "message": str(exc)[:500]},
                )
            )
        )
        return EXIT_REJECTED
    return EXIT_OK


if __name__ == "__main__":
    raise SystemExit(main())
