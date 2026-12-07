import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EventDispatcher } from '../event/event-dispatcher';
import { EventType, type XEvent } from '../event/types';
import type { LarkInput } from '../lark/types';
import { type BotMessageBindingResolver, type RoutedEvent, MessageRouter } from './message-router';
import { SessionManager } from './session-manager';
import type { Store } from '../store/store';
import type { Config } from '../config';

const config: Config = {
  defaultWorkspace: '/tmp/default',
  projects: [{ name: 'demo', workspace: '/tmp/demo' }],
  databasePath: ':memory:',
  larkAppId: 'app-id',
  larkAppSecret: 'app-secret',
  codexBin: 'codex',
};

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

async function route(
  message: LarkInput,
  resolver?: BotMessageBindingResolver,
  sessionManager = new SessionManager({} as Store),
) {
  const dispatched: XEvent[] = [];
  const store = {
    getInboxEvent: () => ({ seq: 1, ...message }),
    transaction: <T>(fn: (tx: never) => T) => fn({} as never),
  } as unknown as Store;
  const dispatcher = {
    handle: () => () => {},
    dispatch: (event: XEvent) => (dispatched.push(event), dispatched.length),
  } as unknown as EventDispatcher;
  const router = new MessageRouter(config, store, dispatcher, sessionManager, resolver);

  await router.onEvent({ eventType: EventType['input.received'], payload: { seq: 1 } });

  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]?.eventType, EventType['input.routed']);
  return dispatched[0]?.payload as RoutedEvent;
}

void test('routes p2p text and supported p2p commands', async () => {
  const currentSessionManager = new SessionManager({} as Store);
  assert.deepEqual(await route(input(), undefined, currentSessionManager), {
    seq: 1,
    targetSessionId: 1,
    kind: 'current',
    text: 'hello',
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
  assert.deepEqual(
    await route(input({ messageId: 'message-2', text: 'again' }), undefined, currentSessionManager),
    {
      seq: 1,
      targetSessionId: 1,
      kind: 'current',
      text: 'again',
      replyTarget: { kind: 'p2p', chatId: 'chat-1' },
    },
  );
  assert.deepEqual(await route(input({ text: '/new demo' })), {
    seq: 1,
    targetSessionId: 1,
    kind: 'new',
    projectName: 'demo',
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
  assert.deepEqual(await route(input({ text: '/new' })), {
    seq: 1,
    targetSessionId: 1,
    kind: 'new',
    projectName: 'default',
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
  const sessionManager = new SessionManager({} as Store);
  await route(input({ text: '/new demo', messageId: 'message-new' }), undefined, sessionManager);
  assert.deepEqual(await route(input({ text: '/sessions' }), undefined, sessionManager), {
    seq: 1,
    targetSessionId: null,
    kind: 'list_sessions',
    sessions: [
      {
        id: 1,
        projectName: 'demo',
        cwd: '/tmp/demo',
        state: 'ready',
        current: true,
      },
    ],
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
  assert.deepEqual(await route(input({ text: '/use 1' }), undefined, sessionManager), {
    seq: 1,
    targetSessionId: 1,
    kind: 'select_session',
    sessionId: 1,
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
  assert.deepEqual(await route(input({ text: '/new missing' })), {
    seq: 1,
    targetSessionId: null,
    kind: 'rejected',
    reason: 'Unknown project: missing',
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
  assert.deepEqual(await route(input({ text: '/use 42' })), {
    seq: 1,
    targetSessionId: null,
    kind: 'rejected',
    reason: 'Session not found: 42',
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
});

void test('routes normal group input by mention and bot reply binding', async () => {
  assert.deepEqual(await route(input({ chatType: 'group', mentionedBot: false })), {
    seq: 1,
    targetSessionId: null,
    kind: 'ignored',
    reason: 'group message did not mention bot',
    replyTarget: { kind: 'group_reply', chatId: 'chat-1', parentMessageId: 'message-1' },
  });
  assert.deepEqual(await route(input({ chatType: 'group', mentionedBot: true })), {
    seq: 1,
    targetSessionId: 1,
    kind: 'new',
    text: 'hello',
    projectName: 'default',
    replyTarget: { kind: 'group_reply', chatId: 'chat-1', parentMessageId: 'message-1' },
  });
  const sessionManager = new SessionManager({} as Store);
  const groupSession = sessionManager.createSession({
    id: 7,
    key: { openId: '', chatId: 'chat-1', messageId: 'bot-msg-1' },
    kind: 'group',
    replyTarget: { kind: 'group_reply', chatId: 'chat-1', parentMessageId: 'bot-msg-1' },
    codexThreadId: null,
    projectName: 'default',
    cwd: '/tmp/default',
    state: 'ready',
    createdAt: 1,
  });
  assert.deepEqual(
    await route(
      input({ chatType: 'group', mentionedBot: true, parentMessageId: 'bot-msg-1' }),
      {
        findBotMessageBinding: () => ({ sessionId: 7 }),
      },
      sessionManager,
    ),
    {
      seq: 1,
      targetSessionId: groupSession.id,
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
