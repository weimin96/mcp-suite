# 验收入口

- 控制面：npm run test:control-plane。
- SDK：npm run test:control-client、npm run test:plugin-sdk、npm run test:share-contracts。
- 签名离线安装：node scripts/smoke-plugin-offline.mjs。
- 托管 Runner：node scripts/smoke-plugin-container.mjs。
- 真实管理界面：node scripts/smoke-plugin-admin.mjs。
- 其他运行时资源与跨插件授权：按 scripts 中专项夹具执行。

全部业务插件相关验证由 MCP App 工程负责。
