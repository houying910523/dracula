# Dracula v1 技术方案

日期：2026-11-30  
需求依据：[spec.md](01-spec.md)  
当前数据库定义：[src/store/schema.ts](src/store/schema.ts)

本文定义实现结构、协议适配、事务边界和故障处理。业务规则以 spec 为准，不在本文重复命令功能表。

## 1. 技术决策与验证基线

| 项目       | 选择                                                                 | 原因及约束                                                                              |
| ---------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 运行时     | Node.js 24.18.x、TypeScript、ESM                                     | 当前环境已安装；使用原生子进程、流、SQLite 和测试工具                                   |
| 构建       | TypeScript 类型检查 + esbuild 打包                                   | 源码相对导入不写后缀，使用 Bundler 模块解析；输出 `dist/index.js`，第三方包保持外部依赖 |
| 服务形态   | 一个 Node 进程，一个受管 Codex app-server 子进程                     | 同一执行实例承载多个 thread；不按会话启动进程                                           |
| 飞书接入   | `@larksuiteoapi/node-sdk` 的 `WSClient`、`EventDispatcher`、`Client` | SDK 分发器在项目内命名为 `LarkEventDispatcher`，与业务事件总线区分                      |
| Codex 通信 | stdio、按行 JSON 消息、双向请求                                      | 与子进程生命周期绑定，无需监听端口或 WebSocket 认证                                     |
| 数据库     | 本地 SQLite，`node:sqlite` 的 `DatabaseSync`                         | 支持原子去重、条件更新和唯一约束，无新增数据库驱动                                      |
| 卡片       | Card 2.0，全量渲染，IM 消息发送及 patch                              | 只合并刷新，不使用打字机流式模式或回调按钮                                              |
| 调度与顺序 | `EventDispatcher` 内部有序分发，`TaskRunner` 管目录队列              | 输入、Codex 终态、RPC 完成和发送许可共享一个消费者，不各自 FIFO                         |
| 模块事件   | 类型化 `EventDispatcher`；观察通知复用 Node `EventEmitter`           | 控制事件按序处理，观察通知提交后分发；持久化由 Store 负责                               |
| 配置与日志 | JSON 配置 + 环境变量；Zod、Pino                                      | 复用现有依赖，日志关联 session/run/message，不记录密钥                                  |

**不使用远程 RDS。** 单实例、单机本地状态适合 SQLite。后续只有多实例共同调度或执行节点拆分时，才需要重新设计数据库与锁；不能仅把 SQLite 替换成 MySQL 就认为已支持多实例。

本次已静态核实：

- Node `v24.18.0` 可加载 `node:sqlite`，SQLite 版本为 `3.53.1`。
- 本机当前 PATH 中的 Codex CLI 为 `0.170.0`；协议生成脚本固定使用 `@openai/codex@0.172.0`，生成物在 `src/codex/protocol`。
- 实际安装的飞书 SDK 为 `1.77.0`，manifest 为 `^1.66.1`；实施时固定到本次验证的版本并同步 lockfile。
- 已核实 SDK 的 message create/reply/get/list/patch 类型、长连接接收示例及 Card 2.0 结构。

协议 schema 与类型检查不等于真实联调通过。飞书权限、平台去重期限、客户端卡片渲染和 Codex 实际恢复行为按第 11 节验证后才能交付。

### 1.1 当前代码实现状态

当前代码处于分阶段实现中，以下为已落地边界，未列项仍以本文后续目标设计为准：

- `src/event/types.ts` 定义统一事件形状：`XEvent = { eventType: EventType; payload: any }`。
  `EventType` 目前覆盖输入、路由、调度、app-server 生命周期、Codex 协议和 Lark 输出事件。
- `src/event/event-dispatcher.ts` 已实现内存 FIFO 单消费者分发器：`dispatch(event)` 入内存队列并返回
  自增 `seq`，`handle(type, handler)` 每个事件类型只允许一个处理器，`start/stop/dispose`
  管理消费生命周期；未注册处理器的事件会记录 warning 并跳过，handler 抛错会记录 `lastError`
  并继续消费后续事件。
- `src/store/store.ts` 已用 SQLite 持久化 `control_events`、`inbox` 和 `sessions`，`appendInput()`
  在事务内按 `message_id` 去重并写入 `input.received` 控制事件；但该持久化事件尚未被
  EventDispatcher 消费循环读取，崩溃恢复和应用标记仍是后续目标。
- Codex 侧事件已统一为 `CodexEvent = XEvent`，由 `CodexRpcEngine` 以
  `{ eventType, payload }` 形式分发 `codex.notification`、`codex.request` 和
  `appServer.unavailable`。
- `LarkTransport` 已接入长连接、Bot 身份、消息去重、基础发送/patch；`MessageRouter` 已处理
  `/new`、`/sessions`、`/use`、`/projects` 和输入路由，私聊首次普通输入会自动创建默认会话，
  但 `/new` 未知项目会回退默认项目，且未实现运行中禁止切换等任务状态规则。`SessionManager` 已实现基础会话创建/查询/切换；
  `TaskRunner` 仍是占位实现，`TaskManager` 只注册 `input.routed` 处理器且不执行任务。
- `App` 已装配上述模块并按 EventDispatcher、AppServer、RpcEngine、LarkTransport 的顺序启动；
  退出时反向 stop，并关闭数据库。恢复扫描、shutdown 事件和投递 worker 尚未实现。

## 2. 模块拆分

```mermaid
flowchart LR
  F[飞书平台] <-->|长连接事件 / HTTPS API| L[LarkTransport]
  L -->|dispatch 输入| E[EventDispatcher]
  E -->|事件持久化 / 读取顺序| S[Store / SQLite]
  E -->|有序分发输入| R[MessageRouter]
  R -->|创建 / 选择 / 查询会话| M[SessionManager]
  R -->|提交 / 审批 / 停止 / 恢复任务| T[TaskRunner]
  T -->|获取会话 / 确保 thread 已载入| M
  M -->|thread 操作| X[CodexRpcEngine]
  T -->|turn 操作 / 交互响应| X
  X -->|当前进程 / epoch| C[CodexAppServer]
  C -->|启动 / 停止 / 重启| A[Codex app-server]
  C -->|dispatch 生命周期事件| E
  X <-->|stdio| A[Codex app-server]
  X -->|dispatch 协议控制事件| E
  E -->|有序分发运行事件| T
  E -->|有序分发 thread 结果| M
  E -.->|唤醒投递 worker| L
  L -->|展示数据| P[LarkCardRenderer]
  P -->|卡片 JSON| L
```

实线为直接调用，虚线为提交后的观察通知。图中省略各业务模块对 Store 的普通读写边，数据所有权见下文；Store 不是执行调度器。SDK 的 LarkEventDispatcher 只解析飞书事件，项目的 EventDispatcher 统一负责有序控制分发与观察通知，不再增加独立队列组件。

这些是同一进程内的模块，不是独立微服务。当前文件边界如下，协议生成代码放在 `src/codex/protocol`；表中职责包含尚未完成的 v1 目标，未落地项以第 1.1 节为准：

