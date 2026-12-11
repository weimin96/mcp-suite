import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { loadModraWasm } from "./modra-wasm.mjs";

const [nativePath, wasmPath] = process.argv.slice(2);
if (!nativePath || !wasmPath) {
  throw new Error("Usage: node products/modra/scripts/verify-modra-wasm.mjs NATIVE_BINARY WASM_BINARY");
}
const module = await WebAssembly.compile(await readFile(wasmPath));
const wasm = await loadModraWasm(module);
const encode = (value) => Buffer.from(JSON.stringify(value));
const req = (...objects) => ({ version: 1, scene: { objects } });

const primitive = (kind, overrides = {}) => ({
  id: kind,
  name: kind,
  kind,
  params: { width: 9, depth: 7, height: 6, radius: 2, topRadius: 1, innerRadius: 0.7, segments: 24 },
  position: [0, 0, 0],
  rotation: [0, 0, 0],
  scale: [1, 1, 1],
  color: "#2468ac",
  visible: true,
  ...overrides,
});

function native(command, input) {
  const result = spawnSync(nativePath, [command], { input, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function compareMesh(actual, expected, label) {
  assert.equal(actual.triangles, expected.triangles, label);
  assert.equal(actual.parts.length, expected.parts.length, label);
  function compareFloats(a, b, field) {
    assert.equal(a.length, b.length, field);
    for (let i = 0; i < a.length; i++) {
      const tolerance = 2e-5 * Math.max(1, Math.abs(b[i]));
      if (!Number.isFinite(a[i]) || !Number.isFinite(b[i]) || Math.abs(a[i] - b[i]) > tolerance) {
        assert.fail(`${field}[${i}]: ${a[i]} vs ${b[i]}, tolerance ${tolerance}`);
      }
    }
  }
  if (expected.bounds) {
    compareFloats(actual.bounds.min, expected.bounds.min, `${label} min bounds`);
    compareFloats(actual.bounds.max, expected.bounds.max, `${label} max bounds`);
  } else {
    assert.equal(actual.bounds, null, label);
  }
  for (const [i, part] of actual.parts.entries()) {
    const { positions, normals, ...exact } = part;
    const { positions: expectedPositions, normals: expectedNormals, ...expectedExact } = expected.parts[i];
    assert.deepEqual(exact, expectedExact, `${label} part ${i} metadata and topology`);
    compareFloats(positions, expectedPositions, `${label} part ${i} positions`);
    compareFloats(normals, expectedNormals, `${label} part ${i} normals`);
  }
}

const target = primitive("box", { modifiers: [{ id: "cut", toolId: "sphere", operation: "subtract" }] });
const cutter = primitive("sphere", { position: [0.37, 0.62, -0.53], scale: [0.9, 0.8, 1.15] });
const fixtures = [
  ["solid primitives", req(...["box", "sphere", "cylinder", "cone", "tube", "torus"].map((kind) => primitive(kind))), 6, 1],
  ["rotated, translated, nonuniformly scaled cone", req(primitive("cone", {
    position: [12.5, -3.2, 8.1], rotation: [23, -37, 61], scale: [1.7, 0.55, 2.4],
  })), 1, 1],
  ["sampled Boolean subtraction", req(target, cutter), 1, 12],
  ["empty scene", req(), 0, 0],
];

for (const [name, request, partCount, minimumTriangles] of fixtures) {
  const expected = native("mesh-v1", encode(request));
  const actual = wasm.evaluate(request);
  assert.equal(expected.version, 1, name);
  assert.equal(actual.version, 1, name);
  assert.equal(expected.mesh.parts.length, partCount, name);
  assert.ok(expected.mesh.triangles >= minimumTriangles, name);
  compareMesh(expected.mesh, native("mesh", encode(request.scene)), `${name} legacy native`);
  compareMesh(actual.mesh, expected.mesh, name);
  console.log(`PASS ${name} (${actual.mesh.triangles} triangles)`);
}

for (const [name, input, code] of [
  ["malformed JSON", Buffer.from("{"), "invalid_json"],
  ["invalid UTF-8", Buffer.from([0x22, 0xff, 0x22]), "invalid_json"],
  ["unknown version", encode({ ...req(), version: 2 }), "unsupported_version"],
  ["invalid segments", encode(req(primitive("box", { params: { ...target.params, segments: 0 } }))), "invalid_request"],
  ["wide Boolean grid", encode(req(
    {
      ...target,
      params: { ...target.params, width: 10000, depth: 0.001 },
      modifiers: [{ id: "union", toolId: "sphere", operation: "union" }],
    },
    { ...cutter, scale: [10000, 10000, 10000], params: { ...cutter.params, radius: 10000 } },
  )), "evaluation_failed"],
  ["missing Boolean tool", encode(req(target)), "evaluation_failed"],
  ["unsupported geometry", encode(req(primitive("loft"))), "unsupported_geometry"],
  ["too many objects", encode(req(...Array.from({ length: 17 }, (_, i) =>
    primitive("box", { id: String(i) })))), "scene_limit"],
  ["oversized mesh", encode(req(...Array.from({ length: 16 }, (_, i) =>
    primitive("torus", { id: String(i), params: { ...target.params, segments: 128 } })))), "output_limit"],
  ["oversized request", Buffer.alloc(256 * 1024 + 1, 0x20), "input_limit"],
]) {
  const expected = native("mesh-v1", input);
  assert.equal(expected.version, 1, name);
  assert.equal(expected.error.code, code, name);
  assert.equal(typeof expected.error.message, "string", name);
  assert.deepEqual(wasm.evaluateJson(input), expected, name);
  console.log(`PASS ${name} (${code})`);
}

// Exercise the raw ABI separately from the wrapper's allocation lifecycle.
const { exports: abi } = await WebAssembly.instantiate(module, {});
assert.equal(abi.modra_alloc(256 * 1024 + 1), 0);
const input = abi.modra_alloc(0);
assert.notEqual(input, 0);
assert.equal(abi.modra_alloc(1), 0);
assert.equal(abi.modra_evaluate(input, 1), 0);
assert.equal(abi.modra_free(input, 1), 0);
const output = abi.modra_evaluate(input, 0);
assert.notEqual(output, 0);
assert.equal(abi.modra_evaluate(input, 0), 0);
assert.equal(abi.modra_free(output, abi.modra_output_len()), 1);
assert.equal(abi.modra_output_len(), 0);
assert.equal(abi.modra_free(input, 0), 1);
assert.equal(abi.modra_free(input, 0), 0);
assert.equal(abi.modra_evaluate(input, 0), 0);
console.log("PASS raw WASM buffer lifecycle");
