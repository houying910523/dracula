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
  'lark.reaction',
  'lark.card.patch',
}

export type ReactionEvent = {
  messageId: string;
  add?: string;
  remove?: string;
};

export type CardPatchEvent = {
  cardKey: string;
  card: unknown;
};

export type XEvent = {
  eventType: EventType;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: any;
};

export type EventHandler = (event: XEvent) => void | Promise<void>;

export type QueuedEvent = XEvent & { seq: number };
