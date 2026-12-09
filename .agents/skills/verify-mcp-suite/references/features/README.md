# Feature Map

| Feature | 用户任务 | 主要验收入口 | 当前覆盖 |
|---|---|---|---|
| [迁移前后基线](migration-baseline.md) | 比较拆分仓库与单仓迁移后的业务保持情况 | `test:all`、`typecheck:all`、`build:all`、三类隔离 smoke | main 迁移后基线 runtime-confirmed；迁移前为 prior-reported |
| [控制面授权与监控](control-plane.md) | 创建/轮换/撤销产品 Key，隔离 Space，查看 Runtime 状态 | `test:control-plane`、`test:control-client`、`test:map-connection`、`smoke:control` | main 授权链路 runtime-confirmed；候选 UI 乱序修复另见基线说明 |
| [默认图层发布](default-layer-trees.md) | 编辑草稿、发布/回滚默认图层并验证 Viewer 更新 | `smoke:control`、`smoke-default-layer-trees.mjs` | main 真实 Chromium runtime-confirmed |
| [OpenLayers Runtime](openlayers-runtime.md) | 编辑/分析/审核空间数据并在重启后恢复 | `test:openlayers`、`verify-independent-products.mjs all` | main SQLite/WFS/浏览器路径 runtime-confirmed |
| [Cesium Runtime](cesium-runtime.md) | 操作场景、持久化资产与会话、重启恢复 | `test:cesium`、Redis integration、restart/browser smoke | main 文件/浏览器路径 runtime-confirmed；main Redis integration 默认跳过 |
| [Modra Runtime](modra-runtime.md) | 管理项目版本、分叉、恢复和导出 | `test:modra`、`verify-independent-products.mjs all` | main HTTP/MCP、历史和导出 runtime-confirmed |
| [独立构建与容器](independent-delivery.md) | 单独构建/启动控制面及三个产品 | `build:all`、`verify-independent-products.mjs all`、四个 Dockerfile | main 独立构建与本地容器启动 runtime-confirmed |

覆盖状态仅描述文档中明确列出的场景，不代表所有功能、生产部署或所有外部依赖均已验收。
