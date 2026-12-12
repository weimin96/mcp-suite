# 平台运行治理

## 运行协调和事件

控制库 schema 14 增加运行观测表和按插件分页的事件记录。协调任务最大并行数
为 8，按轮转顺序调度。观测写入必须匹配登记实例 owner 及 revision；历史状态
不作为重启后的路由授权。控制面仍然独占运行协调锁，重启后重新核对实际容器和
健康状态。管理写入冻结不阻止运行观测记录。

`GET /api/admin/plugins/:id/history?limit=50&before=<seq>` 返回最近一次持久化观测
和逆序事件。事件在 SQLite 事务内记录登记、意图、资源绑定、授权、版本、升级及
运行变化，不保存凭据和请求体。保留最近 20,000 条记录，不等同于不可篡改的审计
日志；现有共用管理员密钥也无法区分具体操作人员。

`GET /api/admin/plugin-resources?state=retained&limit=100` 可发现已注销登记保留的
资源分配。游标使用 nextCursor。清单不包含连接密钥，不自动释放资源或删除数据。

## 网关治理与服务账户

聚合工具发现最多并行 4 个插件，每插件常规 MCP 请求上限 16。5 秒的会话内
工具发现缓存总量不超过 256 KiB，复用前及返回前重新检查插件权限和运行代际。
发现失败通过结果 _meta 中的 mcp-suite/discoveryFailures 返回；所有可用目标
均失败时返回明确错误。连续两次发现失败进入 15 秒冷却期，冷却结束允许单次
半开探测。熔断只影响工具发现，不自动重试或重放有副作用的工具调用。

新跨插件调用凭据默认 24 小时，可设置 60 秒至 30 天，并可配置具体工具：

```json
{"sourceId":"example.source","targetId":"example.target","ttlSeconds":3600,"tools":["lookup"]}
```

工具级凭据只能初始化、列出或调用所授权工具、ping 和结束会话，不能访问资源、
任意 RPC 或事件流。旧版凭据保持原范围与期限，管理员应主动撤销并重新签发。
服务账户仍使用静态 Bearer 凭据，未实施工作负载证明和运行代际自动换发。

## 独立应用网关

可选部署配置（示例域名）：

```sh
MCP_CONTROL_PUBLIC_ORIGIN=https://admin.example.com
MCP_CONTROL_APPLICATION_ORIGIN=https://apps.example.net
```

应用域名应使用独立注册域，DNS 通配符及 TLS 证书由部署方配置。反向代理将
`*.apps.example.net` 指向控制面，保留原始 Host、WebSocket Upgrade，并不得把
请求回退至管理站点。配置的应用来源不能包含管理后台。HTTP 仅适用于可信内网，
不能提供 TLS 的传输机密性；HTTPS 使用 Secure、HttpOnly、host-only 会话 Cookie。

点击后台打开应用时，签发 60 秒有效的一次性票据，交换为 30 分钟会话。每个插件
使用独立域名，按实例与 revision 校验访问权；停用、升级、许可失效后不再接受
访问，现有 WebSocket 定期复核（5 秒）。应用域名的路径不会路由到管理后台。
支持普通 HTTP、静态资源、应用自身 Cookie、同源 API 和 WebSocket 隧道；不自动
注入管理员或插件上游 MCP 密钥，不代理跨来源重定向或外部 SSO。上游 Cookie
去除 Domain，应用仍需负责其业务身份认证与业务授权。反向代理日志需遮蔽
/__suite__/exchange/ 后的短期票据。配置未启用时保留原独立应用地址逻辑。

## 制品下载网关

插件清单可声明：

```json
{"artifacts":{"path":"/artifacts","keyHeader":"x-ppt-artifact-key"}}
```

客户端 GET /api/plugins/{pluginId}/artifacts/{filename}，携带普通插件访问
Bearer 凭据和 x-mcp-artifact-key 取件凭据。不接受任意路径、跨插件凭据、查询参数
或上游重定向。返回 attachment，最大 64 MiB，流式传输；真实文件仍由插件管理。
PPT MCP 0.2.1 增加制品合同，保留旧独立 Runtime 接口和原有数据存储格式；
更新部署须生成对应版本签名包。既有清单不能由平台静默覆盖。

