# 控制面授权与运行监控

## 用户目标与入口

平台管理员从 `/admin/keys` 创建、查看和撤销 API Key；从 `/admin/monitor` 查看产品 Runtime heartbeat。产品 Runtime 通过共享 control-client 与控制面交换授权和 heartbeat。控制面只管理平台凭据、产品 scope、Space 和运行状态，不持有产品领域数据。

源码依据：`apps/control-plane/src/app.ts`、`apps/control-plane/src/db.ts`、`apps/control-plane/test/control.test.ts`、`packages/control-contracts/`、`packages/control-client/`、`packages/map-connection/src/mcp-map-connection.ts`。

## 前置条件

使用本地临时 SQLite 和测试 admin/product tokens；产品身份必须独立。不要复用真实 Key 或生产注册表。

## 最小验证路径

```bash
npm run test:control-plane
npm run test:control-client
npm run test:map-connection
npm run smoke:control
```

检查管理员可按产品 scope 创建 Key；同一外部 session ID 在不同 Space 间不能串读；轮换后旧 Key 被拒绝；撤销后新连接拒绝且现有 Viewer 被关闭；控制面不可用时新授权 fail-closed；产品停机不能关闭其他产品授权。

## 权威状态与假成功

- SQLite registry 中的 Key hash、Space ID、product grants、disabled/revoked state 是授权权威状态；UI 列表不是。
- Runtime heartbeat 是实例状态，不是业务请求成功；monitor 计数必须按活跃实例聚合并正确处理缺失/过期数据。
- API 返回 200 或产品仍有缓存页面，不代表撤销后授权仍有效；必须尝试新请求/重连并核对被拒绝。
- UI 监控请求必须绑定当前 view/request generation；旧响应不得覆盖新计数。

## 验证状态

- **source-confirmed**：授权合同、SQLite registry、heartbeat、admin UI 与产品适配器入口。
- **runtime-confirmed（main revision `11797ba58cdd1eb9bd359b8f8112f4b257343eb0`）**：`test:all`、`typecheck:all`、`build:all`、`smoke:control` 的本地临时 SQLite/HTTP/MCP/WS 场景通过。
- **runtime-confirmed（候选 diff，仅供对照）**：控制面候选工作树的真实 Chromium 乱序响应实验通过；旧响应 10 晚于新响应 20 返回后，页面仍显示 20。该修复尚未进入 main。
