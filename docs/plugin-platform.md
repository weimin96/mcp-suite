# 插件平台 P0

P0 的三产品接入沿用 Modra、Cesium MCP 和 OpenLayers MCP 的独立部署。控制面登记各自的远程 MCP、应用和健康探测入口，并协调启用状态。原产品继续持有业务数据并沿用自己的授权链路。各产品可以独立启用、验收和停用。

旧 Space、旧 API Key 和产品授权仍来自原控制面。网关只能从服务端受信任的映射确认插件与旧产品的对应关系，并用原产品授权校验旧 Key。Manifest、插件 ID、请求头和插件 Key 都不能授予旧产品身份。P0 验收登记、远程运行状态和单插件 MCP 网关工具发现，原 MCP、Viewer 和票据入口继续提供服务。外部插件单独使用插件 Key。

## 产品 manifest 与环境变量

模板位于 [apps/control-plane/plugins](../apps/control-plane/plugins)。模板中的 `.invalid` URL 是占位符，注册前应使用 CLI 渲染成当前环境的实际地址。三个模板采用 `schemaVersion: 1`、`capabilities: ["mcp", "app"]` 和 `runtime.kind: "remote"`。

| 产品 | 插件 ID | 环境变量前缀 | 健康端点 |
| --- | --- | --- | --- |
| Modra | `product.modra` | `MCP_PLUGIN_MODRA` | `/api/health` |
| Cesium MCP | `product.cesium` | `MCP_PLUGIN_CESIUM` | WS/HTTP 服务上的 `/api/status` |
| OpenLayers MCP | `product.openlayers` | `MCP_PLUGIN_OPENLAYERS` | Runtime 上的 `/health` |

每个前缀下配置 `_MCP_URL`、`_APP_URL` 和 `_HEALTH_URL`。填完整 HTTP(S) URL，MCP 路径须以 `/mcp` 结尾，禁止在 URL 中放凭据、查询参数或片段。应用地址须能被使用者的浏览器访问，MCP 和健康地址须能被控制面访问。Cesium 的健康探测使用 WS 服务端口，MCP 使用 HTTP transport 端口。

| 变量 | 用途 |
| --- | --- |
| `MCP_PLUGIN_CONTROL_URL` | 注册 CLI 的管理目标，显式指定 `127.0.0.1` 或 `[::1]`、端口和 HTTP(S) 协议 |
| `MCP_CONTROL_ADMIN_TOKEN` | CLI 使用的管理 Bearer Token，按现有凭据流程注入环境 |
| `MCP_CONTROL_HOST`、`MCP_CONTROL_PORT`、`MCP_CONTROL_SQLITE_PATH` | 控制面的监听配置和注册表路径 |
| `MCP_CONTROL_PLUGIN_MASTER_KEY` | 插件 secret 加密主密钥，32 字节，以 64 位十六进制配置。备份与数据库分开保存，恢复时配对使用 |
| `MCP_CONTROL_PUBLIC_ORIGIN` | 控制面的对外来源，应用入口须使用独立来源 |
| `MCP_CONTROL_PLUGIN_DOCKER_ENABLED`、`MCP_CONTROL_PLUGIN_DOCKER_HOST` | 可选的容器管理开关与本机 Docker socket，三产品远程登记和 DBHub 验收无需开启 |
| `DBHUB_REPO` | 本地验收读取的 DBHub 仓库目录，包含现有 `dist/index.js` 和 `node_modules` |

三产品自己的服务间 Token、运行参数和数据挂载按原有独立部署管理。远程插件可声明 `config` 字段，其 `key`、`type`、可选 `label` 和 `default` 由 manifest 描述。上游服务需要静态 HTTP Bearer Token 时，使用 `MCP_UPSTREAM_TOKEN` 类型 `secret`，将值经配置 API 保存。Cesium 模板要求先保存对应的 `CESIUM_AUTH_TOKEN` 作为 `MCP_UPSTREAM_TOKEN`，用于同源健康检查；服务端仍以原用户 Key 转发旧产品 MCP 调用，不使用服务 Token 替代用户授权。产品旧授权仍走原有产品授权链路。

## 安全迁移与回滚

1. 从已验证的独立发布产物启动各产品，先走现有入口确认旧 Key 的授权范围、Space 归属和 Viewer。升级前为控制面 SQLite 生成一致性快照。保留旧镜像、数据路径、配置和服务间凭据，记录各产品当前 MCP、应用与健康 URL。

   ```sh
   npm run build:control-plane
   node apps/control-plane/dist/snapshot.js "$MCP_CONTROL_SQLITE_PATH" "$CONTROL_SNAPSHOT_PATH"
   ```

   `CONTROL_SNAPSHOT_PATH` 使用尚不存在的绝对路径。演练可使用隔离副本。实际升级复用同一权威控制面数据库，只运行一个写入实例。三个产品仍使用各自原有数据卷。

