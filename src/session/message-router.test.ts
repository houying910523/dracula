import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EventDispatcher } from '../event/event-dispatcher';
import { EventType, type XEvent } from '../event/types';
import type { LarkInput, InboxEvent } from '../lark/types';
import { type BotMessageBindingResolver, MessageRouter } from './message-router';
import type { SessionManager } from './session-manager';
import type { Store } from '../store/store';
import type { Config } from '../config';

function input(overrides: Partial<LarkInput> = {}): LarkInput {
  return {
    tenantKey: 'tenant-1',
    messageId: 'message-1',
    eventId: 'event-1',
    senderOpenId: 'alice',
    chatId: 'chat-1',
    chatType: 'p2p',
    messageType: 'text',
    text: 'hello',
    mentionedBot: false,
    receivedAt: 1,
    ...overrides,
  };
}

async function route(message: LarkInput, resolver?: BotMessageBindingResolver) {
  const dispatched: XEvent[] = [];
  const store = {
    getInboxEvent: () => ({ seq: 1, ...message }),
    transaction: <T>(fn: (tx: never) => T) => fn({} as never),
  } as unknown as Store;
  const dispatcher = {
    handle: () => () => {},
    dispatch: (event: XEvent) => (dispatched.push(event), dispatched.length),
  } as unknown as EventDispatcher;
  const router = new MessageRouter({} as Config, store, dispatcher, {} as SessionManager, resolver);

  await router.onEvent({ eventType: EventType['input.received'], payload: { seq: 1 } });

  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]?.eventType, EventType['input.routed']);
  return dispatched[0]?.payload as InboxEvent;
}

void test('routes p2p text and supported p2p commands', async () => {
  assert.deepEqual(await route(input()), {
    seq: 1,
    targetSessionId: null,
    kind: 'current',
    text: 'hello',
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
  assert.deepEqual(await route(input({ text: '/new demo' })), {
    seq: 1,
    targetSessionId: null,
    kind: 'new',
    projectName: 'demo',
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
  assert.deepEqual(await route(input({ text: '/new' })), {
    seq: 1,
    targetSessionId: null,
    kind: 'new',
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
  assert.deepEqual(await route(input({ text: '/sessions' })), {
    seq: 1,
    targetSessionId: null,
    kind: 'list_sessions',
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
  assert.deepEqual(await route(input({ text: '/use 42' })), {
    seq: 1,
    targetSessionId: 42,
    kind: 'select_session',
    sessionId: 42,
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
});

void test('rejects invalid p2p commands before task routing', async () => {
  assert.deepEqual(await route(input({ text: '/use nope' })), {
    seq: 1,
    targetSessionId: null,
    kind: 'rejected',
    reason: '/use requires a numeric session id',
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
  assert.deepEqual(await route(input({ text: '/wat' })), {
    seq: 1,
    targetSessionId: null,
    kind: 'rejected',
    reason: 'Unknown command: /wat',
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
});

void test('routes normal group input by mention and bot reply binding', async () => {
  assert.deepEqual(await route(input({ chatType: 'group', mentionedBot: false })), {
    seq: 1,
    targetSessionId: null,
    kind: 'ignored',
    reason: 'group message did not mention bot',
    replyTarget: { kind: 'group', chatId: 'chat-1' },
  });
  assert.deepEqual(await route(input({ chatType: 'group', mentionedBot: true })), {
    seq: 1,
    targetSessionId: null,
    kind: 'new',
    text: 'hello',
    replyTarget: { kind: 'group', chatId: 'chat-1' },
  });
  assert.deepEqual(
    await route(input({ chatType: 'group', mentionedBot: true, parentMessageId: 'bot-msg-1' }), {
      findBotMessageBinding: () => ({ sessionId: 7 }),
    }),
    {
      seq: 1,
      targetSessionId: 7,
      kind: 'current',
      text: 'hello',
      replyTarget: { kind: 'group_reply', chatId: 'chat-1', parentMessageId: 'bot-msg-1' },
    },
  );
});

void test('rejects mentioned group reply when bot message binding is missing', async () => {
  assert.deepEqual(
    await route(
      input({ chatType: 'group', mentionedBot: true, parentMessageId: 'unknown-bot-msg' }),
    ),
    {
      seq: 1,
      targetSessionId: null,
      kind: 'rejected',
      reason: 'replied bot message is not bound to a known session',
      replyTarget: {
        kind: 'group_reply',
        chatId: 'chat-1',
        parentMessageId: 'unknown-bot-msg',
      },
    },
  );
});
