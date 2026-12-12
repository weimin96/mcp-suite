# 独立控制面：本地联调与切换边界

控制面负责平台 Key、产品授权和运行状态。三个产品仍各自持有业务数据、会话和 Viewer；控制面停机不是任一 Runtime 的授权来源切换开关。

只构建一款产品，或需要在线备份并演练恢复 OpenLayers 会话库/控制面注册表，见[单产品构建与 SQLite 恢复演练](independent-delivery.md)。

## 复跑本地真实链路

需要 Node 22.18+、npm 和 Rust 工具链。控制面使用 Node 自带的 SQLite，不需要 Docker、数据库服务或额外数据库驱动。从仓库根目录运行：

```sh
npm ci
npm run build:all
npm run test:control-plane # Platform; product integration in MCP App
```

验收会新建一个临时 SQLite 文件，并启动一个控制面和三个已构建的产品进程，一律使用随机回环端口。它不读取既有数据库文件或管理凭据。模型、Key、Viewer 和数据目录都是测试专用；退出时停止测试进程并删除临时数据。未构建产物会失败，不跳过。

- 在受保护的管理接口核实授权，而不只检查页面是否打开。托管的 Modra 不再创建第二份密钥注册表，也不处理本地管理写入。
- 从合成的 v1 快照实际导入，验证旧 Key 只获 Modra 权限、轮换不改 Space，同一模型仍可读。
- 使用三个真实 HTTP MCP 入口读取工具列表；单产品授权只允许该产品。用独立空间读取 Modra 时，看不到另一个空间的模型。
- 三套 Runtime 经 HTTP 主动上报心跳。停掉 Modra 后，等待其心跳自然过期，同时验证两个地图产品的实际 MCP 入口仍可用。没有用手工修改心跳时间模拟离线。
- 控制面停机时，托管请求不可回落到旧授权；重启后数据仍在。禁用共享 Key 后，两张地图的旧票重新握手应被拒绝，已连上的 Viewer 经复查后应以 WebSocket 1008 关闭。该检查验证真实 WebSocket，而不是可视化地图渲染。
- 在临时 SQLite 中冻结写入并导出当前注册表；确认冻结期间不能创建 Key。停止控制面和托管产品后，以导出的注册表启动本地兼容模式 Modra，验证已轮换的 Key 仍能读取原模型，已禁用的 Key 不会恢复。

## 配置与数据切换

| 进程 | 配置 | 作用 |
|---|---|---|
| 控制面 | `MCP_CONTROL_SQLITE_PATH`、`MCP_CONTROL_ADMIN_TOKEN` | 本机 SQLite 文件路径和独立管理凭据 |
| 控制面 | `MCP_CONTROL_MODRA_TOKEN`、`MCP_CONTROL_CESIUM_TOKEN`、`MCP_CONTROL_OPENLAYERS_TOKEN` | 每个产品独立的服务间凭据，不能复用管理凭据或互相复用 |
| 各 Runtime | `MCP_CONTROL_URL`、`MCP_CONTROL_ADAPTER_TOKEN` | 指向同一控制面；每个产品仅配置自己的凭据 |
| Modra | 可选 `MCP_CONTROL_PUBLIC_URL` | 旧后台入口指向的新控制台；不要带令牌 |
| 两个地图 Runtime | 现有 `CESIUM_AUTH_TOKEN` / `OPENLAYERS_AUTH_TOKEN` | 与产品现有兼容访问路径和测试有关；不要把服务间凭据当用户 Key |

控制面管理地址为 `/admin/keys` 和 `/admin/monitor`；`/healthz` 只表示进程响应，`/readyz` 还会核实数据库连接。正常情况下心跳约每 10 秒上报，超过 30 秒未上报的实例不再作为在线实例统计；“未知”不等于零。业务域中的工具请求、参数和模型内容不需要上报给控制面。

控制面运行一个实例，数据库放本机持久化目录，例如 `MCP_CONTROL_SQLITE_PATH=/data/mcp-suite/control.sqlite`。容器版挂载 `/var/lib/mcp-control` 整个目录，不只挂载主文件；不要把库放在网络共享目录，也不要运行多份各自持库的控制面。三个 Runtime 仍可以独立运行，只通过 HTTP 接入控制面。

