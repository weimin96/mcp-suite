# 工作空间与跨插件交付 v1

这是可选的协作 API，不替换 `/mcp`、`/mcp/:pluginId` 或原来的文件取件网关。控制面只持有 Space、成员、授权关系、不可变的版本索引、受限计划与执行记录。**地图、模型、PPT 等文件及可重新打开的历史版本仍由插件保存。** 本协议不验证文件内部业务语义，不承诺旧插件自动支持。

## 1. 确认成员和边界

在管理页面「API Key → 项目协作」选择 Space。普通插件密钥已绑定 Space 仍不够，管理员还要为它分配协作角色。角色只增加协作权限，不会扩大插件授权：

- 只读 `viewer`：查看有权访问的能力、成果、版本及工作流，取回文件。
- 编辑 `editor`：另可登记制品、追加自己拥有的非工作流版本、创建和推进自己的计划。
- 审批 `approver`：另可审批本人未创建的计划，须具备全部相关插件的当前授权。管理凭据也可批准单步，但不能代替插件密钥执行。

管理接口使用既有管理员 Bearer。读取 `GET /api/admin/workspaces/:spaceId` 得到说明、修订号、该空间的插件密钥 ID 及绑定角色、最近 25 个计划。使用 `?offset=25` 翻页。保存使用 `PUT` 和完整成员列表（最多 128 个），并携带原项目修订号，例如：

```json
{
  "expectedRevision": 0,
  "description": "片区更新方案",
  "members": [
    {"keyId": "11111111-1111-4111-a111-111111111111", "role": "editor"},
    {"keyId": "22222222-2222-4222-a222-222222222222", "role": "approver"}
  ]
}
```

轮换时先在**同一 Space** 签发新插件密钥、明确授予所需插件，再将原成员的 `memberId` 和新的 `keyId` 一同提交，最后停用旧密钥。保留成员 ID 才能继续其已创建的工作流，Space 下的成果不依赖旧 Key。项目成员或说明变化会使尚未执行的批准失效。不要移除还要保留身份的成员再重新添加。

以下客户端接口前缀均为 `/api/workspace/v1`，要求服务端请求，使用普通插件密钥 `Authorization: Bearer …`。不接受浏览器 Origin、旧产品凭据或服务间租约。Space 和主体从认证结果派生，不从 JSON 读取。插件停用、撤权、许可变化、同名重登记均不能借用原授权。

## 2. 按需发现

- `GET /project`：本人的 Space、角色、成员标识、版本及获准的插件。
- `GET /capabilities`：按已授权、已启用和实际 MCP 发现成功的插件返回名称、工具数、标签；`unavailable` 为本次未成功数量。
- `POST /capabilities/search`：如 `{"query":"建筑物模型","tags":["建模"],"limit":5}`，可选 `pluginId`。一次最多返回 32 个摘要，不包含完整 Schema。任务词留在控制面本地。标签来自工具 `_meta["mcp-suite.io/tags"]`，最多取 8 个。
- `GET /capabilities/:pluginId/:name`：实时重验授权后取回该工具的完整合同。不是一个额外的通用工具执行入口。

采用词法匹配和中文相邻双字，优先名字、标题和标签。每插件最多 512 个工具、最多 4 路并发、总发现时限 12 秒、单插件 4 秒；不修改标准工具枚举上限。返回的标题、摘要及合同均来自插件，应视为外部数据。

详见[发现评测与故障定位](workspace-discovery.md)。

## 3. 登记、版本和取件

1. 使用生产者既有能力得到文件名和一次取件凭据；插件须声明 `artifacts`、配置上游认证，并在取件响应中给出由服务端权威记录确定的 `X-MCP-Artifact-Space`。不得回显来访者声称的空间。
2. 客户端为成果生成 UUID，`PUT /artifacts/:artifactId`，请求头 `X-MCP-Artifact-Key: …`，请求体 `{"producer":"studio.map","file":"district.geojson","expectedRevision":0}`。控制面通过登记的网关读取实际文件，计算类型、字节数及 SHA-256；不能由客户端填写这些值。首次版本为 1。后续新版本使用同一 ID、同一生产者实例和原始成员身份，传入当前版本，旧值返回 409。每个版本必须在生产者保留可独立取回的文件。
3. `GET /artifacts?offset=0` 每页最多 50 个可见版本。`GET /artifacts/:artifactId/revisions/:revision` 返回版本元数据。引用的通用字段为 `schemaVersion:1, artifactId, producer, spaceId, type, revision, digest, size`。元数据还包含生产者版本、成员、时间、来源工作流和步骤。引用不是读权限。
4. 在上述版本 URL 后追加 `/content` 获取内容。可带取件凭据，也可由支持协议的原插件按需签发。上限 64 MiB，同时最多缓存两份待验证的下载，不落数据库。当前内容的空间、类型、长度或摘要与索引不符时不会把错误版本交给用户。长响应以 1 秒或 1 MiB 为复验间隔；已开始输出时发生撤权将中断下载。

