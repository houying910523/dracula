import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TaskRunner } from './task-runner';
import type { TaskGateway, TaskRunnerObserver } from './types';
import type { RpcId } from '../codex/types';

function fakeGateway(): TaskGateway {
  return {
    startThread: async () => ({
      serverEpoch: 'server-1',
      threadId: 'thread-1',
      name: null,
      cwd: '/tmp',
    }),
    startTurn: async () => ({
      serverEpoch: 'server-1',
      threadId: 'thread-1',
      turnId: 'turn-1',
    }),
    steerTurn: async (_threadId, expectedTurnId) => ({
      serverEpoch: 'server-1',
      threadId: 'thread-1',
      turnId: expectedTurnId,
    }),
    interruptTurn: async () => {},
    respond: async () => {},
  };
}

void test('task runner processes events in FIFO order', async () => {
  const events: string[] = [];
  const observer: TaskRunnerObserver = {
    onStateChanged: ({ state }) => events.push(`state:${state}`),
    onTaskRequest: ({ method }) => events.push(`request:${method}`),
    onRequestResolved: () => {},
    onNotification: ({ method }) => events.push(`notification:${method}`),
    onResult: ({ result }) => events.push(`result:${result}`),
  };
  const runner = new TaskRunner(1, '/tmp', fakeGateway(), observer);

  await runner.submitInput(
    {
      messageId: 'message-1',
      actorId: 'user-1',
      text: 'hello',
      receivedAt: 1,
    },
    1,
  );
  await runner.handleNotification('item/started', {});
  await runner.handleRequest('request-1', 'item/fileChange/requestApproval', {});

  assert.deepEqual(events, [
    'state:queued',
    'state:queued',
    'state:running',
    'notification:turn/start',
    'notification:item/started',
    'request:item/fileChange/requestApproval',
  ]);
});

void test('task runner reports threadId before turn start resolves', async () => {
  const states: Array<{ state: string; threadId?: string }> = [];
  const observer: TaskRunnerObserver = {
    onStateChanged: (input) => states.push({ state: input.state, threadId: input.threadId }),
    onTaskRequest: () => {},
    onRequestResolved: () => {},
    onNotification: () => {},
    onResult: () => {},
  };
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
  const runner = new TaskRunner(1, '/tmp', gateway, observer);
  const submitted = runner.submitInput(
    {
      messageId: 'message-1',
      actorId: 'user-1',
      text: 'hello',
      receivedAt: 1,
    },
    1,
  );

  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(
    states.some((state) => state.state === 'queued' && state.threadId === 'thread-1'),
    'threadId should be reported before turn start resolves',
  );

  resolveStartTurn({
    serverEpoch: 'server-1',
    threadId: 'thread-1',
    turnId: 'turn-1',
  });
  await submitted;
});

void test('task runner preserves turn terminal status and error', async () => {
  for (const status of ['completed', 'failed', 'interrupted'] as const) {
    const results: Array<{ state: string; error: string | null }> = [];
    const observer: TaskRunnerObserver = {
      onStateChanged: () => {},
      onTaskRequest: () => {},
      onRequestResolved: () => {},
      onNotification: () => {},
      onResult: (input) => results.push({ state: input.state, error: input.error }),
    };
    const runner = new TaskRunner(1, '/tmp', fakeGateway(), observer);

    await runner.submitInput(
      {
        messageId: 'message-1',
        actorId: 'user-1',
        text: 'hello',
        receivedAt: 1,
      },
      1,
    );
    await runner.handleNotification('turn/completed', {
      threadId: 'thread-1',
      turn: {
        id: 'turn-1',
        rootTurnId: 'turn-1',
        items: [],
        itemsView: 'summary',
        status,
        error: status === 'failed' ? { message: 'boom' } : null,
        startedAt: 1,
        completedAt: 2,
        durationMs: 1,
      },
    });

    assert.deepEqual(results, [
      {
        state: status === 'interrupted' ? 'stopped' : status,
        error: status === 'failed' ? 'boom' : null,
      },
    ]);
  }
});

