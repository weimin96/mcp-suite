# 分开管理 OpenLayers 与 Cesium 的默认图层

**只要 OpenLayers，就只运行 OpenLayers。** 默认图层有两种来源：独立模式读本产品的配置文件；需要网页管理时，另运行一个 SQLite 控制面。控制面按产品发布，两张地图不共享草稿、发布版本或图层状态。Modra 不参与。

| 使用场景 | 需要运行 | 配置来源 |
| --- | --- | --- |
| OpenLayers 单机 / 内网 | OpenLayers Runtime（可同时托管 Viewer） | `OPENLAYERS_DEFAULT_LAYERS_PATH` |
| 只管理 OpenLayers | OpenLayers + Control Plane | 管理页仅启用 OpenLayers |
| 两个地图产品分别管理 | 两个产品分别连接 Control Plane | 各自的树、服务凭据、发布记录 |
| Cesium 独立 | Cesium Runtime 和其 Viewer | `CESIUM_DEFAULT_LAYER_TREE_FILE` |

## 单独配置 OpenLayers

把下面的 JSON 保存为 UTF-8 文件，例如 `/data/maps/openlayers.defaults.json`。把示例地址换成浏览器能访问且有权使用的真实瓦片服务。相对地址必须以单个 `/` 开头，并且需要在对应站点自己提供该路径的瓦片服务；把 JSON 放进服务器并不会产生瓦片。

```json
{
  "schemaVersion": 1,
  "product": "openlayers",
  "nodes": [
    {
      "kind": "group", "id": "planning", "name": "规划参考",
      "children": [
        {
          "kind": "layer", "id": "parcels", "name": "地块",
          "visible": true, "opacity": 0.8,
          "source": { "kind": "xyz", "url": "https://tiles.example.org/parcels/{z}/{x}/{y}.png", "maxZoom": 18 }
        }
      ]
    }
  ]
}
```

从仓库根目录构建并本机运行，只需 OpenLayers 的构建入口。下面命令不会启动 Cesium、Modra 或控制面。独立模式不要配置 `MCP_CONTROL_URL` 或 `MCP_CONTROL_ADAPTER_TOKEN`；如果产品目录有 `.env`，同样要检查。

```sh
npm run build:openlayers
NODE_ENV=production OPENLAYERS_HOST=127.0.0.1 OPENLAYERS_RUNTIME_PORT=9110 \
  OPENLAYERS_DEFAULT_LAYERS_PATH=/data/maps/openlayers.defaults.json \
  node products/openlayers-mcp/apps/runtime/dist/cli.js
```

打开本机 `http://127.0.0.1:9110/`。配置文件由 Runtime 读取，不需要放入 Viewer 的静态目录。未设置本地路径就没有默认树；已有 `business-layers.json` 仍是可供用户**自行添加**的来源，不是自动下发的图层树。需要保留个人会话时按 [OpenLayers 文档](../products/openlayers-mcp/README.md) 设置 `OPENLAYERS_STATE_PATH`，不要指向控制面的数据库。

Cesium 独立使用同样的 JSON 结构，将 `product` 改为 `cesium`，用 `CESIUM_DEFAULT_LAYER_TREE_FILE` 指定它自己的路径。两个产品可以使用相同节点 ID，这不代表它们是同一份图层。

## 切换到网页管理

1. 控制面设置 `MCP_CONTROL_SQLITE_PATH`（绝对路径）、`MCP_CONTROL_ADMIN_TOKEN` 和 `MCP_CONTROL_OPENLAYERS_TOKEN`。只部署 OpenLayers 就**不设置** `MCP_CONTROL_CESIUM_TOKEN`。服务凭据和管理员凭据必须独立，至少 24 字符。部署不同主机时使用内网和受保护的传输方式。
2. OpenLayers Runtime 设置 `MCP_CONTROL_URL` 指向控制面，`MCP_CONTROL_ADAPTER_TOKEN` 等于上面的 OpenLayers 专属凭据；同时配置独立的 `OPENLAYERS_AUTH_TOKEN`。用控制面颁发、授权了 OpenLayers 的平台 API Key 打开 MCP 地图会话。不要把平台 Key、服务凭据或管理员凭据放进 Viewer URL。仅访问无签票的裸 Viewer 不是验证托管发布的办法。
3. 管理员进入控制面的 `/admin/default-layers`，选产品、添加分组和图层，填入来源、初始可见性和不透明度。**保存草稿不会更新地图**；点「发布草稿」才下发。可调整同级顺序及所属分组。并发修改遇到版本冲突时重新加载，不应强行覆盖他人的修改。
4. 新的 Viewer 连接会读取已发布版本。已在线的官方 Viewer 会定期刷新（约 15 秒）；可以手动刷新。回滚会把指定历史内容发布成**新版本**，保留当前草稿，不会改变另一产品。要删除全部默认图层，需要发布空树，而不是删除本地文件。
5. 要再接入 Cesium，仅额外设置其专属 `MCP_CONTROL_CESIUM_TOKEN` 并配置 Cesium Runtime 的 `MCP_CONTROL_URL`、`MCP_CONTROL_ADAPTER_TOKEN`、`CESIUM_AUTH_TOKEN`。**已有认证模式的 Runtime 不回退读本地图层文件**。未发布、未授权和控制面暂不可达是三个不同状态：临时网络异常可能继续使用该产品上一次成功读取的已发布版本；这不是放宽认证，也不会切换成本地目录。

