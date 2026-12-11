# Modra CAD Kernel

This crate provides Modra-owned types and operations around an exact B-rep kernel. The
crate keeps the native OCCT API private. Callers receive Modra IDs, topology lineage,
measurements, plain triangle buffers and STEP bytes.

## Current scope

- Exact box, cylinder, cone, sphere and torus construction.
- Exact Boolean union, subtraction and intersection.
- Per-edge constant-radius fillet and equal-distance chamfer.
- Face/edge/vertex inspection with feature-scoped topology IDs.
- Topology history propagation for Boolean and blend operations.
- Exact measurements, bounded linear/angular tessellation and STEP import/export.

This is an opt-in Rust library. Modra project evaluation, the Web workbench and MCP
continue to use the existing Rust mesh kernel, which is the kernel included in the
default product and container builds.

## Build and test

Run from the MCP Suite root. In addition to the repository's Node.js/npm toolchain,
you need Rust/Cargo, Bash, CMake 3.21+, a C++17 toolchain, Make or another CMake build
backend, `curl`, `tar` and either `sha256sum` or `shasum`.

```bash
npm run build:cad-kernel:modra
npm run test:cad-kernel:modra
```

Both commands use the checked-in Cargo lockfile and the release profile. The first
run downloads the official OCCT `V8_0_2` archive, verifies its SHA-256 and builds the
native module from source. These commands ignore the Rust bridge's `OCCT_CAPI_LIB_DIR`
prebuilt module setting. The contract tests check the loaded OCCT version.

- `MODRA_CACHE_DIR` overrides the download and extracted source cache. Its default
  is `$XDG_CACHE_HOME/modra`, or `$HOME/.cache/modra` when `XDG_CACHE_HOME` is unset.
- `CARGO_TARGET_DIR` overrides the build output directory. By default, the CAD crate
  uses its own `target/occt-8.0.2/` directory. When overriding it, use a directory
  dedicated to this OCCT version and keep it the same for build and test to reuse
  the native compilation.
- `OCCT_SOURCE_DIR` points to an already extracted OCCT 8.0.2 source tree. The
  script checks the version of a supplied tree. Archive checksum verification
  applies to the downloaded archive.
- `OCCT_BUILD_JOBS` limits native parallelism. The initial native build can take
  several minutes.

## Threading boundary

Create one `CadSession` per geometry worker. The session owns live OCCT shape handles
and keeps them on its worker thread. Transfer `CadMesh`, reports and STEP bytes
between workers.

## Third-party components

- Rust bridge: `bherbruck/occt-rs`, pinned at commit
  `12630eea69d569409229556ab95efba048f29bdf`, MIT OR Apache-2.0.
- Geometry engine: Open CASCADE Technology `V8_0_2`, LGPL-2.1-only WITH
  OCCT-exception-1.0.
- OCCT source archive SHA-256:
  `4b3ecaa559cd4f772a8a763668ca692bf79a36b05c41e8871139eb8d4625de9c`.

The bridge loads OCCT through a separate replaceable native module. Preserve the license
files in `licenses/`, the exact OCCT source and build inputs, and the notice returned by
`CadSession::kernel_info()` when packaging or distributing the native module.
