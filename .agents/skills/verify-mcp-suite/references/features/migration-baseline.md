# 迁移前后验收基线

## 目标与范围

证明从三个独立产品仓库迁移到 MCP Suite 单仓后，产品边界、跨产品授权、持久化、浏览器入口和独立交付没有被单仓化破坏。

## 迁移前基线

上一阶段记录过以下旧仓库行为：跨产品 API Key 授权/撤销、产品独立构建、OpenLayers SQLite 恢复、Modra 历史导出、Cesium Redis 单写者与文件重启回放。当前单仓不保留这些旧仓库的原始 commit、运行环境和完整证据包，因此状态为 **prior-reported**，不能当作本次可复现的 pass。

## 迁移后 main 基线

环境：macOS 27.2.1；Node.js 24.19.0；npm 11.17.0；Docker Engine 29.7.2；临时 SQLite、loopback 服务、独立 Chromium。仓库 revision：`11797ba58cdd1eb9bd359b8f8112f4b257343eb0`。

| 场景 | 命令/操作 | 观察结果 | 状态 |
|---|---|---|---|
| 全仓单元与集成测试 | `npm run test:all` | 1278 passed，3 skipped，0 failed | runtime-confirmed |
| 全仓类型检查 | `npm run typecheck:all` | 通过 | runtime-confirmed |
| 四产品/控制面构建 | `npm run build:all` | 通过；Modra 与 OpenLayers 前端有 >500 kB chunk 警告，非构建失败 | runtime-confirmed |
| 控制面与跨产品授权 | `npm run smoke:control` | 15 个 PASS；覆盖授权 scope、Space 隔离、Key 轮换/撤销、heartbeat、故障关闭、冻结导出和重启 | runtime-confirmed |
| 独立产品闭环 | `node scripts/verify-independent-products.mjs all` | 四个产品独立构建/类型检查及各自运行 smoke 通过 | runtime-confirmed |
| 默认图层 | `node scripts/smoke-default-layer-trees.mjs` | 真实 Chromium 验证 OpenLayers/ Cesium 发布、刷新、回滚、瓦片请求和 SQLite 重启 | runtime-confirmed |
| 四个 Docker 镜像 | 四个独立 Dockerfile，根目录作为 build context | 4/4 本地镜像构建成功；四个容器分别启动并通过各自 readiness/业务接口；测试容器已清理 | runtime-confirmed |

### 迁移后仍需区分的场景

- `test:all` 中 Cesium 的 3 个 `redis-single-writer.integration.test.ts` 用例默认跳过。main 基线不能把它们记为通过。
- 本次另在未合并的 Cesium 候选工作树使用临时 Redis 运行这 3 项，3/3 通过；该候选工作树仍有 TypeScript 类型错误，不能把候选结果并入 main 基线。
- 控制台监控乱序回归在未合并的控制面候选工作树用独立 Chromium 人工构造“新值 20 先到、旧值 10 后到”，旧请求 AbortSignal 取消且页面仍保留 20。该结果只证明候选 diff，不代表 main 已包含修复。

## 候选工作树结果（未合并）

- `suite-control-contracts`：基于 `fc626b5458bcb9f906ac8c595242204be47a3cc4` 的 dirty worktree。执行 `build:all`、`test:all`、`typecheck:all`、`smoke:control`、`smoke-default-layer-trees.mjs` 均通过；真实 Chromium 乱序响应实验通过。代码尚未提交/集成。
- `suite-cesium-persistence`：基于 `e31c987a2a99f3666eb8cf9c6f0b63d4c994a0b9` 的 dirty worktree。专项测试、真实 Redis 3 项、`build:cesium`、进程重启 smoke、真实 Chromium smoke 通过；`typecheck:cesium` 在 `runtime-app.ts`、`runtime-scene-http.ts`、`runtime-session-services.ts` 有 3 处 `Error.cause`/ES2020 lib 类型错误。代码尚未提交/集成，禁止合并。

## 结论

单仓 main 的构建、测试、跨产品授权、默认图层、产品独立闭环和容器启动基线已通过。迁移前证据属于 prior-reported；Cesium Redis 实测与控制台乱序修复属于未合并候选结果。只有候选代码修复类型检查、提交并集成后，才可更新 main 的对应状态。
