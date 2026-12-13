# 插件平台 P1：资源、版本、许可与离线交付

## 运行方式

控制面保持单实例 SQLite 注册表。容器运行时仅在显式设置
`MCP_CONTROL_PLUGIN_DOCKER_ENABLED=1` 后启用，连接本机 Docker Engine 20.10+（28 以下须启用 Linux 主机网络防护）
的 Unix socket；远程 MCP 继续使用原来的远程登记方式。Docker socket 等价于主机管理权限，
不得暴露给插件。推荐同机独立 Runner，通过私有 Unix socket 与控制面通信；托管
Compose 不给控制面挂载 Docker socket。宿主机原生启动也可采用该模式。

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
不允许覆盖绑定为另一账户。托管资源凭据由平台管理。停用并确认资源容器停止后，可在资源管理中轮换；新凭据先加密持久化，下次启用时同步 PostgreSQL 账户或替换已停止的 Redis 容器，并验证连接成功后才开放应用服务。数据卷保留；旧凭据失效。不支持运行中无停机轮换。启停、版本切换和注销不删除
资源卷；注销后旧账户和卷保留，重新注册生成新 owner，不自动复用旧资源。
资源容器停用后保留，重新启用时恢复。当前不提供自动清理、在线跨主机迁移或数据库逻辑备份。停机物理备份见下文；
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
回滚。此流程仍可用于手动切换。健康运行的插件可在后台确认业务数据向后兼容后执行自动升级：
停用并等待确认、切换签名版本、启用并等待健康检查。失败自动回滚到原版本；回滚失败保持停用。
升级期间阻止网关调用、其他管理写入和冻结。操作状态持久化，控制面异常重启时将未完成操作标为中断并停用，须人工核对恢复。
自动升级有短时停机，不自动回滚业务数据库 Schema；不兼容的迁移必须单独备份与验证。

### License 和客户交付

`scripts/plugin-license.mjs` 使用发布方的 Ed25519 私钥生成离线签名许可。
控制面使用 `MCP_CONTROL_INSTALLATION_ID`、`MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY`、
`MCP_CONTROL_PLUGIN_LICENSE_FILE` 或内联许可配置；首次进入许可模式后持久记录。
授权限制在服务端启用、运行和 MCP 网关校验，许可无效不会删除数据。后台可导入同一客户、同一安装 ID 且签发时间更新的 Ed25519 签名许可，原子写入私有数据目录的 `plugin-license.current.json`，无须重启。拒绝过期、篡改和旧签名许可；重启后优先读取已续期文件，损坏时不回退到旧引导许可。需将续期文件、许可模式标记及加密主密钥随安装数据安全备份。
远程产品自己的直接访问入口必须同时通过其部署授权，不能把平台授权当成主机级 DRM。

```sh
node scripts/plugin-delivery.mjs build /absolute/new-bundle
node scripts/plugin-delivery.mjs verify /absolute/new-bundle
```

交付目录为镜像归档、Compose、安装脚本和 SHA-256 清单，不含工程仓库、签发私钥。
清单是损坏检测，不是发行方身份签名；应由受信任交付渠道发送整个归档。
打包使用支持 `config --no-interpolate --no-path-resolution --no-normalize --format json`
的 Docker Compose。打包时将旧产品连接变量模板 `deploy/plugin-compatibility.yml`
合入独立的 `compose.yml`，保留待安装时解析的参数，不打入构建者的环境变量或路径。
新插件通过签名 Manifest 和 SDK 接入，无须添加产品环境变量或更改 Compose。

在客户安装目录预置权限受限的 `.env` 与容器可读的 `license.json`。至少设置
`MCP_CONTROL_ADMIN_TOKEN`、`MCP_CONTROL_PLUGIN_MASTER_KEY`、
`MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY`、`MCP_CONTROL_INSTALLATION_ID`，
另设置发行方可信列表 `MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS`。进入交付目录执行
`./install.sh install`。以 `MCP_CONTROL_INSTALL_DIR`、`MCP_CONTROL_COMPOSE_PROJECT` 指定
独立安装目录及 Compose 项目。升级用 `./install.sh upgrade`，会先生成一致性 SQLite 快照；
`./install.sh backup /new/absolute/snapshot.sqlite` 仅备份注册表，目标须不存在，文件系统须支持硬链接；
`./install.sh uninstall` 移除安装服务并保留数据卷。`./install.sh start` 以已安装配置重新
启动并复验，可在修正错误许可、网络或停机维护后使用。

