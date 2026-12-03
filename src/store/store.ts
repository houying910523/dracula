import type { DatabaseSync } from 'node:sqlite';
import type { ControlEvent, InputEvent } from '../event/event-dispatcher';
import type { IncomingMessage } from '../lark/lark';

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
  arrivalEventSeq: number;
  message: IncomingMessage;
};

export class Store {
  constructor(
    private readonly database: DatabaseSync,
    private readonly processEpoch: string,
  ) {}

  transaction<T>(fn: (tx: Transaction) => T): T {
    throw new Error('Store.transaction is not implemented');
  }

  appendInput(event: InputEvent): number {
    throw new Error('Store.appendInput is not implemented');
  }

  appendEvent(event: Exclude<ControlEvent, InputEvent>): number {
    throw new Error('Store.appendEvent is not implemented');
  }
}