| 文件 / 模块                      | 负责                                                                                    | 对外入口                                                                                                                                                                    |
| -------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/index.ts`                   | 入口；配置加载和 App 装配启动                                                            | `main()`                                                                                                                                                                    |
| `src/config.ts`                  | Zod 配置校验、`realpath`、目录可用性检查                                                | `loadConfig()`                                                                                                                                                              |
| `src/store/store.ts`             | SQLite 短事务、inbox 去重、控制事件和 session 基础读写；不执行网络 I/O                 | `transaction(fn)`、`appendInput()`、`appendEvent()`、session 查询/写入                                                                                                       |
| `src/lark/lark.ts`               | SDK 生命周期、消息接入、Bot 身份获取、基础发送/更新；投递 worker 未实现                | `start()`、`stop()`、`send()`、`patch()`、`acceptMessage()`、`onOutputEvent()`                                                                                               |
| `src/session/message-router.ts` | 由 EventDispatcher 调用，解析命令与入口，调用会话或任务 API；没有独立消费队列           | `onEvent()`                                                                                                                                            |
| `src/session/session-manager.ts` | 基础会话创建、查询、当前会话选择；Codex thread 载入与恢复未实现                         | `createSession()`、`listSessions()`、`selectSession()`、`getSession()`、`getChatCurrentSession()`、`getGroupCurrentSession()`                                              |
| `src/task`      | 轮次执行状态机、唯一输入绑定、目录队列、补充、审批/回答、停止、恢复；没有独立事件队列   | 当前 `TaskRunner` 方法为占位实现 |
| `src/codex/codex-app-server.ts`  | app-server 子进程生命周期、epoch 与进程组清理；自动重启未实现，不提供 RPC 控制方法       | `start()`、`stop()`、`endpoint()`                                                                                                                                           |
| `src/codex/codex-rpc-engine.ts`  | stdio 协议、握手、RPC 请求/响应与类型化控制方法；依赖 CodexAppServer 和 EventDispatcher | `startThread()`、`resumeThread()`、`startTurn()`、`steerTurn()`、`interruptTurn()`、`readThread()`、`respond()`                                                             |
| `src/event/types.ts`             | 当前事件类型与统一事件载荷结构；Codex 事件复用该结构                                    | `EventType`、`XEvent`、`EventHandler`                                                                                                                                       |
| `src/event/event-dispatcher.ts`  | 当前内存 FIFO 单消费者分发；不实现业务策略、持久化或观察通知                            | `dispatch()`、`handle()`、`start()`、`stop()`、`dispose()`                                                                                                                  |
| `src/lark/lark-card-renderer.ts` | 纯渲染模块：当前支持文本卡片和会话列表卡片；run 快照渲染与内容分片未实现               | `renderText()`、`renderSessionList()`                                                                                                                                        |

不再保留职责混合的 Coordinator。SessionManager 写会话与入口绑定，TaskRunner 写运行、操作和交互记录；上述写入仅由 EventDispatcher 的单消费者调用。业务事务通过 Store 写展示快照/版本；LarkTransport 的投递 worker 写提交后的渲染与网络投递结果，LarkCardRenderer 不访问 Store。各模块通过构造参数接收依赖，不使用全局单例或从事件总线反查服务。

EventDispatcher 消费一条控制事件时开启短事务，将 `tx` 传给 Router、SessionManager、TaskRunner 和 Store，以原子完成绑定/状态变更、展示快照、inbox 标记及该控制事件 applied。被调用方法不另开嵌套 BEGIN。事务内不调用 LarkCardRenderer；需要发布的观察通知和外部调用意图作为返回值交给 EventDispatcher，提交后才执行，失败则丢弃。

### 2.1 SessionManager：多会话管理

- 以 SQLite 的 sessions/endpoints 为事实来源，维护 `sessionId -> SessionRuntime` 和 `codexThreadId -> sessionId` 的内存索引；缓存只保存当前 epoch 的 thread 载入情况及同会话正在进行的载入 promise，不保存轮次状态或执行事件缓冲。
- `createSession(endpoint, project)` 原子校验私聊任务限制或群话题唯一绑定，建立本地 session；`selectSession(endpoint, sessionId)` 校验同入口与无未结束任务；`listSessions(endpoint)` 按入口查询。
- 上述切换限制通过 Store 在同事务中只读查询未结束 run；SessionManager 不修改这些 run，不持有 TaskRunner，也不负责排队或停止任务。
- `ensureThread(sessionId)` 由 TaskRunner 取得目录执行位置后调用：没有 thread ID 则 thread/start，有历史则按当前 epoch 判断是否需要 thread/resume，校验 cwd 并保存关联；同一 session 的并发载入共享一个 promise。该方法不发起 turn。
- `restoreSessions()` 重建本地会话索引，不自动向 Codex 载入或继续任务；app-server 不可用时仅失效载入标记，保留持久映射。需要调用 thread/resume 的恢复操作由 TaskRunner 在用户确认后触发。

### 2.2 TaskRunner：实际运行过程

- 一个 TaskRunner 管理多个 session 的 run，以 SQLite 的 runs/operations/requests 为执行状态来源，维护每轮必要的在途操作及输出缓冲。
- `bindInput(tx, endpoint, message)` 在统一队列处理该消息的位置，一次性决定并保存 session/run/input_role；`submitBoundInput()` 只按已保存绑定执行，禁止按最新状态另开一轮。按规范化 cwd 调度，同会话只允许一个活动轮次。
- 消费 Codex 执行通知和反向请求，按 thread/turn/epoch 归属更新状态；命令、文件修改和工具调用实际由 Codex 执行，TaskRunner 不自己执行 shell。
- `approve/deny/answer` 负责请求校验、首个有效响应竞争和协议回复；`stopRun` 负责取消或 interrupt；`continueRun/recoverRuns` 负责核对旧执行状态和显式续跑。对外操作均携带入口上下文并校验目标归属。
- TaskRunner 是轮次状态转换的唯一所有者，包括目录占用和释放。SessionManager、LarkCardRenderer、EventDispatcher 都不能因观察到一条消息就改 run 状态。
- 每次需要展示的状态转换在同事务由 Store 保存可重建的领域快照和展示版本，再发布 `run.updated`；卡片构建、分片和渲染均在提交后由 LarkCardRenderer 完成。渲染失败不回滚执行状态，数据库写入失败则属于持久化故障，需受控退出并恢复核对。

### 2.3 LarkCardRenderer：纯渲染

LarkCardRenderer 只完成“展示数据 -> 飞书卡片 JSON”的转换，以无状态的纯函数实现：

- `buildRunView(snapshot)` 将调用方传入的只读领域快照映射为展示数据，不查询数据库或推断新的执行状态。
- `renderRun(view)`、`renderReply(view)` 负责字段格式化、布局、文本转义、卡片结构和大小校验；内容过长时返回按顺序排列的多张卡片 JSON。
- 主卡片和 `/status` 使用相同渲染规则；时间、展示标识等由调用方传入，相同输入产生相同输出。返回值只包含卡片内容，不包含发送动作或数据库操作。
- 不依赖 Store、EventDispatcher、飞书 SDK 或 Codex，不订阅事件、不设置计时器、不生成随机标识、不写渲染状态，也不决定合并更新、重试或替代消息。

原有投递职责由 LarkTransport 内部的投递 worker 承接，不再增加独立服务：读取已提交的 deliveries 快照 -> 调用 Renderer -> 按版本 CAS 保存结果 -> 发送/patch -> 记录投递结果。worker 订阅 run.updated/delivery.ready 并定期扫描，负责节流、过期版本丢弃、失败重试和替代卡片。它只写展示/投递记录，不修改 run。

Renderer 抛出的格式化、布局或分片异常由该 worker 捕获并保存 render_error；业务状态已在之前的事务中提交。这样纯渲染边界与之前的渲染失败隔离规则一致。

### 2.4 CodexAppServer 与 CodexRpcEngine：生命周期与 RPC 分离

CodexAppServer 只管理 app-server 生命周期：状态为 `stopped -> starting -> ready -> stopping -> stopped`。当前 `start()` 在子进程和传输入口就绪后 resolve，不等待 RPC 握手；`stop()` 幂等并完成子进程组清理。异常自动重启和 backoff 是后续目标。它不提供 thread、turn 或交互响应方法。

Endpoint 负责连接、报文分帧和收发；CodexRpcEngine 负责握手、request ID、客户端 pending promise 和超时、服务端请求状态，并提供类型化控制方法。SessionManager 和 TaskRunner 依赖 CodexRpcEngine，不直接接触 CodexAppServer、ChildProcess、管道或任意 method 字符串。ready 之外的业务调用明确失败，不偷偷排队或重试执行请求。两个组件的进程通道接线由入口装配；当前 stdio/WebSocket Endpoint 和 AppServer 子进程生命周期已实现，异常自动重启仍是后续目标。

- Codex 主动发送的完整关键通知和反向请求经 Endpoint 的 `onFrame` 交给 CodexRpcEngine，立即经 EventDispatcher 追加序号。客户端 RPC 响应和超时只 resolve/reject 对应 promise，不由 Endpoint 或 RpcEngine 重复派发事件；后续通知可能先于 promise 回调执行。
- thread 关联结果返回 SessionManager，turn/交互结果返回 TaskRunner；均携带 serverEpoch。调用方需要改变业务状态时，将结果作为业务控制事件 dispatch，不假设它与 Codex 通知保持报文接收顺序。反向审批由 TaskRunner 保存决定后回应，执行类出站帧遵守 §5.5 的发送前检查。
- 进程或连接失效时 CodexRpcEngine 使该 epoch 的 pending 调用失败，并分发 `appServer.unavailable`；`appServer.ready` / `appServer.exited` 事件类型已定义但当前没有发布方。由 TaskRunner 将任务标记为待确认、SessionManager 失效 thread 载入缓存，仍是后续目标；CodexRpcEngine 不会在进程重启后自动重发任务。

### 2.5 EventDispatcher：控制分发与观察通知

当前代码只实现内存版分发器，不包含本小节后半部分描述的 Store 持久化、观察通知和提交后
I/O 意图。当前接口与语义如下：

```ts
enum EventType {
  'input.received',
  'input.routed',
  schedule,
  'operation.send',
  shutdown,
  'appServer.ready',
  'appServer.unavailable',
  'appServer.exited',
  'codex.notification',
  'codex.request',
  'lark.output',
}

type XEvent = {
  eventType: EventType;
  payload: any;
};

