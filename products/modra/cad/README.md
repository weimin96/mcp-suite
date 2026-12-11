# Modra 精确 CAD 特征文档

`products/modra/cad` 是一个独立的 TypeScript 库，把有界的特征文档编译成现有 `modra-cad-kernel` 的精确 B-rep CLI 协议 v1，并在真实 OCCT 进程上重放、测量和校验。它不保存工程、不分配修订、不生成渲染网格，也不依赖 `@modra/server` 或 `@modra/shared` 的内部实现。

## 文档 v1

```json
{
  "version": 1,
  "units": "mm",
  "features": [
    { "id": "plate", "kind": "box", "size": [20, 20, 4], "origin": [0, 0, 0] },
    { "id": "drill", "kind": "cylinder", "radius": 2, "height": 6, "origin": [10, 10, -1] },
    {
      "id": "drilled",
      "kind": "boolean",
      "operation": "subtract",
      "target": "plate",
      "tools": ["drill"]
    },
    {
      "id": "rounded",
      "kind": "fillet",
      "source": "drilled",
      "radius": 0.5,
      "edges": [
        {
          "edgeId": "plate/edge/0",
          "signature": {
            "length": 4,
            "center": [0, 0, 2],
            "curveKind": "line"
          }
        }
      ]
    }
  ],
  "outputs": [
    { "id": "plate-out", "featureId": "plate" },
    { "id": "rounded-out", "featureId": "rounded" }
  ]
}
```

- `version` 必须是 `1`，`units` 必须是 `mm`。未知字段、未知 feature kind 和越界值都会被拒绝。
- 每个 feature 的 `id` 是稳定标识，编译后也直接作为同批次 CLI shape ID。参数补丁不能修改 ID 或 kind。
- `outputs` 是显式输出节点。每个输出 ID 和 feature 引用都稳定且唯一，重放时对应一条 `inspect`，返回精确体积、面积、质心和包围盒。
- 边引用必须包含从真实 `topology` 结果取得的 `length`、`center`、`curve_kind` 签名。只传 ID 不够：上游参数修改后，继承的 ID 可能仍然存在但指向不同几何。
- 支持的特征：`box`、`cylinder`、`cone`、`sphere`、`torus`、`boolean`、`translate`、`rotate`、`scale`、`fillet`、`chamfer`。不支持 `import_step`、网格、约束求解、草图或任意 CLI 命令。

### Feature 参数

| kind | 字段 | CLI op |
| --- | --- | --- |
| `box` | `size`、`origin` | `box` |
| `cylinder` | `radius`、`height`、`origin` | `cylinder` |
| `cone` | `baseRadius`、`topRadius`、`height`、`origin` | `cone` |
| `sphere` | `radius`、`center` | `sphere` |
| `torus` | `majorRadius`、`minorRadius`、`center` | `torus` |
| `boolean` | `operation`（`union`/`subtract`/`intersect`）、`target`、`tools` | `boolean` |
| `translate` | `source`、`offset` | `translate` |
| `rotate` | `source`、`origin`、`axis`、`angleRadians` | `rotate` |
| `scale` | `source`、`center`、`factor` | `scale` |
| `fillet` | `source`、`radius`、`edges` | `fillet` |
| `chamfer` | `source`、`distance`、`edges` | `chamfer` |

## 编译器

`compileDocument(document, options?)` 是纯函数。它不启动进程、不访问文件、不修改输入，返回：

- `featureOrder`：确定性的依赖拓扑序；
- `featureCommands`：只含 feature 的精确 CLI 命令；
- `probe`：有 `fillet`/`chamfer` 时的拓扑探测批次，否则为 `null`；
- `build`：最终批次，依次为 feature 命令、每个输出一条 `inspect`、可选 `distance`、可选 `export_step`；
- `outputs`、`shapeByFeature`、`limits`。

依赖图按文档位置稳定打破平局，不使用对象键或 `Set` 的偶然顺序。缺失引用、重复 ID、自引用和环都会在编译前被拒绝，环错误附带实际闭合路径。

### 边引用与 stale topology

有 blend 时编译两个批次：

