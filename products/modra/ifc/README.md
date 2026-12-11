# Modra IFC 解析 CLI

`ifc_parser.py` 是可选的 Python 进程入口。它从 stdin 读取一个 IFC4 系列 ISO-10303-21 物理文件，使用真实 IfcOpenShell 解析并剖分几何，向 stdout 输出一个 version 1 JSON 对象。

该入口独立于 `products/modra/apps/server` 的 IFC 导出和默认 npm 构建。CLI 本身不提供参数化重建；服务端只把它作为可选的、只读的 IFC4 参考模型解析器调用。没有 IfcOpenShell 时服务端明确返回不可用，不会伪造模型。

## 运行

```sh
python products/modra/ifc/ifc_parser.py < model.ifc
python products/modra/ifc/ifc_parser.py --version
python products/modra/ifc/ifc_parser.py --help
```

协议只接受 stdin 字节，不接受文件路径参数，不创建临时文件。stdin 上限为 32 MiB；超限在解析前拒绝。CLI 不读取 `FILE_NAME` 中的路径，也不把本机路径写入结果。

测试环境已验证 Python 3.12 和 IfcOpenShell 0.9.0.post1。常规 Modra 构建不需要 Python 或 IfcOpenShell。

## 协议 v1

成功响应：

```json
{
  "format": "modra-ifc-parser",
  "version": 1,
  "ok": true,
  "outcome": "parsed",
  "output": {
    "upAxis": "Y",
    "lengthUnit": "mm",
    "coordinateSystem": "Y_UP_MM",
    "ifcToModra": "ifc(x,y,z) -> modra(x*1000,z*1000,-y*1000)"
  },
  "source": {},
  "project": {},
  "spatial": {},
  "elements": [],
  "counts": {}
}
```

失败响应：

```json
{
  "format": "modra-ifc-parser",
  "version": 1,
  "ok": false,
  "outcome": "unsupported",
  "error": {"code": "unsupported_schema", "message": "Only IFC4-family models can be parsed.", "details": {"schema": "IFC2X3"}}
}
```

`outcome` 只有 `parsed`、`unsupported` 和 `rejected`。退出码为 `0`（parsed）、`1`（rejected）和 `2`（unsupported）。

### 几何

- `tessellation.positions`、`normals` 为 `vertices * 3` 个数值，`indices` 为 `triangles * 3` 个从零开始的索引。
- IfcOpenShell 的 world 坐标以米和 IFC Z-up 输出。CLI 固定执行右手旋转 `(x, y, z) -> (x*1000, z*1000, -y*1000)`，因此结果为 Modra 的 Y-up 毫米坐标。实际变换以响应中的 `output.ifcToModra` 为准。
- 顶点位置和法线保留到小数点后 9 位（毫米或单位向量分量），包围盒由输出顶点计算。
- 法线由保留三角面的面积加权平均重新计算。退化三角面被丢弃，数量写入 `tessellation.droppedDegenerateTriangles`；如果全部退化则返回 `unsupported_geometry`。
- `color` 优先取 IfcOpenShell 几何的第一个材质漫反射颜色，否则使用默认灰色。当前协议不表达逐面材质。
- 单个元素的全部形状合并为一个 `tessellation`。不会从 IfcElement 的类型参数、名称或属性集生成替代几何。

### 源语义

- `source.schema` 为实际 IFC schema。仅接受名称以 `IFC4` 开头的模型；IFC2X3 等其它 schema 返回 `unsupported_schema`。
- `project` 保留实际 IfcProject 的 `globalId`、`ifcClass`、`name` 和源长度单位。`lengthUnit.scaleToMm` 表示源单位到毫米的比例，仅用于说明源数据；几何已由 IfcOpenShell 统一为米。
- `spatial.nodes` 按 IfcProject 到叶节点的顺序列出 IfcSpatialElement，保留实际 IFC 类名、GlobalId、名称、父节点、子节点和归属元素。层级由 `IfcRelAggregates` 和 `IfcRelContainedInSpatialStructure` 解析。空间节点必须连接到唯一 IfcProject。
- `elements` 保留 IfcElement 的实际源类（如 `IfcWall`、`IfcSlab`、`IfcWallStandardCase`），不使用统一的代理类名。`globalId`、`name`、`description`、`objectType`、`predefinedType`、`tag` 均来自源实体。
- `elements[].propertySets` 是元素上的 `IfcPropertySet`。`typeObject.propertySets` 是该元素的 IfcTypeObject 属性集，不混入直接属性集。`quantities` 保存 `IfcElementQuantity`。属性值保留 `IfcPropertySingleValue` 等包装的实际值、值类型和可选单位。
- `elements[].containerGlobalId` 和 `spatialPath` 表示最近的已解析空间容器路径。容器关系冲突、孤立空间节点或层级环会明确拒绝。
- IfcFeatureElement（包括洞口和投影特征）和 IfcVirtualElement 不作为独立元素输出；它们属于宿主构件的特征，不重构布尔或开洞语义。

### 限制