type EventHandler = (event: XEvent & { seq: number }) => void | Promise<void>;
```

- `dispatch(event)`：在进程内分配自增 `seq`，将事件追加到内存 FIFO 队列；dispatcher 已启动时唤醒消费循环。
- `handle(type, handler)`：每个 `EventType` 只能注册一个处理器，重复注册直接报错；返回取消注册函数。
- `start()`：幂等开启消费循环；同一时间只执行一个 handler。
- `stop()`：停止继续消费并等待当前 handler 完成；不清空队列。
- `dispose()`：停止消费，清空队列和 handler。
- handler 缺失时记录 warning 并跳过该事件；handler 抛错时记录 `lastError` 并继续消费后续事件。

以下为后续可靠性目标设计，尚未在当前代码中落地。

同一组件内部区分两条路径，使用不同的类型表，避免把会改变运行状态的事件误当成普通广播：

| 路径     | 接口与处理方式                                                                                                                 | 处理方                                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| 控制事件 | `dispatch(event)` 通过 Store 原子入库并返回接收序号，内部单消费者按 seq 分发；`handle(type, handler)` 为每类注册唯一业务处理器 | input -> MessageRouter；turn、请求、超时、发送许可 -> TaskRunner；thread 关联结果 -> SessionManager |
| 观察通知 | 事务提交后 `emit(notification)`；`on(type, listener)` 可有多个监听器，复用 Node EventEmitter                                   | LarkTransport 唤醒内部投递 worker，日志订阅状态变化                                                 |

`dispatch` 返回仅表示已经接受，不能等同于任务执行完成。输入事件的 inbox 与控制事件原子写入由 Store.appendInput 完成，其他控制事件由 Store.appendEvent 完成。Store 保存顺序和应用标记，EventDispatcher 只维护消费循环与处理器注册；内部循环不单独导出为模块。

控制处理器处理当前事件时，可以直接调用 SessionManager/TaskRunner 的业务方法，不通过二次广播完成同一次状态转换。处理器返回观察通知及后续 I/O 意图，EventDispatcher 在事务提交后执行；I/O 完成需要改变业务状态时，再 dispatch 新控制事件。注册缺失或重复的控制处理器属于启动配置错误，不能静默丢事件。

app-server 生命周期控制事件统一由 TaskRunner 的处理器承接，必要时调用 SessionManager 失效 thread 载入标记；不能给同一控制事件分别注册两个会修改业务状态的监听器。LarkTransport 的投递 worker 只订阅提交后的观察通知，不参与控制处理器的完成条件；LarkCardRenderer 没有事件订阅。

| 观察通知                                     | 产生方（提交后发布） | 监听方              | 载荷                                                 |
| -------------------------------------------- | -------------------- | ------------------- | ---------------------------------------------------- |
| `appServer.ready` / `unavailable` / `exited` | 生命周期控制处理器   | 日志                | `{serverEpoch}` 及诊断字段；业务状态已在有序路径处理 |
| `session.created` / `session.selected`       | SessionManager       | 日志                | `{endpointId, sessionId}`                            |
| `run.updated`                                | TaskRunner           | LarkTransport、日志 | `{sessionId, runId, urgent}`                         |
| `delivery.ready`                             | MessageRouter        | LarkTransport       | `{deliveryId}`                                       |

观察监听器只同步登记工作并返回，不直接修改业务状态，也不等待网络或渲染完成；异常由包装器记录并上报，不能回滚已提交事务或阻塞控制消费。控制处理器在短事务内失败则不标记 applied，按业务/持久化错误受控处理，不静默跳过。入口元数据准备的有界等待单独定义在 §2.6，不允许把一般控制处理器写成任意长异步流程。

所有可能改变会话/run 的输入、Codex 关键通知、调用方根据 RPC 结果或超时生成的业务控制事件、调度和发送许可都走 dispatch，不能用 emit 绕过顺序。控制事件的可靠性来自 Store 和恢复规则，不宣称跨进程 exactly-once。逐 token delta 仅缓冲并定期合并，不逐片写日志。

`start/stop` 管理内部消费者，`dispose` 释放处理器和观察订阅。停止接收新输入后仍须排空停止所需的控制事件，再结束消费循环；app-server 重启不重复注册。内部唤醒是实现细节，不对外暴露一个队列事件或队列对象。

### 2.6 EventDispatcher 内部有序分发：排序与绑定点

当前代码仅保证单进程内存队列的 FIFO 顺序。下列基于 `domain_events.seq`、`inbox` 绑定、
Store 事务和恢复状态的规则是后续持久化实现目标，尚未落地。

- `domain_events.seq` 是服务观察顺序的唯一依据。飞书回调在一个同步短事务中追加 inbox 与 `input.received`，并填写 inbox.arrival_event_seq 后 ACK；Codex stdout 解析器和其他控制事件源在完成解析时同步追加。期间不能先 await 再入序。
- dispatch 输入事件时由 Store.appendInput 在同事务内先按 tenant/message 唯一键判断重复；重复投递返回既有记录，不再追加控制事件。不能为同一 inbox 行建立第二个输入应用事件。
- 单消费者严格按 seq 处理。输入由 Router 解析入口和命令后，**只由 TaskRunner.bindInput 在这条事件的应用事务中绑定 session/run/input_role**，与后续状态和 applied 标记一并提交。接收插入 inbox 不是绑定点。
- 输入事件排在 completed 前，则绑定该旧 run 为补充；即使随后发送 steer 时它已结束，也只能提示未送达，不能新开任务。completed 排在输入前，则该输入按空闲状态成为新轮次。按本服务观察顺序，不假定飞书发送时间与 Codex 时间戳可比较。
- `/use`、`/new`、`/stop` 同样经过此顺序；绑定后记录不可变。异步完成只追加新事件，不能重路由旧消息。
- 缺少 root 等入口元数据时，Router 可以在事务外对队首事件做准备，解析期间不允许后续控制事件越过它；最长 5 秒，超时将该输入标为 failed/recovery_required 并提示重发，不事后按新状态补绑定。ACK、stdout 读取与进程清理继续进行。接受这一有界队首等待，不通过跳过队首破坏顺序。
- 调度和发送许可也按序入列。除上述有界入口准备外，消费者只做短同步事务，不等待模型、RPC 响应或用户交互。进程退出可立即关闭传输写入口，但 run 状态更新仍按序处理。

### 2.7 数据交互约定

```ts
type LarkInput = {
  tenantKey: string;
  messageId: string;
  senderOpenId: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  rootMessageId?: string;
  threadId?: string;
  mentionedBot: boolean;
  text: string;
};

