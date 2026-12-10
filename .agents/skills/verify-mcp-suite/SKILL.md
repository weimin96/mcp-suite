# MCP Suite 项目验证地图

## 范围

本 Skill 覆盖 MCP Suite 单仓中的跨产品控制面、Modra、Cesium MCP、OpenLayers MCP，以及四个独立容器交付入口。它是验证入口索引，不替代产品自身测试、ADR、部署流程或生产授权。

功能索引见 [references/features/README.md](references/features/README.md)。本地图按用户任务组织；没有列出的场景不代表已覆盖。

## Launch

### 本地工程门禁

在仓库根目录执行。首次安装或锁文件变化后才运行 `npm ci`。

```bash
npm run build:all
npm run test:all
npm run typecheck:all
```

必须按此顺序执行。干净工作树中的 Cesium 子进程测试依赖已构建的 workspace 产物；单独运行 `test:all` 可能因缺少 dist 产物而失败。以上命令验证根 npm workspace 的四个产品/控制面代码，不等同于独立容器启动或真实浏览器业务验收。

2026-12-10 在 main `9e47c4a` 实测：`build:all`、`typecheck:all`、`test:all` 全绿。`test:all` 为 1325 passed / 3 skipped（控制面 14、控制客户端 13、地图连接 10、Modra 167、Cesium 904 通过 + 3 Redis skipped、OpenLayers 217）；`test:modra` 另含 Rust kernel 23 passed。

### 隔离运行验收

优先复用已有自清理脚本，不手工启动共享或生产服务：

```bash
npm run smoke:control
node scripts/verify-independent-products.mjs all
node scripts/smoke-default-layer-trees.mjs
node products/openlayers-mcp/scripts/smoke-p56.mjs
node products/modra/scripts/smoke-commit-feedback.mjs
```

脚本使用临时 SQLite、临时工作目录、随机本机端口和独立测试进程；执行前阅读对应脚本，确认当前版本仍保持 loopback/临时数据/自动清理约束。不要同时复用同一浏览器 profile 或测试数据库。后两个脚本依赖已构建的产品与 `agent-browser`，会创建独立命名 session。

`smoke-default-layer-trees.mjs` 使用原始 CDP 驱动 Chromium。若在首次 `Runtime.evaluate` 处超时，先用 `CHROME_PATH` 指向一个包装脚本，在真实 Chrome 后附加 `--use-mock-keychain` 重跑：脚本使用临时目录下的 profile，macOS 上 Chrome 会因钥匙串访问阻塞而表现为 CDP 调用超时。只有包装后仍失败，才考虑换用其他 Chromium 构建。不要把这类超时直接记为产品失败，也不要在未重跑前记为通过。

### Cesium 专项运行

在 `products/cesium-mcp` 目录执行：

```bash
node scripts/scene-history-restart-smoke.mjs
node --import tsx scripts/control-browser-smoke.mts
```

Redis 单写者集成测试默认跳过。只有在本机启动独立、仅绑定 loopback 的临时 Redis 后，才设置 `CESIUM_TEST_REDIS_PORT`：

```bash
CESIUM_TEST_REDIS_PORT=<loopback-host-port> npx vitest run packages/cesium-mcp-runtime/src/redis-single-writer.integration.test.ts
```

测试结束必须停止本次创建的 Redis 容器。不要把生产 Redis 地址写入环境、日志或地图。

### 独立容器构建

Docker build context 固定为仓库根目录；四个 Dockerfile 独立维护：

```bash
docker build -f apps/control-plane/Dockerfile -t <local-control-plane-tag> .
docker build -f products/modra/Dockerfile -t <local-modra-tag> .
docker build -f products/cesium-mcp/Dockerfile -t <local-cesium-tag> .
docker build -f products/openlayers-mcp/Dockerfile -t <local-openlayers-tag> .
```