升级前先检查候选 Compose 配置；每个制品使用不同的控制面镜像标签，安装目录
`compose.yml.previous` 仍指向旧镜像。维护窗口内备份并妥善保管主密钥、许可、
SQLite 快照与业务卷。平台升级失败时不要假设新库可由旧程序打开，不自动覆盖数据库；
只有确认 schema 与业务数据兼容、或在隔离环境完成对应快照恢复后，方可切回原制品。
这里的平台升级与下文插件自动补偿回滚是两件事。

## 业务数据停机备份与恢复

在同一 Docker 守护进程、同一插件登记实例和签名版本下，停止目标插件及所有托管资源，
再停止控制面和 Runner。工具取得实际注册表的独占运行锁，拒绝启用、运行中或仍被占用的数据卷。
使用本地 `node:22-bookworm` 辅助镜像（可通过 `MCP_CONTROL_BACKUP_IMAGE` 指定）。
通过 Docker named volume 流式归档 PostgreSQL、Redis 及插件文件卷；归档目录与 SQLite
主密钥均应单独安全保存，备份可能含敏感业务数据。工具检查 SHA-256、大小、资源归属
及业务数据库镜像 ID；备份清单最后生成，防止不完整备份被恢复。

```sh
node apps/control-plane/dist/plugin-data-backup.js backup /absolute/control.sqlite plugin.id /absolute/new-backup
node apps/control-plane/dist/plugin-data-backup.js restore /absolute/control.sqlite plugin.id /absolute/verified-backup
```

若使用托管包，在交付目录执行以下命令。先在管理界面停用目标插件并确认停止；
将下例的安装目录、项目名、插件 ID 和路径换成与本次安装匹配的值。

```sh
export MCP_CONTROL_INSTALL_DIR=/opt/mcp-control MCP_CONTROL_COMPOSE_PROJECT=mcp-control
compose() {
  docker compose -p "$MCP_CONTROL_COMPOSE_PROJECT" --project-directory "$MCP_CONTROL_INSTALL_DIR" \
    --env-file "$MCP_CONTROL_INSTALL_DIR/.env" -f "$MCP_CONTROL_INSTALL_DIR/compose.yml" "$@"
}
compose stop
compose run --rm --no-deps -T runner node dist/plugin-data-backup.js \
  backup /var/lib/mcp-control/control.sqlite plugin.id /var/lib/mcp-control/backup-01
# 只在故障恢复、所有目标卷均缺失且登记实例和版本对应时，单独执行 restore：
# compose run --rm --no-deps -T runner node dist/plugin-data-backup.js \
#   restore /var/lib/mcp-control/control.sqlite plugin.id /var/lib/mcp-control/backup-01
./install.sh start
```

备份命令应输出包含卷数和目录的 JSON；无输出不是成功证据。示例目录位于控制卷，
不是异地备份，须另行安全导出并校验。升级前检查点的绝对目录取自对应升级结果的
`checkpoint`；回滚插件版本不会覆盖业务卷。恢复完成后应重新启用并通过原 Key 读回业务数据。

恢复仅创建尚不存在的目标卷，不清空或覆盖任何已有卷。实际故障恢复前应先安全保全旧卷，
由管理员明确解除已停止容器对目标卷的引用，再处理缺失卷。使用完全相同的数据库镜像和
加密主密钥，恢复后启动控制面并启用插件验收业务数据。外部数据库/Redis 不受该工具管理。
普通 `restore` 是同守护进程的物理恢复，不支持热备或跨版本迁移。换机涉及单独的
`restore-portable` 及源、目标身份校验，见[恢复点说明](./plugin-platform-hardening.md)。

## 完整托管离线包

```sh
node scripts/plugin-delivery.mjs build-managed /absolute/new-managed-bundle <local-plugin-image> ...
node scripts/plugin-delivery.mjs verify /absolute/new-managed-bundle
# 仅在 Docker Desktop 上选用以下独立制品，不能与上面的安装目录混用：
node scripts/plugin-delivery.mjs build-managed-desktop /absolute/new-desktop-bundle <local-plugin-image> ...
node scripts/plugin-delivery.mjs verify /absolute/new-desktop-bundle
```

