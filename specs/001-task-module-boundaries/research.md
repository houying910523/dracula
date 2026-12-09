# Research: 任务模块边界

## 结论

- `TaskManager` 是唯一与 `EventDispatcher` 集成的任务入口。
- `TaskRunner` 按 `sessionId` 一一对应，负责单会话内 FIFO 和简单状态机。
- Codex response、approval request、notification 从 Codex 发出，经对应 `TaskRunner` 汇总到 `TaskManager`，再交给 `EventDispatcher`，最后由 Lark 发出。
- 首版不做 workspace 互斥、跨会话调度、恢复和 continue。

## 决策与理由

### 1. 会话隔离

- 决策：一个 `sessionId` 对应一个 `TaskRunner`。
- 理由：只有会话内事件才需要严格排序；跨会话没必要共享一个全局串行队列。
- 备选方案：全局单队列；被否，因为会导致不同会话互相阻塞。

### 2. 事件顺序

- 决策：每个 `TaskRunner` 内部维护 FIFO。
- 理由：同一会话内输入、审批、停止和 Codex 事件必须按到达顺序处理，避免竞态。
- 备选方案：按事件优先级抢占；被否，因为会破坏用户可预期顺序。

### 3. 状态模型

- 决策：持久化状态使用 `queued / running / stopping / completed / failed / stopped`；`waitingApproval` / `waitingAnswer` 由 `task_requests` 派生，不落库。
- 理由：首版只需可见生命周期，不需要 uncertain、恢复、workspace 锁等复杂状态；等待态由请求表推导，避免状态重复。
- 备选方案：完整 uncertain + 恢复状态机；被否，超出本 feature 范围。

### 4. Codex 透传

- 决策：Codex response / approval request / notification 全部按 `Codex -> TaskRunner -> TaskManager -> EventDispatcher -> Lark` 方向流动。
- 理由：用户要求 TaskRunner 汇总 Codex 输出，TaskManager 作为总入口，且 TaskRunner 不直接接触 EventDispatcher。
- 备选方案：TaskRunner 直接订阅 EventDispatcher；被否，违反本 feature 边界。
