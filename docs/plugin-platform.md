# 插件平台协议 v1：注册中心

现有三产品控制面授权保持原合同。新插件 ID 为独立命名空间，登记不产生 API Key 授权或公开路由，不执行远程调用或镜像拉取。

## Manifest

```json
{
  "schemaVersion": 1,
  "id": "external.dbhub",
  "name": "DBHub",
  "version": "1.0.0",
  "capabilities": ["mcp"],
  "runtime": {"kind": "remote", "url": "http://dbhub:8080/mcp"},
  "config": [{"key": "databasePassword", "type": "secret", "required": true}],
  "resources": {"cpuMillis": 500, "memoryMiB": 256}
}
```

容器型运行描述为 `{"kind":"container","image":"registry.example.com/ppt:1.0.0"}`。能力可声明 `mcp`、`app` 或两者；配置字段当前仅声明 `string`、`number`、`boolean`、`secret`，不保存实际值或凭据。协议拒绝未知字段、带用户凭据或查询参数的 URL、非法版本和重复能力。配置完整 Schema、数据库/缓存/存储资源绑定及插件权限由后续版本补充。

## 管理 API

所有接口使用现有独立管理员 Bearer Token。

| 方法 | 路径 | 行为 |
|---|---|---|
| GET | `/api/admin/plugins` | 列出已登记插件 |
| POST | `/api/admin/plugins` | 注册 manifest，默认 disabled，重复 ID 返回 409 |
| GET | `/api/admin/plugins/:pluginId` | 读取详情 |
| PUT | `/api/admin/plugins/:pluginId/desired-state` | 设置 `{"desiredState":"enabled"}` 或 `disabled` |
| DELETE | `/api/admin/plugins/:pluginId` | 仅允许注销 disabled 的登记记录 |

实际状态始终为 `not_managed`，启用只是记录期望状态，不表示运行或 MCP 可访问。注册中心不允许直接配置凭据、删除业务数据或操作容器。

## 数据库迁移和恢复

现有 SQLite v1–v5 由控制面事务迁移至 v6，仅新增 `mcp_plugins` 表，沿用管理写入冻结机制。升级前使用现有控制面 `snapshot` 命令生成一致性备份。恢复旧版本时先停止新旧控制面，恢复迁移前备份至新文件并以旧版本启动；禁止直接降低 `user_version` 或并发写同一数据库。备份后产生的新写入不会出现在旧快照中。

## 后续迁移顺序

运行时状态协调与容器/远程接入 → 独立插件 API Key 授权及 MCP 路由 → Schema 驱动配置与密钥引用 → 数据库、缓存和文件资源 → 现有三产品迁移 → DBHub、PPT 插件接入 → 签名插件包、离线发布与商业 License。未实现的功能不标记为可用。
