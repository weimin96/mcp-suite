from __future__ import annotations

import json
import math
import re
import subprocess
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
PARSER = HERE / "ifc_parser.py"
FIXTURES = HERE / "fixtures"
sys.path.insert(0, str(HERE))

import ifc_parser  # noqa: E402

try:
    import ifcopenshell  # noqa: E402
except Exception:  # pragma: no cover - the test suite is optional like the CLI
    ifcopenshell = None


def run_parser(data: bytes, args: list[str] | None = None) -> tuple[int, bytes, dict | None, bytes]:
    process = subprocess.run(
        [sys.executable, str(PARSER), *(args or [])],
        input=data,
        capture_output=True,
        timeout=120,
        check=False,
    )
    payload = json.loads(process.stdout) if process.stdout.strip() else None
    return process.returncode, process.stdout, payload, process.stderr


def fixture_bytes(name: str) -> bytes:
    return (FIXTURES / name).read_bytes()


def by_id(nodes: list[dict], key: str = "globalId") -> dict[str, dict]:
    return {node[key]: node for node in nodes}


@unittest.skipUnless(ifcopenshell is not None, "requires an isolated Python with IfcOpenShell")
class ParsedFixtureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = ifcopenshell.open(str(FIXTURES / "valid-IFC4.ifc"))
        cls.project = cls.model.by_type("IfcProject")[0]
        cls.site = cls.model.by_type("IfcSite")[0]
        cls.building = cls.model.by_type("IfcBuilding")[0]
        cls.storey = cls.model.by_type("IfcBuildingStorey")[0]
        cls.wall = cls.model.by_type("IfcWall")[0]
        cls.slab = cls.model.by_type("IfcSlab")[0]

    def parse_valid(self) -> dict:
        code, _stdout, payload, stderr = run_parser(fixture_bytes("valid-IFC4.ifc"))
        self.assertEqual(code, 0, stderr.decode("utf-8", "replace"))
        self.assertIsNotNone(payload)
        return payload

    def test_versioned_output_and_source_metadata(self):
        payload = self.parse_valid()
        self.assertEqual(payload["format"], "modra-ifc-parser")
        self.assertEqual(payload["version"], 1)
        self.assertIs(payload["ok"], True)
        self.assertEqual(payload["outcome"], "parsed")
        self.assertEqual(payload["source"]["schema"], "IFC4")
        self.assertEqual(payload["output"]["upAxis"], "Y")
        self.assertEqual(payload["output"]["lengthUnit"], "mm")
        self.assertEqual(payload["output"]["coordinateSystem"], "Y_UP_MM")
        self.assertEqual(payload["project"]["globalId"], self.project.GlobalId)
        self.assertEqual(payload["project"]["ifcClass"], "IfcProject")
        self.assertEqual(payload["project"]["lengthUnit"]["prefix"], "MILLI")
        self.assertAlmostEqual(payload["project"]["lengthUnit"]["scaleToMm"], 1.0)

    def test_spatial_hierarchy_preserves_source_ids_and_classes(self):
        payload = self.parse_valid()
        spatial = payload["spatial"]
        self.assertEqual(spatial["rootGlobalId"], self.project.GlobalId)
        nodes = by_id(spatial["nodes"])
        self.assertEqual(
            [node["globalId"] for node in spatial["nodes"]],
            [self.project.GlobalId, self.site.GlobalId, self.building.GlobalId, self.storey.GlobalId],
        )
        self.assertEqual(nodes[self.project.GlobalId]["ifcClass"], "IfcProject")
        self.assertEqual(nodes[self.site.GlobalId]["ifcClass"], "IfcSite")
        self.assertEqual(nodes[self.building.GlobalId]["ifcClass"], "IfcBuilding")
        self.assertEqual(nodes[self.storey.GlobalId]["ifcClass"], "IfcBuildingStorey")
        self.assertEqual(nodes[self.site.GlobalId]["parentGlobalId"], self.project.GlobalId)
        self.assertEqual(nodes[self.building.GlobalId]["parentGlobalId"], self.site.GlobalId)
        self.assertEqual(nodes[self.storey.GlobalId]["parentGlobalId"], self.building.GlobalId)
        self.assertEqual(
            set(nodes[self.storey.GlobalId]["elements"]),
            {self.wall.GlobalId, self.slab.GlobalId},
        )

    def test_elements_keep_actual_class_global_id_properties_and_container(self):
        payload = self.parse_valid()
        elements = by_id(payload["elements"])
        self.assertEqual(set(elements), {self.wall.GlobalId, self.slab.GlobalId})
        wall = elements[self.wall.GlobalId]
        slab = elements[self.slab.GlobalId]
        self.assertEqual(wall["ifcClass"], "IfcWall")
        self.assertEqual(slab["ifcClass"], "IfcSlab")
        self.assertEqual(wall["name"], "Fixture wall")
        self.assertEqual(slab["name"], "Fixture slab")
        for element in (wall, slab):
            self.assertEqual(element["containerGlobalId"], self.storey.GlobalId)
            self.assertEqual(
                element["spatialPath"],
                [self.project.GlobalId, self.site.GlobalId, self.building.GlobalId, self.storey.GlobalId],
            )

        wall_properties = {
            prop["name"]: prop
            for pset in wall["propertySets"]
            for prop in pset["properties"]
        }
        self.assertEqual(wall["propertySets"][0]["name"], "Pset_WallCommon")
        self.assertEqual(wall_properties["IsExternal"]["value"], True)
        self.assertEqual(wall_properties["IsExternal"]["valueType"], "IfcBoolean")
        self.assertEqual(wall_properties["FireRating"]["value"], "2h")
        self.assertEqual(wall_properties["Reference"]["value"], "W-1")
        self.assertEqual(wall_properties["ThermalTransmittance"]["value"], 0.24)

    def test_tessellation_is_y_up_millimetres_and_structurally_valid(self):
        payload = self.parse_valid()
        elements = by_id(payload["elements"])
        wall = elements[self.wall.GlobalId]["tessellation"]
        slab = elements[self.slab.GlobalId]["tessellation"]

        self.assertEqual(wall["bounds"], {"min": [0.0, 0.0, -200.0], "max": [4000.0, 2500.0, 0.0]})
        self.assertEqual(
            slab["bounds"],
            {"min": [-1000.0, 3000.0, -4000.0], "max": [5000.0, 3200.0, 1000.0]},
        )
        for tessellation in (wall, slab):
            self.assertEqual(len(tessellation["positions"]), tessellation["vertices"] * 3)
            self.assertEqual(len(tessellation["normals"]), tessellation["vertices"] * 3)
            self.assertEqual(len(tessellation["indices"]), tessellation["triangles"] * 3)
            self.assertGreater(tessellation["triangles"], 0)
            self.assertRegex(tessellation["color"], re.compile(r"^#[0-9a-f]{6}$"))
            self.assertGreaterEqual(min(tessellation["indices"]), 0)
            self.assertLess(max(tessellation["indices"]), tessellation["vertices"])
            for index in range(tessellation["vertices"]):
                x, y, z = tessellation["normals"][index * 3 : index * 3 + 3]
                self.assertAlmostEqual(math.sqrt(x * x + y * y + z * z), 1.0, places=6)

    def test_output_is_deterministic(self):
        first = run_parser(fixture_bytes("valid-IFC4.ifc"))
        second = run_parser(fixture_bytes("valid-IFC4.ifc"))
        self.assertEqual(first[0], 0, first[3].decode("utf-8", "replace"))
        self.assertEqual(first[1], second[1])


