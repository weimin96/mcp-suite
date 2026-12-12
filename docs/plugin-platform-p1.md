# 插件平台 P1：资源、版本、许可与离线交付

## 运行方式

控制面保持单实例 SQLite 注册表。容器运行时仅在显式设置
`MCP_CONTROL_PLUGIN_DOCKER_ENABLED=1` 后启用，连接本机 Docker Engine 28+
的 Unix socket；远程 MCP 继续使用原来的远程登记方式。Docker socket 等价于主机管理权限，
不得暴露给插件。当前容器管理方案要求控制面原生运行在 Docker 宿主机上。

### 自动资源分配

启用 `MCP_CONTROL_MANAGED_RESOURCES=1`，配置 32 字节加密主密钥
`MCP_CONTROL_PLUGIN_MASTER_KEY`（64 位十六进制），提前安装管理员批准的 PostgreSQL 16
与 Redis 7 镜像。默认 `postgres:16-alpine`、`redis:7-alpine`，可分别通过
`MCP_CONTROL_POSTGRES_IMAGE`、`MCP_CONTROL_REDIS_IMAGE` 指定本地镜像引用。
资源服务不自动拉取镜像。生产建议固定镜像摘要，避免升级数据库版本时绕过迁移流程。

Manifest 可声明：

```json
{"resources":{"services":["postgres","redis"],"storage":{"mountPath":"/data"}}}
```

只为缺少绑定的声明资源自动分配独立实例、网络与持久卷；PostgreSQL 插件账户不是
superuser，Redis 使用独立 ACL 账户。凭据在创建资源前加密写入 SQLite，不通过 API
返回。应用读取 `MCP_RESOURCE_POSTGRES_URL`、`MCP_RESOURCE_REDIS_URL`、
`MCP_RESOURCE_DATA_DIR`。资源网络不向宿主机发布数据库端口。不同插件不共用
数据库容器、Redis 实例或凭据。这是独立实例隔离，并非多租户共享数据库池。

也可在停用状态下预绑定管理员已分配的独立外部账户；平台不修改外部服务 ACL，
由运维保证外部账户实际权限及数据库网络可达。外部资源密码更新保留 resourceId，
不允许覆盖绑定为另一账户。托管资源凭据由平台管理。启停、版本切换和注销不删除
资源卷；注销后旧账户和卷保留，重新注册生成新 owner，不自动复用旧资源。
资源容器停用后保留，重新启用时恢复。当前不提供自动清理、资源迁移或数据库逻辑备份，
不能以控制面 SQLite 快照代替业务数据备份。

### 插件发布与仓库

签名包包含 `package/plugin-manifest.json`，采用 gzip ustar。容器清单须固定镜像 SHA-256。
发布者使用 `scripts/plugin-package.mjs keygen <existing-key-directory>` 创建 Ed25519 密钥，
用 `node scripts/plugin-package.mjs <package-directory> <private-key.pem> <new-package.json>`
签名。控制面设置 `MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS` 为受信任的 SPKI DER base64
字符串数组。签名私钥只在发布方保存。

可直接导入签名包或用 `node --import tsx scripts/plugin-catalog.mts <new-directory> <signed-package.json...>`
生成静态仓库。该命令同样需要可信公钥配置。静态目录含 `index.json` 和
`<plugin-id>/<version>` 签名包文件；使用独立 HTTPS 服务发布，控制面配置
`MCP_CONTROL_PLUGIN_REGISTRY_URL`，可选 `MCP_CONTROL_PLUGIN_REGISTRY_TOKEN`。
无令牌的回环 HTTP 仅用于本机开发。目录元数据仅用于发现，导入时服务端校验包签名、
插件 ID、版本和目录摘要，不跟随重定向。

版本为不可变记录。先导入当前版本签名包与目标版本，停用插件并等待确认停止，
然后切换版本。相容的配置合同、资源合同、运行时类型及 owner、API Key、数据保留；
不相容合同拒绝切换。切换后显式启用并检查健康状态。若失败，先停用再选择上一签名版本
回滚。此流程不是自动在线升级，也不自动回滚业务数据库 Schema。

### License 和客户交付

`scripts/plugin-license.mjs` 使用发布方的 Ed25519 私钥生成离线签名许可。
控制面使用 `MCP_CONTROL_INSTALLATION_ID`、`MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY`、
`MCP_CONTROL_PLUGIN_LICENSE_FILE` 或内联许可配置；首次进入许可模式后持久记录。
授权限制在服务端启用、运行和 MCP 网关校验，许可无效不会删除数据。
远程产品自己的直接访问入口必须同时通过其部署授权，不能把平台授权当成主机级 DRM。

```sh
node scripts/plugin-delivery.mjs build /absolute/new-bundle
node scripts/plugin-delivery.mjs verify /absolute/new-bundle
```

交付目录为镜像归档、Compose、安装脚本和 SHA-256 清单，不含工程仓库、签发私钥。
清单是损坏检测，不是发行方身份签名；应由受信任交付渠道发送整个归档。
在客户安装目录预置权限受限的 `.env` 与容器可读的 `license.json`，进入交付目录执行
`./install.sh install`。以 `MCP_CONTROL_INSTALL_DIR`、`MCP_CONTROL_COMPOSE_PROJECT` 指定
独立安装目录及 Compose 项目。升级用 `./install.sh upgrade`，会先生成一致性 SQLite 快照；
`./install.sh backup /new/absolute/snapshot.sqlite` 备份注册表；卸载保留数据卷。
必须分别安全保存主密钥及业务数据备份。当前交付 Compose 为远程插件控制面模式；
容器托管模式的客户机部署需按宿主机运行方案配置，尚不包含一键安装。

## 验证入口

```sh
npm run build:all
npm run test:all
npm run typecheck:all
node --import tsx --test test/plugin-license.test.ts
node --import tsx scripts/smoke-plugin-resources.mts
node scripts/smoke-plugin-container.mjs
MCP_SMOKE_MANAGED_RESOURCES=1 node scripts/smoke-plugin-container.mjs
npm run smoke:ppt
node scripts/smoke-plugin-delivery.mjs
```

Docker smoke 使用唯一 fixture owner 和 Compose 项目，清理其专属资源。PPT MCP
当前提供文本/列表、比例和主题，产物内存缓存 10 分钟、单文件不超过 256 KiB。
不支持复杂模板编辑或长期产物存储。验收结果应区分 XML 文件有效性、真实 MCP 调用、
容器启动、浏览器交互以及实际客户机部署。
