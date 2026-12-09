# Data Model: 任务模块边界

## TaskManager

职责：唯一任务入口，负责事件注册、会话路由、workspace 互斥和 Codex 输出汇总。

关键字段：

- `sessionId -> TaskRunner`
- `threadId -> sessionId`
- `workspacePath -> activeSessionId`

规则：

- 一个会话只能有一个活动 run。
- 同一 workspace 只能有一个活动 runner。
- TaskManager 不保存任务正文，只保存路由关系。
- Codex response、approval request 和 notification 从 Codex 发出，经 TaskRunner 汇总到 TaskManager，再交给 EventDispatcher，最后由 Lark 发出。

## TaskRunner

职责：单会话内的任务状态机、事件队列和 Codex 调用。

关键字段：

- `sessionId`
- `workspacePath`
- `state`
- `queue`
- `threadId`
- `turnId`

状态机：

```text
queued -> running -> stopping -> stopped / completed / failed
```

### `task_runs` 生命周期

`task_runs` 表示“一轮任务执行”，从用户输入被接受开始，到 Codex 执行结束为止。

状态转移：

| 当前状态 | 触发条件 | 下一状态 |
|---|---|---|
| 无活动 run | 用户输入被接受 | `queued` |
| `queued` | 调度开始执行 | `running` |
| `queued` | 用户在排队期取消 | `stopped` |
| `running` | Codex 正常结束 | `completed` |
| `running` | Codex 明确失败 | `failed` |
| `running` | 用户请求停止 | `stopping` |
| `stopping` | Codex 确认已中断 | `stopped` |

补充：

- `waitingApproval` / `waitingAnswer` 是由 `task_requests` 派生的展示态，不作为 `task_runs.state` 的持久化状态。
- `completed` / `failed` / `stopped` 是终态，历史 run 不应再被修改。

### `task_runs` 与 Session / Thread / Turn 的关系

```text
Session 1 --- 1 Codex thread
Codex thread 1 --- N Codex turns
Codex turn 1 --- 1 task_runs
Session 1 --- N task_runs
```

含义：

- `session` 是用户侧长期会话。
- `Codex thread` 是该 session 背后的长期上下文。
- `Codex turn` 是在这个 thread 里发起的一次执行。
- `task_runs` 对应一次 turn，不对应整个 thread。

示例：

1. 用户说“帮我修这个 bug”
   - 新建一条 `task_runs`
   - 这是同一个 Codex thread 里的一个 turn
2. 用户补充“先只分析，不改文件”
   - 不新建 `task_runs`
   - 在同一个 run 下新增一条 `task_inputs`
3. 任务结束
   - 这条 `task_runs` 变成 `completed`
4. 用户再说“再帮我跑测试”
   - 在同一个 session / 同一个 Codex thread 里，新建一条新的 `task_runs`
   - 这是一个新的 turn

事件队列类型：

- 用户输入
- 停止命令
- 审批决定
- 回答
- Codex response
- Codex notification
- Codex approval request

规则：

- 同一 `TaskRunner` 内严格 FIFO。
- 不同 `TaskRunner` 之间互不阻塞。
- TaskRunner 不直接访问 EventDispatcher。

## 持久化表

### `task_runs`

- `id`
- `session_id`
- `workspace_path`
- `state`
- `queue_seq`
- `thread_id`
- `turn_id`
- `result`
- `error`
- `created_at`
- `updated_at`

唯一约束：

- `UNIQUE(session_id)`，限定非终态 run。

### `task_inputs`

- `id`
- `run_id`
- `message_id`
- `actor_id`
- `text`
- `role`
- `created_at`

唯一约束：

- `UNIQUE(message_id)`

### `task_requests`

- `id`
- `run_id`
- `request_id`
- `kind`
- `state`
- `payload_json`
- `responder_id`
- `answer`
- `created_at`
- `updated_at`

唯一约束：

- `UNIQUE(request_id)`

## 关系

```text
TaskManager 1..* TaskRunner
TaskRunner 1..* TaskInput
TaskRunner 1..* TaskRequest
TaskRunner 1..1 ActiveRun
```
