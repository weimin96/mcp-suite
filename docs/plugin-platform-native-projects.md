# Native plugin projects and release architecture

## Boundaries

MCP Suite is the control plane, Runner, platform authentication, resources and
release registry. Plugin projects own their product domain, UI, tests,
persistence and container recipe. They do not import the control-plane
implementation. The platform's public contract and SDK are versioned, while
map connection, shared viewer UI and product-domain libraries remain optional
packages rather than being forced into the core SDK.

The three existing products are remote compatibility registrations with
product-specific authorization, Viewer Tickets and persisted state. This
migration does not silently reclassify them as native containers or replace
their API keys. Do not delete the old repository directories until native
lifecycle and data migration have passed acceptance for each product.

## Independent source checkout

```sh
node scripts/export-plugin-project.mjs cesium /absolute/new/cesium-project
node scripts/export-plugin-project.mjs openlayers /absolute/new/openlayers-project
node scripts/export-plugin-project.mjs modra /absolute/new/modra-project
```

Export only tracked source from the selected product and its shared build
inputs. The destination must not exist. Existing data, .env, private keys,
node_modules, Git metadata and sibling product sources are not copied.
The export preserves relative build paths and the authoritative dependency
lock; the root workspace list and dev/build/test/typecheck commands are scoped
to the chosen product. This is a transitional source checkout for developers,
not a commercial customer delivery. Shared packages are snapshots from the
suite, not independent forks: publish their dependency closure as versioned
packages and migrate consumers before physically splitting repositories.
After extraction each repository owns its own lockfile. Modra's real share
integration tests require a separate built control-plane executable through
`MCP_SUITE_CONTROL_FIXTURE=/absolute/control-plane/dist/main.js`; this avoids
copying platform source into the product or silently skipping integration tests.

## Release formats

SDK 0.2.0 exposes the same compiled Manifest validator used by the platform,
typed resource configuration and a standalone mcp-plugin validate/pack CLI.
The CLI creates a deterministic manifest-only signed package with a pinned
OCI image digest. It does not include source, credentials or business data.

```sh
npx --no-install mcp-plugin pack plugin-manifest.json /secure/key.pem product.mcpplug
npm run plugin -- install product.mcpplug http://127.0.0.1:8080
npm run plugin -- publish product.mcpplug /absolute/new-registry
```

Use the actual platform address and securely injected administrator credential
for installation. Configure the signing public key as trusted on the platform.
Upload .mcpplug or the legacy JSON envelope in the administration console.
The compressed package is a gzip-encoded existing signed envelope. The
platform bounds compressed and decompressed size and reuses its canonical
manifest, signature, immutability and upgrade checks. Import registers a new
plugin disabled; configuration and explicit enable follow. For an existing
plugin import a new version, then use the existing upgrade/rollback workflow.
Private catalog publication normalizes compressed input to the existing JSON
registry representation.

The current package is registry-backed, not a self-contained image bundle.
A future offline package should contain a signed descriptor and a separate
OCI archive with digest/size/architecture constraints, staged and streamed
rather than stored in SQLite. Runner alone may import validated images; no
arbitrary installation scripts, source extraction or Docker socket access
from plugins. Installation, upgrade and failed recovery must remain fenced
to the registration and resource ownership. Do not expand the manifest
envelope's size limit to accommodate image bytes.

## Migration order

1. Release the generic SDK and packaging/compatibility contract. Version
   shared viewer and control-client dependencies separately.
2. Adapt each product to a single native service entry (MCP, Viewer, health),
   with platform-owned configuration, storage and explicit service identity.
   Preserve the old product's Space/key/Viewer authorization until a tested
   identity bridge exists. Cesium's existing two ports and stateless MCP
   protocol require an explicit adapter; OpenLayers session selectors and
   Modra's Rust kernel/data path must remain functional.
3. Use signed digest-pinned images and test install, enable, tool invocation,
   real Viewer, restart, update, rollback, backups and ownership isolation.
   Transfer existing data only with a verified snapshot and rollback plan.
4. Implement the offline image bundle and customer deployment acceptance.
   Physically extract repositories after the public contracts and per-product
   build/release gates pass; keep platform source independent.

First-stage evidence: the exported source trees for Cesium, OpenLayers and
Modra built and typechecked without sibling product source. Signed compressed
uploads and legacy envelope imports were exercised against a disposable
control plane. The browser smoke covers real signed package upload and
registration. These do not establish native lifecycle migration or image
import from an offline bundle.
