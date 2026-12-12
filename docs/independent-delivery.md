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

使用 scripts/smoke-plugin-container.mjs、scripts/smoke-plugin-offline.mjs 等平台隔离
夹具验证 Runner、安装及升级。产品级业务验收在 MCP App 工程执行。
