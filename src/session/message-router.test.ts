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

async function processInputs(
  t: TestContext,
  inputs: LarkInput[],
): Promise<{ events: XEvent[]; store: Store }> {
  const { router, store, events } = fixture(t);
  for (const input of inputs) {
    const { inputSeq } = store.appendInput(input);
    await router.onEvent({
      eventType: EventType['input.received'],
      payload: { seq: inputSeq, ...input },
    });
  }
  return { events, store };
}

function cardActionInput(
  actionValue: Record<string, unknown>,
  messageId = 'card-message-1',
): LarkInput {
  return {
    tenantKey: 'tenant-1',
    messageId,
    senderOpenId: 'open-1',
    chatId: 'chat-1',
    chatType: 'card_action',
    messageType: 'text',
    text: '',
    mentionedBot: false,
    receivedAt: 1,
    actionValue,
  };
}

void test('first private user input creates the default session and routes the input', async (t) => {
  const { events, store } = await processInput(t, p2pInput());
  const routed = events.filter((event) => event.eventType === EventType['input.routed']);

  assert.equal(routed.length, 1);
  assert.equal(routed[0]?.payload.sessionId, 1);
  const reactions = events.filter((event) => event.eventType === EventType['lark.reaction']);
  assert.deepEqual(
    reactions.map((event) => event.payload),
    [{ messageId: 'message-1', add: 'Get' }],
  );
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

void test('the stop command routes to the current session task', async (t) => {
  const { events } = await processInputs(t, [
    p2pInput({ messageId: 'message-1', text: 'hello' }),
    p2pInput({ messageId: 'message-2', text: '/stop' }),
  ]);
  const controls = events.filter((event) => event.eventType === EventType['task.control']);

  assert.equal(controls.length, 1);
  assert.deepEqual(controls[0]?.payload, {
    seq: 2,
    sessionId: 1,
    action: 'stop',
    requestId: null,
    questionId: null,
    answer: null,
    responderId: 'open-1',
    sourceMessageId: 'message-2',
  });
});

void test('the answer command preserves request, question, and free-text answer', async (t) => {
  const { events } = await processInputs(t, [
    p2pInput({ messageId: 'message-1', text: 'hello' }),
    p2pInput({ messageId: 'message-2', text: '/answer request-1 question-1 hello world' }),
  ]);
  const controls = events.filter((event) => event.eventType === EventType['task.control']);

  assert.equal(controls.length, 1);
  assert.deepEqual(controls[0]?.payload, {
    seq: 2,
    sessionId: 1,
    action: 'answer',
    requestId: 'request-1',
    questionId: 'question-1',
    answer: { 'question-1': 'hello world' },
    responderId: 'open-1',
    sourceMessageId: 'message-2',
  });
});

void test('an invalid answer command returns a field-specific error', async (t) => {
  const { events } = await processInputs(t, [
    p2pInput({ messageId: 'message-1', text: 'hello' }),
    p2pInput({ messageId: 'message-2', text: '/answer request-1 question-1' }),
  ]);
  const outputs = events.filter((event) => event.eventType === EventType['lark.output']);

  assert.equal(outputs.length, 1);
  assert.equal(outputs[0]?.payload.content, '无效的 /answer：answer 不能为空');
  assert.equal(
    events.some((event) => event.eventType === EventType['task.control']),
    false,
  );
});

void test('approval and answer card actions route as task controls', async (t) => {
  const { events } = await processInputs(t, [
    p2pInput({ messageId: 'message-1', text: 'hello' }),
    cardActionInput(
      {
        action: 'task_request',
        sessionId: 1,
        requestId: 7,
        decision: 'approve',
      },
      'card-message-1',
    ),
    cardActionInput(
      {
        action: 'task_answer',
        sessionId: 1,
        requestId: 'answer-1',
        questionId: 'question-1',
        answer: '选项 A',
      },
      'card-message-2',
    ),
  ]);
  const controls = events
    .filter((event) => event.eventType === EventType['task.control'])
    .map((event) => event.payload);

  assert.deepEqual(controls, [
    {
      seq: 2,
      sessionId: 1,
      action: 'approve',
      requestId: 7,
      questionId: null,
      answer: null,
      responderId: 'open-1',
      sourceMessageId: 'card-message-1',
    },
    {
      seq: 3,
      sessionId: 1,
      action: 'answer',
      requestId: 'answer-1',
      questionId: 'question-1',
      answer: { 'question-1': '选项 A' },
      responderId: 'open-1',
      sourceMessageId: 'card-message-2',
    },
  ]);
});

void test('the answer command submits multiple mcp fields at once', async (t) => {
  const { events } = await processInputs(t, [
    p2pInput({ messageId: 'message-1', text: 'hello' }),
    p2pInput({ messageId: 'message-2', text: '/answer request-1 city=上海 unit=摄氏度' }),
  ]);
  const controls = events
    .filter((event) => event.eventType === EventType['task.control'])
    .map((event) => event.payload);

  assert.deepEqual(controls, [
    {
      seq: 2,
      sessionId: 1,
      action: 'answer',
      requestId: 'request-1',
      questionId: 'city',
      answer: { city: '上海', unit: '摄氏度' },
      responderId: 'open-1',
      sourceMessageId: 'message-2',
    },
  ]);
});

void test('a Card 2.0 form submit answers every text question at once', async (t) => {
  const { events } = await processInputs(t, [
    p2pInput({ messageId: 'message-1', text: 'hello' }),
    cardActionInput(
      {
        action: 'task_answer',
        sessionId: 1,
        requestId: 'answer-1',
        city: '上海',
        unit: '摄氏度',
      },
      'card-message-2',
    ),
    cardActionInput(
      { action: 'task_answer', sessionId: 1, requestId: 'answer-2' },
      'card-message-3',
    ),
  ]);
  const controls = events
    .filter((event) => event.eventType === EventType['task.control'])
    .map((event) => event.payload);
  const outputs = events.filter((event) => event.eventType === EventType['lark.output']);

  assert.deepEqual(controls, [
    {
      seq: 2,
      sessionId: 1,
      action: 'answer',
      requestId: 'answer-1',
      questionId: 'city',
      answer: { city: '上海', unit: '摄氏度' },
      responderId: 'open-1',
      sourceMessageId: 'card-message-2',
    },
  ]);
  assert.equal(outputs[0]?.payload.content, '无效的卡片动作：answer 不能为空');
});
