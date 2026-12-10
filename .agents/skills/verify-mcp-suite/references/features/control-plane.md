# 控制面授权与运行监控

## 用户目标与入口

平台管理员从 `/admin/keys` 创建、查看和撤销 API Key，通过 `/api/admin/spaces` 管理独立 Space，从 `/admin/monitor` 查看产品 Runtime heartbeat。产品 Runtime 通过共享 control-client 与控制面交换授权、introspection 和 heartbeat；地图 Runtime 另行读取已发布默认图层树。控制面只管理平台凭据、产品 scope、Space、默认图层和运行状态，不持有产品领域数据。

源码依据：`apps/control-plane/src/app.ts`、`registry.ts`、`adapter-access.ts`、`runtime-observations.ts`、`default-layers.ts`、`default-layer-routes.ts`、`db.ts`、`sql/003-spaces.sql`、`sql/004-catalog-epoch.sql`、`public/app.js`、`public/latest-read.js`、`test/control.test.ts`、`test/catalog-epoch.test.ts`、`test/monitor-freshness.test.ts`、`packages/control-contracts/`、`packages/control-client/`、`packages/map-connection/src/viewer-access.ts`。

## 前置条件

使用本地临时 SQLite 和测试 admin/product tokens；产品身份必须独立。不要复用真实 Key 或生产注册表。数据库升级只在临时副本上验证，旧库与运行中实例保持只读。

## 最小验证路径

```bash
npm run test:control-plane
npm run test:control-client
npm run test:map-connection
npm run smoke:control
```

检查以下行为：

- Space 是独立持久资源：`GET/POST /api/admin/spaces`；`POST /api/admin/keys` 指定 `spaceId` 时向已存在 Space 追加 Key，省略时在同一事务创建 Space；轮换保留原 Space，禁用只作用于单把 Key。
- v1/v2/v3 库在启动事务内按序升级到 v4；Key、Space、授权、禁用状态和冻结状态保留；外键阻止 Key 引用不存在的 Space，导入空库时按原 Space ID 回填。
- 目录代次只出现在已配置地图产品的 Runtime 只读响应头 `X-MCP-Catalog-Epoch`（含无已发布版本的 204），不出现在 404 未配置和 401/403 凭据判定；`POST /api/admin/default-layers/epoch/rotate` 只接受管理员凭据，冻结时返回 409。
- 监控刷新失败保留上次成功采样并标记为陈旧；超时、断连和迟到响应不能覆盖更新的采样。
- 轮换后旧 Key 被拒绝；撤销后新连接拒绝且现有 Viewer 被关闭；控制面不可用时新授权 fail-closed；产品停机不能关闭其他产品授权。

## 权威状态与假成功

- SQLite 的 `mcp_control_keys`、`mcp_control_spaces` 和 grants/disabled 字段是授权与 Space 的权威状态；UI 列表、HTTP 200 或 Runtime 端缓存页面都不是。撤销/轮换后的结论必须来自新请求被拒绝，或 `introspect` 返回 `active:false`。
- Space 是数据隔离单位而不是 Key 别名：同一 Space 可以签发多把 Key；撤销一把 Key 不等于 Space 失效，也不代表其他 Key 失权。
- Heartbeat 是实例观察，不是业务请求成功。服务端按 30 秒活跃窗口聚合、保留 24 小时；监控页的“上次观测”前缀和“最后成功采样”时间只描述 UI 最近一次成功读取，不代表 Runtime 当前在线或计数可信。
- 监控请求必须绑定当前 view 和最新一次读取：被取代的请求会被 abort，迟到响应即使返回也不能渲染，且不能清理较新请求的状态。
- 目录代次是全库属性，不是单个产品的发布版本。同一代次内 revision 必须单调；整库恢复到较早快照后，运行中的 Runtime 会继续以“发布回退”拒绝较小 revision，直到管理员轮转代次。正常发布和回滚不需要轮转，也不应把轮转当作回滚手段。
- `ControlError.kind` 区分故障归属：400 `invalid-request`、404 `not-configured`、不可达/超时/非法响应 `unavailable`；上游 401（Runtime 身份被拒）在 Runtime 侧表现为 503 `runtime-credential` 运维故障，403 是用户 Key 失权 `user-credential`。Viewer 复查只在 `user-credential` 时立即断开已授权连接，其他故障在 `maxUnverifiedMs` 宽限内保留连接，到期再失效。

## 验证状态

- **source-confirmed**：授权合同、SQLite v3 Space/v4 代次迁移、admin Space/Key/代次路由、heartbeat 聚合、监控页读取选择器、control-client 错误分类和 Viewer 复查宽限。
- **pass（main `9e47c4a`，2026-12-10，本工作树实测）**：`npm run test:control-plane` 14/14、`npm run test:control-client` 13/13、`npm run test:map-connection` 10/10、`npm run smoke:control` 10 项 PASS。覆盖真实临时 SQLite/HTTP/MCP/WS 下的 Space 列表与创建、同 Space 多 Key、非法/不存在 `spaceId` 的 400/404、冻结后的 409、轮换与撤销、代次轮转与整库恢复、401/403/503 分类和 Viewer 故障宽限。
- **pass（独立复核，非仓库内测试）**：用 v3 schema 脚本创建的真实 SQLite 文件（含空名称 Space 与启用 Key）由当前 `Store` 原地升级：`user_version` 3→4、代次表生成 1 行、Space/Key/授权保留，升级后 `authorize` 仍返回原 `spaceId`。
- **not-run**：真实 Chromium 下的监控页“刷新失败保留陈旧采样”和超时/迟到响应实验。`monitor-freshness` 仅验证 `latestRead` 选择器；页面陈旧标记、采样时间和 10 秒轮询当前只有源码确认。
- **not-run / 不在门禁内**：`smoke:control` 不覆盖代次轮转和整库恢复，这两项由 `catalog-epoch.test.ts` 的临时 SQLite/HTTP 场景覆盖（包含在上述 14 项内）。
