# Cesium MCP for DeerFlow

This repository is intentionally focused on one execution path:

```
DeerFlow -> MCP -> cesium-mcp-runtime -> WebSocket -> Cesium Viewer
```

## Development

```bash
cd ../..  # mcp-suite root
npm ci
npm run dev:cesium
```

`npm run dev:cesium` starts:

- the Cesium MCP Runtime on port `9100`
- the Vite Viewer development server on port `5174`
- the browser Viewer for the default session

Viewer source changes are reloaded through Vite. Runtime source changes are restarted by `tsx watch`.

## Core packages

- `packages/cesium-mcp-contracts`: shared MCP tool contracts and JSON schemas
- `packages/cesium-mcp-bridge`: browser-side Cesium command execution
- `packages/cesium-mcp-runtime`: DeerFlow-facing MCP server, map sessions, assets, and built-in Viewer

## Verification

```bash
npm run build:cesium
npm run typecheck:cesium
npm run test:cesium
```

For the focused Runtime/DeerFlow suite:

```bash
npm run test:cesium:runtime
```

## Default DeerFlow geometry tools

The default `CESIUM_TOOLSETS=deerflow` profile includes the existing canonical
`addMarker`, `addPolyline`, `addPolygon`, `updateEntity`, and `removeEntity`
commands. The same command contracts are also available in the full `entity`
toolset; enabling both profiles never duplicates tool registrations. The map
Viewer is attached as an MCP App UI resource for these commands.

To draw a **line** through the default agent, call `addPolyline` with at least
two `[longitude, latitude]` coordinate pairs, for example:

```json
{"coordinates": [[116.397, 39.908], [116.405, 39.915]], "width": 4, "color": "#2563EB", "clampToGround": true}
```

For multi-feature datasets, use `addGeoJsonLayer` with GeoJSON `LineString` or
`MultiLineString` geometries. For a directly created polyline or simple polygon,
pass its existing ID and a full replacement vertex list to `updateEntity`:

```json
{"entityId":"<ID from addPolyline>","coordinates":[[116.39,39.90],[116.40,39.92],[116.42,39.91]]}
```

The ID and unmodified style are preserved across edits and Viewer reloads.
Coordinates are longitude, latitude, and optional height in metres. Supply
2–10,000 vertices for a line or 3–10,000 for a simple polygon. Reshaping
automatically moves an existing label anchor; an explicit `position` in the same
call overrides it. Editing polygon holes or time-varying geometry is not supported.
See the interactive drawing tools below for editing asset-backed annotations.

Export the latest committed geometry without opening the Viewer: call
`exportMapArtifact` with `{"type":"entities","entityIds":["<point>","<line>","<polygon>"]}`.
It returns an authenticated GeoJSON download, not inline coordinates. IDs must
belong to this map session and are exported in the requested order (1–100 unique
IDs, up to 50,000 output positions). Features preserve the original IDs, optional
labels and explicit vertex heights in metres; 2D input remains 2D. Polygons
export a closed counter-clockwise outer ring, without extrusions or model files.
Unknown, removed or unsupported IDs fail the entire export; nothing is silently
omitted. This does not clip lines or polygons at the antimeridian.

## Interactive map drawing

The built-in Viewer toolbar now has a **绘图** panel with point, open polyline,
and polygon tools. Left-click to add vertices; for a line/polygon use Enter,
right-click or the **完成绘图** button to save. **撤销顶点** (or Backspace)
removes the last vertex; Escape or **取消** discards the unsaved draft.
The drawing panel also accepts a layer name and color.

Finished drawings are saved by `POST /api/sessions/:sessionId/drawings` with
`X-Cesium-Session-Id` and the existing Viewer authentication. Example request:

```json
{"requestId":"my-drawing-0001","name":"测绘路线","color":"#2563EB","geometry":{"type":"LineString","coordinates":[[116.397,39.908],[116.405,39.915]]}}
```

