# OpenLayers Runtime

## 用户目标与入口

用户在 OpenLayers Viewer 中连接空间数据、执行 WFS/本地分析、编辑图层、提交审核并恢复历史状态。Runtime 的 MCP HTTP 入口为 `/mcp`；Viewer 是独立浏览器入口。启用 SQLite 会话后，Viewer 支持的持久写入可以用 `operationId` + `expectedMapRevision` 重试并查询回执，编辑按能力协商走增量提交。

源码依据：`products/openlayers-mcp/apps/runtime/`（`mcp-server.ts`、`command-broker.ts`、`mutation-operation.ts`、`session-store.ts`、`session-application.ts`）、`products/openlayers-mcp/apps/viewer/src/`（`session-channel.ts`、`feature-patch.ts`、`main.ts`）、`products/openlayers-mcp/packages/map-contracts/src/`、`packages/map-core/src/`（`layer-patch.ts`、`feature-patch.ts`、`attribute-patch.ts`）、`packages/openlayers-adapter/`、`packages/local-review/`、`products/openlayers-mcp/scripts/smoke-p56.mjs`。

## 最小验证路径

```bash
npm run test:openlayers
node products/openlayers-mcp/scripts/smoke-p56.mjs
node scripts/verify-independent-products.mjs all
node scripts/smoke-default-layer-trees.mjs --openlayers-only
```

检查空间分析和 WFS 查询只访问授权 Space；SQLite 写入后重新读取仍一致；审核状态和 provenance 与已提交版本对应；Runtime 重启后版本、运行历史和 session 恢复；Viewer 的 WFS/WMS/WMTS 请求与实际绘制结果一致。`smoke-p56` 需要 `agent-browser` 和已构建的 `apps/runtime/dist`、`apps/viewer/dist`，使用临时目录、loopback 端口和独立浏览器 session。

## 持久写入的三个完成边界

1. **MCP 已受理**：请求进入 Runtime 并派发到 Viewer。返回前必须等 Viewer 提交结果；MCP 返回 200 或命令已发送都不代表已提交。
2. **SQLite 已提交**：`session_commit`、`session_view_commit`、`session_layer_patch`、`session_feature_patch` 在同一事务内写入版本并推进 `revision`。带 `operationId` 时提交与回执写入同一事务。
3. **回执可查**：`get_mutation_receipt{operationId}` 返回 `{status:'committed',…}`，或在离线、重启后仍能读到该回执。`status:'unknown'` 只表示回执不在保留窗口内或从未提交，不是失败结论。

`operationId` 与 `expectedMapRevision` 必须成对出现，只对启用 SQLite 的会话、且 Viewer 在 ready 握手中声明 `mutationResult` 时可用。相同 ID 但工具、参数或 `expectedMapRevision` 不同会被拒绝；同一 ID 的重试返回原回执；结果超过 1 MiB 时提交和回执一起回滚。回执按会话隔离，保留最近 64 次提交（相机、本地编辑和历史写入也计入该窗口），过期后重试会因 revision 不匹配失败。`save_analysis_layer`、撤销/重做、审核和分析工作流保留原有合同，不支持 `operationId`。未启用 SQLite 时工具表和结果格式保持旧行为，不注册 `get_mutation_receipt`。

## 增量提交与整图快照

Runtime 在 `session_sync` 中声明 `viewCommit`、`layerPatch`、`featurePatch` 三个能力，Viewer 只对已声明的能力使用对应通道；旧 Viewer 会忽略这些字段并继续发送整图快照，旧 Runtime 不声明能力时新 Viewer 也回退整图。增量通道都不是相机提交：相机由用户操作后的 `session_view_commit` 单独保存，MCP `set_view` 仍是完整写入。

- 相机：`session_view_commit` 只更新视图和 revision，图层文档与历史不变；视角导航不单独产生撤销步。
- 图层元数据：`session_layer_patch` 覆盖 `set_layer_visibility`、`set_layer_opacity`、`move_layer`、`set_layer_field_style`；提交只带元数据补丁，Runtime 返回权威图层摘要，Viewer 将其合并回已水合的要素文档。
- 要素内容：`session_feature_patch` 覆盖 `insert_feature`、`update_feature_properties`、`replace_feature_geometry`、`delete_feature`、`apply_batch_attributes`，补丁操作限定为 `insert`、`properties`、`geometry`、`delete`、`attributes`。
- 其他持久写入（图层增删、GeoJSON 图层导入、marker/polyline/polygon、`set_view`、分析结果保存等）仍提交整图快照。补丁写无法表达该编辑时，Viewer 同样回退整图；不要假设未列出的工具已增量化。

判断增量是否生效：`get_runtime_status` 的 revision 应随补丁递增；`session_sync` 应带对应能力位；旧 Viewer/旧 Runtime 组合下数据仍一致，只是提交体积回到整图。

## 权威状态与假成功

SQLite committed rows、版本/provenance、review ledger、持久化 session 和 `ol_mutation_receipt` 是权威状态。浏览器收到命令、MCP 返回受理、Viewer 暂时显示旧图层或回执可查，都不能替代重读 SQLite 和重启恢复验证。编辑提交、Viewer resync 和回执查询是不同完成边界；查询到 `unknown` 不能推断写入失败，`committed` 也不能证明 Viewer 已渲染。

## 验证状态

- **source-confirmed**：Runtime/Viewer、空间适配器、review ledger、SQLite session store、回执表与保留窗口、四类提交通道和能力协商边界。
- **pass（main `9e47c4a`，2026-12-10，本工作树实测）**：`npm run test:openlayers` 217/217。包含 `mutation-receipts`（4）、`layer-patch`（6）、`feature-patch`（9）、`view-commit`（2）、`session-store`（21）、`session-channel`（14）等，使用真实 HTTP MCP、真实 SQLite、真实 WebSocket 与模拟 Viewer。覆盖中断响应后的单次提交、跨进程重启回执、旧 Viewer 回退整图、旧 Runtime 能力缺失、陈旧 revision/未知图层拒绝和临时模式不暴露回执工具。
- **pass（main `9e47c4a`，2026-12-10，真实 Chromium）**：`node products/openlayers-mcp/scripts/smoke-p56.mjs` 3 项 PASS，覆盖大图层分页/统计、重启后缓冲渲染与下载 provenance、几何与批量属性编辑。该脚本走的是旧整图提交路径，不单独断言新增量通道。
- **not-run**：真实 Chromium 下走 `session_layer_patch` / `session_feature_patch` / `session_view_commit` 的端到端路径。当前增量通道只有集成测试和 Viewer 单测覆盖（模拟 Viewer 或真实 Runtime + 测试通道），没有浏览器级证据。
- **not-run**：`verify-independent-products.mjs all` 与 `smoke-default-layer-trees.mjs --openlayers-only` 未在本 revision 重跑；后者在默认图层 smoke 中以 `CHROME_PATH` 跑过单产品控制阶段，见[默认图层树](default-layer-trees.md)。
