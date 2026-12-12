# MCP Suite

一个 Monorepo，承载三个独立 MCP 产品和一个共享控制面。统一源码组织与依赖管理，不合并产品领域内核、运行时或发布生命周期。

## 产品

- `products/modra`：参数化三维建模、项目和几何内核。
- `products/cesium-mcp`：Cesium 3D 地图、场景和浏览器 Runtime。
- `products/openlayers-mcp`：OpenLayers 2D 地图、图层和浏览器 Runtime。
- `apps/control-plane`：跨产品 API Key、授权、注册与运行监控（迁移阶段建设）。

## 公共包

- `packages/map-connection`：Cesium / OpenLayers 共享的连接、授权客户端、Viewer Ticket、ACK 与浏览器重连策略。
- `packages/control-contracts`：控制面产品标识、请求/响应 Schema 与 Runtime 状态 DTO（迁移阶段建设）。

## 源码基线

- Modra：导入 `modra` 仓库提交 `513559d2797f5a91fd993e2ff039e9cacc316e3f`。该提交基于本地 `edbe621`，包含候选控制面与地图授权实现；原仓库在导入时 `main` 相对 `origin/main` 领先 60 个提交，未改动。
- Cesium MCP：导入 `cesium-mcp` 仓库提交 `7f5c7e3b2f622dc900504a5d0d890aab4466a91d`。该提交基于 `2afbf66`，包含统一地图控制接入；原仓库未改动。
- OpenLayers MCP：导入 `/mcp/openlayers-mcp` 当时完整未提交工作区。该目录尚无 Git 提交，导入文件清单为其全部 38 个非构建、非依赖文件；原工作区未改动。
- Map Connection：导入 `/mcp/mcp-map-connection` 当时的独立源码目录。该目录不是 Git 仓库；其 `src/` 源码与 Cesium 及 OpenLayers 生成快照的 SHA-256 一致。

## 开发

在根目录执行 `npm install` 后，使用以下命令独立开发、构建和验收：

| 产品 | 开发 | 构建 | 测试 | 类型检查 |
|---|---|---|---|---|
| Modra | `npm run dev:modra` | `npm run build:modra` | `npm run test:modra` | `npm run typecheck:modra` |
| Cesium MCP | `npm run dev:cesium` | `npm run build:cesium` | `npm run test:cesium` | `npm run typecheck:cesium` |
| OpenLayers MCP | `npm run dev:openlayers` | `npm run build:openlayers` | `npm run test:openlayers` | `npm run typecheck:openlayers` |

根目录统一维护唯一 `package-lock.json`。产品构建脚本只构建自身及其公共包依赖，不触发其他产品构建。

系统边界、状态归属、兼容策略和迁移验收见[架构决策与迁移](docs/architecture.md)。

## 插件接入

Modra、Cesium MCP 和 OpenLayers MCP 提供远程插件 manifest 示例。登记和运行状态验收沿用各产品独立部署与原控制面授权，步骤见 [P0 插件接入与回滚](docs/plugin-platform.md)。本机可用 [DBHub SQLite 验收](docs/plugin-platform-dbhub.md) 验证外部插件的 MCP 调用与撤权。
