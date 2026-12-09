# MCP 共用管理入口

运行 Modra 后，用 **`/admin/keys`** 管平台密钥和产品授权，用 **`/admin/monitor`** 看三个服务。无需单独的管理服务、新端口或额外数据库。Modra 的项目、Cookie、版本、网格、Worker 和 SSE 继续由 Modra 管；地图的 Viewer 和命令在各自的 Runtime 执行，不把地图数据搬进 Modra。

## 接入和密钥

1. 在 Modra 配置独立、随机的 `MODRA_ADMIN_TOKEN`（至少 24 字符，与旧 `MODRA_API_TOKEN` 不同）；建议单独配置 `MODRA_SESSION_SECRET`。从管理页面登录后使用 HttpOnly 会话，不把管理员凭据给 MCP 客户端、Viewer 或地图服务。
2. 为 Cesium 和 OpenLayers **各生成一枚不同**的服务端随机凭据（例如在安全终端分别执行 `openssl rand -hex 32`，用 secret 管理器分发，不写入代码库）。下表同一行的 Token 必须相同、两行必须不同，不能复用管理员、Modra 旧 Token 或会话签名密钥。
3. 在现有 `compose.yaml` 或服务管理环境中注入下表变量，重启相关服务。URL 是服务之间能访问的**服务根地址**，不要含 Bearer、查询串或状态路径。用受信任的内网/容器网络；经过不受信任的网络时用 HTTPS。不要在相互隔离的容器中把另一容器写成 localhost。
4. 创建 API Key 时勾选所需产品；将一次性展示的 `mcpctl_…` 当作**客户平台**的 Bearer，由宿主后端持有。不要把平台 Key、管理员密钥或适配器 Token 注入地图 Viewer 前端、URL、日志、截图、聊天消息或公开仓库。

| 产品 | Modra 环境变量 | 对应地图服务器环境变量 |
|---|---|---|
| Cesium | `MCP_CONTROL_CESIUM_TOKEN`、`MCP_CONTROL_CESIUM_URL`（Cesium 根地址） | `MCP_CONTROL_ADAPTER_TOKEN`（Cesium 专用）、`MCP_CONTROL_URL`（Modra 根地址） |
| OpenLayers | `MCP_CONTROL_OPENLAYERS_TOKEN`、`MCP_CONTROL_OPENLAYERS_URL`（OpenLayers 根地址） | `MCP_CONTROL_ADAPTER_TOKEN`（OpenLayers 专用）、`MCP_CONTROL_URL`（Modra 根地址） |

只接一个地图时，另一个可以不配置。Modra 端有服务 Token 即可为相应产品授权；还须有它的 URL 才能读取健康状态。地图侧未配置两个变量时继续使用原生接入，**不要**把空字符串传给只接受“都未设置”或“都有效”的适配器。地图的集中 Key 始终要求控制面在线、授权通过，不会在拒绝或超时时退回本地鉴权。集成后的 Viewer 绑定、短票期限、重连和旧连接替换细节见对应地图 README。

## HTTP 合同

- 独立管理员：`POST /api/admin/keys`，JSON `{"name":"知识库","grants":["cesium","openlayers"]}`。返回 201 `{key,record}`，完整凭据只在创建/轮换返回；列表只含掩码。旧调用省略 grants 默认仅 Modra。支持 `modra`、`cesium`、`openlayers`；必须至少一个且不能重复。
- `PATCH /api/admin/keys/:id/grants` 发送完整替换集合，例如 `{"grants":["modra","cesium"]}`。调整授权不换密钥、不移动空间。Modra API、MCP、Cookie 在后续访问时重新检查产品授权；已建立的 Modra 模型事件流在撤权时关闭。地图的后台授权针对下一次需要客户凭据的请求；已经签发的 Viewer 短票/既有连接有自己的生命周期，不能把它等同于即时踢下线。
- `POST /api/admin/keys/:id/rotate` 返回全新 Key/Key ID，保留原授权与空间；旧 Key 立即不能再取得服务端授权。`DELETE /api/admin/keys/:id` 禁用密钥，既有项目不删除。
- 地图服务器调用 `POST /api/control/v1/authorize`，产品专属 `Authorization: Bearer <adapter-token>`，JSON `{product,apiKey}`。成功仅返回 `{spaceId}`（稳定 UUID），未提供/错用其他适配器或平台无授权为 401/403；未配置适配器为 503。控制面不接受浏览器 Origin、Cookie 或管理员密钥代替适配器。不要缓存成功结果用来跳过撤权检查。不同产品相同外部 session ID 也由适配器按产品和空间区分。
- 状态方向相反：Modra 以同一产品专属 Token 向地图 `GET /api/control/v1/status`。返回 `{product,viewerConnected,viewerReady}`，`0 ≤ viewerReady ≤ viewerConnected`。未配置/超时/拒绝/格式错误/过大响应显示未配置或状态获取失败，Viewer 计数是未知 `—`，不是 0。已连接不等于可执行。Modra 最近请求来自真实 API 活动，地图“最近授权请求”来自成功的适配器授权（进程内，非审计日志）。下方的 Modra 平台、项目统计不当作地图 Viewer 在线状态。

## 兼容、回滚与维护

- v1 密钥注册表读取默认仅 Modra，旧 `modra_sk_`、已分配的 space、模型目录不变。第一次写回原子更新为 v2，权限只存聚合状态，密钥只存哈希和尾号提示。新空间 UUID 与 Key ID 不同，轮换永远保留空间。要给旧式 Key 授地图权限，先轮换并把新凭据交给客户，再开启产品授权。不读取或复制地图项目。
- 操作前停止写入并安全备份注册表和项目数据目录。旧代码不理解 v2；**不要把注册表降级/只改版本号**，也不要恢复旧快照而复活已吊销的凭据。需要暂退集中接入时先停止地图端接受集中 Key，保留 v2 文件及支持 v2 的 Modra 版本；完整灾备恢复需复核恢复点之后的权限变化、吊销状态和轮换。项目目录不需要换 space。单注册表部署只支持一个 Modra 写进程（内部几何 Worker 不写该表）。
- 两地图的**唯一公共连接源码**是本仓库的 [tools/mcp-map-connection](../tools/mcp-map-connection/README.md)。它是源码/生成工具，不是第四个服务；不在 npm workspaces 内，也不是 Modra 运行时依赖。编辑这里，给地图生成带哈希的快照，提交到各自仓库供独立 Docker 构建；不要手改 vendor。具体生成和 `--check` 命令见链接。
- 改权限时，跑 `npm run typecheck`、在 `apps/server` 运行 `node --import tsx --test src/api-keys.test.ts src/control-plane.test.ts` 和现有完整测试；几何测试需要先按项目环境构建 Rust kernel。两端生产构建后（`npm run build -w @modra/server && npm run build -w @modra/web`），有本机 agent-browser 时运行 `node scripts/smoke-control-ui.mjs` 验证真实浏览器的建 Key/改授权和宽窄屏监控。均使用临时测试凭据和数据目录。修改公共内核还应在 `tools/mcp-map-connection` 跑 `npm test`，对两个产品运行生成物校验，再分别跑真实 Runtime/Viewer（授权/拒绝、轮换后保留绑定、两个空间同名会话隔离、就绪与断连状态）。
