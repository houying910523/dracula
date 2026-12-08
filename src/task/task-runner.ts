import type { CodexRpcEngine } from '../codex/codex-rpc-engine';
import type { CodexEvent } from '../codex/types';
import type { ControlResult } from '../event/event-dispatcher';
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

export type InputRole = 'initial' | 'supplement' | 'command';

export type BoundInput = Readonly<{
  inboxSeq: number;
  arrivalEventSeq: number;
  endpointId: number;
  sessionId: number | null;
  runId: number | null;
  inputRole: InputRole;
}>;

export type BindInputParams = Readonly<{
  endpoint: Endpoint;
}>;

export type SubmitBoundInputParams = Readonly<{
  input: BoundInput;
}>;

export type SendOperationParams = Readonly<{
  operationId: string;
}>;

export type RequestResponseParams = Readonly<{
  endpoint: Endpoint;
  requestId: number;
  actorOpenId: string;
}>;

export type AnswerRequestParams = RequestResponseParams &
  Readonly<{
    questionId: string;
    answer: string;
    sourceMessageSeq: number;
  }>;

export type RunControlParams = Readonly<{
  endpoint: Endpoint;
  runId: number;
}>;

export type ContinueRunParams = RunControlParams &
  Readonly<{
    sourceMessageSeq: number;
  }>;

export type CodexEventParams = Readonly<{
  event: CodexEvent;
}>;

export class TaskRunner {
  constructor(
    private readonly store: Store,
    private readonly sessions: SessionManager,
    private readonly codex: CodexRpcEngine,
  ) {}

  bindInput(_tx: Transaction, _params: BindInputParams): BoundInput {
    throw new Error('TaskRunner.bindInput is not implemented');
  }

  submitBoundInput(_tx: Transaction, _params: SubmitBoundInputParams): ControlResult {
    throw new Error('TaskRunner.submitBoundInput is not implemented');
  }

  trySendOperation(_tx: Transaction, _params: SendOperationParams): ControlResult {
    throw new Error('TaskRunner.trySendOperation is not implemented');
  }

  approve(_tx: Transaction, _params: RequestResponseParams): ControlResult {
    throw new Error('TaskRunner.approve is not implemented');
  }

  deny(_tx: Transaction, _params: RequestResponseParams): ControlResult {
    throw new Error('TaskRunner.deny is not implemented');
  }

  answer(_tx: Transaction, _params: AnswerRequestParams): ControlResult {
    throw new Error('TaskRunner.answer is not implemented');
  }

  stopRun(_tx: Transaction, _params: RunControlParams): ControlResult {
    throw new Error('TaskRunner.stopRun is not implemented');
  }

  continueRun(_tx: Transaction, _params: ContinueRunParams): ControlResult {
    throw new Error('TaskRunner.continueRun is not implemented');
  }

  onCodexEvent(_tx: Transaction, _params: CodexEventParams): ControlResult {
    throw new Error('TaskRunner.onCodexEvent is not implemented');
  }

  schedule(_tx: Transaction): ControlResult {
    throw new Error('TaskRunner.schedule is not implemented');
  }

  recoverRuns(_tx: Transaction): ControlResult {
    throw new Error('TaskRunner.recoverRuns is not implemented');
  }
}