The endpoint accepts a single WGS84 GeoJSON `Point`, `LineString`, or
single-ring `Polygon` (the polygon ring must be closed); each coordinate is
`[longitude, latitude]`. It validates bounds, vertex counts, size, and metadata
and atomically registers a recoverable GeoJSON asset and a MapSession layer.
The optional `requestId` is a retry token: repeated identical submissions
return the same layer and asset rather than creating duplicates; conflicting
submissions return HTTP 409. Session-specific auth and asset ownership are
unchanged. On reconnect the Viewer restores the saved layer and its style.

This adds **creation, vertex undo while drawing, cancellation, and persistence**.
Existing Viewer-created drawings can now be edited from the **图层树 → 编辑**
action. Drag a vertex to move it, select **插入** to click a segment and insert a
vertex, or select **删除** to click an existing vertex; **撤销修改** restores the
previous geometry. Click **保存修改** to commit or **取消** to discard. Only the
geometry is edited; use the layer-style controls to change colors/visibility.

Real Chrome acceptance (requires an already running Runtime and Google Chrome;
set `CESIUM_CHROME_PATH` if Chrome is installed elsewhere):

```bash
CESIUM_RUNTIME_ORIGIN=http://127.0.0.1:9100 CESIUM_DRAWING_ACCEPTANCE_MODE=point npm run acceptance:drawing
CESIUM_RUNTIME_ORIGIN=http://127.0.0.1:9100 CESIUM_DRAWING_ACCEPTANCE_MODE=line npm run acceptance:drawing
CESIUM_RUNTIME_ORIGIN=http://127.0.0.1:9100 CESIUM_DRAWING_ACCEPTANCE_MODE=polygon npm run acceptance:drawing
```

The script drives actual Chrome WebGL pointer interactions and checks the
restored geometry after a reload; it does not use a fake Viewer.

The edit protocol is `GET /api/sessions/:sessionId/drawings/:layerId` and
`PUT` on the same URL with `expectedAssetId`, `requestId`, and a complete
GeoJSON geometry. The server rejects stale versions with **409** and requires
reloading the drawing instead of overwriting other edits. A successful update
atomically swaps the MapSession layer's immutable asset reference, retaining
style, visibility, notes, and the original layer ID. It flushes the new asset
before the session snapshot, then garbage-collects old unreferenced assets;
submissions retried with the same request ID are idempotent. Updated geometry
is restored to newly connected Viewers even when its logical layer ID remains
the same. This is not a multi-user collaborative/CRDT editor. Point dragging,
line insertion and polygon insertion have been exercised in real Chrome;
post-save advanced topology editing, collaborative merging and cross-device
browser acceptance remain future work.

## Scene history — restore previous chat-turn effects

A map session can contain **immutable scene checkpoints** rather than just the
current `revision`. Open the Viewer's **历史** button to save a named version,
browse versions in chronological order, and **查看** an earlier effect in a
separate **read-only iframe**. The preview does **not** connect a WebSocket and
cannot evict the live Viewer or change current map state. **返回最新版** closes
the preview; **从此版本继续** creates a new checkpoint whose `parentId` points to
the selected historical version and projects it to the live Viewer, leaving
later versions available for browsing.

A Checkpoint stores layer configuration, immutable asset references, map view,
selection, and notes. An asset referenced by any saved version is protected
from deletion even when a later drawing edit replaces its geometry.

**Chat integration (explicit Run-completion hook):** The Cesium MCP Runtime
cannot reliably infer an AI turn's completion from ordinary MCP tool calls.
Once its owning AI/chat host confirms that a Run **successfully completed**,
it should call the **authenticated** endpoint exactly once, with a stable
`runId` and the optional final `messageId` and version label:

```http
POST /api/sessions/<sessionId>/runs/completed
Content-Type: application/json
X-Cesium-Session-Id: <sessionId>
Authorization: Bearer <runtime-token-if-configured>

{"status":"completed","runId":"agent-run-123","messageId":"chat-msg-123","label":"第二轮：道路和建筑"}
```

The endpoint creates a durable checkpoint and returns the corresponding
`checkpoint.id`. Retries with the same session-bound `runId` return the
original version; failed/cancelled/pending Run statuses are rejected. This
makes upstream integration a small, explicit callback rather than an
artificial delay or heuristic based on the last tool call. The external
DeerFlow/chat host **still must wire its actual Run completion event to this
HTTP endpoint**; this project does not own its Run lifecycle and cannot claim
that host-specific auto-save is live without that wiring. Viewer **保存版本**
and the existing `POST /checkpoints` remain available for manual creation.

