# MCP Suite

通用 MCP 插件管理与托管运行平台。业务插件独立维护在 MCP App 仓库，
不参与本仓库的构建与部署。

## 边界

- apps/control-plane：注册表、授权、Space、MCP 聚合网关、应用网关、插件发布和运行编排。
- packages/control-contracts、share-contracts、control-client：版本化控制协议与客户端。
- packages/plugin-sdk：插件身份、构建合同、签名离线包与调用 SDK。
- packages/sqlite-file-backup：通用 SQLite 快照工具。

Cesium、OpenLayers、Modra、PPT 的业务源码、Viewer、容器和插件 Manifest
属于 MCP App。本平台通过签名包、SDK 和 HTTP/MCP 协议接入插件，不依赖插件源码。

## 开发

```sh
npm ci
npm run build:all
npm run test:all
npm run typecheck:all
npm run dev:control-plane
```

发布 SDK 到一个新的本地制品目录（不会上传）：

```sh
npm run sdk:pack -- /absolute/new/sdk-release
```

发布目录包含版本化 npm tarball 和 SHA-256 清单。MCP App 通过这些制品更新依赖，
不复制平台公共包源码。插件打包由 SDK 和插件仓库负责，平台负责验签、导入、资源、
启停、升级及回滚。详见 [架构](docs/architecture.md)、[插件平台](docs/plugin-platform.md)
和[独立插件交付](docs/plugin-platform-native-projects.md)。
