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

## Self-contained offline release (SDK 0.3.0)

Implemented the offline bundle described above, without changing the existing
registry-backed .mcpplug format. The SDK command is:

```sh
mcp-plugin pack-offline plugin-manifest.json /secure/signing-key.pem product.mcpoffline
npm run plugin -- install /absolute/product.mcpoffline http://127.0.0.1:9120
```

The CLI uses a complete locally built Docker image, runs tagless Docker save
for the selected platform, and signs the image archive SHA-256, byte length,
platform, portable OCI manifest digest and image config digest. The latter
two are distinct because containerd and classic image stores can expose
different immutable daemon IDs. The manifest field is runtime.offlineImage;
runtime.image is the portable OCI manifest digest, not a registry tag.
Docker 29 containerd image export/import was exercised; older image stores
must produce the same supported single-image OCI layout, otherwise packaging
or admission fails explicitly. The classic-store config-ID fallback is
implemented but not separately tested on a classic-store daemon.

Format: magic MCPBOX1 newline, four-byte big-endian JSON header length,
signed JSON envelope (max 256 KiB), then the tagless Docker OCI tar
(max 2 GiB; layers can already be compressed). This is not a ZIP archive
or a generic archive extraction format. The signed envelope authenticates
the archive hash and both identities. The SDK can be distributed as an
ordinary npm tarball and needs Docker and tar on the publisher machine.

Control Plane receives the file at POST /api/admin/plugin-packages/offline,
authenticates the administrator, streams it to a private staging directory,
and checks the signed header and immutable version before asking Runner
to import. Runner independently opens the UUID-named file, verifies the
trusted signature and archive hash, permits only a single tagless OCI image,
checks every referenced config/manifest/layer digest and declared architecture,
and streams the image into Docker load. It does not accept arbitrary paths,
shell commands, tags, multiple images or installer scripts. The registry
transaction happens only after a successful identity-checked image import;
SQLite contains only the small signed release envelope. A failed registration
after import can leave an unused verified image; it does not alter running
containers and does not automatically delete host images.

The managed Compose deployment sets MCP_CONTROL_OFFLINE_BUNDLE_DIR to
/var/lib/mcp-control/offline-staging in the shared control-data volume.
Control Plane and Runner must use the same private directory, owned by the
runtime UID, mode 0700. One simultaneous staged upload/import is allowed;
the server checks free space (bundle plus 64 MiB), limits upload idle time to
30 seconds and the overall request to 30 minutes. Configure reverse proxy
body size, buffering and timeout accordingly. Normal success/failure cleans
the temporary file; after an abrupt process/host crash, an administrator
may remove stale UUID.bundle files only after both services are stopped
and ownership verified. Keep image bytes and staging volume capacity under
operator supervision; the bound is on archive bytes, not uncompressed
image disk usage. Keep the original offline bundle for recovery; daemon
pruning of unused local images is not managed by this feature.

Upload in the existing administration form, configure secrets/resources,
then enable. Uploading a newer version imports its image without modifying
the running version. Activate via the existing signed upgrade workflow.
Duplicate exact bytes are idempotent; changed bytes for the same version
are rejected. Successful install does not bypass license, permission,
resource, or data compatibility checks at enable/upgrade.

Verification:

```sh
MCP_SMOKE_OFFLINE_BROWSER=1 node scripts/smoke-plugin-offline.mjs
```

The isolated scratch fixture builds a static Linux service, creates an
offline package, removes only its own test image, imports through a real
independent Runner with no usable Docker socket in the control plane,
makes a real MCP call, uploads a second complete bundle via Chromium,
upgrades and rolls back. It rejects an unauthorized/tampered bundle before
registration and image load. The unit test additionally covers signed
tagged/mismatched blobs and malformed headers. This is a generic native
plugin proof, not an OpenLayers/Cesium/Modra native migration acceptance.

## OpenLayers native plugin (0.2.0)

