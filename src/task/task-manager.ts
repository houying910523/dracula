import { pino } from 'pino';
import type { EventDispatcher } from '../event/event-dispatcher';
import { EventType, type XEvent } from '../event/types';
import type { OutboxEvent, ReplyTarget } from '../lark/types';
import type { RpcId } from '../codex/types';
import type { RoutedEvent } from '../session/types';
import type { SessionManager } from '../session/session-manager';
import type { Store } from '../store/store';
import { TaskRunner } from './task-runner';
import { renderTaskNotification, renderTaskRequest } from '../lark/lark-card-renderer';
import { codexNotificationSchema, codexRequestSchema } from '../codex/schema';
import type {
  TaskGateway,
  TaskInput,
  TaskRequestKind,
  TaskRunnerObserver,
  TaskState,
} from './types';
import { taskControlSchema, type CodexNotificationView } from './types';

export class TaskManager implements TaskRunnerObserver {
  private readonly logger: pino.Logger;
  private readonly runners = new Map<number, TaskRunner>();
  private readonly replyTargets = new Map<number, ReplyTarget>();
  private readonly threadIdToSessionId = new Map<string, number>();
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
    this.sendLarkCard(
      input.sessionId,
      renderTaskRequest({
        sessionId: input.sessionId,
        requestId: input.requestId,
        method: input.method,
        kind: input.kind,
        params: input.params,
      }),
    );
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
    this.sendLarkCard(input.sessionId, renderTaskNotification(this.notificationView(input)));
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
          : '任务已完成';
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

  private sendLarkCard(sessionId: number, card: OutboxEvent['card']): void {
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
      } satisfies OutboxEvent,
    });
  }

  private notificationView(input: { method: string; params: unknown }): CodexNotificationView {
    const parsed = codexNotificationSchema.safeParse({
      method: input.method,
      params: input.params,
    });
    if (!parsed.success || !validNotificationPayload(input.method, parsed.data.params)) {
      return {
        method: input.method,
        title: 'Codex 通知',
        body: `通知格式无效：${input.method}`,
      };
    }
    return {
      method: input.method,
      title: notificationTitle(input.method),
      body: notificationBody(input.method, parsed.data.params),
    };
  }
}

function notificationTitle(method: string): string {
  if (method === 'turn/started') {
    return '任务开始';
  }
  if (method === 'turn/plan/updated') {
    return '计划更新';
  }
  if (method === 'item/started') {
    return '条目开始';
  }
  if (method === 'item/completed') {
    return '任务进展';
  }
  if (method === 'turn/completed') {
    return '任务完成';
  }
  if (method === 'serverRequest/resolved') {
    return '请求已解决';
  }
  if (method === 'thread/status/changed') {
    return '线程状态';
  }
  if (method === 'error') {
    return 'Codex 错误';
  }
  return 'Codex 通知';
}

function validNotificationPayload(method: string, params: unknown): boolean {
  if (!isRecord(params) || typeof params.threadId !== 'string' || params.threadId.length === 0) {
    return false;
  }
  if (method === 'item/completed' || method === 'item/started') {
    return isRecord(params.item) && typeof params.item.type === 'string';
  }
  if (method === 'turn/plan/updated') {
    return Array.isArray(params.plan);
  }
  if (method === 'serverRequest/resolved') {
    return typeof params.requestId === 'string' || typeof params.requestId === 'number';
  }
  if (method === 'error') {
    return isRecord(params.error) && typeof params.error.message === 'string';
  }
  if (method === 'thread/status/changed') {
    return isRecord(params.status);
  }
  return true;
}

function notificationBody(method: string, params: Record<string, unknown>): string {
  if (method === 'item/completed' || method === 'item/started') {
    return itemBody(params.item as Record<string, unknown>);
  }
  if (method === 'turn/plan/updated') {
    const explanation = typeof params.explanation === 'string' ? params.explanation : null;
    const plan = Array.isArray(params.plan)
      ? params.plan
          .filter(isRecord)
          .filter((step) => typeof step.step === 'string')
          .map((step) => {
            const status = typeof step.status === 'string' ? `（${step.status}）` : '';
            return `- ${step.step}${status}`;
          })
          .join('\n')
      : '';
    return [explanation, plan].filter((part) => part !== null && part.length > 0).join('\n');
  }
  if (method === 'error') {
    const error = params.error as Record<string, unknown>;
    const message = typeof error.message === 'string' ? error.message : '';
    return params.willRetry === true ? `${message}\n稍后将自动重试。` : message;
  }
  if (method === 'serverRequest/resolved') {
    return `请求 ${String(params.requestId)} 已解决。`;
  }
  if (method === 'thread/status/changed') {
    const status = params.status as Record<string, unknown>;
    return `线程状态：${String(status.type ?? 'unknown')}`;
  }
  if (method === 'turn/started') {
    return '任务已开始。';
  }
  if (method === 'turn/completed') {
    const turn = params.turn as Record<string, unknown> | undefined;
    const status = typeof turn?.status === 'string' ? turn.status : 'completed';
    const errorRecord = isRecord(turn?.error) ? turn.error : undefined;
    const error = typeof errorRecord?.message === 'string' ? errorRecord.message : null;
    return error ?? `任务终态：${status}`;
  }
  return '暂无可展示正文';
}

function itemBody(item: Record<string, unknown>): string {
  const type = typeof item.type === 'string' ? item.type : 'unknown';
  if (type === 'agentMessage' && typeof item.text === 'string') {
    return item.text;
  }
  if (type === 'plan' && typeof item.text === 'string') {
    return item.text;
  }
  if (type === 'reasoning' && Array.isArray(item.summary)) {
    const summary = item.summary.filter((part) => typeof part === 'string').join('\n');
    if (summary.length > 0) {
      return summary;
    }
  }
  if (type === 'commandExecution') {
    const command = typeof item.command === 'string' ? item.command : null;
    const status = typeof item.status === 'string' ? item.status : null;
    const output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : null;
    return [
      command !== null ? `命令：${command}` : null,
      status !== null ? `状态：${status}` : null,
      output !== null ? `输出：${output}` : null,
    ]
      .filter((line) => line !== null)
      .join('\n');
  }
  if (type === 'fileChange' && Array.isArray(item.changes)) {
    const changes = item.changes
      .filter(isRecord)
      .filter((change) => typeof change.path === 'string')
      .map((change) => {
        const kind = typeof change.kind === 'string' ? `（${change.kind}）` : '';
        return `- ${change.path}${kind}`;
      })
      .join('\n');
    if (changes.length > 0) {
      return changes;
    }
  }
  return `${type}：暂无可展示正文`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
