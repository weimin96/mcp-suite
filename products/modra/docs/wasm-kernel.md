# Modra portable mesh kernel

The Rust library exposes `modra_kernel::portable::evaluate_mesh_json(&[u8]) -> Vec<u8>`. The native binary command `modra-kernel mesh-v1` reads the same request from stdin and writes the response to stdout. Both use the existing mesh generator and Boolean solver. The original native commands retain their input and output formats.

## JSON version 1

Send `{"version":1,"scene":{"objects":[...]}}`, using the native scene object's field names. Each object includes `id`, `name`, `kind`, `visible`, `color`, `position`, `rotation`, `scale`, and `params`. The transform fields are triples and rotations are in degrees. The required parameter fields are `width`, `depth`, `height`, `radius`, `topRadius`, `innerRadius`, and `segments`. Optional `bevel` defaults to zero. Boolean modifiers use `id`, `toolId`, `operation` and optional `enabled`.

Version 1 accepts boxes, spheres, cylinders, cones, tubes, and tori, with `subtract`, `union`, and `intersect` via the existing solver. Other geometry and native operations such as B-rep sampling and export are outside this API. Limits are 256 KiB of UTF-8 input, 16 objects, 3–128 segments, four modifiers per object, and one Boolean or beveled box object per request. The solver retains its 1,500,000-point sampling limit. Primitive parameters and transforms must be finite with magnitude at most 10,000 and nonzero scale on every axis. The response is capped at 16 MiB.

A success has shape `{"version":1,"mesh":{"parts":[],"triangles":0,"bounds":null}}`. Nonempty meshes use the existing mesh part structure with positions, normals, indices, IDs, and colors. Failures have shape `{"version":1,"error":{"code":"invalid_request","message":"…"}}`. Branch on `code`. Possible codes are `input_limit`, `invalid_json`, `invalid_request`, `unsupported_version`, `scene_limit`, `unsupported_geometry`, `evaluation_failed`, and `output_limit`. The native command returns a zero exit status for a JSON error envelope and uses a nonzero status for CLI or I/O failures.

## WASM exports

The `wasm32-unknown-unknown` library needs no host imports and exports `memory`. All ABI integers are unsigned 32-bit values. Each instance owns one input slot and one output slot.

1. `modra_alloc(len) -> ptr` allocates exactly `len` writable input bytes. Zero indicates an occupied slot or oversized input.
2. Write the request bytes into `memory[ptr..ptr+len]`. Call `modra_evaluate(ptr, len) -> out_ptr` with the exact allocation pair. Zero indicates a mismatched pair, absent input, or occupied output slot. JSON and modeling errors are returned in an output buffer.
3. Read `modra_output_len() -> out_len` and decode `memory[out_ptr..out_ptr+out_len]` as UTF-8 JSON. Reacquire the memory view after evaluation because WASM memory can grow. The output length is zero when no output is outstanding.
4. Call `modra_free(out_ptr, out_len)` and `modra_free(ptr, len)` as soon as the corresponding buffer is no longer needed. Each call returns 1 on release or 0 for an invalid pair. Never reuse a pair after release because addresses can be recycled.

The host must access only its live buffer ranges and must treat output as read-only. Rust owns both buffers and checks the pointer and length against those buffers before any operation. The exports contain no unsafe Rust or raw pointer dereferencing. WASM engine traps, including allocation failure, surface as transport exceptions.

`products/modra/scripts/modra-wasm.mjs` loads a URL, byte buffer, or compiled `WebAssembly.Module`. Its `evaluate(request)` and `evaluateJson(bytes)` methods return the response envelope and release both buffers. `products/modra/scripts/modra-wasm-worker.mjs` is a browser module worker. Send `{id, type: "init", module}` with a compiled module and wait for `{id, ready: true}`. Then send `{id, type: "evaluate", request}` and read `{id, response}`. Worker or transport errors use `{id, error}`.

## Build and parity check

Run from the repository root with a toolchain that has a matching `wasm32-unknown-unknown` standard library.

```sh
crate=products/modra/crates/modra-kernel
cargo test --locked --manifest-path "$crate/Cargo.toml"
cargo build --locked --release --manifest-path "$crate/Cargo.toml" --bin modra-kernel
cargo build --locked --release --manifest-path "$crate/Cargo.toml" --lib --target wasm32-unknown-unknown
node products/modra/scripts/verify-modra-wasm.mjs \
  "$crate/target/release/modra-kernel" \
  "$crate/target/wasm32-unknown-unknown/release/modra_kernel.wasm"
```

For a separately staged sysroot, set `RUSTC` to the matching compiler and set `CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS="--sysroot /path/to/sysroot"` for the WASM build command. The parity script executes the native binary and instantiates the compiled WASM. It checks topology and metadata exactly and uses an absolute tolerance of `2e-5 × max(1, abs(native))` for positions, normals, and bounds. It also checks structured failures and raw ABI buffer ownership.

