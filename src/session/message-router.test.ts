import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { EventType, type XEvent } from '../event/types';
import { Store } from '../store/store';
import type { LarkInput } from '../lark/types';
import { MessageRouter } from './message-router';
import { SessionManager } from './session-manager';

const config = {
  defaultWorkspace: '/tmp/default',
  projects: [{ name: 'dracula', workspace: '/tmp/dracula' }],
  databasePath: ':memory:',
  larkAppId: 'app-id',
  larkAppSecret: 'app-secret',
  codexBin: 'codex',
};

function fixture(t: TestContext) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  const store = new Store(database, 'process-1');
  const events: XEvent[] = [];
  const dispatcher = {
    handle: () => () => {},
    dispatch: (event: XEvent) => {
      events.push(event);
      return events.length;
    },
  };
  const router = new MessageRouter(config, store, dispatcher as never, new SessionManager(store));
  return { router, store, events };
}

function p2pInput(overrides: Partial<LarkInput> = {}): LarkInput {
  return {
    tenantKey: 'tenant-1',
    messageId: 'message-1',
    senderOpenId: 'open-1',
    chatId: 'chat-1',
    chatType: 'p2p',
    messageType: 'text',
    text: 'hello',
    mentionedBot: false,
    receivedAt: 1,
    actionValue: null,
    ...overrides,
  };
}

async function processInput(
  t: TestContext,
  input: LarkInput,
): Promise<{ events: XEvent[]; store: Store }> {
  const { router, store, events } = fixture(t);
  const { inputSeq } = store.appendInput(input);
  await router.onEvent({
    eventType: EventType['input.received'],
    payload: { seq: inputSeq, ...input },
  });
  return { events, store };
}

void test('first private user input creates the default session and routes the input', async (t) => {
  const { events, store } = await processInput(t, p2pInput());
  const routed = events.filter((event) => event.eventType === EventType['input.routed']);

  assert.equal(routed.length, 1);
  assert.equal(routed[0]?.payload.sessionId, 1);
  const session = store.getSessionById(1);
  assert.equal(session?.projectName, 'default');
  assert.equal(session?.cwd, '/tmp/default');
});

void test('the projects command lists the default and configured workspaces', async (t) => {
  const { events } = await processInput(t, p2pInput({ text: '/projects' }));
  const outputs = events.filter((event) => event.eventType === EventType['lark.output']);

  assert.equal(outputs.length, 1);
  assert.equal(
    outputs[0]?.payload.content,
    ['- default: /tmp/default', '- dracula: /tmp/dracula'].join('\n'),
  );
});
