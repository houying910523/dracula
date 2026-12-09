# Contract: TaskManager

## 输入事件

`TaskManager` 只处理以下输入事件：

- `input.routed`
- `shutdown`

## 行为

1. 解析事件中的 `sessionId`。
2. 找到或创建对应 `TaskRunner`。
3. 把任务输入事件交给该 `TaskRunner`。
4. 汇总 `TaskRunner` 上报的 Codex response、approval request 和 notification。
5. 将汇总结果交给 `EventDispatcher`。
6. 由 `EventDispatcher` 通知 Lark 发出对应内容。

## 输出

- 交给 `EventDispatcher` 的状态更新、审批请求、任务通知和任务结果

## 约束

- 不直接调用 Codex。
- 不解析 Lark 消息。
- 不渲染卡片。
- 不跨会话共享队列。
