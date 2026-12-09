# OpenLayers MCP

An AI-agent-facing 2D GIS MCP service backed by OpenLayers.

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

The Runtime owns MCP, HTTP, WebSocket routing, and session-scoped browser command delivery. The Viewer owns map rendering and interaction. MCP tools fail explicitly when their target Viewer is not connected.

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

Geometry edits are limited to 1 MiB. Replacing XYZ/XYZM with fewer ordinates requires explicit `allowDimensionLoss: true`. Generic GeoJSON/drawing layers may use `null` to clear geometry while retaining the feature; dedicated marker/line/polygon layers must keep their original type. Edits are local to the current Viewer session and not persisted after reload: download/export the layer to keep them.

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

## Initial scope

- Map view inspection and navigation.
- Marker, polyline, polygon, and GeoJSON layers.
- Layer listing, visibility, removal, and single-layer GeoJSON export.
- Area selection and geodesic measurement.
- MCP App resource for embedding the interactive Viewer.
- Browser connection status and explicit command timeout/failure semantics.

Durable session persistence, SHP ingestion, richer drawing/editing workflows, history checkpoints, and advanced GIS visualizations are subsequent milestones. They are not claimed as implemented by the initial scaffold.