## Optional Web workbench preview

The v1 Boolean dialog can show a temporary WASM mesh when the commands can be projected onto a complete portable scene. The Web client accepts a new tool plus `add_boolean`, or `add_boolean` with an existing standalone tool. The projection keeps every original object and modifier, including disabled ones, and appends only the new feature; it never mutates the project. It is skipped unless object IDs and feature IDs are unique, the target is visible and is not already a tool, the tool is a separate modifier-free object that no feature references, every object is a box, sphere, cylinder, cone, tube, or torus without profile/path/loft references, there are no B-rep shells, at most 16 objects are present, and no object has more than four modifiers. Referenced tools stay in the projected scene because the kernel hides them throughout, including tools of disabled features. The kernel still applies its input, value, and single-Boolean-object limits. Rust evaluates the mesh in a module Worker. The workbench labels the local result while it waits for its server preview. Project and history data still come from the server. The **应用变更** button becomes available after the server returns its own preview and mesh, and uses the existing server commit. A reload, revision or format change, or server failure discards the local result. Unsupported scenes and browsers without a usable WASM asset use the existing server preview.

### Native v2 workbench preview

`NativeInstancesWorkbench` shows the same temporary WASM mesh for three v2 edit commands on a safe subset: a primitive `geometry_update` whose patch contains only `params`, a primitive `scene_update` that does not touch a Boolean target or tool, and an `add_boolean` that uses an existing standalone tool. The planner consumes the server revision's already materialized `api.native.objects` world projection and its v2 document. It never applies group transforms, expands shared geometry or reconstructs feature ownership itself. A shared `geometry_update` changes every linked scene instance, keeps every unrelated scene object, and leaves the document, geometry definitions and input objects untouched. A Boolean projection retains every object and appends only the new feature; the kernel continues to hide tools.

A preview is skipped for the whole document when it contains profile/path/loft sources or B-rep shells, when the v2 document revision or project ID differs from the authoritative renderer snapshot, when scene/geometry membership is inconsistent, when any object is outside the six solid primitive kinds, when more than 16 objects or four modifiers per object are present, when more than one Boolean-bearing or beveled-box object would be evaluated, or when server or kernel bounds are violated. Non-parameter geometry edits (`sketch`, `path`, `sections`, NURBS, tower fields) are rejected rather than approximated. A stale response, refresh, unmount, project switch, server commit completion or failure clears the local mesh. The server command result still replaces the projection through the normal revision refresh; local bytes are never persisted, committed or exported.

The worker response is accepted only when every part ID belongs to a visible, non-tool object in the bounded request and triangle counts and index bounds are valid. Failure to load the optional artifact, abort, timeout or worker error simply leaves the server result as the only render source.


From the repository root, with Cargo and a matching WASM target available:

```sh
node products/modra/scripts/build-modra-web-wasm.mjs
MODRA_WEB_WASM_PREVIEW=1 npm run build -w @modra/web
```

The first command builds the same Rust library into a temporary Cargo target and publishes a generated artifact under the kernel's `target/web-preview/`. Vite checks a SHA-256 fingerprint of the kernel sources, Cargo manifest, lockfile, and WASM bytes before including the asset. If the fingerprint is missing or differs, rerun both commands. The opt-in flag also works with `npm run dev -w @modra/web`. Restart Vite after regenerating the artifact. The default Web build needs no WASM toolchain.

With the optional Web build, native kernel, server build and `agent-browser` available, run:

```sh
node products/modra/scripts/smoke-web-wasm-preview.mjs
```

The smoke script starts an isolated real server and delays the preview mesh response. It checks that the browser shows the local result before server confirmation, clears it on a failed response and a superseding reload, and persists the Boolean only after the user confirms the server preview.

The v2 planner has a repeatable TypeScript projection test. With the native release binary and the current Web WASM artifact present, the second command also compares the projected shared-geometry, scene-transform and Boolean scenes across the native CLI, the legacy native mesh command and the actual WASM bytes. It builds one scenario through the real server `normalizeProject`/`materializeSharedObjects` adapter, including a grouped shared definition, so the Web planner is checked against the same world objects that `api.native.objects` serves:

```sh
node --import tsx --test products/modra/apps/web/src/nativeV2PreviewPlan.test.ts
cargo build --locked --release --manifest-path products/modra/crates/modra-kernel/Cargo.toml --bin modra-kernel
node --import tsx products/modra/scripts/verify-native-v2-preview.mts
```

`verify-native-v2-preview.mts` refuses a missing or stale Web artifact instead of silently building another one. It uses the same `2e-5 × max(1, abs(native))` coordinate tolerance as `verify-modra-wasm.mjs`, checks exact topology and metadata, asserts that hidden Boolean tools and every shared instance stay in the projected scene, and confirms that a source-linked scene produces no preview.
