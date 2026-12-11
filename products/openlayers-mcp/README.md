# OpenLayers MCP

An AI-agent-facing 2D GIS MCP service backed by OpenLayers.

第一次体验可从[合成街区：打开地图、统计需求、审核修改和恢复备份](docs/synthetic-scenario.md)开始。只运行本机 OpenLayers，不需要账号、业务数据或其他产品。

## Development

```bash
cd ../../
npm install
npm run dev:openlayers
```

- Runtime health: `http://127.0.0.1:9110/api/status`
- MCP Streamable HTTP: `http://127.0.0.1:9110/mcp`
- OpenLayers Viewer: `http://127.0.0.1:5180`
- Default map session: `default`

The MCP server exposes `show_map` as an MCP App resource, so compatible clients can embed the Viewer in the conversation. Other clients can open the Viewer URL directly.

For non-loopback Runtime binding, set `OPENLAYERS_HOST`, `OPENLAYERS_AUTH_TOKEN`, `OPENLAYERS_VIEWER_HOST`, and the externally reachable `OPENLAYERS_VIEWER_ORIGIN`/`OPENLAYERS_VIEWER_ORIGINS`. MCP HTTP requests require a Bearer token; the embedded Viewer receives a session-scoped, expiring credential rather than the MCP API token.

The Runtime owns MCP, HTTP, WebSocket routing, and session-scoped browser command delivery. The Viewer owns map rendering and interaction. Interactive MCP tools fail explicitly when their target Viewer is not connected. With SQLite enabled, a small set of tools can also work on the last committed map while its Viewer is offline (see below).

### Optional shared administration

Set both `MCP_CONTROL_URL` (the trusted control server) and `MCP_CONTROL_ADAPTER_TOKEN` (the dedicated OpenLayers adapter credential, not a customer or legacy token). Existing local stdio and instance-token clients do not require a control server. A shared `mcpctl_` client must use **Bearer** auth and pass exactly one explicit `sessionId` on `/mcp`. It is authorized against the control server on each request. When verification is unavailable the request fails rather than joining a local or default map.

Map routing is scoped by product, customer space, and the requested session name. Use the `show_map` app resource to open its Viewer: the browser receives a short-lived, session-only ticket, not the API key. The previous window stops reconnecting once replaced. `GET /api/control/v1/status` accepts only the adapter credential and returns aggregate connected and ready counts. Public health/status does not list managed sessions. The independent control plane receives aggregate heartbeats. This HTTP transport is stateless (no retained MCP sessions); pending HTTP requests, connected Viewers and ready Viewers are counted separately.

With the independent control plane, each Viewer upgrade checks its current grant. Open sockets recheck every 10 seconds; a revoked grant is closed when observed, and a control outage is bounded at 30 seconds plus the maintenance tick. Existing sockets may outlive the original five-minute ticket while the grant remains active. With an old control server that returns no key identity, the socket ends at ticket expiry. A new MCP resource read obtains a fresh ticket.

### Export a vector layer

Use `list_layers` to get the stable ID, then call `export_layer_geojson` with `{"id":"roads"}`. The result is a GeoJSON FeatureCollection in WGS84 longitude/latitude, not display metres. Only the selected Viewer’s managed layer is accessible. Hidden layers and off-screen features are included; basemaps, presentation styles and other sessions are not. The same layer can be downloaded using **导出** in its Viewer row without sending its data back through MCP.

Original feature IDs (including numeric zero), geometry coordinates and attributes survive an import/export cycle; anonymous features get stable IDs. Input must already be WGS84. Duplicate IDs (including `1` and `"1"` in the same layer) are rejected rather than silently discarded. MCP returns an explicit error above 1 MiB of compact UTF-8 GeoJSON; Viewer downloads have no MCP response-size limit. To restore a layer, supply the exported collection to `add_geojson_layer`. This is portable data exchange, not server-side session persistence.

### Edit an existing feature without rebuilding its layer

Choose **编辑几何** in the Viewer and click a visible managed feature. The editor shows its current WGS84 GeoJSON geometry, including Z/M. Change the coordinates and save, or cancel without a change. For a hidden layer or a feature with no geometry, use MCP:

