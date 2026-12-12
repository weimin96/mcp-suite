# DBHub 本机 SQLite 验收

DBHub 远程插件使用 `external.dbhub`。验收需要 Node.js 22.18+、可监听 loopback 的本机环境，以及已有 `dist/index.js`、`node_modules` 的 DBHub 源码目录。若本地缺少 DBHub 产物，使用独立副本按其 `pnpm run build:backend` 构建，再将 `DBHUB_REPO` 指向该副本。

从 MCP Suite 根目录执行：

```sh
npm run build:control-plane
export DBHUB_REPO=/path/to/local/dbhub
node scripts/smoke-plugin-dbhub.mjs
```

也可使用 `node --import tsx --test test/plugin-integration-dbhub.test.ts`。设置 `DBHUB_REPO` 后实际启动两个进程，没有设置时该测试报告跳过。使用 `node scripts/smoke-plugin-dbhub.mjs --dbhub-only` 可以先独立验证 DBHub HTTP、认证和 SQLite。

脚本复制 DBHub 的 `dist` 到临时目录，并只读复用依赖。DBHub 使用 `--transport=http --host=127.0.0.1 --port=0 --config=<临时 TOML>`，控制面使用 `node apps/control-plane/dist/main.js` 和独立的随机端口、SQLite、管理员 Token、secret 加密主密钥。脚本生成两行 SQLite fixture，将上游随机 Token 保存为 `MCP_UPSTREAM_TOKEN`，结束时关闭测试进程并清理临时目录。

一次通过需确认以下操作：

- DBHub 直接拒绝错误凭据，用正确凭据完成 MCP `initialize`、`tools/list`、`tools/call`，读回 `atlas / 17` 和 `map / 42`。
- 控制面注册 `external.dbhub`，保存并脱敏读取上游配置，启用后观测到 `ready` 或 `running`。
- 用仅授权 `external.dbhub` 的插件 Key 请求 `/mcp/external.dbhub`，完成相同 MCP 调用并核对两行 SQLite 结果。
- 停用后拒绝新请求，重新启用恢复查询，再撤销插件 Key 并确认拒绝。

此验收显式使用 DBHub SDK 的 `legacy` 协商模式，覆盖 2025 年版 MCP Streamable HTTP 的 `initialize` 流程。DBHub 源码的 2026-07-28 路径使用无会话的发现流程和 `Mcp-Method`、`Mcp-Name` 等标准请求头，后续支持该路径时需增加独立验收。

如果直接 HTTP 成功而网关失败，报告具体阶段、HTTP 状态和 MCP 错误。检查控制面是否按协议转发请求头、协商版本和会话字段，以及是否为 DBHub 注入上游 Bearer Token，再运行同一组断言。若 DBHub 无法绑定 loopback 或 Docker daemon 无法连接，应分别记录 HTTP 或容器验证受阻。
