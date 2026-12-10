# Modra Runtime

## 用户目标与入口

用户通过 Modra HTTP/MCP API 与 Web Viewer 创建项目、编辑几何和场景、查看历史版本/分叉、恢复历史并导出 GLB/OBJ/STL。Rust kernel 是几何计算实现，项目版本和持久化 head 由服务端管理。

源码依据：`products/modra/apps/server/`（`service.ts`、`index.ts`、`managed-runtime.ts`）、`products/modra/apps/web/`（`App.tsx`、`NativeInstancesWorkbench.tsx`、`api.ts`）、`products/modra/packages/shared/`、`products/modra/crates/modra-kernel/`、`products/modra/scripts/smoke-version-review.mjs`、`products/modra/scripts/smoke-commit-feedback.mjs`。

## 最小验证路径

```bash
npm run build:modra
npm run test:modra
node products/modra/scripts/smoke-commit-feedback.mjs
node scripts/verify-independent-products.mjs all
```

检查项目 API 与 MCP 读取相同的已提交版本；revision/branch history、fork lineage、undo/redo 和 restart restore 保持一致；导出文件能被实际下载并与已提交几何一致；无效几何或写入失败不能推进 project head。`smoke-commit-feedback` 需要 `agent-browser`、已构建的 `apps/server/dist` 与 `apps/web/dist`，使用临时项目目录和 loopback 端口。

## 工作台读取与投影刷新

- 打开项目、提交、确认预览和 SSE 刷新统一读取 `GET /api/projects/:id/workbench[?revision=N]`。服务端只解析一次主格式 head，用同一个 head 派生 `project`、`versions`、`geometryStatus`、`featureGraph`，响应带唯一 `revision` 与保留的 `legacyRevision`；过期 revision 返回 409 和 `actualRevision`，不会静默返回另一个版本。
- 网格是唯一延后的读取：快照返回 `meshDeferred:true` 且不含网格字节，前端再按快照 revision 请求 `/mesh.bin?revision=N`。只有项目、打开代次和 revision 都仍匹配时，新网格才被记为当前网格；加载期间保留同项目上一 revision 的网格仅作显示回落，切换项目或格式时立即清空。
- v2 主格式时快照为 `format:'v2'`，`versions`、`geometryStatus`、`featureGraph` 恒为 `null`，不重新计算 v1 投影；切回 v1 后快照恢复完整投影。
- 前端把模型快照、项目列表和网格拆成三条独立读取：各自有代次/请求号保护，失败时只影响本投影，并提供独立重试入口（“重试模型刷新”“重试实例刷新”、列表重载），不因一次失败重新拼接多个端点。
- v2 保存成功后，工作台保留上次可用投影并显示已保存 revision；投影刷新失败时标记“已保存，刷新失败”，在重试成功前暂停编辑（`busy` 包含读取错误），避免在陈旧画面上继续提交。

## 权威状态与假成功

项目 head、revision snapshot、branch history 和 Rust 输出几何是权威状态。预览、worker 已受理、前端场景已更新、保存按钮返回成功或导出按钮可见都不代表版本已提交，也不代表工作台投影已刷新。验证导出时应读取文件并核对内容/格式，而不是只检查 HTTP 状态。`workbench` 的 409 是版本冲突信号，不是可忽略的重试噪声；`meshDeferred:true` 表示网格尚未读取，不能据此判断几何为空。

## 可选的 OCCT 精确几何内核（cad-kernel）

`products/modra/crates/modra-cad-kernel` 是基于 OCCT 8.0.2 的独立 Rust 库（精确 B-rep 基础实体、布尔、圆角/倒角、拓扑历史、测量、STEP 导入导出）。它是**可选入口**，不是 Modra 运行时的一部分：

- 入口：`npm run build:cad-kernel:modra`、`npm run test:cad-kernel:modra`（`bash products/modra/scripts/build-cad-kernel.sh build|test`）。
- 不在默认门禁内：`build:all` / `test:all` / `typecheck:all` 都不包含它，`products/modra/Dockerfile` 与 `scripts/verify-independent-products.mjs` 也只使用网格内核 `modra-kernel`。
- 额外依赖：能够下载 OCCT `V8_0_2` 源码（约 30 MB，走 `codeload.github.com`）、拉取 crates.io 依赖，以及 CMake 3.21+、C++17 工具链和 `sha256sum`/`shasum`。`MODRA_CACHE_DIR` 可指定下载与解包缓存，`CARGO_TARGET_DIR` 可指定构建目录。
- 验证边界：通过该入口只能证明精确几何库本身可用；在接入 v1/v2 项目文档、持久化特征树、REST/MCP 与 Web 之前，不能声称 Modra 已支持精确 B-rep 或 STEP。

## 验证状态

- **source-confirmed**：HTTP/MCP API、项目持久化、版本历史、Rust kernel、导出入口、workbench 单一 head 快照、网格延后读取和前端三条独立重试路径。
- **pass（main `9e47c4a`，2026-12-10，本工作树实测）**：`npm run test:modra` 167/167（Node 测试，含 `workbench-snapshot` 的 revision 绑定、409、v2 空投影与 v1/v2 切换），Rust kernel 23/23。
- **pass（main `9e47c4a`，2026-12-10，真实 Chromium）**：`node products/modra/scripts/smoke-commit-feedback.mjs` 4 项 PASS，覆盖 v1 提交后模型/列表/网格独立重试、预览确认在读取失败后仍有效、v2 激活后渲染计划失败但可重试且不产生写入、切回 v1，以及项目切换后丢弃迟到读取。
- **not-run**：`verify-independent-products.mjs all` 中的真实浏览器版本比较与 GLB/OBJ/STL 下载未在本 revision 重跑；上一 revision 的结果不能自动沿用。
- **not-run（cad-kernel，2026-12-10）**：`npm run test:cad-kernel:modra` 尝试失败于环境而非代码——OCCT `V8_0_2` 源码从 codeload 下载超时（`curl` exit 56），且离线 cargo 缓存缺少 `bumpalo` 等依赖；未产出构建或契约测试结果，不能计为通过。恢复网络后按上面的可选入口重跑。
- **prior-reported，本机不可复核（cad-kernel）**：迁移任务 `suite-modra-geometry-backend` 曾记录 `npm run test:cad-kernel:modra` 成功。2026-12-10 核对本机：其 worktree 无 `crates/modra-cad-kernel/target/`，`~/.cache/modra` 为空，找不到任何构建或测试产物。在该入口重新跑出结果前，不要把这批记录当作当前可复现的通过证据。
