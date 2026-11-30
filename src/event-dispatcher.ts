import type { CodexEventMap } from './codex/types';
import type { IncomingMessage } from './lark/lark';
import type { Store, Transaction } from './store/store';

export type ControlEventMap = CodexEventMap & {
  'input.received': { message: IncomingMessage };
  schedule: { cwd: string };
  'operation.send': { operationId: string };
  shutdown: { reason: string };
};

export type ControlEvent = {
  [K in keyof ControlEventMap]: { type: K } & ControlEventMap[K];
}[keyof ControlEventMap];

export type InputEvent = Extract<ControlEvent, { type: 'input.received' }>;

export type NotificationMap = {
  'appServer.ready': { serverEpoch: string };
  'appServer.unavailable': { serverEpoch: string; reason: string };
  'appServer.exited': { serverEpoch: string; exitCode: number | null; signal: string | null };
  'session.created': { endpointId: number; sessionId: number };
  'session.selected': { endpointId: number; sessionId: number };
  'run.updated': { sessionId: number; runId: number; urgent: boolean };
  'delivery.ready': { deliveryId: number };
};

export type Notification = {
  [K in keyof NotificationMap]: { type: K; payload: NotificationMap[K] };
}[keyof NotificationMap];

export type ControlResult = {
  notifications: readonly Notification[];
  // 仅在提交后执行；需要改变业务状态的完成结果重新 dispatch。
  effects: readonly (() => Promise<void>)[];
};

export type ControlHandler<K extends keyof ControlEventMap> = (
  tx: Transaction,
  event: Extract<ControlEvent, { type: K }> & { seq: number; processEpoch: string },
) => ControlResult;

export class EventDispatcher {
  constructor(private readonly store: Store) {}

  dispatch(event: ControlEvent): number {
    throw new Error('EventDispatcher.dispatch is not implemented');
  }

  handle<K extends keyof ControlEventMap>(type: K, handler: ControlHandler<K>): () => void {
    throw new Error('EventDispatcher.handle is not implemented');
  }

  on<K extends keyof NotificationMap>(
    type: K,
    listener: (payload: NotificationMap[K]) => void,
  ): () => void {
    throw new Error('EventDispatcher.on is not implemented');
  }

  emit(notification: Notification): void {
    throw new Error('EventDispatcher.emit is not implemented');
  }

  async start(): Promise<void> {
    throw new Error('EventDispatcher.start is not implemented');
  }

  async stop(): Promise<void> {
    throw new Error('EventDispatcher.stop is not implemented');
  }

  dispose(): void {
    throw new Error('EventDispatcher.dispose is not implemented');
  }
}
