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
