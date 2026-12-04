export enum EventType {
  'lark.input.received',
  schedule,
  'operation.send',
  shutdown,
  'appServer.ready',
  'appServer.unavailable',
  'appServer.exited',
  'codex.notification',
  'codex.request',
}

export type XEvent = {
  eventType: EventType;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: any;
};

export type EventHandler = (event: XEvent & { seq: number }) => void | Promise<void>;

export type QueuedEvent = XEvent & { seq: number };
