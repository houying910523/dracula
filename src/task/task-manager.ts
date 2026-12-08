import type { EventDispatcher } from '../event/event-dispatcher';
import { EventType, type XEvent } from '../event/types';
import type { RoutedEvent } from '../session/types';
import type { TaskRunner } from './task-runner';
import type { SessionManager } from '../session/session-manager';

export class TaskManager {
  private readonly sessionTaskRunnerMapping: Map<number, TaskRunner>;
  constructor(
    private readonly dispatcher: EventDispatcher,
    private readonly sessionManager: SessionManager,
  ) {
    this.sessionTaskRunnerMapping = new Map<number, TaskRunner>();

    dispatcher.handle(EventType['input.routed'], (event) => this.onRoutedEvent(event));
  }

  onRoutedEvent(event: XEvent): void {
    const payload = event.payload as RoutedEvent;
  }
}
