# Modra

独立的 Web 3D 建模工作台与 MCP 服务，**使用独立 Rust 几何内核，无需安装桌面建模软件**。几何计算、对象变换和 GLB / OBJ / STL 导出均由仓库中的 Rust 内核完成；Three.js 只负责浏览器视口。

## 快速启动

需要 Node.js 22+、Rust 1.98+ 和 Cargo。

```bash
npm install
npm run build:kernel
npm run dev
```

- Web：http://127.0.0.1:3210
- API / MCP：http://127.0.0.1:3211
- 项目文件：`data/projects/`（兼容默认空间）；独立 API Key 的项目保存在 `data/spaces/{spaceId}/projects/`

`npm run build` 构建生产版；`npm run start -w @modra/server` 从 API 端口同时提供静态 Web 页面和 MCP 接口。

### 计算执行与持久化

- 对外 HTTP / MCP / SSE 在主 Node.js 事件循环运行；几何计算经有界 RPC 队列分发到 Worker Pool。默认 `MODRA_WORKERS=2`，可配置 1–16 个 Worker。Rust CLI 仍以独立子进程同步执行，不阻塞 HTTP/SSE 主事件循环。
- 请求通过授权显式绑定资源空间。项目创建前即分配 ID，同一空间的同一项目按固定规则路由到同一个 Worker，保持单写者、预览和版本通知一致。不同项目可跨 Worker 并行。全局最多允许 64 个在途请求。Worker 异常退出后仅该 Worker 的在途任务报错，下一请求可重启该 Worker。重启会丢失临时预览，读取已提交版本后再决定是否重试写入。
- v1 项目与 v2 原生分支先写入并同步不可变快照和对应元数据，再分别原子发布 `project.json` 或 `native-instances/current.json`。历史只读取对应提交标记以内的修订。主格式指针决定通用读取使用哪条分支，快照损坏时明确报错。提交新版本、切换主格式或删除项目都会释放该项目的临时预览。
- 保留原生文件存储，不引入数据库。上述单写入者仅适用于**单个 Modra 服务实例**；同一数据目录多进程同时写入、进程崩溃时正在执行的任务取消、真正的在线任务进度、数据库级跨机事务仍未实现。

## 已实现

- 浏览器内交互式 3D 视口、网格、对象选择及移动（G）、旋转（R）、缩放（S）手柄；按 F 聚焦模型，并可自动对大型建筑取景。
- 基础参数化实体：立方体、圆柱、圆锥、球体、空心圆管、圆环，以及建筑空间网架塔。
- 曲线与截面：可编辑折线、Catmull-Rom 样条曲线、封闭截面；曲线和截面以管状网格显示，控制点与截面原始数据保存在项目中。
- **NURBS 曲线与曲面**：保存非周期、两端夹持的有理 B 样条原始参数（次数、节点向量、控制点坐标及权重）。Rust 内核使用 f64 齐次坐标的 de Boor 算法计算真实有理曲线与张量积曲面；网格用于预览和 GLB / OBJ / STL 导出。Web 侧边栏支持编辑节点向量、权重、次数和控制网，并可增加/删除控制点、行、列。
- **NURBS 修剪曲面与开放壳拓扑**：原始参数域可设置一个多边形外环及最多八个内孔；Rust 内核对带孔 UV 区域三角剖分并在有理曲面上重新采样，预览、质量报告和网格导出都会真正排除孔洞区域。独立的 B-rep 拓扑查询返回面、定向环、边及顶点的稳定 ID（仅单面开放壳，不冒充封闭实体）。
- **多曲面 B-rep 缝合诊断**：项目中可创建持久化壳体组，引用 2–16 个 NURBS 曲面；Rust 批量求值世界坐标边界，服务端自动匹配共享边、判定开放边、非流形边、边界绕向、连通片及 G0/近似 G1 连续性。移动或编辑源曲面后重新分析，容差、成员与撤销历史均可编辑。仅诊断并记录关联，不会自动焊接顶点或生成封闭实体。
- 参数化依赖：Extrude / Revolve / Sweep 可引用独立 Profile 截面，Sweep 可引用 Polyline / Spline 路径，Loft 可通过有序 `loftRefs` 引用多个 Profile；源对象改变后所有消费者在下一次预览、提交和导出时重新计算。Web 场景树与属性面板可查看并跳转引用源。
- **Feature Graph 派生特征模型**：所有 Profile、Path、Loft、Boolean 和 B-rep 壳体的引用集中派生为一个有向无环图；稳定保留对象、布尔步骤与壳体 ID，按源优先的确定性顺序构建、验证引用类型与循环依赖。支持计算指定对象的传递下游影响，比较两个历史版本得到重建影响计划；Web 左侧「特征」页可查看依赖、布尔步骤和受影响对象。
- **分层模型文档 v2（内部）**：旧 Project 快照在运行时拆成独立 Geometry Definition、Feature Definition 和 Scene Node，涵盖所有基础实体、NURBS、截面与 Loft/Sweep、建筑参数和 B-rep 壳体。几何求值和特征图使用这套分层数据，Rust 进程只接收边界处还原后的几何输入。可无损往返转换旧项目，当前不覆盖或升级磁盘快照。
- **布尔特征编辑**：支持在属性面板单独停用/启用布尔步骤，以及调整布尔执行顺序；Rust CSG 内核真正遵循停用和先后顺序，历史、复制与阵列保留状态。停用的切割工具仍保存并隐藏，但不影响实际网格计算；修改停用工具不会无谓地重新生成目标网格。
- 几何生成：草图拉伸、绕 Y 轴旋转成型（Revolve）、按标高逐层放样（Loft）及沿三维路径扫掠（Sweep），参数、路径和各截面均可通过 Web / MCP 修改。
- 对象阵列：沿 XYZ 步进生成独立可编辑的副本，布尔切割工具和特征引用随副本独立复制；对象分组支持创建、整体平移、解除分组。
- 编辑历史：提交后自动保存项目和不可变版本快照；Web 支持撤销（⌘/Ctrl+Z）与重做（⌘/Ctrl+Shift+Z），可重启后继续使用，另保留按版本恢复。
- 建筑网架塔：广州塔概念比例预设，支持三段椭圆轮廓、收腰位置、扭转角、柱数、环梁数、核心筒尺寸、杆件半径及天线高度等独立参数。
- 建筑预设模板：广州塔概念模型、双曲面观景塔、广播电视塔、扭转网架塔。均基于统一参数化内核，可单独修改或通过 MCP 选择。
- 建筑构件：将承重钢柱、斜撑、环梁、核心筒、楼层板、玻璃幕墙与天线拆成七组可单独选择、隐藏、设置颜色和透明度、导出 GLB / OBJ / STL 的网格；修改建筑参数后各构件会自动重新计算。
- 草图拉伸：支持封闭凹/凸外轮廓、最多 8 个独立内孔、顶点坐标编辑与拉伸高度；孔洞由 Rust 三角化生成真实穿透结构。
- 草图线段约束：外轮廓与内孔都可对各条边设置水平/垂直约束；调整一个受约束的顶点会同步对齐相关顶点，冲突输入会被拒绝且不写入历史。
- 立方体圆角：通过倒角半径生成近似圆角网格，结果采用隐式场重建，并非精确 B-rep。
- 支持可编辑的并集、差集和交集特征；工具对象保留在项目中，修改其参数会自动重新计算。
- Web 工作台中可从工具栏或属性面板启动布尔运算，选择现有对象或创建新工具；变更先预览，确认后才写入版本历史。
- 场景树将工具对象显示在目标对象下，选中工具后会以半透明网格显示，可继续修改其参数与变换。
- 复制带布尔特征的对象时同步复制其切割工具与特征引用，副本可独立编辑；有特征引用的工具对象不允许直接删除，需先移除对应特征。
- 布尔结果由 Rust 隐式场采样和封闭三角网格重建生成，适合概念模型和网格导出；不是精确 B-rep 运算。
- 尺寸、变换、颜色、可见性、复制、删除、项目切换。
- 不可变版本快照、按版本恢复、乐观并发控制、SSE 外部更新同步。
- 三维手柄修改的位移、旋转、缩放会提交到统一参数文档并重算 Rust 网格；使用 Escape 退出操作模式。
- Rust 自研网格生成、法线与包围盒计算，GLB、OBJ、二进制 STL 导出。
- Web 网格使用 MSH1 二进制协议（Float32 顶点/法线、Uint32 索引）传输；布尔网格会复用共享顶点，减少预览数据量。
- MCP Streamable HTTP，AI 可创建项目、预演和提交模型修改、检查、导出。
- 作品与匿名分享：`work_list` / `work_get` / `work_open` 以项目 ID 作为 Work ID，按 revision 长期重新打开项目；可将固定 revision 生成不可变快照并通过 `/share#<token>` 匿名只读查看，详见 [docs/work-share.md](docs/work-share.md)。
- 支持多个独立 API Key；每个 Key 自动拥有独立项目空间。本机可免认证运行；Web 使用 API Key 登录后只访问对应空间。

## MCP 接入

```json
{
  "mcpServers": {
    "modra": {
      "type": "http",
      "url": "http://127.0.0.1:3211/mcp",
      "headers": {
        "Authorization": "Bearer modra_sk_替换为平台密钥"
      }
    }
  }
}
```

MCP 客户端使用请求头 `Authorization: Bearer <api-key>`；Web 页面输入同一 API Key 登录。每个 API Key 只能访问自己的项目空间，不同 Key 之间的项目、预览和版本通知相互隔离。MCP 接口采用官方 Model Context Protocol SDK，不是模拟 MCP 的私有 JSON 接口。

### API Key 管理

在项目根目录创建 `.env`，设置至少 24 位的随机管理密钥 `MODRA_ADMIN_TOKEN`，用于创建、查看、轮换和禁用 API Key。建议同时设置独立的 `MODRA_SESSION_SECRET`，用于签名 Web 登录会话。管理密钥不作为普通 MCP 客户端密钥使用。旧配置 `MODRA_API_TOKEN` 继续作为默认空间的兼容密钥，并在未单独设置 `MODRA_ADMIN_TOKEN` 时兼任管理密钥。

```bash
{
  printf 'MODRA_ADMIN_TOKEN=%s\n' "$(openssl rand -hex 32)"
  printf 'MODRA_SESSION_SECRET=%s\n' "$(openssl rand -hex 32)"
  printf 'MODRA_WORKERS=2\n'
} > .env
chmod 600 .env
```

`.env.example` 提供变量模板；也可以复制模板后手动填入两条独立生成的随机值。

本地 `npm run dev` 和 `npm run start -w @modra/server` 会自动加载项目根目录 `.env`；Docker Compose 也会读取同一文件。系统环境变量优先于 `.env`。`.env` 不应提交到 Git 或打包进 Docker 镜像。