## 4. 逐步交付

例：已登记的地图 GeoJSON → 建模 → 演示文稿。客户端用新 UUID 标识计划，`PUT /runs/:runId`：

```json
{
  "input": {"artifactId": "33333333-3333-4333-a333-333333333333", "revision": 1},
  "steps": [
    {"pluginId": "studio.model", "type": "model/gltf-binary"},
    {"pluginId": "studio.slides", "type": "application/vnd.openxmlformats-officedocument.presentationml.presentation"}
  ]
}
```

只接受已登记的固定输入版本、1–6 个插件 ID 和受支持的输出 MIME。不接受自由参数、任意工具名、URL、脚本或原始文件。同一创建人重复提交相同 ID 与相同计划读取现有进度，不重复创建。每次操作均传 `{"expectedRevision":当前工作流修订号}`，不能使用旧页面或旧响应的版本。

| 入口 | 条件与结果 |
| --- | --- |
| `GET /runs`、`GET /runs/:runId` | 读取可见计划、步骤、交付引用。详情含最近 100 个事件，列表按 `offset` 翻页。 |
| `POST /runs/:runId/approve` | 由审批角色批准当前单步；管理员对应入口为 `POST /api/admin/workspaces/:spaceId/runs/:runId/approve`。批准本身不执行。 |
| `POST /runs/:runId/advance` | 创建人显式推进一步，可携带该输入的 `X-MCP-Artifact-Key`。网络请求前原子占位，重复请求不能重复派发。转交、输出校验和落库均重验授权。 |
| `POST /runs/:runId/reconcile` | 丢失执行回执时，只读查询同一 `stepId` 的已有结果。崩溃留下的运行中步骤须等 90 秒。不会重新调用转换。 |
| `POST /runs/:runId/cancel` | 创建人结束未派发或已过期的计划，不撤销已发生的插件操作。 |

派发前失败可在原因解除后显式重试。派发后结果不明进入 `uncertain`，不得自动重放。没有已验证输入交付记录、生产插件无法找回结果或版本不匹配时，需先在产品侧核实，再结束旧计划。审批、执行和成功写入有独立事件。最终状态为 `completed` 时，用 `delivery` 引用取件。

## 5. 插件侧最小合同

跨插件动作均复用已认证 MCP 网关。只有工作空间内部工具调用才会携带由网关生成的 `X-MCP-Workspace-Space` 和 `X-MCP-Workspace-Key-Id`。插件必须**首先验证网关上游凭据和可信来源**，再检查两个头以及文件、操作的独立归属；不得把这些头、引用或外部客户端参数本身当成鉴权。普通 MCP 客户端直接调用下列工具时，插件应拒绝缺少工作空间证明的操作。不要记录原始参数或临时凭据。

- `workspace_artifact_ticket`：声明 `annotations.readOnlyHint=true`；输入 `{ref,file}`，校验该 Space 的该版本确实对应此文件后返回 `structuredContent:{key}`，仅供控制面临时取件。未实现时，调用方须显式提供有效取件凭据。
- `workspace_transform`：`inputSchema`、`outputSchema` 均为 object，`annotations.idempotentHint=true`、`destructiveHint=false`，并声明 `_meta["mcp-suite.io/workspace"]={"version":1,"conversions":[{"from":"application/geo+json","to":"model/gltf-binary"}]}`。输入仅 `{schemaVersion:1,stepId,input,outputType,transferToken}`。从插件已配置的控制面地址访问 `GET /api/workspace/v1/input`，临时 Bearer 只可使用一次、仅本步骤有效、有效期至多 60 秒；不接受任务提供的目标地址。验证摘要后依照 Space 和 stepId 幂等执行。输出为 `structuredContent:{stepId,inputDigest,file,key}`；生产者提供的文件必须能按第三节取回。
- `workspace_result`：输入为转换参数去掉临时 token，`annotations.readOnlyHint=true`，以相同返回合同查询已有结果。不得借查询发起另一次转换。

当前传输能力是单节点内存票据，重启失效。工作流与索引本身通过 SQLite 持久化。大耗时、外部副作用、用户自定义脚本和任意目标调用不属于此协议。

## 6. 使用 SDK 接入实际产品

`@mcp-suite/plugin-sdk` 0.6.0 的 `./workspace` 是可选 Node 子路径，使用 `node:sqlite`，不改变默认入口。产品应通过已校验摘要并固定到自身锁文件的 SDK 包接入，不从平台仓库引用业务代码或链接开发源码。

