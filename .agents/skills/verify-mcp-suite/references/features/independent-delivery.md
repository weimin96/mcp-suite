# 独立构建与容器交付

## 用户目标与入口

控制面和三个产品可独立构建、运行、发布和回滚；公共合同从根 npm workspace 唯一管理。Docker build context 固定为仓库根目录，Dockerfile 分别位于：

- `apps/control-plane/Dockerfile`
- `products/modra/Dockerfile`
- `products/cesium-mcp/Dockerfile`
- `products/openlayers-mcp/Dockerfile`

## 最小验证路径

```bash
npm run build:all
npm run typecheck:all
node scripts/verify-independent-products.mjs all
```

需要验证镜像时，按项目级 SKILL 中四个独立 `docker build -f ... .` 命令逐个构建本地 tag；再使用临时状态目录和 loopback 随机端口启动各镜像，并请求各自 readiness/业务接口。不要把本地 tag 当作已发布版本。

新增的控制面 SQLite v3/v4 表与目录代次属于共享控制面合同；改动后至少重跑 `test:control-plane`，并把升级与恢复路径纳入容器启动验收。

## 权威状态与假成功

根 `package-lock.json` 与 workspace package graph 是依赖权威来源。每个 Dockerfile 必须从根 context 复制其所需的公共包和产品源。镜像构建成功不等于容器可启动；容器启动成功也不等于业务 API 可用。需要分别检查 build、readiness 和一条真实业务读/写路径。`build:all` 通过只说明四个入口能在本机构建，不包含 Dockerfile 构建、镜像启动或产品运行 smoke。

## 验证状态

- **source-confirmed**：四个独立 Dockerfile、根 workspace 和产品 build/typecheck 入口。
- **pass（main `9e47c4a`，2026-12-10，本工作树实测）**：`npm run build:all` 与 `npm run typecheck:all` 均通过（Modra/OpenLayers 前端有 >500 kB chunk 警告，非失败）。
- **not-run**：`node scripts/verify-independent-products.mjs all`、四个 Dockerfile 的本地镜像构建与容器启动在本 revision 未重跑。上一 revision `11797ba` 的“4/4 镜像构建、四个容器分别通过 readiness/业务接口”属于历史记录，不能自动等同于 `9e47c4a` 已通过；需要时按上面的命令在当前工作树重跑并清理本次创建的容器与镜像。