构建成功不等于镜像可运行。容器启动验收必须使用临时状态目录、随机本机端口和测试凭据，并核对各产品自己的 readiness/业务接口。不得 push、部署或连接生产资源。

## Doctor（只读）

首次操作、测试异常或端口冲突后，先确认工作树、进程、端口、数据归属和授权身份：

```bash
git status --short --branch
dsc status --json
dsc check --json
docker ps --format '{{.Names}} {{.Status}} {{.Ports}}'
```

只检查本次任务所属的本地容器/进程。检查环境变量时只列变量名或是否存在，不输出 token 值。不要仅凭端口开放判定服务 ready；必须使用对应 health/readiness 或业务读接口。

已核实的容器探针边界：

- Control Plane：`GET /readyz`。
- Modra：`GET /api/health`。
- OpenLayers Runtime：`GET /health`。
- Cesium：`GET /api/status` 位于 `CESIUM_WS_PORT` 对应的 HTTP/WebSocket 服务；MCP Streamable HTTP 使用 CLI `--port` 对应的 `/mcp` 端口。不要把 MCP 端口的 `/` 404 误判成 Runtime 未启动。

控制面目录代次与版本可以只读核对：`sqlite3 <MCP_CONTROL_SQLITE_PATH> 'PRAGMA user_version; SELECT epoch,previous_epoch,rotated_at FROM mcp_catalog_epoch;'`。对运行中的库只执行查询，不写入；恢复演练应在副本上做。

## Drive（真实入口）

- 控制面授权、Space、轮换、撤销、运行时 heartbeat：优先 `npm run smoke:control`；Space 用 `GET/POST /api/admin/spaces`，`POST /api/admin/keys` 可选 `spaceId`（省略时与 Key 同事务创建 Space）。需要定位时使用 `apps/control-plane/test/` 与产品自己的 HTTP/MCP/WS 集成测试。
- 控制面目录代次：只在整库恢复到较早快照后，用管理员凭据 `POST /api/admin/default-layers/epoch/rotate`，再核对 `X-MCP-Catalog-Epoch`、发布读取与冻结状态（冻结时轮转返回 409）。正常发布和回滚不轮转。
- 监控页：用真实浏览器验证刷新失败保留上次采样并标为陈旧、超时/断连/迟到响应不覆盖新状态。只跑 `monitor-freshness` 只能证明选择器逻辑，不能证明页面渲染与轮询。
- 默认图层：使用管理 UI 的 `/admin/default-layers`、实际 Viewer 加载和 `node scripts/smoke-default-layer-trees.mjs`；不以草稿保存或 API 受理代替 Viewer 已加载。
- OpenLayers：使用产品 Viewer、Runtime `/mcp`、WFS/WMS/WMTS 与 SQLite 真实恢复脚本；持久写入传 `operationId` + `expectedMapRevision`，丢响应后用同一请求重试或 `get_mutation_receipt`；独立产品复验入口为 `node scripts/verify-independent-products.mjs all`。
- Cesium：通过 MCP `/mcp` 与真实 Viewer WebSocket 操作；相机命令返回 `cameraApplied` 时继续核对 `viewSaveStatus` 与视角保存，Viewer 就绪以 Runtime `session.readiness` 阶段为准；使用 Redis 集成、文件重启和 Chromium smoke 验证持久化及 Viewer 恢复。
- Modra：通过 HTTP/MCP 项目 API 与真实 Web Viewer 验证版本历史、分叉、恢复和导出；工作台读取 `/api/projects/:id/workbench` 的版本绑定快照，网格按 revision 延后读取；独立产品脚本会运行 `scripts/smoke-version-review.mjs`，工作台投影用 `node products/modra/scripts/smoke-commit-feedback.mjs`。可选 OCCT 精确几何内核用 `npm run test:cad-kernel:modra` 单独验证，它不在默认门禁、容器镜像或独立产品脚本内，且需要联网构建 OCCT 源码，边界见 [Modra Runtime](references/features/modra-runtime.md)。
- 浏览器人工验收使用 `agent-browser` 独立命名 session，不复用用户 Chrome profile。操作后重新 snapshot/读取页面，并独立核对 API、SQLite、文件或导出结果。

