import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventDispatcher } from './event-dispatcher';
import { EventType } from './types';

void test('skips unhandled events and keeps draining later events', async () => {
  const dispatcher = new EventDispatcher();
  const handled: number[] = [];
  const handledTwice = new Promise<void>((resolve) => {
    dispatcher.handle(EventType['input.received'], (event) => {
      handled.push(Number(event.payload.seq));
      if (handled.length === 2) {
        resolve();
      }
    });
  });

  dispatcher.start();
  dispatcher.dispatch({ eventType: EventType['input.received'], payload: { seq: 1 } });
  dispatcher.dispatch({ eventType: EventType['input.routed'], payload: { seq: 1 } });
  dispatcher.dispatch({ eventType: EventType['input.received'], payload: { seq: 2 } });

  await Promise.race([
    handledTwice,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 100)),
  ]);

  assert.deepEqual(handled, [1, 2]);
  assert.equal(dispatcher.getLastError(), undefined);
  await dispatcher.stop();
});
