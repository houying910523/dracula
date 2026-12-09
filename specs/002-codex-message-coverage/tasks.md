# Tasks: Codex 消息覆盖补齐

**Input**: Design documents from `/specs/002-codex-message-coverage/`

**Prerequisites**: `plan.md`, `spec.md`, `research.md`, `data-model.md`, `contracts/`, `quickstart.md`

**Tests**: Included because `plan.md` requires focused tests for all non-trivial branches and Constitution V requires `npm run check` before completion.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Different files and no dependency on incomplete tasks.
- **[Story]**: User story from `spec.md`.
- Every task names the exact file or command it touches.

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: Define the shared control contract without changing behavior.

- [x] T001 [P] Define `TaskControl` and its Zod schema in `src/task/types.ts`, enforcing `data-model.md` `TaskControl.sessionId`, `TaskControl.action`, `TaskControl.requestId`, `TaskControl.questionId`, `TaskControl.answer`, `TaskControl.responderId`, `TaskControl.sourceMessageId`, and `TaskControl.seq`.
- [x] T002 [P] Register `EventType['task.control']` in `src/event/types.ts`.
- [x] T003 [P] Extend `CommandEvent` in `src/session/types.ts` with stop and answer command variants plus card-action control variants.

**Checkpoint**: Shared types exist, but no runtime behavior changes yet.

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: Validate protocol payloads before they enter task or rendering logic.

- [x] T004 [P] Add runtime Zod discriminators for the 5 supported Codex requests and 8 supported notifications in `src/codex/schema.ts`; expose typed schemas for request cards and notification views while preserving the current method whitelist and unsupported-method behavior.

**Checkpoint**: All user stories can begin after T001–T004.

---

## Phase 3: User Story 1 - 停止任务并回复待处理请求 (Priority: P1) 🎯 MVP

**Goal**: `/stop`, approval buttons, denial buttons, option answers, and `/answer` all reach the correct `TaskRunner` exactly once.

**Independent Test**: Simulate one active task and one pending request per action; verify stop, approve, deny, answer, session isolation, and duplicate rejection.

### Tests for User Story 1

- [x] T005 [P] [US1] Add `MessageRouter` tests in `src/session/message-router.test.ts` for `/stop`, `/answer`, invalid command fields, approval card actions, answer card actions, and session isolation.
- [x] T006 [P] [US1] Add `TaskManager` tests in `src/task/task-manager.test.ts` for control-event routing, state updates, user feedback, and duplicate/terminal requests; cover `data-model.md` `TaskRun.id`, `TaskRun.sessionId`, `TaskRun.state`, `TaskRun.threadId`, `TaskRun.turnId`, `TaskRun.result`, `TaskRun.error`, `TaskRequest.id`, `TaskRequest.runId`, `TaskRequest.requestId`, `TaskRequest.kind`, `TaskRequest.state`, `TaskRequest.responderId`, and `TaskRequest.answer`.
- [x] T007 [P] [US1] Add `TaskRunner` tests in `src/task/task-runner.test.ts` proving repeated approval, denial, and answer attempts do not send a second Codex response after the first succeeds.

### Implementation for User Story 1

- [x] T008 [P] [US1] Parse `/stop`, `/answer`, `task_request`, and `task_answer` inputs in `src/session/message-router.ts`; dispatch validated `task.control` events using `data-model.md` `TaskControl` fields.
- [x] T009 [P] [US1] Add approval and question card renderers in `src/lark/lark-card-renderer.ts`; include request/question identity, readable content, approve/deny buttons, option buttons, and `/answer` guidance using `data-model.md` `TaskRequest.id`, `TaskRequest.runId`, `TaskRequest.requestId`, `TaskRequest.kind`, and `TaskRequest.payload`.
- [x] T010 [US1] Consume `task.control` in `src/task/task-manager.ts`; resolve the session, route to the runner, send request cards, and send user feedback while preserving `data-model.md` `TaskRequest.state`, `TaskRequest.responderId`, and `TaskRequest.answer`.
- [x] T011 [US1] Harden control feedback and idempotency in `src/task/task-manager.ts`: return user-readable errors for no active task, missing request, already resolved, expired, or terminal requests without changing state or sending a second Codex response.

**Checkpoint**: A user can independently stop, approve, deny, and answer a request in one session without affecting another session.

---

## Phase 4: User Story 2 - 查看任务进展与结果正文 (Priority: P2)

**Goal**: Replace method-only notifications with readable body text and explicit no-body placeholders.

**Independent Test**: Inject `item/completed`, `turn/plan/updated`, `error`, and `turn/completed`; verify body extraction and invalid/empty payload handling.

### Tests for User Story 2

- [x] T012 [P] [US2] Add notification-view tests in `src/task/task-manager.test.ts` for `item/completed` message/plan/reasoning/command/file bodies, plan updates, errors, completion, empty-body placeholders, and invalid payloads.
- [x] T013 [P] [US2] Add renderer tests in `src/lark/lark-card-renderer.test.ts` for notification titles, bodies, category labels, and no-body placeholders.

### Implementation for User Story 2

