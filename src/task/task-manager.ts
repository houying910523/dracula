import { pino } from 'pino';
import type { EventDispatcher } from '../event/event-dispatcher';
import { EventType, type XEvent } from '../event/types';
import type { OutboxEvent, ReplyTarget } from '../lark/types';
import type { RpcId } from '../codex/types';
import type { RoutedEvent } from '../session/types';
import type { SessionManager } from '../session/session-manager';
import type { Store } from '../store/store';
import { TaskRunner } from './task-runner';
import type {
  TaskGateway,
  TaskInput,
  TaskRequestKind,
  TaskRunnerObserver,
  TaskState,
} from './types';

export class TaskManager implements TaskRunnerObserver {
  private readonly logger: pino.Logger;
  private readonly runners = new Map<number, TaskRunner>();
  private readonly replyTargets = new Map<number, ReplyTarget>();
  private readonly threadIdToSessionId = new Map<string, number>();
  private readonly inFlightTasks = new Set<Promise<void>>();
  private stopping = false;
  private queueSeq = 0;

  constructor(
    private readonly dispatcher: EventDispatcher,
    private readonly sessionManager: SessionManager,
    private readonly store: Store,
    private readonly gateway: TaskGateway,
  ) {
    this.logger = pino({ name: 'task-manager', level: 'info' });
    this.dispatcher.handle(EventType['input.routed'], (event) => this.onInputRouted(event));
    this.dispatcher.handle(EventType['codex.notification'], (event) =>
      this.onCodexNotification(event),
    );
    this.dispatcher.handle(EventType['codex.request'], (event) => this.onCodexRequest(event));
  }

  onStateChanged(input: {
    sessionId: number;
    runId: number;
    state: TaskState;
    threadId?: string;
    turnId?: string;
  }): void {
    this.store.updateTaskRun(
      input.runId,
      {
        state: input.state,
        threadId: input.threadId ?? null,
        turnId: input.turnId ?? null,
      },
      Date.now(),
    );

    if (input.threadId !== undefined) {
      this.threadIdToSessionId.set(input.threadId, input.sessionId);
    }

    this.sendLarkMessage(input.sessionId, `任务状态：${input.state}`);
    this.logger.info(input, 'task state changed');
  }

  onTaskRequest(input: {
    sessionId: number;
    runId: number;
    requestId: RpcId;
    method: string;
    params: unknown;
    kind: TaskRequestKind;
  }): void {
    this.store.appendTaskRequest({
      runId: input.runId,
      requestId: String(input.requestId),
      kind: input.kind,
      payload: input.params,
      now: Date.now(),
    });
    const label = input.kind === 'answer' ? '回答请求' : '审批请求';
    this.sendLarkMessage(input.sessionId, `Codex ${label}：${input.method}`);
    this.logger.info(input, 'task request');
  }

  onRequestResolved(input: {
    sessionId: number;
    runId: number;
    requestId: RpcId;
    responderId: string | null;
    answer: string | null;
  }): void {
    this.store.updateTaskRequest(
      String(input.requestId),
      'resolved',
      input.responderId,
      input.answer,
      Date.now(),
    );
    this.logger.info(input, 'task request resolved');
  }

  onRequestExpired(input: { sessionId: number; runId: number; requestId: RpcId }): void {
    this.store.updateTaskRequest(String(input.requestId), 'expired', null, null, Date.now());
    this.logger.info(input, 'task request expired');
  }

  onNotification(input: {
    sessionId: number;
    runId: number;
    method: string;
    params: unknown;
  }): void {
    this.sendLarkMessage(input.sessionId, `Codex 通知：${input.method}`);
    this.logger.info(input, 'task notification');
  }

  onResult(input: {
    sessionId: number;
    runId: number;
    result: string;
    state: 'completed' | 'failed' | 'stopped';
    error: string | null;
  }): void {
    this.store.updateTaskRun(
      input.runId,
      {
        state: input.state,
        result: input.result,
        error: input.error,
      },
      Date.now(),
    );
    const message =
      input.state === 'failed' && input.error !== null
        ? `任务失败：${input.error}`
        : input.state === 'stopped'
          ? '任务已停止'
          : `任务结果：${input.result}`;
    this.sendLarkMessage(input.sessionId, message);
    this.logger.info(input, 'task result');
  }

