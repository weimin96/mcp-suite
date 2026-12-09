# 独立控制面：本地联调与切换边界

控制面负责平台 Key、产品授权和运行状态。三个产品仍各自持有业务数据、会话和 Viewer；控制面停机不是任一 Runtime 的授权来源切换开关。

## 复跑本地真实链路

需要 Node 22.18+、npm、Rust 工具链和 PostgreSQL **服务端**程序。只有 libpq、psql 或 initdb，不代表有 postgres。这里不需要 Docker、现有数据库、现有 Key 或线上地址。从仓库根目录运行：

```sh
npm ci
npm run build:all
# postgres 和 initdb 若已在 PATH 中，可省略 PGBIN
PGBIN=/path/to/postgresql/bin npm run smoke:control
```

验收会启动一个全新的临时 PostgreSQL、一个控制面和三个构建后的产品进程，监听随机分配的回环端口。它不读取已有的数据库 URL 或管理凭据。模型、Key、Viewer 和数据目录都是测试专用；退出时停止自己的服务并删除临时数据。证据是终端的逐场景 PASS 和命令退出码；未安装程序或没有构建产物会失败，不跳过。

- 在受保护的管理接口核实授权，而不只检查页面是否打开。托管的 Modra 不再创建第二份密钥注册表，也不处理本地管理写入。
- 从合成的 v1 快照实际导入，验证旧 Key 只获 Modra 权限、轮换不改 Space，同一模型仍可读。
- 使用三个真实 HTTP MCP 入口读取工具列表；单产品授权只允许该产品。用独立空间读取 Modra 时，看不到另一个空间的模型。
- 三套 Runtime 经 HTTP 主动上报心跳。停掉 Modra 后，等待其心跳自然过期，同时验证两个地图产品的实际 MCP 入口仍可用。没有用手工修改心跳时间模拟离线。
- 控制面停机时，托管请求不可回落到旧授权；重启后数据仍在。禁用共享 Key 后，两张地图的旧票重新握手应被拒绝，已连上的 Viewer 经复查后应以 WebSocket 1008 关闭。该检查验证真实 WebSocket，而不是可视化地图渲染。
- 在临时数据库冻结写入并导出当前注册表；确认冻结期间不能创建 Key。停止控制面和托管产品后，以导出的注册表启动本地兼容模式 Modra，验证已轮换的 Key 仍能读取原模型，已禁用的 Key 不会恢复。

## 配置与数据切换

| 进程 | 配置 | 作用 |
|---|---|---|
| 控制面 | `MCP_CONTROL_DATABASE_URL`、`MCP_CONTROL_ADMIN_TOKEN` | PostgreSQL 和独立管理凭据 |
| 控制面 | `MCP_CONTROL_MODRA_TOKEN`、`MCP_CONTROL_CESIUM_TOKEN`、`MCP_CONTROL_OPENLAYERS_TOKEN` | 每个产品独立的服务间凭据，不能复用管理凭据或互相复用 |
| 各 Runtime | `MCP_CONTROL_URL`、`MCP_CONTROL_ADAPTER_TOKEN` | 指向同一控制面；每个产品仅配置自己的凭据 |
| Modra | 可选 `MCP_CONTROL_PUBLIC_URL` | 旧后台入口指向的新控制台；不要带令牌 |
| 两个地图 Runtime | 现有 `CESIUM_AUTH_TOKEN` / `OPENLAYERS_AUTH_TOKEN` | 与产品现有兼容访问路径和测试有关；不要把服务间凭据当用户 Key |

控制面管理地址为 `/admin/keys` 和 `/admin/monitor`；`/healthz` 只表示进程响应，`/readyz` 还会核实数据库连接。正常情况下心跳约每 10 秒上报，超过 30 秒未上报的实例不再作为在线实例统计；“未知”不等于零。业务域中的工具请求、参数和模型内容不需要上报给控制面。

**合成数据上跑通导入/导出，不等于生产回滚已验收。** 实际切换前先停止旧管理写入，再备份冻结后的 JSON，保留原业务数据和独立镜像版本。先对副本做只读校验，再导入全新目标库。切不可让新旧管理面同时写入：

```sh
node apps/control-plane/dist/migrate.js /path/to/offline-registry-copy.json
# 控制面的 MCP_CONTROL_DATABASE_URL 必须已经指向已核实、专用且空的目标
node apps/control-plane/dist/migrate.js /path/to/offline-registry-copy.json --apply
```

如果切换后已发生过创建、轮换、授权或禁用，不能直接恢复迁移前的旧文件，否则可能重新启用被禁用的凭据。回滚时应先停止新管理操作，运行 `node apps/control-plane/dist/export.js --freeze-and-export <新的快照路径>`，校验文件、权限、记录数及目标版本兼容性，再切换到兼容旧端。只有确认旧写入入口已停止且决定恢复 PostgreSQL 权威源时，才可用 `--resume-writes` 解冻。这里的兼容回放针对仓库内的独立模式 Modra；历史线上镜像、Redis 多实例、Docker/Jenkins、灰度和真实生产数据需要另外验收。