type RunView = {
  runId: number;
  sessionId: number;
  project: string;
  cwd: string;
  state: string; // 由 run 状态和有效 requests 派生
  summary: string;
  progress: Array<{ itemId: string; text: string; state: string }>;
  pendingRequests: Array<{ id: number; text: string; commands: string[] }>;
  result?: string;
  error?: string;
};
```

跨模块只传必要值，不把飞书 SDK Client 或完整 Codex 原始通知传给渲染函数。当前
`src/codex/types.ts` 直接复用 `src/event/types.ts` 的 `XEvent` 作为 `CodexEvent`；
CodexRpcEngine 发布的协议事件载荷放在 `payload` 中。未知通知记录 method，不记录原始正文。

业务处理器以 EventDispatcher 的顺序执行短状态转换，不等待整轮任务或 RPC 响应；只有入口元数据准备允许 §2.6 的有界等待。网络操作在事务提交后启动，完成后重新入序。这样审批和 `/stop` 不会排在模型长任务之后。

## 3. 飞书接入与入口解析

详细边界以 [lark-integration-spec.md](05-lark-integration-spec.md) 为准。本章只保留与整体架构相关的摘要；实现时不要把当前代码里的命名视为强约束。

### 3.1 接入配置

- 以应用 Bot 身份使用 SDK，开启机器人能力及 `im.message.receive_v1` 长连接事件。
- 开通私聊接收、群消息接收、Bot 发消息，以及读取消息用于话题核对和投递核对的权限。
- 群聊必须申请能够接收群内普通消息的权限，不能只配置接收 @机器人的消息，否则“首次 @ 后自动续聊”无法实现。后台以 `im:message.group_msg`、`im:message.p2p_msg`、`im:message:send_as_bot`、`im:message:readonly` 对应能力核对实际权限清单。
- 服务启动时通过飞书 API 获取当前 Bot 的 `open_id` 并缓存在运行时，用于精确判断 mention；不配置 `LARK_BOT_OPEN_ID`，不用显示名称比较。仅移除消息中匹配该 Bot 的 mention 占位符，保留正文和其他 mention 的文字。
- 不配置 `LARK_OWNER_OPEN_ID`，不做单 owner 限制。所有能触达 Bot 的用户都可使用；私聊按 chat 隔离，群聊按话题隔离。
- `sender.sender_type` 不是用户类型时直接忽略；非文本输入不进入任务。

SDK 文档要求事件处理在 3 秒内完成。事件回调只做校验、本地字段提取、去重持久化和必要的内部事件投递，不调用 Codex、不执行任务、不渲染复杂卡片。父消息查询和群话题 root 解析在入口解析阶段完成；接收阶段不猜测或绑定目标 run。

磁盘写入失败必须让回调失败，不能先确认接收再丢消息。实施时验证 SDK 对回调失败的响应及平台重推；服务将持久化失败视为不可用并退出，不继续承接新任务。

### 3.2 LarkTrigger 与入口键

Lark 层把可触发业务处理的消息归一化为 `LarkTrigger`。私聊触发使用 `p2p_message`，群话题触发使用 `group_topic_message`；Codex 会话仍由后续业务路由决定。

- 私聊 trigger key：`tenant:{tenant_key}:p2p:{chat_id}`。
- 群话题 trigger key：`tenant:{tenant_key}:group:{chat_id}:root:{root_message_id}`；`thread_id` 仅作为别名索引，不与 `root_message_id` 混成同一字段。
- 群消息优先使用 `root_id`；根消息以自身 `message_id` 为 root。
- 只有 `thread_id` 时先查已记录别名；未找到则通过消息 get，必要时对该 thread 列表分页定位根消息。
- 只有 `parent_id` 时通过消息 get 解析其 root，并校验 chat 一致。解析失败保留待处理消息并提示入口无法确认，不能误归入“整个群的会话”。
- 群聊根消息只有 @Bot 才建立新话题触发；已存在话题内首次 @也绑定该话题原始 root。已经绑定 Conversation 的群话题后续普通文字也触发；未绑定且未 @Bot 的群消息忽略。首条仅 `/help`、`/projects` 等无任务命令不创建 Codex thread。
- 群输出使用 `message.reply({ message_id: root, reply_in_thread: true })`；保存返回的 `thread_id`。私聊用 `message.create`，接收类型为 `chat_id`。

输入与 Codex 控制事件统一按 domain_events.seq 排序；inbox.seq 仅为消息主键。不同源的投递时间不保证等于实际发送/执行时间，不使用平台时间戳重排已接受事件。

### 3.3 命令解析

EventDispatcher 调用 MessageRouter 解析输入：`/new`、`/sessions`、`/use` 调用 SessionManager；普通任务文字由 TaskRunner 绑定再提交，审批、回答、停止、继续也调用 TaskRunner；查询类回复由 Store 保存领域快照，提交后由 LarkTransport worker 调用 LarkCardRenderer。Router 不自行消费另一队列，也不直接调用 Codex。

只解析完整首 token 的 `/command`；正文仅做两端空白处理，不把任务内容插入 shell。`/answer` 解析请求 ID、问题 ID 后，将剩余原文作为答案，保留空格与换行。未知斜杠命令直接返回用法，不送入模型。

`/status` 与主卡片都调用同一个 `buildRunView()` 和 `renderRun()`。按 spec 返回一次独立快照，使用 `command_reply` 投递记录；后续进展仍更新主卡片。两者没有独立状态或查询逻辑。其他查询命令也使用一次性展示卡片。

## 4. Codex 生命周期与 RPC 适配实现

### 4.1 子进程与协议

由 CodexAppServer 通过 `spawn(codexPath, ['app-server', '--stdio'], { shell: false, stdio: ['pipe','pipe','pipe'], detached: true })` 启动 Linux 子进程组；保持引用，不调用 `unref()`。继承现有 Codex 配置与认证，不传覆盖沙箱、审批或模型的参数。

CodexRpcEngine 将 stdout 以 UTF-8 流解码并按换行分帧，stdin 使用单个写入队列并处理背压；CodexAppServer 将 stderr 写入限量诊断日志。禁止把 stderr 合并进协议流。

本机协议使用 `{id, method, params}`、`{id, result}`、`{id, error}` 和 `{method, params}`；不擅自添加 schema 中不存在的必填 `jsonrpc` 字段。请求 ID 的数字与字符串类型必须保留，不能用字符串化值混淆两者。

初始化顺序：

1. CodexAppServer 为该次子进程生成 `server_epoch = randomUUID()`。
2. CodexRpcEngine 发送 `initialize`，`clientInfo={name:'dracula',version:'0.1.0'}`，`capabilities.experimentalApi=true`、`requiredHumanApproval=true`。
3. CodexRpcEngine 收到成功响应后发送 `initialized` notification，CodexAppServer 进入 ready，再允许业务 RPC。
4. 保留原始协议定义，生成 TypeScript 类型；只适配所需方法，不手写一套“类似”的 wire schema。

`requiredHumanApproval` 只声明能够承接 humanCommand 审批，不改变现有审批策略。请求响应超时默认 30 秒；任务本身不设 30 秒超时。握手失败不接收可执行任务；stdout EOF 表示进程通道失效，不做 stdio 重连。

### 4.2 方法与字段映射

| 业务动作             | 协议方法                                 | 关键参数 / 处理                                                        |
| -------------------- | ---------------------------------------- | ---------------------------------------------------------------------- |
| 第一次实际执行       | `thread/start`                           | `cwd`、`ephemeral:false`；成功后先持久化 thread ID，再发任务           |
| 已有会话载入         | `thread/resume`                          | 仅传 `threadId`，核对返回 cwd；不覆盖原指令及权限                      |
| 新轮次或确认后的继续 | `turn/start`                             | `threadId`、文本 `input`、`clientUserMessageId=operation.id`           |
| 执行中补充           | `turn/steer`                             | `threadId`、`expectedTurnId`、文本 `input`、新的 `clientUserMessageId` |
| 停止                 | `turn/interrupt`                         | `threadId`、当前 `turnId`；响应不等于已结束                            |
| 状态核对             | `thread/read`                            | `includeTurns:true`；完整性不足时分页补读                              |
| 历史补读             | `thread/turns/list`、`thread/items/list` | 使用返回的游标，不以一次响应为空认定任务不存在                         |

`clientUserMessageId` 用于与历史 `userMessage.clientId` 关联，**不是已经验证的服务端幂等保证**。同一个 turn 不能并发发送两条 steer；每个 session 的补充请求按顺序发出，其他 session 不受阻塞。

thread 在首次执行时才创建；`/new` 仅创建本地 session。`thread/start` 响应丢失时尚未发送 `turn/start`，不得用未确认的 thread 启动任务；重新建立空 thread 可能遗留空会话，但不会重发原任务。已有 thread 无法恢复时，session 标记 `unavailable`，不新建替代历史。

### 4.3 通知投影

| 通知                                | 更新内容                                                                                                               |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `turn/started`                      | 核对当前 start operation 后绑定 turn ID；已请求停止则保持 stopping 并发起 interrupt，否则进入 running；可早于 RPC 响应 |
| `turn/plan/updated`                 | 以最新计划替换阶段视图                                                                                                 |
| `item/started`、`item/completed`    | 按 item ID 更新工具动作及状态；completed 内容覆盖 delta 缓冲                                                           |
| `item/agentMessage/delta`           | 只进入内存缓冲；普通进展定时合并                                                                                       |
| `item/commandExecution/outputDelta` | 保留有界尾部摘要，不在数据库逐片追加日志                                                                               |
| `turn/completed`                    | 采用 turn 的 `completed/interrupted/failed` 实际状态，定格结果并释放目录                                               |
| `serverRequest/resolved`            | 对应交互请求置为 resolved；不再接受回复                                                                                |
| `thread/status/changed`             | 核对辅助信息，不替代 turn 的终态                                                                                       |

只渲染公开 agent 消息、计划、工具动作和结果；丢弃 reasoning 类通知。最终正文优先来自完整的 `agentMessage` 且 phase 为 `final_answer`；旧字段缺失时取该 turn 最后的完整 agent 消息。若 items 不完整，先分页补齐，不能用被截断的进展缓冲当最终正文。

通用 `error` 通知可能是可恢复错误；只有明确终态或核对结果才释放目录。模型输出的文字不能直接改变审批记录或调度状态。

turn 绑定以当前 `runs.start_operation_id`、该 operation 的 epoch/thread、发送证据和已知 turn 基线为依据，不以 run 必须为 starting 为条件。start operation 已 sending/uncertain 且候选 turn 不属于 baseline 时，starting、stopping、uncertain 都允许确认归属；绑定写 operations.bound_turn_id 和 runs.codex_turn_id。停止意图独立保存为 stop_requested，收到 started 不能清除它。

通知没有 operation ID 时，只允许在该 thread 唯一待确认 start 上关联新的 turn；候选歧义则 read 核对，不猜测。prepared/cancelled 的 start 不得关联未发送的执行；旧 turn、旧 epoch 不覆盖新尝试。迟到 RPC 成功响应和 started 通知重复确认同一 turn 是幂等操作；若 stop_requested=1，绑定后立即安排 interrupt，不等待缺失的 start 响应。

### 4.4 服务端请求

服务端请求是反向 RPC，响应必须复用其原始 `id`，不能调用虚构的 `approval/respond` 方法。

| method                                  | `/approve`                                            | `/deny` / 回答                                                  |
| --------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------- |
| `item/commandExecution/requestApproval` | `{decision:'accept'}`，须在 availableDecisions 中允许 | `{decision:'decline'}`；如只支持取消则使用明确展示的 cancel     |
| `item/fileChange/requestApproval`       | `{decision:'accept'}`                                 | `{decision:'decline'}`                                          |
| `item/permissions/requestApproval`      | 原请求中的权限集合，`scope:'turn'`                    | `{permissions:{},scope:'turn'}`                                 |
| `item/tool/requestUserInput`            | 不适用                                                | 收集 answers 后回复 `{answers:{[questionId]:{answers:[text]}}}` |

不发 `acceptForSession`、策略 amendment 或 session scope 的扩大授权。没有可用单次同意选项时，卡片说明原因，拒绝 `/approve`，仍允许拒绝或停止。

澄清按 `isBlocking` 决定是否进入等待状态。多问题先逐个保存答案，全部有效后一次回复原 RPC；后到的同题答案不得覆盖先到答案。

MCP `mcpServer/elicitation/request` 的简单 form 可复用 `/answer`，字段名作为问题 ID，按 requestedSchema 校验 string/boolean/number/enum 并组成 content，返回 `{action:'accept',content}`。URL、设备认证、复杂嵌套表单及 `isSecret` 输入不伪装成普通文字审批：明确提示需在 devbox 完成相应认证/配置，按对应协议 decline/cancel。不把密钥征集到群聊。该限制须在工具接入联调中确认，不承诺“所有 MCP 交互均已支持”。

首版不注册客户端 dynamic tools，不实现远程登录令牌刷新。收到未适配的反向请求，返回明确协议错误或该方法定义的拒绝结果并展示原因，不能无限挂起或默认同意。旧版 `execCommandApproval/applyPatchApproval` 不作为本次版本适配路径。

## 5. 状态、调度与关键流程

### 5.1 状态模型

`runs.state` 保存执行状态：

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> starting: 取得目录执行位置
  starting --> running: 确认 turn 已开始
  starting --> failed: 确认未启动的失败
  starting --> stopped: start 尚未发送时取消
  starting --> stopping: start 已发送后请求停止
  starting --> completed: 先收到明确完成证据
  starting --> uncertain: 提交结果不明
  running --> uncertain: 协议响应或状态不明
  running --> stopping: stop
  running --> completed: Codex completed
  running --> failed: Codex failed
  running --> stopped: Codex interrupted
  stopping --> stopped: 确认结束
  stopping --> completed: 已先完成
  stopping --> failed: 确认执行失败
  stopping --> uncertain: 无法确认
  uncertain --> running: 核对仍执行
  uncertain --> stopping: 停止意图保留并确认 turn
  uncertain --> completed: 核对已完成
  uncertain --> failed: 核对明确失败
  uncertain --> stopped: 核对明确停止
  queued --> stopped: 取消排队
  queued --> interrupted: 服务重启
  starting --> interrupted: 进程已清理
  running --> interrupted: 进程已清理
  stopping --> interrupted: 进程已清理
  uncertain --> interrupted: 进程已清理
  interrupted --> queued: 用户确认 continue
  interrupted --> stopped: 用户放弃
```

