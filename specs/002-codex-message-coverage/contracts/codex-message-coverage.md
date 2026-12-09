# Codex Message Coverage Contract

## 当前接收白名单

### 通知

| method | 用户体验完成度 | 用户可见结果 |
| --- | --- | --- |
| `turn/started` | 正文转发 | 任务开始状态 |
| `turn/plan/updated` | 正文转发 | 计划说明和步骤 |
| `item/started` | 正文转发 | 条目开始状态 |
| `item/completed` | 正文转发 | 条目类型和有效正文 |
| `turn/completed` | 状态解析 + 正文转发 | 终态、失败原因；结果正文来自条目通知 |
| `serverRequest/resolved` | 状态处理 + 简短转发 | 请求已解决 |
| `thread/status/changed` | 简短转发 | 线程状态 |
| `error` | 正文转发 | 错误消息和是否重试 |

### 请求

| method | 用户体验完成度 | 用户可见结果 |
| --- | --- | --- |
| `item/commandExecution/requestApproval` | 审批卡片 + 可回复 | 命令、目录、原因 |
| `item/fileChange/requestApproval` | 审批卡片 + 可回复 | 文件变更上下文和原因 |
| `item/permissions/requestApproval` | 审批卡片 + 可回复 | 权限和原因 |
| `item/tool/requestUserInput` | 问答卡片 + 可回复 | 问题、选项和 `/answer` 格式 |
| `mcpServer/elicitation/request` | 问答卡片 + 可回复 | 标题/消息或挑战；模式化自由文本 |

## 通知正文提取

进入渲染前必须校验 `threadId` 和对应方法专属字段。

| method | 优先展示字段 |
| --- | --- |
| `item/completed` | `item.agentMessage.text`、`item.plan.text`、`item.reasoning.summary`、命令执行的 command/status/output 摘要、文件变更摘要；其他类型展示类型名和“暂无可展示正文” |
| `turn/plan/updated` | `explanation`；每步的标题/状态 |
| `turn/started` | turn 状态或“任务已开始” |
| `item/started` | 条目类型或“条目开始” |
| `turn/completed` | `turn.status`、`turn.error.message`；完整 items 不直接输出 |
| `serverRequest/resolved` | `requestId` |
| `thread/status/changed` | `status` |
| `error` | `error.message`、`willRetry` |

正文为空或缺失时发送：

```text
暂无可展示正文
```

格式非法时发送：

```text
通知格式无效：<method>
```

## 请求卡片内容

审批卡片必须包含：

- 请求类型标题
- `requestId`
- thread/turn/item 上下文（如提供）
- 具体操作内容：命令、文件、权限或理由
- 批准/拒绝按钮

问答卡片必须包含：

- 请求类型标题
- `requestId`
- 每个问题的 `questionId`、标题和问题文本
- 选项按钮或 `/answer <requestId> <questionId> <answer>` 格式
- 敏感问题只展示必要提示，不回显答案

## 协议应答

应答格式沿用 `TaskRunner` 现有方法级规则：

- `item/permissions/requestApproval` 返回 permissions 和 scope。
- `mcpServer/elicitation/request` 返回 accept/decline 和结构化 content。
- 其他审批返回 accept/decline decision。
- 问答返回按 `questionId` 组织的答案。

禁止：

- 修改 Codex 生成协议类型。
- 自行生成 requestId/questionId。
- 把未纳入白名单的方法伪装成已支持消息。