## 图源和覆盖范围

- 两端支持 XYZ（`{z}/{x}/{y}`）和 TMS（用 `{-y}` 代替 `{y}`）。OpenLayers 另支持 WMS 1.1.1/1.3.0 和 WMTS；矩阵集、层级长度及坐标系须适配当前产品支持的配置，不会从 GetCapabilities 自动推断。Cesium 此功能不接受 WMS、WMTS、3D Tiles 或任意脚本。
- ID 在同一个产品的树内唯一。重命名或移动请保留 ID，让用户在当前 Viewer 里手动关闭的图层仍然关闭。删除后再新增，不保证恢复旧偏好。这不是跨设备的用户偏好同步功能。
- 默认层和用户通过 MCP 创建的标记、要素、图层分开；回滚默认目录不等于回滚用户场景。OpenLayers 可在 Viewer 单独改默认层的不透明度；Cesium 支持逐层开关，使用管理员设置的不透明度。
- 每个产品目前一份已发布默认树，不是按 Space/用户授权的专题目录。成员能够查看这棵树内的来源地址；**绝不要填密钥、签名 URL、账号密码或不应对所有已授权用户可见的资源**。URL 不接受查询字符串。同源相对路径或允许跨域访问的 HTTP(S) 资源可用；受保护的数据请在自有服务端按用户授权，浏览器能够打开一个清单不代表它有权读取底层数据。
- SQLite 升级前的完整备份与回退、冻结和快照说明见[控制面发布与恢复](../apps/control-plane/DEFAULT-LAYERS.md)。Key 单独导出不是图层目录备份。

## 整库恢复到旧快照后必须轮转目录代次

控制面数据库带一个目录代次（catalog epoch）。Runtime 用「代次 + 单调 revision」判断已发布内容：同一代次内只接受不更小的 revision，防止把回退的旧发布当成新版本。正常发布和回滚总是产生更高的 revision，不需要轮转。**只有把控制面整库恢复到较早快照时**，恢复出的 revision 会小于运行中 Runtime 已缓存的值，而代次仍是旧的，Runtime 会一直以「已发布版本回退」拒绝这份内容，直到进程重启。此时必须由管理员轮转一次代次，声明旧代次不再权威。

1. 停止所有写入者，按[在线备份与恢复](independent-delivery.md)把较早快照恢复到新的私有路径，再让控制面指向该副本启动；不要与旧实例同时写同一个库。
2. 如果快照取自冻结状态，轮转属于管理写入，会与其他管理操作一样返回 409。确认已无其他写入入口后，先执行 `node apps/control-plane/dist/export.js --resume-writes`。
3. 用管理员凭据调用轮转入口：

```sh
curl -fsS -X POST \
  -H "Authorization: Bearer $MCP_CONTROL_ADMIN_TOKEN" \
  http://127.0.0.1:9120/api/admin/default-layers/epoch/rotate
# {"epoch":"<新的 32 位小写十六进制>","previousEpoch":"<被替换的代次>","rotatedAt":"<ISO 时间>"}
```

该路由只接受管理员凭据，产品服务凭据、Runtime 凭据和平台 Key 都不能调用。轮转后 `GET /api/admin/default-layers/:product` 的 `catalogEpoch` 和 Runtime 只读端点的响应头 `X-MCP-Catalog-Epoch` 立即返回新代次。

4. Runtime 在下一次刷新（约 15 秒）后读到新代次，接受恢复库中的任意 revision 并替换缓存，不需要重启。之后在同一代次内仍然只接受不更小的 revision；再次整库恢复需要再次轮转。
5. 从 v3 或更早的备份恢复时，启动过程会升级到 v4 并新建代次表、生成新的随机代次，运行中的 Runtime 会把它视为权威重置。可以再显式轮转一次，留下明确的运维记录；两种方式都不需要重启 Runtime。
6. 不要把轮转当作发布或回滚手段，也不要为绕过草稿版本冲突而轮转：它会让恢复库中的任意 revision 暂时成为权威内容。Runtime 只读端点在无已发布版本时返回 204 并同样带 `X-MCP-Catalog-Epoch`；404（产品未配置）和 401/403（凭据判定）不带该头。

## 本地验收

需仓库支持的 Node.js（22.18+）与本机 Chrome/Chromium。测试创建临时目录、临时 SQLite、随机 loopback 端口及独立浏览器配置；请在没有产品 `.env` 的干净工作树执行。浏览器阻断非本机流量，测试内的瓦片和 Cesium 演示资源均来自本机。若系统找不到 Chrome，请设置 `CHROME_PATH` 为可执行文件。

```sh
# 不要求构建或启动 Cesium / Control Plane
npm run build:openlayers
node scripts/smoke-default-layer-trees.mjs # Run in MCP App --openlayers-only

# 验证两个产品分别发布、管理界面、权限、回滚和重启
npm run build:control-plane
npm run build:cesium
node scripts/smoke-default-layer-trees.mjs # Run in MCP App
```

单产品阶段检查实际 XYZ / WMS / WMTS 请求和 OpenLayers 画布像素。双产品阶段使用真实控制台、真实 MCP 资源签发的 Viewer 和独立发布内容；检查发布、刷新、切换、用户可见性和个人标记、产品间隔离及 SQLite 重启。它是本地功能验收，不代表已经构建 Docker 镜像、部署或完成线上验收。