也可以打开 Web 工作台的 `/admin/keys` 页面管理密钥；使用管理密钥登录。普通平台 API Key 不能进入管理页面。

打开 `/admin/monitor` 可查看各平台的近期活跃状态、请求与 MCP 工具调用统计、执行中的工具及关联项目，并可只读预览已保存模型或尚未提交的模型预览。页面每 5 秒刷新；MCP 使用无状态 HTTP 请求，因此“活跃”表示最近有请求，不代表持久 TCP 连接。运行统计保存在服务进程内存中，服务重启后重新累计；未提交预览最多保留 20 分钟，提交后自动清除。

```bash
set -a
source .env
set +a
```

创建平台密钥（完整密钥只在创建和轮换时返回一次）：

```bash
curl -X POST http://127.0.0.1:3211/api/admin/keys \
  -H "Authorization: Bearer $MODRA_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"企业知识库"}'
```

管理接口：

| 请求 | 用途 |
| --- | --- |
| `GET /api/admin/keys` | 查看密钥名称、状态和尾号 |
| `POST /api/admin/keys` | 创建独立 API Key，Body：`{"name":"平台名称"}` |
| `POST /api/admin/keys/{id}/rotate` | 轮换密钥，保留原项目空间并立即禁用旧 Key |
| `DELETE /api/admin/keys/{id}` | 禁用密钥，不删除已有模型数据 |
| `GET /api/admin/monitor` | 查看客户连接状态、请求统计、运行任务及项目摘要 |
| `GET /api/admin/monitor/{customerId}/projects/{projectId}/mesh.bin` | 只读获取客户项目网格；可传 `previewId` 预览未提交模型 |

新密钥使用 `Authorization: Bearer modra_sk_...` 接入 `/mcp`。密钥注册表保存在 `data/api-keys.json`，只保存 SHA-256 摘要；完整密钥不会落盘。禁用或轮换后，旧密钥及其 Web 会话立即失效。轮换会保留项目空间，重新创建则会得到全新的空间。

原有 `data/projects/` 不会自动迁移或重命名；继续由旧 `MODRA_API_TOKEN`（或使用管理密钥登录 Web 时的默认空间）访问。新创建的 API Key 使用独立目录。备份时需要包含整个 `data/` 目录。

主要工具：

| 工具 | 用途 |
| --- | --- |
| `project_list` / `project_create` / `project_get` | 项目管理 |
| `model_inspect` | 获取对象参数、边界、三角面数 |
| `model_add_primitive` / `model_update_object` | 参数化实体、路径和截面成型、可编辑拉伸草图及立方体倒角 |
| model_boolean_enable / model_boolean_move | 启用/停用及上移/下移布尔步骤，保留稳定特征 ID |
| `model_array` | 沿 XYZ 偏移重复复制实体 |
| model_feature_graph | 查询完整特征 DAG、稳定布尔步骤、壳体引用与传递影响范围 |
| model_feature_rebuild_plan | 比较历史版本与当前版本，列出变化源和保守重建影响 |
| model_document_inspect | 查询内部 Geometry / Feature / Scene 分层文档，可按对象过滤 |
| `model_geometry_quality` | 查询网格拓扑问题、受影响对象和增量计算缓存统计 |
| `model_nurbs_evaluate` | 使用 Rust f64 有理 B 样条内核对指定节点参数求值，返回局部坐标 |
| `model_brep_topology` | 查询单个 NURBS 曲面开放壳的面、环、定向边、顶点及相互引用关系 |
| `model_brep_shell_create` / `model_brep_shell_update` / `model_brep_shell_remove` | 创建、修改、删除跨曲面壳体组，保留版本历史 |
| `model_brep_sewing` | 对最新曲面在世界坐标重新求值并诊断共享边、非流形、绕向与连续性 |
| `model_brep_shell_topology` | 返回跨曲面的面/环/半边/共享边/顶点关联图及数值实体候选验证 |
| `model_brep_shell_export` | 使用 Rust f64 共享边约束 NURBS 剖分（含凹形修剪与内孔）、内部自适应细分和独立质量门禁，返回 GLB/OBJ/STL 下载地址 |
| `model_group_create` / `model_group_move` / `model_group_remove` | 分组、整体平移与解除分组 |
| `model_execute` | 使用带局部别名的 JSON 命令批量建模，默认预览，可显式提交 |
| `model_preview` | 批量建模预览（不落盘） |
| `model_commit` | 将预览或命令原子提交到新版本 |
| `model_export` | 导出当前模型；链接有版本守卫，编辑后下载返回 409 |
| `model_version_compare` | 对比同一项目与分支的两个已保存版本；按对象 ID 列出增删、位置及参数等字段变化，不恢复、不生成网格 |
| `model_version_export` | 导出指定已保存版本的完整模型，不恢复、不创建版本。传入 `projectId, source: v1/v2, revision, format: glb/obj/stl`，返回需要原项目访问权限的下载路径 |
| `project_history` | 查看已保存版本 |
| `project_undo` / `project_redo` | 带版本校验的持久撤销、重做 |

### 网格产物与近似装配检查

| MCP 工具 | 输出 |
| --- | --- |
| `model_render` | 四视图 PNG。支持 `tileSize` 为 64–1024，默认 512 像素，成图宽高均为单视图的两倍 |
| `model_engineering_drawing` | 单视图 SVG。支持 `front`、`top`、`right`，显示三角网格边线与投影外包尺寸 |
| `model_export_ifc` | 当前已保存模型的 IFC4 三角网格，毫米制 Z-up，按源对象归组 |
| `model_export_3mf` | 毫米制 Z-up 的 3MF 网格。开口或绕序不一致的部件可标为曲面 |
| `model_clearance` | 可见对象的世界坐标轴对齐包围盒间隙，使用毫米。按 `thresholdMm` 筛选，使用 `offset`、`limit` 分页 |

这些工具读取当前已保存的 v1 或 v2 权威主格式。工作台的导出菜单提供 3MF、四视图 PNG 和正视 SVG。下载接口为 `GET /api/projects/{id}/artifacts`，要求 `format`、`source`（v1 或 v2）和 `revision`，沿用项目 API 的会话或 API Key 空间授权。MCP 下载路径还携带快照 `digest`。版本、主格式或指定摘要不匹配时返回 409。下载由 Worker 按受保护的项目头重新生成。

SVG 的尺寸为网格投影的整体外包尺寸，包含三角边线，未提供隐藏线消除、特征尺寸或公差标注。间隙结果标为 `approximate: true`，接触、重叠和间隙数值均描述对象包围盒。原生网格 CLI 限制输入为 32 MiB、500,000 个三角形，SVG 最多 100,000 个三角形，间隙检查最多 256 个对象。

### IFC4 网格交换

使用 MCP 的 `model_export_ifc({projectId})` 或受保护的项目产物接口（`format=ifc`）下载当前已保存的权威版本。导出将 Modra 世界坐标 `(x,y,z)` 旋转为 IFC 的 `(x,-z,y)`，单位为毫米。每个可见网格对象对应一个 `IfcBuildingElementProxy`，其各部件写入同一个形状表示。项目下生成 Site、Building 和 Storey 作为空间容器。对象的 IFC GlobalId 由项目 ID 和对象 ID 确定，重命名或切换权威格式时同一对象保留其标识。对象标签和 `ModraObject` 属性集保留源 ID、类型、颜色和图元参数。

源数据没有可验证的墙体、承重或真实楼层分类。网格部件的闭合状态留空。单次导出最多 2,000 个部件、500,000 个顶点、250,000 个三角面及 32 MiB 文件。Modra 当前不支持 IFC 导入，项目模型无法无损接纳任意 IFC 网格及其编辑语义。

常规测试无需 Python。安装 IfcOpenShell 到隔离环境后，可从仓库根目录运行真实 IFC4 解析、结构校验和几何读取测试。

```bash
cd products/modra/apps/server
MODRA_IFC_VALIDATION_PYTHON="$HOME/Library/Caches/modra/ifc-validation/bin/python" \
  node --import tsx --test src/ifc-export.test.ts
```

### 精确 CAD 与 STEP

使用 [精确 CAD CLI 构建说明](docs/cad-kernel-cli.md) 安装 OCCT 8.0.2。服务默认查找 `crates/modra-cad-kernel/target/occt-8.0.2/release/modra-cad-kernel`，可以用 `MODRA_CAD_KERNEL_BIN` 指向部署的可执行文件。精确 CAD 和网格 CLI 分开安装。精确能力缺失或协议不兼容时返回 `geometry_unavailable`，STEP 下载返回 HTTP 503。原生调用在 Worker 内设有 12 秒超时。

- `model_cad_inspect` 接收 `projectId` 和显式毫米制 Z-up 命令。每次调用创建独立 OCCT 会话，命令及附加查询共用 63 条命令的上限。用 `inspect` 读取几何属性，用 `topology` 列出实际 B-rep 面、边和顶点。可选的 `selection` 通过 `id`、`kind`、`surfaceKind` 或 `curveKind` 选择面或边，并可用 `center`、`area` 或 `length` 限定匹配。零匹配及多匹配均报错，返回的拓扑 ID 适用于同一命令序列。匹配容差默认值为 `1e-5`，按相应字段单位比较。
- `intersection: {target, tool}` 返回两条显式命令形状经 OCCT Common 计算的 `volumeMm3`。接触或分离且无公共实体体积时为零。本工具只提供公共体积测量。
- `import_step` 须搭配 `stepBase64`，Base64 文本最长 1 MiB。该命令可供同一批次的 `inspect`、`topology` 和其他 CAD 操作使用，导入内容保存在本次临时会话。服务使用独占临时目录并在完成后清理。
- `model_export_step` 为已保存的方盒、球体、圆柱、圆锥、圆管和圆环生成绑定项目版本与快照摘要的下载链接。支持平移、正缩放和保存的 X/Y/Z 旋转，坐标转换为 `(x, -z, y)`，旋转中心为对象的世界位置。方盒允许独立轴缩放。圆柱、圆锥、圆管要求径向等比，球体、圆环要求三轴等比。支持将适用图元按保存顺序执行启用的并集、差集和交集。隐藏对象、独立布尔工具、方盒圆角、依赖其他几何源的形状及其他超出精确表示范围的形状会明确拒绝。

两项工具均为只读，使用项目现有空间授权。导入接口只接收 STEP 字节，下载由服务在独占临时目录生成。

### 精确 CAD 特征文档

项目修订可绑定一个可选的 `exactCad` 特征文档。它由 `@modra/cad-features` 的现有编译器生成 OCCT 协议命令，并在独立 `modra-cad-kernel` 进程中真实重放；不是第二套几何引擎、可变工程存储或渲染网格。