The original product.openlayers remote registration remains unchanged.
The independent native registration uses openlayers.mcp and a scoped-v1
container manifest. Build from the suite or exported product checkout:

```sh
docker build --target native -f products/openlayers-mcp/Dockerfile -t mcp-suite/openlayers:0.2.0 .
mcp-plugin pack-offline products/openlayers-mcp/plugin/plugin-manifest.json /secure/signing-key.pem openlayers.mcpoffline
```

Upload the bundle, configure a unique random 32-byte hex MCP_UPSTREAM_TOKEN,
optional compact default-layer JSON (the existing config string limit is
4096 characters), and enable the plugin. The Runner attaches /data and the
runtime uses /data/openlayers.sqlite. OPENLAYERS_NATIVE_PLUGIN is set by the
native image, not a user-switchable configuration. The default Docker target
retains legacy standalone deployment. Native mode rejects legacy control
credentials and state-path overrides.

Configure the platform's independent application domain and wildcard DNS /
reverse proxy with WebSocket support. Issue a platform plugin Key with
openlayers.mcp grant. Connect to /mcp/openlayers.mcp?sessionId=<external-id>.
The gateway forwards only short-lived HMAC proofs, not the original API Key.
Key IDs isolate Spaces, and hashed internal session IDs isolate map state.
Call show_map to obtain a one-time application entry and product Viewer
ticket; MCP Apps exposes an external link (not an iframe). The application
gateway consumes the entry, establishes a host-only session cookie and
signs protected upstream HTTP and WebSocket requests. The runtime verifies
the proof, ticket and Space association; revocation closes live sockets
through the gateway watchdog. A browser profile uses one active key per
plugin origin. Use distinct browser profiles for different keys.

The native store is fresh, not an in-place migration of historical Space data.
Existing legacy sharing, external Control adapters and legacy API Key mappings
remain available in the old deployment; native anonymous public work sharing,
legacy key/Space migration and shared Viewer SDK extraction require follow-up.
The native work dialog omits share creation while sharing is unavailable.
A revoked native Key's persisted data remains owned by that Key; there is
not yet a native Space transfer/rotation interface. Scoped-v1 uses a shared
instance secret rather than workload attestation. Cross-plugin service grants
are deliberately unsupported for this identity mode.

Acceptance: build the native image and run
`MCP_SMOKE_OPENLAYERS_IMAGE=<local-native-image> node scripts/smoke-plugin-openlayers-native.mjs`.
The fixture uses actual signed offline installation, independent Runner,
Chromium, map mutation, two keys, wrong-scope Viewer admission, persisted
work/revisions across stop/start, and revoked-key disconnect. It does not
modify the previous product service or migrate production data.

## Cesium native plugin (1.145.3)

The new registration is `cesium.mcp`; the existing `product.cesium`
remote registration and default Docker target remain untouched. The
`native` Docker target uses the product's existing Viewer HTTP listener
for both MCP and WebSocket, on port 9100. It does not create the separate
9200 listener, relay to another process, or fall back to another port.

```sh
docker build --target native -f products/cesium-mcp/Dockerfile -t mcp-suite/cesium:1.145.3 .
mcp-plugin pack-offline products/cesium-mcp/plugin/plugin-manifest.json /secure/signing-key.pem cesium.mcpoffline
```

Upload the signed offline bundle, configure a unique random 32-byte hex
MCP_UPSTREAM_TOKEN and optional default-layer JSON, then enable. Configure
the application's independent wildcard domain as for OpenLayers. A
platform plugin Key with cesium.mcp grant can use
`/mcp/cesium.mcp?sessionId=<external-id>`. The Runtime verifies the
same scoped-v1 identity, scopes session IDs to Key IDs and verifies both
the Viewer gateway proof and the product ticket on scoped HTTP and
WebSocket operations. Native application links are provided by showMap
and its MCP Apps resource. Open the returned external link before
browser-dependent commands; the link's creation does not imply readiness.
The native runtime rejects raw legacy credentials, legacy relay/command
endpoints and unscoped Viewer admission. Work restore returns a new
external selector while persisting its scene under the authenticated Space.

