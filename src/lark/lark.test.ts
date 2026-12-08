import assert from 'node:assert/strict';
import type { CardActionEvent } from '@larksuiteoapi/node-sdk';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { Config } from '../config';
import { EventType, type XEvent } from '../event/types';
import { EventDispatcher } from '../event/event-dispatcher';
import { Store } from '../store/store';
import { MessageRouter } from '../session/message-router';
import { SessionManager } from '../session/session-manager';
import * as renderer from './lark-card-renderer';
import { createReplyTarget, LarkTransport, normalizeLarkMessage } from './lark';
import type { LarkMessageEvent, ReplyTarget } from './types';

const config: Config = {
  defaultWorkspace: '/tmp',
  projects: [],
  databasePath: ':memory:',
  larkAppId: 'app-id',
  larkAppSecret: 'app-secret',
  codexBin: 'codex',
};

function fixture(t: TestContext) {
  const database = new DatabaseSync(':memory:');
  const store = new Store(database, 'process-1');
  t.after(() => database.close());
  return { database, store };
}

function event(overrides: Partial<LarkMessageEvent> = {}): LarkMessageEvent {
  return {
    event_id: 'event-1',
    tenant_key: 'tenant-1',
    sender: {
      sender_type: 'user',
      sender_id: { open_id: 'sender-open-id' },
      tenant_key: 'tenant-1',
    },
    message: {
      message_id: 'message-1',
      create_time: '1',
      chat_id: 'chat-1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'hello' }),
    },
    ...overrides,
  };
}

function fakeClient() {
  const calls: unknown[] = [];
  return {
    calls,
    client: {
      async request(payload: unknown) {
        calls.push({ method: 'request', payload });
        return { bot: { open_id: 'bot-open-id' } };
      },
      im: {
        message: {
          async create(payload: unknown) {
            calls.push({ method: 'create', payload });
            return { data: { message_id: 'sent-message-1' } };
          },
          async reply(payload: unknown) {
            calls.push({ method: 'reply', payload });
            return { data: { message_id: 'reply-message-1', thread_id: 'thread-1' } };
          },
          async patch(payload: unknown) {
            calls.push({ method: 'patch', payload });
            return {};
          },
        },
      },
    },
  };
}

void test('normalizeLarkMessage accepts any p2p user text message', () => {
  assert.deepEqual(normalizeLarkMessage('bot-open-id', event(), 10), {
    tenantKey: 'tenant-1',
    messageId: 'message-1',
    eventId: 'event-1',
    senderOpenId: 'sender-open-id',
    chatId: 'chat-1',
    chatType: 'p2p',
    messageType: 'text',
    text: 'hello',
    rootMessageId: undefined,
    parentMessageId: undefined,
    threadId: undefined,
    mentionedBot: false,
    receivedAt: 10,
    actionValue: null,
  });
});

void test('normalizeLarkMessage ignores bot and non-text messages', () => {
  assert.equal(
    normalizeLarkMessage(
      'bot-open-id',
      event({ sender: { sender_type: 'bot', sender_id: { open_id: 'bot-open-id' } } }),
    ),
    undefined,
  );
  assert.equal(
    normalizeLarkMessage(
      'bot-open-id',
      event({ message: { ...event().message, message_type: 'image' } }),
    ),
    undefined,
  );
});

void test('normalizeLarkMessage strips only the current bot mention key', () => {
  const input = normalizeLarkMessage(
    'bot-open-id',
    event({
      message: {
        ...event().message,
        chat_type: 'group',
        root_id: 'root-1',
        thread_id: 'thread-1',
        content: JSON.stringify({ text: '@_user_1 please ask @_user_2' }),
        mentions: [
          { key: '@_user_1', id: { open_id: 'bot-open-id' }, name: 'Dracula' },
          { key: '@_user_2', id: { open_id: 'bob' }, name: 'Bob' },
        ],
      },
    }),
    20,
  );

  assert.equal(input?.chatType, 'group');
  assert.equal(input?.rootMessageId, 'root-1');
  assert.equal(input?.threadId, 'thread-1');
  assert.equal(input?.mentionedBot, true);
  assert.equal(input?.text, 'please ask @_user_2');
});

void test('createReplyTarget derives addressable p2p and group reply targets', () => {
  const p2p = normalizeLarkMessage('bot-open-id', event(), 1);
  assert.deepEqual(createReplyTarget(p2p!), { kind: 'p2p', chatId: 'chat-1' });

  const group = normalizeLarkMessage(
    'bot-open-id',
    event({
      message: {
        ...event().message,
        chat_type: 'group',
        root_id: 'root-1',
        content: JSON.stringify({ text: 'hello' }),
      },
    }),
    1,
  );
  assert.deepEqual(createReplyTarget(group!), {
    kind: 'group_reply',
    chatId: 'chat-1',
    parentMessageId: 'root-1',
  });
});

