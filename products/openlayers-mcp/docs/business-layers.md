# 业务地图：图源、顺序和专题样式

## 登记图源

本文介绍栅格图源和图层样式。同一目录也能登记只读 WFS 2.0 矢量服务，见[按视口查看 WFS 矢量数据](remote-viewport.md)。

开发模式编辑 `apps/viewer/public/business-layers.json`；已构建的 Viewer 从同源固定路径 `/business-layers.json` 读取，亦可在静态资源目录放置同名文件，不必把 URL 写入 Runtime 或 SQLite。默认为空数组，不会自动联系任何业务图源。修改后刷新 Viewer。

下面的路径仅演示配置格式，需要替换为你有权访问的真实服务。这些地址由**每个使用者的浏览器**访问，相对路径相对于 Viewer 的站点根目录；不是由 Runtime 代理请求。

```json
[
  {"id":"roads","name":"路网底图","kind":"xyz","url":"/tiles/roads/{z}/{x}/{y}.png","maxZoom":18},
  {"id":"landuse","name":"用地现状","kind":"wms","url":"https://gis.example.org/geoserver/wms","layers":"survey:landuse","version":"1.3.0","format":"image/png"},
  {"id":"survey","name":"勘测切片","kind":"wmts","url":"https://gis.example.org/wmts","layer":"survey","style":"default","matrixSet":"WebMercatorQuad","matrixIds":["0","1","2","3","4","5","6","7","8","9","10","11","12","13","14","15","16","17","18"]}
]
```

- **XYZ/TMS**：EPSG:3857。路径需含 `{z}/{x}/{y}`（占位符顺序由服务决定）；TMS 用 `{-y}` 替代 `{y}`。
- **WMS**：通过分块 GetMap 加载，服务需对指定 LAYERS 提供 EPSG:3857。支持 1.1.1（SRS）与 1.3.0（CRS）。多图层使用逗号分隔；可选 `styles` 须与图层数量匹配，`format` 为 `image/png` 或 `image/jpeg`。JPEG 没有透明背景。
- **WMTS**：支持 1.0.0 KVP GetTile，EPSG:3857、左上角起算、每格 256 px、从全球零级起每级分辨率减半。须按零级至最高可用级填写服务实际公布的矩阵 ID（可能是 `EPSG:3857:0` 而非 `0`）。不要用这个配置套用任意区域网格、非 3857 或 REST-only 服务；不自动请求 Capabilities。
- 只接受显式 HTTP(S) 或站点根相对路径；不接受任意工具输入 URL、用户名密码、查询串、片段或包含密钥的配置。目录是浏览器公开数据，不是密钥库。跨域图源需允许 Viewer 站点以匿名 CORS 加载影像；HTTPS Viewer 通常不能加载 HTTP 图源。服务若需认证，请在组织已有的合规 GIS 服务层提供适合浏览器使用的端点；本产品不提供抓取或签名代理。
- `sourceId` 是稳定标识，不是地址。在不同机器使用相同 ID 时应指向同一业务数据。撤销源时，从各 Viewer 的目录删除并刷新；已有会话会保留图层位置与 ID，但无此配置的 Viewer 不发起瓦片请求。将该 ID 指向不同数据会改变已有图层显示，新增数据集请使用新 ID。

## 从 Viewer 或 MCP 使用

在 Viewer 点击图层树标题处的「添加图层」，在弹窗的「来源」中选择「已配置图源」。选择已批准的图源，可点击「刷新图源」更新列表，点击「检测并预览」检查图源，再点击「添加图层」。在图层行点击「样式」可调整透明度，支持分类着色的图层也在这里配置分类着色。拖拽图层行可调整顺序，基础底图不参与排序。列表底部索引为 0，排序索引从底到顶递增。

MCP 操作示例（工具参数为 JSON）：

```text
list_business_sources   {}
add_business_layer      {"sourceId":"landuse","id":"land-overlay"}
set_layer_opacity       {"id":"land-overlay","opacity":0.55}
move_layer              {"id":"land-overlay","index":0}
```

对导入的矢量地块，按属性分类着色：

```json
{"id":"parcels","fieldStyle":{"field":"用地性质","categories":[{"value":"住宅","color":"#2563eb"},{"value":"绿地","color":"#16a34a"}],"fallback":"#737373"}}
```

传给 `set_layer_field_style`；传 `{"id":"parcels","fieldStyle":null}` 恢复默认样式。分类值严格区分类型（数字 1 不等于字符串 "1"）；缺失属性或未命中分类使用 fallback；最多 64 类。样式是图层元数据，不会改写要素属性。分类样式不适用于栅格地图；栅格影像也不能用于矢量的几何编辑、空间分析或 GeoJSON 导出。

在持久化模式下，图层顺序、可见性、不透明度、分类样式、目录 ID 可随会话恢复/撤销，不保存图源 URL 或瓦片。工具成功添加图层仅代表引用已挂入地图，并不保证外部服务可达。图层空白时先检查来源 ID、图层名/矩阵配置、Zoom 范围、浏览器能否访问和服务的 CORS 响应。