- **两种权威格式**：v1 `project.json` 保存在项目快照的 `exactCad` 字段，v2 原生分支保存在 `ModelDocument.metadata.exactCad`。两个入口都按当前主格式读写；切换主格式后，历史与撤销/重做/恢复沿用该格式原有的修订、快照和历史语义。
- **文档语义**：只接受特征文档 `version: 1`、`units: "mm"` 和 Z-up 命令。未知版本、单位、feature kind、未知字段、悬空引用、循环依赖、ID/kind 补丁及超出协议上限的值明确拒绝。持久化信封当前只接受 `schemaVersion: 1`，其他版本失败关闭。
- **提交前验证**：`POST` 完整文档和 `PATCH` 类型化参数补丁都在提交前真实重放，返回精确体积、面积、质心、包围盒和面/边/顶点计数；重放会让出事件循环，因此保存前重新读取权威格式和 `baseRevision`，期间发生提交则返回 409。失败不会推进版本。
- **HTTP 合同**：`GET /api/projects/:id/exact-cad?revision=` 读取当前或指定修订；`POST /api/projects/:id/exact-cad` 接收 `{baseRevision, document}`；`PATCH /api/projects/:id/exact-cad` 接收 `{baseRevision, patch}`；`DELETE /api/projects/:id/exact-cad` 接收 `baseRevision`；`GET /api/projects/:id/exact-cad/step?revision=&outputId=` 由服务在自有临时目录重新生成并清理 STEP 字节。所有入口沿用项目现有空间和修订授权，不接受客户端文件系统路径。
- **MCP**：`model_exact_cad_get`、`model_exact_cad_set`、`model_exact_cad_patch`、`model_exact_cad_clear`、`model_exact_cad_step`；STEP 工具返回受版本保护的下载路径和真实字节数。
- **独立于普通网格**：精确 CAD 文档不会参与参数化网格求值、质量报告或 GLB / OBJ / STL 导出。读取 DTO 对文档和每个输出都显式返回 `mesh: null`；普通网格不能冒充精确 B-rep。若以后增加真实内核 tessellate 命令，再单独扩展精确输出的网格字段。
- **分享**：固定修订的不可变分享快照会原样保存该修订的 `exactCad` 元数据，匿名 Viewer 仍只读取普通网格；没有新增匿名精确 CAD 或 STEP 下载入口。

### 示例：AI 建一个支架

1. `project_create` 创建项目，读取 `projectId` 和 `revision`。
2. `model_add_primitive` 传入 `kind=box` 和 `params={"width":80,"depth":40,"height":8}`，返回 `previewId`。
3. `model_commit` 传入 `projectId`、`baseRevision`、`previewId`，提交新版本。
4. `model_inspect` 验证结果；`model_export` 获取 GLB 下载路径。

模型预览仅保存在服务端内存 20 分钟；浏览器关掉不影响已提交项目和 MCP 使用。API 操作必须带项目当前版本，版本冲突返回 HTTP 409；MCP 返回明确工具错误。

Web 编辑器的布尔操作遵循相同的预览与提交协议。取消预览不会修改项目；选中目标对象可移除布尔特征，原工具会重新作为普通实体显示。

### 批量建模 `model_execute`

传入项目 `projectId`、当前版本 `baseRevision` 及 1–80 条按顺序执行的 `commands`。例如，在已有立方体上切孔：

```json
{
  "projectId": "00000000-0000-4000-8000-000000000001",
  "baseRevision": 1,
  "commands": [
    {"op": "add", "kind": "cylinder", "alias": "cutter", "params": {"radius": 7, "height": 60}, "position": [4, 20, 0]},
    {"op": "update", "id": {"alias": "cutter"}, "patch": {"name": "切孔工具"}},
    {"op": "boolean", "targetId": "00000000-0000-4000-8000-000000000002", "toolId": {"alias": "cutter"}, "operation": "subtract"}
  ]
}
```

- `add` 使用该类型的默认参数，`params` 覆盖提供的字段，`geometry` 可提供草图、路径等几何字段。每条 `add` 和 `instantiate` 都提供唯一 `alias`，由 1–32 个英文字母、数字或下划线组成，首字符不能为数字。
- 对象引用可使用 UUID、批次前面创建的 `{"alias":"cutter"}`，或 `{"select":{"name":"立方体","kind":"box"}}`。选择器针对 `baseRevision` 的对象快照，提供的条件必须同时满足。`name` 区分大小写并做精确比较。`near` 形如 `{"position":[0,20,0],"radius":5}`，按对象世界坐标原点的欧氏距离筛选。多个匹配时返回按 UUID 排序的候选，零匹配时明确报错。选择器支持对象级定位。
- `add` 和 `update.patch` 的 `profileRef`、`pathRef` 以及 `loftRefs[].profileId` 使用同一对象引用规则。`update.patch` 可用 `null` 解除绑定。批次内新建对象使用别名引用。
- 服务以当前权威格式执行，客户端可通过 `format` 和 `baseRevision` 同时校验格式与版本。v1 的 `update.patch.params` 如有提供则为完整参数。v2 的 `update` 修改场景属性和源引用，`geometry_update` 按 `geometryId` 更新共享几何，`instantiate` 创建共享实例，`detach` 为指定实例解除几何共享。一次 v2 更新同时修改场景和引用时占两条原生命令，展开后最多 80 条。删除、布尔运算和共享几何更新遵循当前格式的原生限制。
- 默认 `mode: "preview"`，运行实际几何校验期间不写入项目版本。v1 返回可交给 `model_commit` 的 `previewId`。v2 预览只返回校验结果，提交时以原版本重新发送批次并指定 `mode: "commit"`。提交将整批保存为一个新版本并返回 `revision`，预览与提交的临时对象 UUID 可以不同。
- 两种模式均返回别名映射、命令涉及的对象 ID、新建布尔特征 ID、候选差异和网格摘要。`diff.objects` 表示最终对象的新增、删除和更新，v2 另给出场景、几何定义和布尔特征差异。`quality.status` 为 `valid`、`invalid` 或 `incomplete`，返回诊断总数及前八项。检查预算用尽时可能允许保存草稿，认证导出仍受现有质量门禁约束。未知或重复别名、版本冲突、非法命令和阻断性几何错误均拒绝整批写入。

`model_agent_inspect` 分页读取当前权威版本、对象 ID、世界坐标与 v2 几何定义 ID。`model_validate` 校验当前权威模型的几何质量，`model_describe` 列出 Agent 合同。默认 `tools/list` 保留完整工具目录。HTTP 客户端可在 `tools/list` 请求中设置 `X-Modra-Tool-Profile: compact`，获取由项目发现、创建和 Agent 操作组成的六个工具；此请求头只影响发现结果。

从仓库根目录运行固定切孔任务的基准：

```sh
npm run build:kernel:modra
MODRA_KERNEL_BIN="$PWD/products/modra/crates/modra-kernel/target/release/modra-kernel" node --import tsx products/modra/scripts/benchmark-agent.mts
```

基准通过进程内 MCP JSON-RPC 连接分别运行三个独立编辑调用和一次批量调用，在临时项目中校验实际提交及生成的网格。它记录工具调用数、工具输入 Schema 的 UTF-8 JSON 字节数、发现与编辑的序列化请求和响应字节数，以及编辑阶段耗时。耗时受本机和缓存影响。该脚本不测量 HTTP 开销、模型调用或 token。

### 跨对象几何依赖

引用字段存储稳定的项目对象 UUID，不保存重复的源几何坐标。它们可以在 `model_add_primitive` 和 `model_update_object` 中传入，或直接在 Web 属性面板关联：

- `profileRef`：仅用于 `extrusion`、`revolve`、`sweep`，目标必须为 `profile`。
- `pathRef`：仅用于 `sweep`，目标必须为 `polyline` 或 `spline`；引用样条曲线时沿原始控制点使用 Catmull-Rom 插值。
- `loftRefs`：仅用于 `loft`，例如 `[{"profileId":"<uuid-1>","height":-20},{"profileId":"<uuid-2>","height":20}]`；至少两个截面，标高递增，顶点数和绕向一致。
- 修改时将以上字段设为 `null` 可解除关联，恢复该对象以前保留的独立草图/路径/放样截面。引用存在时不能直接修改被覆盖的本地轮廓，需要编辑源或解除关联。
- 关联源的 **本地控制坐标** 参与生成，不自动继承其世界位移、旋转和缩放；每个消费者保留自身的变换。隐藏源对象不会断开引用；删除被引用源会被拒绝。

更改源对象后，验证会重新检查全部依赖消费者。若产生负旋转半径、放样拓扑不一致、无效扫掠路径等情况，整次编辑被拒绝，不写入新版本。复制或阵列一个消费者会继续引用相同的共享源，不会悄悄生成另一套不关联的轮廓。项目历史、撤销/重做和导出均使用当前版本的引用关系；GLB 仅保留最终三角网格，不保留可编辑的特征图。

### Feature Graph 兼容迁移（P1）

- **不引入另一份持久化特征数据**：新 Feature Graph 从旧版 Project.objects[]、modifiers[]、profileRef/pathRef/loftRefs 和 brepShells[] 每次确定性派生。objects 仍是项目快照的唯一真相，不更改已有项目 JSON 结构。
- GET /api/projects/:id/feature-graph?revision=N 返回 nodes、edges、order、roots 和 steps（含启用状态），传 changed=UUID 可得到传递影响范围；GET /api/projects/:id/feature-rebuild-plan?fromRevision=R 返回历史版本到最新版本的保守重建计划。这是**依赖分析**而非精确面/边拓扑命名，不会因为几何剖分改变自动获得稳定的 Face/Edge 引用。
- 几何有效性校验与求值共用 Feature Graph 的依赖解析，兼容旧的 model_dependency_graph 结构；循环引用以可读路径报错。Mesh Cache 仍以最终对象内容哈希决定真正重算与否，**重建计划为保守的影响范围，不代表每个受影响对象一定重新执行 Rust 内核**。
- 单个布尔特征的 enabled?:boolean 可选字段向后兼容：旧项目没有此字段等于 true；停用写为 false，重新启用时省略字段。新的 set_boolean_enabled、move_boolean_feature 命令走统一版本校验、预览、事务性提交和 Undo/Redo。顺序改变可能使 CSG 结果显著不同，实际模型仍须通过网格质量门禁。
- **尚未完成**：将巨型 ModelObject 彻底拆分为独立 Feature/Geometry/Scene 持久化结构、面/边级稳定拓扑命名、完整 CAD 特征树（圆角、倒角、约束草图）和精确 B-rep 内核。这些需要单独迁移与版本控制，不应把只读的 Feature Graph 误认为已具备完整工业 CAD 特征树。