## 验证

```sh
npm run build:all
npm run test:all
npm run typecheck:all
node scripts/smoke-plugin-admin.mjs
node scripts/smoke-plugin-ppt.mjs # Run in MCP App
MCP_SMOKE_SIGNED_UPGRADE=1 MCP_SMOKE_PRIVATE_NETWORK=1 node scripts/smoke-plugin-container.mjs
```

应用网关集成测试通过真实本地 HTTP 与 Upgrade 字节转发验证 Host、票据、会话、
重定向和禁用边界。客户域名、TLS 和完整原有产品浏览器业务链路须在部署环境
单独验收。共享资源池自动分配、配置/数据迁移协议、独立高权限 Runner、异机恢复
和完整 MCP 聚合 Tasks/Progress 尚不在本次交付范围。

## P1 资源池、可逆迁移与恢复点（schema 15）

- `MCP_CONTROL_RESOURCE_POOL_KINDS=postgres,redis` 启用选定类型的共享池。通过管理员 API
  `POST /api/admin/plugin-resource-pool` 登记已经由 DBA 创建的独立账户：
  PostgreSQL 使用独立数据库与角色；Redis 需要独立 ACL 用户及 `namespace`
  （例如 `p_12345678:`），插件通过 `MCP_RESOURCE_REDIS_PREFIX` 获得键前缀。
  请求字段为 kind、endpoint、credential、namespace（仅 Redis）。endpoint 不包含密码。
  平台不持有共享实例的超级管理员凭据，不创建外部账户，也不验证任意外部实例的完整 ACL
  策略；部署方必须禁用不安全的默认账户并校验最小权限、禁止 Redis 全局命令和跨库连接。
  `GET /api/admin/plugin-resource-pool` 返回脱敏池清单。账户在同一事务中分配，
  池耗尽失败关闭，不自动切换到独立实例。注销后的账户保留归属，不自动回收或删除数据。
  池管理目前使用管理员 API，插件资源详情识别共享池绑定。
- 签名清单可声明 `configMigration: {fromVersion: "1.0.0", rename: {OLD_KEY: "NEW_KEY"}}`。
  只支持一对一、保持类型/约束/默认值的可逆字段迁移，禁止重命名平台保留凭据字段。
  切换和配置迁移位于同一 SQLite 事务中；密钥重新加密，回滚执行逆映射。
- 托管 Compose 默认设置 `MCP_CONTROL_UPGRADE_BACKUP_DIR=/var/lib/mcp-control/checkpoints`；
  直接启动时需显式配置私有绝对目录。升级停止旧容器后，在切换签名版本前生成带
  SHA-256 的冷备份，恢复点目录记录在升级状态；备份失败不切换版本。外部/共享数据库
  需要部署方独立备份及迁移，当前自动备份不覆盖它们，启用此策略时拒绝相应自动升级。
  版本回滚不自动覆盖业务数据卷，避免删除新产生的数据；恢复需显式执行。恢复点由
  管理员按存储容量及留存策略维护，不自动删除。
- `plugin-data-backup restore-portable <registry.sqlite> <plugin-id> <directory>`
  用于恢复复制到另一宿主机的同一登记实例。先停用源插件及控制面，生成数据卷备份与
  SQLite 快照，安全迁移主密钥、对应镜像及签名许可配置。目标不得存在该实例容器或
  数据卷，数据库中的原 daemon 身份必须与备份匹配。所有数据卷校验与恢复完成后才
  事务更新资源的 daemon 身份和运行 revision。外部/共享资源不支持物理迁移。
  实际测试使用真实 Docker 数据卷、模拟不同源 daemon 身份，尚需异机部署验收。
