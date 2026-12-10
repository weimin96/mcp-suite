# Modra Runtime

## 用户目标与入口

用户通过 Modra HTTP/MCP API 与 Web Viewer 创建项目、编辑几何和场景、查看历史版本/分叉、恢复历史并导出 GLB/OBJ/STL。Rust kernel 是几何计算实现，项目版本和持久化 head 由服务端管理。

源码依据：`products/modra/apps/server/`、`products/modra/apps/web/`、`products/modra/packages/shared/`、`products/modra/crates/modra-kernel/`、`products/modra/scripts/smoke-version-review.mjs`。

## 最小验证路径

```bash
npm run build:modra
npm run test:modra
node scripts/verify-independent-products.mjs all
```

检查项目 API 与 MCP 读取相同的已提交版本；revision/branch history、fork lineage、undo/redo 和 restart restore 保持一致；导出文件能被实际下载并与已提交几何一致；无效几何或写入失败不能推进 project head。

## 可选的 OCCT 精确几何内核（cad-kernel）

`products/modra/crates/modra-cad-kernel` 是基于 OCCT 8.0.2 的独立 Rust 库（精确 B-rep 基础实体、布尔、圆角/倒角、拓扑历史、测量、STEP 导入导出）。它是**可选入口**，不是 Modra 运行时的一部分：

- 入口：`npm run build:cad-kernel:modra`、`npm run test:cad-kernel:modra`（`bash products/modra/scripts/build-cad-kernel.sh build|test`）。
- 不在默认门禁内：`build:all` / `test:all` / `typecheck:all` 都不包含它，`products/modra/Dockerfile` 与 `scripts/verify-independent-products.mjs` 也只使用网格内核 `modra-kernel`。
- 额外依赖：能够下载 OCCT `V8_0_2` 源码（约 30 MB，走 `codeload.github.com`）、拉取 crates.io 依赖，以及 CMake 3.21+、C++17 工具链和 `sha256sum`/`shasum`。`MODRA_CACHE_DIR` 可指定下载与解包缓存，`CARGO_TARGET_DIR` 可指定构建目录。
- 验证边界：通过该入口只能证明精确几何库本身可用；在接入 v1/v2 项目文档、持久化特征树、REST/MCP 与 Web 之前，不能声称 Modra 已支持精确 B-rep 或 STEP。

## 权威状态与假成功

项目 head、revision snapshot、branch history 和 Rust 输出几何是权威状态。预览、worker 已受理、前端场景已更新或导出按钮可见都不代表版本已提交。验证导出时应读取文件并核对内容/格式，而不是只检查 HTTP 状态。

## 验证状态

- **source-confirmed**：HTTP/MCP API、项目持久化、版本历史、Rust kernel 和导出入口。
- **runtime-confirmed（main revision `11797ba58cdd1eb9bd359b8f8112f4b257343eb0`）**：Modra server/Rust 测试及独立产品验证中的真实浏览器版本比较和 GLB/OBJ/STL 下载通过。
- **not-run（cad-kernel，2026-12-10）**：`npm run test:cad-kernel:modra` 尝试失败于环境而非代码——OCCT `V8_0_2` 源码从 codeload 下载超时（`curl` exit 56），且离线 cargo 缓存缺少 `bumpalo` 等依赖；未产出构建或契约测试结果，不能计为通过。恢复网络后按上面的可选入口重跑。
- **prior-reported，本机不可复核（cad-kernel）**：迁移任务 `suite-modra-geometry-backend` 曾记录 `npm run test:cad-kernel:modra` 成功。2026-12-10 核对本机：其 worktree 无 `crates/modra-cad-kernel/target/`，`~/.cache/modra` 为空，找不到任何构建或测试产物。在该入口重新跑出结果前，不要把这批记录当作当前可复现的通过证据。
