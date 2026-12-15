import type { RpcId, TurnInput } from '../codex/types';
import { z } from 'zod';
import type {
  TaskGateway,
  TaskInput,
  TaskRequestKind,
  TaskRunnerObserver,
  TaskState,
} from './types';

type TaskRunnerEvent =
  | { kind: 'input'; input: TaskInput; runId: number }
  | { kind: 'stop' }
  | { kind: 'approve'; requestId: RpcId; responderId: string | null }
  | { kind: 'deny'; requestId: RpcId; responderId: string | null }
  | {
      kind: 'answer';
      requestId: RpcId;
      answers: Record<string, string>;
      responderId: string | null;
    }
  | { kind: 'notification'; method: string; params: unknown }
  | { kind: 'request'; requestId: RpcId; method: string; params: unknown };

type QueuedTaskRunnerEvent = {
  event: TaskRunnerEvent;
  settle: (error?: unknown) => void;
};

export class TaskRunner {
  private queue: QueuedTaskRunnerEvent[] = [];
  private processing?: Promise<void>;
  private state: TaskState = 'queued';
  private runId = 0;
  private threadId?: string;
  private turnId?: string;
  private serverEpoch?: string;
  private stopResult = false;
  private readonly requests = new Map<RpcId, { method: string; params: unknown }>();

  constructor(
    private readonly sessionId: number,
    private readonly workspacePath: string,
    private readonly gateway: TaskGateway,
    private readonly observer: TaskRunnerObserver,
  ) {}

  async submitInput(input: TaskInput, runId: number): Promise<void> {
    await this.enqueue({ kind: 'input', input, runId });
  }

  async stop(): Promise<boolean> {
    await this.enqueue({ kind: 'stop' });
    return this.stopResult;
  }

  async approve(requestId: RpcId, responderId: string | null = null): Promise<void> {
    await this.enqueue({ kind: 'approve', requestId, responderId });
  }

  async deny(requestId: RpcId, responderId: string | null = null): Promise<void> {
    await this.enqueue({ kind: 'deny', requestId, responderId });
  }

  async answer(
    requestId: RpcId,
    answers: Record<string, string>,
    responderId: string | null = null,
  ): Promise<void> {
    await this.enqueue({ kind: 'answer', requestId, answers, responderId });
  }

  async handleNotification(method: string, params: unknown): Promise<void> {
    await this.enqueue({ kind: 'notification', method, params });
  }

  async handleRequest(requestId: RpcId, method: string, params: unknown): Promise<void> {
    await this.enqueue({ kind: 'request', requestId, method, params });
  }

  hasRequest(requestId: RpcId): boolean {
    return this.requests.has(requestId);
  }

