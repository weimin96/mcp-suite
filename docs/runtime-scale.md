# 单机多 Runner 与独立 MCP 入口

默认仍是一份控制面、一个本机 SQLite 登记库，不启用分区或额外监听。两项能力可分别开启：

- **只增加客户端接入进程**：保留原来的运行方式，启用下文的 MCP 专用入口即可。
- **隔离容器操作**：新环境可把容器插件分到 2–8 个独立 Runner。每个进程只处理自己槽位的 owner；宿主机、Docker daemon 和控制面仍各只有一个。分区是故障隔离手段，不是新增算力、跨主机高可用或自动负载均衡。

```text
MCP 客户端 -> 入口 A / 入口 B (127.0.0.1)
                       | MCP-only UDS
管理端 ------------> 单一控制面：认证、会话、策略、代际、运行调度 -> SQLite (本机 WAL)
                       | 仅固定操作 UDS，按 owner 选一个槽
                  Runner 0  /  Runner 1 -> 同一 Docker Engine
                       | 只读登记投影、进程锁、实时代际复核
```

不要把 SQLite、锁文件或 socket 放到网络盘。入口进程不需要控制面管理密钥、数据库或 Docker；Runner 不需要控制面管理密钥和插件主密钥。使用最小文件挂载和独立进程环境；同一 Unix 用户下的本机进程仍在一个信任域，权限位不能隔离恶意同 UID 进程。不要通过 TCP 暴露 Runner 或 Docker socket。

## 独立 MCP 入口

1. 控制面加 `MCP_CONTROL_MCP_SOCKET=/run/mcp-edge/data.sock`。把控制面的原 HTTP 端口限制在回环或受保护的管理网络，不能将其当作分离后的公共入口。该选项不改变原有 HTTP 路由。
2. 在控制面已监听后，从仓库根目录分别启动入口进程。以下示例要求 Node 在 PATH 中，目录由当前服务用户持有（0700），socket 为 0600。只给入口进程挂载对应 socket 目录，不挂载 Runner 目录。

```sh
env -i PATH="$PATH" MCP_CONTROL_MCP_SOCKET=/run/mcp-edge/data.sock \
  MCP_INGRESS_PORT=9121 node apps/control-plane/dist/plugin-ingress.js
# 另一个进程
env -i PATH="$PATH" MCP_CONTROL_MCP_SOCKET=/run/mcp-edge/data.sock \
  MCP_INGRESS_PORT=9122 node apps/control-plane/dist/plugin-ingress.js
```

仅绑定 127.0.0.1。外接反向代理应使用 TLS、关闭响应缓冲和非幂等请求重试，并保留 MCP 会话头及请求身份。入口只转发 `/mcp` 和 `/mcp/:pluginId`，不转发管理、制品、应用页面或 WebSocket。MCP 客户端不能带浏览器 Origin；请求体上限 1 MiB，每进程最多 64 个在途请求、96 个连接，上游空闲超时 75 秒。入口原样转发 SSE，客户端断开会取消上游；不会重放请求或本地缓存授权。

两个入口共用控制面内存中的会话和调用限额。入口替换后，客户端可以从另一个入口继续同一会话。**控制面**中断时入口返回 503，恢复后旧会话无效，需要重新 initialize。不能仅凭失败响应判断写工具是否已经执行；确认业务结果后再决定是否重试。

## 固定 Runner 池

适用于本机 Docker Engine **28 及以上**，不需要在控制面或入口挂载 Docker socket。先构建 `npm run build:all`。以下是同机进程管理器的配置示例，各角色使用独立环境，不要全局 export 角色专用变量。

| 角色 | 配置 |
| --- | --- |
| 控制面及所有 Runner | `MCP_CONTROL_SQLITE_PATH=/var/lib/mcp/control.sqlite`；`MCP_CONTROL_RUNNER_POOL=["/run/mcp-runner/a.sock","/run/mcp-runner/b.sock"]` |
| Runner 0 | `MCP_CONTROL_RUNNER_SOCKET=/run/mcp-runner/a.sock`；`MCP_CONTROL_PLUGIN_DOCKER_HOST=unix:///var/run/docker.sock` |
| Runner 1 | `MCP_CONTROL_RUNNER_SOCKET=/run/mcp-runner/b.sock`；同一个 Docker daemon |
| 仅控制面 | `MCP_CONTROL_PLUGIN_DOCKER_ENABLED=1`；**不设置** `MCP_CONTROL_RUNNER_SOCKET`、`MCP_CONTROL_OFFLINE_BUNDLE_DIR`；按现有方式安全注入 `MCP_CONTROL_ADMIN_TOKEN` 和 `MCP_CONTROL_PLUGIN_MASTER_KEY` |

