import { EventType, type EventHandler, type QueuedEvent, type XEvent } from './types';
import { pino } from 'pino';

export type ControlResult = void;

export class EventDispatcher {
  private readonly logger: pino.Logger = pino({
    level: 'info',
    name: 'event-dispatcher',
  });
  private seq = 0;
  private running = false;
  private disposed = false;
  private draining = false;
  private drainPromise?: Promise<void>;
  private lastError: unknown;
  private readonly queue: QueuedEvent[] = [];
  private readonly handlers = new Map<EventType, EventHandler>();

  dispatch(event: XEvent): number {
    if (this.disposed) {
      throw new Error('EventDispatcher is disposed');
    }
    this.logger.debug(event, 'dispatch event');

    const seq = ++this.seq;
    this.queue.push({ ...event, seq });
    this.scheduleDrain();
    return seq;
  }

  handle(type: EventType, handler: EventHandler): () => void {
    if (this.disposed) {
      throw new Error('EventDispatcher is disposed');
    }
    if (this.handlers.has(type)) {
      throw new Error(`EventDispatcher handler already registered: ${type}`);
    }

    this.handlers.set(type, handler as EventHandler);
    return () => {
      if (this.handlers.get(type) === handler) {
        this.handlers.delete(type);
      }
    };
  }

  start(): void {
    if (this.disposed) {
      throw new Error('EventDispatcher is disposed');
    }
    if (this.running) {
      return;
    }

    this.running = true;
    this.scheduleDrain();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.drainPromise;
  }

  dispose(): void {
    this.running = false;
    this.disposed = true;
    this.queue.length = 0;
    this.handlers.clear();
  }

  getLastError(): unknown {
    return this.lastError;
  }

  private scheduleDrain(): void {
    if (!this.running || this.draining) {
      return;
    }
    this.drainPromise = this.drain();
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (this.running && this.queue.length > 0) {
        const event = this.queue.shift();
        if (!event) {
          continue;
        }

        const handler = this.handlers.get(event.eventType);
        if (!handler) {
          this.logger.warn(
            { eventType: EventType[event.eventType], seq: event.seq },
            'event handler not registered',
          );
          continue;
        }

        try {
          await handler(event);
        } catch (error) {
          this.lastError = error;
          this.logger.error(
            {
              errorMessage: error instanceof Error ? error.message : String(error),
              eventType: EventType[event.eventType],
              seq: event.seq,
            },
            'event handler failed',
          );
        }
      }
    } finally {
      this.draining = false;
      this.drainPromise = undefined;
      if (this.running && this.queue.length > 0) {
        this.scheduleDrain();
      }
    }
  }
}