  private async enqueue(event: TaskRunnerEvent): Promise<void> {
    let settle: (error?: unknown) => void = () => {};
    const settled = new Promise<void>((resolve, reject) => {
      settle = (error?: unknown) => (error === undefined ? resolve() : reject(error));
    });
    this.queue.push({ event, settle });
    if (!this.processing) {
      this.processing = this.drain();
    }
    return settled;
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const queued = this.queue.shift();
      if (queued === undefined) {
        continue;
      }
      try {
        await this.handleEvent(queued.event);
        queued.settle();
      } catch (error) {
        queued.settle(error);
      }
    }
    this.processing = undefined;
  }

  private async handleEvent(event: TaskRunnerEvent): Promise<void> {
    switch (event.kind) {
      case 'input':
        await this.handleInput(event.input, event.runId);
        return;
      case 'stop':
        this.stopResult = await this.handleStop();
        return;
      case 'approve':
        await this.handleApproval(event.requestId, true, event.responderId);
        return;
      case 'deny':
        await this.handleApproval(event.requestId, false, event.responderId);
        return;
      case 'answer':
        await this.handleAnswer(event.requestId, event.answers, event.responderId);
        return;
      case 'notification':
        this.handleNotificationEvent(event.method, event.params);
        return;
      case 'request':
        if (this.isTerminal()) {
          return;
        }
        this.requests.set(event.requestId, {
          method: event.method,
          params: event.params,
        });
        this.observer.onTaskRequest({
          sessionId: this.sessionId,
          runId: this.runId,
          requestId: event.requestId,
          method: event.method,
          params: event.params,
          kind: requestKindForMethod(event.method),
        });
        return;
    }
  }

  private async handleInput(input: TaskInput, runId: number): Promise<void> {
    if (this.state === 'stopping') {
      return;
    }

    this.runId = runId;
    if (this.isTerminal()) {
      this.turnId = undefined;
    }
    this.state = 'queued';
    this.notifyState();

    if (this.threadId === undefined) {
      const thread = await this.gateway.startThread(this.workspacePath);
      this.threadId = thread.threadId;
      this.serverEpoch = thread.serverEpoch;
    }
    this.notifyState();

    const turnInput: TurnInput[] = [
      {
        messageId: input.messageId,
        senderOpenId: input.actorId,
        text: input.text,
      },
    ];

    if (this.turnId === undefined) {
      const turn = await this.gateway.startTurn(this.threadId, turnInput, input.messageId);
      this.turnId = turn.turnId;
      this.serverEpoch = turn.serverEpoch;
      this.state = 'running';
      this.notifyState();
      this.observer.onNotification({
        sessionId: this.sessionId,
        runId: this.runId,
        method: 'turn/start',
        params: { ...turn, messageId: input.messageId },
      });
      return;
    }

    const turn = await this.gateway.steerTurn(
      this.threadId,
      this.turnId,
      turnInput,
      input.messageId,
    );
    this.turnId = turn.turnId;
    this.serverEpoch = turn.serverEpoch;
    this.state = 'running';
    this.notifyState();
    this.observer.onNotification({
      sessionId: this.sessionId,
      runId: this.runId,
      method: 'turn/steer',
      params: { ...turn, messageId: input.messageId },
    });
  }

  private async handleStop(): Promise<boolean> {
    if (this.state === 'queued') {
      this.state = 'stopped';
      this.notifyState();
      return true;
    }

    if (this.state !== 'running' || this.threadId === undefined || this.turnId === undefined) {
      return false;
    }

    this.state = 'stopping';
    this.notifyState();
    await this.gateway.interruptTurn(this.threadId, this.turnId);
    this.state = 'stopped';
    this.expireRequests();
    this.notifyState();
    return true;
  }

  private async handleApproval(
    requestId: RpcId,
    approved: boolean,
    responderId: string | null,
  ): Promise<void> {
    if (this.isTerminal()) {
      return;
    }
    const request = this.requests.get(requestId);
    if (this.serverEpoch === undefined || request === undefined) {
      return;
    }
    const response = approvalResponseFor(request, approved);
    await this.gateway.respond(this.serverEpoch, requestId, response);
    this.requests.delete(requestId);
    this.observer.onRequestResolved({
      sessionId: this.sessionId,
      runId: this.runId,
      requestId,
      decision: approved ? 'approve' : 'deny',
      responderId,
      answer: null,
    });
    this.state = 'running';
    this.notifyState();
  }

  private async handleAnswer(
    requestId: RpcId,
    answers: Record<string, string>,
    responderId: string | null,
  ): Promise<void> {
    if (this.isTerminal()) {
      return;
    }
    const request = this.requests.get(requestId);
    if (this.serverEpoch === undefined || request === undefined) {
      return;
    }
    const response = answerResponseFor(request, answers);
    await this.gateway.respond(this.serverEpoch, requestId, response);
    this.requests.delete(requestId);
    this.observer.onRequestResolved({
      sessionId: this.sessionId,
      runId: this.runId,
      requestId,
      decision: 'answer',
      responderId,
      answer: answersText(answers),
    });
    this.state = 'running';
    this.notifyState();
  }

  private handleNotificationEvent(method: string, params: unknown): void {
    if (method === 'turn/completed') {
      let parsed: ReturnType<typeof parseTurnCompleted>;
      try {
        parsed = parseTurnCompleted(params);
      } catch (error) {
        this.state = 'failed';
        this.expireRequests();
        this.observer.onResult({
          sessionId: this.sessionId,
          runId: this.runId,
          result: JSON.stringify(params),
          state: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      this.state = parsed.status === 'interrupted' ? 'stopped' : parsed.status;
      this.expireRequests();
      this.notifyState();
      this.observer.onResult({
        sessionId: this.sessionId,
        runId: this.runId,
        result: JSON.stringify(params),
        state: this.state,
        error: parsed.error,
      });
      return;
    }

    this.observer.onNotification({
      sessionId: this.sessionId,
      runId: this.runId,
      method,
      params,
    });
  }

  private expireRequests(): void {
    for (const requestId of this.requests.keys()) {
      this.observer.onRequestExpired?.({
        sessionId: this.sessionId,
        runId: this.runId,
        requestId,
      });
    }
    this.requests.clear();
  }

  private isTerminal(): boolean {
    return this.state === 'completed' || this.state === 'failed' || this.state === 'stopped';
  }

  private notifyState(): void {
    this.observer.onStateChanged({
      sessionId: this.sessionId,
      runId: this.runId,
      state: this.state,
      threadId: this.threadId,
      turnId: this.turnId,
    });
  }
}

function approvalResponseFor(
  request: { method: string; params: unknown },
  approved: boolean,
): unknown {
  if (request.method === 'item/permissions/requestApproval') {
    const permissions =
      approved && isRecord(request.params) && isRecord(request.params.permissions)
        ? request.params.permissions
        : {};
    return { permissions, scope: 'turn' };
  }

  if (request.method === 'mcpServer/elicitation/request') {
    return {
      action: approved ? 'accept' : 'decline',
      content: null,
      _meta: isRecord(request.params) ? (request.params._meta ?? null) : null,
    };
  }

  return { decision: approved ? 'accept' : 'decline' };
}

function answerResponseFor(
  request: { method: string; params: unknown },
  answers: Record<string, string>,
): unknown {
  if (request.method === 'mcpServer/elicitation/request') {
    return {
      action: 'accept',
      content: answers,
      _meta: isRecord(request.params) ? (request.params._meta ?? null) : null,
    };
  }

  return {
    answers: Object.fromEntries(
      Object.entries(answers).map(([questionId, text]) => [questionId, { answers: [text] }]),
    ),
  };
}

function answersText(answers: Record<string, string>): string {
  const entries = Object.entries(answers);
  return entries.length === 1 ? (entries[0]?.[1] ?? '') : JSON.stringify(answers);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function requestKindForMethod(method: string): TaskRequestKind {
  if (method === 'item/tool/requestUserInput' || method === 'mcpServer/elicitation/request') {
    return 'answer';
  }
  return 'approval';
}

const turnCompletedSchema = z.object({
  turn: z.object({
    status: z.enum(['completed', 'failed', 'interrupted']),
    error: z.object({ message: z.string() }).nullable(),
  }),
});

function parseTurnCompleted(params: unknown): {
  status: 'completed' | 'failed' | 'interrupted';
  error: string | null;
} {
  const parsed = turnCompletedSchema.safeParse(params);
  if (!parsed.success) {
    throw new Error('Invalid Codex payload: turn/completed');
  }
  return {
    status: parsed.data.turn.status,
    error: parsed.data.turn.error?.message ?? null,
  };
}