The volume contains the product's file-based session/asset/work stores.
Native mode does not configure legacy Redis or the legacy control adapter.
Historical Space and Key migrations, anonymous public work shares, embedded
MCP Apps parent messaging and cross-plugin service grants are not available
in native mode yet; old deployments retain their behavior. The map engine
(CesiumJS, Workers, Widgets, Assets) is included in the native image and
served same-origin. External tile, geocoding, terrain and business data
sources still need access to their configured services. Use browser-scoped
Ion/Tianditu tokens only, because the Viewer uses those tokens in browser
requests. The optional default-layer config currently has the existing
4096-character platform string limit.

Acceptance:
```sh
MCP_SMOKE_CESIUM_IMAGE=mcp-suite/cesium:1.145.3 node scripts/smoke-plugin-cesium-native.mjs
```

Uses a disposable signed release and control DB, an independent Runner,
a real Chromium Viewer, scoped MCP map mutation, wrong-Key rejection,
work restore, restart and Key revocation. Does not migrate existing
production data or validate customer DNS/reverse-proxy configuration.

## Modra native plugin (0.2.0)

Build the native target and pack the complete image:

```sh
docker build --target native -f products/modra/Dockerfile -t mcp-suite/modra:0.2.0 .
mcp-plugin pack-offline products/modra/plugin/plugin-manifest.json /secure/signing-key.pem modra.mcpoffline
```

Upload, configure a unique 32-byte hex MCP_UPSTREAM_TOKEN and optionally
MODRA_WORKERS, then enable. Native mode uses platform /data/projects and
/data/spaces/<Key ID>/projects; the default standalone image still uses
/app/data. A Key granted modra.mcp can use /mcp/modra.mcp and invoke
open_workbench to obtain the one-use application URL. The gateway signs
MCP and Viewer requests separately, and the runtime assigns storage
ownership only from the verified Key ID. The Viewer uses the gateway
session, not a second login or raw API key. Native application SSE
subscriptions are rechecked for revocation and instance changes.

The native build includes the Rust geometry kernel and Web workbench.
Anonymous share creation, external Control adapters and old Space/Key
migration remain unsupported in this mode; legacy deployments are unchanged.
Optional external CAD/IFC engines still need their own configured binaries.
The original native install creates a fresh volume and never mounts
legacy production data.

Acceptance:
```sh
MCP_SMOKE_MODRA_IMAGE=mcp-suite/modra:0.2.0 node scripts/smoke-plugin-modra-native.mjs
```

The fixture verifies actual signed offline upload, independent Runner,
project creation, cross-Key MCP and HTTP denial, Chromium workbench,
Rust GLB bytes, persistence after restart, and revocation of an active
application SSE stream without revoking another Key.

## Shared native Viewer identity contract

SDK 0.4.1 exports the same audience-aware verification and Viewer entry
helpers used by the three native products. They no longer construct
application exchange URLs or duplicate the plugin audience check locally.
A Viewer URL can be issued only from an unexpired request identity; product
tickets use URL fragments, and the product still owns data and session
authorization. This is shared identity plumbing, not a merged map/model
Viewer or a replacement for product-specific authorization.

## Offline saved-work migration

The native Runtime currently identifies a Space using the platform Key ID.
A legacy Space can have multiple enabled/disabled Keys; reusing legacy
credential hashes or silently merging Spaces would change authorization.
Migration therefore requires an explicit **one-to-one** mapping per product
from an authorized legacy Space UUID to a newly issued, active native plugin
Key UUID. No raw keys, hashes, control credentials or public share tokens
are exported. Multiple old Keys for one Space are reported, not automatically
reissued. The operator must confirm that the new Key is assigned to the
intended owner. Native shared-Space/multi-Key rotation is a separate contract.