### 内部模型文档 v2 与几何执行边界（P1 第二阶段）

- 在服务端运行时，规范化后的模型是独立的三层集合：**Geometry Definition**（可按类型区分的图元、草图、曲线、曲面、Loft、建筑参数）、**Feature Definition**（Profile/Path/Loft 引用及有序布尔特征）与 **Scene Node**（名称、位置、旋转、缩放、颜色、可见性）。Scene Node 保留独立 geometryId，现阶段严格要求与旧对象 ID 相同，不支持共享几何实例。
- 公开的项目 JSON、历史快照和已有 REST/MCP 更新命令**仍保持 v1 格式**。规范化是内存中的无损投影；旧版可选空列表、停用状态和非典型但合法的冗余字段也能原样还原，避免默默丢失旧项目参数。正式持久化 schema 迁移、跨版本回滚和实例共享尚未实施。
- Feature Graph 和源几何求值读取规范化模型，不再依靠在场景对象上直接解析全部引用；网格缓存将已求值的局部对象直接发给 Rust 内核，避免构造伪项目后重复做一次来源解析。
- 普通对象的名称、颜色、显示开关与几何内容哈希分离。改变这些纯展示信息不会重新执行 Rust，但返回的网格材质、名称和质量报告仍使用当前场景值；变换、尺寸、布尔顺序、草图和 NURBS 控制点等变更仍会触发对应几何重算。建筑网架的复杂构件样式与几何开关暂未拆分，保留完整缓存指纹。
- 通过 GET /api/projects/:id/model-document?revision=N 获取 v2 内部结构，只读；可传 objectId=<UUID> 查看单一对象及相关引用。MCP model_document_inspect 提供相同查询。所有响应带真实项目版本，旧版本返回 409。**不应直接把该只读视图当作可提交的项目存储格式**。

### v2 文档命令层与可回滚迁移（P1 第三阶段）

- 普通对象更新（Scene Name/Transform/Color/Visibility、几何参数、草图、NURBS 等）和有序 Boolean 特征（添加、移除、启停、调整顺序）改为通过 **model-document-commands.ts 的原子 ModelDocument 编辑器**，不再在 domain.ts 中重复实现同一套字段与特征状态管理。草图约束求解、对象校验、Feature Graph 校验、网格质量门禁、预览和提交版本仍执行原有规则。
- v2 持久化仍处于**双格式迁移预备阶段**，不是将线上项目头切换为 v2：每个已提交的 v1 版本可**显式**生成一个独立的 versions/N.v2.json 旁路文件。其内容包含格式 ID、schemaVersion=2、来源项目 ID 与版本、v1/v2 SHA-256 内容摘要，以及完整的 Geometry/Feature/Scene 三层文档。生成前后验证能完全还原原始 Project（忽略 JSON 字段顺序，保留实际数据与类型）。
- 可通过 REST 对独立历史版本执行迁移：GET /api/projects/:id/versions/:revision/migration-v2 验证并获取、POST 同一路径生成（已存在且相同时幂等）、DELETE 同一路径显式回滚。MCP 对应为 model_migration_v2_create / model_migration_v2_check / model_migration_v2_rollback。
- 任何篡改或不匹配都报错，生成失败不会推进 revision，也不会修改原版本快照。回滚只删除单个旁路文件，既有版本、撤销记录和 v1 项目头保持不变。正常服务读取仍以 v1 为准，**不会后台自动迁移已有项目**。
- 尚未实现直接以 v2 作为规范写入格式、启动时自动升级、多场景节点共享几何实例或跨节点分布式事务。必须完成这些验收后，才能评估正式切换持久化主格式。

### 结构命令统一与场景层级（P1 第四阶段）

- 添加、删除、复制、阵列、分组创建/移动/删除、B-rep 壳体创建/修改/删除、项目重命名以及全部 Boolean 特征编辑均已统一由 **ModelDocument 命令层**实施。一个批量事务只规范化一次、持有一份草稿；按命令更新 Geometry、Feature 和 Scene，并在最终校验后还原给现有 v1 快照与 API。修改草图需要约束求解时，仍按需在兼容边界还原当前对象，不会跳过原校验。
- 复制或阵列有布尔工具的对象时，复制目标与工具各自拥有独立 ID，禁用状态、特征顺序及共享 Profile/Path/Loft 引用均保留。删除受引用源或 B-rep 壳体成员会被拒绝；分组移动时关联的布尔工具同步移动，不会重复移动同一个对象。
- **Scene Hierarchy 是只读、可验证的逻辑层级**：一个项目根节点、普通对象、逻辑分组以及 B-rep 壳体分析节点。分组成员挂在组下，布尔工具挂在所属目标下；B-rep 曲面关系是引用边，不把同一对象同时挂在两个父节点下。对重复父节点、无效引用或父子循环明确报错。REST GET /api/projects/:id/scene-hierarchy?revision=N 与 MCP model_scene_hierarchy 返回相同的结构化数据。
- **限制**：目前对象坐标仍是绝对坐标，分组平移被写入各成员位置，不能据此推断已经实现组级局部/世界矩阵合成或实例化渲染。SceneNode.geometryId 依然一对一地对应旧对象 ID，复制/阵列生成独立几何定义；稳定的共享几何实例需要同时更改持久化主格式、求值、缓存和渲染契约，不能仅通过改一个 geometryId 宣称已完成。

### 原生 v2 共享几何实例（P1 第五阶段）

- 顶部「共享实例」打开独立的 v2 实例工作台。用户明确选择「从当前项目创建分支」后，原项目目录才会新增 native-instances/current.json 及 versions/N.json、versions/N.meta.json；**既有 project.json 和 v1 版本历史保持不变**。分支从创建时的 v1 修订号派生，此后独立递增自己的修订号，v1 后续改动不会暗中合并或覆盖原生分支。
- 原生 ModelDocument 允许多个 SceneNode 指向相同的 geometryId，文档中一份 GeometryDefinition 对应多个实例，不以复制实体的方式持久化。场景对象的稳定 ID、位置、旋转、缩放、名称、颜色与显隐仍各自独立。共享几何参数修改会同时改变所有关联实例；显式 detach 会生成新的 GeometryDefinition 并令单个 SceneNode 指向它。删除原始场景对象不会删除仍被其他实例引用的几何定义；删除最后一个引用才清理闲置定义。
- 原生实例使用同一个 Rust 网格内核、拓扑质量门禁和 GLB/OBJ/STL 输出。初版仅在持久化文档中共享几何，计算边界仍会临时展开对象；下一节记录了后续的独立本地模板缓存和 GPU 实例化加速。复杂特征实例在初版暂不支持；下文「复杂特征链共享」记录了已补充的受控复制与约束。
- 原生版本库将快照及轻量元数据写入磁盘，再发布 current.json 作为唯一提交标记；每个历史快照记录 SHA-256 以检查篡改。历史查询只读取本页的元数据；原生修改按预期版本做 compare-and-swap，失败不会推进持久化版本。历史恢复会生成新版本，不覆盖旧快照。删除整个原生分支需要显式指定当前修订号，且不影响 v1 项目。
- 原生分支支持持久化的撤销、重做及指定历史版本恢复；服务端与旧项目共用版本状态转移规则。撤销/重做生成新版本并保留来源快照，普通修改及指定版本恢复会清空重做链。旧版原生分支未持久化撤销栈时从现有修订号兼容计算，首次新操作后写入独立历史状态，绝不继承 v1 的撤销/重做引用。Web 实例工作台提供撤销/重做按钮；REST 为 native-instances/undo、native-instances/redo，MCP 为 model_native_branch_undo、model_native_branch_redo。两个分支仍然独立持久化；后续 P0 阶段引入了显式主格式指针，但尚无统一版本时间轴。
- 原生分支的创建、提交、撤销、重做、版本恢复与删除均向独立 SSE 通道 `/api/projects/:id/native-instances/events` 发布事件。工作台订阅并按修订号刷新完整场景、渲染计划与历史；首次尚未创建分支时也可订阅，外部创建会自动显示。原有 v1 事件与原生 v2 事件隔离，互不触发不必要的重载。
- REST：POST/GET/DELETE /api/projects/:id/native-instances；POST /api/projects/:id/native-instances/commands；POST /api/projects/:id/native-instances/restore；GET /api/projects/:id/native-instances/history、/objects、/mesh、/mesh.bin、/scene-hierarchy、/feature-graph、/export。网格及导出支持 revision 参数锁定分支修订号。MCP：model_native_branch_create、model_native_branch_inspect、model_native_commands、model_native_scene_hierarchy、model_native_feature_graph、model_native_mesh_status、model_native_export、model_native_branch_history 和 model_native_branch_restore。
- Web 独立工作台可创建关联实例、修改每个实例的位置/颜色、编辑共享几何尺寸、解除共享、删除实例、浏览历史与导出 GLB。它复用了标准 Three.js 视口，不会意外把原生编辑写回 v1 模型。**尚未完成**：v1/v2 双向合并、组级矩阵层次变换和统一项目历史页面。

### Rust 模板去重、GPU 实例化渲染与可复现性能基线（P1 第六阶段）

- 原生 v2 独立分支针对无 Boolean / Profile / Path / Loft / B-rep 依赖、没有额外倒角的 box、cylinder、sphere、cone、tube、torus 启用模板渲染。Rust 以**内容哈希 + 内核文件签名**为键，仅构建一次局部坐标几何；就算解除共享后的两个几何定义拥有不同 ID，只要实际参数一致，也能复用同一个本地网格模板。每个场景实例单独存储平移、旋转、缩放、颜色、名称，不在网络中重复发送世界坐标顶点。
- GET /api/projects/:id/native-instances/render-plan?revision=N 返回 discriminated union：instanced 模式含一组局部模板、一组实例及保守世界包围盒；legacy 模式返回既有完整网格，所有请求依然做分支版本 CAS 检查。原生工作台用 Three.js 的 InstancedMesh + setMatrixAt / setColorAt 绘制同模板的全部未选中实例；选中对象使用单独可编辑网格与 TransformControls，修改仅提交对应 SceneNode。复杂特征采用既有 Rust 求值和 Web 普通 Mesh 渲染，绝不偷偷改变依赖链。
- 原生完整网格导出时，Rust 同样只构建模板，Node 将模板按场景变换展开为世界网格，利用每实例独立的内容缓存复用未变对象的顶点和质量报告，不再为单个移动重算所有对象。模板 LRU 上限 96 个、48 MB；世界实例 LRU 上限 500 项、96 MB；清理分支时同步清理缓存。法线按缩放逆转置变换；球体和圆环若使用旋转或非单位缩放，其周期缝浮点边界可能与 Rust f32 产生差异，因此**保守回退到原始 Rust 世界坐标求值**，不会为了性能放弃质量验证。
- 本机单次基线（60 个 32 分段球体、57,600 三角面）：旧 MeshCache 完整世界网格首次 1320.35 ms、热命中 2.00 ms、单实例移动 10.50 ms；模板优化后完整世界网格首次 323.20 ms、热命中 0.80 ms、单实例移动 5.53 ms（首次完整网格约 4.09 倍提速）。紧凑渲染计划首次 4.35 ms，传输 JSON 由 11,330,134 字节降至 212,728 字节（少 98.12%）；**紧凑计划与完整世界网格是不同产物，不能将两者耗时直接宣称为内核加速倍数**。执行 npm run benchmark:native 会重新实测并报告当前机器的数据。
- Vite 将动态加载的 Viewport 入口从约 1.02 MB 拆至约 7.74 KB，Three / Fiber / Drei / three-stdlib 改为可独立缓存的 vendor 模块。Three 核心 vendor 目前仍约 753 KB，超过 Vite 的 500 KB 提示阈值；这是尚未消除的构建体积问题，并非通过提高告警阈值掩盖。