- [x] T014 [P] [US2] Implement method-specific notification extraction in `src/task/task-manager.ts`, constructing `data-model.md` `CodexNotificationView.method`, `CodexNotificationView.title`, `CodexNotificationView.body`, and `CodexNotificationView.requestContext`; preserve `data-model.md` `TaskRun.result` and `TaskRun.error` for terminal output.
- [x] T015 [P] [US2] Add a task-notification card renderer in `src/lark/lark-card-renderer.ts` that renders the notification title and body without dumping raw protocol JSON.
- [x] T016 [US2] Replace the method-only `sendLarkMessage` call in `src/task/task-manager.ts` with the validated notification view and card renderer; send “暂无可展示正文” for empty bodies and “通知格式无效：<method>” for invalid payloads without stopping other sessions.

**Checkpoint**: Every whitelisted notification with a body is user-readable; empty and invalid payloads remain observable.

---

## Phase 5: User Story 3 - 依赖明确协议覆盖基线 (Priority: P3)

**Goal**: Keep the 8-notification and 5-request baseline explicit, verified, and safely degraded for unsupported methods.

**Independent Test**: Inject every supported method and one unsupported method; verify dispatch/request behavior and safe unsupported handling.

### Tests for User Story 3

- [x] T017 [P] [US3] Add protocol coverage tests in `src/codex/codex-rpc-business.test.ts` for all 8 notifications and 5 requests, duplicate request IDs, resolved requests, and unsupported methods.
- [x] T018 [P] [US3] Add request-kind and card mapping tests in `src/task/task-manager.test.ts` for every supported request method, proving each is classified as approval or answer and rendered as an operable card.

**Checkpoint**: The coverage baseline cannot regress silently.

---

## Phase 6: Polish & Cross-Cutting Concerns

**Purpose**: Run the narrowest tests first, then the full project check.

- [x] T019 Run focused tests in `src/session/message-router.test.ts`, `src/task/task-manager.test.ts`, `src/task/task-runner.test.ts`, `src/lark/lark-card-renderer.test.ts`, and `src/codex/codex-rpc-business.test.ts` with `node --import tsx --test`.
- [x] T020 Run `npm test` and `npm run check` from the repository root.
- [x] T021 Execute the five scenarios in `specs/002-codex-message-coverage/quickstart.md` and record pass/fail results in the implementation handoff.

---

## Dependencies & Execution Order

### Phase Dependencies

1. Phase 1 can start immediately.
2. Phase 2 depends on Phase 1.
3. User Stories 1–3 depend on Phases 1 and 2.
4. Phase 6 depends on all completed user stories.

### User Story Dependencies

- **US1**: Can start after Phase 2; MVP scope.
- **US2**: Can start after Phase 2; does not require US1 code, but shares `src/task/task-manager.ts`, so avoid simultaneous edits to that file.
- **US3**: Can start after Phase 2; can validate the existing baseline while US1/US2 are incomplete.

### Within Each User Story

1. Write tests first and confirm the new tests fail.
2. Implement the smallest production change.
3. Re-run that story's focused tests.
4. Complete the checkpoint before starting polish.

### Parallel Opportunities

- T001–T004 touch different files and can run in parallel.
- T005–T007 touch different test files and can run in parallel.
- T008 and T009 touch different production files and can run in parallel after their tests.
- T012 and T013 touch different test files and can run in parallel.
- T014 and T015 touch different production files and can run in parallel after their tests.
- T017 and T018 touch different test files and can run in parallel.

---

## Implementation Strategy

### MVP First (User Story 1 Only)

1. Complete Phases 1–2.
2. Complete US1 tasks and focused tests.
3. Stop and validate stop/approve/deny/answer independently.

### Incremental Delivery

1. Deliver US1 as the control MVP.
2. Add US2 for readable progress and results.
3. Add US3 to lock the protocol coverage baseline.
4. Run Phase 6 before reporting completion.

## Notes

- Do not modify generated files under `src/codex/protocol/`.
- Do not expand the notification/request whitelist in this feature.
- Do not add a new dependency or a new persistent task-control table.
- Keep every user-facing message in Chinese, as required by the project constitution.

## Validation Results

**Date**: 2026-12-09

| Scenario / command | Result | Evidence |
| --- | --- | --- |
| Focused tests | PASS | 60/60 tests |
| Full test suite | PASS | 130/130 tests (`npm test`) |
| Project check | PASS | `npm run check` |
| Quickstart 1 — stop task | PASS | `task manager stops only the requested session and expires its requests` |
| Quickstart 2 — approval request | PASS | `task manager submits an approval once and rejects duplicates` |
| Quickstart 3 — answer request | PASS | `task manager submits an answer once and rejects duplicates` |
| Quickstart 4 — notification body | PASS | `task manager forwards readable notification bodies` and adjacent empty/invalid tests |
| Quickstart 5 — session isolation | PASS | Stop/request tests verify another session remains running or unchanged |

The project check reports one pre-existing ESLint warning in `src/lark/lark.test.ts` for an unused `ReplyTarget` import; it is not an error and was not changed.
