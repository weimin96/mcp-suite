# Work、版本与匿名分享

## 范围

每个产品可以把自己的成果保存为不可变 Work 版本，并由控制面登记一个匿名只读分享链接：

- **Work**：稳定的作品 ID，不是聊天或 Viewer session ID。
- **Version**：冻结的地图/场景/项目快照，旧版本只读。
- **Share**：固定到 `workId + revision` 的链接，默认永久有效，直到管理员撤销或到期。

分享链接只允许查看和本地视图交互，不携带 MCP、API Key 或普通 Viewer ticket。

## 产品入口

- Modra：`work_list`、`work_get`、`work_open`、`work_share_create`；项目 ID 即 Work ID，版本即项目 revision。
- Cesium：`work_list`、`work_get`、`work_save`、`work_open`、`work_share`。
- OpenLayers：`work_list`、`work_get`、`work_save`、`work_open`，Viewer 的“作品与分享”面板负责创建链接。

匿名分享页：

```text
<product-origin>/share#<token>
```

产品 Runtime 通过控制面 introspect token 后读取本地不可变快照；`/mcp`、`/api/relay`、普通 Viewer session 和写接口不暴露给分享凭证。

## 控制面

管理入口：`/admin/shares`。

- `GET /api/admin/shares`
- `GET /api/admin/shares/:id`
- `PATCH /api/admin/shares/:id`
- `POST /api/admin/shares/:id/revoke`
- `POST /api/admin/shares/:id/restore`
- `POST /api/admin/shares/:id/rotate`

产品适配器通过以下接口登记和解析链接：

- `POST /api/control/v1/shares`
- `POST /api/control/v1/shares/introspect`

明文 token 只在创建或轮换响应中返回一次；控制面只保存 SHA-256 哈希。丢失 token 时需要轮换，不能从列表恢复。

## 配置

控制面：

- `MCP_SHARE_PUBLIC_ORIGIN`：分享链接的公开 origin，例如 `https://share.example.com`。也可以由产品创建请求提供合法的 `publicBase`。

Modra：

- `MODRA_PUBLIC_ORIGIN`：公开分享 origin，未设置时使用请求的同源地址。
- `MODRA_SHARE_SESSION_SECRET`：分享会话 Cookie 的独立签名密钥；未设置时进程启动生成临时密钥。

Cesium：

- `CESIUM_STATE_DIR`：Work 与版本快照的持久化目录；未设置时 Work 工具明确不可用。
- `CESIUM_MCP_PUBLIC_ORIGIN`：分享链接 origin。
- `CESIUM_WORK_SPACE_ID`：独立部署时 Work 的 Space ID；托管模式从 Viewer grant 获取。

OpenLayers：

- `OPENLAYERS_STATE_PATH`：Work、版本和分享快照所在 SQLite 文件；未设置时 Work 工具不可用。
- `OPENLAYERS_SHARE_PUBLIC_ORIGIN` 或 `MCP_SHARE_PUBLIC_ORIGIN`：分享链接 origin；未设置时使用 Viewer origin。
- `OPENLAYERS_SPACE_ID`：独立部署时的 Work Space ID。

## 安全与持久性

- 分享快照独立于原 session 和项目 head；原作品继续编辑不会改变已分享版本。
- Cesium Work 快照会复制引用资产，不受普通 session 24 小时 TTL 或 90 天检查点窗口清理。
- 撤销或到期只使链接失效，不会静默改为展示最新版本。
- 外部瓦片、WFS/WMS 和外部模型 URL 不保证永久可用；分享页会将不支持或外部依赖标为限制。
- 分享权限默认 `view + interact`。匿名编辑不在本阶段范围；需要修改时使用产品侧 Work 副本或后续访客沙箱能力。
