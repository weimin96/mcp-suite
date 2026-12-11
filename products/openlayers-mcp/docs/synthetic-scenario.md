# 在合成街区试用 OpenLayers MCP

想看「地图上的一次审核会不会改动源数据」？这个小地图上有两个区、一条跨区道路、四个需求点和两个服务点。先算西区需求，再把一个点从 1 改为 11：本地统计应从 3 变成 13，只读图源应仍是 1。坐标放在海上，地名、几何与数值均为虚构，不是业务样本。

## 打开地图

从 **mcp-suite 仓库根目录**运行，使用 Node 24 和当前锁文件安装好的 workspace 依赖。第一次或改过源码时先构建，以后可以直接执行第二条：

```sh
OPENLAYERS_RUNTIME_ORIGIN= npm run build:openlayers
node products/openlayers-mcp/scripts/demo-synthetic-scenario.mjs
```

1. 在浏览器打开终端打印的 **Viewer** 链接。构建命令中的空变量让 Viewer 连接自身来源，而不是已有配置指定的其他 Runtime。看到「样本已就绪」后，左侧依次有 **模拟分区（2）、跨区连线（1）、模拟需求点（4）、模拟服务点（2）**；地图状态中心应为 **−31°, 12°**。没有外部底图是预期行为。刷新页面会恢复当前编辑，不会再导入一遍。
2. 点「模拟需求点」行的 **属性**，核对 `demand` 分别为 1、2、3、4；表格按要素 ID 排，不按需求大小排。开关图层可分辨相互重叠的点和区。要从文件另试一次，用 **导入本地文件** 选择[场景目录](../test-fixtures/synthetic-scenario/)的任一 `.geojson`（不是 manifest）。手动导入会生成新图层 ID，不覆盖演示层；用 `list_layers` 查新 ID。
3. 可将终端打印的 **MCP** URL 交给同一台电脑上的 MCP 客户端；保留 `?sessionId=synthetic`。依赖 Viewer 的操作请保持页面打开，不要另外打开第二个同会话 Viewer。如需重定位，调用 `set_view`，参数为 `{"longitude":-31,"latitude":12,"zoom":13}`。

每次启动使用新建的私有临时目录、独立 SQLite 与两个随机的 **127.0.0.1** 端口；不占用 9110/5180，不读取既有会话、Runtime 的项目 `.env` 或业务图源目录。无须 Cesium、Modra、控制面、Docker、云服务或密钥。演示页面禁止加载外部瓦片，只向本机此次演示取数。若另一程序抢先占用分配的端口，重新运行即可，不要停别人的服务。**Ctrl+C 会停止本次演示并删除临时库**；想保留结果，请先做下文的备份。

## 看清 WFS 与本地副本的区别

演示起初加载的是四份完整的本地 GeoJSON。单独添加只读对照层：点击图层树标题处的「添加图层」，在弹窗的「来源」中选择「已配置图源」，选中「模拟需求点（只读 WFS）」后点击「添加图层」；也可不用点界面，直接调用 `add_business_layer({"sourceId":"residents-live","id":"residents-live"})` 指定稳定图层 ID。**两种方式选一种即可**；若通过界面添加，以下 WFS 调用的 `layerId` 要换为 `list_layers` 返回的实际 ID。

- `query_viewport_features({"layerId":"residents-live","fields":["sourceId","demand"],"limit":10})`：当前场景视口应看到 4 点；换了视口，数量可能不同。它是模拟的 WFS 2.0 GetFeature 服务，不是真实 GeoServer。这里不能编辑、对全库统计或把当前可见记录当作全量数据。
- `get_feature({"layerId":"residents-live","featureId":7})` 对应需求 1；传字符串 `"7"` 对应需求 2，是两个不同点。本地文件刻意把后者的 ID 映射为 `"R-7"`，保留 `properties.sourceId:"7"`；数字 7 保持原样。本地 OpenLayers 导入器会显式拒绝字符串表示相同的 ID，不会静默丢行。[manifest](../test-fixtures/synthetic-scenario/manifest.json) 记录了这个可逆映射。
- 统计和审核选 `residents`，不要选 `residents-live`。前者是随仓库提供、范围和条数已知的**完整独立副本**，不是对当前 WFS 视口的隐式导出。更改它不向服务回写。