- 先分别运行 `node apps/control-plane/dist/plugin-runner.js`，再运行 `node apps/control-plane/dist/main.js`。各 Runner 独占自己的 socket 锁。控制面和 Runner 的托管资源、签名信任、公钥、出站策略、离线策略和检查点目录必须一致。池模式不提供离线镜像导入；如需离线运行，预先在同一个 daemon 准备已核验镜像。
- 列表位置就是槽编号。所有路径必须在同一 0700 私有目录中，绝对路径不超过 100 字节且互不相同。所有进程读取同一份 0600 SQLite 文件及 WAL 目录。不要给不同槽分发独立的数据库副本。
- 第一次启用时插件登记必须为空。控制面先核实每个 endpoint 的槽位、完整有序清单、同一个私有登记文件的本次文件身份和同一个 daemon。若有一个不符或离线，不绑定拓扑。取得单写控制器锁后，才把持久化指纹、成员数和 daemon 写入 v22 的单例表。已有单 Runner 的 v21 数据库可以升级，默认不会转换成池。
- 分区规则为 owner 前 8 个十六进制字符对应的无符号整数对成员数取余。插件 ID、API Key 或请求方不能指定槽位。Runner 在执行前用只读投影复核 owner、运行代际和 daemon。**不支持**原地增减成员、更换顺序、修改路径或退回单 Runner；即使删空插件也不会自动解绑。不要改 SQL 触发器或覆盖数据库来绕过约束。
- 现有部署无需分区时，保持原始单 Runner 配置。需要跨主机运行必须另设双向认证与加密、签名且限时的命令、持久租约及幂等记录、代际栅栏、卷附着与状态回报；本方案不模拟这些能力。

## 观察和恢复

用管理员凭据请求控制面的 `GET /api/admin/plugin-runners`，普通 MCP Key 不能访问。单实例/未启用返回 `single` / `disabled`；池为 `fixed-unix`，仅返回槽编号、容器插件登记数（含已停用）、最近检查时间和状态，不列路径、owner 或密钥。两秒内的探针结果可以复用；状态不是请求路由凭据。

| 状态或症状 | 处理 |
| --- | --- |
| `available` | 槽位身份匹配；不代表其中所有插件已 ready，仍看插件观测状态和协议就绪检查。 |
| `unavailable` | 检查进程、私有目录、socket 和本机 daemon。按原路径重启原槽，禁止用其他槽接管。 |
| `wrong-topology` | 核对路径列表、顺序、登记库文件和 Runner 版本。不能用另一份内容相同的副本。 |
| `wrong-daemon` | 停止变更，核对原宿主机和卷归属，恢复原 daemon；不得直接操作其他 daemon 的同名资源。 |
| 受控重启/冷恢复 | 停入口、控制面和 Runner，按既有快照与卷恢复流程核对数据、主密钥和代际；按 Runner、控制面、入口的次序启动。文件身份只绑定本次进程，不作为跨恢复的持久指纹。 |

已登记的池允许控制面在单个槽位离线时重启。异常槽不向其他槽转移；发现故障有轮询窗口，默认正常检查周期 5 秒，错误后带退避。已运行容器不因 Runner 失联自动删除。原槽恢复后由控制面重新核对并接管匹配实例，不能因某槽故障就复制或另挂持久卷。

## 验收与容量实测

```sh
npm run build:all
node --import tsx --test apps/control-plane/test/runtime-ingress.test.ts apps/control-plane/test/runtime-pool.test.ts
node scripts/bench-runtime-gateway.mjs --quick
node scripts/bench-runtime-gateway.mjs --full
node scripts/bench-runtime-gateway.mjs --full --soak-seconds 120
# 仅在隔离的本机 Docker 环境、已缓存 node:22-bookworm 且未设置 DOCKER_HOST 时运行
node scripts/smoke-runtime-pool.mjs
```

- 网关脚本没有外部目标选项。它创建临时注册库、随机凭据、4 个签名 SDK 插件、一个控制面和两个独立入口。1 / 4 个授权插件 × 1 / 4 / 8 并发 × 直连 / 双入口，共 12 组。`--quick` 每组 8 次，`--full` 每组 128 次（1,536 次工具调用）；另有恢复验证。计量预算 120 秒。逐次检查响应、唯一派发、撤权、会话归属、代际、入口替换与控制面崩溃恢复。
- 可选持续压测为 10–3600 秒，8 个并发会话交替使用两个入口，目标负载不超过 64 次/秒。每约 30 秒更新密钥和会话，检查两个入口即时撤权，记录窗口调用量及 p95；所有调用检查响应和唯一派发，不对失败的工具调用重放。
- 输出为一行 JSON，包含首次目录平均耗时、p50/p95/p99、吞吐及断言；断言失败时程序非零退出，不生成成功报告。结果是本机签名回环样本，不能推断物理多机、高延迟插件或生产容量。比较版本时在相同机器、负载及 Node 版本下重复运行，分别观察冷启动、尾延迟和错误。
- Docker 脚本仅使用自己的随机镜像、临时目录、两个独立 Runner、两个 0.25 CPU / 128 MiB 容器和新卷。验证重复槽位、错序、错库、越槽、旧代际、单槽离线、控制面恢复及数据保持；清理时只匹配本次随机 owner，不清理全局资源。