2. 在本机隔离环境填写上表地址和管理凭据。在控制面服务的启动环境里设置各产品的 `MCP_PLUGIN_*_MCP_URL`，使网关把固定的 `product.<产品标识>` 与可信的旧产品上游 URL 绑定。用 `node apps/control-plane/dist/main.js` 启动控制面后，逐产品预览并登记。首次登记为 `disabled`。Cesium 登记后、启用前，在管理页面填写其健康检查 Token。重跑时，相同 manifest 沿用现有记录和状态，发现差异则报错。脚本也会复查并发创建返回的 409。修正 URL 时，先核实已有登记的归属与影响，再按管理流程替换该条登记。

   ```sh
   (
     set -e
     for product in modra cesium openlayers; do
       node scripts/register-product-plugins.mjs render "$product"
       node scripts/register-product-plugins.mjs register "$product"
     done
   )
   ```

3. 核对 CLI 环境中的 URL 与服务端受信任映射一致。将对应记录显式设为 `enabled`，再运行健康及应用入口检查。先在隔离环境验证旧 Key 的正确授权和跨产品失权，保留原路由承接业务流量。

   ```sh
   (
     set -e
     for product in modra cesium openlayers; do
       node scripts/register-product-plugins.mjs enable "$product"
       node scripts/register-product-plugins.mjs verify "$product"
     done
   )
   ```

   `verify` 轮询 `GET /api/admin/plugins` 直到 `desiredState=enabled` 且 `observedState=ready/running`，并核对应用 URL。需要验证浏览器业务、原有 Viewer Ticket 和旧 Key 使用情况时，继续走各产品原入口及项目验证地图。仅启用、健康检查或查到应用 URL 都不足以切换旧流量。

4. 逐产品执行 `rollback` 停用插件登记，再用旧入口复查原授权和业务。可重复执行，保留登记供检查和重新启用。若仅需回滚接入，使用此步骤即可。

   ```sh
   (
     set -e
     for product in modra cesium openlayers; do
       node scripts/register-product-plugins.mjs rollback "$product"
     done
   )
   ```

   二进制版本回退且旧版无法打开新 schema 时，先停止新旧控制面，再用下列命令从迁移前备份恢复到**新文件**，将原版本指向该文件。复用迁移前配置，验证后再恢复流量。快照后的控制面写入须按原有恢复流程核对。恢复较早快照时按 [默认图层目录代次恢复流程](default-layer-trees.md#整库恢复到旧快照后必须轮转目录代次) 操作。禁止下调 SQLite 的 `user_version` 或让两个版本并发写同一个库。

   ```sh
   node apps/control-plane/dist/snapshot.js "$CONTROL_SNAPSHOT_PATH" "$CONTROL_RESTORE_PATH"
   ```

## 管理和验证入口

管理 API 使用独立管理 Bearer Token。表中 `:id` 为插件 ID，`:keyId` 为插件 Key ID。

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET、POST | `/api/admin/plugins` | 列出登记记录，或提交一个 manifest |
| GET | `/api/admin/plugins/:id` | 查询登记 |
| PUT | `/api/admin/plugins/:id/desired-state` | `{"desiredState":"enabled"}` 或 `{"desiredState":"disabled"}` |
| GET、PUT | `/api/admin/plugins/:id/config` | 读取配置或保存 `{"values":{...}}`，secret 读取仅显示配置状态 |
| GET | `/api/admin/plugins/:id/application` | 获取 `{"url":"..."}` |
| DELETE | `/api/admin/plugins/:id` | 注销已停用的登记 |
| GET、POST | `/api/admin/plugin-keys` | 读取 Key 元数据或用 `{"name":"...","grants":["external.dbhub"]}` 创建外部插件 Key |
| DELETE | `/api/admin/plugin-keys/:keyId` | 撤销插件 Key |

[DBHub 隔离验收](plugin-platform-dbhub.md)覆盖远程 MCP、插件 secret 配置、SQLite 工具查询以及停用和撤权。产品登记脚本自身的存储验证可独立运行：

```sh
node --import tsx --test test/plugin-integration-products.test.ts
```

沿用 [项目验证地图](../.agents/skills/verify-mcp-suite/SKILL.md) 中的控制面及独立产品门禁。回归按受影响发布单元执行，Docker build context 为仓库根目录，各产品的 Dockerfile、版本和发布互相独立。Docker daemon 不可用时，独立容器构建和启动验证应报告为受阻。远程注册、构建通过和容器通过分别记录。生产发布与路由切换需要独立授权和真实验收。

聚合网关支持 2025 Streamable HTTP 的工具发现和工具调用；Cesium 2026-07-28 的无状态协议通过受信任的单插件入口接入。P1 再处理更广的旧路由切换、聚合协议扩展、插件包发布及资源绑定等能力。

P1 资源治理、签名版本、许可和离线交付见 [P1 操作手册](plugin-platform-p1.md)。

P2 插件 SDK、执行引擎、权限和 MCP Apps 见 [P2 操作手册](plugin-platform-p2.md)。
