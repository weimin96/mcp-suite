# 插件升级、验收与故障恢复

**自动升级有停机窗口。** 服务先关闭业务流量，在新代际完成协议验收及工具兼容性检查后再开放。HTTP 健康、进程启动、持久化的旧 `ready` 和上传成功都不是流量放行依据。已有用户会话不会跨代际迁移，升级或回滚后需重新初始化。

## 发布方合同

原生插件按声明的能力接受验收。可在签名 Manifest 中增加：

```json
{
  "readiness": {
    "requiredTools": ["search"],
    "uiResources": ["ui://search/result"],
    "selfTest": {"method":"GET","path":"/health/readonly","readOnly":true}
  }
}
```

三项均可选。只有 MCP 插件能声明工具和 UI Resource。自检必须是当前插件提供的只读 GET，不能重定向；发布者必须保证该端点无业务写入。平台不执行工具调用、不读取普通文件或提示词正文、不带真实用户 Key 和 Space。沿用用户凭据、没有签名版本与显式验收合同的旧产品适配器保留原健康探测，不把它的结果当作可自动升级的协议证据。

- 声明健康端点时先检查 HTTP 状态。MCP 再执行 `initialize`、`notifications/initialized`，按实际能力分页读取 `tools/list`、`resources/list` 和 `prompts/list`；检查工具名、参数合同、游标和必备工具。校验有总时间、页数、大小和数量限制。
- MCP Apps 对发现和指定的 `ui://` 资源逐项执行 `resources/read`，校验 URI、文档类型与非空内容。Web App 检查独立入口及文档类型；`scoped-v2` 的 MCP 和 Viewer 使用同一临时身份、不同用途的短期签名，每次请求有独立 nonce。
- 比较工具 Schema 时，移除工具、增加必填参数、改变既有属性合同等不兼容变化阻断自动切换。新增可选参数、放宽必填要求可通过。未识别的复杂 Schema 重写按不兼容处理；工具合同摘要和名称变化不等同于业务语义验证。
- 历史包若只有摘要、没有原签名证明，须用同一签名者重新导入字节和清单完全相同的包。不要重新打包同一版本或修改数据库补签。签名者或摘要不同返回 409；存档或清单损坏返回 503，不补写证明。
- 私有仓库拉取、离线镜像载入均在 SQLite 写事务外执行；入库前重新核对原登记所有者、配置修订、升级状态、签名信任和版本唯一性。若等待期间登记被替换或修订已变化，旧操作返回 412。升级期间全局上传入口也会拒绝写入该插件（409）。刷新后确认目标再重新导入，不能直接重放。

## 管理入口

以下路径相对于 `/api/admin/plugins/:id/releases`，均需管理员认证。

1. `GET /overview` 一次读取当前版本、上一版本、发布列表、最近升级和管理快照。下述变更及影子验证带上此快照产生的强 `If-Match: "<owner>:<configRevision>"`；缺失返回 428、过期返回 412。冲突后人工刷新比较，不能用最新标签静默重提旧表单。
2. `GET /:version/upgrade-plan` 与 `GET /:version/data-plan` 返回同一计划。自动升级看 `automaticAllowed` 和 `blockers`，手动切换看 `manualAllowed` 和 `manualBlockers`；数据版本 `status=compatible` 不表示权限、资源、运行时、配置或恢复点也通过。执行时在写事务内重算，客户端结果没有授权效力。
3. 当 `shadowAllowed` 为真，可先 `POST /:version/shadow` 比较签名远程候选和当前代际。它只访问已登记来源，不启动共享生产卷的第二个容器、不改变版本和流量。该预演不能代替正式切换时的再验收，也不是生产流量按比例分流。托管容器宜先在独立临时数据卷和隔离环境验收。
4. `POST /upgrade` 提交 `{"version":"1.2.0","confirmBackwardCompatible":true}`。请求中断或网络超时后先读 `GET /upgrade` 或 `GET /overview`，比对 `operationId`，勿重放。需要手工切换时先确认已停用并停止，再 `POST /:version/activate` 或 `POST /rollback`，之后单独启用。每次变更后重新读取管理快照。

