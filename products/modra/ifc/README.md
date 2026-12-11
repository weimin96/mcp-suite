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

## 解析结果分类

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
- v1/v2 主格式均支持参考模型。匿名分享暂不包含 IFC 参考附件，包含参考模型的项目禁止创建匿名分享，避免产生不完整结果。

## IFC 源语义编辑 CLI（v1）

`ifc_editor.py` 使用同一隔离 Python 和真实 IfcOpenShell 对 IFC4 源 STEP 文件做有界、全有或全无的语义编辑。它只接受 stdin 上的 JSON envelope，不接受文件路径、命令或临时目录，不修改源字节，也不从名称、属性或类型参数生成几何。

服务端通过 `apps/server/src/ifc-editor.ts` 的 `editIfcBytes(bytes, operations)` 调用该 CLI；操作类型来自 `@modra/shared` 的 `IfcEditOperation`。适配器复用 `ifc-process.ts` 的有界子进程边界，不从请求获取脚本路径、解释器或临时目录。

```sh
"$MODRA_IFC_VALIDATION_PYTHON" products/modra/ifc/ifc_editor.py < request.json
"$MODRA_IFC_VALIDATION_PYTHON" products/modra/ifc/ifc_editor.py --version
"$MODRA_IFC_VALIDATION_PYTHON" products/modra/ifc/ifc_editor.py --help
```

### 请求 envelope

```json
{
  "format": "modra-ifc-editor-request",
  "version": 1,
  "source": {
    "base64": "SVNPLTEwMzAzLTIxOy4uLg==",
    "sha256": "可选，64 位十六进制源摘要",
    "bytes": 1234
  },
  "operations": [
    {
      "kind": "setElementAttribute",
      "globalId": "1lN$yzQvT4CPFWdCnNuRNi",
      "attribute": "Name",
      "value": "Edited wall"
    },
    {
      "kind": "setElementProperty",
      "globalId": "1lN$yzQvT4CPFWdCnNuRNi",
      "propertySetGlobalId": "109oj_91TFWuy_xOOg3NbI",
      "property": "ThermalTransmittance",
      "valueType": "IfcThermalTransmittanceMeasure",
      "value": 0.32
    }
  ]
}
```

字段约束：

- 顶层只允许 `format`、`version`、`source`、`operations`。`format` 必须为 `modra-ifc-editor-request`，`version` 必须为 `1`；重复 JSON key、`NaN`/`Infinity`、未知字段和路径参数一律拒绝。
- `source.base64` 是完整 STEP 字节的严格 Base64。`sha256` 和 `bytes` 可选；提供时必须与解码结果一致。
- `operations` 为 1–64 项。所有操作先完成解析和校验，再统一应用到内存模型；任一操作失败则整次编辑失败，不返回部分成果。
- `setElementAttribute` 只允许 `Name`、`Description`、`Tag`，值为字符串或 `null`（清除）。`globalId` 必须显式指向一个已解析的 `IfcElement`。
- `setElementProperty` 只编辑该元素直接属性集中既有的 `IfcPropertySingleValue`。`propertySetGlobalId` 与 `propertySetName` 至少提供一个；同时提供时必须指向同一个属性集。`property` 为属性名。
- `valueType` 必须与既有 `NominalValue` 的实际 IFC 类型完全一致，不能用 `IfcReal` 等别名替换 `IfcThermalTransmittanceMeasure` 等类型。支持 IFC schema 定义为字符串、整数、布尔、逻辑或实数的标量类型；复合、选择、引用、枚举、列表、表格、二进制和聚合值返回 `unsupported_value_type` 或 `unsupported_property_type`。
- 属性带有显式 `Unit` 时返回 `unsupported_units`；属性集被多个元素共享或通过 `IfcTypeObject` 共享、属性被多个属性集引用，返回 `shared_property_set` / `shared_property`；同一元素上属性集名重复或同一属性集内属性名重复，返回 `ambiguous_property_set` / `ambiguous_property`。
- `IfcFeatureElement`、`IfcVirtualElement` 等未进入解析元素集合的实体返回 `unsupported_element`。不存在或重复的 `GlobalId` 返回 `element_not_found` / `ambiguous_element`。
- 值约束包括有限数值、32 位整数范围、`IfcLabel`/`IfcIdentifier` 255 字符、`IfcText` 65535 字符，以及 `IfcPositive*`、`IfcNonNegative*`、`IfcNormalisedRatioMeasure` 和 `IfcCountMeasure` 的基本数值范围。非法值返回 `invalid_value`。

