# Quickstart: Codex 消息覆盖补齐

## 前置条件

- Node.js 24 与项目依赖已安装。
- `.env` 中 Lark 与 Codex 配置可用。
- 可运行 `npm test`；如需真实联调，再使用 `npm run dev`。

## 1. 停止任务

1. 在 p2p 会话发送 `hello`。
2. 等待任务进入 running。
3. 发送 `/stop`。

**预期**：

- 用户收到 `任务已停止`。
- `task_runs.state` 变为 `stopped`。
- pending 请求变为 `expired`。

## 2. 审批请求

1. 触发一个需要文件或命令审批的任务。
2. 收到审批卡片。
3. 点击“批准”。

**预期**：

- 卡片包含 request id 和具体审批内容。
- Codex 收到一次对应 accept/decision 响应。
- `task_requests.state` 变为 `resolved`，记录 responder。
4. 再次点击同一按钮。

**预期**：收到“请求已处理”提示，Codex 不收到第二次响应。

## 3. 问答请求

1. 触发 `item/tool/requestUserInput` 或 MCP elicitation。
2. 若卡片有选项，点击选项按钮；否则发送：

```text
/answer <requestId> <questionId> <answer>
```

**预期**：

- Codex 收到按 `questionId` 组织的答案。
- request 变为 `resolved` 并记录答案。
- 重复回复只返回用户提示。

## 4. 通知正文

注入或触发以下通知：

- `item/completed`，item 为 `agentMessage`。
- `item/completed`，item 为 `plan`。
- `turn/plan/updated`。
- `error`。
- `turn/completed`。

**预期**：

- 用户分别看到正文、计划、错误和终态，而不是只有方法名。
- 无正文的 item 收到“暂无可展示正文”。
- 无效 payload 收到“通知格式无效：<method>”，服务继续运行。

## 5. 会话隔离

1. 在两个会话分别启动任务。
2. 只在第一个会话发送 `/stop` 或回复第一个会话的请求。

**预期**：第二个会话的 task state 和 pending request 不变。

## 验证命令

```bash
npm test
npm run check
```

必须先运行聚焦测试，再运行完整检查。实现任务拆分见后续 `$speckit-tasks` 产物。