1. Call `get_feature_geometry` with `{"layerId":"roads","featureId":0}`; retain the returned `revision`. Use the original ID type (`0` and `"0"` are not interchangeable).
2. Call `replace_feature_geometry` with the same IDs, `expectedRevision` and the new GeoJSON `geometry`. A successful write returns the new revision; no other feature, ID or attribute is replaced.
3. A stale revision never overwrites a newer edit. Read the feature again, reconcile the coordinates and retry. In the Viewer, **读取最新版本** reloads the live geometry instead of applying the old draft.

Geometry edits are limited to 1 MiB. Replacing XYZ/XYZM with fewer ordinates requires explicit `allowDimensionLoss: true`. Generic GeoJSON/drawing layers may use `null` to clear geometry while retaining the feature; dedicated marker/line/polygon layers must keep their original type. With the default transient mode, download/export the layer to keep edits after a reload. With session persistence enabled, successful edits are saved to the Runtime database.

### Import a file, query a layer, and edit individual features (P1)

Use **导入本地文件** to choose a local WGS84 GeoJSON FeatureCollection (up to 32 MiB). For a Shapefile ZIP, see the format limits below. Open **属性表** on a vector layer to filter rows, page through attributes, add a feature, replace its properties or delete it. Tick rows and use **导出所选** to download exactly your selection. **地图框选** restricts the table to geometries intersecting the drawn rectangle, not merely to points with matching attributes.

For MCP, the workflow uses the stable layer ID and the *typed* feature ID:

1. `query_features` with `{"layerId":"roads","filter":{"field":"lanes","op":"gte","value":2},"fields":["name","lanes"],"limit":50}`. Optional `bbox:[west,south,east,north]` is WGS84. Rows list IDs, geometry types, revisions and attributes, not full coordinates. Pages are in numeric-ID-then-string-ID order. Use the returned `nextOffset` (null means done); default 50, max 200. A changing layer is not a frozen paged snapshot.
2. `get_feature` with `{"layerId":"roads","featureId":0}` reads the complete feature and its revision. `update_feature_properties` takes the same IDs, `expectedRevision` and the **entire replacement object** (or null). `delete_feature` requires the same revision guard. A stale writer must re-read. `insert_feature` takes a full GeoJSON Feature and can generate a new ID when omitted.
3. `export_selected_geojson` with `{"layerId":"roads","featureIds":[0,"road-42"]}` returns only those features. IDs must exist, retain their types and be distinct (1–1,000). The MCP result limit is 1 MiB. Use the Viewer to download a large selection. Feature edits, table queries and selected exports require the session's hydrated Viewer.

Choose **顶点**, click a 2D feature, then drag a vertex (or a line segment to insert a vertex); **Alt + click** removes an eligible vertex. Each completed gesture is revision-checked. Use **编辑几何** instead for XYZ/XYZM or a GeometryCollection: adding a vertex with the pointer cannot infer its height or measure.

### Business data and presentation (P2)

**Shapefile:** choose one ZIP containing one matching `.shp`/`.dbf`/`.prj` set, optionally `.cpg` and index sidecars. The Viewer converts it locally into an ordinary WGS84 vector layer; the original archive is not uploaded. Supported: 2D Point, MultiPoint, PolyLine and Polygon, WGS84-based WKT1 projections, or explicit EPSG:4326, EPSG:3857 and WGS84 UTM codes. dBASE III character, numeric, float, date and logical fields are supported. Unknown/missing CRS and Z/M shapefiles are rejected, not guessed or flattened. Caps: 8 MiB compressed, 16 MiB expanded, 32 members, 30,000 records and 150,000 vertices. Convert FileGDB, other datums or larger datasets outside the Viewer first.

For a full operator example and supported grids, see [业务图源与专题样式](docs/business-layers.md).

**Read-only WFS vector catalog:** the Viewer can fetch features from an approved WFS 2.0 source for just the visible area. Inspect an original typed feature ID and its attributes, or export explicitly selected, currently loaded features. A partial result is not a complete survey of the layer. SQLite stores the source ID, not remote rows. See [按视口查看 WFS 大图层：配置、边界与本地验收](docs/remote-viewport.md).

