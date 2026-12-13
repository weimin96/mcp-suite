# MCP Suite Admin
React + TypeScript + Tailwind CSS 4 + shadcn/ui，使用 Vite 构建。依赖统一由仓库根目录 npm workspace 管理。

- `components/ui`：shadcn 基础组件；`components/common.tsx`：跨页面共用的表单字段、面板、状态、确认弹窗、加载、错误、一次性凭据展示等组件。
- `hooks/use-resource.ts`：统一请求生命周期、取消过期读取、刷新、轮询和提交互斥。
- `lib/api.ts`：管理 API 请求与类型；管理令牌仅保存在内存中。
- `features`：领域页面；组件不得直接重复实现通用控件或绕过请求层。
- `features/plugins`：插件管理、配置、授权、资源、监控、仓库及版本升级的 React 领域组件；共用原有管理版本快照和请求取消控制器。MCP Apps 沙箱宿主仍与 SDK 开发工作台共用同一实现。
- `components/data-controls.tsx`：数据表格、分页、文件上传、复制字段与键值详情。

根目录执行 `npm run build:control-plane` 构建前后端；`npm run dev:control-plane` 构建管理端后启动服务；`npm run test:admin:browser` 执行隔离浏览器回归（需要 agent-browser）。前端产物位于 `public/react-admin`，由现有 control-plane 同源提供，不新增独立运行服务。