## 算一次，再改一个点

在第二个**仓库根目录**终端粘贴启动器打印的 `export MAP_ORIGIN=... MAP_DB=...` 整行。以下调用经过演示 Runtime 的 HTTP MCP，不需要手写 JSON-RPC：

```sh
node --input-type=module <<'JS'
import {callSyntheticTool} from './products/openlayers-mcp/scripts/synthetic-tools.mjs'
const call = async (name, args = {}) => {
  const r = await callSyntheticTool(process.env.MAP_ORIGIN, name, args)
  if (r.isError) throw Error(r.content[0].text)
  return r.structuredContent
}
const {revision} = await call('get_runtime_status')
const recipe = {schemaVersion:1, name:'合成需求分区', steps:[
  {id:'zones', op:'zonal_summary', zones:{layer:'districts'}, source:{layer:'residents'}, field:'demand'}
]}
const preview = await call('preview_analysis_workflow', {expectedMapRevision:revision, recipe})
console.table(preview.result.features.map(f => ({区:f.id, 点数:f.properties.count, 需求:f.properties.numeric.sum})))
JS
```

初始应为西区 **2 点 / 3**、东区 **2 点 / 7**。另两个可核对的空间关系：两区都与 `connector` 道路相交；最近服务点按直线大圆距离判定，西区的 `7` 和 `"R-7"` 均匹配 `service-west`，东区的 `8` 和 `9` 均匹配 `service-east`。预览不会新建地图图层或保存运行结果；要保存配方与运行收据，见[分析工作流](analysis-workflows.md)。

在 Viewer 顶部打开 **编辑审核 → 新草稿**，标题可填「合成需求复核」，图层 ID 填 `residents`，修改项填：

```json
[{"op":"patch","featureId":7,"set":{"demand":11}}]
```

保存草稿后先看该要素修改前后的值，再 **提交审核 → 批准并应用**。重新运行上面的统计：**西区 2 点 / 13，东区 2 点 / 7**。看属性表确认改在数字 7 上；WFS 的数字 7 仍是 1。这是本地会话所有者复核，不是双人审批。地图还停留在批准版本时可以 **回滚本次变更**；若已有后续地图修改，审核回滚会拒绝覆盖它，详见[编辑审核](edit-review.md)。

## 退出前备份或自动复验

在上面的第二个终端、演示还运行时执行：

```sh
BACKUPS="$(mktemp -d "${TMPDIR:-/tmp}/ol-demo-backups.XXXXXXXX")"
BACKUPS="$(cd "$BACKUPS" && pwd -P)"
node scripts/openlayers-snapshot.mjs "$MAP_DB" "$BACKUPS/approved.sqlite"
node scripts/openlayers-snapshot.mjs "$BACKUPS/approved.sqlite" "$BACKUPS/restored.sqlite"
printf '独立恢复副本：%s\n' "$BACKUPS/restored.sqlite"
```

两个目标都必须是**尚不存在的绝对路径**。第一次取得包含已提交 WAL 数据的一致快照，第二次从该快照恢复到另一文件，不覆盖原库。复制整库包含图层、审核与已保存的分析结果；不包含 WFS 远端数据。恢复演练通过后可在第一终端按 Ctrl+C。备份目录不在启动器的清理范围，但系统未来可能清理临时目录；要长期留存，请移至你自己的私有备份目录。不要用普通文件复制代替正在运行的 SQLite 备份。

只想自动验证，不必保持本演示运行。从仓库根目录执行（第二条需要已安装的 Chromium 与 `agent-browser`，以及前面的 OpenLayers 构建）：

```sh
node --test products/openlayers-mcp/test-fixtures/synthetic-scenario/scenario-check.mjs
node products/openlayers-mcp/scripts/smoke-synthetic-scenario.mjs
```

第一条核对假数据的控制值与协议；第二条在自己的临时环境走真实 Viewer、HTTP MCP、只读 WFS、完整本地副本、空间分析和审核，再开启**恢复库**核对结果。它不会启动可长期访问的演示，也不能替代真实业务图源的兼容性验收。
