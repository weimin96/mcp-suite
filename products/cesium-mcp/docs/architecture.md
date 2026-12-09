# Cesium MCP architecture migration

Baseline: 497f2836, 1.139.19. Keep the three existing packages and all public tool names, schemas, transports, asset URLs and session IDs. No new infrastructure is required.

## Ownership and target

- Contracts: one tool registry, typed command/result and browser event envelopes.
- Runtime: one command entry point for MCP and HTTP; session aggregate owns durable scene intent, layers, assets, selections and interactions. Connection presence, outstanding requests and observed rendering are ephemeral, not durable intent.
- Browser gateway: explicit connection generation and connecting/restoring/ready/disconnected states; correlate request/response with generation; no dispatch before restore completes except recovery commands.
- Bridge: owns Cesium objects, resource replacement and disposal; reports execution results, not independent durable state.
- Viewer: normal typed modules, user actions pass through the same command/event boundary; shell only supplies configuration.
- Storage: single runtime writer, one queue for file and Redis snapshots. Redis does not currently provide distributed session ownership; deployment remains one replica with Recreate. Scaling requires fencing and conditional writes, not merely increasing replicas.

## Stage 2: browser readiness (implemented)

Each connected socket has a separate restoring/ready/failed phase. Recovery is allowed while restoring; other synchronous MCP commands wait for the restoration ACK, timeout, or rejection. The readiness gate is keyed to the exact socket object, so replacing a Viewer invalidates pending commands for its old connection rather than dispatching to the replacement. Fire-and-forget HTTP pushes fail as not sent while restoring. The HTTP status endpoint retains `sessions` and adds a `readiness` map. Viewer restoration failures are logged and commands fail until a successful reconnect. Connection presence alone is not proof of restoration success.

## Stage 3: browser observation reconciliation (implemented)

`getMapContext` readbacks must not delete persistent layer intent merely because the WebGL renderer has not yet loaded a layer. The map session now merges newly observed unmanaged layers while retaining server-owned layer descriptors and their visibility/style. Both camera and layer readbacks carry the pre-query revision so results arriving after a committed browser event/AI mutation cannot overwrite newer state. Browser style events also update the layer color summary directly, instead of depending on an eventual readback. This retains existing direct Viewer layers without allowing empty or delayed `listLayers` responses to remove recorded layer intent. Unknown layers still require a complete browser event protocol for fully authoritative lifecycle tracking.

## Stage 4: atomic visualization registration (implemented)

Restorable visualizations are registered as a single map-session mutation: the associated recoverable asset summary and layer descriptor either both appear at one revision or neither appears. Asset bytes created before a failed registration are deleted. Any failure after successful browser rendering now propagates as an MCP execution error and is counted as failure, rather than a logged warning followed by a success response. The error explicitly describes the potential partially rendered layer. Browser disposal/replacement and asset garbage collection remain separate lifecycle work.

## Stage 5a: Cesium resource registration (implemented)

Business imagery and CZML/KML data sources now install their replacement into the Cesium collection before removing the previous layer. Attachment failures and cancellation remove the candidate; the prior layer and managed descriptor remain intact. The data source collection's asynchronous `add()` result is awaited, with cleanup on late completion after cancellation. The managed-layer capacity is rechecked before replacement to protect against concurrent loads. Existing basemap ownership remains independent from business imagery. Other asset types (3D Tiles, GeoJSON and renderer-only thematic layers) require separate lifecycle audits and migration.

## Stage 5b: browser command dispatch consolidation (implemented)

A dedicated `BrowserCommandGateway` now owns browser socket registrations, request IDs, pending RPC calls, response correlation, per-socket restore readiness, replacement/disconnection rejection and fire-and-forget dispatch. `runtime/index.ts` retains transport adaptation, map-session mutations and restore triggers rather than duplicating low-level socket request bookkeeping. The gateway is still created once by the current process-level Runtime; full instance-scoped `RuntimeApp` construction and removing all module globals remain necessary before claiming multi-instance isolation. The preserved public contracts are verified with real HTTP/WebSocket integration tests.