### 复杂特征链的受控原生实例（P1 第七阶段）

- 原生 v2 现在支持复制**关联 Profile 的 Extrusion/Revolve/Sweep**、**关联 Path 的 Sweep**、**关联多个 Profile 的 Loft**。新实例复用同一个 Geometry Definition，且生成新的 Feature Definition 目标引用；其源仍指向原来的 Profile/Path SceneNode，**修改原始截面或路径会实时传播到原对象及全部关联实例**，不会把旧截面坐标悄悄烘焙成一份静态拷贝。源对象本身可以独立变换，源变换不会被错误地叠加到消费者的局部轮廓上。
- 原生 Boolean 目标实例会自动克隆**独立 SceneNode 工具**、全新的稳定 Boolean 特征 ID、已有执行顺序和 disabled 状态；工具 SceneNode 与原工具共用 Geometry Definition（可继续共享尺寸，但位置独立）。复制时工具保持与目标的世界位置偏移，之后目标平移时该实例专属的工具同步平移，不影响其他目标和工具。单独复制已被占用的布尔工具会拒绝，防止生成失联或重复引用。源曲线/截面的工具链接同样保留。
- **当前 Boolean 目标只支持独立平移，不能独立旋转或非均匀缩放。** 这需要可靠的组级局部→世界变换合成才能确保 cutter 与目标完全一致；在实现前，REST/MCP 明确拒绝这些更新，UI 禁用对应的旋转和缩放控件。若不包含 Boolean，普通 Profile/Path/Loft 目标仍允许独立旋转与缩放。
- 修正兼容适配器：Boolean 特征 targetId 的归属必须按 SceneNode ID 查找，不能误当成 GeometryDefinition ID。一个几何定义可供多个分别具有不同 Boolean 步骤的 SceneNode 使用；运行时按实例依赖执行 Rust，不写入 v1 项目头。普通/复杂实例均按原有 Mesh Cache 质量门禁、GLB 导出和独立分支历史处理；复杂特征不启用仅适用于简单实体的 GPU InstancedMesh 模板捷径。
- REST GET /api/projects/:id/native-instances/geometry-impact?revision=N&geometryId=UUID 与 MCP model_native_geometry_impact 提供某个共享几何定义的所有直接 SceneNode 及下游源引用、Boolean 步骤、B-rep 壳体的**保守影响范围**。工作台显示直接实例数、下游影响数，以及已关联的源/Boolean 步骤；它是可视化重建计划，不表示每个被影响对象都必定重算 Rust 网格。
- 仍待实现：**完整层级仿射变换**、跨实例共享复杂 CSG 的中间结果、完整可编辑的 Boolean 图形化特征树以及稳定 Face/Edge 拓扑命名。后续 P0 阶段已实现显式 v2 主格式切换，但尚未完成所有旧版编辑能力的对齐。

### 分析式圆柱贯穿孔的 CSG 快路径（P1 第七阶段补强）

- 在验证复杂实例的实际复制行为时发现，原 SDF CSG 对一个 **40×40×40 立方体减去直径 14 mm 的贯穿圆柱孔**（32 分段）生成约 85,604 个三角面，导致三份复制结果超过 250,000 面的复杂度门禁；这并非正常的建模编辑需求。
- Rust CSG 新增明确的 **analytic_through_hole 几何谓词**：目标为无倒角 Box 或含轮廓的 Extrusion；工具为一根与局部竖直方向一致、完整穿过目标上下端面的圆柱；圆孔与外轮廓及已有孔洞之间均须存在严格正间距；源与工具不带旋转/缩放，且圆柱分段数可直接用于有效的闭合孔环。满足全部条件时，直接将圆孔构造成 Sketch 内环，使用已有的 earcutr 多环三角化与共享顶点焊接；**不对完整盒体进行均匀体素细分**。
- 任意条件不满足（斜孔、部分孔、与轮廓交叉、复杂 Boolean 链、旋转/缩放、超出支持的分段数等）自动退回原来有界的 SDF Marching Tetrahedra 计算，不降低默认采样精度，不改变 Boolean 运算顺序和原有错误处理。该快速路径是一个经几何条件限定的特化求解器，**不是通用精确 CSG 或 B-rep**。
- 同一真实案例优化后每份布尔结果约 **144 面**，三份实例合计数百面；Rust 通过流形拓扑、共享索引、体积误差及回退条件测试，Node 通过三份实例、质量校验、历史与 GLB 导出测试。所有复杂度阈值仍保持不变，避免通过提高面数上限掩盖几何生成低效。这个效果只代表符合快路径前提的案例，不能推广到任意 Boolean。

### 主格式 v2 显式激活与可回滚切换（P0）

- 默认仍使用原有 v1 项目，**不会自动升级现有项目**。先在「共享实例」工作台创建并验证原生 v2 分支，再点击「设为主模型」。服务端同时校验 v1 来源版本、v2 当前修订号、共享几何与 Rust 网格质量。成功后，原子写入项目目录的 `primary-format.json` 指针，v2 `native-instances/current.json` 成为唯一权威可写模型头；原始 `project.json` 与 v1 历史快照保持原样。
- 读路径 `project_get`、项目列表、完整网格、模型文档、特征图、场景层级、历史及正常 GLB/OBJ/STL 导出按权威格式分流。v2 为主格式时，旧格式 API 返回的是**只读的临时对象投影**，不会将共享 GeometryDefinition 复制写入 v1 快照；旧版预览/提交/撤销/恢复与底层 v1 save 都显式拒绝写入。MCP 原生实例工具和 Web 主建模工作区写入 v2 版本历史，页面不再挂载第二套只读的 v1 编辑器。
- 显式「切回 v1」按当前 v2 修订号比较并原子切换指针，原生 v2 分支和历史全部保留。此前 v2 新增对象不会出现在旧版 v1 编辑器；之后若 v1 再次发生改动，旧来源的 v2 分支会因来源版本不匹配而拒绝重新激活，不会静默覆盖。旧版本程序如果在 v2 激活期间偷偷修改 v1 快照，下一次读取会发现 `sourceDigest` 或 revision 不一致并失败关闭，等待人工核查。
- REST：`GET /api/projects/:id/primary-format`、`POST /api/projects/:id/primary-format/v2`（`legacyRevision/nativeRevision`）、`POST /api/projects/:id/primary-format/v1`（`nativeRevision`）；只读旧快照 `GET /api/projects/:id/legacy/versions/:revision`。MCP 对应 `model_primary_status`、`model_primary_activate_v2`、`model_primary_rollback_v1`、`model_legacy_snapshot`。版本比较失败为 409，数据损坏及来源过期明确报错。
- 原生 v2 现可直接发送结构命令 `add`、`rename_project`、`add_boolean` / `remove_boolean` / `set_boolean_enabled` / `move_boolean_feature`、`group_create` / `group_move` / `group_remove`、`shell_create` / `shell_update` / `shell_remove`，所有命令在原生分支中原子提交，保持组世界坐标转换、共享定义及 Rust 质量校验。旧客户端使用的 `model_command: {command}` 包装仍兼容同一结构操作子集；`duplicate`、`update`、`array` 等不受支持的旧操作在 schema 校验阶段即被拒绝，避免错误复制共享 Definition。网页工作台同时保留原生 instantiate、独立场景变换、共享参数编辑、detach 和历史操作。
- **限制**：这是一种保留原 v1 归档的显式切换，**不是**原地双向合并所有旧版命令的完整替换。原生 v2 还缺完整编辑器功能对齐、任意层级仿射变换、精确 B-rep 以及稳定面边级拓扑命名。老程序不会理解 `primary-format.json`，不得用旧版 Modra 服务与新版同时写入同一数据目录；升级前仍需做好项目目录备份。

### v2 分组局部坐标与世界变换（P0 下一阶段）

- 原生 v2 分组可以通过 `model_native_commands` 原子执行 `group_transform`，输入分组 ID 和 `patch: {position?,rotation?,scale?}`。分组在 `ModelDocument.groupTransforms` 中独立持久化局部→世界 TRS；成员的 SceneNode 存储**相对于分组的局部坐标**，Rust 内核计算、Web GPU InstancedMesh、独立世界网格、GLB 导出与对象查询均从同一函数解析世界坐标，不改变共享 GeometryDefinition。
- 首次在原生 v2 新建分组时，以成员中心建立变换支点，同时反向转换成员与所属 Boolean 切刀的本地位置，保证创建前后模型的世界位置完全不变；已有 v2 逻辑分组可显式初始化局部坐标。旋转顺序与 Rust 一致（Rx→Ry→Rz），父级采用**等比缩放**，与成员自身非均匀缩放组合也不会引入无法用 TRS 表示的剪切。分组转换后，切刀继承 Boolean 目标的父级变换；编辑组内对象仍采用世界坐标 API，服务端统一转换为局部值。
- 分组移动修改父级位置，不再逐个烘焙成员坐标。解散分组时仅在退出父级后把成员和切刀当前世界坐标落回场景节点；删除二成员分组中的一个对象也采用相同规则。版本撤销、重做、历史恢复保留分组变换状态；旧版 v1 快照与导入仍保留原来的绝对坐标语义。
- Web v2 工作台增加分组选成员、创建、选择、按轴移动与旋转、等比缩放和解散操作，工具参数在历史修订之间保持一致。**尚未实现**多级分组嵌套、非均匀父级缩放与一般仿射矩阵/剪切、组级旋转 Gizmo；这些不能通过在旧对象位置上叠加欧拉角来假装已支持。

