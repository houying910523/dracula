# Research: Codex 消息覆盖补齐

## R1: 控制动作的入口形态

**Decision**: `/stop` 使用文本命令；审批使用卡片按钮；问答的选项使用卡片按钮，自由文本使用 `/answer`。

**Rationale**: `MessageRouter` 已解析文本命令，Lark 卡片动作已能携带结构化 value；`TaskRunner.stop()/approve()/deny()/answer()` 已存在，只缺入口路由。审批按钮是最小可操作交互；问答问题由协议提供选项或自由文本，避免一次性实现完整表单引擎。

**Alternatives considered**:

- 只用文本命令：实现最少，但审批无法满足“按钮可操作”要求。
- 为所有问答实现表单：交互更丰富，但当前卡片渲染器没有输入表单抽象，超出本 feature 的最小需要。
- 新增消息直连 `TaskManager`：绕过现有 `MessageRouter → EventDispatcher → TaskManager` 分层，违反模块边界。

## R2: 会话和请求定位方式

**Decision**: 控制事件显式携带 `sessionId`；审批和问答卡片按钮的 value 同时携带 `sessionId`、`requestId`，问答按钮另携带 `questionId` 和选项答案。

**Rationale**: p2p 可由当前会话推导，但群聊卡片动作缺少稳定 root 消息上下文；把会话标识嵌入卡片动作可以避免新增消息绑定表。`requestId` 是 Codex 请求的应答身份，`questionId` 是结构化问题的身份，二者都来自协议，不能由客户端生成。

**Alternatives considered**:

- 仅使用当前会话：p2p 可行，但群聊卡片动作不可靠。
- 为卡片消息新增会话绑定存储：更通用，但需要新增表和发送回写链路，超出本 feature 最小方案。
- 使用 `runId` 定位请求：请求属于 run，但用户交互只需会话和请求身份，run 查找可由任务层完成。

## R3: 控制事件的内部形态

**Decision**: 新增 `task.control` 事件，由 `MessageRouter` 派发，`TaskManager` 消费并路由到对应 runner。

**Rationale**: 保持 TaskManager 作为所有 TaskRunner 的总入口，不破坏既有 spec 的模块边界；EventDispatcher 保证用户输入和控制事件在系统队列中的到达顺序。

**Alternatives considered**:

- 直接在 `MessageRouter` 持有 `TaskManager`：新增模块耦合，且绕过事件层状态观察。
- 把控制动作伪装成普通 `input.routed`：需要 TaskRunner 区分任务文本和控制命令，污染输入模型。

## R4: 请求防重复和过期策略

**Decision**: `TaskRunner` 继续维护内存中的 pending request map；响应成功后删除 request，后续重复控制动作自然失效。任务终止时统一 expire pending requests。

**Rationale**: 现有状态机已经实现该行为；本次只需确保 store 状态更新由 `onRequestResolved/onRequestExpired` 驱动，不额外引入分布式锁。

**Alternatives considered**:

- 在数据库层加条件更新：可强化幂等，但单进程内存 map 已提供唯一生效边界，增加 SQL 状态机属于重复设计。
- 每次动作都重发 Codex 响应：会导致同一审批生效两次，不采纳。

## R5: 通知正文提取策略

**Decision**: 对已支持通知先校验再按类型提取：

- `item/completed`: 优先展示 `agentMessage.text`、`plan.text`、`reasoning.summary`、命令执行摘要、文件变更摘要等。
- `turn/plan/updated`: 展示 `explanation` 和计划步骤的标题/状态。
- `error`: 展示错误消息和是否重试。
- `turn/completed`: 展示最终状态和错误；具体结果文本来自 `item/completed`，避免把完整 Turn JSON 原样倾倒给用户。
- `turn/started`、`item/started`、`thread/status/changed`、`serverRequest/resolved`: 展示简短状态文本；无法提取正文时显示“暂无可展示正文”。

**Rationale**: 用户需要的是可读进展，不是协议调试信息；按生成类型提取字段能同时满足协议保真和用户体验。占位提示可以防止“没有消息”被误解为“消息丢失”。

**Alternatives considered**:

- 直接 JSON.stringify 完整 params：实现最少，但包含 thread/turn 标识和大量无关字段，用户不可读。
- 支持所有 100+ 协议通知：超出当前接收白名单和需求，首版应安全忽略未纳入项。

## R6: 协议边界校验

**Decision**: 用户输入、卡片 action value、控制事件和通知 params 均使用 Zod schema 校验；错误消息包含来源边界和字段名。

**Rationale**: 项目已有 Zod 和 `CodexRpcEngine` 边界解析模式，符合 Constitution I。生成协议类型只提供 TypeScript 类型，运行时仍需 schema。

**Alternatives considered**:

- 直接类型断言：无法捕获 wire payload 偏差，可能把无效数据写入任务状态。
- 为全部生成协议类型生成运行时 schema：工程量大且超出当前白名单。

## R7: 测试策略

**Decision**: 聚焦测试新增分支，然后运行项目检查。

**Rationale**: Constitution V 要求先窄后宽；本 feature 涉及协议、事件、任务和用户可见行为，必须最终运行 `npm run check`。

**Alternatives considered**:

- 只做集成测试：无法定位解析、路由、应答和渲染的失败层。
- 为所有请求类型手写完整协议 fixture：重复度高；共享“参数 → 卡片/应答”的映射测试即可覆盖差异。
