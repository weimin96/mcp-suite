# 插件管理写入与跨插件授权

本说明适用于引入 `019-plugin-management.sql` 及后续迁移的控制面。新后台与管理 API 要一起更新。旧脚本若只提交插件 ID 和修改内容，将收到 HTTP 428，不再允许静默覆盖。

## 管理操作绑定编辑时的快照

读取 `GET /api/admin/plugins/:id/config` 时，同时保留响应内容和 `ETag`。单个插件的登记响应、详情、列表记录和配置都带有 `owner` 与 `configRevision`。SDK 的 `pluginManagementTag(snapshot)` 生成双引号包裹的 `"owner:configRevision"`。管理接口仍需独立的管理员认证；版本条件本身不授予任何权限。

- `owner` 是 32 位小写十六进制登记标识。注销并重新登记会生成新的值，即使插件 ID 相同、版本号重新从 1 开始，旧表单也不能写入。
- `configRevision` 表示可编辑状态。配置、资源、期望状态、重启和版本切换会使旧快照失效；健康检查和日志读取不会。它不是运行代际号，不能用来推断容器是否就绪。
- 修改时使用**打开表单时**的快照。切勿在保存前自动获取最新版本并套到旧内容上，也不要在冲突后自动重试。保存成功后用返回的新快照，或重新读取详情后再进行下一次操作。

下列路径相对于 `/api/admin/plugins/:id`，均要求 `If-Match`：

| 操作 | 路径 |
| --- | --- |
| PUT | `/config`、`/desired-state`、`/resources/:kind` |
| POST | `/restart`、`/resources/:kind/rotate` |
| POST | `/releases/activate`、`/releases/:version/activate`、`/releases/rollback`、`/releases/upgrade`、`/releases/:version/shadow` |
| DELETE | 插件本身（注销） |

缺少条件返回 428，格式错误、通配符、多值、弱校验值返回 400。已修改或已重新登记返回 412，请重新加载并比对变更；升级锁或不满足操作状态时返回 409。条件在 SQLite 写事务内检查，不能只在请求入口比较。

## 访问密钥：按所选登记原子授权

管理页通过 `POST /api/admin/plugin-keys` 创建访问密钥。提交已选插件的**原始登记快照**，而不是保存前重新查询的最新版本：

```js
const grants = selected.map(record => ({
  id: record.manifest.id,
  etag: pluginManagementTag(record)
}));
const body = {name: '内部平台', grants}; // 可传已有 spaceId；不传则创建空间
```

一次选择 1–32 个不同插件。所有版本校验和签发同属一个 SQLite 写事务。任意登记不存在、被替换或版本已变更时返回 412，不生成 Key、不新建空间、不授予其余插件。管理页保留密钥名称并清空选择，需人工复核后再点创建。无效标签、混用 ID 与对象、重复目标均返回 400。非交互脚本若明确要对**当前**登记授权，仍可传纯 ID 数组，例如 `grants: ['fixture.first']`；不能用它自动重试过期表单。两种请求成功时的 `record.grants` 都是 ID 数组。

管理页的插件列表与授权候选共用同一批登记快照。超过 25 项时各自按名称或 ID 筛选、分 25 项渲染，授权选择跨页保留，提交前可展开“已选”核对并移除。页面刷新失败时保留筛选与草稿，可点击重试。这里限制的是 DOM 数量，不会把不在当前页的插件误判为已注销。API 客户端若不需要完整登记关系，可用 `GET /api/admin/plugins?limit=50&offset=0` 进行数据库分页。

本地验收：`npm run build:control-plane && npm run build:plugin-sdk && node scripts/smoke-plugin-grants.mjs`，需已安装 agent-browser，仅使用临时 SQLite 和回环端口。

## 托管容器：授权、实例身份和租约分开

1. 源插件在 `permissions.calls` 声明目标 ID。平台使用 32 字节的 `MCP_CONTROL_PLUGIN_MASTER_KEY` 派生独立用途的签名密钥；插件不会收到主密钥。
2. 管理员向 `POST /api/admin/plugin-call-grants` 提交 `{sourceId,targetId,mode:"workload",tools,ttlSeconds}`。`If-Match` 使用源快照，`If-Match-Target` 使用目标快照。工具名单须含 1–64 个唯一项目，授权期限 60–2592000 秒。目标须支持 MCP；旧产品适配器和需要用户空间身份的 `scoped-v2` 目标不支持这类服务授权，创建阶段即拒绝。响应只含授权记录，不含可复制的调用密钥。
3. 启动启用的源容器时，平台为声明了调用需求的实例注入 `MCP_WORKLOAD_IDENTITY`。升级前已经运行的容器首次接入需按正常重启流程获取身份。这个身份只能证明当前登记和运行代际；没有有效授权时，不能据此领取租约，也不能直接调用工具。
4. 源插件用 `createWorkloadPluginCaller({gateway,pluginId})`，其中 `gateway` 是受信任的网关源地址，`pluginId` 是目标插件。同一调用器复用租约，并合并并发续约。失败时不会自动重放可能有副作用的工具；结束时调用 `close()`。
5. `POST /api/plugin-call-leases` 接收目标 ID 和 30–300 秒的租约期限，签发时间不超过授权剩余有效期。每个授权最多保留 8 个有效租约，全局上限 4096。签发前后分别核实权限及双方代际，不在网络等待期间持有数据库写事务。任意一端换代都会使旧租约失效；当前源实例可按仍有效的授权重新领取。
6. `DELETE /api/admin/plugin-call-grants/:grantId` 按不可变的授权 ID 撤销并清除租约，不改业务配置，也不要求重启。双方任一插件注销都会删除原授权；同 ID 重新登记后须重新批准。

已有 `direct` 授权和通过外部渠道分发的 `lease` 登记凭据不自动转换为工作负载授权。切换时先配置新 SDK，再撤销旧关系、批准新关系、按需重启并验证。如果同一对插件已有有效授权，不能并行创建第二条。不要把登记凭据、工作负载身份或租约写入普通容器配置、前端、脚本参数或日志。

## 维护与验证

- `apps/control-plane/src/control-schema.ts` 是 SQL 文件顺序和快照支持范围的唯一来源。新版本只追加迁移；初始化和升级在同一个事务中完成，失败回滚，未识别的未来版本拒绝打开。升级后的数据库不能直接交给不支持它的旧二进制。
- `PluginRepository.applyEdit` 处理普通管理变更；配置值和资源分别由 `configuration/`、`resources/` 下的事务仓库保存。`policy/` 校验调用范围和目标能力，`identity/` 负责凭据和授权存储。旧产品名称、路由和协议位于 `compat/` 适配层，新插件不需扩充固定产品列表。
- 仓库根目录执行 `npm run build:all`、`npm run typecheck:all`、`npm run test:control-plane`，另可用 `node --test packages/plugin-sdk/test/workload.test.mjs` 验证调用器。`plugin-call-workload.test.ts` 使用临时 SQLite 和两个带鉴权的本地 MCP 服务，容器启动由录制适配器替代；不等同于真实 Docker 发布验收。