`waiting_approval/waiting_answer` 根据有效且 blocking 的 requests 派生展示。`interrupted` 保留 resume_from_state；`uncertain` 表示仍可能执行，继续占目录。stop_requested 独立于状态，跨 started/超时回调保留；仅显式确认的新执行尝试才可清除，普通事件不得清除。图中 uncertain -> running 仅适用于没有停止意图的情况。

目录键使用启动时的 `fs.realpath()` 结果，并在 session 中冻结。配置别名指向同一真实目录时共用队列。父子目录并非同一目录，不额外实现文件级锁。

私聊 `/new` 和 `/use` 在同一短事务内查询该 endpoint 所有 session 的 queued/starting/running/stopping/uncertain run，满足无未结束任务后才写当前选择。检查和更新之间不得 `await`。确认已停止的 interrupted run 不占目录，但仍阻止同一 session 通过普通文字另开一轮，须 continue 或 stop。

### 5.2 新消息到首次执行

```mermaid
sequenceDiagram
  participant F as 飞书
  participant L as LarkTransport
  participant D as SQLite
  participant E as EventDispatcher
  participant R as MessageRouter
  participant M as SessionManager
  participant T as TaskRunner
  participant X as CodexRpcEngine
  participant P as LarkCardRenderer
  F->>L: message event
  L->>E: dispatch(input.received)
  E->>D: 原子写 inbox + domain_events，取得 seq
  D-->>E: commit
  E-->>L: 已接受
  L-->>F: ACK
  E->>R: 按全序处理输入，准备入口后开启短事务
  R->>M: 解析或创建入口/session
  M->>D: 保存会话绑定
  R->>T: bindInput + submitBoundInput
  T->>D: 保存不可变绑定、run 和领域展示快照
  E->>D: inbox handled + 控制事件 applied，提交
  E-->>L: 提交后唤醒投递 worker
  T->>D: 调度取得 cwd，run queued -> starting
  T->>M: ensureThread(sessionId)
  M->>X: thread/start 或 thread/resume
  X->>E: thread RPC 响应入序
  E->>M: 应用 thread 结果
  M->>D: 保存 thread 关联
  E->>T: 安排可用 thread 的执行
  T->>D: 准备 operation
  E->>T: 按序执行发送许可，复查停止意图
  T->>X: turn/start，受检查的实际写入
  X->>E: RPC 响应 / 关键通知同步入序
  E->>T: 路由 thread/turn/epoch
  T->>D: 更新运行事实与原始展示快照
  E->>D: 控制事件 applied，提交
  E-->>L: run.updated 唤醒
  L->>D: 读取已提交快照及版本
  L->>P: buildRunView / renderRun
  P-->>L: 卡片 JSON 列表，或抛出渲染错误
  L->>D: 条件保存渲染结果或 render_error
  L->>F: send/patch 最新卡片
  F-->>L: message ID / API 结果
  L->>D: 保存投递结果
```

TaskRunner 的调度循环取 `queue_seq` 最小者，事务尝试把 queued 改为 starting；目录唯一索引防止误并发。取得位置后由 SessionManager 确保 session 对应的 thread 可用，再由 TaskRunner 发起 turn。卡片网络投递不位于任务执行的关键路径。

排队输入来自已绑定到同一 run 的 inbox 行，按 arrival_event_seq 组合为多条文本 input，标注发送者和消息 ID。每次 start/steer 均通过 operation_inputs 记录该次携带的所有消息及顺序；不能只保存单个 source_message_seq。发送者标签仍是用户内容，不提升为系统指令。冻结 start 输入后新绑定的消息单独作为 supplement，不能悄悄改写已 prepared 的参数。

### 5.3 执行中补充与完成竞争

1. 唯一绑定点是 EventDispatcher 应用 input.received 的事务；TaskRunner 保存 endpoint/session/run/input_role 和 bound_at。该绑定不能被之后的 Router 调用、终态或当前会话切换重写。
2. 对 `input(seq=41) -> completed(seq=42)`，第 41 项必须先绑定旧 run。第 42 项使旧 run 完成后，未发送的补充仍属旧 run，提示“未送达，请重新提交”，不得建新 run。反向顺序 `completed(41) -> input(42)` 才允许新轮次。
3. 发送 steer 前在统一队列复查该已绑定 run、turn、停止意图与 operation 状态。若它已终态，取消 prepared 操作并保留消息，提示未送达；不重绑定。若明确 turn 不匹配/结束则记录 rejected，行为相同。
4. steer 超时记录 uncertain，通过 operation.id 对应的 clientUserMessageId 核对历史；没有匹配记录不等于确定未接收。
5. 同一 session 的补充发送保持顺序，但只等待结果的异步完成，不占用 EventDispatcher 的控制消费者。停止事件可以先处理；恢复时逐条核对输入，见 §5.7。

### 5.4 多人审批竞争

```mermaid
sequenceDiagram
  participant X as CodexRpcEngine
  participant E as EventDispatcher
  participant C as TaskRunner
  participant D as SQLite
  participant L as LarkTransport
  participant P as LarkCardRenderer
  participant R as MessageRouter
  participant F as 群话题
  X->>E: codex.request 入序
  E->>C: requestApproval
  C->>D: 保存 epoch + 原始 id + 请求范围
  C->>D: 同事务保存请求 R42 的展示快照
  E-->>L: 提交后唤醒投递 worker
  L->>D: 读取展示快照
  L->>P: renderRun
  P-->>L: 卡片 JSON
  L->>F: 更新卡片
  F->>E: 成员甲输入经接入层入序
  E->>R: /approve R42
  R->>C: approve(endpoint, R42, actor)
  C->>D: pending -> responding，写 actor 和 response
  D-->>C: changes = 1
  C->>X: 原始 id 的 RPC response
  F->>E: 成员乙输入经接入层入序
  E->>R: /deny R42
  R->>C: deny(endpoint, R42, actor)
  C->>D: 尝试 pending -> responding
  D-->>C: changes = 0
  C-->>R: 返回请求已处理
  R->>D: 保存命令回复原始快照
  E-->>L: 提交后唤醒投递 worker
  L->>D: 读取回复快照
  L->>P: renderReply
  P-->>L: 回复卡片 JSON
  L->>F: 提示请求已处理
  X->>E: codex.notification 入序
  E->>C: serverRequest/resolved 或后续状态
  C->>D: resolved，刷新卡片
```

审批 CAS、答案唯一约束及命令 inbox 状态在同一事务提交。请求属于当前 endpoint、session 和活动 epoch 才能响应。socket 写入成功只代表 response 已交给管道，记录为 sent；服务端 resolved 或对应执行进展用于确认，不虚构第二次 RPC ACK。

### 5.5 启动期间停止与发送检查

`/stop` 由 TaskRunner 在控制事件事务中先设置 stop_requested=1，再按操作的实际提交阶段处理：

| 当时的 start 操作                      | TaskRunner 动作                                               | 目录占用                       |
| -------------------------------------- | ------------------------------------------------------------- | ------------------------------ |
| 尚无 operation，包括 ensureThread 在途 | run -> stopped；迟到的 thread 结果只保存关联，不发起 turn     | 释放，前提是没有其他已发送执行 |
| prepared，尚未发送                     | CAS prepared -> cancelled；run -> stopped；相关补充不再发送   | 释放                           |
| sending / uncertain，尚无 turn ID      | run -> stopping/uncertain，保留 start_operation_id 等关联证据 | 继续占用                       |
| 已确认活动 turn ID                     | run -> stopping，准备并发送 interrupt                         | 收到实际终态前不释放           |
| 已收到明确终态                         | 保留真实 completed/failed/stopped；不覆盖成假停止             | 已释放                         |

started 或成功响应到达后，无论当前 run 是 starting、stopping 还是 uncertain，都按 §4.3 关联规则确认 turn。stop_requested=1 时保持 stopping，马上提交 interrupt；重复确认不能生成重复 interrupt，使用同一个未结束的中断操作。

**出站最后检查**：线程载入回调、队列唤醒、RPC 回调和 stdin drain 均不能直接发送旧闭包里的 turn/start 或 steer。它们只追加 `operation.send` 控制事件，TaskRunner.trySendOperation 在该事件的位置重读 run、epoch、当前 start_operation_id 和 operation.state。对 start/steer 要求尚未停止且目标有效；失败则取消 prepared，不发送。

只有管道可接收且上述检查通过时，才在事务中将 prepared 改为 sending，并在提交后的同一同步调用栈把帧交给 stdin.write，中间没有 await 或未检查的客户端写队列。`write()` 返回 false 仍代表已交给流，归类 sending；后续操作等 drain 后重新入序并复查。stop 先入序则帧不发送，send 先入序则 stop 按可能已执行处理中断；interrupt 不受 stop_requested=1 的禁止条件限制。

30 秒无法确认停止时 read 核对；不能为了停止单个任务杀掉承载其他会话的 app-server。

### 5.6 载入与启动失败的收尾

SessionManager 只报告会话载入结果并维护 session 可用性；**所有 run 终态和目录释放都由 TaskRunner 执行**。载入结果同样入 EventDispatcher，不能在 promise catch 中另行改状态。

