# 默认图层树：发布与恢复

控制面不是单独运行地图的前提。采用托管模式时，只为实际使用的产品配置自己的 `MCP_CONTROL_OPENLAYERS_TOKEN` 或 `MCP_CONTROL_CESIUM_TOKEN`，不要共享凭据。管理端以 `MCP_CONTROL_ADMIN_TOKEN` 登录 `/admin/default-layers`。只在可信本机/内网或带 TLS 的代理后使用管理页。

- 编辑一个产品的草稿，添加分组和图层；同级上下移动，或改变所属分组。保存不下发。发布切换到一个新的、只属于该产品的版本。回滚会将历史内容发布为新版本，不丢弃已保存的草稿。多名编辑同时写入时，过期的草稿版本会被拒绝。
- 默认图源是对该产品全部已授权地图端可见的**公共资源**。不得在地址路径、名称或模板中填写秘密；带查询串、用户密码或令牌参数的来源不支持。不要以此发布仅限一个 Space 的数据。
- OL 支持 XYZ/TMS、WMS、WMTS；Cesium 暂只支持 XYZ/TMS。只读端口 `GET /api/control/v1/default-layers/:product` 接受相应 Runtime 服务凭据；无已发布版本返回 204，否则返回 `{revision,tree}`；两者都带目录代次响应头 `X-MCP-Catalog-Epoch`（404 未配置产品和 401/403 凭据判定不带）。控制面不访问用户填写的源地址。编辑器列出的版本供管理员恢复，不对 Viewer 开放。
- SQLite schema v1 → v2 只新增两张表，v2 → v3 新增 Space，v3 → v4 只新增目录代次表，都不重写旧 Key、授权或心跳。已有导入、导出命令仍然**只迁移 Key**，不是图层配置、目录代次或发布历史的备份。

**整库恢复到较早快照后必须轮转一次目录代次**，否则运行中的 Runtime 会继续以「已发布版本回退」拒绝恢复出的 revision，直到进程重启。管理员入口为 `POST /api/admin/default-layers/epoch/rotate`，只接受 `MCP_CONTROL_ADMIN_TOKEN`，返回 `{epoch,previousEpoch,rotatedAt}`；冻结状态下返回 409。完整步骤见 [默认图层树文档](../../docs/default-layer-trees.md)。

**升级前备份，恢复到新文件**（先构建控制面，使用受限目录中的绝对路径；不要覆盖正在使用的数据库）：

```sh
node apps/control-plane/dist/snapshot.js /private-data/control.sqlite /private-backups/before-v2.sqlite
# 恢复：连接到同一持久卷的新位置；不存在的目标路径才会写入。
node apps/control-plane/dist/snapshot.js /private-backups/before-v2.sqlite /private-data/control-restored.sqlite
```

快照从 SQLite 的在线备份接口读取一致视图，包含 Key、Space、授权、冻结状态、目录代次和（如存在）全部图层草稿和发布历史。恢复时先停止所有写入者，再将 `MCP_CONTROL_SQLITE_PATH` 指向验证过的新副本并启动相匹配版本。旧程序不能打开更高的 schema 版本；要退回旧二进制必须还原对应的升级前快照，并处理备份后新增的数据。测试时勿使用真实数据库。