**Raster catalog:** put a public, operator-controlled `business-layers.json` beside the served Viewer `index.html` (`apps/viewer/public/` before a build). The bundled default is empty. Entries can use approved HTTP(S) endpoints or same-origin paths; example paths below are illustrative, not built-in tile services:

```json
[
  {"id":"city-base","name":"City imagery","kind":"xyz","url":"/tiles/{z}/{x}/{y}.png"},
  {"id":"parcels","name":"Parcel map","kind":"wms","url":"/gis/wms","layers":"city:parcels","version":"1.3.0"},
  {"id":"historic","name":"Historic map","kind":"wmts","url":"/gis/wmts","layer":"historic","style":"default","matrixSet":"WebMercatorQuad","matrixIds":["0","1","2","3"]}
]
```

The **业务图源与图层样式** panel, or `list_business_sources` → `add_business_layer`, adds a catalog entry by ID. Tiles are requested by the browser; enable cross-origin tile access at your provider if needed. Do not put tokens, credentials or signed URLs in this public file. Runtime does not proxy upstream requests. Tiled WMS 1.1.1/1.3.0 uses EPSG:3857. WMTS is KVP, EPSG:3857, 256-pixel northwest-origin WebMercatorQuad-compatible matrices starting at zoom zero; provide the actual matrix IDs. Arbitrary regional tile grids, capabilities discovery and WFS feature editing are not supported.

`move_layer` sets an absolute zero-based index in bottom-to-top **managed** layer order (not the basemap). `set_layer_opacity` uses 0–1 without changing visibility. On vectors, `set_layer_field_style` takes e.g. `{"id":"roads","fieldStyle":{"field":"class","categories":[{"value":"arterial","color":"#d64252"}],"fallback":"#737373"}}`; comparisons preserve JSON types. Pass `fieldStyle:null` to reset. With SQLite enabled, order, opacity, field styles and raster **source IDs** survive a restart. Tile bytes, upstream URLs and credentials are not copied into the saved map. Removing a source from the catalog leaves a restorable, empty raster layer; unrelated vector data remains accessible. Raster images have no editable or exportable features.

### Select, summarize, buffer and overlay (P3)

| MCP tool | Input and result |
|---|---|
| `select_by_polygon` | `layerId` + 2D WGS84 GeoJSON `polygon` (Polygon/MultiPolygon, holes allowed). Selects actual geometry intersections, including boundary contact; a feature wholly inside a hole does not match. Returns total and pages of typed IDs in source order, not the bounding-box candidates. |
| `selection_statistics` | Same spatial filter; optional numeric `field` and scalar `groupBy`. Counts *all* matches, not the current page. Returns geometry counts and numeric count/sum/min/max/mean, with missing and nonnumeric values counted separately. Numeric strings are not numbers. Up to 100 groups. |
| `buffer_feature` | `{"layerId":"sites","featureId":0,"distance":500,"unit":"meters"}`. Positive local buffers (also `kilometers`), max 100 km, source extent at most 10° on each axis and latitudes within ±85°. Uses a local spherical azimuthal-equidistant projection, not survey-grade geodesy. |
| `clip_feature` | `layerId`, typed `featureId` of a polygonal feature, and a clipping `polygon`. Returns the 2D overlapping area, or `geometry:null` when empty or only touching. |
| `overlay_features` | `layerId`, `featureId`, `otherLayerId`, `otherFeatureId` and `operation`: `intersection`, `union` or `difference` (first minus second). Both stored features must be polygonal and in this session. |

All five are **read-only**. Hidden layers are included. Buffer/clip/overlay return `{geometry}`. In a durable session, use `save_analysis_layer` below to compute and store a named result with provenance in one operation. In transient mode, wrap the non-null result in a GeoJSON FeatureCollection and use `add_geojson_layer` with a new ID. With SQLite, spatial tools read the last committed state even with the Viewer closed; in transient mode they require a connected Viewer.

