# 插件跨进程追踪与本地验收

## 只记录真实的调用

| 调用 | 起点 | 下游 |
| --- | --- | --- |
| MCP 数据面 | `mcp-suite-control-plane` 的 `mcp.gateway.<route>` SERVER | 已接入 SDK 的 `mcp-suite-product` 的 `mcp.product.request` SERVER |
| 管理面 | `mcp-suite-control-plane` 的 `mcp.runner.<method>` CLIENT | 私有 Unix socket 另一端 `mcp-suite-runner` 的同名 SERVER |

Runner 不是 MCP 反向代理。访问已就绪产品不需要先调用 Runner；部署、停止、读取状态也不是某次工具调用。两条链使用不同 trace ID，不虚构网关 → Runner → 产品的串行耗时。一次网关操作可能向同一产品发出多次请求，每次都有独立 span ID。管理页面仍只显示网关自己的记录与导出状态；Runner 与产品细节须到接收端查看。

## 启用边界

- 默认不导出。在控制面和需要追踪的 Runner 进程中分别显式设置 `MCP_CONTROL_TRACE_OTLP=http://127.0.0.1:4318/v1/traces`。只接受数字回环地址 `127.0.0.1` / `[::1]`、显式端口和该固定路径。不继承应用请求头、系统代理或重定向。没有配置或连接失败都不阻塞业务。控制面仍可使用原有 SQLite 旁库，历史记录不重放到 OTLP。
- 每个产品独立选择是否装载 `@mcp-suite/plugin-sdk/telemetry`，在服务器初始化时传入同一网络命名空间内的回环接收端。**不会**把控制面的地址、Docker 凭据或系统环境注入插件。不同容器的 `127.0.0.1` 并不互通；本地验收将三个进程跑在宿主机，不能替代实际容器网络的配置与验收。
- 网关不接受调用者指定的 trace。只对本次重新签发的 `scoped-v2` 产品请求附加 [W3C traceparent](https://www.w3.org/TR/trace-context/#traceparent-header) 和 `x-mcp-suite-trace-proof`。独立 HMAC 绑定该请求凭据与 traceparent；不用于登录或授权。产品先按原逻辑验签、校验受众和业务权限，再调用 `observe(req,res)`，最后移除凭据和内部头后交给工具。请求身份不匹配、证明缺失、父 ID 被改写、关联 UUID 不一致均不导出产品 span；不改变业务响应。不要记录证明或任何凭据。普通远程插件、Viewer、产品内部数据库查询不自动插桩。
- Runner 只在已有私有套接字上传递受限的 `traceparent`，不改变 JSON 正文，不以追踪信息选择分区、授予权限或跳过运行代际检查。可记录的方法固定为 `daemon`、`apply`、`stop`、`sample`、`logs`、`volumes`、`checkpoint`、`importOffline`。
- 产品 span 反映 HTTP 完成、错误或提前断开，不猜测 HTTP 200 内的 MCP 业务结果。网关使用原受控标签；其余 span 只含固定名称、状态、时长及随机关联字段。不会发出服务地址、插件标识、工具名、输入输出、文件、密钥、用户或空间数据。
- 每个发送器队列上限 64、每批 16、每批总预算 1.2 秒，连接或部分暂时性错误最多重试一次，不重放工具调用；不承诺恰好一次。通过 `status()`（产品）或 `traceStatus()`（Runner / 客户端）读取本进程丢弃、交付及等待量，退出前等待 `close()`。接收端的转发与留存策略由运营方管理。

## 复验

根目录使用 Node 24 和本地 Docker Engine 28+。命令只在测试机执行。准备好依赖和官方镜像后，验收本身不拉取镜像、不访问外部服务；不要为了这个脚本授予业务容器 Docker 权限。

```sh
# 需要联网预拉时，核对 [1] 的官方发行来源和目标平台清单后手工执行：
docker pull otel/opentelemetry-collector@sha256:5aa3a4501ec3748a48ec7bc1558ce8803d8250f3f859cd8fbc789f3f771dac83
npm run build:control-plane
npm run build:plugin-sdk
node --test packages/plugin-sdk/test/telemetry.test.mjs
node --import tsx --test apps/control-plane/test/plugin-trace-*.test.ts
node --import tsx scripts/smoke-plugin-otel.mjs
```

脚本使用固定摘要的官方 Collector core 0.167.0、独立临时网络、随机宿主机回环端口、只读根目录和不外发的 `file` exporter（标准输出）。不给 Collector 挂宿主机目录或 Docker socket。脚本只在本机读取实际 Docker daemon ID，并使用一次性 SQLite 注册、随机 Key、独立 SDK 产品进程和构建后的 Runner。只替换网关的产品地址解析，不连接真实插件、不创建或停止任何业务实例。退出时移除测试容器、网络及临时文件。

验收读取 Collector 实际解码后的 [OTLP/HTTP JSON](https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding)，按完整 trace ID 和父 span ID 校验：SDK `tools/call` 唯一回显、拒绝错误 Key 后零下游、Runner 正常读取 daemon、过期代际返回 409 且两端均错误、无孤立子 span、无原始输入或凭据。输出只给计数和断言，不以“返回 HTTP 200”代替链路验证。认证负例、无效接收端、重试和部分拒收另由本地单元测试覆盖。

[1] [OpenTelemetry Collector 官方 Docker 说明](https://opentelemetry.io/docs/collector/install/docker/)