### v2 权威场景树与统一编辑命令（P0 工作台收敛）

- v2 工作台以 REST `native-instances/scene-hierarchy?revision=N` 的**同版本服务端树**为导航真相，分组、成员、Boolean 切刀按唯一父节点嵌套显示；不再前端单独计算两套平行的对象列表和分组列表。所有场景行使用同一实例 ID，支持选中、显隐、折叠及关联几何标记；外部 MCP 写入后通过 SSE 原子刷新树、视口、属性和修订历史。
- `native-instances/commands` 新增 `duplicate_independent`：输入原始 `sourceId`、新 `id`、可选名称与世界坐标 `position`。它保留关联截面/路径/Loft 的源依赖，但为副本创建新的 GeometryDefinition；如原对象包含 Boolean，则新建独立切刀 SceneNode、几何定义及特征 ID。原有 `instantiate` 始终表示共享几何的关联实例，两者不混用。阵列可在同一原子事务中批量创建关联实例或独立副本，失败不会留下部分对象或推进版本号。
- 工作台复用同一个原生 `scene_update`/ `geometry_update` 命令管道编辑位置、旋转、缩放、显隐和基础实体尺寸；带 Boolean 的目标仍拒绝独立旋转与缩放，避免切刀错位。Boolean 特征支持调整顺序、启停和移除；所有提交走原生版本比较及质量门禁，支持撤销、重做、历史恢复。窄屏布局将树、视口、属性分区纵向排列，属性不再浮在视口上遮挡操作。
- **边界**：v1 兼容对象投影仍仅供 API 只读，新旧编辑器已由同一主页面按持久化主格式互斥路由，但底层命令协议与高级编辑实现仍各自独立。高级草图、NURBS 和参数化引用已通过下文原生编辑器接入；通用精确 B-rep 实体求解与完整约束系统仍未支持，图元 STEP 能力见上文。旧版 `model_command.duplicate` 仍禁止用于共享 v2 数据，必须使用原生 `duplicate_independent` 明确指定复制语义。

### v2 参数化草图、源引用和 NURBS 壳体编辑

- 原生 v2 属性区现直接复用旧版 `SketchEditor`、`PathEditor`、`LoftEditor`、`NurbsCurveEditor`、`NurbsSurfaceEditor` 及 `GeometryReferences`，而非重新建立另一套草图或 NURBS 控件。支持修改草图顶点、内孔、水平/垂直约束、曲线路径、放样截面、NURBS 节点/控制点/权重/修剪环；原生提交统一使用 `geometry_update`，对共享 `GeometryDefinition` 的修改会传播至所有关联实例。源轮廓、路径、放样链接输入仍在每个 `SceneNode` 上独立存储。
- `native-instances/commands` 新增 `source_update`，以场景对象 ID 和 `profileRef? / pathRef? / loftRefs?` 修改关联。每种字段可单独赋值或设置 `null` 解除，空缺字段不变。源变更按一次原生命令事务持久化并重新校验类型、依赖、网格与质量；几何定义只要有某个关联实例仍引用源，就拒绝对其对应的下游草图/路径/放样字段直接修改，以免隐式覆盖模型中的共享参数。
- Web v2 工作台添加旋转成形、放样、扫掠、NURBS 曲线及 NURBS 曲面的新建入口。新的 B-rep 壳体管理入口复用已有缝合对话框，但原生检查、参数化网格状态和导出均通过 `/api/projects/:id/native-instances/brep-shells/:shellId/…` 独立调用 v2 快照，**即使 v2 尚未激活为主格式**也不会混用旧版项目状态；检查/导出支持请求的修订版本冲突校验。未封闭或未通过质量校验的壳体仍不能生成封闭网格。
- 草图顶点和路径坐标输入根据当前数值更新控件标识，修复了命令提交成功后输入框仍显示旧数值的问题；v1、v2 共享此修复。**当前边界**：原生编辑组件已接入下文统一的主页面，但尚未合并 v1/v2 后端命令协议，也未实现通用几何约束求解器，精确图元与 STEP 由上文独立 CAD 接口提供。

### v2 主建模工作区直接接管（P0）

- 项目的 `primary-format.json` 为唯一 UI 路由依据：v1 使用现有经典编辑器，可从「共享实例」打开 v2 草稿弹窗；成功激活 v2 后，**原生工作台直接占用主页面**，不再挂载旧版只读场景树、视口、属性面板或叠加全屏模态。切回 v1 后仅显示旧版编辑器，v2 分支及历史仍被保留；跨项目切换、浏览器刷新和服务端外部激活/回滚都能按最新主格式恢复对应工作区。
- 统一顶栏在 v2 模式仍提供项目选择、新建、删除、重命名入口、MCP 连接和 GLB/OBJ/STL 导出；原生编辑工作区提供场景树、几何、属性、分组、版本和 Rust 视口。浏览器保存最后成功打开的项目 ID，刷新优先恢复该项目；如果该 ID 已不存在则回退到项目列表，禁用浏览器本地存储时也能正常使用。
- v2 主模式只由 `NativeInstancesWorkbench` 请求原生网格计划、场景层级和版本信息。顶层 `App` 不再为同一 v2 项目重复请求旧格式 `mesh.bin`、特征图、质量与旧版历史；原生 SSE 首次连接消息也不会再与初始快照读取竞争触发第二次渲染。原生保存期间禁用顶栏项目切换，撤销/重做与 G/R/S/F 快捷键由原生工作区接管，旧版快捷键不会同时处理同一个按键。
- **边界**：这是单一页面入口与互斥渲染，并非把所有 v1/v2 编辑逻辑合并成一个全新 CAD 引擎。v1 仍可作为显式回滚的旧快照编辑环境；几何拓扑持久命名、通用精确 B-rep 编辑和通用约束仍属后续阶段。

### v2 结构命令协议收敛（P0）

- `InstanceCommand` 直接包含经白名单限定的 `NativeStructuralCommand`，不再强制网页客户端和 MCP 客户端先封装旧版 `model_command`。两个协议入口统一进入同一个原生结构操作分发器，对分组移动、解散时的世界变换和共享几何保持完全相同的行为；一次批次仍只生成一个持久修订号，失败批次不会保存任何中间状态。
- 结构字段的 Zod 校验复用 `commandSchema` 中**相同**的 discriminated union 子项，通过 `nativeStructuralOperations` 筛选，无须在 v2 重写 Object、Boolean、Group、Shell 的参数规则。直接结构命令与旧包装命令都只公布这些受支持操作，并能转换为供 MCP 使用的 JSON Schema；v1 专用的 `update/remove/duplicate/array` 依旧不能在 v2 路径调用。
- 网页原生场景树、Boolean、分组、B-rep 及项目重命名已改为发送结构命令本体，只有对旧客户端的兼容读取与检查仍涉及 `model_command`。**这一步是统一客户端命令协议与后端派发边界**，不是精确拓扑命名或将 v1/v2 的所有几何命令无差别打通。

### 工作台读取边界：一次版本绑定快照与延后网格（P1）

- 打开项目、提交、确认预览和 SSE 外部刷新统一只读一次 `GET /api/projects/:id/workbench[?revision=N]`。服务端在每个请求内**只解析一次主格式头**，用同一个已解析 head 派生 project、versions、geometryStatus 和 featureGraph，快照携带唯一权威修订号 `revision` 与保留的旧项目 `legacyRevision`。前端不再分别读取主格式、项目、诊断、特征图和版本再以重试与多个 ref 拼接，也不再需要额外的 primary-format 复核。
- 网格是唯一延后的读取：快照显式返回 `meshDeferred: true` 且**不包含**网格二进制，工作台随后用快照里的修订号请求 `/mesh.bin?revision=N`。只有「同一项目、同一打开代次、修订号仍等于快照修订号」时，新网格才会被记为当前修订的网格；加载期间保留同项目上一修订的网格仅作显示回落，不推进修订标记，切换项目或格式时立即清空。因此网格不阻塞工作台渲染，也不会被当作别的修订的权威结果。带过期 `revision` 的读取一律返回 409 与 `actualRevision`，不会静默返回另一个版本；客户端重试只剩「快照 409 → 有界重试」这一条，不再跨端点重取不同修订。
- v2 主格式时快照为 `format: 'v2'`，`versions`、`geometryStatus`、`featureGraph` 恒为 null，旧格式投影不会被重新计算；v2 工作台继续使用自己的 render-plan / scene-hierarchy / history 读取协议。切回 v1 后快照恢复完整 v1 投影。
- 界面交互态语义保持不变：选中对象与构件、未提交的编辑表单、`pendingPreview` 预览与幽灵网格、busy/loading/error、SSE 增量刷新和项目切换竞态保护仍由工作台自己持有。
- **边界**：这是**读取边界**的收敛，不是把 v1/v2 读路径合并成一个模型。v2 原生读取协议、存储适配器边界、MCP 工具面与跨产品合同均未改变。

### 网格质量校验与增量生成

预览和提交前进行模型有效性校验，并对生成的每个网格进行拓扑检查：

- 检测越界索引、非有限顶点/法线、零面积三角面、未配对边、非流形边、相邻面绕向不一致、异常空实体，以及**三维三角面自交**。报告携带对象 UUID、名称、相交三角面索引示例，以及适用时的建筑构件与楼层编号。
- 三维自交使用包围盒层次结构（BVH）缩减候选三角面对，再分别判定空间穿透与共面面积重叠。按独立网格构件检查，接壤的相邻面与仅有数值误差的闭合接缝不会误报。普通实体的真实自交阻止预览/提交；建筑网架等概念组合构件的相交仅报告警告。
- 自交统计包含 `selfIntersections`、`selfIntersectionComplete` 和问题项的 `trianglePairs`。单个网格扫描的预算为最多 **3,000,000** 次候选对精查和 256 次已检出相交；达到上限时明确标记**未完整检查**。对于要求封闭的实体，检测不完整是 **error**，`quality.valid=false`，不能作为已验证合格网格导出。
- 真实几何错误会阻止新版本提交。对于**只有自交检查预算不足、但尚未发现明确几何错误**的模型，允许保存和继续修改为草稿；其质量依然是 `valid=false`，导出门禁拒绝将该版本当作验证合格的实体。建筑网架属于多个分离构件组成的概念模型，外立面和曲线预览也可能是开放曲面；此类边界或绕向问题作为**警告**记录，不会错误地判定整个建筑项目无效。
- Web 顶栏的「质量检查」列出异常、网格面数及缓存统计；点击异常定位到对应对象/建筑楼层。HTTP `GET /api/projects/{id}/geometry-status` 和 MCP `model_geometry_quality` 返回同一份结构化报告。
- Rust 网格以**输出对象**为缓存单元，使用完全解析后的几何参数、布尔工具及内核版本生成内容哈希。初次打开批量生成；后续修改源截面或曲线时，仅下游消费者以及源对象本身需要重新计算。缓存可跨预览、提交和撤销/恢复重用。
- 内存缓存上限为 **96 MiB / 256 个条目**，采用 LRU 淘汰。服务端重启后自动冷启动，不改变项目 JSON 与版本快照。GLB / OBJ / STL 序列化直接使用缓存网格而非重复运行几何生成。