Analysis uses XY and never alters source Z/M. Topology is regional/planar in lon/lat, not globe wrapping: no poles, antimeridian crossings or hemisphere-spanning rings. Invalid topology and excessive work return errors, not partial results. Per call: at most 4,096 positions per input geometry, 20,000 scanned features, 100,000 scanned positions, 2 million candidate vertex pairs, 200 returned IDs per page and 256 KiB of result.

### Query a saved vector layer or save an analysis result (P5)

Enable `OPENLAYERS_STATE_PATH` first. These tools work on the authorized session’s last **committed** map even with no Viewer; they never export the entire layer just to answer a small query.

- `query_saved_features`: start with `{"layerId":"roads","bbox":[113,22,114,23],"filter":{"field":"lanes","op":"gte","value":2},"fields":["name"],"limit":50}`. Results include typed feature IDs, projected properties and a map `revision`. Set `includeGeometry:true` to get WGS84 geometry. Use `nextOffset` **and** `expectedRevision: <first page revision>` for later pages; restart at page zero if the map changes. Pages contain at most 200 rows and 1 MiB. A bbox means inclusive **envelope** overlap, not exact polygon intersection. The page order is numeric IDs then binary-sorted string IDs.
- `aggregate_saved_features`: use the same optional bbox, filter and revision, plus `field`. Count/sum/min/max/mean cover all matches, not just one page. Missing, null and nonnumeric attributes are counted separately; strings such as `"7"` are not converted. With no numeric values, the four numeric summaries are null.
- `save_analysis_layer`: compute and save a buffer, clip or overlay directly into a **new** visible vector layer. For example, with revision 12 from `get_runtime_status`, use:
  ```json
  {"outputLayerId":"sites-buffer-500m","name":"500 m buffer","expectedRevision":12,"analysis":{"tool":"buffer_feature","params":{"layerId":"sites","featureId":0,"distance":500,"unit":"meters"}}}
  ```
  Stale revisions and occupied output IDs are rejected. Empty polygonal results create no layer or undo entry. The result’s GeoJSON `properties._olAnalysis` preserves the operation, typed source IDs/parameters, source revision and creation time across download, undo/redo and restore. Source features are not changed.

This is pagination over **one bounded saved map**, not a FileGDB reader, an external database connector, or automatic viewport streaming. The existing limits of 100,000 features and 32 MiB per session snapshot still apply.

### Snap, validate and batch-edit features (P6)

- In the Viewer, **吸附** toggles vertex snapping for drawing and vertex edits. It starts on: a pointer within 10 screen pixels can use an existing visible session vector vertex. Hidden features, rasters and default basemaps are not snap targets. Turn it off to place a nearby but distinct point. Snapping uses XY, not a survey-grade 3D constraint.
- `validate_feature_topology` checks a candidate WGS84 `geometry` without an edit and returns `valid`, diagnostic codes/paths and locations when available. It catches problems such as an open polygon ring, a self-crossing line or polygon, and holes outside their shell. It does not repair or normalize coordinates. Replacing geometry requires the current **feature** revision; invalid edits leave existing geometry intact.
- In **属性表**, select rows, enter a patch, preview changes and confirm. For MCP, call `get_feature` or `query_features` for each selected feature’s current revision, then `preview_batch_attributes` and `apply_batch_attributes` with the same `{layerId,targets:[{featureId,expectedRevision}],set:{checked:true},unset:["temporary"]}`. Each call addresses 1–100 distinct typed IDs in one layer; keys are literal top-level attributes, not dotted paths. Setting null is distinct from removing a key. Preview makes no change; a missing or stale target rejects the entire batch. A changed batch in a durable session creates **one** history entry, so a single undo restores every updated feature. A connected Viewer is needed for batch editing, and applying requires SQLite.

Local P5/P6 acceptance (standalone; build from the suite root, with Chromium and `agent-browser` installed):

```sh
npm run build:openlayers
node products/openlayers-mcp/scripts/smoke-p56.mjs
```