- 聚合 MCP 新增标准静态资源和 Prompts 的独立发现及调用，按插件命名空间隔离，
  校验来源与授权；MCP Apps UI 资源保持兼容。仍不支持聚合资源模板、Progress、
  Tasks 或通用服务端推送。
- 运行协调拆出 ContainerReconciler。Docker Socket 权限尚未拆到独立 Runner；
  当前 private/outbound 模式不提供逐目标出口白名单。

专项命令：

```sh
node --import tsx scripts/smoke-plugin-pool.mts
node --import tsx scripts/smoke-plugin-resources.mts
MCP_SMOKE_SIGNED_UPGRADE=1 MCP_SMOKE_PRIVATE_NETWORK=1 node scripts/smoke-plugin-container.mjs
```

## P1 独立 Runner 与固定目标出口

托管离线 Compose 现在包含 control-plane 和 runner 两个服务。仅 Runner 挂载 Docker
Unix socket；Runner 使用 `network_mode: none`，以受限 IPC 协议在共享私有 Unix socket
上提供操作。控制面保留 HTTP 入口、注册表、主密钥和许可校验，Runner 不需要管理员 API
密钥和插件主密钥。两者仍共享控制库卷，Runner 重新读取登记身份、运行代际、期望状态、
签名清单与资源归属。控制面将本次启动所需的配置值和托管资源凭据通过本机 IPC 传递，
不提供 Docker argv、shell、任意挂载或任意目标地址执行接口。Runner 与控制面同 UID
并共享控制库，因此这是 Docker Socket 权限拆分，不是对恶意宿主机管理员或完全失陷
控制面的绝对隔离。Unix socket 所在目录必须为当前运行用户所有且权限 0700，socket
权限 0600。维护时先停用相关插件，再停止控制面和 Runner。旧的单进程直接 Docker
模式仍可显式使用；配置 Runner socket 后不会降级到直接 Docker 模式。

非 Compose 的部署可以分别启动：

```sh
# 两个进程设置相同的 MCP_CONTROL_SQLITE_PATH 和 MCP_CONTROL_RUNNER_SOCKET。
# Runner 独占 Docker socket 访问权限并配置可信签名者、资源镜像及备份目录。
node apps/control-plane/dist/plugin-runner.js
# Control Plane: MCP_CONTROL_PLUGIN_DOCKER_ENABLED=1，设置 Runner socket。
node apps/control-plane/dist/main.js
```

私有容器网络的固定 TCP 出口由部署管理员配置（以下 IP 为示例）：

```sh
MCP_CONTROL_PRIVATE_EGRESS='{"example.plugin":[{"listenPort":19090,"targetIp":"10.12.3.4","targetPort":443}]}'
```

插件须声明 `permissions.network=private`；访问 `mcp-egress:19090` 将转发到唯一
配置目标。每插件最多 16 条规则，监听端口 1024–65535；目标使用精确 IPv4 地址与端口，
不支持 DNS 动态解析、CIDR、任意 CONNECT 或 SOCKS，不允许回环、链路本地等保留目标。
代理为非 root、只读、无 Linux capabilities 的容器，只加入当前插件的内部网及专属
出站网，不发布宿主机端口。未配置出口的 private 模式仍完全禁止直接出站。配置
白名单但未使用 private 模式的插件会被拒绝运行。更改出口策略前应先停用相关插件，
更新两个进程的部署配置后再启用；策略哈希发生变化时协调器替换代理，取消旧监听。
固定 TCP 转发不解析应用协议，允许目标上的 API 权限、TLS 校验、服务器端代理与
DNS 隧道等威胁仍需部署方负责。当前 private 模式仍不直接挂载托管数据库，需独立
评估并配置获准服务端点，不将普通 outbound 模式视为网络白名单。

专项真实 Docker 验收：

```sh
MCP_SMOKE_ISOLATED_RUNNER=1 MCP_SMOKE_SIGNED_UPGRADE=1 MCP_SMOKE_PRIVATE_NETWORK=1 node scripts/smoke-plugin-container.mjs
MCP_SMOKE_ISOLATED_RUNNER=1 MCP_SMOKE_MANAGED_RESOURCES=1 node scripts/smoke-plugin-container.mjs
node --import tsx scripts/smoke-plugin-egress.mts
```

