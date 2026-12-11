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
