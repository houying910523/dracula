import type { Config } from './config';
import type { ControlResult } from './event/event-dispatcher';
import type { LarkTransport } from './lark/lark';
import type { LarkInput } from './lark/types';
import type { SessionManager } from './session/session-manager';
import type { InboxMessage, Store, Transaction } from './store/store';
import type { TaskRunner } from './worker/task-runner';

export type PreparedInput = Omit<InboxMessage, 'message'> & {
  message: LarkInput;
};

export class MessageRouter {
  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly sessions: SessionManager,
    private readonly tasks: TaskRunner,
    private readonly lark: LarkTransport,
  ) {}

  // 队首的有界元数据准备在事务外执行，不允许后续事件越过。
  async prepareInput(input: InboxMessage): Promise<PreparedInput> {
    throw new Error('MessageRouter.prepareInput is not implemented');
  }

  routeInput(tx: Transaction, input: PreparedInput): ControlResult {
    throw new Error('MessageRouter.routeInput is not implemented');
  }
}