void test('group replies target their parent message', () => {
  const input = normalizeLarkMessage(
    'bot-open-id',
    event({
      message: {
        ...event().message,
        chat_type: 'group',
        parent_id: 'parent-1',
        content: JSON.stringify({ text: '@_user_1 hello' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'bot-open-id' }, name: 'Dracula' }],
      },
    }),
    1,
  );

  assert.equal(input?.rootMessageId, undefined);
  assert.deepEqual(createReplyTarget(input!), {
    kind: 'group_reply',
    chatId: 'chat-1',
    parentMessageId: 'parent-1',
  });
});

void test('acceptMessage fetches bot identity on start and dispatches each new text input once', async (t) => {
  const { database, store } = fixture(t);
  const dispatched: XEvent[] = [];
  const sdk = fakeClient();
  const transport = new LarkTransport(
    config,
    store,
    {
      dispatch(input: XEvent) {
        dispatched.push(input);
        return dispatched.length;
      },
      handle: () => () => {},
    } as never,
    renderer,
    {
      client: sdk.client,
      wsClient: { start: async () => {}, close: () => {} },
    },
  );

  await transport.start();
  await transport.acceptMessage(event());
  await transport.acceptMessage(event());

  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]?.eventType, EventType['input.received']);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM inbox').get()?.count, 1);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM control_events').get()?.count, 1);
});

void test('group text without bot mention is dispatched for router binding decision', async (t) => {
  const { store } = fixture(t);
  const dispatched: XEvent[] = [];
  const sdk = fakeClient();
  const transport = new LarkTransport(
    config,
    store,
    {
      dispatch: (input: XEvent) => (dispatched.push(input), dispatched.length),
      handle: () => () => {},
    } as never,
    renderer,
    { client: sdk.client, wsClient: { start: async () => {}, close: () => {} } },
  );
  const root = {
    ...event().message,
    chat_type: 'group',
    root_id: 'root-1',
    content: JSON.stringify({ text: '@_user_1 start' }),
    mentions: [{ key: '@_user_1', id: { open_id: 'bot-open-id' }, name: 'Dracula' }],
  } satisfies LarkMessageEvent['message'];

  await transport.start();
  await transport.acceptMessage(
    event({
      event_id: 'event-2',
      message: {
        ...root,
        message_id: 'message-2',
        content: JSON.stringify({ text: 'continue' }),
        mentions: [],
      },
    }),
  );

  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]?.eventType, EventType['input.received']);
  assert.equal((dispatched[0]?.payload as { mentionedBot?: boolean }).mentionedBot, false);
});

void test('card action pagination routes through the session command', async (t) => {
  const { store } = fixture(t);
  const dispatcher = new EventDispatcher();
  const outputs: XEvent[] = [];
  dispatcher.handle(EventType['lark.output'], (event) => {
    outputs.push(event);
  });
  new MessageRouter(config, store, dispatcher, new SessionManager(store));
  const sdk = fakeClient();
  const transport = new LarkTransport(config, store, dispatcher, renderer, {
    client: sdk.client,
    wsClient: { start: async () => {}, close: () => {} },
  });

  dispatcher.start();
  await transport.acceptCardAction({
    messageId: 'card-message-1',
    chatId: 'chat-1',
    operator: { openId: 'sender-open-id' },
    action: { value: { action: 'sessions', pageNo: 2 }, tag: 'button' },
  } satisfies CardActionEvent);
  await dispatcher.stop();

  assert.equal(outputs.length, 1);
  assert.ok(outputs[0]?.payload.card);
});

void test('onOutputEvent renders reply content and sends it to the reply target', async (t) => {
  const { store } = fixture(t);
  const sdk = fakeClient();
  const transport = new LarkTransport(config, store, { dispatch: () => 1 } as never, renderer, {
    client: sdk.client,
    wsClient: { start: async () => {}, close: () => {} },
  });

  await transport.onOutputEvent({
    eventType: EventType['lark.output'],
    payload: {
      replyTarget: { kind: 'p2p', chatId: 'chat-1' },
      content: 'hello',
    },
  });

  assert.equal(sdk.calls.length, 1);
  const call = sdk.calls[0] as {
    method: string;
    payload: { data: { receive_id: string; content: string; uuid: string } };
  };
  assert.equal(call.method, 'create');
  assert.equal(call.payload.data.receive_id, 'chat-1');
  assert.equal(JSON.parse(call.payload.data.content).i18n_elements.zh_cn[0].content, 'hello');
  assert.match(call.payload.data.uuid, /^[0-9a-f-]{36}$/);
});
