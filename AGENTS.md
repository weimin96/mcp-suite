# MCP Suite 工程约束

- 本仓库仅承载通用控制面、Runner、网关和平台 SDK；不得导入 MCP App 的业务源码或绑定其本机路径。
- 插件领域模型、Runtime、Viewer、Manifest、产品镜像和业务发布脚本属于独立的 MCP App 仓库。
- 跨仓库依赖通过版本化 SDK、Manifest 和网络合同；共享包保持唯一源码权威，不复制业务实现。
- 本仓库根目录是唯一 npm Workspace 与锁文件权威位置。适用验证通过后按 DevSpace 流程提交并合并本地 main；不擅自推送或部署。
- 保持 API Key、Space、签票、授权、资源和运行代际不变量。不得迁移或删除用户运行数据、覆盖其他工作树、回退鉴权。
- 使用 npm run build:all、test:all、typecheck:all；真实 Runner/Docker/浏览器验收复用 scripts 中对应的隔离夹具。
