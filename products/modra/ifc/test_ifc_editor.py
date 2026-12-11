from __future__ import annotations

import base64
import hashlib
import json
import subprocess
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
EDITOR = HERE / "ifc_editor.py"
FIXTURES = HERE / "fixtures"
sys.path.insert(0, str(HERE))

import ifc_editor  # noqa: E402
import ifc_parser  # noqa: E402

try:
    import ifcopenshell  # noqa: E402
    import ifcopenshell.geom  # noqa: E402
except Exception:  # pragma: no cover - the test suite is optional like the CLI
    ifcopenshell = None


def run_editor(
    request: bytes,
    args: list[str] | None = None,
) -> tuple[int, bytes, dict | None, bytes]:
    process = subprocess.run(
        [sys.executable, str(EDITOR), *(args or [])],
        input=request,
        capture_output=True,
        timeout=120,
        check=False,
    )
    payload = json.loads(process.stdout) if process.stdout.strip() else None
    return process.returncode, process.stdout, payload, process.stderr


def fixture_bytes(name: str) -> bytes:
    return (FIXTURES / name).read_bytes()


def request_bytes(
    source: bytes,
    operations: list[dict],
    *,
    include_sha: bool = True,
    extra_source: dict | None = None,
) -> bytes:
    source_payload = {"base64": base64.b64encode(source).decode("ascii")}
    if include_sha:
        source_payload["sha256"] = hashlib.sha256(source).hexdigest()
    if extra_source:
        source_payload.update(extra_source)
    return json.dumps(
        {
            "format": "modra-ifc-editor-request",
            "version": 1,
            "source": source_payload,
            "operations": operations,
        },
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")


def geometry_settings():
    settings = ifcopenshell.geom.settings()
    settings.set("use-world-coords", True)
    settings.set("convert-back-units", False)
    settings.set("weld-vertices", True)
    return settings


def shape_arrays(model, element):
    shape = ifcopenshell.geom.create_shape(geometry_settings(), element)
    return list(shape.geometry.verts), list(shape.geometry.faces)


def property_set_by_name(element, name):
    for relation in element.IsDefinedBy:
        definition = relation.RelatingPropertyDefinition
        if definition is not None and definition.is_a("IfcPropertySet") and definition.Name == name:
            return definition
    raise AssertionError(f"property set {name!r} not found")


def property_by_name(property_set, name):
    for prop in property_set.HasProperties:
        if prop.Name == name:
            return prop
    raise AssertionError(f"property {name!r} not found")


def contained_rel(model, element):
    for relation in model.by_type("IfcRelContainedInSpatialStructure"):
        if any(item.id() == element.id() for item in relation.RelatedElements):
            return relation
    return None


@unittest.skipUnless(ifcopenshell is not None, "requires an isolated Python with IfcOpenShell")
class EditorFixtureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = fixture_bytes("valid-IFC4.ifc")
        cls.model = ifcopenshell.file.from_string(cls.source.decode("utf-8"))
        cls.project = cls.model.by_type("IfcProject")[0]
        cls.storey = cls.model.by_type("IfcBuildingStorey")[0]
        cls.wall = cls.model.by_type("IfcWall")[0]
        cls.slab = cls.model.by_type("IfcSlab")[0]
        cls.wall_pset = property_set_by_name(cls.wall, "Pset_WallCommon")
        cls.thermal = property_by_name(cls.wall_pset, "ThermalTransmittance")
        cls.fire_rating = property_by_name(cls.wall_pset, "FireRating")
        cls.is_external = property_by_name(cls.wall_pset, "IsExternal")

    def wall_operations(self):
        return [
            {
                "kind": "setElementAttribute",
                "globalId": self.wall.GlobalId,
                "attribute": "Name",
                "value": "Edited fixture wall",
            },
            {
                "kind": "setElementAttribute",
                "globalId": self.wall.GlobalId,
                "attribute": "Description",
                "value": "Edited by IFC editor",
            },
            {
                "kind": "setElementAttribute",
                "globalId": self.wall.GlobalId,
                "attribute": "Tag",
                "value": "W-EDIT",
            },
            {
                "kind": "setElementProperty",
                "globalId": self.wall.GlobalId,
                "propertySetGlobalId": self.wall_pset.GlobalId,
                "property": "ThermalTransmittance",
                "valueType": self.thermal.NominalValue.is_a(),
                "value": 0.32,
            },
            {
                "kind": "setElementProperty",
                "globalId": self.wall.GlobalId,
                "propertySetName": "Pset_WallCommon",
                "property": "FireRating",
                "valueType": self.fire_rating.NominalValue.is_a(),
                "value": "3h",
            },
            {
                "kind": "setElementProperty",
                "globalId": self.wall.GlobalId,
                "propertySetGlobalId": self.wall_pset.GlobalId,
                "property": "IsExternal",
                "valueType": self.is_external.NominalValue.is_a(),
                "value": False,
            },
        ]

    def test_edits_attributes_and_typed_scalar_properties_with_real_ifcopenshell(self):
        before_source_digest = hashlib.sha256(self.source).hexdigest()
        code, _stdout, response, stderr = run_editor(
            request_bytes(self.source, self.wall_operations())
        )
        self.assertEqual(code, 0, stderr.decode("utf-8", "replace"))
        self.assertEqual(response["format"], "modra-ifc-editor")
        self.assertEqual(response["version"], 1)
        self.assertIs(response["ok"], True)
        self.assertEqual(response["outcome"], "edited")
        self.assertEqual(response["source"]["sha256"], before_source_digest)
        self.assertEqual(response["source"]["bytes"], len(self.source))
        self.assertEqual(hashlib.sha256(self.source).hexdigest(), before_source_digest)
        self.assertEqual(len(response["operations"]), 6)

        edited = base64.b64decode(response["edited"]["ifcBase64"])
        self.assertEqual(response["edited"]["bytes"], len(edited))
        self.assertEqual(response["edited"]["sha256"], hashlib.sha256(edited).hexdigest())
        self.assertEqual(response["edited"]["schema"], "IFC4")
        self.assertNotEqual(edited, self.source)

        edited_model = ifcopenshell.file.from_string(edited.decode("utf-8"))
        edited_wall = next(
            element
            for element in edited_model.by_type("IfcWall")
            if element.GlobalId == self.wall.GlobalId
        )
        self.assertEqual(edited_wall.id(), self.wall.id())
        self.assertEqual(edited_wall.Name, "Edited fixture wall")
        self.assertEqual(edited_wall.Description, "Edited by IFC editor")
        self.assertEqual(edited_wall.Tag, "W-EDIT")
        self.assertEqual(edited_wall.Representation.id(), self.wall.Representation.id())

        edited_pset = property_set_by_name(edited_wall, "Pset_WallCommon")
        self.assertEqual(edited_pset.id(), self.wall_pset.id())
        self.assertEqual(property_by_name(edited_pset, "ThermalTransmittance").NominalValue.wrappedValue, 0.32)
        self.assertEqual(property_by_name(edited_pset, "FireRating").NominalValue.wrappedValue, "3h")
        self.assertEqual(property_by_name(edited_pset, "IsExternal").NominalValue.wrappedValue, False)
        self.assertEqual(
            property_by_name(edited_pset, "ThermalTransmittance").NominalValue.is_a(),
            "IfcThermalTransmittanceMeasure",
        )

        before_rel = contained_rel(self.model, self.wall)
        after_rel = contained_rel(edited_model, edited_wall)
        self.assertIsNotNone(before_rel)
        self.assertIsNotNone(after_rel)
        self.assertEqual(after_rel.id(), before_rel.id())
        self.assertEqual(after_rel.RelatingStructure.GlobalId, self.storey.GlobalId)

        before_verts, before_faces = shape_arrays(self.model, self.wall)
        after_verts, after_faces = shape_arrays(edited_model, edited_wall)
        self.assertEqual(after_verts, before_verts)
        self.assertEqual(after_faces, before_faces)

        source_payload = ifc_parser.parse_bytes(self.source)
        edited_payload = ifc_parser.parse_bytes(edited)
        self.assertEqual(
            {element["globalId"] for element in source_payload["elements"]},
            {element["globalId"] for element in edited_payload["elements"]},
        )
        self.assertEqual(source_payload["spatial"], edited_payload["spatial"])
        source_elements = {element["globalId"]: element for element in source_payload["elements"]}
        edited_elements = {element["globalId"]: element for element in edited_payload["elements"]}
        for global_id in source_elements:
            self.assertEqual(
                edited_elements[global_id]["tessellation"],
                source_elements[global_id]["tessellation"],
            )
            self.assertEqual(
                edited_elements[global_id]["spatialPath"],
                source_elements[global_id]["spatialPath"],
            )

        preservation = response["preservation"]
        for key in (
            "entityIdsUnchanged",
            "entityAttributesUnchanged",
            "tessellationUnchanged",
            "spatialUnchanged",
            "semanticUnchanged",
            "parserRevalidated",
            "schemaValidated",
        ):
            self.assertIs(preservation[key], True, key)
        self.assertEqual(response["editedElementIds"], [self.wall.GlobalId])
        self.assertEqual(response["counts"], edited_payload["counts"])
        self.assertIn("tessellationSha256", response["digests"])
        self.assertIn("spatialSha256", response["digests"])

    def test_output_is_deterministic_and_source_fixture_is_not_mutated(self):
        request = request_bytes(self.source, self.wall_operations())
        before = hashlib.sha256(fixture_bytes("valid-IFC4.ifc")).hexdigest()
        first = run_editor(request)
        second = run_editor(request)
        after = hashlib.sha256(fixture_bytes("valid-IFC4.ifc")).hexdigest()
        self.assertEqual(first[0], 0, first[3].decode("utf-8", "replace"))
        self.assertEqual(second[0], 0, second[3].decode("utf-8", "replace"))
        self.assertEqual(first[1], second[1])
        self.assertEqual(before, after)

    def test_explicit_property_set_global_id_disambiguates_duplicate_names(self):
        source = fixture_bytes("edit-rejections-IFC4.ifc")
        model = ifcopenshell.file.from_string(source.decode("utf-8"))
        wall = model.by_type("IfcWall")[0]
        candidates = [pset for pset in model.by_type("IfcPropertySet") if pset.Name == "Pset_Ambiguous"]
        self.assertEqual(len(candidates), 2)
        target = candidates[0]
        prop = property_by_name(target, "Mark")
        request = request_bytes(
            source,
            [
                {
                    "kind": "setElementProperty",
                    "globalId": wall.GlobalId,
                    "propertySetGlobalId": target.GlobalId,
                    "property": "Mark",
                    "valueType": prop.NominalValue.is_a(),
                    "value": "c",
                }
            ],
        )
        code, _stdout, response, stderr = run_editor(request)
        self.assertEqual(code, 0, stderr.decode("utf-8", "replace"))
        edited = base64.b64decode(response["edited"]["ifcBase64"])
        edited_model = ifcopenshell.file.from_string(edited.decode("utf-8"))
        edited_wall = next(
            element for element in edited_model.by_type("IfcWall") if element.GlobalId == wall.GlobalId
        )
        edited_target = next(
            pset for pset in edited_model.by_type("IfcPropertySet") if pset.GlobalId == target.GlobalId
        )
        self.assertEqual(property_by_name(edited_target, "Mark").NominalValue.wrappedValue, "c")
        self.assertEqual(edited_wall.id(), wall.id())


@unittest.skipUnless(ifcopenshell is not None, "requires an isolated Python with IfcOpenShell")
class EditorRejectionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = fixture_bytes("valid-IFC4.ifc")
        cls.model = ifcopenshell.file.from_string(cls.source.decode("utf-8"))
        cls.wall = cls.model.by_type("IfcWall")[0]
        cls.wall_pset = property_set_by_name(cls.wall, "Pset_WallCommon")
        cls.thermal = property_by_name(cls.wall_pset, "ThermalTransmittance")
        cls.rejection_source = fixture_bytes("edit-rejections-IFC4.ifc")
        cls.rejection_model = ifcopenshell.file.from_string(cls.rejection_source.decode("utf-8"))
        cls.rejection_wall = cls.rejection_model.by_type("IfcWall")[0]

    def assert_rejected(self, source, operations, code, outcome="rejected", exit_code=1):
        _code, _stdout, response, stderr = run_editor(request_bytes(source, operations))
        self.assertEqual(_code, exit_code, stderr.decode("utf-8", "replace"))
        self.assertEqual(response["format"], "modra-ifc-editor")
        self.assertIs(response["ok"], False)
        self.assertEqual(response["outcome"], outcome)
        self.assertEqual(response["error"]["code"], code)
        self.assertNotIn("edited", response)
        self.assertNotIn("editedElementIds", response)
        return response

    def test_shared_property_set_is_rejected(self):
        shared = next(pset for pset in self.rejection_model.by_type("IfcPropertySet") if pset.Name == "Pset_Shared")
        prop = property_by_name(shared, "SharedValue")
        self.assert_rejected(
            self.rejection_source,
            [
                {
                    "kind": "setElementProperty",
                    "globalId": self.rejection_wall.GlobalId,
                    "propertySetGlobalId": shared.GlobalId,
                    "property": "SharedValue",
                    "valueType": prop.NominalValue.is_a(),
                    "value": "changed",
                }
            ],
            "shared_property_set",
        )

    def test_ambiguous_property_set_name_is_rejected(self):
        self.assert_rejected(
            self.rejection_source,
            [
                {
                    "kind": "setElementProperty",
                    "globalId": self.rejection_wall.GlobalId,
                    "propertySetName": "Pset_Ambiguous",
                    "property": "Mark",
                    "valueType": "IfcLabel",
                    "value": "c",
                }
            ],
            "ambiguous_property_set",
        )

    def test_ambiguous_property_name_is_rejected(self):
        duplicate = next(
            pset for pset in self.rejection_model.by_type("IfcPropertySet") if pset.Name == "Pset_DuplicateProperty"
        )
        self.assert_rejected(
            self.rejection_source,
            [
                {
                    "kind": "setElementProperty",
                    "globalId": self.rejection_wall.GlobalId,
                    "propertySetGlobalId": duplicate.GlobalId,
                    "property": "Duplicate",
                    "valueType": "IfcLabel",
                    "value": "c",
                }
            ],
            "ambiguous_property",
        )

    def test_unsupported_property_type_is_an_explicit_unsupported_outcome(self):
        self.assert_rejected(
            self.rejection_source,
            [
                {
                    "kind": "setElementProperty",
                    "globalId": self.rejection_wall.GlobalId,
                    "propertySetName": "Pset_Unsupported",
                    "property": "Status",
                    "valueType": "IfcLabel",
                    "value": "c",
                }
            ],
            "unsupported_property_type",
            outcome="unsupported",
            exit_code=2,
        )

    def test_property_with_explicit_unit_is_rejected(self):
        self.assert_rejected(
            self.rejection_source,
            [
                {
                    "kind": "setElementProperty",
                    "globalId": self.rejection_wall.GlobalId,
                    "propertySetName": "Pset_WithUnit",
                    "property": "Length",
                    "valueType": "IfcLengthMeasure",
                    "value": 2.0,
                }
            ],
            "unsupported_units",
            outcome="unsupported",
            exit_code=2,
        )

    def test_property_type_change_is_rejected(self):
        self.assert_rejected(
            self.source,
            [
                {
                    "kind": "setElementProperty",
                    "globalId": self.wall.GlobalId,
                    "propertySetGlobalId": self.wall_pset.GlobalId,
                    "property": "ThermalTransmittance",
                    "valueType": "IfcReal",
                    "value": 0.4,
                }
            ],
            "property_type_mismatch",
        )

    def test_unsupported_requested_value_type_is_explicit(self):
        self.assert_rejected(
            self.source,
            [
                {
                    "kind": "setElementProperty",
                    "globalId": self.wall.GlobalId,
                    "propertySetGlobalId": self.wall_pset.GlobalId,
                    "property": "ThermalTransmittance",
                    "valueType": "IfcBinary",
                    "value": "AA==",
                }
            ],
            "unsupported_value_type",
            outcome="unsupported",
            exit_code=2,
        )

    def test_invalid_typed_value_is_rejected(self):
        self.assert_rejected(
            self.source,
            [
                {
                    "kind": "setElementProperty",
                    "globalId": self.wall.GlobalId,
                    "propertySetGlobalId": self.wall_pset.GlobalId,
                    "property": "IsExternal",
                    "valueType": "IfcBoolean",
                    "value": "yes",
                }
            ],
            "invalid_value",
        )

    def test_unknown_element_and_unsupported_attribute_are_rejected(self):
        self.assert_rejected(
            self.source,
            [
                {
                    "kind": "setElementAttribute",
                    "globalId": "0" * 22,
                    "attribute": "Name",
                    "value": "x",
                }
            ],
            "element_not_found",
        )
        self.assert_rejected(
            self.source,
            [
                {
                    "kind": "setElementAttribute",
                    "globalId": self.wall.GlobalId,
                    "attribute": "ObjectType",
                    "value": "x",
                }
            ],
            "unsupported_attribute",
            outcome="unsupported",
            exit_code=2,
        )

    def test_duplicate_operation_and_all_or_nothing(self):
        self.assert_rejected(
            self.source,
            [
                {
                    "kind": "setElementAttribute",
                    "globalId": self.wall.GlobalId,
                    "attribute": "Name",
                    "value": "a",
                },
                {
                    "kind": "setElementAttribute",
                    "globalId": self.wall.GlobalId,
                    "attribute": "Name",
                    "value": "b",
                },
            ],
            "duplicate_operation",
        )
        shared = next(pset for pset in self.rejection_model.by_type("IfcPropertySet") if pset.Name == "Pset_Shared")
        prop = property_by_name(shared, "SharedValue")
        self.assert_rejected(
            self.rejection_source,
            [
                {
                    "kind": "setElementAttribute",
                    "globalId": self.rejection_wall.GlobalId,
                    "attribute": "Name",
                    "value": "valid first operation",
                },
                {
                    "kind": "setElementProperty",
                    "globalId": self.rejection_wall.GlobalId,
                    "propertySetGlobalId": shared.GlobalId,
                    "property": "SharedValue",
                    "valueType": prop.NominalValue.is_a(),
                    "value": "changed",
                },
            ],
            "shared_property_set",
        )

    def test_invalid_requests_do_not_produce_edited_bytes(self):
        mismatched = json.dumps(
            {
                "format": "modra-ifc-editor-request",
                "version": 1,
                "source": {
                    "base64": base64.b64encode(self.source).decode("ascii"),
                    "sha256": "0" * 64,
                },
                "operations": [
                    {
                        "kind": "setElementAttribute",
                        "globalId": self.wall.GlobalId,
                        "attribute": "Name",
                        "value": "x",
                    }
                ],
            }
        ).encode("utf-8")
        code, _stdout, response, stderr = run_editor(mismatched)
        self.assertEqual(code, 1, stderr.decode("utf-8", "replace"))
        self.assertEqual(response["error"]["code"], "source_digest_mismatch")
        self.assertNotIn("edited", response)

        bad_base64 = mismatched.replace(
            base64.b64encode(self.source), b"not-base64!"
        )
        code, _stdout, response, _stderr = run_editor(bad_base64)
        self.assertEqual(code, 1)
        self.assertEqual(response["error"]["code"], "invalid_source")

        duplicate_key = (
            b'{"format":"modra-ifc-editor-request","version":1,"version":1,'
            b'"source":{"base64":"SVNPLTEwMzAzLTIxOwo="},"operations":[]}'
        )
        code, _stdout, response, _stderr = run_editor(duplicate_key)
        self.assertEqual(code, 1)
        self.assertEqual(response["error"]["code"], "invalid_request")

        non_finite = (
            b'{"format":"modra-ifc-editor-request","version":1,"source":{"base64":"'
            + base64.b64encode(self.source)
            + b'"},"operations":[{"kind":"setElementAttribute","globalId":"'
            + self.wall.GlobalId.encode("utf-8")
            + b'","attribute":"Name","value":NaN}]}'
        )
        code, _stdout, response, _stderr = run_editor(non_finite)
        self.assertEqual(code, 1)
        self.assertEqual(response["error"]["code"], "invalid_request")

        unknown_field = json.dumps(
            {
                "format": "modra-ifc-editor-request",
                "version": 1,
                "source": {"base64": base64.b64encode(self.source).decode("ascii")},
                "operations": [
                    {
                        "kind": "setElementAttribute",
                        "globalId": self.wall.GlobalId,
                        "attribute": "Name",
                        "value": "x",
                    }
                ],
                "path": "/tmp/escape.ifc",
            }
        ).encode("utf-8")
        code, _stdout, response, _stderr = run_editor(unknown_field)
        self.assertEqual(code, 1)
        self.assertEqual(response["error"]["code"], "invalid_request")

    def test_caps_and_path_arguments(self):
        operations = [
            {
                "kind": "setElementAttribute",
                "globalId": self.wall.GlobalId,
                "attribute": "Name",
                "value": "x",
            }
        ] * (ifc_editor.MAX_OPERATIONS + 1)
        _code, _stdout, response, _stderr = run_editor(request_bytes(self.source, operations))
        self.assertEqual(response["error"]["code"], "limit_exceeded")
        self.assertNotIn("edited", response)

        code, _stdout, response, _stderr = run_editor(
            request_bytes(self.source, operations[:1]),
            [str(FIXTURES / "valid-IFC4.ifc")],
        )
        self.assertEqual(code, 1)
        self.assertEqual(response["error"]["code"], "invalid_arguments")

        oversize_source = b"\0" * (ifc_editor.MAX_SOURCE_BYTES + 1)
        code, _stdout, response, _stderr = run_editor(
            request_bytes(oversize_source, operations[:1], include_sha=False)
        )
        self.assertEqual(code, 1)
        self.assertEqual(response["error"]["code"], "source_too_large")
        self.assertNotIn("edited", response)

        code, _stdout, response, _stderr = run_editor(
            b"x" * (ifc_editor.MAX_REQUEST_BYTES + 1)
        )
        self.assertEqual(code, 1)
        self.assertEqual(response["error"]["code"], "request_too_large")
        self.assertNotIn("edited", response)

    def test_parser_outcomes_propagate(self):
        code, _stdout, response, _stderr = run_editor(
            request_bytes(fixture_bytes("unsupported-IFC2X3.ifc"), [
                {
                    "kind": "setElementAttribute",
                    "globalId": "0" * 22,
                    "attribute": "Name",
                    "value": "x",
                }
            ])
        )
        self.assertEqual(code, 2)
        self.assertEqual(response["outcome"], "unsupported")
        self.assertEqual(response["error"]["code"], "unsupported_schema")

        code, _stdout, response, _stderr = run_editor(
            request_bytes(fixture_bytes("rejected-not-ifc.ifc"), [
                {
                    "kind": "setElementAttribute",
                    "globalId": "0" * 22,
                    "attribute": "Name",
                    "value": "x",
                }
            ])
        )
        self.assertEqual(code, 1)
        self.assertEqual(response["outcome"], "rejected")
        self.assertEqual(response["error"]["code"], "not_ifc")


class EditorCliTests(unittest.TestCase):
    def test_help_and_version_do_not_need_stdin(self):
        process = subprocess.run(
            [sys.executable, str(EDITOR), "--version"],
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(process.returncode, 0)
        payload = json.loads(process.stdout)
        self.assertEqual(payload["format"], "modra-ifc-editor")
        self.assertEqual(payload["version"], 1)
        self.assertEqual(payload["requestFormat"], "modra-ifc-editor-request")

        help_process = subprocess.run(
            [sys.executable, str(EDITOR), "--help"],
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(help_process.returncode, 0)
        self.assertIn("stdin", help_process.stdout.decode("utf-8"))

    def test_optional_ifcopenshell_missing_is_explicit(self):
        source = b"ISO-10303-21;\n"
        request = request_bytes(
            source,
            [
                {
                    "kind": "setElementAttribute",
                    "globalId": "0" * 22,
                    "attribute": "Name",
                    "value": "x",
                }
            ],
        )
        code = f"""
import io, json, sys
sys.modules["ifcopenshell"] = None
sys.path.insert(0, {str(HERE)!r})
import ifc_editor
class Stdin:
    def __init__(self, data):
        self.buffer = io.BytesIO(data)
sys.stdin = Stdin({request!r})
raise SystemExit(ifc_editor.main([]))
"""
        process = subprocess.run(
            [sys.executable, "-c", code],
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(process.returncode, 2, process.stderr.decode("utf-8", "replace"))
        payload = json.loads(process.stdout)
        self.assertEqual(payload["outcome"], "unsupported")
        self.assertEqual(payload["error"]["code"], "ifcopenshell_unavailable")


if __name__ == "__main__":
    unittest.main(verbosity=2)
