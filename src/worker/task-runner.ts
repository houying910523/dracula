import type { CodexRpcEngine } from '../codex/codex-rpc-engine';
import type { CodexEvent } from '../codex/types';
import type { ControlResult } from '../event/event-dispatcher';
import type { PreparedInput } from '../session/message-router';
import type { SessionManager } from '../session/session-manager';
import type { Endpoint, Store, Transaction } from '../store/store';

export type RunState =
  | 'queued'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'uncertain'
  | 'interrupted'
  | 'completed'
  | 'failed'
  | 'stopped';

export type BoundInput = Readonly<{
  inboxSeq: number;
  arrivalEventSeq: number;
  endpointId: number;
  sessionId: number | null;
  runId: number | null;
  inputRole: 'initial' | 'supplement' | 'command';
}>;

export class TaskRunner {
  constructor(
    private readonly store: Store,
    private readonly sessions: SessionManager,
    private readonly codex: CodexRpcEngine,
  ) {}

  bindInput(tx: Transaction, endpoint: Endpoint, input: PreparedInput): BoundInput {
    throw new Error('TaskRunner.bindInput is not implemented');
  }

  submitBoundInput(tx: Transaction, input: BoundInput): ControlResult {
    throw new Error('TaskRunner.submitBoundInput is not implemented');
  }

  trySendOperation(tx: Transaction, operationId: string): ControlResult {
    throw new Error('TaskRunner.trySendOperation is not implemented');
  }

  approve(
    tx: Transaction,
    endpoint: Endpoint,
    requestId: number,
    actorOpenId: string,
  ): ControlResult {
    throw new Error('TaskRunner.approve is not implemented');
  }

  deny(tx: Transaction, endpoint: Endpoint, requestId: number, actorOpenId: string): ControlResult {
    throw new Error('TaskRunner.deny is not implemented');
  }

  answer(
    tx: Transaction,
    endpoint: Endpoint,
    requestId: number,
    questionId: string,
    answer: string,
    actorOpenId: string,
    sourceMessageSeq: number,
  ): ControlResult {
    throw new Error('TaskRunner.answer is not implemented');
  }

  stopRun(tx: Transaction, endpoint: Endpoint, runId: number): ControlResult {
    throw new Error('TaskRunner.stopRun is not implemented');
  }

  continueRun(
    tx: Transaction,
    endpoint: Endpoint,
    runId: number,
    sourceMessageSeq: number,
  ): ControlResult {
    throw new Error('TaskRunner.continueRun is not implemented');
  }

  onCodexEvent(tx: Transaction, event: CodexEvent): ControlResult {
    throw new Error('TaskRunner.onCodexEvent is not implemented');
  }

  schedule(tx: Transaction): ControlResult {
    throw new Error('TaskRunner.schedule is not implemented');
  }

  recoverRuns(tx: Transaction): ControlResult {
    throw new Error('TaskRunner.recoverRuns is not implemented');
  }
}