### 可选：工具参数结构回归

在“检查版本 → 参数结构回归”中，每行输入一个工具名和用空格分隔的**字段名**，例如 `search query limit`。无参数时只写工具名。编辑样本后，之前或正在返回的结果不再能启用确认按钮。留空只做原协议验证。

API 沿用 `POST /:version/shadow` 和上文的强 `If-Match`。请求体为空或 `{}` 时不执行样本回归。提供样本时，两个摘要都取自本次 `/overview` 的 `releases[].digest`，按已安装版本和目标版本匹配。下面的占位符需替换为实际的 64 位小写 SHA-256。

```json
{
  "baselineDigest": "<已安装包摘要>",
  "candidateDigest": "<候选包摘要>",
  "samples": [{"tool":"search","fields":["query","limit"]}]
}
```

- 仅接受 JSON，最多 32 KiB，1–32 条样本，每条最多 64 个不重复的字段名。不接受参数对象、值或额外字段。不把样本写入运行记录或发给插件。
- 先后核对签名版本、登记快照和运行代际。两端 MCP 声明的服务名必须相同，版本必须分别对应签名版本；摘要或服务身份不符返回 409。远程服务自报的版本**不是**可执行文件的证明。
- 响应中的 `regression` 包含版本、摘要、代际、`count`、`passed` 及 `failures:[{index,reason}]`（序号从 1 开始）。未声明的工具或字段、缺少必填项、字段或其余合同改变都会报告失败。`compatible` 同时要求完整工具合同兼容、样本全部通过。样本仅检查字段存在性及其合同，不校验具体值或业务结果，也不授予升级权限。

这是**结构验证，不是生产请求回放或按比例灰度**。控制面不从追踪记录还原实参，也不因 `readOnlyHint` 自动执行工具。浏览器验收只在脚本创建的两个隔离 SDK 实例上，分别调用两次固定无写入的 echo，再验证影子检查未产生额外工具调用。真实分流还需为两版建立独立的运行槽、凭据与数据写入边界，按会话固定代际，并具备停流和回退条件；不能把新旧版本同时挂载到同一可写卷。

## 签名双槽只读灰度验收

需要比较实际工具结果时，在**隔离测试环境**运行这条验收轨。它不是生产 `/mcp` 的代理，不修改控制面数据库或上线版本，不接收现网请求、用户 Key 或追踪实参。百分比只作用于本次操作流创建的测试会话，不用于普通读写流量。现网升级仍按上面的停流、验收、回滚流程执行。

### 准备

- 两个已签名的插件发布包（JSON），同一可信 Ed25519 发行者和插件 ID，版本、不可变镜像及本地镜像 ID 均不同。镜像须在本机 Docker 中可按签名摘要解析。命令不拉取镜像。
- 支持独立的 Node MCP 容器：非 root（UID/GID 1000）、声明端口、本地 HTTP、`serverInfo.name` 等于插件 ID，版本与签名包一致。初始化须返回独立 MCP 会话 ID，拒绝无凭据及错误凭据，使用槽位生成的 `MCP_UPSTREAM_TOKEN`。不接受额外配置、外部服务、持久存储、网络授权、跨插件调用、应用或其他挂载。镜像可在 `/mcp-canary-fixture` 预置脱敏只读测试数据，不声明 Docker `VOLUME`。
- 两槽分别使用随机命名、带独占租约标签的本地只读卷和临时凭据，根文件系统只读，无网络、宿主挂载或发布端口。执行器只通过 `docker exec` 访问各自容器的 loopback，检查实际镜像、隔离参数、卷和进程代际。槽位没有真实业务数据写入能力。仅运行自己审查过的可信镜像。
- 从历史**只读**用例人工提取固定、脱敏的回归条件，不复制历史请求。验收清单限 1–16 条。每条显式标注 `readOnly:true`，工具须声明 `readOnlyHint:true`、`openWorldHint:false` 且无破坏性声明。注解本身不授权调用。参数只能是布尔值、安全整数或 `fixture-` 开头的短测试标识；禁止自由文本、路径、嵌套对象和凭据字段。
- `expected` 是人工确认过的单条文本结果的 UTF-8 SHA-256（小写十六进制），不是由本轮响应自动生成。例：下例预期返回 `golden`，不带换行。

