# Modra 精确 CAD CLI

`modra-cad-kernel` 是 OCCT 8.0.2 `CadSession` 的进程入口。每次调用在 stdin 读取一个 UTF-8 JSON 请求，读到 EOF 后执行。每批使用独立会话，同一批的后续命令可以按 ID 引用先前创建的精确 B-rep 形状。

## 构建和运行

在仓库根目录执行：

```sh
bash products/modra/scripts/build-cad-kernel.sh build
printf '%s\n' '{"version":1,"commands":[{"op":"box","id":"base","size":[10,20,30],"origin":[0,0,0]},{"op":"inspect","id":"base"}]}' |
  products/modra/crates/modra-cad-kernel/target/occt-8.0.2/release/modra-cad-kernel
bash products/modra/scripts/build-cad-kernel.sh test
```

如果设置了 `CARGO_TARGET_DIR`，在该目录的 `release/` 下查找可执行文件。macOS 和 Linux 构建产物在原构建目录查找 OCCT bridge 共享库，分发时需一起提供该共享库并配置加载路径。可用 `kernel_info` 获取实际 OCCT 版本和第三方许可声明。

## 协议 v1

请求字段为 `version: 1` 和 `commands`。命令按下表传递，字段均为必填。长度和坐标单位为毫米，面积为平方毫米，体积为立方毫米。形状 ID 由 1–128 个 ASCII 字母、数字、下划线或连字符组成，批次内唯一。

| `op` | 参数 | 结果 |
| --- | --- | --- |
| `kernel_info` | 无 | `engine`、`version`、`license_notice` |
| `box` | `id`、`size`、`origin` | `id`，`origin` 为最小角点 |
| `cylinder` | `id`、`radius`、`height`、`origin` | `id`，从底面中心沿 +Z |
| `cone` | `id`、`base_radius`、`top_radius`、`height`、`origin` | `id`，从底面中心沿 +Z。任一半径可为零，两半径须不同 |
| `sphere` | `id`、`radius`、`center` | `id` |
| `torus` | `id`、`major_radius`、`minor_radius`、`center` | `id`，轴为 +Z，主半径须大于次半径 |
| `boolean` | 输出 `id`、`operation`、`target`、`tools` | `id`、`changes`。操作为 `union`、`subtract` 或 `intersect`，工具列表不能含目标 |
| `fillet` | 输出 `id`、`source`、`edges`、`radius` | `id`、`changes`，等半径圆角 |
| `chamfer` | 输出 `id`、`source`、`edges`、`distance` | `id`、`changes`，等距倒角 |
| `distance` | `a`, `b` | `{"distance":3,"on_a":[2,0,0],"on_b":[5,0,0]}` (example) |
| `translate` | `id`, `source`, `offset` | `{"id":"moved"}` |
| `rotate` | `id`, `source`, `origin`, `axis`, `angle_radians` | Object containing the new `id` |
| `scale` | `id`, `source`, `center`, `factor` | Object containing the new `id` |
| `inspect` | `id` | `valid`、`kind`、`volume`、`area`、`center_of_mass`、`bounds`、`topology` 计数 |
| `topology` | `id` | `faces`、`edges`、`vertices`，各条目含 `id` 和 `index`。面含 `area`、`center`、`surface_kind`，边含 `length`、`center`、`curve_kind`，顶点含 `point` |
| `tessellate` | `id`、`linear_deflection`、`angular_deflection` | `id`、`positions`、`normals`、`indices`。只读取已有形状，不创建新形状 |
| `import_step` | 新 `id` | `id`。读取启动参数 `--step-in FILE` 指定的文件 |
| `export_step` | 已有 `id` | `byte_length`。须为末条命令，写入启动参数 `--step-out FILE` 指定的新文件 |

`size`、`origin`、`center` 均为长度为 3 的数字数组。坐标绝对值上限为 1,000,000 mm，尺寸须大于零且不超过 1,000,000 mm，允许为零的圆锥半径除外。工具和边选择列表接受 1–32 个互不重复的字符串，边 ID 最长为 192 字节。边选择应传入对应 `source` 的 `topology.edges[].id`，例如 `plate/edge/0`。拓扑 ID 为不透明字符串，可能由前序形状继承。STEP 重新导入会为新形状生成拓扑 ID。`changes` 的每一项包含 `source_id`、`relation` 和 `target_ids`。

响应在 stdout 输出一个以换行结尾的 JSON 对象。成功时退出码为 0，`results` 与 `commands` 一一对应。失败时退出码为 1，批次在首个错误处停止，响应包含 `error.code` 和 `error.message`，命令执行错误另有从 0 开始的 `error.command_index`。未知字段或命令返回 `invalid_request`，不支持的版本返回 `unsupported_version`。其他错误码包括 `invalid_input`、`limit_exceeded`、`shape_not_found`、`shape_already_exists`、`topology_not_found`、`kernel_failure`、`io_error` 和 `serialization_error`。

```json
{"version":1,"ok":true,"results":[{"id":"base"}]}
```

```json
{"version":1,"ok":false,"error":{"code":"shape_not_found","message":"CAD shape not found: base","command_index":0}}
```

## 精确测量与变换

