# 插件平台 P2：开发、交互与权限

## SDK 和 CLI

`@mcp-suite/plugin-sdk` 是独立 npm 包，包含 TypeScript 类型定义、MCP v2
服务端、HTTP 鉴权、资源环境变量读取、跨插件调用客户端，以及官方 MCP Apps 注册函数。
可使用 `npm pack -w @mcp-suite/plugin-sdk` 分发，不需共享控制面源码。

```sh
npm run plugin -- init /absolute/new-project example.echo js
npm run plugin -- validate /absolute/new-project
npm run plugin -- build /absolute/new-project
node scripts/plugin-package.mjs keygen /absolute/existing-key-directory
npm run plugin -- sign /absolute/new-project /absolute/plugin-signing-private.pem /absolute/echo.json
MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS='["<trusted-public-key-base64>"]' npm run plugin -- publish /absolute/echo.json /absolute/new-registry
npm run plugin -- install /absolute/echo.json http://127.0.0.1:9120
```

安装需从安全环境变量提供 `MCP_CONTROL_ADMIN_TOKEN`，服务端配置受信任签名公钥。
安装只登记版本，仍需配置独立 upstream 密钥及显式启用。build 生成镜像并将本地
仓库摘要写回 manifest；签名拒绝可变镜像标签。部署到其他主机前仍需由发布方将镜像
发布到可信镜像仓库或离线打包，确保客户机可用的架构与摘要一致。publish 生成静态
仓库目录，不自动向远程服务器上传。JS 本地开发使用 `npm run plugin -- dev <dir>`
（设置 upstream token）；Binary/WASM 经 build、sign、install、enable 在受控环境开发。

## 执行引擎与权限

Manifest V1 继续兼容已有容器和远程插件。新增容器 `runtime.engine` 可声明
`binary` 或 `wasm`，不增加任意宿主机执行入口。CLI 的 binary 模板编译 Go Linux
可执行文件，wasm 模板编译 WASI Preview 1 command module；其他语言可以按同样
stdin/stdout JSON ABI 提供程序。runner 校验固定入口、工具描述、最大并发 4、最大
输入/输出 256 KiB、最长单次执行 30 秒；超时杀死子进程组。WASM 由独立 Node WASI
进程启动，无预开放目录、宿主环境变量或套接字。Node WASI 不是独立安全边界，
所有引擎均依赖外部容器隔离、可信构建与受信任签名。runner 不支持任意宿主机路径、
WASI Preview 2 component model 或通用进程长期状态。

容器默认使用按实例归属独立创建的出站 bridge 网络，不与其他插件共用 Docker 默认 bridge；新模板默认声明
`permissions.network: "private"`。私有模式使用 Docker 28+ internal bridge 和
isolated IPv4 gateway，由无 Docker socket、无宿主机挂载、只读根文件系统的固定入站
TCP 代理发布随机回环端口。插件容器只连接自己的内部网络，不直接发布端口；
真实测试验证不能连接外部桥接网络中的测试服务。代理使用本地 `node:22-bookworm`，
可由管理员通过 `MCP_CONTROL_PRIVATE_PROXY_IMAGE` 配置可信本地镜像。
不是通用网络防火墙或完全无网络侧信道的隔离；私有模式暂不支持跨插件出站或数据库
资源绑定。需要这两种能力的插件使用 `outbound` 模式，仍保留资源实例隔离。出站网络不限制所有外部目的地，并非细粒度出口 ACL。
所有容器均使用只读根文件系统、丢弃 capabilities、禁止提权和进程限制；
可使用声明的持久数据卷及 CPU/内存配额；缺省为 1 CPU 和 512 MiB，上限 16 CPU 和 32 GiB，超限拒绝。运行控制器发现已有容器网络或配额与合同不一致时，将保留数据卷并重建容器。远程插件不能由控制面实施容器权限策略。

升级不得静默扩张 permissions 或替换 engine；此类变化需重新登记及授权。

## 跨插件授权

源插件 manifest 可声明 `permissions.calls: ["example.target"]`（最多 16 个）。
管理员在插件详情签发独立 `mcpcall_` 凭据，凭据只显示一次、持久化仅保存哈希。
SDK 通过目标的普通 `/mcp/<id>` 地址调用；不允许聚合地址或旧产品凭据替代。
授权绑定源和目标的 runtime owner，检查源插件启用及实际就绪状态、许可、目标能力与许可，
禁止循环依赖、重复有效授权、未声明权限、升级中的源/目标和注销后复用凭据。
当前为插件级 MCP 授权，不是单个 tool 级 ACL。需要将凭据显式写入源插件的 secret
配置；不自动注入管理员凭据，也不自动向外部运行时传送秘密。

## MCP Apps 与插件市场

使用 2026-01-26 MCP Apps 扩展标准的 `_meta.ui.resourceUri` 和
`text/html;profile=mcp-app`。独立 MCP 地址保留标准资源交互，聚合地址在工具发现时
分配会话内命名空间并重写 UI 资源 URI；resources/read 只允许会话发现过的 UI 资源，
读取时重新检查目标权限和运行实例。聚合接口不实现任意资源、订阅或客户端能力回调。

后台可输入已授权的普通插件访问密钥发现 UI 并预览。独立 opaque-origin iframe 中的
HTML 通过受限 JSON-RPC 消息桥接。父页面与子框架不共享管理员/上游凭据；
预览只允许已选 UI 工具，每次请求展示实际参数并由管理员在沙箱外批准或拒绝。
CSP 禁止任意 fetch、表单和外部资源，预览不提供模型对话、外部链接、文件系统、
权限提升或任意宿主 RPC。浏览器导航和业务数据仍需信任边界管理，CSP 不能代替
数据分类或绝对防止所有外传。预览每个动作使用独立短会话；有会话状态的复杂应用
应使用外部完整 MCP Apps host。

插件仓库将多个版本按插件分组，支持名称/ID/版本搜索、MCP/Web 类型筛选、未安装/
已安装/可更新筛选及版本选择。导入仍经受信任签名和固定摘要校验，不自动启用
或升级运行版本。

## 验收入口

```sh
npm run build:all
npm run test:all
npm run typecheck:all
MCP_SMOKE_PRIVATE_NETWORK=1 node scripts/smoke-plugin-container.mjs
node scripts/smoke-plugin-sdk-build.mjs
MCP_SMOKE_SDK_BROWSER=1 node scripts/smoke-plugin-sdk-build.mjs
```

真实 SDK smoke 创建三个独立临时工程，构建 JS/Binary/WASM 镜像，签名安装、启用、
通过 MCP 调用并停止，发布签名目录后只清理 fixture 拥有的容器、网络、数据卷和镜像。