独立进程验收覆盖控制面不能连接配置的 Docker socket、Runner 生命周期、拒绝任意
操作与错误代际、真实业务调用、签名升级、冷备份及失败回滚、数据库和缓存凭据轮换。
出口验收覆盖实际 Docker 内部网络、批准目标、拒绝直接连接与非批准端口、替换策略
和删除旧代理。托管 Compose 配置验证只给 Runner 挂载 Docker socket；真实客户 Linux
Compose 安装与宿主机权限部署仍需专项验收。共享账户回收、业务数据迁移及 MCP
资源模板、Progress、Tasks 仍为后续工作。

## P1 聚合 MCP 高级协议

- `resources/templates/list` 聚合上游资源模板，生成独立命名空间，绑定插件、当前会话
  和运行代际。支持 RFC 6570 简单变量表达式（每模板最多 8 个不同变量），不支持保留
  字符展开、explode、前缀修饰、动态 URI authority、路径分隔符或双重编码。
  不支持的模板通过 discoveryFailures 返回诊断；只有当前会话发现的模板可以读取。
- 工具调用的 `_meta.progressToken` 转发至上游。仅在同一 POST 响应的 SSE 内转发
  匹配 token、单调递增的 progress，最多 128 条，重新检查授权和运行代际。
  不支持独立 GET 推送、事件重放、通用服务器通知或客户端能力回调。
- Tasks 为 MCP 2025-11-25 的旧版兼容协议（当前仓库 SDK 的 schema 标记为 deprecated，
  不提供完整任务运行时）。仅在该协议和上游明确声明 `tasks.requests.tools.call`
  时转发任务化工具调用；支持 `tasks/get`、`tasks/result`、上游声明的
  `tasks/cancel`。任务 ID 在会话内重新映射，最多 64 个，生命周期不超过会话
  期限及上游 TTL，隔离授权和运行代际。 `tasks/list` 是本会话已观察到的任务
  状态，不查询所有上游全局任务；用 `tasks/get` 获取最新状态。
  不提供任务持久化、重启续接、跨会话查询、自动取消或任务状态通知。
  真实 HTTP fixture 覆盖相同上游任务 ID 的隔离、调用与结果映射、拒绝跨会话读取、
  进度 token 过滤与模板参数校验；不是第三方生产任务服务兼容性验收。

## P1 短期调用租约、数据版本合同与归档凭证（schema 16）

### 运行代际登记凭据

跨插件授权接口 `POST /api/admin/plugin-call-grants` 新增可选 mode：
`direct`（默认，兼容原有调用密钥）或 `lease`。lease 必须明确 tools，源插件
已启用，管理员取得一次性展示的 mcpenroll_ 登记凭据。登记凭据本身不接受 MCP
调用，绑定源登记 owner/revision；旧代际凭据失效后须重新登记，不自动延续权限。

服务端调用 `POST /api/plugin-call-leases`，以登记凭据作为 Authorization Bearer，
请求 JSON `{"ttlSeconds":60}`。可签发 30–300 秒的 mcpcall_ 租约，不能超过
父授权期限。使用返回的 key 调用原有明确目标 MCP 路径。租约继承工具范围，
绑定源及目标 owner/revision，并要求两者可用；停用、升级、注销、撤销和代际变化
后拒绝使用。目标重新启用后可重新兑换；源代际变化必须由管理员重新登记。
每登记凭据最多 8 个同时有效的租约，全局最多 4096 个。到期及失效租约在兑换时
清理；仅保存散列，响应不缓存。旧 direct 密钥保留原行为。登记凭据仍是需要安全
分发的 Bearer 密钥，不是容器证明、mTLS 或 SPIFFE 身份，尚无自动注入和更新机制。

### 数据结构升级门禁

可选签名清单字段：