## Stage 5c: persistent event idempotency (implemented)

MapSession is now the unique authority for the accepted browser-event ID window (256 IDs), persisted in an optional `appliedEventIds` field. Browser ACK duplicate handling and the mutation path both consult this state; the separate in-memory BrowserEventLedger has been removed. On restoring old snapshots, recent event records seed the window without forcing an eager rewrite. Duplicate events after process restart do not advance revision or replay side effects while their ID remains in the bounded window. The deduplication list is intentionally withheld from `getMapContext` to avoid wasting agent tokens. This is bounded idempotency, not global exactly-once delivery.

## Real Cesium resource acceptance (validated)

The imagery lifecycle tests now include a no-WebGL acceptance path using the actual installed Cesium `ImageryLayerCollection`, `UrlTemplateImageryProvider`, and `ImageryLayer` objects rather than only mocked collections. It verifies initial basemap disposal, preservation of business imagery after basemap changes, same-ID replacement, and subsequent removal with actual `isDestroyed()`/`contains()` semantics. Real browser WebGL rendering, tile-network errors and other renderer types remain outside this test.

## Stage 5d: instance-scoped Runtime session services (implemented)

`createRuntimeSessionServices({ env, onSessionDeleteError })` now explicitly constructs the MapSession aggregate, asset storage (memory/file/Redis), persistence adapter, per-instance viewer session credentials, deletion hooks, and hydration/flush/close lifecycle. Runtime bootstrap still creates **one** service instance for its existing process entrypoint, so external MCP/HTTP behavior is preserved. The factory is independently instantiable and has tests for cross-instance session and asset isolation, independent quotas and credential secrets, cleanup failure hooks, and lifecycle calls. `runtime/index.ts` no longer constructs any of those storage singletons directly. The browser gateway, transports, tool registry, and network policy still depend on process-level state: this is not yet a fully multi-instance Runtime and Redis still requires one writer.

## Stage 5e: Runtime lifecycle ownership (implemented)

`RuntimeLifecycle` now owns its periodic stale-session cleanup timer, signal subscriptions, shutdown idempotency, storage flush and signal completion callbacks. `index.ts` delegates to this instance rather than maintaining three process-level flags and global timer functions. Cleanup errors do not terminate the timer, while shutdown failures propagate to the host for nonzero process exit. Tests inject an independent signal emitter and use controlled timers to verify repeated startup, SIGTERM/SIGINT, cleanup errors, and a failed flush. Together with Stage 5d this permits isolated state and lifecycle construction, but the HTTP transport and tool registry have not yet been made multi-instance safe.

## Stage 6a: one-time file-to-Redis fallback migration (implemented)

When Redis is configured alongside `CESIUM_STATE_DIR`, the previous disk session snapshots are imported only until a `.redis-session-migration-v1` marker is durably placed in that directory. This marker is written by atomic rename **after** the Redis hydration/migration promise and its remote snapshot flush succeed. A later Redis TTL expiry or explicit delete must therefore not resurrect the old file snapshot on restart. The deployment mounts the state directory on a PVC; deployments without persistent storage for this marker cannot rely on the guarantee across pod replacement. The original disk snapshots remain unchanged for manual rollback; recovering from them intentionally requires an operator to remove the marker. Marker write errors fail startup rather than quietly accepting an unsafe migration state. Tests cover first import, simulated remote expiry, restart, and failed first connection using a Redis key-value fake. Actual Redis service expiry and distributed writer fencing are still unverified and remain production gates.

## Stage 6b: Redis single-writer fencing (implemented and Redis-tested)

Redis-backed Runtime startup now acquires one namespace-scoped `coord:writer-lease-v1` using `SET NX PX`. Only the owner may renew (`GET` + `PEXPIRE` atomically in Lua), and its release is token-checked. Every session and recoverable-asset Redis `SET` and `DEL` uses a Lua transaction checking the current lease token **in the same Redis operation**; a stalled or superseded instance cannot overwrite/delete newer state even after its local write queue resumes. A rejected write or renew fails closed, logs the failure and requests Runtime shutdown with nonzero exit. The lease interval is configurable via `CESIUM_REDIS_WRITER_LEASE_MS` (default 15,000 ms, minimum 3,000 ms, renewed every ~TTL/3). When another Runtime owns the lease, startup fails instead of starting a second writer.

