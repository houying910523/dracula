import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { EventDispatcher } from '../event/event-dispatcher';
import { EventType, type XEvent } from '../event/types';
import type { OutboxEvent } from '../lark/types';
import { SessionManager } from '../session/session-manager';
import type { Session } from '../session/types';
import { Store } from '../store/store';
import { TaskManager } from './task-manager';
import type { TaskGateway } from './types';

function fixture(t: TestContext, gateway: TaskGateway = fakeGateway()) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  const store = new Store(database, 'process-1');
  const dispatcher = new EventDispatcher();
  const sessionManager = new SessionManager(store);
  const outputs: OutboxEvent[] = [];
  dispatcher.handle(EventType['task.output'], (event) => {
    outputs.push(event.payload as OutboxEvent);
  });
  const manager = new TaskManager(dispatcher, sessionManager, store, gateway);
  return { database, dispatcher, gateway, manager, outputs, sessionManager, store };
}

function fakeGateway(): TaskGateway {
  return {
    startThread: async (workspacePath) => ({
      serverEpoch: 'server-1',
      threadId: `thread-${workspacePath}`,
      name: null,
      cwd: workspacePath,
    }),
    startTurn: async (threadId) => ({
      serverEpoch: 'server-1',
      threadId,
      turnId: `turn-${threadId}`,
    }),
    steerTurn: async (threadId, expectedTurnId) => ({
      serverEpoch: 'server-1',
      threadId,
      turnId: expectedTurnId,
    }),
    interruptTurn: async () => {},
    respond: async () => {},
  };
}

function createSession(
  sessionManager: SessionManager,
  id: number,
  workspacePath = `/tmp/session-${id}`,
): Session {
  return sessionManager.createSession({
    name: `session-${id}`,
    kind: 'chat',
    replyTarget: { kind: 'p2p', chatId: `chat-${id}` },
    projectName: 'default',
    cwd: workspacePath,
    createdAt: 1,
    codexThreadId: null,
    openId: `user-${id}`,
    chatId: `chat-${id}`,
    messageId: `message-${id}`,
  });
}

function inputEvent(sessionId: number, messageId: string): XEvent {
  return {
    eventType: EventType['input.routed'],
    payload: {
      kind: 'user_input',
      chatType: 'chat',
      text: `hello-${messageId}`,
      openId: `user-${sessionId}`,
      chatId: `chat-${sessionId}`,
      messageId,
      sessionId,
      seq: 1,
      replyTarget: { kind: 'p2p', chatId: `chat-${sessionId}` },
    },
  };
}

void test('task manager routes each input to its own session runner', async (t) => {
  const { database, dispatcher, outputs, sessionManager } = fixture(t);
  const first = createSession(sessionManager, 1);
  const second = createSession(sessionManager, 2);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(first.id, 'message-1'));
  dispatcher.dispatch(inputEvent(second.id, 'message-2'));
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM task_runs').get()?.count, 2);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM task_inputs').get()?.count, 2);
  assert.deepEqual(
    database
      .prepare('SELECT session_id FROM task_runs ORDER BY session_id')
      .all()
      .map((row) => row.session_id),
    [first.id, second.id],
  );
  assert.ok(outputs.length >= 4);
});

void test('task manager allows two sessions to share one workspace', async (t) => {
  const { database, dispatcher, sessionManager } = fixture(t);
  const first = createSession(sessionManager, 1, '/tmp/shared-workspace');
  const second = createSession(sessionManager, 2, '/tmp/shared-workspace');

  dispatcher.start();
  dispatcher.dispatch(inputEvent(first.id, 'message-1'));
  dispatcher.dispatch(inputEvent(second.id, 'message-2'));
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM task_runs').get()?.count, 2);
  assert.equal(
    database.prepare("SELECT COUNT(*) AS count FROM task_runs WHERE state = 'failed'").get()?.count,
    0,
  );
});

void test('task manager does not block one session behind another', async (t) => {
  let resolveFirstTurn: () => void = () => {};
  const deferredFirstTurn = new Promise<void>((resolve) => {
    resolveFirstTurn = resolve;
  });
  const gateway: TaskGateway = {
    ...fakeGateway(),
    startTurn: async (threadId) => {
      if (threadId === 'thread-/tmp/session-1') {
        await deferredFirstTurn;
      }
      return {
        serverEpoch: 'server-1',
        threadId,
        turnId: `turn-${threadId}`,
      };
    },
  };
  const { database, dispatcher, sessionManager } = fixture(t, gateway);
  const first = createSession(sessionManager, 1);
  const second = createSession(sessionManager, 2);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(first.id, 'message-1'));
  dispatcher.dispatch(inputEvent(second.id, 'message-2'));
  await new Promise((resolve) => setImmediate(resolve));

  const runs = database
    .prepare('SELECT session_id, state FROM task_runs ORDER BY session_id')
    .all() as Array<{ session_id: number; state: string }>;
  const firstRun = runs.find((run) => run.session_id === first.id);
  const secondRun = runs.find((run) => run.session_id === second.id);

  assert.equal(secondRun?.state, 'running');
  assert.equal(firstRun?.state, 'queued');

  resolveFirstTurn();
  await dispatcher.stop();
});

