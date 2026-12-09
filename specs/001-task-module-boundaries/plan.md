# Implementation Plan: 任务模块边界

**Branch**: `feat/task` | **Date**: 2026-12-08 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `specs/001-task-module-boundaries/spec.md`

## Summary

建立 `TaskManager` / `TaskRunner` 的最小闭环：`TaskManager` 统一对接 `EventDispatcher`，按会话路由输入；`TaskRunner` 处理单个会话内的事件队列、简单状态机和 Codex 调用，并把 Codex response、approval request、notification 与状态结果回传给 `TaskManager`；`TaskManager` 汇总后交给 `EventDispatcher`，最终由 Lark 发出。首版不做 workspace 互斥、跨会话调度或复杂恢复，只保证会话隔离、事件顺序和 Codex 输出透传。

## Technical Context

**Language/Version**: TypeScript / Node.js 24

**Primary Dependencies**: `EventDispatcher`、`CodexRpcEngine`、`SessionManager`、SQLite Store、Lark 输出通道、`pino`

**Storage**: SQLite，沿用现有 `Store` / SQLite 事务边界；本 feature 新增任务相关表

**Testing**: `node:test` + `node:assert/strict`

**Target Platform**: 单台 devbox 内的 Node.js 服务

**Project Type**: 内部任务编排模块

**Performance Goals**: 无额外性能目标；保证单会话事件顺序正确即可

**Constraints**: 单进程、单数据库、不引入新依赖；TaskRunner 不直接依赖 EventDispatcher；首版不做跨会话 workspace 互斥

**Scale/Scope**: 一个用户、一个会话、一条任务链路；不做多租户或高并发

## Constitution Check

*GATE: 已通过；Phase 0 / Phase 1 后仍通过。*

- 边界校验：任务事件、Codex payload、Lark 输出边界均走类型化 schema 或现有 typed contract。
- 协议保真：不改 Codex wire schema，只按现有 `CodexRpcEngine` 的方法调用。
- 状态可观察：run、request、input 的状态转换均落库并产生日志/事件。
- 外科手术式改动：只改 `src/task`、必要的 Store schema 和 App 装配，不重构现有 Lark/Codex 模块。
- 可验证质量：为路由、事件顺序、会话隔离、透传、停止和审批竞争补测试。

## Project Structure

### Documentation (this feature)

```text
specs/001-task-module-boundaries/
├── plan.md
├── research.md
├── data-model.md
├── quickstart.md
├── contracts/
│   ├── task-manager.md
│   └── task-runner.md
└── checklists/
    └── requirements.md
```

### Source Code (repository root)

```text
src/
├── task/
│   ├── task-manager.ts
│   └── task-runner.ts
├── store/
│   └── schema.ts
├── event/
│   └── types.ts
└── app.ts

tests/
└── task/
    ├── task-manager.test.ts
    └── task-runner.test.ts
```

**Structure Decision**: 保持现有单仓库、单进程结构。`TaskManager` 作为唯一 EventDispatcher 适配层，`TaskRunner` 作为每会话任务域对象；数据库仍走现有 `Store`。

## Implementation Phases

1. 定义任务事件类型和 SQLite 表结构。
2. 实现 `TaskManager` 的事件注册、会话路由和 Codex 输出汇总。
3. 实现 `TaskRunner` 的单会话 FIFO、简单状态机和 Codex 调用，并向上回传 Codex 输出。
4. 接入 `App` 装配和 `MessageRouter` 路由。
5. 补测试：路由、顺序、隔离、透传、停止、审批竞争。

## Complexity Tracking

> 无 Constitution 违规，无需豁免。
