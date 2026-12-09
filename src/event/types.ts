export enum EventType {
  'input.received',
  'input.routed',
  schedule,
  'operation.send',
  shutdown,
  'appServer.ready',
  'appServer.unavailable',
  'appServer.exited',
  'codex.notification',
  'codex.request',
  'task.control',
  'task.output',

  'lark.output',
}

export type XEvent = {
  eventType: EventType;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: any;
};

export type EventHandler = (event: XEvent) => void | Promise<void>;

export type QueuedEvent = XEvent & { seq: number };
