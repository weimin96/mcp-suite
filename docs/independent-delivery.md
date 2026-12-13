# 独立交付

平台镜像由 apps/control-plane/Dockerfile 构建；业务插件的镜像及签名包由 MCP App
独立构建，不在平台镜像中内置任何产品源码。

```sh
npm ci
npm run build:all
npm run test:all
npm run typecheck:all
docker build --target managed -f apps/control-plane/Dockerfile .
```

## 交付门禁

本机软件门禁统一入口（Database MCP 必须是已构建的独立仓库）：

```sh
npm ci
DATABASE_MCP_REPO=/path/to/database-mcp npm run verify:release:local
```

该入口执行构建、全量类型检查、全仓测试（禁止缺失 Database MCP 环境而跳过）、完整管理后台浏览器回归、网关全量并发和 120 秒持续压测。真实产品工作流在独立 PPT MCP 仓库的 `scripts/smoke-workspace-delivery.mjs` 验收，必须使用各产品当前构建产物。以上均通过仍不能代替下面的原生 Linux 托管交付验收。


先在本机 Unix socket 的 Docker Engine 和 Compose 上完成上面的构建。预备本机架构的
`node:24-bookworm-slim`、`docker:29-cli`、`node:22-bookworm`、`postgres:16-alpine`
和 `redis:7-alpine` 镜像。构建机需有 npm 构建依赖；交付包安装时不从仓库拉镜像。

| 命令 | 验收内容 |
| --- | --- |
| `node scripts/smoke-plugin-delivery.mjs` | 标准包校验、错误许可停服、修正后启动、注册表备份、两份独立制品升级及保留数据重装 |
| `node scripts/smoke-plugin-managed-delivery.mjs` | 默认 Linux host 网络托管包的完整链路，须在目标 Linux 主机执行 |
| `node scripts/smoke-plugin-managed-delivery.mjs --desktop` | Docker Desktop 显式 bridge 托管包的同一条完整链路，不修改宿主设置 |

托管验收从空白临时安装目录执行交付包的 `install.sh`，核查 Docker socket 仅挂载到
独立 Runner。用真实 MCP 客户端写入插件文件，另向托管 PostgreSQL、Redis 写入值。
上传本地无镜像的签名离线候选，让它 HTTP 健康检查通过、MCP 初始化失败，验证升级
补偿后旧 Key 和三项数据仍可用。随后停机，**只移除匹配临时 owner 的三个测试卷**，
检验损坏归档不产生部分恢复，再用升级检查点重建并读回三份数据。测试结束清理临时项目。

在已知不支持 Linux host 回环的 Desktop 上，可另跑
`MCP_SMOKE_EXPECT_MANAGED_BLOCKED=1 node scripts/smoke-plugin-managed-delivery.mjs`；
它只证明错误拓扑会停服保留数据，不能算安装成功。Desktop 成功也不代表已在客户 Linux
主机或两台独立物理主机验收。业务插件另在 MCP App 工程验证。安装、停机恢复步骤见
[交付手册](./plugin-platform-p1.md)。

### 构建端和 Linux 验收端分离

默认托管包可以在有依赖缓存的机器上准备，再送到**同架构、全新、可丢弃**的原生
Linux VM 或主机验证。验收端只需 Node.js 22.18+、Docker Engine 28+（完整私有网络门禁；20.10–27 的 outbound 部署需主机防护）、Compose、
POSIX shell 和 SHA-256 工具，无需 npm install、编译工具、镜像仓库、Docker Desktop
或 `host.docker.internal`。不要在生产机、共享 Docker 守护进程或已有客户数据的机器上执行。

```sh
# 构建端：在本仓库完成 npm ci 和 npm run build:all 后执行；输出目录必须不存在。
node scripts/smoke-plugin-managed-delivery.mjs --prepare /tmp/mcp-acceptance
# 通过可信渠道复制整个目录；不要复制个人密钥、.env 或现有数据卷。
# Linux 端：使用默认 /var/run/docker.sock，在只含回环网卡的 VM 上也可执行。
cd /mnt/mcp-acceptance
node scripts/smoke-plugin-managed-delivery.mjs --from .
```

验收包是测试工具，不是客户制品。它包含标准 Linux 托管交付包、两个已签名的测试插件
版本、公钥和独立探针。发布私钥不落盘；许可、管理令牌与主密钥均在目标机临时生成。
只执行自己构建并通过可信渠道传输的包。工具检查本机内核、Docker 平台架构及空守护进程，
拒绝 Desktop、异架构或已有镜像、容器、数据卷的目标。它从零载入镜像并通过独立 Runner
分别导入两个离线版本，再执行上面的回滚和三卷恢复。测试仅清理夹具资源，公共基础镜像
随临时 VM 一并丢弃。验收日志应标明平台、内核、Engine 和 Compose 版本；分机构建与
安装并不等于跨宿主机恢复登记实例。
