# OpenLayers MCP project rules

- Goal: an AI-agent-facing 2D GIS MCP service with an OpenLayers browser viewer.
- Stack: Node.js 22+, TypeScript, MCP SDK, WebSocket, OpenLayers 10, Vite, Zod.
- Keep the runtime modular-monolithic. Do not add microservices, Kubernetes, or a second map engine without a concrete requirement.
- `packages/map-contracts` owns transport-neutral map commands and schemas; `packages/map-core` owns engine-independent domain validation and state; `packages/openlayers-adapter` is the only package allowed to depend on `ol`.
- `apps/runtime` owns MCP transports, HTTP, WebSocket routing, and session lifecycle. `apps/viewer` owns browser UI and connects to the runtime; it must not implement MCP transport logic.
- Persist geographic coordinates as WGS84 longitude/latitude and GeoJSON. Convert to/from EPSG:3857 only at the OpenLayers rendering boundary.
- Business IDs for layers/features are stable and independent of OpenLayers object IDs. Never expose OpenLayers instances in MCP results or persisted state.
- Browser commands must return explicit success/failure results. A disconnected viewer or timed-out command must not be reported as successful.
- Default ports: Runtime 9110, Viewer 5180. Bind loopback by default; require `OPENLAYERS_AUTH_TOKEN` before binding a non-loopback interface.
- Commands: `npm run dev`, `npm run build`, `npm run typecheck`, `npm test`, `npm run mcp:stdio`.
- Keep the existing `cesium-mcp` repository untouched. Do not commit, push, or deploy unless explicitly requested.
- General engineering workflow: use `project-engineering-playbook` when available; preserve real verification evidence and distinguish implemented from verified behavior.

