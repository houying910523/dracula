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
不需要飞书配置，不提交模型任务，不打印线程内容。线程列表适配和错误响应使用真实 CLI 验证；创建线程、执行轮次、反向响应和事件顺序使用内存 stdio 测试验证。断言失败会使命令返回非零退出码，不能仅凭原有单测通过判断模块可用。
驱动通过公开的 `RpcEngine.request()` 查询，验证真实握手与响应匹配；通过 `disconnect()` 清理连接，不替换消息处理器。
Endpoint 只管理连接、报文分帧、`sendFrame` 收发和 WebSocket 重连，通过 `onOpen` 通知 RpcEngine 执行握手，通过 `onFrame` 转交收到的报文。RpcEngine 管理握手、请求编号、客户端请求的响应匹配和 30 秒超时，以及服务端请求的登记和回复；连接断开时清理两类请求。RpcEngine 在连接时读取配置并创建 Endpoint；进程重启后重新 `connect()` 会按新 epoch 更换 Endpoint。stdio 不自动重连，不重放已发送请求。

## RpcEngine 业务接口与事件

- `startThread` / `resumeThread` 返回带 epoch 的线程引用；`listThread` 遍历游标，空页不代表结束。
- `startTurn` / `steerTurn` 将发送者、消息 ID 和正文按顺序转成文本 input，使用 operationId 作为 `clientUserMessageId`。同一线程不能并发 steer；上层负责按已持久化的输入顺序调度。
- `readThread` 返回协议响应对象，保留原始字段；对 paginated history 补读 turns，对非 full items 补读 items。查询过程中 epoch 改变则失败，不拼接不同进程的结果。
- 业务方法只在 ready 时发送，`interruptTurn` 成功仅代表请求成功，不宣称 turn 已结束。公开的 `request` 保留用于协议诊断，由 RpcEngine 在发送前自动连接并完成握手。
- 构造器第二个参数接收同步事件回调，例如 `event => dispatcher.dispatch(event)`。Codex 主动发送的关键通知和反向请求通过 Endpoint 的 `onFrame` 按接收顺序进入该回调；客户端请求的响应和超时只完成对应 Promise，不重复派发事件，是否使用 `await` 不影响消息分类。后续通知可能先于调用者 Promise 回调执行。连接失效发出 `appServer.unavailable`，不宣称进程已退出。
- Endpoint 只对连接和底层读写故障关闭连接并重连。明确的握手失败、非法协议报文由 RpcEngine 停止连接，不自动重试，需要显式 `connect()` 恢复。事件回调抛错交给构造器第三个参数 `onDispatchError(error, event)`，保留连接和其他 pending 请求；未提供错误回调时原样抛出，应用需要处理该异常，不能依赖重连补发失败事件。
- `respond` 校验 epoch、请求是否 pending，并保留数字/字符串 ID 的区别。响应写入后不等待虚构的 ACK，也不自动重试。未适配的反向请求或未安装事件回调时返回 `-32601`，不默认批准。
- 当前 `src/event/event-dispatcher.ts` 已实现内存 FIFO 单消费者分发器，事件结构为
  `{ eventType, payload }`，不区分 control event 与 notification，也不接 Store
  持久化。TaskRunner 仍为待实现模块。此阶段 Codex 分发关键控制事件，丢弃
  reasoning 和逐 token delta；完整输出来自 item/completed 和历史读取，增量展示缓冲
  留给展示链路。

完整协议由文档指定的 Codex 0.172.0 官方命令生成，并包含 experimental 字段：

```sh
node scripts/generate-codex-protocol.mjs
```

脚本执行 `codex app-server generate-json-schema --experimental` 和 `generate-ts --experimental`，版本固定为 `@openai/codex@0.172.0`。`../src/codex/protocol` 保存完整 schema bundle（含 v2），`../src/codex/protocol` 保存完整 TypeScript 类型及官方导出入口，不裁剪字段，不手工修改。RpcEngine 直接引用 `../src/codex/protocol`。

生成的类型参与 TypeScript 检查，保持官方输出并由 Prettier 格式化；ESLint 跳过生成目录。响应仍只在运行时校验业务实际依赖的字段，其余原始内容保留给后续领域处理；不记录任务正文。