包内含带 Docker CLI 的控制面镜像、PostgreSQL 16、Redis 7、备份辅助镜像和所指定的
本地插件镜像。发布前须为客户目标 CPU 架构准备镜像。设置安装目录 `.env`，
增加 `MCP_CONTROL_DOCKER_GID`（Docker socket 的数字 GID），可选
`MCP_CONTROL_DOCKER_SOCKET`；需 Linux Docker Engine 20.10+ 与 Compose（28 以下须启用下述主机网络防护）。
仅独立 Runner 挂载 Docker socket，网络模式为 none，不传管理员令牌或主密钥。
控制面经共享 Unix socket 发起操作；双方仍共享控制数据卷，不是互不信任的多主机部署。
标准托管包使用 Linux host 网络，默认管理端口、插件发布端口均绑定回环。
Desktop 包仅将控制面改为 bridge 并在宿主机 `127.0.0.1` 发布管理端口，
显式设置 `MCP_CONTROL_DOCKER_DESKTOP=1`。它只对由 Runner 核验的容器发布端口
使用固定的 `host.docker.internal`，不影响远程插件地址，也不自动在两种模式间切换。

安装验证客户许可，以及**从控制面容器内**到宿主机随机回环发布端口的实际连通性。
探测失败将停止安装服务并保留数据卷，不会更改 Docker Desktop 设置。缺少镜像时报错，
不隐式拉取。Desktop 成功不能代替客户 Linux 目标机验收。

## 运行监控与日志

容器插件详情提供按需采样：应用、PostgreSQL、Redis 的 Docker CPU、内存、网络与块设备 I/O、进程数，以及按归属核验的持久卷占用。远程插件不伪造容器指标；没有运行容器时显示未创建或已停止。磁盘占用由 Docker 实际统计，不代表硬性容量配额，也不提供历史时序监控。

新建和重新创建的应用容器使用 Docker local 日志驱动，单文件 1 MiB、最多 3 个文件。管理端仅授权管理员查询当前容器最近 1–200 行日志，限制返回长度并遮盖已知配置与资源凭据。旧容器采用 none 驱动时需重启以应用新策略。应用日志可能含任意业务敏感信息，脱敏不是通用数据泄漏防护；插件不得主动输出密钥。容器移除后不保留集中日志归档。

## PPT MCP 产物持久化

PPT MCP 0.2.0 的容器镜像声明 `/data` 持久卷，非 root 运行、只读根文件系统。产物及取件凭据哈希存入独立 SQLite 事务；替换容器后，原取件凭据继续有效直至过期。默认持久化保留 7 天，最多 1024 个产物、128 MiB 内容总量，单文件上限 256 KiB；超限明确拒绝。宿主机直接启动可通过 `PPT_MCP_ARTIFACT_DIR` 指定绝对私有目录，未配置时保留原 10 分钟内存模式。不保存明文取件凭据；业务备份可覆盖该数据卷。旧内存产物不会自动迁移。

## 验证入口

```sh
npm run build:all
npm run test:all
npm run typecheck:all
node --import tsx --test test/plugin-license.test.ts
node --import tsx scripts/smoke-plugin-resources.mts
node scripts/smoke-plugin-container.mjs
MCP_SMOKE_MANAGED_RESOURCES=1 node scripts/smoke-plugin-container.mjs
node scripts/smoke-plugin-delivery.mjs
MCP_SMOKE_SIGNED_UPGRADE=1 node scripts/smoke-plugin-container.mjs
node scripts/smoke-plugin-managed-delivery.mjs # Linux host
# 或 node scripts/smoke-plugin-managed-delivery.mjs --desktop # Docker Desktop
node scripts/smoke-plugin-admin.mjs
PPT_SMOKE_IMAGE=mcp-suite/ppt-mcp:0.2.0 node scripts/smoke-plugin-ppt-storage.mjs # Run in MCP App
```