| 错误 / 证据                                                | SessionManager                         | TaskRunner 收尾                                                                             |
| ---------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------- |
| thread/resume 明确不存在或不可访问，尚未发 turn/start      | session -> unavailable                 | starting -> failed，取消未发操作，保留输入及错误，释放目录并调度下一项                      |
| 返回 cwd 与冻结 cwd 不一致，且核对无活动执行               | session -> unavailable                 | 同上；不使用错误目录继续执行                                                                |
| 首次 thread/start 明确失败，尚无 turn/start                | 保留本地 session，按是否可重试记录错误 | run -> failed，释放目录；不会自动换配置重试任务                                             |
| ensureThread 超时/连接失败，已有 thread 是否在执行无法确认 | 保留关联和错误                         | 若确认没有提交/恢复任何执行则 failed；否则 uncertain，保留目录直到核对                      |
| turn/start 明确返回“未创建执行”的拒绝                      | session 一般不变                       | starting -> failed；如 stop 已先处理且确认无执行则 stopped；operation -> rejected，释放目录 |
| turn/start 已 sending 后超时、连接中断或模糊内部错误       | session 不因单次 RPC 超时被删除        | operation/run -> uncertain，保留目录；查历史或清理进程后收尾                                |
| started/已接收证据先到，之后收到错误                       | 不变                                   | 不将它当作启动前失败；以对应 turn 实际状态核对，避免提前释放                                |
| run 已被停止后载入失败/成功才返回                          | 更新会话关联或可用性即可               | 保留 stopped，不恢复 starting，不发送新 turn，也不重复释放                                  |

每个失败收尾事务同时记录 operation 结果、run 终态、错误及原始展示快照。数据库部分唯一索引随状态退出占用集合自动释放 cwd；调度唤醒在提交后入序。读历史发现未完成的旧 turn，或 thread/resume 可能触发恢复时，不适用“确认未启动”的失败分支。

### 5.7 恢复时逐条处理未送达输入

恢复不能只发送通用续跑语句。TaskRunner 对目标 run 的每条已绑定 initial/supplement，按 arrival_event_seq 结合 operation_inputs、operations 和 Codex clientId 证据生成输入清单：

| 输入分类     | 判定                                                                                    | `/continue` 行为                                                      |
| ------------ | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| 确认已接收   | 对应 start/steer 成功响应，或历史出现对应 operation.id 的 clientId                      | 不作为未送达消息重发，使用已有上下文                                  |
| 确认未发送   | 没有关联操作，或只有 prepared/cancelled；或明确保证未接收的 rejected 且没有其他不明尝试 | 在用户确认继续时，按原顺序原文纳入恢复输入，并写入新 operation_inputs |
| 提交结果不明 | 任一 sending/uncertain 尝试尚未排除；历史缺失/不完整不能证明未收到                      | 保持待确认，展示具体消息和原因；不越过它续跑，也不自动重发            |

多次尝试优先排除仍可能执行的重复尝试；不能仅因另一次 accepted 就忽略一次不明提交。新恢复 operation 的输入顺序是“明确的恢复说明 + 逐条未送达原文”，不能把“只分析，不修改文件”等约束总结掉，也不能只发送通用“继续”。恢复说明要求先遵守这些新增约束再决定后续动作；此前已产生的副作用仍无法回滚。

- 旧 turn 已中断且上下文可读：确认后在原 thread 新开 turn，合并未送达输入；新 operation ID、输入映射和 start_operation_id 在同事务准备，旧操作保留。
- 原任务确认从未开始：确认后提交原 initial 输入及未送达补充，不重复加入相同 inbox 消息。
- 旧 turn 仍在运行：只接回监控；有确认未送达约束时将它们准备为一次 steer，确认送达前不能宣称约束已生效。停止意图仍存在则优先 interrupt。
- 旧 turn 已完成：回填最终结果；逐条提示未送达补充未参与此次执行，要求重新提交新任务，不能悄悄把它们作为新的 run 执行。
- 仍有不明补充：显示待核对清单并暂停恢复；用户可在确认执行已停止后用 `/stop` 放弃旧任务，再明确重提任务及约束。普通 `/continue` 不代表自动忽略不明输入。
- 中断前已入库但未经过绑定的消息不猜测目标，提示重新提交；已绑定消息绝不改归属。主动 `/stop` 取消的 run 不会被自动续跑。

## 6. 数据库设计

以下为 v1 目标数据库设计，尚未有完整可执行 DDL 文件。当前已实现的 SQLite STRICT DDL 位于 [src/store/schema.ts](src/store/schema.ts)，仅包含 `control_events`、`inbox`、`sessions` 三张表；目标中的 `domain_events` 对应当前 `control_events`。所有时间为 UTC epoch 毫秒。展示 ID 使用 `S<整数>`、`T<整数>`、`R<整数>`；内部 Codex ID 与展示 ID 分离。

### 6.1 表与关系

```mermaid
erDiagram
  endpoints ||--o{ sessions : contains
  sessions ||--o{ runs : owns
  endpoints ||--o{ inbox : receives
  runs ||--o{ inbox : consumes
  runs ||--o{ operations : submits
  domain_events ||--o| inbox : orders
  operations ||--o{ operation_inputs : contains
  inbox ||--o{ operation_inputs : included_in
  runs ||--o{ requests : awaits
  requests ||--o{ request_answers : collects
  endpoints ||--o{ deliveries : receives
  runs ||--o{ deliveries : renders
```

| 表                 | 核心字段与用途                                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `endpoints`        | tenant/chat/root 唯一入口；thread 别名；当前 session 指针。复合外键禁止指向其他入口的 session                                                  |
| `sessions`         | endpoint、项目名、冻结后的 cwd、Codex thread ID；不保存模型聊天历史                                                                            |
| `domain_events`    | 输入、Codex 关键事件、RPC 结果、发送许可的统一序号、process/server epoch、待应用载荷与应用标记；不存逐 token 日志                              |
| `runs`             | 调度状态、queue_seq、当前 turn ID、start_operation_id、stop_requested、恢复来源状态、原始事实快照和最终正文                                    |
| `inbox`            | message 唯一键、arrival_event_seq、sender、原始输入、不可变的 session/run/input_role/bound_at、处理状态                                        |
| `operations`       | 提交阶段含 cancelled；当前尝试的 turn 基线与绑定结果；operation ID 对应 clientUserMessageId                                                    |
| `operation_inputs` | operation 到原始 inbox 输入的多对多关系及输入序号；支持合并启动、补充及恢复尝试的逐条核对                                                      |
| `requests`         | 服务端反向 RPC，按 epoch + 原始 ID 唯一；请求范围、预备响应、响应者和状态                                                                      |
| `request_answers`  | request + question 唯一，保障每题首个有效答案生效                                                                                              |
| `deliveries`       | desired_snapshot_json/desired_revision 为原始展示意图；rendered_json/revision/state/error 为独立渲染结果；另存网络投递版本、UUID 和 generation |

群话题 endpoint 只在首次建立时创建一个 session，此后不接受 `/new`。私聊 endpoint 可以有多个 session，通过 `current_session_id` 选中。绑定检查和插入处于同一事务。

operations.source_message_seq 仅记录触发操作的消息（例如 `/continue`）；实际携带哪些 initial/supplement 必须以 operation_inputs 为准。数据库触发器要求被携带输入已绑定到同一个 run，不能混入命令或其他会话的约束。

`view_json` 存有界领域事实，不是卡片 JSON；final_text 存结果。展示快照由 Store 用 SQLite json_object/json_group_array 从已验证的标量和 JSON 列构造，保存状态、进展事实、请求内容与结果，不执行 JS 格式化、组件拼接或分片逻辑。暂存失败若为磁盘/SQL 故障，按持久化故障处理；它不属于可以吞掉的渲染异常。

所有结构变更仍是未部署的 v1 设计 DDL，user_version 保持 1；没有对已有运行库执行迁移。domain_events 应用后的大载荷可清空，已 ACK 未应用载荷不可清空。原始 stdout/stderr 和全量 token 日志不落库。

### 6.2 约束与事务

| 约束                                   | 实现                                                                                     |
| -------------------------------------- | ---------------------------------------------------------------------------------------- |
| 一条飞书消息仅入库一次                 | `UNIQUE(tenant_key,message_id)`；事件 ID 辅助诊断，不作为唯一业务键                      |
| 输入和 Codex 控制事件不互相越过        | 唯一消费者读取 domain_events 最小 pending seq；消息与对应事件同事务插入                  |
| 已绑定输入不能变成其他任务             | inbox_binding_immutable 触发器阻止修改 bound_at 非空行的 endpoint/session/run/input_role |
| 一个 session 只有一个未结束/待恢复 run | `runs_one_open_per_session` 部分唯一索引                                                 |
| 一个 cwd 只有一个占用者                | `runs_one_owner_per_cwd` 覆盖 starting/running/stopping/uncertain                        |
| 私聊任务期间不能切换                   | `BEGIN IMMEDIATE` 中查询 endpoint 下所有 run，再修改 current_session                     |
| 同一请求只发送一次决定                 | `UPDATE requests ... WHERE state='pending'`，检查 changes=1                              |
| 同一问题只接受一个答案                 | `PRIMARY KEY(request_id,question_id)`，插入前校验问题存在与答案格式                      |
| 同一业务结果只创建一个投递项           | `deliveries.dedupe_key` 唯一，例如 `run:12:main`、`run:12:part:2`、`msg:om_x:reply`      |

SQL 事务中不允许 HTTP、RPC、文件读写或 `await`。先持久化意图，再执行外部操作，最后持久化结果；不宣称 SQLite 与飞书/Codex 之间存在分布式事务。

使用 `WAL + synchronous=FULL + foreign_keys=ON`。数据库位于本地磁盘 `.data/dracula.sqlite`，不放 NFS。迁移由 `PRAGMA user_version` 管理，启动时完成；遇到更高版本数据库直接退出，禁止自动降级。

首版不自动清理去重键和未解决记录。暂不提供在线备份功能；备份须停服务后复制数据库及必要的 Codex 历史，不能只恢复桥接 DB 就假定 thread 仍可恢复。