The session-scoped history API:

| Route | Purpose |
| --- | --- |
| `GET /api/sessions/:s/checkpoints` | List metadata with revision and scene fingerprint |
| `POST /api/sessions/:s/checkpoints` | Manually save a current-scene snapshot, optionally keyed by `runId` |
| `POST /api/sessions/:s/runs/completed` | Idempotent checkpoint on confirmed successful AI Run completion |
| `GET /api/sessions/:s/checkpoints/:id` | Read a stored checkpoint and snapshot |
| `GET /api/sessions/:s/checkpoints/:id/restore` | Read immutable browser restoration payload without altering the live scene |
| `GET /api/sessions/:s/scene-current` | Get the latest live restoration payload |
| `POST /api/sessions/:s/checkpoints/:id/fork` | Fork the old effect as a new version |

Fork requests must include both `expectedRevision` and `expectedSceneFingerprint`
from the most recent `GET /checkpoints` response. HTTP **409** prevents
unintentional overwrite if layers, camera, notes or geometry changed while
viewing history, including changes that do not increment `revision`.

Default session history quota is **32 checkpoints per session**
(`CESIUM_MAX_SCENE_CHECKPOINTS`). Sessions with saved versions use a separate
**90-day** idle retention window (`CESIUM_SCENE_HISTORY_TTL_MS`; adjust for
production policy). Redis session/asset key TTL is extended to at least that
window. Asset storage remains subject to existing per-session byte/object
limits; old version assets consume quota. Full history pruning and version
management are separate follow-up capabilities.

**Restorable scene scope:** A Checkpoint now restores durable **asset-backed**
GeoJSON/SHP layers, supported visualizations, camera view, selection, notes,
and the following Cesium Entities created through normal MCP tools:
`addMarker`, `addPolyline`, `addPolygon`, and `addModel` (glTF/GLB). The
Runtime records their **original Cesium entity IDs**, creation parameters,
`updateEntity` changes (vertices, position, label, color, scale and visibility), and
`removeEntity` deletions. Checkpoint restore and full page reload reconstruct
the correct state without duplicating old entities. `addModel` is now in the
default `deerflow` toolset alongside point/line/polygon creation. A private
Viewer-only `session.restoreEntity` command is used to replay trusted
checkpoint IDs while the public entity tool schemas remain unchanged.

This **does not claim** versioned restoration of every 3D command. Custom
3D Tiles, Gaussian splats, untracked primitives, batch-created entities and
arbitrary transient effects require separate durable intent adapters. A
remote model URL must still be reachable and authorized at replay time;
recording the model's `uri` does **not** archive its GLB bytes. The real
Chrome end-to-end test verifies Cesium entity IDs and behavior, but uses a
nonexistent example model URI, not a successfully downloaded GLB mesh.
Linking a chat message to its scene version also requires the host to retain
the returned checkpoint ID or resolve the stored `messageId` in its own UI.

Tests against a running local Runtime (actual Google Chrome with WebGL), and
file-backed Runtime process restart:

```bash
CESIUM_RUNTIME_ORIGIN=http://127.0.0.1:9100 npm run acceptance:history
npm run acceptance:history-restart
```

Both history preview and version forking have also been checked in a
bearer-token-protected browser session. The in-memory fake Redis adapter has
recovery tests, while real distributed Redis writer/failure acceptance remains
an independent gate.

## Browser acceptance

Start the built Runtime:

```bash
CESIUM_STATE_DIR=.cesium-state CESIUM_TOOLSETS=deerflow \
  node packages/cesium-mcp-runtime/dist/cli.js --transport http --port 9200
```

For shared server-side map-session state, Redis can replace the local JSON
session backend. Keep credentials in deployment environment variables rather
than repository files:

```bash
CESIUM_STATE_BACKEND=redis \
REDIS_HOST=127.0.0.1 REDIS_PORT=6379 REDIS_DATABASE=3 \
CESIUM_REDIS_KEY_PREFIX=cesium:mcp \
node packages/cesium-mcp-runtime/dist/cli.js --transport http --port 9200
```