The prior `RedisAssetStore` implementation logged failed asynchronous writes but allowed `flush()` to resolve; it now retains the first durability error and fails `flush()` rather than claiming success. Unit tests verify takeover, stale writes and deletes, renewal failure, clean release, and asset write/delete errors. Tests against an ephemeral **real Redis 7.4.11** container verify one-owner enforcement, atomic stale-operation rejection, cross-generation GeoJSON asset recovery and session restore/TTL. These do not authorize active-active deployment: HTTP/WebSocket connection ownership remains process-local, Redis replicas/failover settings were not exercised, and the deployment must remain `replicas: 1` with `Recreate`.

## Stage 5f: restoration snapshot convergence (implemented)

A browser connection must not become ready simply because its first `session.restoreState` request succeeded: the durable map session may change while Cesium is fetching/instantiating historical layers. `convergeSessionRestoration` compares the **entire restorable payload** after each successful restore ACK, not only the revision counter (legacy layer/view mutations do not always increment that counter). If layers, notes, view or selection changed, the Runtime replays the latest snapshot before making that socket ready. Replays are capped at four; continuous changes reject restoration and require reconnect instead of permitting commands against known stale state. Browser restoration reuses existing IDs, so stable layer IDs and note IDs are required. Unit and live HTTP/WebSocket integration tests cover payload drift, unchanged revisions, a note event delivered while the first restore is blocked, deferred commands, cap failure and deleted session. Removing obsolete rendered resources on deleted layers remains a separate Viewer ownership task; this stage primarily prevents missing updates while restoring.

## Stage 5g: Viewer readiness vs connection presence (implemented)

`showMap` now waits for the exact browser session to enter the `ready` phase, not merely for WebSocket presence. Previously `showMap` could return `connected=true` while the Browser was still restoring historical layers and all subsequent commands were blocked. The Runtime retains the separate `isBrowserSessionConnected` presence check for asset staging decisions. In relay mode, `showMap` reads the existing `/api/status.readiness[sessionId]` value rather than treating the session's presence in `sessions` as sufficient. A live HTTP/WebSocket integration test holds a restore ACK, verifies `/api/status` says `restoring`, confirms that `showMap` is still pending, then releases the ACK and verifies `ready` plus the `showMap` success response. No MCP tool names, input contracts or status fields were removed.

## Stage 5h: Viewer-owned restored-layer pruning (implemented)

The embedded Viewer now tracks the **logical layer ID → actual Cesium layer ID + asset ID** for layers restored or loaded via Runtime commands. A subsequent `session.restoreState` updates the desired layers first, then compares the tracked ownership against a **fresh** `listLayers` result and removes only obsolete Runtime-owned resources via `removeLayer`. It does **not** clear layers created directly by users or unrelated tools. Missing layers, reused physical IDs and mismatched asset IDs are not removed. Where another desired logical layer still references the same physical resource, only the stale logical ownership entry is discarded. Failed disposal/invalid readback rejects restoration (so the browser cannot report ready), while the ownership record remains for retry. Direct Runtime visualization loads and asset loads now participate in ownership tracking; explicit remove and clear commands forget that ownership. The cleanup helper is executable checked-JS, included in the generated Viewer HTML, and directly tested against a deterministic fake bridge (five new scenarios) plus generated-HTML integration checks.

Limitations: legacy layers not tracked by the current live Viewer instance are not force-deleted; doing so would risk destroying unmanaged user graphics. The bridge does not yet provide compare-and-delete by resource identity if another actor reuses an ID between the fresh list and removal. This stage guarantees scoped cleanup in the normal single-Viewer restoration flow; full real-WebGL acceptance and concurrent browser ownership remain separate gates.

## Stage 5i: transactional 3D Tiles and Gaussian Splat replacement (implemented)