1. **probe**：按拓扑序创建所有 blend source 的祖先，再对每个唯一 source 追加 `topology`。它不会执行最终输出、测量或 STEP。
2. **build**：只有全部边检查通过后才执行。

重放会按 `edgeId` 查找真实边，并在 `1e-6 mm + 1e-9 × 量级` 容差内比较长度、中心和曲线类型。有 blend 时祖先会被 probe 和 build 各构建一次，调用方的超时与内存预算应覆盖两个独立进程。缺失 ID 或签名不一致都会抛出 `stale_topology`，`build` 不会启动，因此不会用过期选择生成新几何、输出或 STEP。链式 blend 的 probe 可能需要先计算上游 blend 才能暴露下游 source 的拓扑；即便如此，只要任一检查失败，最终批次仍不会运行，也不会产生可消费输出。

### 典型错误码

`unsupported_version`、`invalid_document`、`invalid_parameter`、`duplicate_id`、`dangling_dependency`、`dependency_cycle`、`invalid_output`、`feature_not_found`、`limit_exceeded`、`invalid_option`、`stale_topology`、`revision_conflict`、`invalid_snapshot`、`executor_unavailable`、`process_failure`、`timeout`、`invalid_response`、`kernel_error`、`invalid_geometry`、`io_error`。

## 参数补丁与重编译

```ts
const patched = applyParameterPatch(document, {
  kind: 'box',
  featureId: 'plate',
  params: { size: [24, 20, 4] }
});
const plan = compileDocument(patched);
```

`applyParameterPatch` 只接受与目标 feature kind 匹配的参数子集，拒绝 ID/kind 修改、未知参数和空参数，并重新执行完整文档校验。缺失依赖或新环会直接拒绝，原文档不变。`patchAndCompile` 在一次调用中完成补丁和编译；编译失败时不会返回半更新结果。

## 重放与修订快照

```ts
const invoker = createCliInvoker({ binaryPath: kernelPath });
const snapshot = createCadSnapshot(document, 'rev-42');
const result = await replaySnapshot(invoker, snapshot, {
  expectedRevision: 'rev-42',
  stepOutput: 'plate-out',
  stepOutPath: '/owned/scratch/plate.step'
});
```

- `createCadSnapshot` 校验并深冻结文档，值包含调用方自己的 `revision` 字符串。它不保存、不缓存、不跟踪任何工程状态。
- `replaySnapshot` 在执行前比较 `expectedRevision`；不一致时抛出 `revision_conflict`，编译器、probe 和子进程都不会启动。
- 持久化、修订分配、并发冲突处理和 snapshot 归属由现有工程权威负责。本库不提供可变工程存储，也不写工程数据。
- `replayDocument` 直接编译并执行文档，返回 `revision: null`。
- 所有 kernel 结果按命令位置一一校验；输出必须 `valid: true`，否则 `invalid_geometry`。
- STEP 路径只能通过调用方传给 `createCliInvoker` 的绝对 `stepOutPath`，JSON 中不能声明路径。kernel 独占创建文件；调用方负责临时目录和清理。
- 不产生网格，也不把三角形或 CSG 网格当作精确结果。

## 精确限制

这些限制与 `products/modra/docs/cad-kernel-cli.md` 的协议 v1 保持一致，并在编译/重放时实际检查。