安装和恢复验收使用唯一 fixture owner 和 Compose 项目，清理其专属资源。详见
[交付门禁](./independent-delivery.md)。PPT MCP
当前提供文本/列表、比例和主题，单文件不超过 256 KiB，容器采用上述限额持久化。
不支持复杂模板编辑。验收结果应区分 XML 文件有效性、真实 MCP 调用、
容器启动、浏览器交互以及实际客户机部署。


## 生产签名执行与迁移门禁

商业离线 Compose 默认设置 `MCP_CONTROL_PLUGIN_REQUIRE_SIGNED=1`。宿主机直接启动
时也应显式启用此开关；未启用的开发环境保留手工登记能力。生产模式下，普通插件
必须经过受信任签名包安装；现有 Modra、Cesium、OpenLayers 的兼容登记仅允许明确
配置的旧产品 MCP 地址。远程插件的签名证明的是发布配置，不证明远程进程镜像内容。
启用、健康协调和网关解析均检查当前版本的签名及信任列表。受信任公钥移除或许可
失效后，控制器拒绝路由并停止其托管应用及业务资源；不销毁数据卷，期望状态保留，
合法授权恢复后重新协调。

注册库 schema 13 新增签名、公钥证明字段。旧版本签名包曾经在导入时验签，但未保存
证明，因此不能凭历史摘要伪造证明。升级前备份 SQLite 与密钥，并准备原有版本的签名
包、公钥。通过正常签名包导入接口重新导入相同版本、相同摘要、相同签名者的原包，
才能补齐证明。原先未签名登记的普通插件须为完全一致的现行清单制作可信签名包；
容器清单必须使用不可变镜像摘要，旧可变标签登记需要单独迁移，不可直接覆盖。
切换生产策略前先验证每个插件的可启动性，避免无计划停机。

运行失败的短重试耗尽后进入低频持续恢复（默认 30 秒加抖动），同步升级等待仍有界。
Docker 新建容器默认应用 1 CPU / 512 MiB 配额及独立出站 bridge；已有容器不满足
运行合同会在协调时重建并沿用原数据卷，需纳入维护窗口。私有网络仍保持禁止外部
出站的独立策略；出站 bridge 不是目的地白名单。

专项验收：
```sh
MCP_SMOKE_SIGNED_UPGRADE=1 MCP_SMOKE_PRIVATE_NETWORK=1 node scripts/smoke-plugin-container.mjs
MCP_SMOKE_LICENSE_STOP=1 MCP_SMOKE_MANAGED_RESOURCES=1 node scripts/smoke-plugin-container.mjs
```


### Docker Engine 20.10–27 兼容部署（原生 Linux）

Docker 28 以前的回环端口发布存在同二层网络越界访问问题。不能仅放宽版本检查。
在 Docker 主机安装以下防护服务，保留 Docker 自身的 bridge 隔离、iptables 和资源配额配置：

```sh
sudo install -Dm755 deploy/legacy-docker-guard.py /usr/local/lib/mcp-suite/legacy-docker-guard.py
sudo install -Dm644 deploy/legacy-docker-guard.service /etc/systemd/system/mcp-suite-legacy-guard.service
sudo systemctl daemon-reload
sudo systemctl enable --now mcp-suite-legacy-guard.service
```

防护服务验证实际 Docker 守护进程身份和独立 nftables 表中的两条提前执行的防火墙规则：禁止非 lo 入站的
127.0.0.0/8 流量，阻止转发至 MCP 网桥的新连接及无有效连接跟踪的流量（宿主机访问与已建立的出站连接回包不受影响）。需要主机安装 nftables；不与 Docker、Calico 争抢规则顺序。
它不清空其他防火墙规则。Runner 必须只读挂载 `/run/mcp-suite-legacy-guard`，
Compose 安装设置 `MCP_CONTROL_LEGACY_GUARD_DIR=/run/mcp-suite-legacy-guard`。
每次托管操作核验实时 proof socket；缺失或不匹配时拒绝操作。旧引擎仅支持
outbound 托管网络，不支持要求 isolated gateway mode 的 private 网络。
迁移旧部署之前先停用插件，确认旧 daemon 归属清除且全部数据卷完整备份；
不得直接修改数据库中的 daemon ID。新的旧版 Docker 网桥使用 mcps 前缀，
现存不具备该保护的旧网桥须停用插件后重建，保留数据卷。
