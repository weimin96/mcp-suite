# 虚构分区与服务点

四个 GeoJSON 文件共 9 个要素。分区、道路、需求点、需求量和服务点均为人工构造，不是现实业务数据。坐标为 WGS84 经度、纬度。地图中心为 `[-31, 12]`，建议缩放 13 级。

| 文件 / 本地图层 ID | 要素 | 可核对的结果 |
| --- | --- | --- |
| `districts.geojson` / `districts` | 西、东两个相邻矩形 | 分区 ID 为 `west` 和 `east` |
| `road.geojson` / `road` | 横向连线 `connector` | 西端在西区，东端在东区 |
| `residents.geojson` / `residents` | 4 个需求点 | 西区本地 ID 为数字 `7` 和字符串 `"R-7"`，需求量之和 3；东区 ID 为数字 `8`、`9`，需求量之和 7 |
| `services.geojson` / `services` | 2 个服务点 | 西区两个需求点均离 `service-west` 最近，东区两个均离 `service-east` 最近 |

本地导入时，将每个文件解析为 `add_geojson_layer` 的 `data`，图层 `id` 和 `name` 取自 `manifest.json`。这是完整可编辑的数据，不是从当前视窗推断出的全图。机器可读的输入清单、视图、别名和预期答案均在同一清单中。

**为什么一个点有两个 ID？** 模拟 WFS 中，西区的两个源 ID 分别是数字 `7` 与字符串 `"7"`，位置和需求不同。只读视窗能区分它们；普通本地编辑图层不能同时索引字符表示相同的 ID。完整本地副本仅将源字符串 `"7"` 显式映射成 `"R-7"`，数字 `7` 不变。每个需求点的 `properties.sourceId` 保留原 ID 和类型；两种 ID 的对应关系在 `localIdOverrides.residents`。不要按字符串比较或强转源 ID。

### 核对与启动

在仓库根目录运行，无须联网、安装依赖或使用外部数据：

```sh
node --test products/openlayers-mcp/test-fixtures/synthetic-scenario/scenario-check.mjs
node products/openlayers-mcp/test-fixtures/synthetic-scenario/wfs.mjs
```

第二条命令输出一个随机的本机 `/wfs` 地址和四个类型名。按 Ctrl+C 停止。本地测试也可直接调用 `startSyntheticWfs()`，读取返回的 `url`、`typeNames`，在 `finally` 中 `await wfs.close()`。

这个测试端点只实现 Viewer 需要的 WFS 2.0.0 `GetFeature` 子集：按 CRS84 视窗筛选、按固定源顺序分页、返回带类型的稳定 ID。不实现 GetCapabilities、WFS-T、发布或鉴权；不会改写文件。它不是 GeoServer，不代表任何生产数据或服务已经通过验收。真实 GeoServer 的单独验收入口见[兼容性说明](../../docs/geoserver-compatibility.md)。
