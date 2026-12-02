# 开发检查

使用项目指定的 pnpm 版本安装依赖：`pnpm install`。
安装时会通过 `prepare` 自动启用 Husky 的 pre-commit hook；已有依赖时可运行
`pnpm prepare` 单独启用。

每次 `git commit` 前，hook 依次执行：

1. lint-staged 使用 Prettier 格式化暂存的 TS、JS、JSON 文件，并将结果更新到暂存区。
   部分暂存文件的未暂存改动会被临时隐藏，格式化后恢复，不会自动加入提交。
2. ESLint 检查整个 `src/`。
3. `tsc` 检查整个项目的类型。

任一步骤失败都会阻止提交。全项目静态检查基于当前工作区，未暂存的代码错误也会
阻止提交；如果静态检查失败，已完成的格式化仍保留在暂存区，修复后重新提交即可。

| 命令 | 用途 |
| --- | --- |
| `pnpm lint` | 执行 ESLint / typescript-eslint 静态检查 |
| `pnpm lint:fix` | 自动修复 ESLint 支持修复的问题 |
| `pnpm format` | 使用 Prettier 自动格式化代码和配置 |
| `pnpm format:check` | 只检查格式，不修改文件 |
| `pnpm typecheck` | 执行 TypeScript 严格类型检查 |
| `pnpm check` | 检查 lint、格式和类型，适合提交前或 CI 使用 |

ESLint 检查 `src/**/*.ts`，使用 JavaScript 和 TypeScript 推荐规则，额外检查
未处理的 Promise、误用异步回调和类型 import。规则位于 `eslint.config.js`。
`eslint-config-prettier` 关闭与 Prettier 冲突的格式规则。

Prettier 格式化 `src/**/*.ts`、根目录 JSON 和 ESLint 配置，并遵循 `.gitignore`。
格式统一为两空格缩进、单引号、分号和 100 字符行宽，规则位于 `.prettierrc.json`。
运行 `pnpm lint:fix` 和 `pnpm format` 可依次修复 lint 问题和格式。
检查遇到错误时返回非零退出码；warning 会显示但不阻断。目前的未实现方法
会产生未使用参数的 warning，随业务实现逐步消除，不自动删除这些声明。

如需编辑器提示和保存时自动格式化，安装 ESLint 和 Prettier 扩展，将 Prettier
设为 TypeScript / JSON / JavaScript 的默认格式化工具并启用 Format on Save。

类型检查继续使用 `tsc`，打包继续使用 esbuild；无需额外引入 Babel。

## Codex 模块自检

- `pnpm test:codex`：运行现有 Codex 单测和 `src/codex/codex-driver.ts` 真实 CLI 驱动。
- `pnpm test:codex:live`：只运行真实 CLI 驱动；默认使用 PATH 中的 `codex`，可通过 `CODEX_BIN` 指定可执行文件。

也可以用 `npm run test:codex` / `npm run test:codex:live` 执行相同脚本。

驱动实际连接 stdio 和 WebSocket，检查模块间接线、握手、线程列表查询、错误响应、断开接口及关闭回调；每项完成后清理连接和子进程。
不需要飞书配置，不提交模型任务，不打印线程内容。当前未实现的业务方法列为 TODO；其他断言失败会使命令返回非零退出码，不能仅凭原有单测通过判断模块可用。
驱动通过公开的 `RpcEngine.request()` 查询，验证真实握手与响应匹配；通过 `disconnect()` 清理连接，不替换消息处理器。
Endpoint 通过 `request(method, params)` 完成 RPC 调用，内部管理连接、握手、请求编号、响应匹配、超时和 WebSocket 重连。RpcEngine 委托 Endpoint，保留业务方法及事件处理入口。stdio 不自动重连；使用配置读取函数创建的 Endpoint 在进程重启后重新 `connect()` 时获取新的流。