The smoke imports synthetic WGS84 data larger than the single MCP export limit, closes the Viewer for saved queries, restarts the compiled Runtime, and compares its analysis export to a new Viewer download. Separate editing fixtures exercise real pointer snapping, a rejected geometry edit, batch preview/apply and one-step undo. It does not connect to a business GIS service or use an existing profile/database.

### Resume a map after a reload or Runtime restart (optional, SQLite)

From the Monorepo root, using Node 24 or Node 22.13+:

```sh
npm run build:openlayers
OPENLAYERS_STATE_PATH="$HOME/.local/share/openlayers-mcp/sessions.sqlite" \
  NODE_ENV=production npm run start -w @openlayers-mcp/runtime
```

`OPENLAYERS_STATE_PATH` must be an **absolute local filename** in a private, writable directory. Use a dedicated map database, not the control-plane registry. A new file is created privately; an existing file with the wrong format or unsafe permissions is refused, not overwritten. Use a single Runtime per file and a local filesystem that supports SQLite WAL. The default is **unset** (transient Viewer state); an empty value is not a substitute. No PostgreSQL, control plane, account, or external service is required for standalone use.

- **What returns:** ordered vector layers and catalog raster references, display names, visibility, opacity and styles; WGS84 geometries (including Z/M), feature IDs and attributes; view center, zoom and rotation. Basemap tiles, current selection, unfinished sketches and unsaved editor drafts are not part of a session. GeoJSON export still exports data only, not a session or its history.
- **How to reconnect:** use the same session name and database. With managed access, obtain a fresh Viewer ticket through the usual MCP App flow: the same external session name in another authorized Space resolves to a different map. A new Viewer synchronizes before accepting edits. A successful mutation is acknowledged after the Runtime saves it; if an acknowledgement is lost, reconnect and inspect the committed map before retrying.
- **When the Viewer is closed:** `list_layers` and `export_layer_geojson` read the committed state; `get_runtime_status` reports `durable`, `revision`, `canUndo` and `canRedo`. Saved vector queries/aggregates, polygon selection, statistics, buffer, clip and overlay run on committed data offline. `save_analysis_layer` can create a result layer offline. Live feature-table operations, legacy batch editing, catalog access, adding ordinary features and reading the live view still need a connected Viewer. Use [`execute_map_batch`](docs/map-batch.md) for atomic offline layer and feature edits.
- **Undo and redo:** use the Viewer controls or `undo_map_edit` / `redo_map_edit`, including while offline. Use the map-level integer `expectedRevision` from `get_runtime_status` and a fresh `operationId`. For a retry of the *same* operation, reuse both values. This is not the feature-level revision returned by `get_feature_geometry`. History covers content changes, including visibility; camera navigation alone is not a separate undo step. A new content edit clears redo. The per-session history is bounded (20 entries and 32 MiB combined); it is not an archival backup.
- **Size and backups:** a snapshot supports up to 256 managed layers, 100,000 features total and 32 MiB. The 1 MiB per-response MCP GeoJSON export cap still applies. To take a consistent backup, stop the Runtime before copying its SQLite files, or use a SQLite-aware backup while running; do not copy just the main file while WAL writes are active. To revert to transient behavior, stop the Runtime, unset `OPENLAYERS_STATE_PATH` and restart; the saved file is not deleted.

#### Retry a Viewer-backed MCP write

With SQLite enabled, read `revision` from `get_runtime_status`, then send a fresh `operationId` with that `expectedMapRevision`. For example, call `add_marker` with `{"longitude":114,"latitude":22,"operationId":"marker-setup-1","expectedMapRevision":12}`. Both fields are optional as a pair. IDs are case-sensitive, start with an ASCII letter or digit, and contain up to 128 characters drawn from ASCII letters, digits, `.`, `_`, `:` and `-`. Feature tools continue to take their own `expectedRevision` values where required.

