import type { EventDispatcher } from '../event/event-dispatcher';
import { EventType, type XEvent } from '../event/types';
import type { RoutedEvent } from '../session/types';
import type { OutboxEvent } from '../lark/types';

export class TaskManager {
  constructor(private readonly dispatcher: EventDispatcher) {
    dispatcher.handle(EventType['input.routed'], (event) => this.onRoutedEvent(event));
  }

  onRoutedEvent(event: XEvent): void {
    const payload = event.payload as RoutedEvent;
    if (payload.kind === 'new') {
      this.dispatcher.dispatch({
        eventType: EventType['lark.output'],
        payload: {
          replyTarget: payload.replyTarget,
          content: `已基于项目 ${payload.projectName} 开启新会话`,
        } as OutboxEvent,
      });
      return;
    }
  }
}