## Assert（权威状态与假成功）

- 授权：核对服务端产品 scope、Space 归属、同一 Space 多 Key、轮换/撤销后新请求被拒绝、现有 Viewer 断开及控制面故障时 fail-closed；不能只看按钮隐藏或 UI 文案。`ControlError.kind` 决定结论：上游 401（Runtime 身份）是 503 运维故障，403 才是用户失权；Viewer 复查在故障宽限内保留连接，撤权立即断开。
- 异步监控：只允许当前 view/最新请求更新 UI；旧响应晚到不能覆盖新状态，刷新失败应保留上次成功采样并标记陈旧。页面计数应与控制面聚合的有效 heartbeat 一致；“最后成功采样”时间不是 Runtime 在线证明。
- 目录代次：区分正常发布/回滚与整库恢复。同一代次内 revision 必须单调，旧 revision 应被拒绝；只有恢复旧快照后才轮转代次，并把“轮转后相同 revision 被接受”和“新代次内回退仍被拒绝”都验到。
- 默认图层：区分 draft、published head、Viewer 已获取版本和实际绘制；发布/回滚后检查真实 tile/WMS/WMTS 请求及可见像素。代次响应头缺失或格式非法不得被当成重置。
- OpenLayers：区分“MCP 已受理”“SQLite 已提交”“回执可查”。`get_mutation_receipt` 的 `committed` 是持久化证据，`unknown` 只表示过期或未提交；重启和离线后仍可查询才算回执成立。增量补丁只适用于已协商的图层元数据、要素内容和相机提交，其余写入仍是整图快照；旧 Viewer/旧 Runtime 应回退整图。SQLite 已提交状态是编辑/分析权威数据，Viewer ACK/渲染确认是另一条完成边界。
- Cesium：文件/Redis 持久化成功、浏览器事件 ACK、Viewer 已恢复是三个不同状态；ACK/HTTP 成功必须晚于权威持久化完成。`cameraApplied` 只表示相机已应用，`viewSaveStatus:'unconfirmed'` 表示视角未保存；`socket-open` 不等于 `ready`。Redis 写入必须受单写者 lease/fencing 约束。
- Modra：项目 head、revision/branch history、快照摘要和导出字节是权威状态；不能以 UI 预览、worker 已受理、保存成功或下载按钮出现代替持久化和文件内容验证。`workbench` 快照绑定一个 revision，409 表示冲突；保存成功不等于投影刷新成功，v2 主格式下不重算 v1 投影。

## Evidence & Cleanup

每个场景记录 feature/scenario、expected、observed、command/steps、result、environment、实际 revision，以及 fixture/real dependency 边界。结果只使用 `pass`、`fail`、`blocked`、`not-run`；测试套件自身跳过的用例记为 `skipped`；源码事实标为 `source-confirmed`，不能冒充 runtime pass。

优先复用测试输出、脚本日志和 CI artifact；不要为每次运行创建重复报告。证据不得包含 token、生产地址、客户数据或密码。只清理本次创建的临时 SQLite、目录、Redis/Docker 容器和浏览器 session；不停止共享实例、不删除既有资源。结束前确认本次容器/进程已退出，证据仍可读取。

## 安全边界

- 本地图默认只允许本地隔离环境；生产默认只读。没有明确授权，不写生产数据库、不轮换真实密钥、不发布默认图层、不停止线上 Runtime、不 push、不部署。
- `docker build` 仅构建本地镜像；`docker run` 仅用于本次创建的 loopback 临时容器。镜像标签不代表发布。
- 迁移前旧仓库和旧运行数据保持只读；不要把 `.env`、密钥、运行数据、`node_modules` 或构建产物纳入仓库。
