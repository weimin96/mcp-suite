# 默认图层树发布

## 用户目标与入口

管理员在控制台 `/admin/default-layers` 为 Cesium/OpenLayers 编辑产品默认图层树，保存 draft、发布或回滚；Viewer 连接后加载已发布版本，并保留用户级 marker/visibility override。整库恢复到较早快照后，管理员需要轮转目录代次，运行中的 Runtime 才会接受恢复出的版本。

源码依据：`apps/control-plane/src/default-layer-routes.ts`、`default-layers.ts`、`sql/004-catalog-epoch.sql`、`apps/control-plane/test/default-layers.test.ts`、`apps/control-plane/test/catalog-epoch.test.ts`、`packages/control-contracts/src/index.ts`、`packages/control-client/src/index.ts`、`products/cesium-mcp/packages/cesium-mcp-runtime/src/viewer-script-default-layers.test.ts`、`products/openlayers-mcp/apps/runtime/src/default-layers.test.ts`、`scripts/smoke-default-layer-trees.mjs`、`docs/default-layer-trees.md`。

## 最小验证路径

```bash
npm run test:control-plane
npm run smoke:control
node scripts/smoke-default-layer-trees.mjs
```

脚本使用真实 Chromium、临时控制面/SQLite、loopback 瓦片 fixture 和临时 Viewer。检查草稿不自动发布；两个产品可独立发布/回滚；Viewer 实际请求对应版本的 XYZ/TMS、WMS GetMap、WMTS GetTile；发布更新后刷新可见，回滚后旧版本恢复；用户 marker 和 visibility override 不丢失；SQLite/control-plane 重启后 published head 保留。

若脚本在 `Runtime.evaluate` 处超时，通常不是产品故障，而是 macOS 上 Chrome 因临时 profile 访问钥匙串而阻塞。用 `CHROME_PATH` 指向一个在真实 Chrome 后附加 `--use-mock-keychain` 的包装脚本即可重跑，不需要更换浏览器构建；在未重跑前不要记为通过。

## 权威状态与假成功

- SQLite 中 draft、published head 和目录代次是发布权威状态；Viewer 当前加载版本、实际网络请求和绘制像素是客户端观察。HTTP 受理、管理台显示“已保存”或图层树 JSON 可读取都不能单独证明 Viewer 已更新。
- Runtime 读取端点在响应头 `X-MCP-Catalog-Epoch` 报告全库代次，正文仍严格为 `{revision,tree}`；无已发布版本返回 204 且同样带代次头，404（产品未配置）和 401/403（凭据判定）不带。
- 同一代次内 revision 只增不减，较小 revision 一律按回退拒绝；代次变化表示管理员声明旧代次不再权威，此时恢复库中的任意 revision 都成为当前发布。
- 代次轮转是管理写入：只有管理员凭据可调用，冻结状态下返回 409，且不会修改草稿、发布历史或 Key。

## 验证状态

- **source-confirmed**：草稿/发布/回滚合同、代次表与响应头传播、`POST /api/admin/default-layers/epoch/rotate` 的管理员/冻结约束、control-client 的代次比较与回退保护、两产品默认图层加载入口。
- **pass（main `9e47c4a`，2026-12-10，本工作树实测）**：`catalog-epoch.test.ts` 覆盖响应头与正文结构、204/404/401/403 的头边界、冻结时轮转 409、整库恢复到旧快照后运行中 reader 先拒绝再随轮转收敛、v3→v4 升级，全部通过（包含在 `test:control-plane` 14/14 内）。
- **pass（main `9e47c4a`，2026-12-10，真实 Chromium）**：`node scripts/smoke-default-layer-trees.mjs` 5 项 PASS，覆盖单产品控制、两个真实 Viewer 渲染不同发布、发布更新与产品内回滚、用户 marker/visible override 保留、SQLite/控制面重启后 published head 保留。直接用本机 Google Chrome 159 时脚本会在首次 `Runtime.evaluate` 处超时（临时 profile 触发 macOS 钥匙串阻塞）；用 `CHROME_PATH` 指向附加 `--use-mock-keychain` 的同一 Chrome 包装脚本后 5 项全 PASS，因此该超时属于环境配置问题，不是产品失败。
- **not-run**：`smoke-default-layer-trees.mjs` 没有单独断言代次轮转后的 Viewer 刷新；该行为由 `control-client` 和 `catalog-epoch` 的 HTTP 场景覆盖，真实浏览器确认代价较高，暂不声称已跑。
