# 保存和复跑空间分析工作流

OpenLayers 在开启本地 SQLite 会话后提供这些 MCP 工具。无需启动 Cesium，也不需要保持 Viewer 在线。使用已提交的**完整本地矢量图层**；WFS 视口、瓦片图层、URL 和其他会话不能作为数据输入。工作流只写自己的配方和结果记录，不覆盖地图图层，不改变地图的撤销历史。

## 从预览到保存

1. 用 `list_layers` 查看稳定图层 ID，用 `get_runtime_status` 获取地图 revision。
2. 调用 `preview_analysis_workflow({recipe,expectedMapRevision})`，实算最后一步的 WGS84 GeoJSON、输入摘要和每一步的要素数，不写库。
3. 调用 `save_analysis_workflow({workflowId:"access",expectedVersion:0,recipe})`。0 表示新建；更新时传当前配方版本，防止覆盖其他编辑。用 `list_analysis_workflows` 或 `get_analysis_workflow({workflowId,version?})` 读取。
4. 调用 `run_analysis_workflow({workflowId:"access",version:1,runId:"report-1",expectedMapRevision:12})`，用实际地图 revision 替换 12。请求重试传同一组参数和 runId，新的取样使用新 runId。可用 `get_analysis_run({runId:"report-1"})` 在以后读取原结果。

**读取旧结果和重新计算不是一回事。** 结果包含配方全文、配方版本、引擎版本、执行时的地图 revision、各输入图层 GeoJSON 的 SHA-256、单位、逐步计数和有界结果，不保存任意历史源图层。使用新 runId 且带 `requireSameInputsAsRun:"report-1"`，只有该会话中的历史记录、引擎、配方版本以及源数据摘要完全一致才会计算并保存新结果。源数据已经变更时不会暗中改用新数据作“复现”。只想用更新的数据重新评估时，不传该字段，并明确传当前地图 revision。失败不会产生部分结果或地图修改。

## 两个示例

按行政区统计居民点至最近服务站的距离，按站点 ID 分组：

```json
{"schemaVersion":1,"name":"最近服务站按行政区汇总","steps":[
  {"id":"access","op":"nearest","source":{"layer":"residents"},"target":{"layer":"hubs"}},
  {"id":"report","op":"zonal_summary","zones":{"layer":"districts"},"source":{"step":"access"},"field":"distanceMeters","groupBy":"targetId"}
]}
```

计算 5 km 服务范围、裁剪至区界，再选出相交观测点，只带出 activity 属性：

```json
{"schemaVersion":1,"name":"辖区内的五公里服务范围","steps":[
  {"id":"service","op":"buffer","source":{"layer":"hubs"},"featureId":7,"distanceMeters":5000},
  {"id":"cut","op":"clip","source":{"step":"service"},"featureId":7,"target":{"layer":"districts"},"targetFeatureId":"central"},
  {"id":"points","op":"spatial_join","source":{"layer":"observations"},"zones":{"step":"cut"},"sourceFields":["activity"]}
]}
```

## 几何和统计口径

- `spatial_join` 对每个相交配对返回一条源几何，附原始类型的 sourceId、zoneId；仅投影指定的 sourceFields、zoneFields，分别加 `source_`、`zone_` 前缀。区域必须是 Polygon/MultiPolygon；边界相交计入、洞内不计入，一个对象横跨多区就分别计入。空几何源不参与。
- `nearest` 以源点对目标点作最近邻。坐标为 WGS84 经纬度，使用地球平均半径 6,371,008.8 m 的大圆距离，不是路网行程或椭球测地线。两个输入都要求 Point；相同距离取数字 ID 优先，然后按数字大小或字符串顺序。支持 `maxDistanceMeters`；阈值外及无候选者不输出，不会拿经纬度差值充当米。
- `zonal_summary` 每个区输出一条原区几何，附计数、几何类型计数，以及可选的数值统计、分组。零匹配区域也保留。缺失/null 与非数值不算入均值；零值算入。是完整要素相交统计，不是栅格采样或面积加权统计。
- `buffer` 复用区域米制缓冲；`clip` 与 `overlay` 复用多边形面的相交、并集或有序差集。没有面积则不生成要素。对区域几何的极地、换日线和跨度限制与现有空间工具一致。缓冲/裁剪/叠置保留输入 featureId 以便下一步引用。
- 最多 8 步；输入每层最多 10,000 个要素，最多比较 100,000 个候选配对，并限制拓扑工作量。每步输出至多 2,000 条且序列化不超过约 240 KiB；超限报错，不返回静默截断的“全量”统计。支持 32 个工作流/会话，各保留最新 16 个定义版本；已存结果保留原始定义。每会话保存最多 64 个运行结果，到上限需显式 `delete_analysis_run({runId})`，不会自动淘汰结果。
