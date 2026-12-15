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
  const patches: Array<{ cardKey: string; card: { header: { title: { content: string } } } }> = [];
  dispatcher.handle(EventType['lark.card.patch'], (event) => {
    patches.push(event.payload as (typeof patches)[number]);
  });
  const manager = new TaskManager(dispatcher, sessionManager, store, gateway);
  return { database, dispatcher, gateway, manager, outputs, patches, sessionManager, store };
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

function codexRequestEvent(
  sessionId: number,
  requestId: string | number,
  method: string,
  params: Record<string, unknown> = {},
): XEvent {
  const baseParams = validRequestParams(method);
  return {
    eventType: EventType['codex.request'],
    payload: {
      serverEpoch: 'server-1',
      params: {
        threadId: `thread-/tmp/session-${sessionId}`,
        ...baseParams,
        ...params,
      },
      rpcId: requestId,
      method,
    },
  };
}

function validRequestParams(method: string): Record<string, unknown> {
  const base = { turnId: 'turn-1', itemId: 'item-1', startedAtMs: 1 };
  if (method === 'item/commandExecution/requestApproval') {
    return { ...base, kind: 'command', environmentId: null };
  }
  if (method === 'item/permissions/requestApproval') {
    return {
      ...base,
      environmentId: null,
      cwd: '/tmp',
      reason: null,
      permissions: { network: null, fileSystem: null },
    };
  }
  if (method === 'item/tool/requestUserInput') {
    return {
      ...base,
      questions: [
        {
          id: 'question-1',
          header: '选择',
          question: '请选择一个选项',
          isOther: false,
          isSecret: false,
          options: [{ label: '选项 A', description: '第一个选项' }],
        },
      ],
      isBlocking: true,
      autoResolutionMs: null,
    };
  }
  if (method === 'mcpServer/elicitation/request') {
    return {
      turnId: null,
      serverName: 'server',
      environmentId: null,
      mode: 'form',
      _meta: null,
      message: '请填写表单',
      requestedSchema: {
        type: 'object',
        properties: {
          city: { type: 'string' },
          unit: { type: 'string' },
        },
        required: ['city', 'unit'],
      },
    };
  }
  return base;
}

function controlEvent(
  sessionId: number,
  action: 'stop' | 'approve' | 'deny' | 'answer',
  overrides: Record<string, unknown> = {},
): XEvent {
  return {
    eventType: EventType['task.control'],
    payload: {
      seq: 10,
      sessionId,
      action,
      requestId: action === 'stop' ? null : 'request-1',
      questionId: action === 'answer' ? 'question-1' : null,
      answer: action === 'answer' ? '选项 A' : null,
      responderId: 'user-1',
      sourceMessageId: 'message-1',
      ...overrides,
    },
  };
}

function notificationEvent(
  sessionId: number,
  method: string,
  params: Record<string, unknown>,
): XEvent {
  return {
    eventType: EventType['codex.notification'],
    payload: {
      serverEpoch: 'server-1',
      method,
      params: {
        threadId: `thread-/tmp/session-${sessionId}`,
        ...params,
      },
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
  assert.deepEqual(
    outputs.map((output) => output.cardKey),
    [`progress:${first.id}`, `progress:${second.id}`],
  );
  assert.ok(outputs.every((output) => output.card?.header.title.content === '任务进行中'));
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
  const { database, dispatcher, manager, sessionManager } = fixture(t, gateway);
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
  await manager.stop();
});

void test('task control does not block the global dispatcher while stop waits in the FIFO', async (t) => {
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
  const { database, dispatcher, manager, sessionManager } = fixture(t, gateway);
  const first = createSession(sessionManager, 1);
  const second = createSession(sessionManager, 2);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(first.id, 'message-1'));
  await new Promise((resolve) => setImmediate(resolve));
  dispatcher.dispatch(inputEvent(second.id, 'message-2'));
  await new Promise((resolve) => setImmediate(resolve));
  dispatcher.dispatch(controlEvent(first.id, 'stop'));
  dispatcher.dispatch(inputEvent(second.id, 'message-3'));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM task_inputs').get()?.count, 3);
  assert.equal(
    database.prepare('SELECT state FROM task_runs WHERE session_id = ?').get(second.id)?.state,
    'running',
  );

  resolveFirstTurn();
  await dispatcher.stop();
  await manager.stop();
  assert.equal(
    database.prepare('SELECT state FROM task_runs WHERE session_id = ?').get(first.id)?.state,
    'stopped',
  );
});