| 项目 | 限制 |
| --- | --- |
| 文档 feature 数 | 1–48 |
| 输出节点数 | 1–12，每 feature 最多一个输出 |
| distance 测量数 | 0–8 |
| feature/output ID | 1–128 个 ASCII 字母、数字、`_`、`-` |
| CLI shape ID | 与 feature ID 相同，批次内唯一 |
| Boolean tools | 1–32 个互不重复且不含 target 的 feature ID |
| blend edges | 每个 feature 1–32 个互不重复的边引用 |
| 边拓扑 ID | 1–192 个可打印 ASCII 字节 |
| 边签名长度 | 有限且 > 0，来自真实 topology |
| 边签名中心 | 有限值，来自真实 topology，不受输入坐标上限约束 |
| 坐标 | 每分量绝对值 ≤ 1,000,000 mm |
| 尺寸/半径/高度/圆角/倒角 | `(0, 1,000,000]` mm |
| 圆锥半径 | `[0, 1,000,000]` mm，两个半径必须不同 |
| 圆环主/次半径 | `(0, 1,000,000]` mm，主半径必须大于次半径 |
| 旋转轴 | 非零，每分量绝对值 ≤ 1,000,000 |
| 旋转角 | 绝对值 ≤ 1,000,000 rad |
| 缩放因子 | `(0, 1,000,000]` |
| 每批命令 | 1–64 条 |
| build 批 | feature 数 + 输出 inspect 数 + distance 数 + 可选 STEP 命令 ≤ 64 |
| probe 批 | 祖先集合（含 source）的 feature 数 + 唯一 blend source 的 topology 数 ≤ 64 |
| 每批 JSON 请求 | ≤ 256 KiB |
| 每批 JSON 响应 | ≤ 8 MiB |
| STEP 输入/输出 | 各 ≤ 32 MiB（本库只导出） |
| 进程超时 | 默认 120 s，可配置 1–600 s |
| stderr 诊断保留 | 默认 64 KiB，可配置 0–1 MiB |
| 边签名容差 | 绝对 1e-6 mm + 相对 1e-9 |

超出具体批次数或字节数会在启动 kernel 前抛出 `limit_exceeded`。文档数限制并不保证任意组合都能编译；例如 48 个 feature、12 个输出、8 个 distance 和 STEP 会超过 64 条 build 命令。

## 集成要求

1. 将 `products/modra/cad` 加入根 `package.json` 的 `workspaces`，并按现有产品入口补充独立的 `test`、`typecheck`、`build` 脚本。根目录仍是唯一 `package-lock.json` 权威位置。
2. 消费方通过包导出 `@modra/cad-features` 使用；不要从 `products/modra/cad/src` 之外复制 schema 或依赖 `@modra/server` / `@modra/shared` 内部结构。
3. 运行期由调用方提供可信的 `binaryPath`。测试默认使用 `/tmp/modra-t28-target.w9Nh1q/release/modra-cad-kernel`，可用 `MODRA_CAD_KERNEL` 指向同协议 v1 的真实构建。
4. Worker 每次 replay 使用独立进程和自有临时目录；不要跨请求保留 kernel 会话。设置与模型复杂度匹配的超时和资源上限。
5. 面向用户的入口应展示 kernel `kernel_info` 返回的 `license_notice`（OCCT LGPL 2.1 + exception 声明），不得移除第三方许可信息。
6. 工程权威负责 revision 分配、持久化、并发控制和删除语义。本库只接受不可变 snapshot 并返回测量结果；不得把它改造成第二个可变工程存储。
7. 环境需要 Node.js ≥ 22.18（仓库已声明），以便直接运行 TypeScript 测试；若生产构建不运行 TS 源码，使用现有 `tsup`/`tsc` 流程产物。类型检查需要 `typescript` 与 `@types/node`。

## 验证

在本目录运行：

```sh
node --test test/*.test.ts
npm run typecheck   # 工作区安装 typescript 与 @types/node 后
```

测试直接启动真实 OCCT 8.0.2 CLI，覆盖：

- Exact Boolean 体积、输出包围盒与参数编辑后的精确 distance；
- 全部 primitive、translate/rotate/scale 和 chamfer 的真实体积/包围盒；
- 圆角在未失效参数编辑后的实际体积/包围盒；
- 上游尺寸变化导致边签名失效时 `stale_topology`，并确认最终 build 未启动；
- 缺失边 ID；
- 编译确定性与全部 feature 到协议命令的映射；
- 环、悬空引用、重复 ID、未知字段/kind、参数和批次上限；
- 参数补丁不可变性及补丁引入依赖错误；
- 不可变 snapshot、修订冲突在进程启动前拒绝；
- STEP 独占输出路径和最终命令约束；
- 真实 CLI 对不支持命令返回带 `cliCode` 的类型化 `kernel_error`；
- 实际 kernel 版本 `OCCT 8.0.2`。