In Redis mode, MapSession state plus recoverable GeoJSON/shapefile inputs are
shared through Redis. Recoverable assets are gzip-compressed and capped by
`CESIUM_REDIS_ASSET_MAX_BYTES` (5 MiB by default). Exported PNG/JSON
artifacts remain on the local Runtime backend and are intentionally not copied
to Redis. Keeping `CESIUM_STATE_DIR` enabled also preserves compatibility
with assets created before Redis mode was enabled.

Open this Viewer URL in a browser:

```text
http://127.0.0.1:9100/?session=delivery-acceptance
```

Then run:

```bash
node products/cesium-mcp/scripts/browser-acceptance.mjs
```

The script verifies the Viewer handshake, GeoJSON loading, camera navigation, rectangle selection handoff, selection query, thread-scoped context, and PNG map export. Draw a rectangle when the Viewer asks for one; the terminal prints `[acceptance] PASS` when the whole flow succeeds.

### Optional shared MCP control plane

Existing stdio clients and service-token clients keep their current URLs and scene data. To enable centrally issued keys on the primary HTTP runtime, set `MCP_CONTROL_URL` (the independent control-plane origin) and `MCP_CONTROL_ADAPTER_TOKEN` (the Cesium-specific adapter secret). Keep `CESIUM_AUTH_TOKEN` distinct, even on loopback. Omit both control variables to disable. Use a private service network or TLS.

Send `Authorization: Bearer mcpctl_…` to `/mcp` with an explicit `X-Cesium-Session-Id` or `?session=…`, including on Viewer resource reads. Every request is authorized online; denial, timeouts and invalid replies never fall back to a local key or another Viewer. A secondary relay is not a supported control endpoint. Each Viewer resource embeds a five-minute ticket for its own mapped session, never an operator or API key. Reopen the MCP resource to refresh an expired ticket before reconnecting or making further browser HTTP requests. With the independent control plane, new Viewer connections and ticket-authenticated asset/session HTTP check the current grant. Established Viewer sockets recheck every 10 seconds; explicit denial disconnects immediately upon observation, and an unreachable authority cannot keep them alive beyond 30 seconds plus the maintenance tick. A legacy authority that returns only a space ID cannot introspect a grant: its socket ends at the five-minute ticket expiry. An enabled grant can keep an established socket beyond ticket expiry; refresh the resource before reconnecting.

The primary runtime sends aggregate heartbeat counters to the control plane. Stateless HTTP has no retained MCP transport sessions; concurrent HTTP requests and connected/ready Viewers are counted separately. Both HTTP MCP ports share the same ticket and permission checks.

Build from the suite root: `docker build -f products/cesium-mcp/Dockerfile .`. The product Jenkinsfile verifies and builds images by default; registry publishing and deployment require the explicit `PUBLISH_RELEASE` parameter.

Identity is scoped by product, space and external session. Changing an existing host to use a control key does **not** automatically adopt its old scenes, assets or checkpoints. Continue using the original credential for those scenes until an explicit data migration. The namespace `ctl-` followed by 40 lowercase hex digits is reserved; check pre-existing custom session names before cutover. Adapter-only `GET /api/control/v1/status` returns aggregate connected/ready counts, not session identifiers.

The Runtime and Viewer import the shared `@mcp-suite/map-connection` workspace package through separate server and browser entry points. Build it from the Monorepo root before building the Cesium product; no generated vendor snapshots or synchronization script are used.

Local browser acceptance: after `npm run build:cesium` from the Monorepo root, run `node --import tsx products/cesium-mcp/scripts/control-browser-smoke.mts` (`CESIUM_CHROME_PATH` overrides Chromium's executable). This launches a clean temporary profile, serves bundled CesiumJS locally, and verifies that a managed flyTo changes only its own camera while a legacy Viewer with the same external name remains unchanged.

## Save a scene batch

Use `executeSceneBatch` from the default DeerFlow profile to save the camera,
layer visibility, and asset layer order in one revision. Read the current
revision and layer IDs with `getMapContext`. The result reports Runtime storage
and whether a Viewer command was dispatched.
[Scene batch schema and limits](docs/scene-batch.md).