void test('task runner ignores terminal follow-up requests and responses', async () => {
  const requests: RpcId[] = [];
  const states: string[] = [];
  const responded: string[] = [];
  const observer: TaskRunnerObserver = {
    onStateChanged: ({ state }) => states.push(state),
    onTaskRequest: ({ requestId }) => requests.push(requestId),
    onRequestResolved: () => {},
    onNotification: () => {},
    onResult: () => {},
  };
  const gateway: TaskGateway = {
    ...fakeGateway(),
    respond: async (_serverEpoch, requestId) => {
      responded.push(String(requestId));
    },
  };
  const runner = new TaskRunner(1, '/tmp', gateway, observer);

  await runner.submitInput(
    { messageId: 'message-1', actorId: 'user-1', text: 'hello', receivedAt: 1 },
    1,
  );
  await runner.handleNotification('turn/completed', {
    threadId: 'thread-1',
    turn: { id: 'turn-1', status: 'completed', error: null },
  });
  await runner.handleRequest('request-late', 'item/fileChange/requestApproval', {});
  await runner.approve('request-late');
  await runner.answer('request-late', { 'question-1': 'answer' });

  assert.deepEqual(requests, []);
  assert.deepEqual(responded, []);
  assert.equal(states.at(-1), 'completed');
});

void test('task runner stops a running turn', async () => {
  const interrupts: Array<{ threadId: string; turnId: string }> = [];
  const gateway: TaskGateway = {
    ...fakeGateway(),
    interruptTurn: async (threadId, turnId) => {
      interrupts.push({ threadId, turnId });
    },
  };
  const states: string[] = [];
  const resolved: Array<{ requestId: RpcId; responderId: string | null }> = [];
  const observer: TaskRunnerObserver = {
    onStateChanged: ({ state }) => states.push(state),
    onTaskRequest: () => {},
    onRequestResolved: ({ requestId, responderId }) => resolved.push({ requestId, responderId }),
    onNotification: () => {},
    onResult: () => {},
  };
  const runner = new TaskRunner(1, '/tmp', gateway, observer);

  await runner.submitInput(
    { messageId: 'message-1', actorId: 'user-1', text: 'hello', receivedAt: 1 },
    1,
  );
  await runner.stop();

  assert.deepEqual(interrupts, [{ threadId: 'thread-1', turnId: 'turn-1' }]);
  assert.equal(states.at(-1), 'stopped');
});

void test('task runner approves a pending request', async () => {
  const responses: Array<{ requestId: string; response: unknown }> = [];
  const gateway: TaskGateway = {
    ...fakeGateway(),
    respond: async (_serverEpoch, requestId, response) => {
      responses.push({ requestId: String(requestId), response });
    },
  };
  const states: string[] = [];
  const resolved: Array<{ requestId: RpcId; responderId: string | null }> = [];
  const observer: TaskRunnerObserver = {
    onStateChanged: ({ state }) => states.push(state),
    onTaskRequest: () => {},
    onRequestResolved: ({ requestId, responderId }) => resolved.push({ requestId, responderId }),
    onNotification: () => {},
    onResult: () => {},
  };
  const runner = new TaskRunner(1, '/tmp', gateway, observer);

  await runner.submitInput(
    { messageId: 'message-1', actorId: 'user-1', text: 'hello', receivedAt: 1 },
    1,
  );
  await runner.handleRequest('request-1', 'item/fileChange/requestApproval', {});
  await runner.approve('request-1', 'user-1');

  assert.deepEqual(responses, [{ requestId: 'request-1', response: { decision: 'accept' } }]);
  assert.deepEqual(resolved, [{ requestId: 'request-1', responderId: 'user-1' }]);
  assert.equal(states.at(-1), 'running');
});

void test('task runner preserves numeric codex request ids', async () => {
  const responses: Array<{ requestId: RpcId; response: unknown }> = [];
  const resolved: Array<{ requestId: RpcId; responderId: string | null }> = [];
  const gateway: TaskGateway = {
    ...fakeGateway(),
    respond: async (_serverEpoch, requestId, response) => {
      responses.push({ requestId, response });
    },
  };
  const observer: TaskRunnerObserver = {
    onStateChanged: () => {},
    onTaskRequest: () => {},
    onRequestResolved: ({ requestId, responderId }) => resolved.push({ requestId, responderId }),
    onNotification: () => {},
    onResult: () => {},
  };
  const runner = new TaskRunner(1, '/tmp', gateway, observer);

  await runner.submitInput(
    { messageId: 'message-1', actorId: 'user-1', text: 'hello', receivedAt: 1 },
    1,
  );
  await runner.handleRequest(123, 'item/fileChange/requestApproval', {});
  await runner.approve(123, 'user-1');

  assert.deepEqual(responses, [{ requestId: 123, response: { decision: 'accept' } }]);
  assert.deepEqual(resolved, [{ requestId: 123, responderId: 'user-1' }]);
});

