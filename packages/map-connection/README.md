# MCP 地图连接公共内核

这是 Cesium 与 OpenLayers 的连接源码，不是第四个运行服务。Node.js、MCP、Viewer 都不需要再多开端口。Modra 不接这里的 WebSocket：它只提供产品授权决策和后台。

## 开发与分发

在此目录用 Node 22.18+ 或 24 运行 `npm test`。零 npm 依赖，不需要安装、访问生产或持有真实密钥。

只编辑 `src/`。在相应产品工作树运行下列命令，随后把生成的 TS 文件随产品源码一起版本化。由于两个仓库能独立构建（包括 Docker），不需要把上层目录加入构建上下文、不读取开发者的绝对路径、不依赖私有包发布。首次拷入和每次更新都重复同一生成命令。生成工具拒绝覆盖手写文件。校验使用相同命令附加 `--check`；返回非零表示快照缺失或已经漂移。独立产品 checkout 消费已经生成的文件，不需要联网或相邻仓库。共享代码发新版时，应同时在保持兼容的项目工作树更新快照并运行两个产品的回归。

```sh
# TOOL 指向此源目录中的 scripts/sync-consumer.mjs
node "$TOOL" packages/cesium-mcp-runtime/src/vendor
node "$TOOL" apps/runtime/src/vendor
node "$TOOL" --browser apps/viewer/src/vendor
```

## 服务端与浏览器合同

- `readControlConfig(process.env)` 仅识别 `MCP_CONTROL_URL` 和 `MCP_CONTROL_ADAPTER_TOKEN`，都未提供则为 null，缺一即拒绝启动。每产品使用不同的随机 service bearer；不把该值和平台长期 Key 放入 Viewer。HTTP 只应在受信任的本地/内网链路使用，跨不受信任网络须用 HTTPS。服务端固定产品，不从浏览器选择产品或控制端 URL。
- `authorizeControlKey(config,product,apiKey)` 每次授权向固定控制源 POST，无缓存、无自动重试。禁止重定向；不透传响应正文或凭据；超时 3 秒，最多读 4 KiB。401/403 分别表示凭据被拒，其他错误拒绝服务（503）。看到 `mcpctl_` 前缀就不允许回旧鉴权。状态接口用 `isAdapterAuthorized` 对独立服务 Token 做验证；不能仅依赖内网、Origin 或 URL。
- `scopedSessionId(product,spaceId,externalSession)` 使用服务器授权结果中的 UUID 和宿主明确指定的外部会话生成稳定的 `ctl-<40 hex>`，与原生 session 格式兼容。哈希值不是访问凭据。**所有**受权入口先分配内部 ID；旧入口须拒绝直接挑选保留命名空间或从所有在线 Viewer 中回退到这个空间。保留独立 runtime 的现有源 ID 校验，映射不迁移旧会话数据。
- `ViewerTickets` 是每个 runtime 实例独立的短期签票与代际栅栏：`issue` 生成 HMAC 签名票据，默认 5 分钟；`verify` 只读验证；在完成 Origin、URL、协议校验后调用 `admit` 提交此会话最新已接入的票据代际，此前签发的票据不能重新接管。不要只给 status 或静态资源查询调用 admit。同一票据可在过期前重连；新票接入不自动关闭原 WebSocket，产品端仍须按 socket 身份关闭替换连接、拒绝其 pending ACK。实例重启票据失效，需重新获取。该类不做跨副本路由，不替代集中 Key 的吊销决定。
- `PendingAcks` 严格按请求 ID + socket 对象身份关联，定义容量、带超时的 dispatch、单次 settle、按连接/全部拒绝。每个产品自行解码结果并保留错误界面；只有实际匹配回执才算执行成功。替换连接以 4001 通知，鉴权/协议错误 1008；浏览器安全的 `map-connection-policy.ts` 决定上述关闭码不自动重试。