**合成数据上跑通导入/导出，不等于生产回滚已验收。** 实际切换前停止旧管理写入，保留原业务数据和独立镜像。如果旧注册表是 JSON，备份并校验其副本；如果此前已有 PostgreSQL 控制面，用**旧版本**冻结并导出最新 v2 JSON，不直接拷贝数据库，也不要清空旧库。启动新版本前移除旧的 `MCP_CONTROL_DATABASE_URL`（保留它会拒绝启动，避免误启空库）。把副本导入一个全新的 SQLite 文件。新旧管理面不能同时写入：

```sh
node apps/control-plane/dist/migrate.js /path/to/offline-registry-copy.json
# 仅显式导入到已核实的空 SQLite 目标
MCP_CONTROL_SQLITE_PATH=/path/to/control.sqlite \
  node apps/control-plane/dist/migrate.js /path/to/offline-registry-copy.json --apply
```

### SQLite v3/v4 升级与恢复

SQLite v3 独立存储 Space。v4 只新增一张目录代次表，不重写任何 Key、Space、默认图层或冻结状态。管理员可用 `GET /api/admin/spaces` 列出 Space，或用 `POST /api/admin/spaces` 提交 `{ "name": "项目空间" }` 创建 Space，响应为 `{ id, name, createdAt }`。现有 `POST /api/admin/keys` 接受可选的 `spaceId`。指定时向已存在的 Space 签发独立 Key。省略时在同一事务创建 Space 和 Key，Space 沿用该 Key 的名称。轮换、禁用和产品授权均作用于单个 Key。

1. 停止旧控制面的写入，使用 [SQLite 快照工具](independent-delivery.md) 将原数据库备份到新的私有路径，再从备份恢复一份待升级副本。保留原数据库、迁移前快照和旧版本制品。运行中的 SQLite 可能还有 WAL 数据，直接复制主文件可能遗漏提交。
2. 用新版本启动待升级副本。私有 SQLite v1/v2 在启动时通过单个事务依次升级到 v4：先补 v3 的 Space 迁移，再建 v4 的目录代次表；已存在的 v3 库只执行 v4 这一步。迁移按原 Space ID 回填，以 `created_at`、Key ID 的顺序选取首个 Key 的名称和时间，包含只被禁用 Key 引用的 Space。Key 记录与冻结状态原样保留。同库外键保证每个 Key 引用已存在的 Space。迁移失败时，SQLite 回滚迁移事务。
3. 切换前核实 `/readyz`、Space ID、Key 的产品权限和禁用状态。验收前保持管理写入停用。如果验收失败且新库尚无管理变更，停止新版本，用旧版本及原数据库或恢复出的迁移前副本重新启动。只允许一个写入入口。
4. 如果 v3 已发生管理变更，使用最新 v4 SQLite 快照和支持 v4 的控制面恢复到新路径。直接恢复迁移前文件可能丢失新增 Space 或重新启用旧 Key。完整快照保留无 Key 的 Space、授权、冻结状态、目录代次和默认图层数据。

恢复到较早的整库快照后，运行中的 Runtime 会因 revision 变小而继续拒绝，直到重启。恢复后必须先按[默认图层树](default-layer-trees.md#整库恢复到旧快照后必须轮转目录代次)轮转一次目录代次；正常发布和回滚不需要轮转。

`node apps/control-plane/dist/export.js --freeze-and-export <新的快照路径>` 仍输出 v2 Key 注册表，供独立模式 Modra 等兼容消费者回放。该格式保留 Key 记录及其 Space ID。无 Key 的 Space、独立 Space 名称和默认图层需通过完整 SQLite 快照恢复。控制面 JSON 导入要求目标注册表中没有 Space 或 Key。只有确认兼容端写入入口已停止且 SQLite 是唯一写入来源时，才可用 `--resume-writes` 解冻。独立模式 Modra 回放以仓库内版本验收，历史线上镜像、Redis 多实例、Docker/Jenkins、灰度和真实生产数据需要另外验收。