void test('task runner denies a pending request', async () => {
  const responses: Array<{ requestId: string; response: unknown }> = [];
  const gateway: TaskGateway = {
    ...fakeGateway(),
    respond: async (_serverEpoch, requestId, response) => {
      responses.push({ requestId: String(requestId), response });
    },
  };
  const observer: TaskRunnerObserver = {
    onStateChanged: () => {},
    onTaskRequest: () => {},
    onRequestResolved: () => {},
    onNotification: () => {},
    onResult: () => {},
  };
  const runner = new TaskRunner(1, '/tmp', gateway, observer);

  await runner.submitInput(
    { messageId: 'message-1', actorId: 'user-1', text: 'hello', receivedAt: 1 },
    1,
  );
  await runner.handleRequest('request-1', 'item/fileChange/requestApproval', {});
  await runner.deny('request-1', 'user-1');

  assert.deepEqual(responses, [{ requestId: 'request-1', response: { decision: 'decline' } }]);
});

void test('task runner sends each approval or answer only once', async () => {
  for (const action of ['approve', 'deny', 'answer'] as const) {
    const responses: Array<{ requestId: RpcId; response: unknown }> = [];
    const gateway: TaskGateway = {
      ...fakeGateway(),
      respond: async (_serverEpoch, requestId, response) => {
        responses.push({ requestId, response });
      },
    };
    const observer: TaskRunnerObserver = {
      onStateChanged: () => {},
      onTaskRequest: () => {},
      onRequestResolved: () => {},
      onNotification: () => {},
      onResult: () => {},
    };
    const runner = new TaskRunner(1, '/tmp', gateway, observer);
    const method =
      action === 'answer' ? 'item/tool/requestUserInput' : 'item/fileChange/requestApproval';

    await runner.submitInput(
      { messageId: 'message-1', actorId: 'user-1', text: 'hello', receivedAt: 1 },
      1,
    );
    await runner.handleRequest('request-1', method, {});
    if (action === 'approve') {
      await runner.approve('request-1', 'user-1');
      await runner.approve('request-1', 'user-1');
    } else if (action === 'deny') {
      await runner.deny('request-1', 'user-1');
      await runner.deny('request-1', 'user-1');
    } else {
      await runner.answer('request-1', { 'question-1': '选项 A' }, 'user-1');
      await runner.answer('request-1', { 'question-1': '选项 A' }, 'user-1');
    }

    assert.equal(responses.length, 1);
  }
});

void test('task runner answers a structured question', async () => {
  const responses: Array<{ requestId: string; response: unknown }> = [];
  const gateway: TaskGateway = {
    ...fakeGateway(),
    respond: async (_serverEpoch, requestId, response) => {
      responses.push({ requestId: String(requestId), response });
    },
  };
  const observer: TaskRunnerObserver = {
    onStateChanged: () => {},
    onTaskRequest: () => {},
    onRequestResolved: () => {},
    onNotification: () => {},
    onResult: () => {},
  };
  const runner = new TaskRunner(1, '/tmp', gateway, observer);

  await runner.submitInput(
    { messageId: 'message-1', actorId: 'user-1', text: 'hello', receivedAt: 1 },
    1,
  );
  await runner.handleRequest('request-1', 'item/tool/requestUserInput', {});
  await runner.answer('request-1', { 'question-1': 'answer' }, 'user-1');

  assert.deepEqual(responses, [
    {
      requestId: 'request-1',
      response: {
        answers: {
          'question-1': {
            answers: ['answer'],
          },
        },
      },
    },
  ]);
});

void test('task runner splits codex request kinds by method', async () => {
  const requests: Array<{ method: string; kind: string }> = [];
  const observer: TaskRunnerObserver = {
    onStateChanged: () => {},
    onTaskRequest: ({ method, kind }) => requests.push({ method, kind }),
    onRequestResolved: () => {},
    onNotification: () => {},
    onResult: () => {},
  };
  const runner = new TaskRunner(1, '/tmp', fakeGateway(), observer);

  await runner.submitInput(
    { messageId: 'message-1', actorId: 'user-1', text: 'hello', receivedAt: 1 },
    1,
  );
  await runner.handleRequest('approval-1', 'item/fileChange/requestApproval', {});
  await runner.handleRequest('answer-1', 'item/tool/requestUserInput', {});
  await runner.handleRequest('answer-2', 'mcpServer/elicitation/request', {});

  assert.deepEqual(requests, [
    { method: 'item/fileChange/requestApproval', kind: 'approval' },
    { method: 'item/tool/requestUserInput', kind: 'answer' },
    { method: 'mcpServer/elicitation/request', kind: 'answer' },
  ]);
});

