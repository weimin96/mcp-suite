# OpenLayers Runtime

## 用户目标与入口

用户在 OpenLayers Viewer 中连接空间数据、执行 WFS/本地分析、编辑图层、提交审核并恢复历史状态。Runtime 的 MCP HTTP 入口为 `/mcp`；Viewer 是独立浏览器入口。

源码依据：`products/openlayers-mcp/apps/runtime/`、`products/openlayers-mcp/apps/viewer/`、`products/openlayers-mcp/packages/openlayers-adapter/`、`products/openlayers-mcp/packages/local-review/`、`products/openlayers-mcp/docs/`。

## 最小验证路径

```bash
npm run test:openlayers
node scripts/verify-independent-products.mjs all
node scripts/smoke-default-layer-trees.mjs --openlayers-only
```

检查空间分析和 WFS 查询只访问授权 Space；SQLite 写入后重新读取仍一致；审核状态和 provenance 与已提交版本对应；Runtime 重启后版本、运行历史和 session 恢复；Viewer 的 WFS/WMS/WMTS 请求与实际绘制结果一致。

## 权威状态与假成功

SQLite committed rows、版本/provenance、review ledger 和持久化 session 是权威状态。浏览器收到命令、MCP 返回受理或 Viewer 暂时显示旧图层，都不能替代重读 SQLite 和重启恢复验证。编辑提交与 Viewer resync 是不同完成边界。

## 验证状态

- **source-confirmed**：Runtime/Viewer、空间适配器、review ledger 和 SQLite session store 边界。
- **runtime-confirmed（main revision `11797ba58cdd1eb9bd359b8f8112f4b257343eb0`）**：全仓测试、独立产品验证和默认图层真实 Chromium smoke 通过；独立验证包含 WFS、本地分析、审核和 SQLite 恢复场景。
