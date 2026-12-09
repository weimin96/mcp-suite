# Cesium Runtime

## 用户目标与入口

AI/用户通过 MCP `/mcp` 操作绑定的 Cesium Viewer，创建/编辑场景实体和图层、导出 GeoJSON，并在浏览器重连或 Runtime 重启后恢复会话。`--port` 对应 MCP Streamable HTTP；`CESIUM_WS_PORT` 对应 Viewer HTTP/WebSocket 服务。

源码依据：`products/cesium-mcp/packages/cesium-mcp-runtime/src/`、`products/cesium-mcp/packages/cesium-mcp-bridge/src/`、`products/cesium-mcp/scripts/scene-history-restart-smoke.mjs`、`products/cesium-mcp/scripts/control-browser-smoke.mts`、`products/cesium-mcp/docs/architecture.md`。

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

## 权威状态与假成功

- 文件 snapshot/asset store 或配置的 Redis 持久化层保存权威会话/资产状态；Redis 模式必须有单写者 lease 与 fencing。
- `flush` 完成、HTTP 成功响应、浏览器事件 ACK、Viewer 恢复完成是不同边界。持久化失败必须返回明确错误，不能先 ACK 再异步写失败。
- 重启后要核对 checkpoint lineage、资产字节、当前 fork、Run 幂等记录和 Viewer 重建；仅验证 Runtime 进程启动不够。
- 默认 `test:all` 会跳过 3 个真实 Redis 集成用例，除非显式设置 `CESIUM_TEST_REDIS_PORT`。

## 验证状态

- **source-confirmed**：MCP/Viewer 会话绑定、文件/Redis persistence、资产和场景恢复入口。
- **runtime-confirmed（main revision `11797ba58cdd1eb9bd359b8f8112f4b257343eb0`）**：全仓测试、独立产品验证中的 Runtime 重启、默认图层真实 Chromium 场景通过；main 的 3 项真实 Redis 集成仍为 skipped。
- **runtime-confirmed（未合并候选 worktree）**：EISDIR 故障注入、临时 Redis 3/3、真实进程重启和 Chromium Viewer smoke 通过；但该候选 `typecheck:cesium` 有 3 处 `Error.cause`/ES2020 lib 错误，不能合并，也不能标为 main 已通过。
