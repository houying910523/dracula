import { pino } from 'pino';
import type { EventDispatcher } from '../event/event-dispatcher';
import { EventType, type XEvent } from '../event/types';
import type { OutboxEvent, ReplyTarget } from '../lark/types';
import type { RpcId } from '../codex/types';
import type { RoutedEvent } from '../session/types';
import type { SessionManager } from '../session/session-manager';
import type { Store } from '../store/store';
import { TaskRunner } from './task-runner';
import {
  appendProgressNotice,
  applyNotification,
  finishProgress,
  newProgressModel,
  type ProgressModel,
} from './progress-model';
import {
  renderTaskProgress,
  renderTaskRequest,
  type TaskRequestView,
} from '../lark/lark-card-renderer';
import { codexRequestSchema } from '../codex/schema';
import type {
  TaskGateway,
  TaskInput,
  TaskRequestKind,
  TaskRunnerObserver,
  TaskState,
} from './types';
import { taskControlSchema } from './types';

export class TaskManager implements TaskRunnerObserver {
  private readonly logger: pino.Logger;
  private readonly runners = new Map<number, TaskRunner>();
  private readonly replyTargets = new Map<number, ReplyTarget>();
  private readonly threadIdToSessionId = new Map<string, number>();
  private readonly typingMessageIds = new Map<number, string>();
  private readonly turnActors = new Map<number, string>();
  private readonly progress = new Map<number, ProgressModel>();
  private readonly progressOpen = new Set<number>();
  private readonly pendingRequests = new Map<string, TaskRequestView>();
  private readonly inFlightTasks = new Set<Promise<unknown>>();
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
    this.dispatcher.handle(EventType['task.control'], (event) => this.onTaskControl(event));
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
    const view: TaskRequestView = {
      sessionId: input.sessionId,
      requestId: input.requestId,
      method: input.method,
      kind: input.kind,
      params: input.params,
    };
    const key = requestKey(input.sessionId, input.requestId);
    this.pendingRequests.set(key, view);
    this.store.appendTaskRequest({
      runId: input.runId,
      requestId: String(input.requestId),
      kind: input.kind,
      payload: input.params,
      now: Date.now(),
    });
    this.sendLarkCard(input.sessionId, renderTaskRequest(view), key);
    this.logger.info(input, 'task request');
  }

  onRequestResolved(input: {
    sessionId: number;
    runId: number;
    requestId: RpcId;
    decision: 'approve' | 'deny' | 'answer';
    responderId: string | null;
    answer: string | null;
  }): void {
    this.settleRequestCard(input.sessionId, input.requestId, {
      kind:
        input.decision === 'approve'
          ? 'approved'
          : input.decision === 'deny'
            ? 'denied'
            : 'answered',
      by: input.responderId,
    });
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
    this.settleRequestCard(input.sessionId, input.requestId, { kind: 'expired' });
    this.store.updateTaskRequest(String(input.requestId), 'expired', null, null, Date.now());
    this.logger.info(input, 'task request expired');
  }

  onNotification(input: {
    sessionId: number;
    runId: number;
    method: string;
    params: unknown;
  }): void {
    if (input.method === 'turn/start' || input.method === 'turn/steer') {
      // Runner-internal signal that the user input reached Codex, not a Codex notification.
      const messageId = (input.params as { messageId?: string }).messageId;
      if (messageId !== undefined) {
        this.typingMessageIds.set(input.sessionId, messageId);
        this.dispatcher.dispatch({
          eventType: EventType['lark.reaction'],
          payload: { messageId, remove: 'Get', add: 'Typing' },
        });
      }
      // Each new turn gets a fresh progress card; later notifications and steers patch it.
      if (input.method === 'turn/start' || !this.progressOpen.has(input.sessionId)) {
        this.progress.set(input.sessionId, newProgressModel(Date.now()));
        this.progressOpen.add(input.sessionId);
        this.sendLarkCard(
          input.sessionId,
          renderTaskProgress(this.progress.get(input.sessionId)!),
          progressKey(input.sessionId),
        );
        return;
      }
      this.mutateProgress(input.sessionId, (model) =>
        appendProgressNotice(model, '已收到追加输入，继续当前回合。'),
      );
      return;
    }
    this.mutateProgress(input.sessionId, (model) =>
      applyNotification(model, input.method, input.params),
    );
    this.logger.info(input, 'task notification');
  }

  onResult(input: {
    sessionId: number;
    runId: number;
    result: string;
    state: 'completed' | 'failed' | 'stopped';
    error: string | null;
  }): void {
    const typingMessageId = this.typingMessageIds.get(input.sessionId);
    if (typingMessageId !== undefined) {
      this.typingMessageIds.delete(input.sessionId);
      this.dispatcher.dispatch({
        eventType: EventType['lark.reaction'],
        payload: {
          messageId: typingMessageId,
          remove: 'Typing',
          ...(input.state === 'completed'
            ? { add: 'DONE' }
            : input.state === 'failed'
              ? { add: 'TOASTED' }
              : {}),
        },
      });
    }
    const now = Date.now();
    this.renderProgress(
      input.sessionId,
      finishProgress(
        this.progress.get(input.sessionId) ?? newProgressModel(now),
        input.state,
        input.error,
        now,
      ),
    );
    this.progressOpen.delete(input.sessionId);
    this.progress.delete(input.sessionId);
    this.store.updateTaskRun(
      input.runId,
      {
        state: input.state,
        result: input.result,
        error: input.error,
      },
      Date.now(),
    );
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
    this.turnActors.set(session.id, payload.openId);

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
    const request = codexRequestSchema.safeParse({
      method: payload.method,
      params: payload.params,
    });
    if (!request.success) {
      this.sendLarkMessage(sessionId, `Codex 请求格式无效：${payload.method}`);
      this.logger.warn({ error: request.error, payload }, 'invalid codex request');
      return;
    }
    try {
      await this.trackTask(() =>
        runner.handleRequest(payload.rpcId, payload.method, request.data.params),
      );
    } catch (error) {
      this.logger.error({ error, payload }, 'codex request handling failed');
    }
  }

  private async onTaskControl(event: XEvent): Promise<void> {
    if (this.stopping) {
      return;
    }
    const parsed = taskControlSchema.safeParse(event.payload);
    if (!parsed.success) {
      this.logger.warn({ error: parsed.error, payload: event.payload }, 'invalid task control');
      return;
    }
    const control = parsed.data;
    const session = this.sessionManager.getSession(control.sessionId);
    if (session === undefined) {
      this.logger.warn({ sessionId: control.sessionId }, 'task control has unknown session');
      return;
    }
    const runner = this.runners.get(control.sessionId);
    if (runner === undefined) {
      this.sendLarkMessage(
        control.sessionId,
        control.action === 'stop' ? '当前会话没有可停止的任务' : '请求不存在或已处理',
      );
      return;
    }

    if (control.action === 'stop') {
      if (this.store.getActiveTaskRun(control.sessionId) === undefined) {
        this.sendLarkMessage(control.sessionId, '当前会话没有可停止的任务');
        return;
      }
      void this.trackTask(async () => {
        try {
          const stopped = await runner.stop();
          this.sendLarkMessage(
            control.sessionId,
            stopped ? '任务已停止' : '任务未能停止：任务已结束或状态已变化',
          );
        } catch (error: unknown) {
          this.sendLarkMessage(control.sessionId, `停止任务失败：${errorMessage(error)}`);
        }
      });
      return;
    }

    const actor = this.turnActors.get(control.sessionId);
    if (actor !== undefined && control.responderId !== actor) {
      this.sendLarkMessage(control.sessionId, '仅发起本轮对话的成员可以处理该请求');
      return;
    }

    if (this.store.getActiveTaskRun(control.sessionId) === undefined) {
      this.sendLarkMessage(control.sessionId, '请求不存在或已处理');
      return;
    }
    if (control.requestId === null || !runner.hasRequest(control.requestId)) {
      this.sendLarkMessage(control.sessionId, '请求已处理');
      return;
    }

    this.store.updateTaskRequest(
      String(control.requestId),
      'responding',
      control.responderId,
      answerText(control.answer),
      Date.now(),
    );
    const action = control.action;
    const task =
      action === 'approve'
        ? () => runner.approve(control.requestId!, control.responderId)
        : action === 'deny'
          ? () => runner.deny(control.requestId!, control.responderId)
          : () =>
              runner.answer(
                control.requestId!,
                answerMap(control.questionId, control.answer),
                control.responderId,
              );
    void this.trackTask(async () => {
      try {
        await task();
        this.sendLarkMessage(
          control.sessionId,
          action === 'approve' ? '审批已提交' : action === 'deny' ? '审批已拒绝' : '答案已提交',
        );
      } catch (error: unknown) {
        this.store.updateTaskRequest(
          String(control.requestId),
          'failed',
          control.responderId,
          answerText(control.answer),
          Date.now(),
        );
        this.sendLarkMessage(
          control.sessionId,
          `${control.action === 'answer' ? '答案' : '审批'}提交失败：${errorMessage(error)}`,
        );
      }
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    while (this.inFlightTasks.size > 0) {
      await Promise.allSettled([...this.inFlightTasks]);
    }
  }

  private trackTask<T>(task: () => Promise<T>): Promise<T> {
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
    const replyTarget =
      this.replyTargets.get(sessionId) ?? this.sessionManager.getSession(sessionId)?.replyTarget;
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

  private sendLarkCard(sessionId: number, card: OutboxEvent['card'], cardKey?: string): void {
    const replyTarget =
      this.replyTargets.get(sessionId) ?? this.sessionManager.getSession(sessionId)?.replyTarget;
    if (replyTarget === undefined) {
      return;
    }
    this.dispatcher.dispatch({
      eventType: EventType['task.output'],
      payload: {
        replyTarget,
        title: 'Dracula',
        card,
        cardKey,
      } satisfies OutboxEvent,
    });
  }

  private mutateProgress(sessionId: number, update: (model: ProgressModel) => ProgressModel): void {
    const model = update(this.progress.get(sessionId) ?? newProgressModel(Date.now()));
    this.progress.set(sessionId, model);
    this.renderProgress(sessionId, model);
  }

  private renderProgress(sessionId: number, model: ProgressModel): void {
    const card = renderTaskProgress(model);
    if (!this.progressOpen.has(sessionId)) {
      this.progressOpen.add(sessionId);
      this.sendLarkCard(sessionId, card, progressKey(sessionId));
      return;
    }
    this.patchLarkCard(progressKey(sessionId), card);
  }

  private settleRequestCard(
    sessionId: number,
    requestId: RpcId,
    outcome: Parameters<typeof renderTaskRequest>[1],
  ): void {
    const key = requestKey(sessionId, requestId);
    const view = this.pendingRequests.get(key);
    if (view === undefined) {
      return;
    }
    this.pendingRequests.delete(key);
    this.patchLarkCard(key, renderTaskRequest(view, outcome));
  }

  private patchLarkCard(cardKey: string, card: OutboxEvent['card']): void {
    this.dispatcher.dispatch({
      eventType: EventType['lark.card.patch'],
      payload: { cardKey, card },
    });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requestKey(sessionId: number, requestId: RpcId): string {
  return `request:${sessionId}:${String(requestId)}`;
}

function progressKey(sessionId: number): string {
  return `progress:${sessionId}`;
}

function answerMap(
  questionId: string | null,
  answer: string | Record<string, string> | null,
): Record<string, string> {
  if (typeof answer === 'string' && questionId !== null) {
    return { [questionId]: answer };
  }
  if (answer !== null && typeof answer === 'object') {
    return answer;
  }
  return {};
}

function answerText(answer: string | Record<string, string> | null): string | null {
  if (answer === null) {
    return null;
  }
  return typeof answer === 'string' ? answer : JSON.stringify(answer);
}