void test('a stop after a failed input does not report the task as stopped', async (t) => {
  const gateway: TaskGateway = {
    ...fakeGateway(),
    startTurn: async () => {
      throw new Error('turn failed');
    },
  };
  const { database, dispatcher, manager, outputs, sessionManager } = fixture(t, gateway);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  await new Promise((resolve) => setImmediate(resolve));
  dispatcher.dispatch(controlEvent(session.id, 'stop'));
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();
  await manager.stop();

  assert.equal(
    database.prepare('SELECT state FROM task_runs WHERE session_id = ?').get(session.id)?.state,
    'failed',
  );
  assert.ok(outputs.some((output) => output.content === '任务失败：turn failed'));
  assert.ok(!outputs.some((output) => output.content === '任务已停止'));
  assert.ok(outputs.some((output) => output.content === '当前会话没有可停止的任务'));
});

void test('an invalid codex request gives the user visible feedback', async (t) => {
  const { database, dispatcher, outputs, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  await new Promise((resolve) => setImmediate(resolve));
  dispatcher.dispatch({
    eventType: EventType['codex.request'],
    payload: {
      serverEpoch: 'server-1',
      params: { threadId: `thread-/tmp/session-${session.id}` },
      rpcId: 'invalid-request',
      method: 'item/tool/requestUserInput',
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM task_requests').get()?.count, 0);
  assert.ok(
    outputs.some((output) => output.content === 'Codex 请求格式无效：item/tool/requestUserInput'),
  );
});

void test('task manager splits codex request kinds by method', async (t) => {
  const { database, dispatcher, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  dispatcher.dispatch(
    codexRequestEvent(session.id, 'approval-1', 'item/fileChange/requestApproval'),
  );
  dispatcher.dispatch(codexRequestEvent(session.id, 'answer-1', 'item/tool/requestUserInput'));
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  const kinds = database
    .prepare('SELECT kind FROM task_requests ORDER BY request_id')
    .all()
    .map((row) => row.kind);
  assert.deepEqual(kinds, ['answer', 'approval']);
});

void test('task manager stops only the requested session and expires its requests', async (t) => {
  const { database, dispatcher, outputs, sessionManager } = fixture(t);
  const first = createSession(sessionManager, 1);
  const second = createSession(sessionManager, 2);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(first.id, 'message-1'));
  dispatcher.dispatch(inputEvent(second.id, 'message-2'));
  dispatcher.dispatch(codexRequestEvent(first.id, 'request-1', 'item/fileChange/requestApproval'));
  dispatcher.dispatch(controlEvent(first.id, 'stop'));
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  const runs = database.prepare('SELECT * FROM task_runs ORDER BY session_id').all() as Array<{
    session_id: number;
    state: string;
    thread_id: string | null;
    turn_id: string | null;
    result: string | null;
    error: string | null;
  }>;
  assert.equal(runs[0]?.session_id, first.id);
  assert.equal(runs[0]?.state, 'stopped');
  assert.equal(runs[0]?.thread_id, `thread-/tmp/session-${first.id}`);
  assert.equal(runs[0]?.turn_id, `turn-thread-/tmp/session-${first.id}`);
  assert.equal(runs[0]?.result, null);
  assert.equal(runs[0]?.error, null);
  assert.equal(runs[1]?.state, 'running');
  assert.equal(
    database.prepare("SELECT state FROM task_requests WHERE request_id = 'request-1'").get()?.state,
    'expired',
  );
  assert.ok(outputs.some((output) => output.content === '任务已停止'));
});

void test('task manager reports when a session has no stoppable task', async (t) => {
  const { dispatcher, outputs, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(controlEvent(session.id, 'stop'));
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  assert.ok(outputs.some((output) => output.content === '当前会话没有可停止的任务'));
});

void test('task manager submits an approval once and rejects duplicates', async (t) => {
  const responses: unknown[] = [];
  const gateway: TaskGateway = {
    ...fakeGateway(),
    respond: async (_serverEpoch, _requestId, response) => {
      responses.push(response);
    },
  };
  const { database, dispatcher, outputs, sessionManager } = fixture(t, gateway);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  dispatcher.dispatch(
    codexRequestEvent(session.id, 'request-1', 'item/fileChange/requestApproval'),
  );
  await new Promise((resolve) => setImmediate(resolve));
  dispatcher.dispatch(controlEvent(session.id, 'approve'));
  await new Promise((resolve) => setImmediate(resolve));
  dispatcher.dispatch(controlEvent(session.id, 'approve'));
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  assert.deepEqual(responses, [{ decision: 'accept' }]);
  const request = database
    .prepare("SELECT * FROM task_requests WHERE request_id = 'request-1'")
    .get() as { kind: string; state: string; responder_id: string; answer: string | null };
  assert.equal(request.kind, 'approval');
  assert.equal(request.state, 'resolved');
  assert.equal(request.responder_id, 'user-1');
  assert.equal(request.answer, null);
  assert.ok(outputs.some((output) => output.content === '审批已提交'));
  assert.ok(outputs.some((output) => output.content === '请求已处理'));
});

void test('task manager submits an answer once and rejects duplicates', async (t) => {
  const responses: unknown[] = [];
  const gateway: TaskGateway = {
    ...fakeGateway(),
    respond: async (_serverEpoch, _requestId, response) => {
      responses.push(response);
    },
  };
  const { database, dispatcher, outputs, sessionManager } = fixture(t, gateway);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  dispatcher.dispatch(
    codexRequestEvent(session.id, 'request-1', 'item/tool/requestUserInput', {
      questions: [
        {
          id: 'question-1',
          header: '选择',
          question: '请选择一个选项',
          isOther: false,
          isSecret: false,
          options: [{ label: '选项 A', description: '第一个选项' }],
        },
      ],
    }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  dispatcher.dispatch(controlEvent(session.id, 'answer'));
  await new Promise((resolve) => setImmediate(resolve));
  dispatcher.dispatch(controlEvent(session.id, 'answer'));
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  assert.deepEqual(responses, [
    {
      answers: {
        'question-1': {
          answers: ['选项 A'],
        },
      },
    },
  ]);
  const request = database
    .prepare("SELECT * FROM task_requests WHERE request_id = 'request-1'")
    .get() as { kind: string; state: string; responder_id: string; answer: string };
  assert.equal(request.kind, 'answer');
  assert.equal(request.state, 'resolved');
  assert.equal(request.responder_id, 'user-1');
  assert.equal(request.answer, '选项 A');
  assert.ok(outputs.some((output) => output.content === '答案已提交'));
  assert.ok(outputs.some((output) => output.content === '请求已处理'));
});

void test('task manager forwards readable notification bodies', async (t) => {
  const { dispatcher, outputs, patches, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);
  const notifications: Array<[string, Record<string, unknown>]> = [
    [
      'item/completed',
      {
        turnId: 'turn-1',
        item: {
          type: 'agentMessage',
          id: 'item-1',
          text: '任务结果正文',
        },
      },
    ],
    [
      'item/completed',
      {
        turnId: 'turn-1',
        item: {
          type: 'plan',
          id: 'item-2',
          text: '计划正文',
        },
      },
    ],
    [
      'item/completed',
      {
        turnId: 'turn-1',
        item: {
          type: 'reasoning',
          id: 'item-3',
          summary: ['推理摘要'],
          content: [],
        },
      },
    ],
    [
      'item/completed',
      {
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'item-4',
          command: 'npm test',
          status: 'completed',
          aggregatedOutput: 'all tests passed',
        },
      },
    ],
    [
      'item/completed',
      {
        turnId: 'turn-1',
        item: {
          type: 'fileChange',
          id: 'item-5',
          changes: [{ path: 'src/index.ts', kind: 'modify', diff: '' }],
          status: 'completed',
        },
      },
    ],
    [
      'turn/plan/updated',
      {
        turnId: 'turn-1',
        explanation: '计划说明',
        plan: [{ step: '实现功能', status: 'in_progress' }],
      },
    ],
    [
      'error',
      {
        turnId: 'turn-1',
        error: { message: '服务暂时不可用' },
        willRetry: true,
      },
    ],
  ];

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  await new Promise((resolve) => setImmediate(resolve));
  for (const [method, params] of notifications) {
    dispatcher.dispatch(notificationEvent(session.id, method, params));
  }
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  // turn/start opened the progress card; every notification patches it in place.
  assert.equal(outputs.length, 1);
  assert.equal(patches.length, notifications.length);
  assert.ok(patches.every((patch) => patch.cardKey === `progress:${session.id}`));
  const rendered = JSON.stringify([outputs, patches]);
  for (const expected of [
    '任务结果正文',
    '计划正文',
    '推理摘要',
    'npm test',
    'all tests passed',
    'src/index.ts',
    '计划说明',
    '实现功能',
    '服务暂时不可用',
  ]) {
    assert.ok(rendered.includes(expected), `notification body missing: ${expected}`);
  }
});

void test('task manager sends a placeholder for empty notification bodies', async (t) => {
  const { dispatcher, patches, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  await new Promise((resolve) => setImmediate(resolve));
  dispatcher.dispatch(
    notificationEvent(session.id, 'item/completed', {
      turnId: 'turn-1',
      item: { type: 'contextCompaction', id: 'item-1' },
    }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  assert.ok(JSON.stringify(patches).includes('contextCompaction 已完成。'));
});

void test('task manager reports invalid notification payloads without stopping other sessions', async (t) => {
  const { dispatcher, patches, sessionManager } = fixture(t);
  const first = createSession(sessionManager, 1);
  const second = createSession(sessionManager, 2);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(first.id, 'message-1'));
  dispatcher.dispatch(inputEvent(second.id, 'message-2'));
  await new Promise((resolve) => setImmediate(resolve));
  dispatcher.dispatch(notificationEvent(first.id, 'item/completed', { turnId: 'turn-1' }));
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  assert.ok(JSON.stringify(patches).includes('通知格式无效：item/completed'));
  assert.equal(dispatcher.getLastError(), undefined);
});

void test('task manager swaps reactions from received to typing to done', async (t) => {
  const { dispatcher, outputs, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);
  const reactions: unknown[] = [];
  dispatcher.handle(EventType['lark.reaction'], (event) => {
    reactions.push(event.payload);
  });

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  await new Promise((resolve) => setImmediate(resolve));
  dispatcher.dispatch(
    notificationEvent(session.id, 'turn/completed', {
      turnId: 'turn-1',
      turn: { id: 'turn-1', status: 'completed', error: null },
    }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  assert.deepEqual(reactions, [
    { messageId: 'message-1', remove: 'Get', add: 'Typing' },
    { messageId: 'message-1', remove: 'Typing', add: 'DONE' },
  ]);
  assert.ok(!JSON.stringify(outputs).includes('通知格式无效：turn/start'));
});

void test('task manager freezes the request card in place once it is resolved', async (t) => {
  const { dispatcher, manager, outputs, patches, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  dispatcher.dispatch(
    codexRequestEvent(session.id, 'request-1', 'item/fileChange/requestApproval'),
  );
  await new Promise((resolve) => setImmediate(resolve));
  manager.onRequestResolved({
    sessionId: session.id,
    runId: 1,
    requestId: 'request-1',
    decision: 'deny',
    responderId: 'user-1',
    answer: null,
  });
  manager.onRequestExpired({ sessionId: session.id, runId: 1, requestId: 'request-1' });
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  assert.equal(outputs.filter((output) => output.cardKey === 'request:1:request-1').length, 1);
  assert.equal(patches.length, 1);
  assert.equal(patches[0]?.cardKey, 'request:1:request-1');
  assert.equal(patches[0]?.card.header.title.content, 'Codex 文件变更审批');
  assert.ok(JSON.stringify(patches[0]).includes('<at id=user-1></at> 拒绝'));
  assert.ok(!JSON.stringify(patches[0]).includes('"tag":"button"'));
});

void test('task manager lets only the turn actor approve a request', async (t) => {
  const { dispatcher, outputs, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  dispatcher.dispatch(
    codexRequestEvent(session.id, 'request-1', 'item/fileChange/requestApproval'),
  );
  await new Promise((resolve) => setImmediate(resolve));
  dispatcher.dispatch({
    eventType: EventType['task.control'],
    payload: {
      seq: 1,
      sessionId: session.id,
      action: 'approve',
      requestId: 'request-1',
      questionId: null,
      answer: null,
      responderId: 'someone-else',
      sourceMessageId: 'card-message-1',
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  assert.ok(outputs.some((output) => output.content === '仅发起本轮对话的成员可以处理该请求'));
});

void test('task manager keeps the progress card open when a turn is steered', async (t) => {
  const { dispatcher, outputs, patches, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  await new Promise((resolve) => setImmediate(resolve));
  dispatcher.dispatch(inputEvent(session.id, 'message-2'));
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  assert.equal(outputs.length, 1);
  assert.equal(patches.length, 1);
  assert.ok(JSON.stringify(patches[0]).includes('追加输入'));
});

void test('task manager maps every supported request method to an operable card', async (t) => {
  const { database, dispatcher, outputs, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);
  const methods: Array<[string, string, 'approval' | 'answer']> = [
    ['item/commandExecution/requestApproval', 'request-command', 'approval'],
    ['item/fileChange/requestApproval', 'request-file', 'approval'],
    ['item/permissions/requestApproval', 'request-permissions', 'approval'],
    ['item/tool/requestUserInput', 'request-user-input', 'answer'],
    ['mcpServer/elicitation/request', 'request-elicitation', 'answer'],
  ];

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  await new Promise((resolve) => setImmediate(resolve));
  for (const [method, requestId] of methods) {
    dispatcher.dispatch(codexRequestEvent(session.id, requestId, method));
  }
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM task_requests').get()?.count, 5);
  assert.deepEqual(
    database
      .prepare('SELECT request_id, kind FROM task_requests ORDER BY request_id')
      .all()
      .map((row) => ({
        request_id: (row as { request_id: string }).request_id,
        kind: (row as { kind: 'approval' | 'answer' }).kind,
      })),
    [
      { request_id: 'request-command', kind: 'approval' },
      { request_id: 'request-elicitation', kind: 'answer' },
      { request_id: 'request-file', kind: 'approval' },
      { request_id: 'request-permissions', kind: 'approval' },
      { request_id: 'request-user-input', kind: 'answer' },
    ],
  );
  const cards = JSON.stringify(outputs);
  for (const [method, requestId] of methods) {
    assert.ok(cards.includes(requestId), `request card missing: ${method}`);
  }
});

void test('task manager forwards codex notification and request to lark', async (t) => {
  const { dispatcher, outputs, patches, sessionManager } = fixture(t);
  const session = createSession(sessionManager, 1);

  dispatcher.start();
  dispatcher.dispatch(inputEvent(session.id, 'message-1'));
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  dispatcher.start();
  dispatcher.dispatch(
    codexRequestEvent(session.id, 'request-1', 'item/fileChange/requestApproval'),
  );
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

  const cards = outputs.map((output) => output.card).filter((card) => card !== undefined);
  assert.ok(cards.some((card) => JSON.stringify(card).includes('request-1')));
  assert.ok(
    patches.some(
      (patch) =>
        patch.cardKey === `progress:${session.id}` &&
        patch.card.header.title.content === '任务完成',
    ),
  );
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
  dispatcher.dispatch(
    codexRequestEvent(session.id, 'request-late', 'item/fileChange/requestApproval'),
  );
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
  const { database, dispatcher, patches, sessionManager } = fixture(t, gateway);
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
  assert.ok(
    patches.some(
      (patch) =>
        patch.card.header.title.content === '任务失败' &&
        JSON.stringify(patch.card).includes('Invalid Codex payload'),
    ),
  );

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
  dispatcher.dispatch(
    codexRequestEvent(session.id, 'request-1', 'item/fileChange/requestApproval'),
  );
  await new Promise((resolve) => setImmediate(resolve));
  await dispatcher.stop();

  manager.onRequestResolved({
    sessionId: session.id,
    runId: 1,
    requestId: 'request-1',
    decision: 'answer',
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
  dispatcher.dispatch(
    codexRequestEvent(session.id, 'request-1', 'item/fileChange/requestApproval'),
  );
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
  dispatcher.dispatch(codexRequestEvent(session.id, 123, 'item/fileChange/requestApproval'));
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
    decision: 'approve',
    responderId: 'user-1',
    answer: null,
  });

  const resolved = database
    .prepare('SELECT * FROM task_requests WHERE request_id = ?')
    .get('123') as { state: string; responder_id: string };
  assert.equal(resolved.state, 'resolved');
  assert.equal(resolved.responder_id, 'user-1');
});