**精度边界**：拓扑检查基于三角面的边配对及位置容差（约 `1e-4 mm`），自交属于带预算限制的离散网格表面检测，不是精确 B-rep 验证。它不保证检测低于容差的微小穿透、纯切触或仅共线接触；尚不包含**不同实体之间的碰撞解算**、制造公差判定或结构受力验证。布尔几何仍属于网格近似。NURBS 与 STEP 精确几何互操作尚未实现，不能以网格转换冒充精确 CAD。

草图约束存入 `sketchConstraints`，每项为 `{id,ring,edge,type}`，`ring=0` 表示外轮廓，`ring=1` 起表示各个内孔；`edge` 从 0 开始，指向该边起始顶点。支持 `horizontal`、`vertical` 两种等值约束，编辑坐标时按受影响的顶点确定该组新坐标；多个冲突编辑会被拒绝。**此功能不是完整的几何约束求解器**，尚不支持尺寸、角度、相切、固定点等约束。

### NURBS 参数化源数据

- `kind="nurbsCurve"` 使用 `nurbsCurve: {degree,knots,controls}`，其中每个控制点为 `{point:[x,y,z],weight}`。内置示例是二次有理四分之一圆，3 个控制点，权重 `[1, √2/2, 1]`，不是 Catmull-Rom 的拟合结果。
- `kind="nurbsSurface"` 使用 `nurbsSurface: {degreeU,degreeV,knotsU,knotsV,controls}`。控制网按 `controls[u][v]` 排列，各行的 V 点数量相同。求值在齐次空间完成两个参数方向的 de Boor 运算，最后再除以权重。
- 次数为 1–5；曲线 2–24 个控制点，曲面每个方向 2–16 个控制点；节点数量应为该方向控制点数 + 次数 + 1。节点非递减、两端夹持、内部最大重复次数不得超过次数，权重在 `0.01..100` 之间，坐标以 mm 计。
- `GET /api/projects/{id}/objects/{objectId}/nurbs/evaluate?u=0.5` 求曲线的局部点；曲面需同时传入 `u` 和 `v`。参数是原始节点域值，**不是保证归一化到 0..1 的比例**。等价 MCP 工具为 `model_nurbs_evaluate`。
- NURBS 曲面是**开放曲面**，不能当作封闭实体参加 Boolean；检查其开放边时只报告警告。原始参数保存在项目快照中，控制网编辑支持撤销和重做，历史不会被 GLB / OBJ / STL 的采样网格覆盖。
- NURBS 曲面的可选字段 `trimLoops` 是一组按顺序排列的 UV 线段闭环：第一个 `{id,role:"outer",vertices:[{id,uv:[u,v]},...]}` 为逆时针外环；后续 `role:"hole"` 为顺时针内孔。全部坐标使用**原始节点参数域**（例如 10..20），不是归一化 UV。每个环有 3–32 个顶点，最多 1 个外环 + 8 个内孔；顶点/环 ID 必须唯一，环不得自交，内孔不得相切、交叉、嵌套或超出外环。
- 修剪参数与 NURBS 控制网共同保存在对象快照中。修改 UV 顶点不更换环/顶点 ID，定向边 ID 根据环 ID 和边起点 ID 派生。Web 属性栏支持添加外边界/内孔、修改 U/V、增删顶点与清除修剪；预览、提交、撤销/重做及对象级缓存都保留相关几何语义。
- `GET /api/projects/{id}/objects/{objectId}/brep` 与 MCP `model_brep_topology` 返回 `kind:"open_shell"` 的单面拓扑图（`faces/loops/edges/vertices`）。没有显式修剪时返回原始参数域的隐式矩形边界。`model_inspect` 同样包含曲面拓扑及参数域。
- **跨曲面组装**：项目的 `brepShells` 可存放 `{id,name,objectIds,tolerance}`；最多 20 个壳体，每个壳体包含 2–16 个 NURBS 曲面，世界空间容差范围 `1e-6..1 mm`。曲面 ID 不可重复归属不同壳体。Web 场景树的「B-rep 壳体」支持创建、更新成员和容差、查看诊断、移除；移除壳体不会删除其曲面，删除被引用的曲面会被拒绝。修改仍通过项目版本原子提交并支持撤销。
- **缝合查询**：`GET /api/projects/{id}/brep-shells/{shellId}/sewing` 或 MCP `model_brep_sewing`。Rust 在每段 UV 边界上选取 9 个点，执行双精度 NURBS 求值和对象位置/旋转/缩放，基于给定 mm 容差检查整条边（不仅匹配两端）。对原始边和派生子边都在 25%、50%、75% 位置重新计算曲面法线；以最大切平面夹角不超过 1° 记为近似 G1。报告包含 `pairs`、`boundaryEdges`、`nonManifoldEdges`、`orientationIssues`、`connectedComponents`、`g0Pairs`、`g1Pairs`、`topology`、`validation`、`sourceEdgeCount`、`virtualCuts` 和拆分后 `edgeCount`。
- **NURBS 曲线边 T 接头**：Rust 根据其他曲面的边界端点，在原始 UV 边的参数 `t∈[0,1]` 内进行 33 个粗采样、局部有界最小距离反求（黄金分割 40 次），仅接受世界坐标误差不大于缝合容差的内点。分段边的 9 个位置样点与 3 个法线样点再按对应源 NURBS 曲面精确参数表达式使用 f64 **重新求值**；支持弯曲、有理控制点、非 0–1 节点域及变换后的世界坐标。虚拟子边稳定 ID 来自原始拓扑边与对侧原始顶点，不修改源曲面或修剪环。每条原始边最多 64 处切分；派生半边最多 16000 条。参数反求为数值近似，不是代数精确的曲线求交；分段后仍独立核查整条 G0 曲线，不会仅靠对齐端点认定缝合。
- **统一壳体拓扑**：`GET /api/projects/{id}/brep-shells/{shellId}/topology` 或 MCP `model_brep_shell_topology` 构建不修改源对象的面、环、定向半边、共享边、顶点图。跨曲面端点按世界空间容差聚类，区分开放顶点、非流形顶点和方向冲突；共享边保留两侧半边的原始稳定 ID。Euler 示性数为 `V-E+F-内孔数`，仅在连通、无开放边、流形且定向一致时标记拓扑封闭候选。
- **数值闭壳及网格一致性检查**：拓扑封闭后，从各原始曲面重新生成网格并合并执行有向体积、有限预算的 BVH 三角形交叉检查，以及按坐标量化的跨曲面三角边邻接检测。`validation.meshBoundaryEdges / meshNonManifoldEdges / meshWindingIssues / meshConformal` 明确报告原始网格是否存在未配对边、非流形和绕向异常。`classification` 区分 `open_shell`、`invalid_shell`、`closed_shell_candidate`（几何检查预算不足或三角剖分边界尚未对齐）、`solid_candidate`（当前样本网格检查通过）。体积单位 mm³；负体积、零体积、检测到的面积重叠或穿透不能视作有效实体。它们仍然只是**数值候选**，不是精确曲面求交、自交排除证明或可制造实体认证。
- **封闭壳体网格修复与独立导出**：当壳体共享边拓扑已经闭合时，可请求 `GET /api/projects/{id}/brep-shells/{shellId}/mesh-status` 获取修复统计及质量报告，或通过 `GET /api/projects/{id}/brep-shells/{shellId}/mesh.bin` 下载修复后的二进制预览网格。`GET /api/projects/{id}/brep-shells/{shellId}/export?format=glb&revision={revision}` 支持 `glb/obj/stl`，MCP 为 `model_brep_shell_export`。Web 的壳体诊断窗口提供「校验并生成封闭导出网格」及三种文件下载。**导出需要匹配当前项目版本**，版本变化时返回 409，不会交付过期检查结果。
- **Rust 共享边约束曲面剖分**：针对拓扑封闭的壳体，独立 Rust `brep-conformal-mesh` 模式读取面、修剪环、定向半边和归并拓扑顶点；支持**凹形 UV 外环与最多八个独立内孔**。每条共享边使用两侧 f64 NURBS 求值检查曲线弦高偏差，以 1、2、4…64 段自适应细分，要求该边弦高不超过 `tolerance/2`。两侧曲面使用同一组规范世界坐标边界顶点，T 接头处共用拓扑端点；对接后的边界由约束多边形 Earcut 剖分，随后**恢复 Earcut 可能省略的全部共线边界采样顶点**，避免隐形网格接头。所有生成的中间点均由原始 f64 有理 NURBS 参数表达式重新求值，不再使用已生成三角面的三维线性插值作为曲面位置。
- **内部自适应细分与质量门禁**：对每个曲面内部三角形检查三条边的 NURBS 中点弦高及三角形重心的 NURBS 曲面偏差；超过壳体 `tolerance` 时，按统一的内部共享边执行红绿局部剖分（1、2、3 条待拆边分别生成 2、3、4 张三角面），在没有超差内部边但仍存在凸起时插入重心形成三角扇形。整个过程中**不再拆分已经约束的跨曲面边界**；最多 16 轮局部细分，生成三角面预算不超过 29,000 个，以保证能执行后续质量检查。`stats.maxInteriorErrorMm` 为最终采样偏差上界的**数值检查值**，不是全连续参数域的严格误差证明；`interiorRefinementRounds`、`maxBoundaryChordErrorMm` 和 `sharedBoundarySegments` 同步返回 API/MCP 与 Web。达到预算、边界超差或退化面时明确报错，不再默默回退到旧的三角网格修补方式。唯一生成路径为 `stats.generation="parametric"`。独立检查最终网格的完整边配对、绕向、非流形、退化三角形、正有向体积及 BVH 自交，**任何失败或检查预算不足都拒绝导出**。不修改原始 NURBS/项目历史，不影响普通项目预览或导出。
- **缝合语义和限制**：两个曲面的一对完整反向定向边（或**上述数值 T 接头拆分的虚拟分段**）在容差内匹配，才视为可缝合；三面或更多面共边会被判为非流形，同向共享边标记为方向异常。数值反求通过粗采样加局部最小距离求解，极端高曲率/多局部极值的边可能漏检；不同参数速度表示的同一几何曲线也可能因统一参数点采样而保守地判为不匹配。未采样位置的微观偏差及精确边曲线拆分仍不支持；最多 16000 个原始边界样点。普通曲面预览/项目导出仍保留独立网格；只有显式壳体导出才使用新的共享边约束和内部自适应剖分，并且必须通过二次质量门禁。即便报告 `closedCandidate=true`，也**不是精确 B-rep 实体有效性的证明**。
- 常规的独立 NURBS 曲面预览依然使用原有 UV 多边形带孔三角剖分与固定细分度；**只有显式封闭壳体导出**启用共享边约束、边界与内部自适应细分。最大逼近偏差基于有限数量的中点和重心检查，不是整张连续曲面最大偏差的形式化证明。导出的 GLB/OBJ/STL 是**离散网格**，不会存储原始 NURBS 或 B-rep 拓扑。UV 修剪边仍为分段直线，不支持 NURBS 曲线定义的自由形式 trim；不提供跨面单一共享索引缓冲区的物理焊接（通过坐标相等与三角边检查验证封闭）。
- 尚无 STEP / IGES 互操作、曲面间精确求交、基于精确几何容差的实体缝合、闭合实体 B-rep 或精确实体布尔。NURBS 的精确**参数表达式**和跨面关联拓扑不等同于工业 CAD 完整实体、制造级公差保证。