```js
import {createWorkspaceProducer} from '@mcp-suite/plugin-sdk/workspace'

const producer = createWorkspaceProducer({
  pluginId: 'studio.model', directory: process.env.MCP_RESOURCE_DATA_DIR,
  conversion: {
    title: '片区建模', gateway: process.env.MCP_WORKSPACE_GATEWAY,
    from: 'application/geo+json', to: 'model/gltf-binary',
    extension: 'glb', maxInputBytes: 1024 * 1024, convert: buildModel,
  },
})
```

1. **先验身份**。仅在产品已验证网关签名的 `request` 请求上下文中调用 `producer.register(mcpServer, req.headers, identity)`。应为每个请求建立工具实例，不要在全局复用第一个请求的身份。有独立服务 Bearer 的非 scoped-v2 产品，先验证专用上游令牌，再传 `'service'`；不得允许终端用户设置上游令牌或工作空间请求头。
2. **源产品**。不需 `conversion`。从已提交的业务状态读取实际快照，调用 `producer.publish(identity.spaceId, bytes, mime, extension)`，将返回的文件名与临时密钥供用户登记。快照空间只能来自验签身份，不从工具入参派生。相同空间、类型和摘要的源数据复用原文件。
3. **转换产品**。仅在管理员配置了固定的 `MCP_WORKSPACE_GATEWAY` 后启用，值为产品网络可达的控制面 HTTP(S) 来源，不含路径、凭据、查询或片段。生产环境应使用受信任的隔离网络和 TLS，不能将生产者指向未受信任的地址。SDK 不跟随重定向，限定输入大小、类型、摘要与空间；服务端只把验证后的字节交给 `convert`。转换必须是有界、不产生外部副作用的计算。只有成功落入产品的结果可按步骤恢复；不要把它当作跨系统事务。
4. **制品下载**。Manifest 声明 `artifacts.path`。该路径先独立校验上游 Bearer，验签模式再把签名中的 Space 交给 `producer.download(file, key, identity.spaceId)`。按返回的状态发送 `headers` 和 `bytes`；无匹配结果返回 404。服务 Bearer 模式只能在网关专用的可信出口后省略第三个参数。不要记录凭据，也不要把返回头替换为调用方提供的空间。
5. **持久化与限额**。在产品私有卷 `workspace-v1/producer.sqlite` 中保存不可变字节、所属空间、摘要与步骤来源，不保存明文票据；仅支持单个运行实例。每个生产者最多 4096 项、512 MiB 净载荷、同时 4 个转换、1024 张 60 秒一次性票据。达到配额时拒绝新转换，不自动覆盖旧文件。关停时调用 `producer.close()`，重启后用已有引用重新签票。运维时保留该卷；删除卷会使已登记版本无法取回。

## 验证

- SDK：`node --test packages/plugin-sdk/test/workspace.test.mjs` 覆盖凭据、空间错配、签名与服务模式、摘要错误、重定向、并发、幂等、重启恢复、存储边界。
- 通用协议：从仓库根目录构建公共合同后运行 `node --import tsx --test apps/control-plane/test/workspace*.test.ts`。使用临时 SQLite、HTTP 控制面和合成业务夹具，覆盖 552 个工具的发现、权限变化、失联与重启。
- **真实产品链**：分别构建平台、OpenLayers、Modra（含 Rust release 内核及 Web）、PPT、Office。进入独立 PPT 仓库，给 `MCP_SUITE_REPO`、`OPENLAYERS_REPO`、`MODRA_REPO`、`OFFICE_REPO` 分别传入各自已构建的隔离仓库根目录，然后运行 `node scripts/smoke-workspace-delivery.mjs`。平台的 `scripts/smoke-workspace-local.mjs` 只提供测试子进程的回环端口映射，不读产品源码，不启动生产容器。产品进程独立、临时数据目录隔离，控制面仅持有索引和工作流记录。测试由管理 API 登记实际 Manifest、签发授权、绑定角色，再通过 MCP 写入两栋建筑，逐步审批，校验 GeoJSON → GLB → 可编辑 PPTX、重启后取件、Office 导入、正文检索及逐字节导出。Office 导入是客户端交付检查，不是隐含的自动审批步骤。此测试不证明 Docker 签名安装、真实 Viewer 渲染或完整规划指标分析。

已安装 `agent-browser` 时，另可运行 `node --import tsx --test apps/control-plane/test/workspace-browser.ts`。它使用临时账号和独立浏览器会话，从管理端的 `/admin/keys` 打开项目协作，确认成员保存、取消审批、明确批准后不自动执行、关闭及迟到回包处理，并通过 API 复核。