- A committed keyed call returns `{status: "committed", operationId, action, expectedMapRevision, revision, result}`. `result` contains the original tool output (up to 1 MiB of UTF-8 JSON). SQLite commits the map and receipt together. An oversized result rejects and rolls back the write.
- If you lose the response, retry with the same tool, ID, arguments and expected map revision, or call `get_mutation_receipt` with the ID. Either path can return the original receipt offline, including after a Runtime restart. While a receipt is retained, using its ID with a different tool, arguments or expected map revision fails. Object member order is ignored. IDs are scoped to the authorized map session.
- Receipts last for the most recent 64 commits in that session, counting camera, local and history writes as well. `status: "unknown"` means the receipt may have expired or the operation may never have committed. An expired retry with its original revision fails the revision check. Use a fresh ID for each new write and keep the original revision for retries. Failed and in-flight operations have no committed receipt.
- Coverage includes Viewer-backed camera, layer, feature and batch writes. `save_analysis_layer`, undo/redo, edit reviews and analysis workflows keep their existing contracts. A fresh keyed Viewer-backed call needs a hydrated Viewer that advertises receipt support. [`execute_map_batch`](docs/map-batch.md) also uses committed receipts and works offline. Older persistence-capable Viewers continue to accept unkeyed calls. Unkeyed and transient calls retain their original result format.

The Runtime adds the receipt table to the existing SQLite format on first open. Before upgrading, take a consistent backup as described above. To roll back, stop the Runtime, pause keyed clients and restart the previous version on the same database. The previous version can read and write the saved map and history. Resume keyed retries only with the receipt-aware Runtime, using the original ID and map revision.

Local acceptance test (requires `agent-browser` on `PATH` and installed Chromium):

```sh
npm run build:control-plane && npm run build:openlayers
node products/openlayers-mcp/scripts/smoke-session-persistence.mjs
```

This test uses random loopback ports, fresh browser sessions, two temporary SQLite databases (map and control) and generated test keys. It imports and edits real GeoJSON through MCP and the Viewer, closes Chromium, restarts the Runtime, and verifies the restored map, including a rendered custom stroke. It compares the freshly restored Viewer’s downloaded GeoJSON with the offline MCP export, and checks same-name session isolation across two real Spaces, undo/redo, stale/repeated operations, offline access and the opt-in/opt-out boundary. No existing database, remote service, deployment or user browser profile is used.

For the P1–P3 workflows, run the combined acceptance test from the suite root (no control-plane build needed):

```sh
npm run build:openlayers
node products/openlayers-mcp/scripts/smoke-p123.mjs
```

The test serves a temporary Viewer copy, a local tile catalog and generated colored tile fixtures. It exercises local file import, real table and vertex edits, and checks actual rendered colors and restored layer order/opacity. It compares polygon selection, statistics and area results through the public MCP interface. It does not contact a live GIS provider.

## Default layer tree: OpenLayers only

**Standalone:** build/start just OpenLayers. Set `OPENLAYERS_DEFAULT_LAYERS_PATH` to a private JSON file readable by its Runtime, **outside Viewer assets and any public directory**. Leave both control environment variables unset. Omit the file setting to run with no default tree. In Docker, mount this one file read-only. Neither Cesium nor a control service is required.

```json
{
  "product": "openlayers",
  "schemaVersion": 1,
  "nodes": [{
    "kind": "group", "id": "planning", "name": "规划图层",
    "children": [{
      "kind": "layer", "id": "parcels", "name": "宗地",
      "visible": true, "opacity": 0.7,
      "source": {"kind": "wms", "url": "/gis/wms", "layers": "survey:parcels", "version": "1.3.0"}
    }]
  }]
}
```

Use stable IDs. IDs are unique within one tree; names may repeat. The example relative source URL must resolve from the **Viewer** origin, not the control plane; configure the GIS route at your reverse proxy. Supported profiles: XYZ or TMS (`{y}` or `{-y}`), tiled WMS 1.1.1/1.3.0, and KVP WMTS with explicit matrix IDs on the existing 256px EPSG:3857 grid. Raster URLs are visible to the authorized browser: use public/same-origin tile endpoints with no embedded credentials, bearer tokens, queries or fragments.