```json
{"dataSchema":{"writeVersion":2,"readVersions":[1,2]}}
```

writeVersion 和 readVersions 使用正整数，读取集合必须包含自身写入版本。
`GET /api/admin/plugins/:id/releases/:version/data-plan` 返回数据合同评估。
新旧版本都没有合同则保留旧升级兼容行为；一方缺失合同或双方不能读取对方
写入版本时拒绝普通切换与自动升级。双方互相兼容但写入版本不同，必须通过
托管容器自动升级流程，并在切换前建立真实冷备份恢复点。远程、外部/共享资源
及无可用备份配置的场景拒绝此类自动升级。切换及补偿回滚均重验签名与合同。
声明反映发布者承诺，不能证明实际应用读写逻辑。破坏性数据迁移、业务迁移脚本
执行、现有无合同版本的可信基线建立仍需专用流程。回滚不会自动覆盖业务数据卷。

### 保留资源归档凭证

`POST /api/admin/plugin-resources/:resourceId/archive-receipt` 接收 owner、
archiveRef（外部归档编号，不含 URL）、sha256（小写十六进制）、bytes（正整数）。
仅已注销且归属匹配的资源可登记。相同请求幂等，冲突凭证拒绝覆盖。保留资源
库存接口返回登记信息与归档时间；凭证标记 verified:false，表示管理员提供的
外部证据，不代表平台已读取、验证或恢复归档。不会删除资源、改变原归属、
自动重用账户或释放数据卷。此接口不是数据删除/回收授权。

专项验证命令：

```sh
MCP_SMOKE_ISOLATED_RUNNER=1 MCP_SMOKE_SIGNED_UPGRADE=1 MCP_SMOKE_DATA_SCHEMA=1 MCP_SMOKE_PRIVATE_NETWORK=1 node scripts/smoke-plugin-container.mjs
```

数据结构版本切换专项使用签名 fixture、真实数据卷冷备份和故障回滚，
不模拟通用业务数据库结构迁移。

## P1 SDK 调用租约续期与实际归档校验（schema 17）

- SDK 新增 `createLeasedPluginCaller`。同目标复用调用对象，按需兑换短期租约；
  剩余有效期不足本次调用超时时提前换票。同一对象的并发兑换合并为一次。
  响应有大小限制、拒绝重定向并校验目标 ID，失败时不自动重放工具。
  close 清除缓存并拒绝后续调用，不取消已经发出的工具请求。
  源运行代际变更后仍须由管理员重新登记并安全分发凭据，不是容器身份认证。
- 归档校验使用管理员配置的私有目录 `MCP_CONTROL_ARCHIVE_DIR`（绝对路径，
  例如已有控制面数据卷中的 /var/lib/mcp-control/archives，需提前建立权限 0700
  的目录）。管理员将实际归档文件以 archiveRef 为文件名放入该目录；
  API `POST /api/admin/plugin-resources/:resourceId/verify-archive` 流式核对
  文件长度及 SHA-256，禁止任意路径、符号链接、硬链接和非常规文件，不解包。
  每实例最多两个并行校验、120 秒读取超时；配置目录及文件应仅由可信管理员维护。
  成功记录 archiveVerifiedAt 和审计事件；历史校验时间不表示文件当前未变化，
  不验证归档业务内容是否可恢复，不产生资源释放或删除授权。
- 管理后台提供保留资源分页、凭证登记、实际校验和最近校验时间。
  保留资源仍保留原账号和数据，不能根据摘要校验结果直接重新分配。
- P1 核心运行治理已具备独立验证闭环。通用不可逆数据迁移器、自动外部账户回收、
  工作负载证明及自动登记凭据分发不是本阶段已交付能力。真实 Linux 客户部署与
  两台独立宿主机恢复仍须在对应环境验收；保持既有失败关闭策略。

专项验收：`npm run test:control-plane`（真实 HTTP、SDK 续期和临时文件校验）
及 `node scripts/smoke-plugin-admin.mjs`（独立临时控制面与浏览器）。
