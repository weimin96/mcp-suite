---
name: verify-mcp-suite
description: 验证 MCP Suite 平台的构建、控制面、网关、Runner、SDK 和真实托管链路。
---
# 验收

本仓库不包含业务插件源码。先运行 npm ci，再运行 npm run build:all、
npm run test:all、npm run typecheck:all。平台测试使用独立夹具。
需要真实容器验证时，选用 scripts/smoke-plugin-container.mjs、
smoke-plugin-offline.mjs 或 smoke-plugin-resources.mts；不得使用生产服务。
业务插件验收在 MCP App 仓库进行，传入已构建平台入口，不依赖本机固定目录。
