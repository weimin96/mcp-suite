# Cesium Runtime

## 用户目标与入口

AI/用户通过 MCP `/mcp` 操作绑定的 Cesium Viewer，创建/编辑场景实体和图层、导出 GeoJSON，并在浏览器重连或 Runtime 重启后恢复会话。`--port` 对应 MCP Streamable HTTP；`CESIUM_WS_PORT` 对应 Viewer HTTP/WebSocket 服务。

源码依据：`products/cesium-mcp/packages/cesium-mcp-runtime/src/`（`runtime-app.ts`、`runtime-session-tools.ts`、`runtime-scene-http.ts`、`viewer-script-connection.ts`、`viewer-script-core.ts`、`browser-session-readiness.ts`、`error-cause.ts`）、`packages/cesium-mcp-bridge/src/`、`scripts/scene-history-restart-smoke.mjs`、`scripts/control-browser-smoke.mts`、`docs/architecture.md`。

## 最小验证路径

```bash
npm run build:cesium
npm run test:cesium
npm run typecheck:cesium
```

再从 `products/cesium-mcp` 目录执行：

```bash
node scripts/scene-history-restart-smoke.mjs
node --import tsx scripts/control-browser-smoke.mts
```

若启用 Redis，另按项目级 SKILL 的临时 Redis 说明执行 `redis-single-writer.integration.test.ts`。

## 相机命令与保存确认

相机类命令（`flyTo`、`setView`、`zoomToExtent`、`loadViewpoint`、`setSceneMode`）分两步完成：

1. bridge 返回成功表示相机已在 Viewer 中应用，`cameraApplied` 只表达这一步。
2. Viewer 随后发送 `view.changed` 并等待匹配的会话事件 ACK，才表示视角已保存到会话。

连接已断开、会话正在恢复、通知发送失败或 ACK 无效时，MCP 调用返回 `{success:false, cameraApplied:true, viewSaveStatus:'unconfirmed', error}`。这是部分成功：相机已动，但持久化未确认。调用方不能把它当作保存成功，也不能只重试相机跳转；应在连接稳定后重新保存同一视角或核对会话 revision。事件 ACK 要求 `accepted:true` 且 `eventId` 匹配，迟到或缺失的确认不会被当成成功。

## Viewer 就绪与撤权提示

Runtime 在 Viewer WebSocket 建立后发送 `session.readiness`，阶段为 `restoring`、`ready`、`failed`（`browser-session-readiness.ts`）。Viewer 侧状态依次为：

- `socket-open`：WebSocket 已连通，但恢复尚未确认，不等于可用；旧 Runtime 不发送就绪通知时停在该状态。
- `restoring`：正在回放会话；`ready`：回放完成，可执行命令；`failed`：回放失败，页面提示并允许重连。
- `replaced`：连接被新连接接管（close code 4001），不自动重连；`restricted`：授权结束（1008），提示撤权。

只有当前 socket 的 readiness 通知有效；旧连接的迟到通知、以及恢复 ACK 之后的过时通知都必须被忽略。

## 权威状态与假成功

- 文件 snapshot/asset store 或配置的 Redis 持久化层保存权威会话/资产状态；Redis 模式必须有单写者 lease 与 fencing。
- `flush` 完成、HTTP 成功响应、浏览器事件 ACK、Viewer 恢复完成是不同边界。持久化失败必须返回明确错误，不能先 ACK 再异步写失败；浏览器事件在 `flushScene()` 成功后才回 `accepted`，失败时回 JSON-RPC 错误并要求用同一 `eventId` 重试。
- 重启后要核对 checkpoint lineage、资产字节、当前 fork、Run 幂等记录和 Viewer 重建；仅验证 Runtime 进程启动不够。
- `socket-open` 不等于 `ready`，`cameraApplied` 不等于已保存，`success:true` 的相机 bridge 结果也不等于视角已写入会话。
- 默认 `test:all` 会跳过 3 个真实 Redis 集成用例，除非显式设置 `CESIUM_TEST_REDIS_PORT`。

## 验证状态

- **source-confirmed**：MCP/Viewer 会话绑定、文件/Redis persistence、资产和场景恢复入口、相机确认与就绪阶段状态机、4001/1008 处理。
- **pass（main `9e47c4a`，2026-12-10，本工作树实测）**：`npm run test:cesium` 904 passed / 3 skipped。相关文件包含 `viewer-script-connection`（旧 Runtime 停在 socket-open、恢复失败后重连、4001/1008、相机 ACK 超时/无效/重连、文件写入失败时返回 unconfirmed）、`runtime-persistence-integration`（EISDIR 故障注入后浏览器事件与 HTTP 写入回错误并可重试）、`browser-session-readiness`、`bound-session-integration`。
- **not-run**：真实 Chromium 下的就绪阶段文案、4001 接管提示和相机 unconfirmed 回显。本轮未运行 `control-browser-smoke.mts` 或 Viewer 浏览器脚本；上述行为由 VM/真实 WebSocket 测试和源码确认覆盖。
- **skipped**：`redis-single-writer.integration.test.ts` 3 项仍跳过。本轮未启动临时 Redis，不能记为通过；此前在临时 Redis 上的 3/3 结果不属于当前 main 的可复现证据。
