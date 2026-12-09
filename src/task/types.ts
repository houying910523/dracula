import type { RpcId, ThreadReference, TurnInput, TurnReference } from '../codex/types';

export type TaskState = 'queued' | 'running' | 'stopping' | 'completed' | 'failed' | 'stopped';

export type TaskInputRole = 'initial' | 'supplement';

export type TaskRequestKind = 'approval' | 'answer';

export type TaskRequestState = 'pending' | 'responding' | 'resolved' | 'expired' | 'failed';

export type TaskInput = {
  messageId: string;
  actorId: string;
  text: string;
  receivedAt: number;
};

export type TaskRun = {
  id: number;
  sessionId: number;
  workspacePath: string;
  state: TaskState;
  queueSeq: number;
  threadId: string | null;
  turnId: string | null;
  result: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
};

export type PersistedTaskInput = TaskInput & {
  id: number;
  runId: number;
  role: TaskInputRole;
};

export type TaskRequest = {
  id: number;
  runId: number;
  requestId: string;
  kind: TaskRequestKind;
  state: TaskRequestState;
  payload: unknown;
  responderId: string | null;
  answer: string | null;
  createdAt: number;
  updatedAt: number;
};

export interface TaskGateway {
  startThread(workspacePath: string): Promise<ThreadReference>;
  startTurn(
    threadId: string,
    input: readonly TurnInput[],
    operationId: string,
  ): Promise<TurnReference>;
  steerTurn(
    threadId: string,
    expectedTurnId: string,
    input: readonly TurnInput[],
    operationId: string,
  ): Promise<TurnReference>;
  interruptTurn(threadId: string, turnId: string): Promise<void>;
  respond(serverEpoch: string, requestId: RpcId, response: unknown): Promise<void>;
}

export interface TaskRunnerObserver {
  onStateChanged(input: {
    sessionId: number;
    runId: number;
    state: TaskState;
    threadId?: string;
    turnId?: string;
  }): void;
  onTaskRequest(input: {
    sessionId: number;
    runId: number;
    requestId: RpcId;
    method: string;
    params: unknown;
    kind: TaskRequestKind;
  }): void;
  onRequestResolved(input: {
    sessionId: number;
    runId: number;
    requestId: RpcId;
    responderId: string | null;
    answer: string | null;
  }): void;
  onRequestExpired?(input: { sessionId: number; runId: number; requestId: RpcId }): void;
  onNotification(input: {
    sessionId: number;
    runId: number;
    method: string;
    params: unknown;
  }): void;
  onResult(input: {
    sessionId: number;
    runId: number;
    result: string;
    state: Extract<TaskState, 'completed' | 'failed' | 'stopped'>;
    error: string | null;
  }): void;
}