The Bridge's `load3dTiles` and `addGaussianSplat` now share an explicit tileset-commit boundary. Tile loading, height-offset calculation and visibility preparation occur **before** the previous managed layer is disposed. The candidate is attached to the Cesium PrimitiveCollection, the abort/capacity preconditions are rechecked, and only then is the old layer removed and the new descriptor/ref registered. If attachment fails (including an insertion that throws after partially modifying the collection), or cancellation occurs before commit, the candidate is removed/destroyed and the old managed layer remains. Late asynchronous tileset loads after cancellation are discarded. Camera `flyTo` runs after commit; its failure is reported as a warning rather than falsely marking an already committed layer load as failed. Tests include actual Cesium `PrimitiveCollection` add/remove/destroy behavior (no WebGL or remote tile download), as well as mock-driven failure and cancellation races.

Limitations: an exception inside Cesium's destruction of the *old* resource after the new attachment cannot reconstruct that already-destroyed old resource. There is not yet full browser/WebGL/networked Tiles acceptance. Other renderers such as raw GeoJSON and custom thematic layers retain separate lifecycle work.

## Stage 7a: Default DeerFlow point/line/polygon tool exposure (implemented)

The default `deerflow` profile includes the five existing canonical `entity`
commands for `addMarker`, `addPolyline`, `addPolygon`, `updateEntity`, and
`removeEntity`. They are **references to the same tool definitions**, not new
aliases or an independent geometry implementation. All five retain their
canonical JSON schema and `entity` provenance metadata, and are now linked to
the embedded Viewer MCP App. `deerflow` plus `entity` yields one registration
per unique command. HTTP, stdio (its explicitly configured `view`-only fixture
remains unchanged), and actual bound HTTP/WebSocket command routing have
regression coverage. The quickstart prompt now tells agents about these basic
geometry actions instead of requiring a separate toolset opt-in.

The default-profile MCP smoke manifest also covers these five commands by
performing real MCP HTTP calls against a mock Viewer over an actual WebSocket,
checking the generated `entityId` is fed to update/removal. The current
34-command profile passes all 34 smoke calls.

The scope is **model-driven geometry creation**, not a persistent interactive
line editor: the Viewer currently renders distance-measurement polylines but
has no standalone user-drawn line creation flow; direct Cesium Entity
coordinates are not written to the recoverable MapSession layer asset store.
Line vertex editing and durable arbitrary-entity restoration remain separate
architecture tasks. An asset-backed GeoJSON `LineString` is supported today.

## Stage 7b: Viewer mouse-drawn geometries with durable session intent (implemented)

The embedded Viewer adds point, open-line and polygon drawing modes backed by a
single temporary drawing state (vertex undo, finish, cancel, SVG preview) and
the existing Cesium selector/overlay infrastructure. Draft vertices never
enter MapSession. A completed shape submits one bounded, validated WGS84
GeoJSON geometry to `POST /api/sessions/:sessionId/drawings`, reusing the
session-bound authentication and `MapAssetStore.createGeoJsonArtifact` plus
`MapSessionManager.registerVisualizationLayer`. The asset and layer are
registered atomically or the asset is deleted. The Viewer's subsequent
`loadAssetLayerFromRuntime` call renders **the same committed asset** without
emitting a second `layer.added` event. Runtime restoration replays the data,
layer name and style on reconnect. The same request ID is retained for retries;
identical replays return the previously registered drawing without duplicating
the asset, while conflicting replays are rejected. Renderer failures after
commit retain the durable layer and provide a reconnect instruction rather than
resubmitting a duplicate drawing.

The accepted geometry set is intentionally narrow: one Point, one LineString
(2–2000 vertices), or one closed single-ring Polygon (3+ distinct vertices).
No arbitrary GeoJSON or external URI upload through this endpoint. Tests cover
invalid geometry, cross-session access, idempotent retry/conflict, resource
retrieval, live WebSocket restoration, generated Viewer script syntax and
client-side draft/save/failure behavior. This is **not** post-save vertex
editing, polygon topology validation, shared collaborative drawing or full
WebGL pointer acceptance; those are subsequent milestones.

