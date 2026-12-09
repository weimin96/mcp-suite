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

## 权威状态与假成功

项目 head、revision snapshot、branch history 和 Rust 输出几何是权威状态。预览、worker 已受理、前端场景已更新或导出按钮可见都不代表版本已提交。验证导出时应读取文件并核对内容/格式，而不是只检查 HTTP 状态。

## 验证状态

- **source-confirmed**：HTTP/MCP API、项目持久化、版本历史、Rust kernel 和导出入口。
- **runtime-confirmed（main revision `11797ba58cdd1eb9bd359b8f8112f4b257343eb0`）**：Modra server/Rust 测试及独立产品验证中的真实浏览器版本比较和 GLB/OBJ/STL 下载通过。