The script stages selected saved data into a **new private directory**, not
a live data volume. Use independently verified, stopped product file
snapshots; for SQLite, create a standalone private snapshot with the existing
control-plane snapshot command and `scripts/openlayers-snapshot.mjs`.
Legacy and target registry snapshots may be the same file if both
registrations are present. The target native plugin must be registered
and have desired state disabled. The operator must separately verify the
actual container is stopped and the destination volume is fresh; the SQLite
desired state is not proof of either fact.

Example configuration (replace all illustrative paths and UUIDs):

```json
{
  "product": "modra",
  "sourceControl": "/backup/legacy-control.sqlite",
  "targetControl": "/backup/target-control.sqlite",
  "sourceData": "/backup/modra-data",
  "mappings": [
    {
      "sourceSpaceId": "11111111-1111-4111-8111-111111111111",
      "targetKeyId": "22222222-2222-4222-8222-222222222222"
    }
  ]
}
```

Use one configuration per product. For Modra, sourceData is the backed-up
data root containing spaces/<legacy UUID>/projects. For Cesium, it is the
file-based state root containing works/spaces/<legacy UUID>. For OpenLayers,
it is the standalone session SQLite snapshot file. The control source
requires a supported registry version 5–17; the target requires the native
plugin tables (8–17). Do not point at live SQLite files or Redis.

From the source checkout with dependencies installed:

```sh
npm run build:share-contracts
npm run build:control-client
npm run build:map-connection
node --import tsx scripts/native-plugin-migration.mts plan /backup/migration.json
node --import tsx scripts/native-plugin-migration.mts stage /backup/migration.json /backup/new-native-stage
node --import tsx scripts/native-plugin-migration.mts verify /backup/new-native-stage /backup/latest-migration.json
node --import tsx --test scripts/native-plugin-migration.test.mts
```

Plan reads registry metadata, checks product grants and lists omitted authorized
Spaces, selected work counts, legacy Key counts and active share-record counts
without printing secrets. The stage is the content-integrity gate:

- Modra: copy selected project directories, check the real repository's
  immutable v1 history, v2 branch and authority pointer, and referenced IFC
  source digests. The data tree is keyed by the destination Key UUID.
- OpenLayers: create the current product SQLite schema, insert selected
  immutable work/version records only, verify every snapshot digest and
  version lineage, and read using the destination Space. Live sessions,
  analysis workflows and review ledgers are not copied.
- Cesium: copy selected saved work versions and their embedded assets,
  change the metadata's Space and version reference, verify all snapshot
  and asset digests using the real WorkStore. Historical snapshot bytes
  remain identical. A new live session is created when the work is opened.

The limit is 200,000 staged files, 100 GiB file data and 100,000 versions;
individual JSON metadata is limited to 64 MiB. The script rejects symbolic
and hard links, unexpected business files, malformed histories, inconsistent
digests, source changes observed during copying, nonmatching/revoked
grants, duplicate mappings and existing output directories. An
INCOMPLETE marker makes any failed stage unusable; do not resume or overwrite
it. Each successful stage has a data/ tree and private migration-report.json
containing exact file SHA-256 and registration metadata. Verification checks
the file manifest against the data; the manifest is a local integrity
receipt, not a signature or proof against a malicious operator. Keep it
in a trusted private directory. When supplied a fresh configuration
(with fresh registry snapshots), verify also rechecks the mapping,
current authorization and the target registration owner/version/revision.

Only after a successful verify and a separately authorized cutover should
an operator import the staged data into a fresh stopped native volume
with correct ownership. Start the new plugin and verify the selected
works using each intended Key. Retain the original backups and old service;
if validation fails, stop the native service and keep using the unchanged
legacy service. This script performs no volume import, live cutover, Key
issuance/revocation, automatic rollback or production writes. Unsaved map
sessions, default/local-only Space data, Redis, default-layer catalogs,
anonymous shares, historical Key credentials and grants, and customer
permission changes remain outside this migration. Old hashed map session
IDs cannot be inverted to recover original external selectors; save
required scenes as named works before migration.
