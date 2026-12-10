# 迁移前后验收基线

## 目标与范围

证明从三个独立产品仓库迁移到 MCP Suite 单仓后，产品边界、跨产品授权、持久化、浏览器入口和独立交付没有被单仓化破坏。

## 迁移前基线

上一阶段记录过以下旧仓库行为：跨产品 API Key 授权/撤销、产品独立构建、OpenLayers SQLite 恢复、Modra 历史导出、Cesium Redis 单写者与文件重启回放。当前单仓不保留这些旧仓库的原始 commit、运行环境和完整证据包，因此状态为 **prior-reported**，不能当作本次可复现的 pass。

## 迁移后 main 基线

环境：macOS 27.2.1（arm64）；Node.js 24.19.0；npm 11.17.0；仓库 revision `9e47c4a862cc23a762e3f166e18a3e9424e1db9d`；临时 SQLite、loopback 服务、独立浏览器 profile。以下结果均为 2026-12-10 在本工作树实测。

| 场景 | 命令/操作 | 观察结果 | 状态 |
|---|---|---|---|
| 四产品/控制面构建 | `npm run build:all` | 通过；Modra 与 OpenLayers 前端有 >500 kB chunk 警告，非构建失败 | pass |
| 全仓类型检查 | `npm run typecheck:all` | 通过 | pass |
| 全仓单元与集成测试 | `npm run test:all` | 1325 passed，3 skipped，0 failed（控制面 14、控制客户端 13、地图连接 10、Modra 167、Cesium 904/3 skipped、OpenLayers 217）；`test:modra` 另含 Rust kernel 23 passed | pass |
| 控制面与跨产品授权 | `npm run smoke:control` | 10 项 PASS；覆盖独立 UI/就绪、迁移 Key 的 Space、产品 scope、heartbeat、产品停机隔离、轮换、授权服务重启、双 Viewer 撤权、冻结导出回放 | pass |
| 默认图层 | `node scripts/smoke-default-layer-trees.mjs` | 5 项 PASS；真实 Chromium 验证两个产品发布/回滚、瓦片请求、用户 override 和重启恢复 | pass（`CHROME_PATH` 使用 Playwright `chrome-headless-shell`；本机 Chrome 159 在脚本首次 `Runtime.evaluate` 超时，详见[默认图层树](default-layer-trees.md)） |
| OpenLayers P5.6 浏览器回归 | `node products/openlayers-mcp/scripts/smoke-p56.mjs` | 3 项 PASS；2,048 要素大图层、SQLite 分页/统计、重启后缓冲渲染、几何与批量属性编辑 | pass |
| Modra 工作台投影 | `node products/modra/scripts/smoke-commit-feedback.mjs` | 4 项 PASS；v1 提交后的模型/列表/网格独立重试、预览确认、v2 读取失败与回退、项目切换竞态 | pass |
| 控制面 v3→v4 原地升级 | 独立脚本：v3 schema 文件含 Space 与启用 Key，交由当前 `Store` 打开 | `user_version` 3→4，代次表 1 行，Space/Key/授权保留，`authorize` 返回原 `spaceId` | pass（非仓库内测试） |

### 本轮未重跑的场景

- `node scripts/verify-independent-products.mjs all`、四个 Dockerfile 的本地构建与容器启动不在本轮命令范围内。上一轮 revision `11797ba` 的独立产品闭环与 4/4 容器结果属于历史记录，不能自动等同于 `9e47c4a` 已通过；需要时按[独立构建与容器](independent-delivery.md)重跑。
- `test:all` 中 Cesium 的 3 个 `redis-single-writer.integration.test.ts` 用例仍为 skipped。本轮没有启动临时 Redis，不能记为通过。
- 控制面监控页的真实 Chromium 乱序响应/刷新失败实验未在本轮重跑；当前只有 `latestRead` 单元测试和源码确认，见[控制面授权与监控](control-plane.md)。
- `npm run test:cad-kernel:modra` 未运行；历史记录仍属于 not-run / prior-reported，见[Modra Runtime](modra-runtime.md)。

## 结论

单仓 main `9e47c4a` 的构建、类型检查、全仓测试、跨产品授权 smoke、默认图层浏览器流程、OpenLayers 浏览器回归和 Modra 工作台浏览器流程均已在本轮本地隔离环境通过。迁移前证据属于 prior-reported；独立产品脚本、容器交付、Cesium Redis 与监控浏览器实验在本 revision 属于 not-run，需单独重跑后才能更新对应状态。源码确认不等于运行通过，报告中按 `pass`、`fail`、`blocked`、`not-run`、`source-confirmed` 区分。