## Stage 7c: Optimistic versioned edits of saved drawings (implemented)

Viewer-authored `drawing_*` layers can be opened from the layer tree for
geometrical editing with Cesium screen-space drag, projected edge insertion,
vertex deletion, and a bounded undo stack. An SVG overlay is the *only* editing
preview; uncommitted vertices are not Cesium Entities or persistent layer
state. The server exposes session-authenticated `GET`/`PUT` on
`/api/sessions/:sessionId/drawings/:layerId`. It recognizes only existing
single-feature Viewer-authored geometry assets, validates incoming Point,
LineString and Polygon geometry through the shared create-time validator, and
rejects changes to geometry type.

A `PUT` carries `expectedAssetId` as an immutable geometry version and an
idempotency request ID. The MapSession manager compares the expected asset
reference before committing a replacement, preserving concurrent layer style,
visibility and name changes. It records the last edit request for safe replays;
conflicting/stale requests return 409 rather than silently overwriting a newer
asset. Notes bound to the edited drawing migrate their asset references; notes
pinned to the old asset (and other layer references) preserve the old asset.
The Runtime creates a new asset, commits one versioned session mutation, **then
flushes the new asset before flushing the session snapshot**, and only afterward
deletes an old asset that has no remaining consumers. This avoids deleting the
previous recoverable bytes before a new reference is durably persisted. Future
sweeps may be needed for orphaned assets after a crash during the post-commit
cleanup window.

The Viewer's restoration now compares physical asset identity, not only the
logical layer ID, so a same-ID new asset is rendered rather than skipped.
Editing controls are visually distinct from creation and `updateEntity` does
not pretend to modify GeoJSON vertices. Tests cover server version conflicts,
retry semantics, cross-session isolation, note retention, asset replacement,
WebSocket restoration, input validation, and headless mocked pointer behavior.
The optional `npm run acceptance:drawing` now drives a real Google Chrome
WebGL Viewer via the native CDP client (no mocked Cesium calls). It has passed
three independent scenarios: point drag, line vertex insertion, polygon vertex
insertion with closed-ring preservation; each verifies immutable asset swap
and a Viewer reload restoring the edited layer. A separate real Runtime process
restart with file-backed state also preserved the edited line, idempotent retry
record, version conflict check and a single surviving asset. Cross-device browser coverage,
concurrent writers on the same session, polygon topology/self-intersection
handling and Redis crash-injection remain additional acceptance gates.

## Stage 8: Immutable chat-turn SceneCheckpoints and isolated historical preview (implemented P0)

A MapSession `revision` is **not** a saved version. `SceneCheckpoint` records
an immutable, bounded snapshot of layer intents (including immutable asset IDs
and style), camera/view, selection and notes, plus a stable checkpoint ID,
label, source revision, parent checkpoint ID and optional `runId`/`messageId`.
Checkpoints are serialized inside the existing MapSession state and restored by
both local JSON and Redis persistence. The default limit is 32; exceeding the
configured limit is fail-closed rather than silently discarding user history.
A duplicate completed Run ID returns the original checkpoint, never creating
another version because of a retried completion hook.

The authenticated HTTP endpoints provide history metadata, read-only
checkpoint restoration, manual/host-triggered checkpoint creation, current
scene restoration, and version forking. An explicit fork copies the old
checkpoint's state into the *live* MapSession and records a new child version,
while retaining all descendants of the older line. A fork requires both the
session revision and a deterministic SHA-256 fingerprint of all mutable scene
fields: older mutations to style/view can avoid incrementing revision, so CAS
on `revision` alone would not protect against overwrites. A successful fork
restores the connected Viewer; offline sessions will restore on reconnection.

Preview opens a separately isolated, same-origin Viewer iframe with a
`historyPreview` query parameter. Its bootstrap path never establishes a
WebSocket, so it cannot replace the live browser's owned session. The preview
loads the checkpoint-specific restore payload and is stripped of authoring
controls; existing data URLs remain scoped to the owning session. A bearer
credential, when required, is supplied to the same-origin iframe through a
function call, not a URL. Closing the overlay returns to the still-running
live Viewer without replaying or mutating that session.

