# 插件管理

平台根据 Plugin Manifest 注册独立插件，支持 MCP 和应用能力，支持独立启动、停用、
配置、授权、升级和回滚。原生插件使用签名发布包交付，不在本仓库预置特定产品清单。

开发者通过 packages/plugin-sdk 的 Manifest、身份、离线打包及调用接口接入。
管理员从插件发布方取得可信签名包，配置可信公钥，上传、审核 Manifest、配置资源及
密钥，再启用插件。使用独立 Space 与插件授权管理数据访问。

详细托管、升级和隔离约束见 plugin-platform-hardening.md、plugin-platform-p1.md
及 plugin-platform-p2.md。独立仓库的发布边界见 plugin-platform-native-projects.md。
