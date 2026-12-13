# MCP Suite Admin
React + TypeScript + Tailwind CSS 4 + shadcn/ui，使用 Vite 构建。依赖统一由仓库根目录 npm workspace 管理。

- `components/ui`：shadcn 基础组件；`components/common.tsx`：跨页面共用的表单字段、面板、状态、确认弹窗、加载、错误、一次性凭据展示等组件。
- `hooks/use-resource.ts`：统一请求生命周期、取消过期读取、刷新、轮询和提交互斥。
- `lib/api.ts`：管理 API 请求与类型；管理令牌仅保存在内存中。
- `features`：领域页面；组件不得直接重复实现通用控件或绕过请求层。
- `features/legacy.tsx`：插件管理的临时迁移边界，仍由原控制器处理签名升级、运行态、配置快照、凭据及资源操作。后续迁移应保留并发保护和审批语义，替换后删除旧模块，不新增第二套业务控制器。

根目录执行 `npm run build:control-plane` 构建前后端；`npm run dev:control-plane` 构建管理端后启动服务；`npm run test:admin:browser` 执行隔离浏览器回归（需要 agent-browser）。前端产物位于 `public/react-admin`，由现有 control-plane 同源提供，不新增独立运行服务。