- Distance and its witness points use millimeters. `on_a` and `on_b` follow operand order. OCCT may choose any of several equally close pairs. Contact and solid overlap give zero distance. An overlap witness can lie inside a solid.
- `offset`, `origin`, and `center` are three-component vectors in millimeters. Their components must lie in `[-1000000, 1000000]`.
- `axis` is a nonzero three-component direction with each component in `[-1000000, 1000000]`. The kernel adapter normalizes it. Rotation follows the right-hand rule around the axis through `origin`. The signed angle is in radians, in `[-1000000, 1000000]`.
- `factor` is a dimensionless uniform scale in `(0, 1000000]`, applied about `center`. The bounds above apply to individual inputs.
- Each transform creates a new shape and preserves the source. Results can be used by later commands, including `inspect`, `topology`, and `export_step`. Topology IDs are assigned from the transformed shape under its new feature ID. Transform results contain only the new shape ID.
- Exact STEP export of a saved primitive compiles its local positive scale and nonzero X/Y/Z rotations into this bounded command recipe. Rotations use the saved object position as `origin`; the full recipe remains bound to the project revision, is rebuilt from the persisted snapshot, and stays within the 64-command batch and 256 KiB input limits described below. No separate CAD session or unversioned shape store is retained.

## 网格细分

`tessellate` 使用 OCCT 实际三角化，同时应用绝对弦高 `linear_deflection` 和角度 `angular_deflection`。位置使用形状自身模型坐标系的毫米值，不施加平移、缩放或单位换算；形状 ID 原样返回。对同一形状再次细分不同的公差会重新三角化，不会复用先前公差下的网格。

- `linear_deflection` 为毫米，须有限、位于 `[0.001, 1000000]`，且不得小于形状包围盒最长边除以 6144。过细的值会返回 `invalid_input`，避免在有限资源内生成不可控的网格。
- `angular_deflection` 为弧度，须有限、位于 `[0.02, 3.141592653589793]`。两个公差都参与细分；任一不在范围内都返回 `invalid_input`。
- 单个结果最多 32768 个顶点、65536 个三角形，超过返回 `limit_exceeded`。整个批次的 JSON 响应仍受 8 MiB 上限约束，多个合法的 `tessellate` 结果合计超限时同样返回 `limit_exceeded`，错误位置指向越界的那条命令。
- `positions` 与 `normals` 等长，每个位置对应一个有限的三维法线；`indices` 是扁平的三元组，按从实体外部观察的逆时针方向排列，所有索引都小于 `positions` 长度。坐标和法线不得为 NaN 或无穷大，索引数量须为 3 的倍数。OCCT 按面三角化，锐边两侧会重复位置以分别携带法线。
- 细分失败时直接返回错误，不使用包围盒网格、旧网格或其他近似结果替代。无三角化的形状返回 `kernel_failure`。

请求示例：

```json
{"version":1,"commands":[{"op":"box","id":"plate","size":[2,3,4],"origin":[10,-2,1]},{"op":"tessellate","id":"plate","linear_deflection":0.2,"angular_deflection":0.2}]}
```

实际成功响应（stdout 末尾另有换行）：

```json
{"version":1,"ok":true,"results":[{"id":"plate"},{"id":"plate","positions":[[10.0,-2.0,1.0],[10.0,-2.0,5.0],[10.0,1.0,1.0],[10.0,1.0,5.0],[12.0,-2.0,1.0],[12.0,-2.0,5.0],[12.0,1.0,1.0],[12.0,1.0,5.0],[10.0,-2.0,1.0],[12.0,-2.0,1.0],[10.0,-2.0,5.0],[12.0,-2.0,5.0],[10.0,1.0,1.0],[12.0,1.0,1.0],[10.0,1.0,5.0],[12.0,1.0,5.0],[10.0,-2.0,1.0],[10.0,1.0,1.0],[12.0,-2.0,1.0],[12.0,1.0,1.0],[10.0,-2.0,5.0],[10.0,1.0,5.0],[12.0,-2.0,5.0],[12.0,1.0,5.0]],"normals":[[-1.0,-0.0,0.0],[-1.0,-0.0,0.0],[-1.0,-0.0,0.0],[-1.0,-0.0,0.0],[1.0,0.0,-0.0],[1.0,0.0,-0.0],[1.0,0.0,-0.0],[1.0,0.0,-0.0],[0.0,-1.0,-0.0],[0.0,-1.0,-0.0],[0.0,-1.0,-0.0],[0.0,-1.0,-0.0],[-0.0,1.0,0.0],[-0.0,1.0,0.0],[-0.0,1.0,0.0],[-0.0,1.0,0.0],[-0.0,-0.0,-1.0],[-0.0,-0.0,-1.0],[-0.0,-0.0,-1.0],[-0.0,-0.0,-1.0],[0.0,0.0,1.0],[0.0,0.0,1.0],[0.0,0.0,1.0],[0.0,0.0,1.0]],"indices":[1,2,0,1,3,2,5,4,6,5,6,7,11,8,9,11,10,8,15,13,12,15,12,14,19,16,17,19,18,16,23,21,20,23,20,22]}]}
```

失败响应沿用统一错误封装，例如：

```json
{"version":1,"ok":false,"error":{"code":"limit_exceeded","message":"CAD limit exceeded: mesh has 70000 triangles; the maximum is 65536","command_index":1}}
```

## Worker 调用边界

- Worker 可在一批中重放从基础形状到目标特征的命令。进程退出后该批形状随会话释放。
- 单批支持 1–64 条命令。JSON 输入上限 256 KiB，JSON 响应上限 8 MiB，STEP 输入和输出各上限 32 MiB。OCCT 本身的运算时间和峰值内存仍随模型复杂度变化。调用方应设置进程超时及资源上限，并处理进程异常退出或无有效响应。
- STEP 为 OCCT 生成的原始字节。Worker 自行创建受控临时目录，并通过 argv 传递输入和输出路径。JSON 不能提供文件路径。导出使用独占创建，已有文件会导致失败。调用方只消费正常退出且响应成功的文件，并负责清理临时目录。
- 当前协议覆盖上述精确建模、拓扑、测量、网格细分和 STEP 交换。Node Worker、Web Viewer 等消费端接入属于独立工作。
