# 默认图层树发布

## 用户目标与入口

管理员在控制台 `/admin/default-layers` 为 Cesium/OpenLayers 编辑产品默认图层树，保存 draft、发布或回滚；Viewer 连接后加载已发布版本，并保留用户级 marker/visibility override。

源码依据：`apps/control-plane/src/default-layer-routes.ts`、`apps/control-plane/test/default-layers.test.ts`、`products/cesium-mcp/packages/cesium-mcp-runtime/src/viewer-script-default-layers.test.ts`、`products/openlayers-mcp/apps/runtime/src/default-layers.test.ts`、`scripts/smoke-default-layer-trees.mjs`、`docs/default-layer-trees.md`。

## 最小验证路径

```bash
npm run test:control-plane
npm run smoke:control
node scripts/smoke-default-layer-trees.mjs
```

脚本使用真实 Chromium、临时控制面/SQLite、loopback 瓦片 fixture 和临时 Viewer。检查草稿不自动发布；两个产品可独立发布/回滚；Viewer 实际请求对应版本的 XYZ/TMS、WMS GetMap、WMTS GetTile；发布更新后刷新可见，回滚后旧版本恢复；用户 marker 和 visibility override 不丢失；SQLite/control-plane 重启后 published head 保留。

## 权威状态与假成功

SQLite 中 draft 与 published head 是发布权威状态；Viewer 当前加载版本、实际网络请求和绘制像素是客户端观察。HTTP 受理、管理台显示“已保存”或图层树 JSON 可读取都不能单独证明 Viewer 已更新。

## 验证状态

- **source-confirmed**：控制面发布/回滚合同和两产品默认图层加载入口。
- **runtime-confirmed（main revision `11797ba58cdd1eb9bd359b8f8112f4b257343eb0`）**：`smoke:control` 与 `smoke-default-layer-trees.mjs` 的本地真实 Chromium/SQLite 场景通过。