void test('task runner builds protocol responses for permissions and elicitation', async () => {
  const responses: Array<{ requestId: string; response: unknown }> = [];
  const gateway: TaskGateway = {
    ...fakeGateway(),
    respond: async (_serverEpoch, requestId, response) => {
      responses.push({ requestId: String(requestId), response });
    },
  };
  const observer: TaskRunnerObserver = {
    onStateChanged: () => {},
    onTaskRequest: () => {},
    onRequestResolved: () => {},
    onNotification: () => {},
    onResult: () => {},
  };
  const runner = new TaskRunner(1, '/tmp', gateway, observer);

  await runner.submitInput(
    { messageId: 'message-1', actorId: 'user-1', text: 'hello', receivedAt: 1 },
    1,
  );
  await runner.handleRequest('permissions-1', 'item/permissions/requestApproval', {
    permissions: { network: { enabled: true } },
  });
  await runner.approve('permissions-1', 'user-1');

  await runner.handleRequest('elicitation-1', 'mcpServer/elicitation/request', {
    _meta: { trace: 'trace-1' },
  });
  await runner.answer('elicitation-1', { 'field-1': 'value-1' }, 'user-1');

  assert.deepEqual(responses, [
    {
      requestId: 'permissions-1',
      response: {
        permissions: { network: { enabled: true } },
        scope: 'turn',
      },
    },
    {
      requestId: 'elicitation-1',
      response: {
        action: 'accept',
        content: { 'field-1': 'value-1' },
        _meta: { trace: 'trace-1' },
      },
    },
  ]);
});

void test('task runner submits every mcp elicitation field in one response', async () => {
  const responses: Array<{ requestId: string; response: unknown }> = [];
  const gateway: TaskGateway = {
    ...fakeGateway(),
    respond: async (_serverEpoch, requestId, response) => {
      responses.push({ requestId: String(requestId), response });
    },
  };
  const observer: TaskRunnerObserver = {
    onStateChanged: () => {},
    onTaskRequest: () => {},
    onRequestResolved: () => {},
    onNotification: () => {},
    onResult: () => {},
  };
  const runner = new TaskRunner(1, '/tmp', gateway, observer);

  await runner.submitInput(
    { messageId: 'message-1', actorId: 'user-1', text: 'hello', receivedAt: 1 },
    1,
  );
  await runner.handleRequest('elicitation-1', 'mcpServer/elicitation/request', {
    _meta: null,
  });
  await runner.answer('elicitation-1', { city: '上海', unit: '摄氏度' }, 'user-1');

  assert.deepEqual(responses, [
    {
      requestId: 'elicitation-1',
      response: {
        action: 'accept',
        content: { city: '上海', unit: '摄氏度' },
        _meta: null,
      },
    },
  ]);
});

void test('task runner continues the queue after an event fails', async () => {
  const events: string[] = [];
  const observer: TaskRunnerObserver = {
    onStateChanged: ({ state }) => events.push(`state:${state}`),
    onTaskRequest: () => {},
    onRequestResolved: () => {},
    onNotification: ({ method }) => events.push(`notification:${method}`),
    onResult: () => {},
  };
  const gateway: TaskGateway = {
    ...fakeGateway(),
    startThread: async () => {
      throw new Error('codex unavailable');
    },
  };
  const runner = new TaskRunner(1, '/tmp', gateway, observer);

  await assert.rejects(
    runner.submitInput(
      { messageId: 'message-1', actorId: 'user-1', text: 'hello', receivedAt: 1 },
      1,
    ),
    /codex unavailable/,
  );
  await runner.handleNotification('item/started', {});

  assert.deepEqual(events, ['state:queued', 'notification:item/started']);
});

void test('task runner expires unresolved requests when the turn completes', async () => {
  const responses: Array<{ requestId: string; response: unknown }> = [];
  const expired: RpcId[] = [];
  const gateway: TaskGateway = {
    ...fakeGateway(),
    respond: async (_serverEpoch, requestId, response) => {
      responses.push({ requestId: String(requestId), response });
    },
  };
  const observer: TaskRunnerObserver = {
    onStateChanged: () => {},
    onTaskRequest: () => {},
    onRequestResolved: () => {},
    onRequestExpired: ({ requestId }) => expired.push(requestId),
    onNotification: () => {},
    onResult: () => {},
  };
  const runner = new TaskRunner(1, '/tmp', gateway, observer);

  await runner.submitInput(
    { messageId: 'message-1', actorId: 'user-1', text: 'hello', receivedAt: 1 },
    1,
  );
  await runner.handleRequest('request-1', 'item/fileChange/requestApproval', {});
  await runner.handleNotification('turn/completed', {
    threadId: 'thread-1',
    turn: { id: 'turn-1', status: 'completed', error: null },
  });
  await runner.submitInput(
    { messageId: 'message-2', actorId: 'user-1', text: 'hello again', receivedAt: 2 },
    2,
  );
  await runner.approve('request-1', 'user-1');

  assert.deepEqual(expired, ['request-1']);
  assert.deepEqual(responses, []);
});
