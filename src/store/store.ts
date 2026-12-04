import type { DatabaseSync } from 'node:sqlite';
import { EventType, type XEvent } from '../event/types';
import type { LarkInput, LarkInputReceivedEvent } from '../lark/types';
import { ControlEventsStore } from './control-events-store';
import { InboxStore } from './inbox-store';
import { storeSchemaSql } from './schema';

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

export type InboxMessage = {
  seq: number;
  arrivalEventSeq: number | null;
  message: LarkInput;
};

export type AppendInputResult = {
  inputSeq: number;
  eventSeq?: number;
  accepted: boolean;
};

export class Store {
  private readonly controlEvents: ControlEventsStore;
  private readonly inbox: InboxStore;

  constructor(
    private readonly database: DatabaseSync,
    private readonly processEpoch: string,
  ) {
    this.database.exec(storeSchemaSql);
    this.controlEvents = new ControlEventsStore(database, processEpoch);
    this.inbox = new InboxStore(database);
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
        return { inputSeq: existing.inputSeq, eventSeq: existing.eventSeq, accepted: false };
      }

      const inputSeq = this.inbox.append(input, null);
      const eventSeq = this.controlEvents.append(
        {
          eventType: EventType['lark.input.received'],
          payload: { inputSeq, ...input } satisfies LarkInputReceivedEvent,
        },
        `lark.input.received:${input.messageId}`,
      );
      this.inbox.setArrivalEventSeq(input.messageId, eventSeq);
      return { inputSeq, eventSeq, accepted: true };
    });
  }

  getInboxMessage(seq: number): InboxMessage | undefined {
    return this.inbox.getMessage(seq);
  }

  appendEvent(event: XEvent): number {
    return this.controlEvents.append(event);
  }
}