  private async onInputRouted(event: XEvent): Promise<void> {
    if (this.stopping) {
      return;
    }
    const payload = event.payload as RoutedEvent;
    const session = this.sessionManager.getSession(payload.sessionId);
    if (session === undefined) {
      this.logger.error({ sessionId: payload.sessionId }, 'task input routed to unknown session');
      return;
    }

    const activeRun = this.store.getActiveTaskRun(session.id);
    const run =
      activeRun ??
      this.store.createTaskRun({
        sessionId: session.id,
        workspacePath: session.cwd,
        queueSeq: ++this.queueSeq,
        now: Date.now(),
      });

    const input: TaskInput = {
      messageId: payload.messageId,
      actorId: payload.openId,
      text: payload.text,
      receivedAt: Date.now(),
    };
    this.store.appendTaskInput({
      runId: run.id,
      taskInput: input,
      role: activeRun === undefined ? 'initial' : 'supplement',
      now: Date.now(),
    });

    const runner = this.getOrCreateRunner(session.id, session.cwd, session.replyTarget);
    this.trackTask(() => runner.submitInput(input, run.id)).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      this.store.updateTaskRun(run.id, { state: 'failed', error: message }, Date.now());
      this.sendLarkMessage(session.id, `任务失败：${message}`);
      this.logger.error({ error, sessionId: session.id, runId: run.id }, 'task execution failed');
    });
  }

  private async onCodexNotification(event: XEvent): Promise<void> {
    if (this.stopping) {
      return;
    }
    const payload = event.payload as {
      method: string;
      params: { threadId?: string };
    };
    const sessionId = this.sessionIdForThreadId(payload.params.threadId);
    if (sessionId === undefined) {
      this.logger.warn({ payload }, 'codex notification has no mapped session');
      return;
    }
    const runner = this.runners.get(sessionId);
    if (runner === undefined) {
      return;
    }
    try {
      await this.trackTask(() => runner.handleNotification(payload.method, payload.params));
    } catch (error) {
      this.logger.error({ error, payload }, 'codex notification handling failed');
    }
  }

  private async onCodexRequest(event: XEvent): Promise<void> {
    if (this.stopping) {
      return;
    }
    const payload = event.payload as {
      params: { threadId?: string };
      rpcId: RpcId;
      method: string;
    };
    const sessionId = this.sessionIdForThreadId(payload.params.threadId);
    if (sessionId === undefined) {
      this.logger.warn({ payload }, 'codex request has no mapped session');
      return;
    }
    const runner = this.runners.get(sessionId);
    if (runner === undefined) {
      return;
    }
    try {
      await this.trackTask(() =>
        runner.handleRequest(payload.rpcId, payload.method, payload.params),
      );
    } catch (error) {
      this.logger.error({ error, payload }, 'codex request handling failed');
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    while (this.inFlightTasks.size > 0) {
      await Promise.allSettled([...this.inFlightTasks]);
    }
  }

  private trackTask(task: () => Promise<void>): Promise<void> {
    const tracked = task().finally(() => this.inFlightTasks.delete(tracked));
    this.inFlightTasks.add(tracked);
    return tracked;
  }

  private getOrCreateRunner(
    sessionId: number,
    workspacePath: string,
    replyTarget: ReplyTarget,
  ): TaskRunner {
    const existing = this.runners.get(sessionId);
    if (existing !== undefined) {
      return existing;
    }

    const runner = new TaskRunner(sessionId, workspacePath, this.gateway, this);
    this.runners.set(sessionId, runner);
    this.replyTargets.set(sessionId, replyTarget);
    return runner;
  }

  private sessionIdForThreadId(threadId: string | undefined): number | undefined {
    if (threadId === undefined) {
      return undefined;
    }
    return this.threadIdToSessionId.get(threadId);
  }

  private sendLarkMessage(sessionId: number, content: string): void {
    const replyTarget = this.replyTargets.get(sessionId);
    if (replyTarget === undefined) {
      return;
    }
    const payload: OutboxEvent = {
      replyTarget,
      title: 'Dracula',
      content,
    };
    this.dispatcher.dispatch({
      eventType: EventType['task.output'],
      payload,
    });
  }
}
