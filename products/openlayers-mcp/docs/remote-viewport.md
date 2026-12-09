# OpenLayers：按视口查看只读 WFS 矢量数据

适合图层远大于浏览器内存、但只需查看某个街区的地块或观测点。不替代全库检索。OpenLayers 独立运行即可；不依赖 Cesium、Modra、控制面或 PostgreSQL。

## 登记图源

在 OpenLayers Viewer 的 `/business-layers.json` 登记（与现有业务图源共用目录，并非默认图层树）：

```json
[{"id":"sites","name":"观测点","kind":"wfs","url":"/gis/wfs","typeName":"survey:sites"}]
```

端点必须支持 WFS 2.0 GetFeature、GeoJSON、按 `COUNT/STARTINDEX` 分页、稳定要素 ID，以及 CRS:84 经度在前的 BBOX 与响应坐标。浏览器直连，跨域需配置 CORS；不要把密钥、用户凭据或带签名的查询串放入目录。Runtime 不抓取或代理数据。目录是公开浏览器配置，不是授权系统。

## 查看与检查

1. 在 Viewer 的业务图源面板添加“观测点”，或通过 `list_business_sources` 找来源，再调用 `add_business_layer({"sourceId":"sites","id":"survey-overlay"})`。
2. 放大到目标区域，等图层状态就绪，点选要素查看属性，或调用 `query_viewport_features({"layerId":"survey-overlay","limit":10,"fields":["名称"]})`。用返回的原始类型 ID 调用 `get_feature({"layerId":"survey-overlay","featureId":42})`。
3. `viewport.count`、`matchedCount` 只涉及**这次视口实际加载**的要素；`hasMore` 不等于远端还有多少条。标注部分加载（`partial`）时缩小查询范围，即放大地图。默认每批最多 250 个要素，每个视口最多 2,000 个、12 页、4 MiB、12 秒。缩放不足 6 级、视口过宽或跨日期变更线时请放大并移至一侧。换视口后旧结果不再有效；无 Viewer 时不能离线查看远程属性。

只读：不支持要素编辑、整层导出、已保存要素查询或对整个远程图层做空间分析。可以在点选面板单独下载该要素；MCP `export_selected_geojson` 只导出指定且仍在当前已加载视口的 ID，结果标为 `scope:"viewport-selection"`。列表中任一个 ID 已离开视口，整次拒绝，不会悄悄导出残缺集合。SQLite 会话仅保存图源 ID 和展示设置，不包含服务 URL、要素几何和业务属性。重开 Viewer 会按当前目录拉取最新数据，服务离线时不能用昨日缓存代替。

## 本地复验

从仓库根目录运行（Node 22+、Chromium、`agent-browser`）：

```sh
npm run build:openlayers
node products/openlayers-mcp/scripts/smoke-remote-viewport.mjs
```

脚本仅使用回环地址、临时 SQLite 和独立 Chromium 用户目录，不需要业务 WFS、生产数据或已登录浏览器。它验证 251 条记录的两次分页、平移后的经纬度 BBOX、迟到响应不覆盖新视口、单要素下载和拒绝写入。当合成服务报告 10 万条匹配时，Viewer 只取 8 页 2,000 条，并明确标记为部分结果。

另一次 Runtime 启动检查会话隔离、图层顺序、专题样式和透明度：透明度为 0 时不取数，恢复后取到新的属性，并在实际地图画布上显示配置的分类色。以上是本地可复验的协议边界，不是第三方 WFS 兼容性认证。
