# Tasks: 任务模块边界

**Input**: Design documents from `specs/001-task-module-boundaries/`

**Prerequisites**: `plan.md`、`spec.md`、`research.md`、`data-model.md`、`contracts/`

**Tests**: 包含测试任务；`constitution.md` 要求非平凡状态机和失败路径必须有 focused tests。

## Phase 1: Foundational (Blocking Prerequisites)

**Purpose**: 建立任务模块的共享类型、存储和事件基础。

- [x] T001 [P] Define task domain types and enums in `src/task/types.ts`, following `task_runs.state`, `task_inputs.role`, and `task_requests.state` in `specs/001-task-module-boundaries/data-model.md`.
- [x] T002 Add SQLite tables and indexes for `task_runs`, `task_inputs`, and `task_requests` in `src/store/schema.ts`, using the field definitions from `specs/001-task-module-boundaries/data-model.md`.
- [x] T003 Implement task persistence and state-transition repository methods in `src/store/store.ts`, covering `task_runs`, `task_inputs`, and `task_requests` from `specs/001-task-module-boundaries/data-model.md`.
- [x] T004 [P] Add task lifecycle event types and payloads in `src/event/types.ts`, matching the contracts in `specs/001-task-module-boundaries/contracts/task-manager.md`.
- [x] T005 [P] Create `TaskManager` and `TaskRunner` skeletons in `src/task/task-manager.ts` and `src/task/task-runner.ts`, preserving constructor dependency boundaries from `specs/001-task-module-boundaries/plan.md`.

**Checkpoint**: Task domain, storage, and event contracts are ready.

---

## Phase 2: User Story 1 - 将任务输入路由到正确会话（Priority: P1） 🎯 MVP

**Goal**: TaskManager routes every task input to exactly one per-session TaskRunner.

**Independent Test**: Two active sessions submit inputs; each input reaches only its own TaskRunner.

### Implementation

- [x] T006 [US1] Implement `sessionId -> TaskRunner` registry and input routing in `src/task/task-manager.ts`, using `sessionId` as the isolation key from `specs/001-task-module-boundaries/data-model.md`.
- [x] T007 [US1] Implement per-session `TaskRunner` construction and input acceptance in `src/task/task-runner.ts`, enforcing `task_runs.session_id` isolation from `specs/001-task-module-boundaries/data-model.md`.
- [x] T008 [US1] Add two-session isolation tests in `src/task/task-manager.test.ts`.

**Checkpoint**: Session routing is independently testable.

---

## Phase 3: User Story 2 - 保持会话内任务事件有序（Priority: P2）

**Goal**: Each TaskRunner processes events for one session in strict FIFO order.

**Independent Test**: Submit input, stop, approval, answer, and Codex events in one session and verify processing order.

### Implementation

- [x] T009 [US2] Implement the per-session FIFO event queue in `src/task/task-runner.ts`, following the event types from `specs/001-task-module-boundaries/data-model.md`.
- [x] T010 [US2] Implement ordered state transitions for input, stop, approval, answer, and Codex events in `src/task/task-runner.ts`, using `task_runs.state` from `specs/001-task-module-boundaries/data-model.md`.
- [x] T011 [US2] Add same-session event-order tests in `src/task/task-runner.test.ts`.

**Checkpoint**: Event ordering is independently testable.

---

## Phase 4: User Story 3 - 将任务输出转发到 Lark（Priority: P3）

**Goal**: Codex response, approval request, and notification flow from Codex to TaskRunner, then TaskManager, EventDispatcher, and Lark.

**Independent Test**: Trigger Codex response, approval request, and notification; verify each reaches Lark through the required chain.

### Implementation

- [x] T012 [US3] Implement TaskRunner callbacks that aggregate Codex response, approval request, and notification in `src/task/task-runner.ts`, following `specs/001-task-module-boundaries/contracts/task-runner.md`.
- [x] T013 [US3] Implement TaskManager aggregation and EventDispatcher forwarding in `src/task/task-manager.ts`, following `specs/001-task-module-boundaries/contracts/task-manager.md`.
- [x] T014 [US3] Wire `App` and `MessageRouter` to route task events and outputs in `src/app.ts` and `src/session/message-router.ts`.
- [x] T015 [US3] Add Codex output forwarding tests in `src/task/task-manager.test.ts`.

**Checkpoint**: Codex output forwarding is independently testable.

---

## Phase 5: Polish & Cross-Cutting Concerns

**Purpose**: Error handling, logging, and final validation.

- [x] T016 Add explicit error handling and logging for task state transitions and Codex output forwarding in `src/task/task-manager.ts` and `src/task/task-runner.ts`.
- [x] T017 Run focused task tests and the full project check using the scripts in `package.json`.

---

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1**: No dependencies.
- **Phase 2**: Depends on Phase 1.
- **Phase 3**: Depends on Phase 1 and Phase 2.
- **Phase 4**: Depends on Phase 1, Phase 2, and Phase 3.
- **Phase 5**: Depends on all prior phases.

### User Story Dependencies

- **US1**: Can start after Phase 1.
- **US2**: Can start after Phase 1; benefits from US1 runner creation.
- **US3**: Can start after Phase 1; benefits from US2 event ordering.

### Parallel Opportunities

- T001, T004, and T005 touch different files and can run in parallel.
- T006 and T009 can run in parallel after Phase 1.
- T008, T011, and T015 can run in parallel once their implementation tasks are complete.

---

## Implementation Strategy

### MVP First

1. Complete Phase 1.
2. Complete User Story 1.
3. Stop and validate two-session routing.

### Incremental Delivery

1. Add session routing.
2. Add ordered event processing.
3. Add Codex output forwarding.
4. Add error handling and run full validation.

## Notes

- Do not introduce new dependencies.
- Do not refactor existing Lark or Codex modules beyond required wiring.
- `waitingApproval` / `waitingAnswer` are derived from `task_requests`; do not persist them in `task_runs.state`.
