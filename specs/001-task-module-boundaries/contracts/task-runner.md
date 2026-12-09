# Contract: TaskRunner

## 输入

- 用户任务输入
- 停止命令
- 审批决定
- 结构化回答
- Codex response
- Codex notification
- Codex approval request

## 输出

- 状态变化
- 任务结果
- 审批请求
- 任务通知

## 规则

- 一个 `TaskRunner` 只服务一个 `sessionId`。
- 同一会话内事件按 FIFO 处理。
- TaskRunner 不直接接触 `EventDispatcher`。
- TaskRunner 通过回调把结果交给 `TaskManager`。
- TaskRunner 不负责跨会话调度。
- Codex response、approval request 和 notification 从 Codex 发出后，先进入 `TaskRunner`，再由 `TaskRunner` 汇总上报给 `TaskManager`。

## 状态

```text
queued -> running -> stopping -> stopped / completed / failed
```

`waitingApproval` / `waitingAnswer` 由 `task_requests` 派生，不作为 `task_runs.state` 的持久化状态。
