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

## 权威状态与假成功

根 `package-lock.json` 与 workspace package graph 是依赖权威来源。每个 Dockerfile 必须从根 context 复制其所需的公共包和产品源。镜像构建成功不等于容器可启动；容器启动成功也不等于业务 API 可用。需要分别检查 build、readiness 和一条真实业务读/写路径。

## 验证状态

- **source-confirmed**：四个独立 Dockerfile、根 workspace 和产品 build/typecheck 入口。
- **runtime-confirmed（main revision `11797ba58cdd1eb9bd359b8f8112f4b257343eb0`）**：`build:all`、`typecheck:all`、独立产品验证通过；四个 Dockerfile 本地构建 4/4 成功；四个镜像分别启动并通过 control `/readyz`、Modra `/api/health`、Cesium `CESIUM_WS_PORT/api/status`、OpenLayers `/health` 检查。测试容器已清理，镜像仅保留本地，未 push。
