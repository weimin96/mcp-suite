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