Checkpoint references extend immutable asset lifetime. The normal HTTP asset
DELETE path refuses a historically pinned asset. Versioned drawing edits keep
the old GeoJSON bytes as long as a checkpoint refers to them; existing live
layer references and notes continue to have priority. Archived version assets
are included in the existing session asset-store quotas. The standard idle
session TTL is preserved for unversioned sessions; sessions with checkpoints
receive a separate 90-day default `CESIUM_SCENE_HISTORY_TTL_MS`. Redis state
and recoverable asset TTL defaults are raised accordingly. Retention beyond
the configured window requires an external archival/export policy.

An external chat host must explicitly issue `POST /checkpoints` **when a Run
finishes**. The Cesium MCP Runtime cannot reliably infer end-of-chat-turn from
its own browser commands, and therefore does not create a version after every
tool call. Run/message metadata is stored for future links to host chat
messages; upstream callback wiring is still required.

The Viewer can restore only durable asset-backed layers from a checkpoint:
transient standalone Cesium Entities, many direct 3D primitives, external
services without durable restore commands, and arbitrary unsaved command side
effects are not covered. Full scene command intent persistence, historical
thumbnail/diff UI, scheduled history pruning, remote Redis failure injection,
and chat-host integration are **not** claimed as complete.

Acceptance includes create/list/fork/retention/CAS/asset protection tests,
file-backed runtime stop/restart preserving immutable source assets and
lineage, a fake Redis session/asset restart, and actual Chrome WebGL history
preview + branch restoration with and without authentication. `npm run
acceptance:history` and `npm run acceptance:history-restart` repeat these
checks with a locally running Runtime and an isolated temporary state folder.

## Stage 9: Replayable Cesium Entities and completed-Run scene checkpoints (implemented)

Previously, direct `addMarker`/`addPolyline`/`addPolygon`/`addModel` results
created Cesium Entities on the Viewer but persisted only lightweight layer
summaries, leaving earlier scene versions unable to reconstruct them. MapSession
now stores bounded, typed **EntityIntent** records with the real Cesium ID,
creation action/params and merged `updateEntity` state. These records are
included in the current scene restore payload, immutable checkpoints,
file-backed sessions and Redis-persisted MapSessions. Removing an Entity or
its managed layer deletes the current intent without altering historical
versions. Forks restore historical intents and preserve their original IDs.

The Viewer holds an explicit Runtime-owned entity signature map. Restore
reconciles missing, stale, and changed entity instances, never deleting an
untracked same-ID object. A private `session.restoreEntity` Bridge executor
validates public creation parameters before applying the stable ID; it does
not relax the advertised MCP input schema or enable user-origin ID override.
Replaying final updates reestablishes position, model scale, label, appearance
and visibility. `addModel` is also exposed in the default DeerFlow toolset.

Two executor response bugs were corrected: successful `updateEntity` and
`removeEntity` previously returned `undefined` for optional output fields,
which caused strict JSON Schema validation to fail despite a successful scene
mutation. Both now return only valid properties, with regressions covering
success and failure envelopes.

Run completion is an independent lifecycle boundary, separate from MCP tool
execution. `POST /api/sessions/:s/runs/completed` accepts only confirmed
`status: completed`, a stable `runId`, and optional `messageId`/label; it
flushes asset bytes, persists a deduplicated scene checkpoint and responds
with the checkpoint summary. Retried or redelivered completed callbacks do
not create additional versions. **Actual DeerFlow/chat host callback wiring
remains the responsibility of that integration**; the Runtime cannot infer a
finished turn from individual tool requests.

Acceptance: real Cesium.EntityCollection tests for stable Point/Line/Polygon/
Model IDs, real Chrome WebGL for a two-Run V4/V5 model mutation and deletion,
read-only historical V4 preview, fork restoration and full Viewer reload with
unchanged entity IDs, plus file-backed Runtime restart, MapSession snapshot
and schema tests. The browser acceptance uses an unreachable illustrative GLB
URL, so it verifies scene entity restoration, not external mesh download.
Still outside this stage: durable intent adapters for 3D Tiles, Gaussian
splats, arbitrary primitives and batch-created entities; remote model asset
mirroring; cross-process multiwriter conflict tests; and upstream Run-event
integration.