## 建筑建模：广州塔概念模型

在「添加几何体」中选择「建筑网架塔（广州塔）」可立即创建参数化塔体；也可以调用 MCP `model_add_primitive` 并传入 `kind="latticeTower"`。默认参数源自广州塔可公开核验的结构特征，但视觉几何属于近似重建。

- 广州塔公开结构参数：主体约 454 m、天线约 146 m；外部 24 根钢柱、46 道环梁。参考 [广州大学结构资料](https://english.gzhu.edu.cn/info/1029/1721.htm) 及 [广州城市资料](https://www.eguangzhou.gov.cn/exploreguangzhouworldroutes/content/post_31124.html)。
- 默认模型按 **1:1000** 表现：主体 454 mm、天线 146 mm、总高度约 600 mm。外轮廓底部椭圆直径取 50 × 80 mm，腰部 20.65 × 27.5 mm；上部轮廓、扭转角和杆件连接采用概念近似，不应解释为实测施工参数。
- 可修改 `tower` 中的 `bodyHeight`、`antennaHeight`、`baseRadiusX/Z`、`waistRadiusX/Z`、`topRadiusX/Z`、`waistLevel`、`twistDegrees`、`columnCount`、`ringCount`、`columnRadius`、`ringRadius`、`coreRadiusX/Z` 等参数。参数值均以项目 **mm** 单位表示，角度以度数表示，腰部高度比为 0–1。
- 示例：调用 `model_add_primitive`，`kind=latticeTower`、`tower={"twistDegrees":110,"ringCount":36}`、`preview=true`，确认后调用 `model_commit`。浏览器会在 SSE 更新时重新加载模型。
- 浏览器自动根据模型包围盒调整相机；按 **F** 可手动聚焦整个场景。导出支持 GLB、OBJ、STL。

**边界**：这是高辨识度的建筑概念模型，不是广州塔的工程 BIM/结构计算模型。外部立柱、斜撑与环梁采用沿曲线生成的封闭管状网格，杆件相交处尚未进行精确实体布尔并集；不应直接作为可打印、可施工、可受力验算的实体。

### 楼层与构件图层

`tower` 另支持 `floorCount`、`floorThickness`、`floorRadiusRatio`。楼板按塔身不同高度的椭圆截面生成，中央保留核心筒孔洞；幕墙是半透明的可视化表面，并非真实玻璃厚度或 BIM 幕墙构件。

楼板不再合并成一张不可拆的网格：每层都有固定的 `floor` 编号（从 1 开始）和 `ownerId`，既可在场景树的「楼层板」下展开选择，也能点击视口中的楼板选中对应楼层。属性面板支持针对单个楼层独立调整可见性、标高偏移（不超过楼层间距的 35%）、厚度、覆盖比例、颜色及透明度；「恢复楼层默认值」会删除该层覆盖值，继续使用塔体全局设置。

楼层覆盖值保存在建筑对象的 `towerFloorOverrides` 字典中，例如 `{"12":{"offset":1,"color":"#d4a473"}}`。更新其他楼层不会改变第 12 层的独立设置；项目历史、MCP、预览、版本恢复均保留该字典。减少 `floorCount` 时，Web 会自动清除超出新楼层数的独立设置；后端会拒绝不合法的索引或标高偏移。

`towerLayers` 按七个键管理：`columns`、`braces`、`rings`、`core`、`floors`、`facade`、`antenna`。每项为 `{visible, color, opacity}`。`model_update_object` 可更新此结构；`model_inspect` 返回每个构件的可见状态、颜色、透明度和三角面数量。老项目没有 `towerLayers` 字段时自动使用内置默认值，保留原参数文档的兼容性。

单独导出示例：`GET /api/projects/{id}/export?format=glb&objectId={towerObjectId}&component=facade`。MCP `model_export` 也支持同时指定 `objectId` 和 `component`。GLB 会保留构件名称、颜色和透明度；STL/OBJ 不具备同等的材质透明度表示能力。

**恢复前审阅**：点击历史行「版本详情」查看该版到打开时当前版本的场景对象变化，也可下载该版 GLB/OBJ/STL。MCP `model_version_compare` 和 `GET /api/projects/:id/version-comparison` 接受 `source, fromRevision, toRevision`，版本可正向、反向或相同。v2 必须传两个快照的 `fromDigest/toDigest`（来自原生历史的 `sha256`）。返回 `counts`、`items` 和下一页 `nextOffset`（`limit` 最大 30）。按持久对象 ID 而非名称匹配；几何定义共享时，每个内容发生变化的实例都列出。长数组、嵌套草图/NURBS 数据只返回简短摘要，不返回原始控制点。此视图不比较项目元数据、组名、壳体元数据或下游生成的网格。

**历史版本导出**：在 v1 项目或原生实例的版本历史行点击下载图标即可导出该版 GLB，不必先恢复、也不会增加版本。历史详情可选 OBJ/STL，自动化可调用 `model_version_export` 并使用返回的 `downloadPath`。即使切换 v1/v2 主格式，链接也只读取指定存储中的快照。原生分支删除后链接不再有效；重建的同号版本如果内容不同，旧链接返回 409。下载仍需原项目权限，链接本身不是授权凭证。

导出单层楼板：`GET /api/projects/{id}/export?format=glb&objectId={towerObjectId}&component=floors&floor=12`。不传 `floor` 时仍导出整组楼层板。GLB 的节点 `extras.floor` 会保留楼层号；STL/OBJ 只保留网格。

### 建筑模板

左下角「添加几何体」包含「建筑模板」分类：`canton`（广州塔概念比例）、`observation`（双曲面观景塔）、`broadcast`（广播电视塔）、`twisted`（原创扭转网架塔）。模板只提供初始几何参数和构件配色，不依赖 Blender、Forma 或外部 CAD 数据。模板生成后仍是普通可编辑 `latticeTower` 对象。

MCP `tower_template_list` 返回所有模板的 ID、名称、介绍和默认参数。用 `model_add_primitive` 传入 `kind="latticeTower"`、`template="twisted"` 即可实例化；可同时传入 `tower` 的部分参数进行覆盖。模板来源记录在 `towerTemplate` 字段中，修改后的值由对象自身的 `tower` 保存，不会自动重置。

内部 Web 网格接口：`GET /api/projects/{id}/mesh.bin`。预览资源：`GET /api/projects/{id}/previews/{previewId}/mesh.bin`，取消时调用对应路径的 `DELETE` 及时释放缓存。旧 JSON 网格接口保留给调试调用，不再用于 Web 三维视口。

前端使用 `GET /api/projects/{id}/mesh.bin?revision={revision}` 与 `GET /api/projects/{id}/geometry-status?revision={revision}` 获得同版本网格与诊断；中间有外部写入时返回 **409** 并重新获取当前快照。Web 同一项目多次重载时根据请求序号丢弃过期响应。项目导出的可选 `revision` 查询参数和 B-rep 导出的必需 `revision` 同样防止将不同版本的网格混淆。

浏览器通过动态加载 `Viewport` 模块延迟初始化 Three.js；大型布尔网格继续由服务端 Rust 内核计算，不在浏览器主线程重新采样。

## Docker

```bash
export MODRA_ADMIN_TOKEN='请替换为至少24位的随机管理密钥'
export MODRA_WORKERS=2
docker compose up -d --build
```

默认仅将 API 暴露到宿主机 `127.0.0.1:3211`，可配合本机反向代理访问。公网部署必须在反向代理启用 HTTPS，并设置 `MODRA_SECURE_COOKIE=true`。不要通过公网明文 HTTP 发送密钥。

项目文件保存在挂载的 `./data` 目录；对该目录做定期备份。当前持久化实现为**单节点文件快照**，不适合多副本同时写入同一个数据目录。

## 结构

```text
crates/modra-kernel/   Rust 参数化网格内核、检查与导出
apps/server/          项目 API、MCP、版本与存储
apps/web/             React + Three.js 建模工作台
packages/shared/      Web / Server 共用的数据模型
```

## 当前边界

这是可运行的独立建模内核，不是完整 CAD/Blender 替代品。**尚未实现完整实体 B-rep、跨曲面缝合、精确实体布尔、任意边倒角、完整二维几何约束求解、自由形式曲线修剪、通用 CAD 文件导入和角色动画**。新加入的 Revolve / Loft / Sweep 生成三角网格，非精确 CAD 曲面：Revolve 的截面半径须非负，Loft 截面的顶点数量及绕向必须一致且标高递增，Sweep 要求无重复点或 180° 折返的有效路径。Polyline、Spline 和 Profile 在 3D 视口中显示为管状网格，但可以被下游特征以对象 ID 引用；目前仅支持引用整体封闭轮廓或完整曲线，不支持选择源草图的局部边线、点或多环截面。Group 当前支持整体平移，不支持整体旋转或缩放；Array 当前是独立副本而非关联实例。

草图拉伸支持一个简单外轮廓与多个独立内孔；不支持内孔嵌套、多主体轮廓或曲线草图。内孔由 earcutr 仅用于多边形剖分。立方体圆角是网格近似结果。布尔操作采用有界网格采样，孔径过小或几何跨度过大时会明确报错，不能把 STL 视为保证制造精度的工业文件。GLB / STL / OBJ 均为三角网格，模型参数保存在 Modra 项目文件中，不会随这些网格导出格式可逆恢复。

## 验证

```bash
npm run typecheck
npm test
npm run build
```
