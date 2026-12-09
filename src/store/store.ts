import type { DatabaseSync } from 'node:sqlite';
import { EventType, type XEvent } from '../event/types';
import type { InboxEvent, LarkInput } from '../lark/types';
import type { Session } from '../session/types';
import { ControlEventsStore } from './control-events-store';
import { InboxStore } from './inbox-store';
import { storeSchemaSql } from './schema';
import { SessionStore } from './session-store';
import { TaskStore } from './task-store';
import type { PersistedTaskInput, TaskInput, TaskRequest, TaskRun } from '../task/types';

// 事务句柄只传递给 Store 的 SQL 操作；业务方法不另开嵌套事务。
export type Transaction = DatabaseSync;

export type Endpoint = {
  id: number;
  tenantKey: string;
  chatId: string;
  kind: 'p2p' | 'topic';
  rootMessageId: string;
  larkThreadId: string | null;
  currentSessionId: number | null;
};

export type AppendInputResult = {
  inputSeq: number;
  eventSeq?: number;
  accepted: boolean;
};

export class Store {
  private readonly controlEvents: ControlEventsStore;
  private readonly inbox: InboxStore;
  private readonly sessions: SessionStore;
  private readonly tasks: TaskStore;

  constructor(
    private readonly database: DatabaseSync,
    private readonly processEpoch: string,
  ) {
    this.database.exec(storeSchemaSql);
    this.controlEvents = new ControlEventsStore(database, processEpoch);
    this.inbox = new InboxStore(database);
    this.sessions = new SessionStore(database);
    this.tasks = new TaskStore(database);
  }

  transaction<T>(fn: (tx: Transaction) => T): T {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(this.database);
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  appendInput(input: LarkInput): AppendInputResult {
    return this.transaction(() => {
      const existing = this.inbox.findMessage(input.messageId);
      if (existing !== undefined) {
        return {
          inputSeq: existing.inputSeq,
          eventSeq: existing.eventSeq,
          accepted: false,
        };
      }

      const inputSeq = this.inbox.append(input, null);
      const eventSeq = this.controlEvents.append(
        {
          eventType: EventType['input.received'],
          payload: {
            seq: inputSeq,
            ...input,
          } as InboxEvent,
        },
        `input.received:${input.messageId}`,
      );
      this.inbox.setArrivalEventSeq(input.messageId, eventSeq);
      return { inputSeq, eventSeq, accepted: true };
    });
  }

  getInboxEvent(seq: number): InboxEvent | undefined {
    return this.inbox.getInboxEvent(seq);
  }

  appendEvent(event: XEvent): number {
    return this.controlEvents.append(event);
  }

  persistSession(session: Omit<Session, 'id'> & { id?: number }): Session {
    return this.sessions.persist(session);
  }

  listChatSessions(openId: string, chatId: string): Session[] {
    return this.sessions.list('chat', openId, chatId);
  }

  getSessionById(sessionId: number): Session | undefined {
    return this.sessions.getSessionById(sessionId);
  }

  getLatestChatSession(openId: string, chatId: string): Session | undefined {
    return this.sessions.getLatestChatSession(openId, chatId);
  }

  getLatestGroupSession(chatId: string, messageId: string): Session | undefined {
    return this.sessions.getLatestGroupSession(chatId, messageId);
  }

  createTaskRun(input: {
    sessionId: number;
    workspacePath: string;
    queueSeq: number;
    now: number;
  }): TaskRun {
    return this.tasks.createTaskRun(input);
  }

  getActiveTaskRun(sessionId: number): TaskRun | undefined {
    return this.tasks.getActiveTaskRun(sessionId);
  }

  updateTaskRun(
    runId: number,
    changes: Partial<Pick<TaskRun, 'state' | 'threadId' | 'turnId' | 'result' | 'error'>>,
    now: number,
  ): void {
    this.tasks.updateTaskRun(runId, changes, now);
  }

  appendTaskInput(input: {
    runId: number;
    taskInput: TaskInput;
    role: PersistedTaskInput['role'];
    now: number;
  }): PersistedTaskInput {
    return this.tasks.appendTaskInput(input);
  }

  appendTaskRequest(input: {
    runId: number;
    requestId: string;
    kind: TaskRequest['kind'];
    payload: unknown;
    now: number;
  }): TaskRequest {
    return this.tasks.appendTaskRequest(input);
  }

  updateTaskRequest(
    requestId: string,
    state: TaskRequest['state'],
    responderId: string | null,
    answer: string | null,
    now: number,
  ): void {
    this.tasks.updateTaskRequest(requestId, state, responderId, answer, now);
  }
}