| 项目 | 上限 |
| --- | --- |
| stdin 字节 | 32 MiB |
| stdout JSON 字节 | 64 MiB |
| 元素 | 2,000 |
| 空间节点 | 2,000 |
| 顶点总数 | 500,000 |
| 三角面总数 | 250,000 |
| 属性集总数 | 10,000 |
| 属性总数 | 100,000 |

达到上限返回 `rejected` / `limit_exceeded`。

## 结果分类

`rejected` 表示输入或模型无法按协议解析：

- `empty_input`、`input_too_large`、`not_ifc`、`invalid_encoding`
- `invalid_ifc`、`invalid_identity`、`invalid_arguments`
- `invalid_spatial_hierarchy`、`orphan_spatial_structure`、`ambiguous_container`
- `limit_exceeded`、`internal_error`、`serialization_error`

`unsupported` 表示模型有效或运行环境存在，但当前能力不能表达：

- `ifcopenshell_unavailable`：可选 Python 依赖缺失
- `unsupported_schema`：非 IFC4 系列
- `unsupported_units`：缺少唯一可换算的长度单位
- `unsupported_geometry`：元素没有表示或形状无法生成有效三角网格；`error.details.elements` 列出 GlobalId、源类和原因

解析是全有或全无的：任何一个候选 IfcElement 没有表示或无法剖分时，返回 `unsupported_geometry`，不会静默丢弃该元素或输出部分几何。

## 服务端参考模型导入

服务端只在显式配置解释器时启用该能力。解析脚本路径固定为仓库中的 `products/modra/ifc/ifc_parser.py`，由服务端代码解析，不接受请求提供的路径、命令或临时目录。

```sh
# 必须是指向含 IfcOpenShell 环境的绝对路径；未配置时 API 返回 503 / ifc_import_unavailable
MODRA_IFC_PYTHON="$HOME/Library/Caches/modra/ifc-validation/bin/python"
# 可选，默认 120000 ms；允许 100–600000 ms
MODRA_IFC_TIMEOUT_MS=120000
```

- 浏览器通过 `POST /api/projects/:id/ifc-references?revision=<版本>&fileName=<显示名>` 上传 `application/octet-stream` 原始字节，单个文件上限 32 MiB。
- MCP 工具 `model_ifc_import` 接受内联 Base64，受 MCP JSON 请求上限约束，显式上限为 1,500,000 个 Base64 字符；更大的文件应使用 HTTP 上传。
- 解析在项目 Worker 中启动有界子进程：stdin 写入原始字节，stdout 上限 64 MiB，stderr 只保留有界诊断，超时或超限会终止整个进程组。请求中的文件名只作为显示用 basename，不参与文件系统路径。
- 只有 IFC4 系列、包含唯一 `IfcProject`、全部候选构件都能生成有效三角网格时才成功。服务端再次校验协议版本、坐标变换、三角形索引、计数、空间层级和属性集数量，随后才写入不可变记录。
- 源字节和解析结果按 SHA-256 存放在项目目录的 `ifc/<digest>.ifc`、`ifc/<digest>.json`、`ifc/<digest>.meta.json`。已提交快照只保存参考模型元数据（ID、摘要、文件名、计数、包围盒等），不内嵌顶点或属性数组。
- `model_ifc_reference_inspect` / `GET .../ifc-references/:referenceId` 分页返回空间层级、构件、属性集、类型对象和数量；`GET .../mesh.bin` 返回真实剖分网格；`GET .../source` 原样下载源字节。
- 参考模型是只读叠加层，不是参数化对象：不会进入原生网格、对象选择、质量检查或 GLB/OBJ/STL/IFC 导出。删除或撤销参考模型会生成新的项目版本，历史版本和不可变源文件继续保留。
- 目前只在 v1 项目中可用。包含参考模型的项目禁止切换为 v2 主格式和创建匿名分享，均返回明确错误而不是产生不完整结果。

## 测试

使用隔离的 IfcOpenShell Python：

```sh
MODRA_IFC_VALIDATION_PYTHON="${MODRA_IFC_VALIDATION_PYTHON:-$HOME/Library/Caches/modra/ifc-validation/bin/python}"
"$MODRA_IFC_VALIDATION_PYTHON" products/modra/ifc/test_ifc_parser.py
```

当前测试真实 IFC4 构件类、GlobalId、属性集、空间层级、世界放置、毫米 Y-up 转换、确定性输出、IFC2X3 不支持、无几何元素、超限 stdin、非 STEP 输入、路径参数拒绝、缺少 IfcOpenShell 和 help/version。

服务端导入测试覆盖真实源字节往返、版本/撤销/恢复、重启、跨资源空间隔离、HTTP 原始上传、MCP Base64 输入、解析超时和显式不可用：

```sh
cd products/modra/apps/server
MODRA_IFC_PYTHON="${MODRA_IFC_PYTHON:-$HOME/Library/Caches/modra/ifc-validation/bin/python}" \
  node --import tsx --test src/ifc-import.test.ts
```

fixtures 由 IfcOpenShell API 生成；重新生成：

```sh
"$MODRA_IFC_VALIDATION_PYTHON" products/modra/ifc/fixtures/generate.py
```
