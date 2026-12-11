# Work / Version 与匿名分享

## Work 身份

Modra 不再需要额外的作品表：`workId` 就是项目 ID（UUID），`revision` 就是已经提交的项目版本。两者组成稳定的 Work/Version 身份，和聊天会话、MCP 连接或浏览器登录状态无关。新的 AI 会话可以通过 MCP 重新发现并继续作品：

- `work_list`：列出当前资源空间的全部作品，返回 `workId`、`product:"modra"`、`spaceId`、`title`、`headRevision`、`createdAt`、`updatedAt`。
- `work_get`：按 `workId` 读取作品元数据、当前版本描述、项目结构和版本摘要。
- `work_open`：按 `workId` + `revision` 打开固定的已提交版本；返回同一 Work 合同、`snapshotRef`、`snapshotDigest` 和项目快照内容。它不会恢复或修改项目。

`project_list` / `project_get` / `project_history` 等原有工具保持不变；Work 工具只是在其上增加显式的长期身份与版本语义。`snapshotRef` 的格式为 `modra/projects/<workId>/versions/<revision>`，摘要为该 revision 项目 JSON 的 SHA-256。

## 分享快照

创建分享时，Modra 在项目数据目录旁复制固定 revision，而不是让观看者读取可变化的项目头：

```text
data/share-snapshots/<workId>/<revision>/project.json
data/share-snapshots/<workId>/<revision>/v2.json        # 存在时
data/share-snapshots/<workId>/<revision>/meta.json
```

资源空间项目使用相同结构：`data/spaces/<spaceId>/share-snapshots/<workId>/<revision>/`。

- `project.json` 是该 revision 的项目副本；`v2.json` 在 v2 主格式下保存原生实例分支，或在已生成 v2 迁移旁路时保存迁移 envelope。
- `meta.json` 最后写入，保存 `projectFormat`、`createdAt` 和覆盖 `project.json` + `v2.json` 的 SHA-256 `digest`。已经存在的快照只校验并复用，不会覆盖；损坏或摘要不一致会明确失败。
- 快照位于项目目录之外，项目后续提交新版本或删除项目都不会删除或改变已创建的分享快照。

## 分享创建

仅托管模式（配置 `MCP_CONTROL_URL` + `MCP_CONTROL_ADAPTER_TOKEN`，资源空间为控制面 UUID）支持创建分享；独立本地模式的 `default` 空间没有控制面分享记录，会返回明确错误。

- HTTP：`POST /api/projects/<projectId>/share`，认证和普通项目 API 一致。Body 可包含 `revision`（默认当前版本）、`title`、`expiresAt`。
- MCP：`work_share_create`，参数 `workId`（等于项目 ID）、可选 `revision`、`title`、`expiresAt`。
- 两个入口都会先创建不可变快照，再调用 `@mcp-suite/control-client` 的 `createShareLink`，提交 work 元数据、`snapshotRef`、`snapshotDigest`、标题和 `["view","interact"]` 能力。明文 token 只在创建响应中返回一次，Modra 不记录 token。
- `publicBase` 优先使用配置的 `MODRA_PUBLIC_ORIGIN`（或请求携带的同源/localhost Origin）；否则由当前请求的安全 Host 构成。控制面最终生成 `.../share#<token>`。

## 匿名只读 Viewer

公开页面为 `GET /share#<token>`。token 只放在 URL fragment，不会随页面请求发送到服务器；页面读取 fragment 后调用：

- `POST /api/share/session`：Modra 用控制面 `introspectShareLink` 校验 token，只接受 `active` 状态，并设置短期 HttpOnly 的分享会话 Cookie。已撤销或过期链接分别返回 410。
- `GET /api/share/snapshot`：返回固定 revision 的项目快照；会话不能换成其他作品或版本。
- `GET /api/share/mesh`、`GET /api/share/mesh.bin`：从固定快照生成同一 revision 的网格（JSON / MSH1 二进制）。

这些 `/api/share/*` 路径在托管与独立鉴权中间件中都被排除，匿名可访问；其他 `/api/projects`、`/mcp` 和管理接口仍然要求原有认证。Viewer 只渲染模型并允许本地轨道旋转/缩放，不包含任何编辑、保存、导出或 MCP 入口。

分享会话有效期最长 5 分钟，且不超过分享链接的过期时间；页面重新加载会用 fragment 中的 token 重新建立会话。已撤销链接在被撤销前刚建立的旧会话在 TTL 内仍可读取其固定快照，重新建立会话或刷新页面后立即被拒绝。

## 支持范围与限制

- v1 项目 revision：支持完整项目视图和网格。
- v2 主格式 revision：使用该 revision 投影后的项目对象和网格展示；原生实例层级、几何共享诊断、B-rep 分析和原生导出不在匿名 Viewer 中暴露。
- 已生成 v2 迁移旁路（sidecar）的 v1 revision 会一并复制 sidecar，但 Viewer 仍以 v1 项目视图展示。
- 分享能力固定为 `view` + `interact`；不支持公开下载、嵌入或编辑。
- 分享快照和作品一样是单节点文件存储；多实例并发写、跨机共享和自动清理孤加快照尚未实现。
- 撤销、过期、标题修改和查看计数由控制面管理；Modra 不缓存授权结果。