## Stage 10 Runtime instance ownership

The CLI, Viewer HTTP/WebSocket listener, and dedicated MCP listener assemble around one `createRuntimeApp` instance. Each instance snapshots its network configuration and owns the request scope, tool handlers, grant and ticket issuer, browser gateway, persisted map sessions and assets, heartbeat, and counters. Both local listener ports use its one trusted MCP ingress. The SDK still negotiates MCP HTTP and stdio as before, and operator relay still forwards commands to a running Runtime.

The connection gateway owns which socket may settle an operation. The map session manager owns persisted scene intent. The scene HTTP adapter receives the owning application's state for drawing, checkpoint, asset, and export requests. The Viewer continues to own transient rendering. Compatibility entrypoints construct an instance when called, and a standalone HTTP listener drains and flushes that instance on close.

An application becomes available after storage hydration. Shutdown stops ingress and transport before flushing and releasing storage. Two embedded instances with independent storage can run on separate ports. One process rejects two applications targeting the same canonical file directory, even if one configuration uses a path alias. Cross-process file mode still requires one writer per directory. Redis uses the existing namespace lease and atomic write fence. The storage formats and keys remain compatible with existing data.

The instance regression opens two real HTTP and WebSocket listeners with equal logical session IDs. It checks that both sockets are online, one listener cannot read the other's asset, and shutting down one listener leaves the other available. The compiled restart script covers checkpoint lineage, an earlier immutable asset, fork recovery, and idempotent Run completion. The Chromium smoke covers independent legacy and managed viewers, local XYZ/TMS tile requests, durable entity changes and export, and restoration in a fresh browser.

## Evidence and migration gates

| Stage | Evidence at baseline | Change and gate |
| --- | --- | --- |
| 0 | 56 suites, 734 tests passed; build passed | Preserve external contracts and baseline |
| 1 | Both snapshot adapters maintain their own pending writes/deletes, timers and promise chains; concurrent flush can detach a newer intent before an earlier failure is requeued | One queue, one in-flight drain, last intent per session; verify failure/retry/delete ordering and existing adapters |
| 2 | index.ts _setupWss publishes connection before queued restore; restore errors only logged | Separate presence/readiness, generation-bound restore; test reconnect, replacement, failure and deferred commands |
| 3 | recordSuccessfulLayerCommand and session.event can both mutate state; refreshMapSessionFromBrowser replaces layers with observed list; revision semantics differ between updateLayers and applyBrowserEvent | One durable mutation path, observed state separate; test duplicate delivery, stale observations, concurrent changes, offline staging |
| 4 | recordRestorableVisualizationLayer logs storage failure after successful render; asset ownership spans asset-store and session manager | Explicit durable/observed outcome, compensate failed registration; test quota, deletion, restart, export |
| 5 | runtime/index.ts owns process globals, network, dispatch and lifecycle; Viewer scripts share an implicit lexical scope | Instance-owned runtime and typed Viewer modules, retain transport and host contracts; run full build, MCP smoke and real browser acceptance |
| 6 | Redis uses unconditional writes, local fallback migration, local artifact storage | Validate actual Redis restart/expiry, one-writer deployment, migration of historical snapshots and rollback; no distributed-safety claim |

Stage 1 keeps snapshot format, key hashing, TTL and public persistence interface. A flush acknowledges storage completion, not the session event ACK. A process crash before flush may still lose pending changes. Hydration is a startup-only operation; the one-time fallback marker now prevents automatic re-import after a successful migration, provided its state directory survives restarts. No claim of exactly-once delivery or multi-process safety.

Rollback stage 1 by reverting its commit; no data/schema migration. Subsequent stages must preserve existing tool contracts and verify all externally visible paths (HTTP, stdio, MCP HTTP, embedded Viewer and parent host).
