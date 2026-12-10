# 单产品构建与 SQLite 恢复演练

## 选一个产品，而不是先启动整套服务

在仓库根目录执行，适用 Node 24、npm 11。依赖必须已在本机 npm 缓存中；Modra 另需 Rust 和已缓存的 Cargo 包，Viewer 验收需要 Chromium 和 agent-browser。在全新离线机器上应先按锁文件准备这些先决条件，脚本不会联网补齐。

```sh
node scripts/verify-independent-products.mjs openlayers
# 其余目标：control-plane、cesium、modra，或用 all 顺序验收四个目标
```

每个目标在新的临时目录中仅复制 Git 跟踪的目标产品与公共源码、原始根 manifest 和唯一锁文件；不复制其他产品、既有 node_modules、dist、服务配置或业务数据。新增文件必须先纳入 Git 索引。运行离线 npm ci、独立产品构建和类型检查，随后执行真实入口验证：

| 目标 | 验证内容 |
| --- | --- |
| OpenLayers | 无控制面、Cesium、Modra 源码/进程；独立 SQLite 恢复及 HTTP MCP，Chromium 中 WFS 分页、截断、会话隔离和重新取数。 |
| Control Plane | 以 Dockerfile 构建阶段的实际 COPY 源文件为输入；HTTP 管理鉴权、授权范围、不同产品默认树、Key/Space 持久化，以及 v1/v2 管理库备份恢复。 |
| Cesium | 独立构建 contracts、bridge、Runtime；本地重启后场景版本、分叉、保留资源和重复请求结果不变。 |
| Modra | 独立构建 Rust 内核与应用；本地 Chromium 验证 v1/v2 版本比较与模型下载。 |

通过这个矩阵不等于做过 Docker 镜像构建、Jenkins、跨版本在线滚动升级或业务服务兼容性认证。开发依赖遵循同一锁文件；这里验证的是业务源码、产物与运行态不需要绑定发布，并非断言安装缓存里没有其他地图 SDK。需要跨服务授权、撤销、心跳、默认树独立发布与回滚证明时，另在完整的干净工作树运行既有的 [控制面验收](independent-control.md) 和 [默认树验收](default-layer-trees.md)。所有这些测试都使用临时数据。

## 在线备份，恢复到新路径

控制面与 OpenLayers 运行数据是不同的 SQLite 格式，不能互换。以下命令只操作明确指定的一个文件，源路径与目标路径必须是绝对路径。目标文件、同名 SQLite 辅助文件均不应存在；目录应已创建、仅可信用户可写、位于支持硬链接的本地文件系统。不复制运行中的主文件，也不手工拼接 WAL。

```sh
# OpenLayers：宿主机仓库根目录，或独立镜像内 /suite
node scripts/openlayers-snapshot.mjs /private/data/openlayers.sqlite /private/backups/ol-point-in-time.sqlite
node scripts/openlayers-snapshot.mjs /private/backups/ol-point-in-time.sqlite /private/recovery/ol-verified.sqlite

# 控制面：已构建仓库；独立镜像中的入口是 /suite/apps/control-plane/dist/snapshot.js
node apps/control-plane/dist/snapshot.js /private/data/control.sqlite /private/backups/control-point-in-time.sqlite
node apps/control-plane/dist/snapshot.js /private/backups/control-point-in-time.sqlite /private/recovery/control-verified.sqlite
```

这两次备份不是跨库事务。需要同一业务切换点时先冻结管理写入并停用所有产品编辑入口；若有新授权、禁用或撤销操作，不能直接用历史控制库恢复对外服务，否则可能复活已禁用的 Key。按[控制面切换说明](independent-control.md)核对最新授权、Space ID、授权范围和冻结状态；保留现行库，不要直接覆盖。整库恢复到较早快照后还要轮转控制面的目录代次，否则运行中的 Runtime 会继续拒绝恢复出的发布版本，步骤见[默认图层树](default-layer-trees.md#整库恢复到旧快照后必须轮转目录代次)。OpenLayers 切换前停止旧写入端，配置新的 `OPENLAYERS_STATE_PATH`；撤销切换时同样禁止新旧库同时写。独立默认图层文件、业务图源目录、凭据和外部 WFS 数据不在 OpenLayers 会话库里，需要分别管理。

OpenLayers 工具采用 SQLite 在线备份 API，先验证私有来源、应用标识、支持的格式和表结构，再检查快照完整性与外键，以不覆盖方式发布独立文件。它复制整库，包括已有会话、可撤销/重做历史、幂等提交记录和同库扩展数据，而不是导出当前画面。复验命令：

```sh
npm run build:openlayers
node --import tsx scripts/verify-sqlite-recovery.mjs
```
