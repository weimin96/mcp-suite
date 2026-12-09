# 在本地验收 GeoServer 图源

这套验收用真正的 GeoServer、OpenLayers Viewer、Chromium、HTTP MCP 和 SQLite。默认生成 252 个点、一条线和一个面，均为人工构造的数据，不读取业务文件。三类要素从 GeoServer 的 Shapefile 存储读出，不用假 WFS 响应代替。

已知 GeoServer 会按明确请求的 CRS:84 输出经度、纬度，却在 GeoJSON 顶层写入 `urn:ogc:def:crs:EPSG::4326`。仅对此类已确认的源，在 Viewer 的 `business-layers.json` 使用 `{"kind":"wfs","profile":"geoserver","id":"sites","name":"观测点","url":"/geoserver/ows","typeName":"survey:sites"}`。该配置不会转换或猜测轴序，也不接受投影坐标；默认模式继续严格校验。验收脚本用不对称的已知坐标检查实际轴序。

## 可重复的参考环境

需要 Node.js 22+、Python 3、`agent-browser`、Chromium 和本地 Docker；Mac/Linux 的 Docker context 须连接本机 Unix socket。准备好依赖以后，在仓库根目录执行：

```sh
docker pull docker.osgeo.org/geoserver:2.28.2
npm run build:openlayers
node products/openlayers-mcp/scripts/smoke-geoserver.mjs
```

镜像来自 [GeoServer 官方 Docker 项目](https://github.com/geoserver/docker)。脚本本身不拉镜像，只启动临时容器并分配回环端口，结束时清掉本次的容器、临时卷、文件和浏览器会话。随机管理员凭据仅用于向新容器写入合成图层，不接受现有 GeoServer 管理凭据；产品仍按匿名只读目录访问。

验证内容：

- WMS 1.3.0：检查 Viewer 实际请求的 EPSG:3857 瓦片，并用 Chromium 将 GeoServer 的 PNG 解码，确认不是全透明图。参考样本还实际切换 WMS 的可见性，截图取样验证地图中心出现地块、隐藏后还原底图。
- WFS 2.0：同一视窗里的 251 个点分为 250 + 1 两页。用一条经度大于 90° 的已知控制点核对轴序；再移到另一处，检查原来视窗之外的点确实可以读到。线、面通过已知属性和实际几何类型核对，不把 WFS 作为可编辑本地副本。
- 浏览器直连业务源，不经过 Runtime。正向路径由 GeoServer 自身提供 CORS；在另一个固定的测试图层注入跨域拒绝和响应超时，点击 Viewer 的“重试”后重新拉取真实 GeoServer 数据。
- 停掉 Runtime 和浏览器并重开；从 SQLite 恢复图层引用后，重新取回三个相同的稳定要素 ID。

## 用脱敏业务样本复核

先将脱敏图层发布到自己单独的、本机回环只读 GeoServer。此模式只向指定端点发出匿名 GetMap/GetFeature 请求，绝不创建工作区、发布图层或修改业务服务。端点只接受 `http://127.0.0.1:<port>/...`，不接受认证信息或查询串；远程服务需另行确定授权范围。配置 GeoServer 允许来自本机测试 Viewer 的跨端口 CORS。随机端口的隔离测试实例可以临时允许 `*`，不要把这一配置直接用于生产。

将下列结构保存到仓库之外的本地 JSON 文件。替换为在同一视口内人工核准的控制数据，顺序为点、线、面。每个属性值必须只匹配一个要素；`count` 是预期的**当前视口加载数量**，不是全库总数。选择边界有留白的小范围，避免屏幕尺寸不同导致边缘要素进入视口。只有地图中心落在可见填充面内部时，才设置 `rasterProbeAtCenter:true`。

```json
{
  "url": "http://127.0.0.1:8080/geoserver/ows",
  "center": [113.125, 22.543],
  "zoom": 13,
  "rasterProbeAtCenter": true,
  "layers": [
    {"typeName":"sample:sites","kind":"Point","field":"code","value":"P-1","count":3,"coordinates":[113.125,22.543]},
    {"typeName":"sample:roads","kind":"LineString","field":"code","value":"L-1","count":1},
    {"typeName":"sample:areas","kind":"Polygon","field":"code","value":"A-1","count":1}
  ]
}
```

```sh
node products/openlayers-mcp/scripts/smoke-geoserver.mjs --local-sample /path/to/controls.json
```

本地参考环境验证的是协议和产品链路；它不能证明任意业务 GeoServer 的版本、权限、索引、原生 CRS 或分页稳定性。样本模式运行成功才算该样本通过。
