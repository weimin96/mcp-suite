# 平台运行治理

## 运行协调和事件

控制库 schema 14 增加运行观测表和按插件分页的事件记录。协调任务最大并行数
为 8，按轮转顺序调度。观测写入必须匹配登记实例 owner 及 revision；历史状态
不作为重启后的路由授权。控制面仍然独占运行协调锁，重启后重新核对实际容器和
健康状态。管理写入冻结不阻止运行观测记录。

`GET /api/admin/plugins/:id/history?limit=50&before=<seq>` 返回最近一次持久化观测
和逆序事件。事件在 SQLite 事务内记录登记、意图、资源绑定、授权、版本、升级及
运行变化，不保存凭据和请求体。保留最近 20,000 条记录，不等同于不可篡改的审计
日志；现有共用管理员密钥也无法区分具体操作人员。

`GET /api/admin/plugin-resources?state=retained&limit=100` 可发现已注销登记保留的
资源分配。游标使用 nextCursor。清单不包含连接密钥，不自动释放资源或删除数据。

## 网关治理与服务账户

聚合工具发现最多并行 4 个插件，每插件常规 MCP 请求上限 16。5 秒的会话内
工具发现缓存总量不超过 256 KiB，复用前及返回前重新检查插件权限和运行代际。
发现失败通过结果 _meta 中的 mcp-suite/discoveryFailures 返回；所有可用目标
均失败时返回明确错误。连续两次发现失败进入 15 秒冷却期，冷却结束允许单次
半开探测。熔断只影响工具发现，不自动重试或重放有副作用的工具调用。

新跨插件调用凭据默认 24 小时，可设置 60 秒至 30 天，并可配置具体工具：

```json
{"sourceId":"example.source","targetId":"example.target","ttlSeconds":3600,"tools":["lookup"]}
```

工具级凭据只能初始化、列出或调用所授权工具、ping 和结束会话，不能访问资源、
任意 RPC 或事件流。旧版凭据保持原范围与期限，管理员应主动撤销并重新签发。
服务账户仍使用静态 Bearer 凭据，未实施工作负载证明和运行代际自动换发。

## 独立应用网关

可选部署配置（示例域名）：

```sh
MCP_CONTROL_PUBLIC_ORIGIN=https://admin.example.com
MCP_CONTROL_APPLICATION_ORIGIN=https://apps.example.net
```

应用域名应使用独立注册域，DNS 通配符及 TLS 证书由部署方配置。反向代理将
`*.apps.example.net` 指向控制面，保留原始 Host、WebSocket Upgrade，并不得把
请求回退至管理站点。配置的应用来源不能包含管理后台。HTTP 仅适用于可信内网，
不能提供 TLS 的传输机密性；HTTPS 使用 Secure、HttpOnly、host-only 会话 Cookie。

点击后台打开应用时，签发 60 秒有效的一次性票据，交换为 30 分钟会话。每个插件
使用独立域名，按实例与 revision 校验访问权；停用、升级、许可失效后不再接受
访问，现有 WebSocket 定期复核（5 秒）。应用域名的路径不会路由到管理后台。
支持普通 HTTP、静态资源、应用自身 Cookie、同源 API 和 WebSocket 隧道；不自动
注入管理员或插件上游 MCP 密钥，不代理跨来源重定向或外部 SSO。上游 Cookie
去除 Domain，应用仍需负责其业务身份认证与业务授权。反向代理日志需遮蔽
/__suite__/exchange/ 后的短期票据。配置未启用时保留原独立应用地址逻辑。

## 制品下载网关

插件清单可声明：

```json
{"artifacts":{"path":"/artifacts","keyHeader":"x-ppt-artifact-key"}}
```

客户端 GET /api/plugins/{pluginId}/artifacts/{filename}，携带普通插件访问
Bearer 凭据和 x-mcp-artifact-key 取件凭据。不接受任意路径、跨插件凭据、查询参数
或上游重定向。返回 attachment，最大 64 MiB，流式传输；真实文件仍由插件管理。
PPT MCP 0.2.1 增加制品合同，保留旧独立 Runtime 接口和原有数据存储格式；
更新部署须生成对应版本签名包。既有清单不能由平台静默覆盖。

## 验证

```sh
npm run build:all
npm run test:all
npm run typecheck:all
node scripts/smoke-plugin-admin.mjs
node scripts/smoke-plugin-ppt.mjs
MCP_SMOKE_SIGNED_UPGRADE=1 MCP_SMOKE_PRIVATE_NETWORK=1 node scripts/smoke-plugin-container.mjs
```

应用网关集成测试通过真实本地 HTTP 与 Upgrade 字节转发验证 Host、票据、会话、
重定向和禁用边界。客户域名、TLS 和完整原有产品浏览器业务链路须在部署环境
单独验收。共享资源池自动分配、配置/数据迁移协议、独立高权限 Runner、异机恢复
和完整 MCP 聚合 Tasks/Progress 尚不在本次交付范围。
