# Data Model: Codex 消息覆盖补齐

## TaskRun

既有实体，本 feature 不新增字段。

| 字段 | 类型/约束 | 说明 |
| --- | --- | --- |
| `id` | 整数，持久化主键 | 任务运行标识 |
| `sessionId` | 整数，必须存在 | 所属聊天会话 |
| `state` | `queued/running/stopping/completed/failed/stopped` | 任务状态 |
| `threadId` | 字符串或空 | Codex thread 标识 |
| `turnId` | 字符串或空 | Codex turn 标识 |
| `result` | 字符串或空 | 最终结果摘要 |
| `error` | 字符串或空 | 失败原因 |

### 状态迁移

```text
queued → running → stopping → stopped
running → completed
running/queued → failed
terminal state + new input → queued（新 run）
```

规则：

- `/stop` 只允许作用于 `queued/running/stopping`；无活动 run 时返回用户可读提示。
- `stopping` 期间新任务输入按 runner FIFO 排队，不越过停止动作。
- terminal 状态后的新输入创建新 run。

## TaskRequest

既有实体，本 feature 不新增字段。

| 字段 | 类型/约束 | 说明 |
| --- | --- | --- |
| `id` | 整数，持久化主键 | 持久化请求记录 |
| `runId` | 整数，必须存在 | 所属任务运行 |
| `requestId` | 字符串，Codex RPC id | 回传 Codex 的唯一身份 |
| `kind` | `approval/answer` | 用户交互类型 |
| `state` | `pending/responding/resolved/expired/failed` | 请求状态 |
| `payload` | JSON | 原始协议参数 |
| `responderId` | 字符串或空 | 操作者 |
| `answer` | 字符串或空 | 问答答案 |

### 状态迁移

```text
pending → responding → resolved
pending/responding → expired
pending/responding → failed
```

规则：

- 同一 `requestId` 只能产生一次成功 Codex 响应。
- 用户重复点击或重复发送命令时，返回“请求已处理/已过期”，不再次回传。
- 任务 terminal 时所有 pending request 过期。

## TaskControl

新增内存事件实体，不单独持久化；结果通过 TaskRun/TaskRequest 状态和 Lark 输出观察。

| 字段 | 类型/约束 | 说明 |
| --- | --- | --- |
| `sessionId` | 正整数 | 目标会话 |
| `action` | `stop/approve/deny/answer` | 控制动作 |
| `requestId` | stop 可空；其他必填字符串或整数 | Codex 请求身份 |
| `questionId` | answer 必填字符串 | 问题身份 |
| `answer` | answer 必填非空字符串 | 用户答案 |
| `responderId` | 字符串 | 操作者 open id |
| `sourceMessageId` | 字符串 | 来源消息/卡片 |
| `seq` | 正整数 | 事件顺序 |

校验规则：

- `action=stop` 不需要请求字段；其他 action 必须有 `requestId`。
- `action=answer` 必须有 `questionId` 和非空 `answer`。
- `sessionId` 必须能解析到现有 session。
- 无活动任务或无 pending 请求时返回用户可读错误，不改状态。

## CodexNotificationView

渲染前内存实体，不持久化。

| 字段 | 类型/约束 | 说明 |
| --- | --- | --- |
| `method` | 当前白名单内的通知方法 | 消息类别 |
| `title` | 非空字符串 | 用户卡片标题 |
| `body` | 字符串；可为空 | 提取后的正文 |
| `requestContext` | 审批/问答渲染时可空 | request 与 question 展示上下文 |

规则：

- 协议 payload 无可展示字段时，`body` 使用“暂无可展示正文”，并发送消息。
- 正文提取失败时返回“通知格式无效：<method>”，不让服务崩溃。
- 不输出完整原始 JSON，不记录敏感 token。

## 关系

```text
Session 1..* TaskRun
TaskRun 1..* TaskInput
TaskRun 1..* TaskRequest
TaskRequest *..1 requestId（运行内唯一）
TaskControl → TaskRun/TaskRequest
CodexNotificationView ← CodexNotification
```