void test('task manager splits codex request kinds by method', async (t) => {
  const { database, dispatcher, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  dispatcher.dispatch({
    eventType: EventType['codex.request'],
    payload: {
      serverEpoch: 'server-1',
      params: { threadId: `thread-/tmp/session-1` },
      rpcId: 'approval-1',
      method: 'item/fileChange/requestApproval',
    },
  });
  dispatcher.dispatch({
    eventType: EventType['codex.request'],
    payload: {
      serverEpoch: 'server-1',
      params: { threadId: `thread-/tmp/session-1` },
      rpcId: 'answer-1',
      method: 'item/tool/requestUserInput',
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  const kinds = database
    .prepare('SELECT kind FROM task_requests ORDER BY request_id')
    .all()
    .map((row) => row.kind);
  assert.deepEqual(kinds, ['answer', 'approval']);
});

void test('task manager forwards codex notification and request to lark', async (t) => {
  const { dispatcher, outputs, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  dispatcher.start();
  dispatcher.dispatch({
    eventType: EventType['codex.request'],
    payload: {
      serverEpoch: 'server-1',
      params: {
        threadId: `thread-/tmp/session-1`,
      },
      rpcId: 'request-1',
      method: 'item/fileChange/requestApproval',
    },
  });
  dispatcher.dispatch({
    eventType: EventType['codex.notification'],
    payload: {
      serverEpoch: 'server-1',
      params: {
        threadId: `thread-/tmp/session-1`,
        turn: {
          id: 'turn-1',
          status: 'completed',
          error: null,
        },
      },
      method: 'turn/completed',
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  const contents = outputs.map((output) => output.content ?? '');
  assert.ok(contents.some((content) => content.includes('任务结果')));
  assert.ok(contents.some((content) => content.includes('item/fileChange/requestApproval')));
});

void test('task manager ignores a codex request after the run is terminal', async (t) => {
  const { database, dispatcher, outputs, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  dispatcher.dispatch({
    eventType: EventType['codex.notification'],
    payload: {
      serverEpoch: 'server-1',
      params: {
        threadId: `thread-/tmp/session-1`,
        turn: { id: 'turn-1', status: 'completed', error: null },
      },
      method: 'turn/completed',
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  dispatcher.start();
  dispatcher.dispatch({
    eventType: EventType['codex.request'],
    payload: {
      serverEpoch: 'server-1',
      params: { threadId: `thread-/tmp/session-1` },
      rpcId: 'request-late',
      method: 'item/fileChange/requestApproval',
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM task_requests').get()?.count, 0);
  assert.ok(!outputs.some((output) => output.content?.includes('request-late')));
});

void test('task manager marks a failed gateway call and notifies lark', async (t) => {
  const failingGateway: TaskGateway = {
    ...fakeGateway(),
    startThread: async () => {
      throw new Error('codex unavailable');
    },
  };
  const { database, dispatcher, outputs, sessionManager } = fixture(t, failingGateway);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  const run = database.prepare('SELECT * FROM task_runs').get() as { state: string; error: string };
  assert.equal(run.state, 'failed');
  assert.equal(run.error, 'codex unavailable');
  assert.ok(outputs.some((output) => output.content?.includes('任务失败')));
});

void test('task manager fails a run on malformed turn completion and starts a new run', async (t) => {
  let startTurnCount = 0;
  let steerTurnCount = 0;
  const gateway: TaskGateway = {
    ...fakeGateway(),
    startTurn: async (threadId) => {
      startTurnCount += 1;
      return {
        serverEpoch: 'server-1',
        threadId,
        turnId: `turn-${startTurnCount}`,
      };
    },
    steerTurn: async (threadId, expectedTurnId) => {
      steerTurnCount += 1;
      return {
        serverEpoch: 'server-1',
        threadId,
        turnId: expectedTurnId,
      };
    },
  };
  const { database, dispatcher, outputs, sessionManager } = fixture(t, gateway);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  await new Promise((resolve) => setImmediate(resolve));
  dispatcher.dispatch({
    eventType: EventType['codex.notification'],
    payload: {
      serverEpoch: 'server-1',
      params: { threadId: `thread-/tmp/session-1` },
      method: 'turn/completed',
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  const firstRun = database.prepare('SELECT * FROM task_runs ORDER BY id').get() as {
    state: string;
    error: string;
  };
  assert.equal(firstRun.state, 'failed');
  assert.equal(firstRun.error, 'Invalid Codex payload: turn/completed');
  assert.ok(outputs.some((output) => output.content?.includes('Invalid Codex payload')));

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-2'));
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  const runs = database.prepare('SELECT id, state FROM task_runs ORDER BY id').all() as Array<{
    id: number;
    state: string;
  }>;
  assert.deepEqual(
    runs.map((run) => ({ ...run })),
    [
      { id: 1, state: 'failed' },
      { id: 2, state: 'running' },
    ],
  );
  assert.equal(startTurnCount, 2);
  assert.equal(steerTurnCount, 0);
});

void test('task manager stop waits for an in-flight runner task', async (t) => {
  let resolveStartTurn: (value: {
    serverEpoch: string;
    threadId: string;
    turnId: string;
  }) => void = () => {};
  const gateway: TaskGateway = {
    ...fakeGateway(),
    startTurn: () =>
      new Promise((resolve) => {
        resolveStartTurn = resolve;
      }),
  };
  const { database, dispatcher, manager, sessionManager } = fixture(t, gateway);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  await new Promise((resolve) => setImmediate(resolve));

  const stopping = manager.stop();
  resolveStartTurn({
    serverEpoch: 'server-1',
    threadId: `thread-/tmp/session-1`,
    turnId: `turn-thread-/tmp/session-1`,
  });
  await stopping;

  const run = database.prepare('SELECT * FROM task_runs').get() as { state: string };
  assert.equal(run.state, 'running');
});

void test('task manager stop rejects inputs that arrive while stopping', async (t) => {
  let resolveStartTurn: (value: {
    serverEpoch: string;
    threadId: string;
    turnId: string;
  }) => void = () => {};
  const gateway: TaskGateway = {
    ...fakeGateway(),
    startTurn: () =>
      new Promise((resolve) => {
        resolveStartTurn = resolve;
      }),
  };
  const { database, dispatcher, manager, sessionManager } = fixture(t, gateway);
  const first = createSession(sessionManager, 1);
  const second = createSession(sessionManager, 2);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(first.id, 'message-1'));
  await new Promise((resolve) => setImmediate(resolve));

  const stopping = manager.stop();
  dispatcher.dispatch(inputEvent(second.id, 'message-2'));
  resolveStartTurn({
    serverEpoch: 'server-1',
    threadId: `thread-/tmp/session-1`,
    turnId: `turn-thread-/tmp/session-1`,
  });
  await stopping;
  await dispatcher.stop();

  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM task_runs').get()?.count, 1);
});

void test('task manager marks a request resolved after the runner responds', async (t) => {
  const { database, dispatcher, manager, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  dispatcher.dispatch({
    eventType: EventType['codex.request'],
    payload: {
      serverEpoch: 'server-1',
      params: { threadId: `thread-/tmp/session-1` },
      rpcId: 'request-1',
      method: 'item/fileChange/requestApproval',
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  manager.onRequestResolved({
    sessionId: session.id,
    runId: 1,
    requestId: 'request-1',
    responderId: 'user-1',
    answer: 'accept',
  });

  const request = database
    .prepare('SELECT * FROM task_requests WHERE request_id = ?')
    .get('request-1') as { state: string; responder_id: string; answer: string };
  assert.equal(request.state, 'resolved');
  assert.equal(request.responder_id, 'user-1');
  assert.equal(request.answer, 'accept');
});

void test('task manager marks unresolved requests expired when the turn completes', async (t) => {
  const { database, dispatcher, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  dispatcher.dispatch({
    eventType: EventType['codex.request'],
    payload: {
      serverEpoch: 'server-1',
      params: { threadId: `thread-/tmp/session-1` },
      rpcId: 'request-1',
      method: 'item/fileChange/requestApproval',
    },
  });
  dispatcher.dispatch({
    eventType: EventType['codex.notification'],
    payload: {
      serverEpoch: 'server-1',
      params: {
        threadId: `thread-/tmp/session-1`,
        turn: { id: 'turn-1', status: 'completed', error: null },
      },
      method: 'turn/completed',
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  const request = database
    .prepare('SELECT * FROM task_requests WHERE request_id = ?')
    .get('request-1') as { state: string };
  assert.equal(request.state, 'expired');
});

void test('task manager stores numeric request ids only at the persistence boundary', async (t) => {
  const { database, dispatcher, manager, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  dispatcher.dispatch({
    eventType: EventType['codex.request'],
    payload: {
      serverEpoch: 'server-1',
      params: { threadId: `thread-/tmp/session-1` },
      rpcId: 123,
      method: 'item/fileChange/requestApproval',
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  const request = database
    .prepare('SELECT * FROM task_requests WHERE request_id = ?')
    .get('123') as { state: string };
  assert.equal(request.state, 'pending');

  manager.onRequestResolved({
    sessionId: session.id,
    runId: 1,
    requestId: 123,
    responderId: 'user-1',
    answer: null,
  });

  const resolved = database
    .prepare('SELECT * FROM task_requests WHERE request_id = ?')
    .get('123') as { state: string; responder_id: string };
  assert.equal(resolved.state, 'resolved');
  assert.equal(resolved.responder_id, 'user-1');
});
