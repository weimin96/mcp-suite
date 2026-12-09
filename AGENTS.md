# MCP Suite 工程约束

## 产品边界
- `products/modra`、`products/cesium-mcp`、`products/openlayers-mcp` 是三个独立产品，保留各自领域模型、Runtime、Viewer、持久化、配置和发布生命周期。
- 产品之间禁止直接依赖、导入源码或共享运行时状态；跨产品能力只能通过 `packages/` 中明确的公共合同和基础设施包实现。
- `apps/control-plane` 是跨产品控制面，负责平台级 API Key、授权、产品注册和运行状态聚合；不得依赖任何一个产品的业务内核。
- `packages/map-connection` 是地图连接公共源码唯一权威位置。浏览器只能导入浏览器入口，Node Runtime 只能导入服务端入口。
- `packages/control-contracts` 只放跨产品控制面 DTO、Schema 和产品标识，不放 Modra 建模领域类型。

## 构建与发布
- 根目录是唯一 npm Workspace 和 package-lock 权威位置；禁止在产品目录维护独立锁文件。
- 每个产品必须提供独立的 dev、build、test、typecheck 和容器构建入口；产品发布互不强制联动。
- 共享包变更必须触发其所有消费者的构建与测试，但不自动部署产品。
- Docker build context 使用仓库根目录，Dockerfile 仍按产品独立维护。

## 迁移与安全
- 迁移期间旧仓库只读；不覆盖旧工作树，不擅自推送、部署或修改线上服务。
- 不导入密钥、`.env`、运行数据、node_modules、构建产物和本机绝对路径。
- API Key、签票、会话隔离与运行时授权语义在重构时必须保持；任何失败不得回退到旧鉴权路径。
- 数据迁移必须具备备份、兼容性检查和可执行回滚步骤；新旧控制面不得并发写同一注册表。

## 验证
- 报告必须区分实现、构建、测试、真实浏览器验收、提交、部署状态。
- 不伪造测试结果；失败项先定位并修复，不能通过跳过或放宽断言掩盖。
