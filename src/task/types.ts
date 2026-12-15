import type { RpcId, ThreadReference, TurnInput, TurnReference } from '../codex/types';
import { z } from 'zod';

export const taskControlSchema = z
  .object({
    seq: z.number().int().positive(),
    sessionId: z.number().int().positive(),
    action: z.enum(['stop', 'approve', 'deny', 'answer']),
    requestId: z.union([z.string().min(1), z.number().int()]).nullable(),
    questionId: z.string().min(1).nullable(),
    answer: z.union([z.string().min(1), z.record(z.string().min(1), z.string().min(1))]).nullable(),
    responderId: z.string().min(1),
    sourceMessageId: z.string().min(1),
  })
  .superRefine((value, ctx) => {
    if (value.action === 'stop') {
      return;
    }
    if (value.requestId === null) {
      ctx.addIssue({ code: 'custom', message: 'requestId is required' });
    }
    if (value.action !== 'answer') {
      return;
    }
    if (value.questionId === null) {
      ctx.addIssue({ code: 'custom', message: 'questionId is required' });
    }
    if (value.answer === null) {
      ctx.addIssue({ code: 'custom', message: 'answer is required' });
    }
  });

export type TaskControl = z.infer<typeof taskControlSchema>;

export type CodexNotificationView = {
  method: string;
  title: string;
  body: string;
};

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
    decision: 'approve' | 'deny' | 'answer';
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