class OutcomeTests(unittest.TestCase):
    def test_ifc2x3_is_an_explicit_unsupported_outcome(self):
        code, _stdout, payload, _stderr = run_parser(fixture_bytes("unsupported-IFC2X3.ifc"))
        self.assertEqual(code, 2)
        self.assertIs(payload["ok"], False)
        self.assertEqual(payload["outcome"], "unsupported")
        self.assertEqual(payload["error"]["code"], "unsupported_schema")
        self.assertEqual(payload["error"]["details"]["schema"], "IFC2X3")

    def test_missing_element_geometry_is_not_silently_dropped(self):
        code, _stdout, payload, _stderr = run_parser(fixture_bytes("unsupported-no-geometry.ifc"))
        self.assertEqual(code, 2)
        self.assertEqual(payload["outcome"], "unsupported")
        self.assertEqual(payload["error"]["code"], "unsupported_geometry")
        [element] = payload["error"]["details"]["elements"]
        self.assertEqual(element["ifcClass"], "IfcBeam")
        self.assertEqual(element["reason"], "no_representation")

    def test_non_step_input_is_rejected(self):
        code, _stdout, payload, _stderr = run_parser(fixture_bytes("rejected-not-ifc.ifc"))
        self.assertEqual(code, 1)
        self.assertEqual(payload["outcome"], "rejected")
        self.assertEqual(payload["error"]["code"], "not_ifc")

    def test_empty_and_oversize_input_are_bounded(self):
        code, _stdout, payload, _stderr = run_parser(b"")
        self.assertEqual(code, 1)
        self.assertEqual(payload["error"]["code"], "empty_input")

        code, _stdout, payload, _stderr = run_parser(b"x" * (ifc_parser.MAX_INPUT_BYTES + 1))
        self.assertEqual(code, 1)
        self.assertEqual(payload["outcome"], "rejected")
        self.assertEqual(payload["error"]["code"], "input_too_large")

    def test_path_arguments_are_not_accepted_or_read(self):
        code, _stdout, payload, _stderr = run_parser(
            fixture_bytes("valid-IFC4.ifc"), [str(FIXTURES / "valid-IFC4.ifc")]
        )
        self.assertEqual(code, 1)
        self.assertEqual(payload["outcome"], "rejected")
        self.assertEqual(payload["error"]["code"], "invalid_arguments")

    def test_optional_ifcopenshell_missing_is_explicit(self):
        source = PARSER.read_text(encoding="utf-8")
        code = r"""
import io, sys, types
sys.modules["ifcopenshell"] = None
namespace = {"__name__": "ifc_parser_test"}
exec(compile(SOURCE, "ifc_parser.py", "exec"), namespace)
class Stdin:
    def __init__(self, data):
        self.buffer = io.BytesIO(data)
sys.stdin = Stdin(b"ISO-10303-21;\n")
raise SystemExit(namespace["main"]([]))
""".replace("SOURCE", repr(source))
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

    def test_help_and_version_do_not_need_stdin(self):
        version = subprocess.run(
            [sys.executable, str(PARSER), "--version"],
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(version.returncode, 0)
        payload = json.loads(version.stdout)
        self.assertEqual(payload["format"], "modra-ifc-parser")
        self.assertEqual(payload["version"], 1)

        help_process = subprocess.run(
            [sys.executable, str(PARSER), "--help"],
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(help_process.returncode, 0)
        self.assertIn("stdin", help_process.stdout.decode("utf-8"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
