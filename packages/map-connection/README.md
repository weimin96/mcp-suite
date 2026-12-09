# @mcp-suite/map-connection

Cesium 与 OpenLayers 共用的地图连接内核。该包是唯一源码权威位置，不是独立运行服务。

## 入口边界

- `@mcp-suite/map-connection/server`：仅 Node.js Runtime 使用，提供授权客户端、会话隔离、Viewer Ticket、Pending ACK 和服务端校验。
- `@mcp-suite/map-connection/browser`：仅浏览器 Viewer 使用，只导出关闭码与重连策略，不依赖 Node.js API。

## 开发

```sh
npm run build -w @mcp-suite/map-connection
npm run test -w @mcp-suite/map-connection
```

两个地图产品通过 npm Workspace 直接依赖本包，不再生成 vendor 副本、不运行同步脚本，也不需要发布私有 npm 包。产品独立检出与容器构建以 Monorepo 根锁文件和共享包构建产物为准。