```json
[{"id":"known","tool":"lookup","readOnly":true,"arguments":{"id":"fixture-one"},"expected":"dd56de4137951d9c92681b03416ec15f886b4482a27e3a517d32f085244cbe5d"}]
```

```sh
npm run build:contracts
# 配置 MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS（SPKI DER Base64 字符串组成的 JSON 数组）
# 在受信任的签名环境单独执行；私钥文件仅可由本人读取。
MCP_CANARY_SIGNING_KEY_FILE=/private/publisher.pem node --import tsx scripts/plugin-canary.mts sign stable.json candidate.json cases.json reviewed.json
# 执行端只需可信公钥列表、签名计划和本机 Docker；不需要私钥。
MCP_CONTROL_PLUGIN_DOCKER_HOST=unix:///var/run/docker.sock node --import tsx scripts/plugin-canary.mts run reviewed.json
```

### 会话与撤流

启动先核对两版签名、方向、工具合同和每个固定样本的预期结果。任何一项失败都不会开放会话。通过后，每行输入一个 JSON 命令并读取一条响应。不要将此本地操作流直接暴露给普通用户。

| 命令 | 行为 |
|---|---|
| `{"op":"status"}` | 查看两版、清单摘要、状态、计数和当前新会话比例。不返回样本值或工具正文。 |
| `{"op":"traffic","candidatePercent":25}` | 0–100 的整数。按新会话加权，25% 时每四个新会话有一个进候选。设为 0 只停止新流量，不移动旧会话。 |
| `{"op":"open"}` | 返回 `session`、槽位和版本。会话创建后固定到该槽及其 MCP 会话。 |
| `{"op":"sample","session":"<session>","sample":"known"}` | 只执行已签名的固定用例，不能传入参数或任意工具名。 |
| `{"op":"close","session":"<session>"}` | 关闭会话。 |
| `{"op":"rollback"}` | 立即撤销全部候选会话，保留稳定会话，后续新建会话只去稳定版。 |

候选失联、合同漂移、结果不符时，当前操作失败且**不重放**，自动撤销候选会话。稳定版故障时两槽均停止接流，不自动晋升候选。硬回退或隔离后，需退出并重新通过全部验收才能再次调高候选比例。每次进程启动默认为 0%；最多 32 个并存会话、1024 条操作、10 分钟。结束输入、正常退出、SIGINT 或 SIGTERM 时回收本租约的容器与只读卷。

固定验收入口（本地预缓存 `node:22-bookworm`，或设置 `MCP_CANARY_FIXTURE_BASE=node:22-alpine` 使用预缓存的 Alpine 镜像，不访问真实插件）。旧 Docker 的本地构建无 RepoDigests 时，只为这两个一次性夹具校验本机导出归档、配置摘要和架构；不把旧格式当作可分发的 OCI 交付包，也不降低在线 Runner 对 Docker 版本的要求。

```sh
node --import tsx --test apps/control-plane/test/plugin-canary.test.ts
node --import tsx scripts/smoke-plugin-canary.mts
```

在不能安装项目依赖的 Linux 验收机上，可只传两个单文件程序。先在有依赖的独立工作树里构建：

~~~sh
npm run build:contracts
out="$(mktemp -d)"
node_modules/.bin/esbuild scripts/plugin-canary.mts scripts/smoke-plugin-canary.mts \
  --bundle --platform=node --target=node22 --format=esm --out-extension:.js=.mjs --outdir="$out"
