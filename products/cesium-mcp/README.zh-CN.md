# Cesium MCP · DeerFlow

## 默认图层（Cesium 专属）

- **单独运行**：不需要控制面、OpenLayers 或 Modra。让 `CESIUM_DEFAULT_LAYER_TREE_FILE` 指向本机只读 JSON 文件（Docker 需挂载进容器）；不配置时默认为空。原子替换该文件即可更新，不用重启。
- **集中管理**：已配置 `MCP_CONTROL_URL` 和本产品的 `MCP_CONTROL_ADAPTER_TOKEN` 时只读取 Cesium 已发布版本。草稿和另一款地图的配置不会展示；未发布不回退本地文件。仅已授权的管理模式 Viewer 可读，旧版独立会话不获得这项权限。暂时无法联系控制面且存在已授权缓存时保留最近版本，明确撤回或拒绝后清空。
- **官方 Viewer**：在「图层树 → 默认图层」查看分组，复选框只影响当前标签页。发布变化会自动刷新（约 15 秒），也可以点「刷新图层」。默认影像在底图之上、会话图层之下，不进入 MCP 的 `listLayers`、撤销或历史数据；历史预览显示当前可用的默认图层。自建 Bridge 页面需要自行接入，单独引用 Bridge 不会自动加载目录。
- **Cesium v1 支持**：无凭据的公开 XYZ URL；把 `{y}` 换成 `{-y}` 可使用 TMS 的行号方向。支持站点根相对路径；浏览器直接请求瓦片，上游需允许跨域。不要在 URL 中嵌入令牌。WMS/WMTS 不属于 Cesium 默认图层 v1。

最小独立文件示例：

```json
{"schemaVersion":1,"product":"cesium","nodes":[{"kind":"group","id":"background","name":"基础影像","children":[{"kind":"layer","id":"districts","name":"行政区划","visible":true,"opacity":0.8,"source":{"kind":"xyz","url":"/tiles/districts/{z}/{x}/{y}.png","maxZoom":18}}]}]}
```

当前仓库只保留一条核心链路：

```
DeerFlow -> MCP -> cesium-mcp-runtime -> WebSocket -> Cesium Viewer
```

## 保留原 ID 编辑线面

`updateEntity` 支持用 `coordinates` 完整替换原折线或简单多边形的顶点，无须删除重画。
例如：`{"entityId":"创建时返回的 ID","coordinates":[[113,23],[114,24],[115,23]]}`。
坐标按经度、纬度、可选高度（米）排列；折线至少两个不同顶点，多边形至少三个不同平面顶点，最多 10,000 个。
未修改的样式保持不变，刷新或恢复检查点仍使用原 ID 和对应版本的几何。包含内环或随时间变化的几何不支持这样替换。

在 Viewer 关闭时也可调用 `exportMapArtifact`，传入
`{"type":"entities","entityIds":["点ID","线ID","面ID"]}`。按给定顺序将本会话最新已保存的几何导出为可下载的 GeoJSON；
不会把其它实体带入文件。一次可选 1–100 个不重复 ID，最多输出 50,000 个坐标。保留实体 ID、标签和显式高度（米），二维坐标仍为二维；
面的外环逆时针闭合，不导出拉伸体或模型，不在日期变更线切割。实体不存在、已删除或不支持时，整次导出失败，不生成部分文件。

## 开发

```bash
npm ci
npm run dev
```

`npm run dev` 会同时启动：

- Cesium MCP Runtime：`9100`
- Vite Viewer 开发服务：`5174`
- 默认会话的 Viewer 页面

修改 Viewer 源码后由 Vite 自动刷新；修改 Runtime 源码后由 `tsx watch` 自动重启。

## 核心目录

- `packages/cesium-mcp-contracts`：MCP 工具契约和 JSON Schema
- `packages/cesium-mcp-bridge`：浏览器端 Cesium 命令执行层
- `packages/cesium-mcp-runtime`：DeerFlow 调用的 MCP Runtime、地图会话、资产处理和内置 Viewer
## 验证

```bash
npm run build
npm run typecheck
npm test
```

只验证 Runtime 与 DeerFlow：

```bash
npm run test:runtime
```

## 浏览器验收

先启动已构建的 Runtime：

```bash
CESIUM_STATE_DIR=.cesium-state CESIUM_TOOLSETS=deerflow \
  node packages/cesium-mcp-runtime/dist/cli.js --transport http --port 9200
```

浏览器打开：

```text
http://127.0.0.1:9100/?session=delivery-acceptance
```

再执行：

```bash
npm run acceptance:browser
```

脚本会依次验证 Viewer 握手、GeoJSON 加载、相机定位、矩形框选回传、selection 查询、thread 上下文和地图 PNG 导出。收到框选请求后在地图上拖出一个矩形；全部通过时终端输出 `[acceptance] PASS`。

## 批量保存场景

默认 DeerFlow 工具集提供 `executeSceneBatch`，可在同一个修订中保存视角、
图层显隐和资产图层顺序。先用 `getMapContext` 获取当前修订号和图层 ID。
返回结果包含 Runtime 的保存状态，Viewer 通过现有恢复流程读取场景。
[参数示例与支持范围](docs/scene-batch.md)。