**Managed:** configure both `MCP_CONTROL_URL` and `MCP_CONTROL_ADAPTER_TOKEN` for this Runtime. Save and **publish** the OpenLayers tree in the control console. Only admitted OpenLayers managed Viewer sessions receive the published revision on their existing WebSocket. No new public catalog endpoint, service credential or Cesium dependency is introduced. An ordinary unscoped legacy Viewer cannot read it. A new Viewer with no successful publication does **not** substitute the standalone file, even on control outage. A previously validated publication can remain visible during a transient outage while Viewer authorization remains valid; explicit withdrawal or rejection clears it.

The Viewer refreshes every 15 seconds while configured, or immediately with **默认图层 → 刷新** (brief throttling applies). Folders group the ordered leaves. Defaults render above the base map and below personal layers; personal opacity/visibility changes survive same-tab reload by stable ID, and ↺ restores the published value. Publishing or removing defaults never writes to a map session, replaces a same-ID personal layer, creates undo history, or changes MCP `list_layers`. The pre-existing `/business-layers.json` is a separate *manual-add* source catalog, not a fallback for default layers.

Browser-only standalone acceptance (from suite root after building OpenLayers, requires Chromium + `agent-browser`):

```sh
node products/openlayers-mcp/scripts/smoke-p123.mjs --default-layers-only
```

## MCP over stdio

```bash
npm run mcp:stdio:openlayers
```

The stdio process also starts the local Runtime HTTP/WebSocket endpoint used by the browser Viewer. Logs are written to stderr; stdout is reserved for MCP messages.

For an MCP client using stdio, configure the command as the absolute path to the Monorepo root `node_modules/.bin/tsx` and pass the absolute path to `products/openlayers-mcp/apps/runtime/src/stdio.ts` as its argument. Do not launch the stdio process and `npm run dev` simultaneously on the same Runtime port. For HTTP clients, use `http://127.0.0.1:9110/mcp?sessionId=default` while `npm run dev` is running.

## Production build

From the suite root, build the independent image with `docker build -f products/openlayers-mcp/Dockerfile .`. Set `OPENLAYERS_AUTH_TOKEN` for the container (non-loopback binding), and configure the public Viewer origin/origins.

```bash
npm install
npm run build:openlayers
npm run start -w @openlayers-mcp/runtime
```

In production the Runtime also serves `apps/viewer/dist` at `/`, so one process provides the Viewer, MCP endpoint, and WebSocket gateway. The default production Viewer origin is the Runtime origin. For a remote deployment, set the externally reachable `OPENLAYERS_VIEWER_ORIGIN` and `OPENLAYERS_VIEWER_ORIGINS`; build the Viewer with `OPENLAYERS_RUNTIME_ORIGIN` set to the public Runtime origin (or leave it empty to use the same origin).

## Architecture

```text
AI Agent
   │ MCP (stdio / Streamable HTTP)
   ▼
apps/runtime ───── WebSocket ───── apps/viewer
   │                                  │
   ▼                                  ▼
packages/map-core              packages/openlayers-adapter
   ▲                                  │
   └──────── packages/map-contracts ──┘
```

- `map-contracts`: transport-neutral command schemas and shared types.
- `map-core`: engine-independent GeoJSON and domain invariants.
- `openlayers-adapter`: the only package that imports OpenLayers.
- `apps/runtime`: MCP tools, HTTP endpoints, WebSocket command broker, and session routing.
- `apps/viewer`: browser UI and OpenLayers map.

Geographic data is stored and exchanged as WGS84 longitude/latitude and GeoJSON. The adapter converts to EPSG:3857 for rendering. Stable layer and feature IDs belong to the domain, not OpenLayers objects.

## Scope

- Map view inspection and navigation.
- Marker, polyline, polygon, and GeoJSON layers.
- Layer listing, visibility, removal, and single-layer GeoJSON export.
- Area selection and geodesic measurement.
- MCP App resource for embedding the interactive Viewer.
- Browser connection status and explicit command timeout/failure semantics.

Optional durable SQLite sessions and bounded content undo/redo are implemented as described above. Bounded Shapefile ZIP ingestion, catalog rasters and regional vector analysis are supported as described above. FileGDB, arbitrary remote data URLs, named history checkpoints, 3D analysis and global/geodesic overlays are not included.

