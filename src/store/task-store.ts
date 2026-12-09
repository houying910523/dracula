import type { DatabaseSync } from 'node:sqlite';
import type {
  PersistedTaskInput,
  TaskInput,
  TaskRequest,
  TaskRequestKind,
  TaskRequestState,
  TaskRun,
  TaskState,
} from '../task/types';

export class TaskStore {
  constructor(private readonly database: DatabaseSync) {}

  createTaskRun(input: {
    sessionId: number;
    workspacePath: string;
    queueSeq: number;
    now: number;
  }): TaskRun {
    const result = this.database
      .prepare(
        `INSERT INTO task_runs (
          session_id,
          workspace_path,
          state,
          queue_seq,
          created_at,
          updated_at
        ) VALUES (?, ?, 'queued', ?, ?, ?)`,
      )
      .run(input.sessionId, input.workspacePath, input.queueSeq, input.now, input.now);
    return this.getTaskRunById(Number(result.lastInsertRowid))!;
  }

  getTaskRunById(runId: number): TaskRun | undefined {
    const row = this.database.prepare('SELECT * FROM task_runs WHERE id = ?').get(runId) as
      TaskRunRow | undefined;
    return row === undefined ? undefined : mapTaskRun(row);
  }

  getActiveTaskRun(sessionId: number): TaskRun | undefined {
    const row = this.database
      .prepare(
        `SELECT * FROM task_runs
         WHERE session_id = ? AND state IN ('queued', 'running', 'stopping')
         ORDER BY queue_seq DESC
         LIMIT 1`,
      )
      .get(sessionId) as TaskRunRow | undefined;
    return row === undefined ? undefined : mapTaskRun(row);
  }

  updateTaskRun(
    runId: number,
    changes: Partial<Pick<TaskRun, 'state' | 'threadId' | 'turnId' | 'result' | 'error'>>,
    now: number,
  ): void {
    const current = this.getTaskRunById(runId);
    if (current === undefined) {
      throw new Error(`Task run not found: ${runId}`);
    }
    this.database
      .prepare(
        `UPDATE task_runs
         SET state = ?,
             thread_id = ?,
             turn_id = ?,
             result = ?,
             error = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        changes.state ?? current.state,
        changes.threadId ?? current.threadId,
        changes.turnId ?? current.turnId,
        changes.result ?? current.result,
        changes.error ?? current.error,
        now,
        runId,
      );
  }

  appendTaskInput(input: {
    runId: number;
    taskInput: TaskInput;
    role: PersistedTaskInput['role'];
    now: number;
  }): PersistedTaskInput {
    const result = this.database
      .prepare(
        `INSERT INTO task_inputs (
          run_id,
          message_id,
          actor_id,
          text,
          role,
          received_at,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.taskInput.messageId,
        input.taskInput.actorId,
        input.taskInput.text,
        input.role,
        input.taskInput.receivedAt,
        input.now,
      );
    return {
      id: Number(result.lastInsertRowid),
      runId: input.runId,
      role: input.role,
      ...input.taskInput,
    };
  }

  appendTaskRequest(input: {
    runId: number;
    requestId: string;
    kind: TaskRequestKind;
    payload: unknown;
    now: number;
  }): TaskRequest {
    const result = this.database
      .prepare(
        `INSERT INTO task_requests (
          run_id,
          request_id,
          kind,
          state,
          payload_json,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.requestId,
        input.kind,
        JSON.stringify(input.payload),
        input.now,
        input.now,
      );
    return {
      id: Number(result.lastInsertRowid),
      runId: input.runId,
      requestId: input.requestId,
      kind: input.kind,
      state: 'pending',
      payload: input.payload,
      responderId: null,
      answer: null,
      createdAt: input.now,
      updatedAt: input.now,
    };
  }

  updateTaskRequest(
    requestId: string,
    state: TaskRequestState,
    responderId: string | null,
    answer: string | null,
    now: number,
  ): void {
    this.database
      .prepare(
        `UPDATE task_requests
         SET state = ?, responder_id = ?, answer = ?, updated_at = ?
         WHERE request_id = ?`,
      )
      .run(state, responderId, answer, now, requestId);
  }
}

type TaskRunRow = {
  id: number;
  session_id: number;
  workspace_path: string;
  state: TaskState;
  queue_seq: number;
  thread_id: string | null;
  turn_id: string | null;
  result: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
};

function mapTaskRun(row: TaskRunRow): TaskRun {
  return {
    id: row.id,
    sessionId: row.session_id,
    workspacePath: row.workspace_path,
    state: row.state,
    queueSeq: row.queue_seq,
    threadId: row.thread_id,
    turnId: row.turn_id,
    result: row.result,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
