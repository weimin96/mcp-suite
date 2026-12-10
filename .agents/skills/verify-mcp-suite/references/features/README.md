# Feature Map

| Feature | 用户任务 | 主要验收入口 | 当前覆盖 |
|---|---|---|---|
| [迁移前后基线](migration-baseline.md) | 比较拆分仓库与单仓迁移后的业务保持情况 | `build:all`、`typecheck:all`、`test:all`、`smoke:control` | main `9e47c4a` 本轮实测通过；容器、独立产品脚本、Cesium Redis 和监控浏览器实验为 not-run |
| [控制面授权与监控](control-plane.md) | 创建/轮换/撤销产品 Key，管理 Space，查看 Runtime 状态 | `test:control-plane`、`test:control-client`、`test:map-connection`、`smoke:control` | main `9e47c4a` 测试与 smoke 通过（14/13/10、10 项 PASS）；监控页浏览器实验 not-run |
| [默认图层发布](default-layer-trees.md) | 编辑草稿、发布/回滚默认图层，整库恢复后轮转代次 | `smoke-default-layer-trees.mjs`、`test:control-plane` | main `9e47c4a` 真实 Chromium 5 项 PASS（需 `CHROME_PATH`）；代次轮转的浏览器侧 not-run |
| [OpenLayers Runtime](openlayers-runtime.md) | 编辑/分析/审核空间数据，带 operationId 重试并查询回执 | `test:openlayers`、`smoke-p56.mjs` | main `9e47c4a` 217/217 与 smoke-p56 通过；增量补丁的浏览器级路径 not-run |
| [Cesium Runtime](cesium-runtime.md) | 操作场景、持久化资产与会话、重启恢复 | `test:cesium`、Redis integration、restart/browser smoke | main `9e47c4a` 904 通过/3 Redis skipped；就绪阶段与相机 unconfirmed 的真实浏览器验证 not-run |
| [Modra Runtime](modra-runtime.md) | 管理项目版本、分叉、恢复和导出，查看工作台投影 | `test:modra`、`smoke-commit-feedback.mjs` | main `9e47c4a` 167/167、Rust 23/23 与工作台浏览器 smoke 通过；cad-kernel not-run |
| [独立构建与容器](independent-delivery.md) | 单独构建/启动控制面及三个产品 | `build:all`、`typecheck:all`、`verify-independent-products.mjs all`、四个 Dockerfile | main `9e47c4a` build/typecheck 通过；独立产品脚本与容器启动 not-run |

覆盖状态只描述各文档明确列出的场景，不代表所有功能、生产部署或所有外部依赖均已验收。结果使用 `pass`、`fail`、`blocked`、`not-run`、`source-confirmed` 区分；源码确认不能当作运行通过。