### 成功响应

```json
{
  "format": "modra-ifc-editor",
  "version": 1,
  "ok": true,
  "outcome": "edited",
  "source": {"sha256": "...", "bytes": 1234, "schema": "IFC4"},
  "edited": {
    "ifcBase64": "SVNPLTEwMzAzLTIxOy4uLg==",
    "sha256": "...",
    "bytes": 1235,
    "schema": "IFC4"
  },
  "output": {
    "upAxis": "Y",
    "lengthUnit": "mm",
    "coordinateSystem": "Y_UP_MM",
    "ifcToModra": "ifc(x,y,z) -> modra(x*1000,z*1000,-y*1000)"
  },
  "operations": [
    {
      "kind": "setElementAttribute",
      "globalId": "1lN$yzQvT4CPFWdCnNuRNi",
      "ifcClass": "IfcWall",
      "attribute": "Name",
      "previous": "Fixture wall",
      "value": "Edited wall"
    }
  ],
  "counts": {"elements": 2, "spatialNodes": 4, "propertySets": 2, "vertices": 16, "triangles": 24},
  "editedElementIds": ["1lN$yzQvT4CPFWdCnNuRNi"],
  "preservation": {
    "entityIdsUnchanged": true,
    "entityAttributesUnchanged": true,
    "tessellationUnchanged": true,
    "spatialUnchanged": true,
    "semanticUnchanged": true,
    "parserRevalidated": true,
    "schemaValidated": true
  },
  "digests": {"tessellationSha256": "...", "spatialSha256": "..."}
}
```

`edited.ifcBase64` 是 IfcOpenShell 序列化后的精确字节，`edited.sha256` 和 `edited.bytes` 对应同一字节串。`operations` 按请求顺序记录每个操作的实际前后值、解析到的属性集 GlobalId/名称和值类型。`counts` 来自编辑后再次运行既有解析器得到的真实语义与几何结果。

### 失败响应

```json
{
  "format": "modra-ifc-editor",
  "version": 1,
  "ok": false,
  "outcome": "rejected",
  "error": {"code": "ambiguous_property_set", "message": "...", "details": {}}
}
```

`outcome` 为 `rejected` 或 `unsupported`，不包含 `edited` 字段。退出码为 `0`（edited）、`1`（rejected）、`2`（unsupported）。源解析失败沿用解析器代码（如 `not_ifc`、`unsupported_schema`、`unsupported_geometry`）；编辑阶段新增 `shared_property_set`、`ambiguous_property_set`、`ambiguous_property`、`property_type_mismatch`、`source_digest_mismatch`、`entity_ids_changed`、`geometry_changed`、`spatial_changed`、`semantic_changed` 等明确代码。

### 校验与上限

编辑成功前依次完成：

1. 用 `ifc_parser.parse_bytes` 解析源字节并生成源语义/几何快照；IfcOpenShell schema validation 校验源模型。
2. 在内存中解析并应用全部操作，序列化为 STEP 字节；IfcOpenShell schema validation 校验编辑后模型。
3. 用既有解析器重新解析编辑字节，比较元素 GlobalId、IFC 类、容器、空间路径、实际剖分网格和完整空间树；再比较除请求字段外的完整解析语义。
4. 重新打开编辑字节，比较全部 STEP 实例 ID、实体类型和直接属性（派生属性不参与）；任何缺失或意外变化都失败。不保留旧值实体或生成替代几何。

| 项目 | 上限 |
| --- | --- |
| stdin JSON envelope | 48 MiB |
| 源 IFC | 32 MiB |
| 编辑后 IFC | 32 MiB |
| stdout JSON | 64 MiB |
| 操作数 | 64 |
| 失败详情记录 | 16 |

达到上限返回 `rejected` / `limit_exceeded`、`request_too_large` 或 `source_too_large`。

### 服务端版本化附件更新

服务端适配器 `apps/server/src/ifc-editor.ts` 已实现该合同中的编辑与校验部分；版本化附件写入和 HTTP 路由由服务层接入。`editIfcBytes(bytes, operations)` 接受当前不可变附件的精确字节和 `@modra/shared` 中的类型化操作，经 `ifc-process.ts` 的同一有界子进程边界运行固定编辑器；解释器仍只来自服务端配置（如 `MODRA_IFC_PYTHON`），请求中的任何名称、路径或命令都不参与进程启动。

