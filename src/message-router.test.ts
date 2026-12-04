import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Config } from './config';
import type { LarkInput } from './lark/types';
import {
  type BotMessageBindingResolver,
  MessageRouter,
  type PreparedInput,
} from './message-router';
import type { SessionManager } from './session/session-manager';
import type { Store, Transaction } from './store/store';
import type { EventDispatcher } from './event/event-dispatcher';

const config: Config = {
  defaultWorkspace: '/tmp',
  projects: [],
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

async function route(message: LarkInput, resolver?: BotMessageBindingResolver) {
  const router = new MessageRouter(
    {} as Store,
    {} as EventDispatcher,
    {} as SessionManager,
    resolver,
  );
  const prepared = await router['prepareInput']({
    seq: 1,
    arrivalEventSeq: 2,
    message,
  });
  return router['routeInput']({} as Transaction, prepared as PreparedInput);
}

void test('routes p2p text and supported p2p commands', async () => {
  assert.deepEqual(await route(input()), {
    status: 'accepted',
    intent: { kind: 'p2p_current', text: 'hello' },
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
  assert.deepEqual(await route(input({ text: '/new demo' })), {
    status: 'accepted',
    intent: { kind: 'p2p_new', projectName: 'demo' },
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
  assert.deepEqual(await route(input({ text: '/new' })), {
    status: 'accepted',
    intent: { kind: 'p2p_new' },
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
  assert.deepEqual(await route(input({ text: '/sessions' })), {
    status: 'accepted',
    intent: { kind: 'p2p_sessions' },
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
  assert.deepEqual(await route(input({ text: '/use 42' })), {
    status: 'accepted',
    intent: { kind: 'p2p_use', sessionId: 42 },
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
});

void test('rejects invalid p2p commands before task routing', async () => {
  assert.deepEqual(await route(input({ text: '/use nope' })), {
    status: 'rejected',
    reason: '/use requires a numeric session id',
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
  assert.deepEqual(await route(input({ text: '/wat' })), {
    status: 'rejected',
    reason: 'Unknown command: /wat',
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
  });
});

void test('routes normal group input by mention and bot reply binding', async () => {
  assert.deepEqual(await route(input({ chatType: 'group', mentionedBot: false })), {
    status: 'ignored',
    reason: 'group message did not mention bot',
    replyTarget: { kind: 'group', chatId: 'chat-1' },
  });
  assert.deepEqual(await route(input({ chatType: 'group', mentionedBot: true })), {
    status: 'accepted',
    intent: { kind: 'group_new', text: 'hello' },
    replyTarget: { kind: 'group', chatId: 'chat-1' },
  });
  assert.deepEqual(
    await route(input({ chatType: 'group', mentionedBot: true, parentMessageId: 'bot-msg-1' }), {
      findBotMessageBinding: () => ({ sessionId: 7 }),
    }),
    {
      status: 'accepted',
      intent: {
        kind: 'group_continue',
        text: 'hello',
        botMessageId: 'bot-msg-1',
        sessionId: 7,
      },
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
      status: 'rejected',
      reason: 'replied bot message is not bound to a known session',
      replyTarget: { kind: 'group_reply', chatId: 'chat-1', parentMessageId: 'unknown-bot-msg' },
    },
  );
});