## 7. 故障窗口与一致性

### 7.1 Codex 操作日志

每个有执行影响的客户端 RPC 使用 `prepared -> sending -> accepted/rejected/uncertain`，另有 `prepared -> cancelled`：

1. 事务创建 prepared，完整保存参数及 operation_inputs，冻结这次尝试携带的消息；start 操作登记 runs.start_operation_id。
2. 由按序入列的发送许可执行 §5.5 最后检查；取消则 cancelled，通过则 sending 并立即交给管道。
3. 调用方通过 promise 接收 RPC 响应或超时，将业务结果 dispatch 后再应用；进程退出事件仍直接入序。成功 accepted，明确未接收 rejected，结果不明 uncertain。任何迟到结果都不能清除 stop_requested 或重新绑定输入。

进程若在第 2 步之后、第 3 步之前崩溃，无法仅凭本地记录判断是否已执行。恢复通过 thread/turn/items 中的 ID 与 `userMessage.clientId` 核对；没有证据就保持待确认，不将超时当作未送达。

| 崩溃位置                                   | 恢复方式                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| inbox/control event 已提交，尚未应用绑定   | 旧 input 及事件标记 recovery_required，提示重新提交，不按恢复后的当前选择补绑定；没有已完成事务就没有绑定证据 |
| run/投递意图已提交，inbox 已 handled       | 重画状态；run 转 interrupted，排队任务也不自动重启                                                            |
| operation prepared/cancelled，尚未 sending | 按 operation_inputs 归为确认未发送；中断任务显式继续时合并原文，主动停止的任务不自动续跑                      |
| operation sending，响应丢失                | 历史核对，不盲重试；已确认终态则回填                                                                          |
| 审批 responding/sent，确认丢失             | 同 epoch 核对 resolved/执行状态；新 epoch 原请求过期，不重放同意                                              |
| 卡片发送成功、保存 message ID 前崩溃       | 使用同 UUID 重试/核对，不能换 UUID 直接再发                                                                   |

启动扫描先隔离旧 process_epoch 的 pending 事件：用户命令和发送许可不重放；旧 Codex 事实载荷仅作为恢复核对证据，不能当作新 epoch 的活动事件。已绑定 supplement 保留原 run，通过 operation_inputs 逐条分类；未绑定消息提示重新提交。只读帮助可以重新生成回复。旧事件移为 recovery_required 后才消费新进程的事件，不能用不同 FIFO 绕过尚未处理的旧记录。

### 7.2 进程恢复

- `LarkTransport` 断线：由 SDK 重连；Codex 继续执行，卡片投递留在数据库，不中断任务。
- app-server 意外退出：CodexAppServer 发布 unavailable，SessionManager 失效载入标记，TaskRunner 暂停调度并保持目录占用；CodexAppServer 清理子进程组后发布 exited，TaskRunner 将相关 run 改为 interrupted、请求置 expired。清理无法确认时保持 uncertain，CodexAppServer 不启动替代实例。
- CodexAppServer 自动重启采用 1/2/4/8/16/30 秒退避；只重启进程。TaskRunner 收到新 epoch 的 ready 后只恢复接收新任务和调度资格，不自动恢复旧任务。
- Node 服务重启：先执行恢复扫描，再启动接收和调度；未完成旧任务保持待确认，新消息可以建立其他会话或排队。
- 新收到的活动 Codex 事件必须属于当前 epoch；旧载荷只能走显式恢复核对。旧异步回调不能直接写新实例状态，结果统一经 EventDispatcher 校验。

正常退出先停止飞书接收并在 EventDispatcher 提交 shutdown 控制事件，禁止新调度但继续消费 Codex 终态与停止所需事件；TaskRunner 中断已知活动 turn，最多等待 10 秒，再调用 CodexAppServer.stop() 清理进程组。确认 turn/进程终态后才释放占用，随后停止 LarkTransport 投递 worker、保留未完成投递记录，再关闭队列、订阅与数据库；不能先停止整个队列再等待它处理退出事件。LarkCardRenderer 无生命周期管理。

## 8. 卡片渲染与投递

### 8.1 渲染实现

业务事务只提交 desired_snapshot_json 和 desired_revision。LarkTransport 的投递 worker 读取已提交快照，在事务外调用 LarkCardRenderer.buildRunView/renderRun；Renderer 返回完整卡片列表或抛出错误。输出使用 Card 2.0，共享 default 宽度，关闭 streaming mode。

渲染成功后，由 LarkTransport worker 用 generation/revision 的 CAS 保存 rendered_json 和 rendered_revision；只有版本仍匹配才生效。任一视图构建、字符处理、分片或卡片校验抛错，由 worker 将 render_state 置 failed、记录 render_error，Renderer 自身不写任何状态。原始快照及已提交 run 状态保持不变；新快照版本或 `/status` 可触发重试，失败版本不能标记已发送。不要在业务事务 catch 中运行“降级渲染”。

Renderer 先在内存中完整生成最终结果的所有分片并返回；LarkTransport worker 收到完整结果后才一次性保存续卡投递记录，错误时不先发半份正文。主快照使用稳定的版本和来源 run，新的恢复进展不能被旧渲染结果覆盖。

- header：任务摘要和状态；蓝色执行、橙色等待、绿色完成、红色失败、灰色停止/中断。
- `column_set` 的两个 weighted column 展示会话/项目和状态信息。
- 独立 markdown 区域展示阶段进展、待处理请求和最终结果；无 button/form。
- 进展默认保留最近 8 个动作，每项显示最多 300 字；审批操作和授权范围不能用截断后的摘要代替完整内容，超长时追加请求详情卡。
- 生成后的单卡 JSON 采用 20 KiB 应用预算，按 UTF-8 字节计算。此值是保守应用限制，不宣称等于平台上限；真实接口限制更低时收紧预算。
- 最终正文优先按段落切分；超长段按 Unicode 码点切分。代码围栏在每张续卡闭合并在下一张重开；所有内容有连续编号，正文不丢字。
- 视图中的文本只能成为文本组件内容，不能直接作为卡片 JSON 或回调配置。对原始 `<at>` 等平台指令做转义，避免模型输出触发群通知。

### 8.2 更新与重试

本节全部由 LarkTransport 的投递 worker 实现，LarkCardRenderer 不参与调度。每个 delivery 只有一个在途请求。普通更新按 2 秒 trailing throttle 合并；关键状态设置立即待投递，但不越过已有在途更新。内存中每 100 ms 检查可投递项；全局初始发送速率上限 5 请求/秒，按平台反馈退避。

业务变化只更新 desired_snapshot_json/desired_revision 并将 render_state 置 pending。只有 rendered_revision=desired_revision 且 render_state=ready 的版本才可新发；发送前冻结 rendered_json 到 sending_json/sending_revision。在途网络请求继续按其冻结内容核对，成功只推进至发送版本；新版本需先渲染，不能误标已送达。忽略旧 generation 的回调，过期的渲染 CAS 不会覆盖较新快照。

- 首次发送：持久化 `send_uuid` 后使用 message create/reply；主卡唯一键为 `run:<id>:main`。
- 后续更新：通过 message ID 调用 patch，全量替换卡片内容。API 返回的 `code` 必须为成功；HTTP 200 本身不足以判定成功。
- 429、5xx、网络异常：按 Retry-After 或 1/2/4/8/16/30 秒上限加随机抖动退避，只保留最新更新。
- 权限或卡片格式错误：标记 failed、记录错误；不无限重发。`/status` 可以触发对最新投影的重新投递。
- 原卡已删除或明确不可更新：generation 加一，生成新 UUID，发送替代卡；不能把限流误判为原卡失效。

SDK create/reply 暴露 UUID 字段，但幂等有效期必须通过平台文档/联调确认，不能当成永久去重。发送结果不明时保留原 UUID 和 sending payload；在有效期内重试同一请求。超期或平台无法返还消息 ID时，使用 get/list 查询该入口时间范围内的 Bot 卡片，按卡片尾部 `D<deliveryId>-G<generation>` 标记核对。找不到也不立即换 UUID 重发，保留 uncertain；用户查询可收到新的显式状态快照。

patch 超时不并发发送下一版；先 get 核对卡片中的版本标记。仅一次读回不足以证明超时写请求已结束：若原调用随后明确成功，可继续更新；仍无法确认时冻结该消息，30 秒核对期限后为最新状态创建替代卡片并切换 generation，不再向旧消息提交新版本。旧请求即使迟到，也不会覆盖新主卡。此过程不阻塞 Codex，最终卡片再读回核对。

## 9. 配置与运行

配置文件默认 `config.json`，进程凭证来自环境变量；`.env` 仅用于本地启动，不写入数据库。

```json
{
  "defaultWorkspace": "/absolute/path/assistant",
  "databasePath": "/absolute/path/dracula.db",
  "projects": [{ "name": "dracula", "workspace": "/absolute/path/dracula" }],
  "codexTransport": "stdio"
}
```

必需环境变量为 `LARK_APP_ID`、`LARK_APP_SECRET`。可选 `DRACULA_CONFIG` 指定配置路径、`CODEX_BIN` 指定二进制、`DRACULA_DB` 指定 SQLite 路径，默认分别为 `./config.json`、PATH 中的 `codex`、`~/.dracula/dracula.db`；`config.json` 的 `databasePath` 优先于环境变量默认值。当前配置还支持 `codexTransport: "stdio" | "websocket"`，缺省为 stdio。不首版暴露额外调参面板。

