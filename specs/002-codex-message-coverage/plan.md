# Implementation Plan: Codex 消息覆盖补齐

**Branch**: `002-codex-message-coverage` | **Date**: 2026-12-09 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `/specs/002-codex-message-coverage/spec.md`

## Summary

补齐 Codex 消息链路的用户侧闭环：把 `/stop`、审批按钮和问答回复从 Lark 输入路由到 `TaskManager`，再调用既有 `TaskRunner` 控制方法；同时按协议类型提取 `item/completed`、计划更新、错误和任务完成通知的有效正文，替换当前只显示方法名的转发。

核心方案是复用现有分层，不新增架构：

- `MessageRouter` 负责解析用户控制意图，并派发新的 `task.control` 事件。
- `TaskManager` 作为唯一事件入口，把控制动作路由到会话对应的 `TaskRunner`。
- `TaskRunner` 保持先进先出队列和请求状态，继续负责协议应答格式。
- Lark 卡片承载审批按钮和问题展示；选项类问答用按钮，自由文本问答用 `/answer` 命令。
- 通知正文在进入核心渲染前用现有 typed schema 方式校验，再提取用户可读字段。

## Technical Context

**Language/Version**: TypeScript，Node.js 24 运行时

**Primary Dependencies**: `zod`（运行时边界校验）、Lark SDK（消息与卡片事件）、现有 `EventDispatcher`、`Store`、Codex RPC 层

**Storage**: SQLite（既有 `task_runs`、`task_inputs`、`task_requests` 表）

**Testing**: `node:test`；优先运行 `src/session/message-router.test.ts`、`src/task/task-manager.test.ts`、`src/task/task-runner.test.ts`，完成后运行 `npm run check`

**Target Platform**: Node.js 服务进程，桥接 Lark 与 Codex app-server

**Project Type**: 后端聊天桥接服务

**Performance Goals**: 不引入新的轮询或网络请求；控制命令与通知转发沿用现有事件队列，单会话保持先进先出。

**Constraints**: 不新增依赖；不重构现有任务状态机；未纳入基线的 Codex 通知保持安全忽略。

**Scale/Scope**: 单进程多会话；每个会话一个 runner；本 feature 只处理规格中列出的 8 类通知和 5 类请求。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 原则 | 设计结论 | 结论 |
| --- | --- | --- |
| I. Boundary Validation | Lark 输入、控制事件和 Codex 通知在进入任务核心逻辑前均需 schema 校验；错误信息必须包含失败边界。 | 通过 |
| II. Protocol Fidelity | 使用 `src/codex/protocol` 的既有消息类型；控制响应沿用 `TaskRunner` 现有方法级应答格式。 | 通过 |
| III. Observable State Transitions | 控制动作、请求状态和任务状态仍写入既有 store，并通过日志/事件可观察。 | 通过 |
| IV. Surgical Scope | 不扩展 Codex 通知白名单，不重构状态机，不改无关命令。 | 通过 |
| V. Verifiable Quality | 为 `/stop`、卡片审批、问答、通知正文和重复回复补聚焦测试。 | 通过 |

无未裁决违规，不需要 Complexity Tracking 表。

## Project Structure

### Documentation (this feature)

```text
specs/002-codex-message-coverage/
├── plan.md
├── research.md
├── data-model.md
├── quickstart.md
├── contracts/
│   ├── codex-message-coverage.md
│   └── user-control.md
└── checklists/requirements.md
```

### Source Code (repository root)

```text
src/
├── codex/
│   ├── protocol/               # 既有生成协议类型，不手改
│   ├── codex-rpc-engine.ts      # 既有协议帧识别
│   └── schema.ts               # 当前接收消息方法白名单
├── event/
│   └── types.ts                 # 新增 task.control 事件类型
├── lark/
│   ├── lark.ts                  # 既有卡片动作输入链路
│   └── lark-card-renderer.ts    # 审批/问答/通知卡片渲染
├── session/
│   ├── types.ts                  # 控制命令类型
│   └── message-router.ts         # 控制命令与卡片动作解析
├── store/
│   ├── schema.ts                 # 既有任务表结构
│   ├── store.ts                  # 既有任务仓储入口
│   └── task-store.ts             # 请求状态更新
└── task/
    ├── task-manager.ts           # 控制事件路由与通知正文转发
    ├── task-runner.ts             # 既有 FIFO、停止、应答与协议响应
    └── types.ts                  # 控制事件与观察者类型
```

**Structure Decision**: 保持现有 `Lark → MessageRouter → EventDispatcher → TaskManager → TaskRunner → Codex RPC` 分层。卡片渲染只负责展示和携带标识，不直接调用任务控制接口。

## Phase 0 Research

所有技术不确定项已通过现有代码和协议类型调研解决，结论见 [research.md](research.md)。无 `NEEDS CLARIFICATION`。

## Phase 1 Design

- 数据模型和状态约束见 [data-model.md](data-model.md)。
- 用户命令和卡片动作契约见 [contracts/user-control.md](contracts/user-control.md)。
- Codex 消息覆盖和正文提取契约见 [contracts/codex-message-coverage.md](contracts/codex-message-coverage.md)。
- 端到端验证步骤见 [quickstart.md](quickstart.md)。

## Post-Design Constitution Check

| 原则 | Phase 1 结论 | 结论 |
| --- | --- | --- |
| I. Boundary Validation | 契约明确了 Lark、事件和 Codex payload 的校验字段及错误提示。 | 通过 |
| II. Protocol Fidelity | 契约按生成协议类型描述请求、通知和应答，不改变 wire shape。 | 通过 |
| III. Observable State Transitions | 数据模型保留任务和请求状态迁移，并要求记录控制结果。 | 通过 |
| IV. Surgical Scope | 只新增控制入口、请求卡片和正文渲染，不扩大协议白名单。 | 通过 |
| V. Verifiable Quality | quickstart 覆盖四个 P1/P2 用户路径和重复回复场景。 | 通过 |

## Complexity Tracking

无 Constitution Check 违规，未引入需要裁决的复杂度。