1. 适配器计算源字节 SHA-256，把源字节 Base64、该摘要、字节数和 1–64 项经过严格 Zod 校验的操作写入 envelope；未知字段、未知操作 kind、缺少属性集定位和非法类型名在启动进程前拒绝。
2. 只接受 `format=modra-ifc-editor`、`version=1`、`ok=true`、`outcome=edited`；必须校验 `source.sha256` 等于当前附件摘要，并校验 `source.bytes`。失败响应不能写入附件。
3. 解码 `edited.ifcBase64`，核对 `edited.sha256`、`edited.bytes` 和 schema，再调用 `parseIfcBytes` 复解析实际编辑字节；同时核对操作顺序与目标、编辑构件集合和汇总计数。不得只信任子进程自报的 `preservation`。
4. 版本化更新入口为 `PATCH /api/projects/:id/ifc-references/:referenceId`，JSON body 为 `{baseRevision, operations}`，成功返回 `{projectId, revision, reference}`；版本冲突返回 409，调用方重新读取权威 revision。编辑结果作为新的不可变附件按新摘要写入（旧源文件和历史版本继续保留），随后在同一个项目版本提交中更新附件引用。
5. 浏览器在 IFC 参考面板中编辑 Name、Description、Tag 和该元素直接属性集中既有的标量 `IfcPropertySingleValue`。共享属性集、类型对象属性集、带单位或非标量属性不可编辑。编辑只改变源 IFC 语义，不进入 Modra 原生参数化对象、网格或导出链路。

## 测试

使用隔离的 IfcOpenShell Python：

```sh
MODRA_IFC_VALIDATION_PYTHON="${MODRA_IFC_VALIDATION_PYTHON:-$HOME/Library/Caches/modra/ifc-validation/bin/python}"
"$MODRA_IFC_VALIDATION_PYTHON" products/modra/ifc/test_ifc_parser.py
"$MODRA_IFC_VALIDATION_PYTHON" products/modra/ifc/test_ifc_editor.py
```

解析测试覆盖真实 IFC4 构件类、GlobalId、属性集、空间层级、世界放置、毫米 Y-up 转换、确定性输出、IFC2X3 不支持、无几何元素、超限 stdin、非 STEP 输入、路径参数拒绝、缺少 IfcOpenShell 和 help/version。

编辑测试使用真实 `valid-IFC4.ifc` 和 `edit-rejections-IFC4.ifc`：修改墙 Name/Description/Tag 与多个不同 IFC 标量属性，重新打开编辑字节和重新剖分，断言 GlobalId、STEP 实例 ID、表示、容器、空间路径、实际 tessellation 和无关属性不变；覆盖共享属性集、重复属性集名、重复属性名、显式单位、枚举类型、类型不匹配、非法值、未知元素、全有或全无、源摘要不匹配、重复 JSON key、非有限 JSON、操作/源字节上限、路径参数、IFC2X3 与缺少 IfcOpenShell。

服务端导入测试覆盖真实源字节往返、版本/撤销/恢复、重启、跨资源空间隔离、HTTP 原始上传、MCP Base64 输入、解析超时和显式不可用：

```sh
cd products/modra/apps/server
MODRA_IFC_PYTHON="${MODRA_IFC_PYTHON:-$HOME/Library/Caches/modra/ifc-validation/bin/python}" \
  node --import tsx --test src/ifc-import.test.ts
```

服务端编辑器适配器测试使用真实 `valid-IFC4.ifc` 和 `edit-rejections-IFC4.ifc` 验证 Name/Description/Tag、多个标量属性、源字节不变、空间与计数保持、Python 语义拒绝、严格请求、超时、不可用和篡改响应的摘要/字节校验：

```sh
cd products/modra/apps/server
MODRA_IFC_PYTHON="${MODRA_IFC_PYTHON:-$HOME/Library/Caches/modra/ifc-validation/bin/python}" \
  node --import tsx --test src/ifc-editor.test.ts
```

fixtures 由 IfcOpenShell API 生成；重新生成：

```sh
"$MODRA_IFC_VALIDATION_PYTHON" products/modra/ifc/fixtures/generate.py
```