(cd "$out" && shasum -a 256 plugin-canary.mjs smoke-plugin-canary.mjs > SHA256SUMS)
~~~

通过可信通道复制该目录的两份 .mjs 及摘要清单，核对来源、摘要、预缓存基础镜像和 Docker 版本后，在验收机专属临时目录运行：

~~~sh
umask 077
sha256sum -c SHA256SUMS &&
  MCP_CONTROL_PLUGIN_DOCKER_HOST=unix:///var/run/docker.sock \
  MCP_CANARY_FIXTURE_BASE=node:22-alpine node ./smoke-plugin-canary.mjs
~~~

Linux arm64、Node 22.24.0、Docker Engine 20.10.7 / API 1.41 上已在无发布端口模式验证。该版本不能创建匿名只读卷，使用强随机卷名并核对租约、驱动、选项及实际挂载。验收覆盖篡改拒绝、0/50/100% 新会话、旧会话固定、读取后响应丢失不重放、主动回退、重启归零及 SIGTERM 回收。只验证本节的合成样本轨，不代表线上 Runner、宿主端口暴露或生产读写灰度已验收。

若主机掉电、Docker 失联或进程遭 SIGKILL，先按 `io.mcp-suite.readonly-canary` 标签查验本次租约下的容器与卷，确认没有活动进程再只清理该租约。不要全局清理 Docker 资源。

## 操作与恢复

| 状态 | 含义和动作 |
|---|---|
| `running` | `stopping → checkpointing → switching → starting → verifying`。失败后进入 `rolling_back → verifying_rollback`。升级中禁止普通管理写入及网关调用。 |
| `succeeded` | 目标版本、运行代际、持久观测与实时证明一致，允许新会话。 |
| `rolled_back` | 本次升级失败（HTTP 503），上一版本已重新启动且通过协议及兼容性检查。检查 `error` 和 `proof` 后再决定是否发布修正版。 |
| `failed` | 回滚或回滚验收也失败，保持停用。检查观测、事件、当前签名版本、主机和数据兼容性；不要仅因 HTTP 200 就手动放流。 |
| `interrupted` | 控制面启动时在独占锁内终结残留操作、停用关联登记并提升代际。核对切换实际发生位置、冷备份和业务数据，再决定手动切换、恢复或重新启用。 |

自动回滚只回切签名版本及可逆的配置键迁移，**不会覆盖业务卷或回退数据库结构**。写入版本变化要求新旧版本互读且有真实冷备份。外部或共享资源和不可逆迁移走独立迁移流程；控制面 SQLite 快照不等于业务数据恢复点。升级证明只保留应用合同检查、工具名称差异、协议、计数、版本与代际，不保存上游正文或用户请求。

## 单机执行边界与验证

控制面驱动本地或独立 Runner 执行器。Runner 只通过版本化投影视图读取登记、资源类别、签名证明和操作标识；不初始化控制库、不执行迁移。该接口仍要求可信的同机共享 SQLite 文件，不等同于文件级权限隔离或多机租约。调度器以事件增量、到期检查和失败恢复为主，定期全量核对。

在一次性测试环境执行：

```sh
npm run build:control-plane
node --import tsx --test apps/control-plane/test/plugin-upgrade*.test.ts apps/control-plane/test/plugin-release*.test.ts apps/control-plane/test/plugin-runtime.test.ts
npm run test:admin:browser
MCP_SMOKE_ISOLATED_RUNNER=1 MCP_SMOKE_SIGNED_UPGRADE=1 MCP_SMOKE_DATA_SCHEMA=1 node scripts/smoke-plugin-container.mjs
MCP_SMOKE_SIGNED_UPGRADE=1 MCP_SMOKE_DATA_SCHEMA=1 node scripts/smoke-plugin-container.mjs
node scripts/smoke-plugin-offline.mjs
```

后三项需要本机 Docker 测试资源。回归要验证健康 200 但 MCP 初始化失败后，旧版真实 MCP 请求、原 Key 和持久数据仍可用，而不只检查操作状态。