启动顺序：配置/目录校验 → 数据库迁移 → 创建 EventDispatcher 及各模块 → 隔离旧进程未应用事件并恢复会话/run → 启动新进程的统一消费者（调度屏障仍关闭）→ Codex 握手 → 飞书接收 → 开启调度、渲染和投递。握手不依赖已开放调度；进程 ready 和应用级 ready 都满足才启动新任务。

生产使用 systemd user service，工作目录为项目根目录，命令使用固定 Node 绝对路径，设置 `Restart=on-failure`、`RestartSec=5`、`KillMode=control-group`、`TimeoutStopSec=20`、`UMask=0077`。用 `flock --nonblock --no-fork .data/service.lock <node> --env-file=.env dist/index.js` 包装启动，防止同一数据库的两个实例同时接收事件；`.data` 在启动前创建。

app-server 的独立进程组用于单独清理，systemd cgroup 用于 Node 异常退出后的整组兜底。不得让后台 Codex 子进程脱离服务管理。开发模式同样使用锁，不与生产实例同时连接同一个 Bot。

Pino 日志固定带 `endpointId/sessionId/runId/messageId/operationId/serverEpoch` 中适用的字段。记录连接变化、状态转换、队列等待、RPC 错误、卡片重试和 uncertain 数量；不完整打印任务正文、协议响应或认证信息。首版通过日志和 `/status` 诊断，不增加 HTTP 管理接口；现有 Express、ws 不进入本方案主链路，也不顺带清理依赖。

## 10. 实施顺序

| 阶段 | 交付物                                                                    | 验证出口                                                          |
| ---- | ------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 1    | 配置、SQLite migration、Store、EventDispatcher                            | 统一顺序、不可变绑定、订阅释放；业务事务无渲染和外部 I/O          |
| 2    | CodexAppServer 生命周期、CodexRpcEngine 的 stdio 协议与控制方法、生成类型 | 幂等启动/停止、双向 RPC、握手、反向审批、超时、EOF 与重启 epoch   |
| 3    | SessionManager 多会话管理、飞书入口归一化、inbox 与 MessageRouter         | 私聊切换限制、多人话题、会话关联恢复、重复消息与 root/thread 解析 |
| 4    | TaskRunner 的轮次状态、目录调度、steer、审批 CAS、stop/continue           | 同目录互斥、跨目录并发、执行结束竞争、异常恢复                    |
| 5    | 纯函数 LarkCardRenderer、LarkTransport 内部持久投递 worker                | 纯渲染无 I/O、渲染失败隔离、快照版本 CAS、节流与 API 重试         |
| 6    | systemd 部署说明和真实联调                                                | spec 的 A-01 至 A-14，及下面的故障注入场景                        |

不在开始时搭完整框架。先用模拟传输打通状态和事务，再接真实飞书及 Codex；首版测试使用 `node:test` 和 `node:assert/strict`，不新增测试框架。

## 11. 验证方案与已知验证边界

### 11.1 自动化验证

以下五组为本轮设计修订的必测回归，不能只测试两个模块各自 FIFO：

| 对应问题        | 可控执行顺序                                                                      | 断言                                                                                                                |
| --------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| P1 输入归属     | 暂停统一消费者，先入 input 再入 completed；恢复消费。另测反向顺序                 | 前者绑定旧 run 且不得新建 run，后者才新建轮次；绑定字段不可改；入口解析延迟不允许 completed 越过                    |
| P1 启动中停止   | stop 在 prepared 时发生；另测 sending -> stop -> started，丢弃 start RPC 响应     | 前者 cancelled 且 stdin 没有执行帧；后者绑定 turn、保留 stopping 并生成一次 interrupt；迟到线程载入回调不能复活任务 |
| P1 补充恢复     | 已接收 initial，未发送“只分析，不修改文件”，另有 sending 结果不明输入             | 未发约束原文进入确认后的恢复 input；不明输入阻止自动续跑，历史没查到不能当作未发送                                  |
| P2 启动失败收尾 | resume 不存在、cwd 错误、明确拒绝 start，以及 start 超时对照                      | 明确无执行者 failed 并允许同 cwd 下一项 starting；超时保留 uncertain 和目录；已停止的 run 不被迟到失败改写          |
| P2 渲染隔离     | completed 状态/快照提交后，让视图构建、分片、渲染分别抛错；再用旧版本渲染结果回写 | run 保持 completed、目录已释放、原快照仍在；只记录 render_error；过期渲染 CAS 更新零行                              |

- **数据库**：重复 message 插入失败；同 session 两个 open run、同 cwd 两个 owner 被唯一索引拒绝；不同 cwd 可同时占用；审批条件更新和答案唯一键只允许一个赢家。
- **SessionManager**：多会话入口隔离、当前会话选择、私聊运行期间 `/use` 限制、群话题唯一绑定、并发 ensureThread 合并、恢复仅重建关联而不执行任务。
- **TaskRunner**：两名成员同时提交、starting 时 `/stop`、steer 与 completed 同时到达、审批竞争、等待审批时目录释放规则、重启前 pending 任务不自动重放。
- **EventDispatcher 有序分发 / MessageRouter**：输入、RPC 结果和终态统一排序，绑定与事件 applied 同事务；崩溃前已 ACK 未应用的消息不猜测目标；所有回调不得绕过消费者写业务状态。
- **事务协作**：业务事实与原始展示快照同事务，事务内没有 LarkCardRenderer 调用；失败时不发布通知或执行 RPC，重复消息不重复创建会话或任务。
- **EventDispatcher 观察通知**：类型化载荷、发布顺序、嵌套事件不重入业务事务、监听器异常可见、重启不重复订阅、dispose 后不回调；丢失 inbox/投递唤醒后扫描仍能处理持久化记录。
- **CodexAppServer 生命周期**：并发 start 只生成一个子进程，重复 stop 安全，启动失败不 ready，异常退出清理后才重启，停止后不再触发退避重启，旧 epoch 调用与事件失效。
- **CodexRpcEngine**：任意 chunk 边界的 JSON 行、中文字符拆包、通知先于响应、数字/字符串 request ID、背压、stderr 杂音、反向请求 pending、超时后迟到响应、旧 epoch 回调；业务模块只通过该组件执行 RPC 控制。
- **LarkCardRenderer**：无 Store/SDK/EventDispatcher 依赖；相同输入输出一致、不修改入参；布局、转义和超长正文分片正确，审批范围不被摘要截断。
- **LarkTransport 投递 worker**：用可控时钟输入 100 个 delta，仅合并更新；Renderer 异常仅记录展示错误，不回滚业务事实；快照/渲染/发送版本分别校验，限流和重试不重跑任务。
- **故障注入**：分别在 inbox commit 后、operation sending 后、审批 responding 后、飞书发送成功未落库前终止进程，验证不会自动重复执行。
- **恢复**：构造完整及分页历史，通过 clientId 核对 accepted；无证据时保持 uncertain；新 epoch 的旧审批失效。

### 11.2 真实联调清单

1. Bot 在普通群与话题群各验证首次 @和后续非 @消息；确认普通成员消息及 root/thread 字段可收到。
2. 创建 Card 2.0、更新同一消息、生成续卡，在桌面和手机查看；验证权限、payload 限制及限流错误。
3. 验证 create/reply 相同 UUID 的行为与有效期，get/list 是否能读回卡片标记；SDK 错误处理是否保留必要状态。
4. 在临时项目运行 Codex 的分析、文件修改、测试任务，核对阶段事件与最终正文。
5. 分别触发命令、文件、权限审批和阻塞/非阻塞澄清，核对拒绝、停止及多人竞争的真实协议行为。
6. 验证 `clientUserMessageId -> userMessage.clientId`、历史分页、进程重启后的 thread/resume；确认 thread/resume 本身是否可能继续已有活动任务。若会自动继续，恢复扫描只能 read，resume 必须留到用户确认后执行。
7. 验证 app-server/Node 被终止后无遗留执行进程，队列仍待确认，消息投递失败不造成任务重跑。

平台交付不能保证远程副作用 exactly-once。本设计保证本地去重和原子决策，对外部提交结果不明的情况选择核对与显式恢复；这项限制必须保留在实现和故障测试中。

### 11.3 本次方案验证结果

- 附录 DDL 已在当前 Node 的 `node:sqlite` 中执行通过。
- 已验证入口外键隔离、session/cwd 互斥、队列释放、消息去重、审批 CAS、每题唯一答案和投递唯一键。
- 本轮另用 SQLite 参考时序模型验证输入/终态两种顺序、不可变绑定、prepared 取消、停止后绑定 turn、未送达约束保留、失败释放目录及渲染异常隔离；这是设计模型检查，不是尚未实现的服务集成测试。
- `integrity_check` 与 `foreign_key_check` 通过；文档本地链接与代码块完整性检查通过。
- 当前已实现配置、SQLite 基础表、EventDispatcher、AppServer/RpcEngine、Lark 基础接入和部分会话路由；TaskRunner、投递 worker、恢复扫描和真实任务链路尚未实现。未执行真实飞书发送、Codex 任务或故障注入；11.1 与 11.2 中未实现部分仍是验证要求。

## 12. 接口资料

- [Codex app-server 官方文档](https://developers.openai.com/codex/app-server)：本次环境访问受限，具体字段以本机 0.172.0 导出的 schema 为核实依据，未假定已在线验证。
- 本机 `codex app-server --help`、`generate-json-schema --experimental`；schema 中的 ClientRequest、ServerRequest、ServerNotification 及 v2 类型。
- `@larksuiteoapi/node-sdk@1.77.0` 的 `README.zh.md` 与 `types/index.d.ts`。
- [飞书长连接](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/event-subscription-guide/long-connection-mode)。
- [更新消息卡片](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/patch)。
