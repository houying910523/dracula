import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import { CodexRpcEngine } from './codex-rpc-engine';
import {
  type CodexEvent,
  type CodexStdioEndpointConfig,
  type RpcId,
  type TurnInput,
} from './types';
import { EventType } from '../event/types';

type Frame = {
  id?: RpcId;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};
const input: readonly TurnInput[] = [
  { messageId: 'm1', senderOpenId: 'alice', text: '你好' },
  { messageId: 'm2', senderOpenId: 'bob', text: 'second' },
];

function client(
  t: TestContext,
  reply: (frame: Frame, send: (frame: Frame) => void) => void = () => {},
) {
  const events: CodexEvent[] = [];
  const frames: Frame[] = [];
  let config: CodexStdioEndpointConfig;
  const engine = new CodexRpcEngine(
    () => config,
    (event) => events.push(event),
  );
  t.after(() => engine.disconnect());
  function streams(serverEpoch: string) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const send = (frame: Frame) => {
      stdout.write(JSON.stringify(frame) + '\n');
    };
    stdin.on('data', (chunk: Buffer) => {
      const frame = JSON.parse(chunk.toString()) as Frame;
      frames.push(frame);
      if (frame.method === 'initialize') {
        send({ id: frame.id, result: {} });
      } else {
        reply(frame, send);
      }
    });
    config = { kind: 'stdio', stdin, stdout, serverEpoch };
    return { stdout, send };
  }
  return { engine, events, frames, streams, ...streams('epoch-1') };
}

void test('business calls require readiness without reading an unstarted app-server or sending input', async (t) => {
  let reads = 0;
  const engine = new CodexRpcEngine(
    () => {
      reads++;
      throw new Error('not started');
    },
    (_: CodexEvent) => {},
  );
  t.after(() => engine.disconnect());
  assert.equal(reads, 0);
  await assert.rejects(engine.startTurn('t1', input, 'op1'), /not connected/);
  assert.equal(reads, 0);
});

void test('thread methods map references, preserve cwd and follow cursors past empty pages', async (t) => {
  const { engine, frames } = client(t, (frame, send) => {
    if (frame.method === 'thread/list') {
      const result =
        frame.params?.cursor === null
          ? { data: [], nextCursor: 'page-2' }
          : { data: [{ id: 'thread-1', cwd: '/workspace', name: 'workspace' }], nextCursor: null };
      send({ id: frame.id, result });
    } else if (frame.method === 'thread/start' || frame.method === 'thread/resume') {
      send({
        id: frame.id,
        result: { thread: { id: 'thread-1', cwd: '/workspace', name: 'workspace' } },
      });
    }
  });
  await engine.connect();
  assert.deepEqual(frames[0].params, {
    clientInfo: { name: 'dracula', version: '0.1.0' },
    capabilities: { experimentalApi: true, requiredHumanApproval: true, requestAttestation: false },
  });
  const thread = {
    serverEpoch: 'epoch-1',
    threadId: 'thread-1',
    cwd: '/workspace',
    name: 'workspace',
  };
  assert.deepEqual(await engine.listThread(), [thread]);
  assert.deepEqual(await engine.startThread('/workspace'), thread);
  assert.deepEqual(await engine.resumeThread('thread-1'), thread);
  assert.deepEqual(
    frames.slice(2).map(({ method, params }) => ({ method, params })),
    [
      { method: 'thread/list', params: { cursor: null } },
      { method: 'thread/list', params: { cursor: 'page-2' } },
      { method: 'thread/start', params: { cwd: '/workspace', ephemeral: false } },
      { method: 'thread/resume', params: { threadId: 'thread-1' } },
    ],
  );
});

void test('turn methods preserve ordered user input and operation IDs without overriding permissions', async (t) => {
  const { engine, frames } = client(t, (frame, send) => {
    if (frame.method === 'turn/start') {
      send({ id: frame.id, result: { turn: { id: 'turn-1' } } });
    }
    if (frame.method === 'turn/steer') {
      send({ id: frame.id, result: { turnId: 'turn-1' } });
    }
    if (frame.method === 'turn/interrupt') {
      send({ id: frame.id, result: {} });
    }
  });
  await engine.connect();
  const reference = { serverEpoch: 'epoch-1', threadId: 'thread-1', turnId: 'turn-1' };
  assert.deepEqual(await engine.startTurn('thread-1', input, 'op-start'), reference);
  assert.deepEqual(await engine.steerTurn('thread-1', 'turn-1', input, 'op-steer'), reference);
  await engine.interruptTurn('thread-1', 'turn-1');
  const wireInput = [
    { type: 'text', text: '[sender: alice; message: m1]\n你好', text_elements: [] },
    { type: 'text', text: '[sender: bob; message: m2]\nsecond', text_elements: [] },
  ];
  assert.deepEqual(
    frames.slice(2).map(({ params }) => params),
    [
      { threadId: 'thread-1', input: wireInput, clientUserMessageId: 'op-start' },
      {
        threadId: 'thread-1',
        expectedTurnId: 'turn-1',
        input: wireInput,
        clientUserMessageId: 'op-steer',
      },
      { threadId: 'thread-1', turnId: 'turn-1' },
    ],
  );
  const count = frames.length;
  await assert.rejects(engine.startTurn('thread-1', [], 'op'), /turn input/);
  await assert.rejects(engine.startTurn('thread-1', input, ''), /operationId/);
  assert.equal(frames.length, count);
});

void test('RPC responses resolve only the promise while notifications dispatch in wire order', async (t) => {
  const { engine, events, frames, send } = client(t);
  await engine.connect();
  let settled = false;
  const started = engine.startTurn('thread-1', input, 'op').then((result) => {
    settled = true;
    return result;
  });
  const rpcId = frames.at(-1)?.id;
  assert.equal(frames.at(-1)?.method, 'turn/start');
  send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-1' } } });
  send({ id: rpcId, result: { turn: { id: 'turn-1' } } });
  send({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1' } } });
  assert.equal(settled, false);
  assert.deepEqual(
    events,
    ['turn/started', 'turn/completed'].map((method) => ({
      eventType: EventType['codex.notification'],
      payload: {
        serverEpoch: 'epoch-1',
        method,
        params: { threadId: 'thread-1', turn: { id: 'turn-1' } },
      },
    })),
  );
  assert.deepEqual(await started, {
    serverEpoch: 'epoch-1',
    threadId: 'thread-1',
    turnId: 'turn-1',
  });
  assert.equal(events.length, 2);
});

void test('RPC errors reject only the promise without dispatching events or closing the connection', async (t) => {
  const { engine, events, frames, send } = client(t);
  await engine.connect();
  const pending = assert.rejects(
    engine.startTurn('thread-1', input, 'op'),
    /Codex request failed: turn\/start \(-32602\): invalid input/,
  );
  send({ id: frames.at(-1)?.id, error: { code: -32602, message: 'invalid input' } });
  await pending;
  assert.deepEqual(events, []);
  assert.equal(engine.isConnected(), true);
});

void test('reverse responses preserve numeric and string IDs and reject duplicates, resolved and stale requests', async (t) => {
  const { engine, send, events, frames } = client(t);
  await engine.connect();
  const method = 'item/commandExecution/requestApproval';
  send({ id: 7, method, params: { threadId: 't1' } });
  send({ id: '7', method, params: { threadId: 't1' } });
  send({ id: 7, method, params: { threadId: 't1' } });
  assert.equal(events.length, 2);
  await assert.rejects(engine.respond('old-epoch', 7, { decision: 'accept' }), /old.*epoch/);
  await engine.respond('epoch-1', 7, { decision: 'accept' });
  await engine.respond('epoch-1', '7', { decision: 'decline' });
  assert.deepEqual(frames.slice(-2), [
    { id: 7, result: { decision: 'accept' } },
    { id: '7', result: { decision: 'decline' } },
  ]);
  await assert.rejects(engine.respond('epoch-1', 7, { decision: 'accept' }), /not pending/);
  send({ id: 'resolved', method, params: {} });
  send({ method: 'serverRequest/resolved', params: { threadId: 't1', requestId: 'resolved' } });
  await assert.rejects(engine.respond('epoch-1', 'resolved', {}), /not pending/);
});

void test('unsupported server requests receive method-not-found and reasoning does not enter control events', async (t) => {
  const { engine, send, frames, events } = client(t);
  await engine.connect();
  send({ id: 'unknown', method: 'item/tool/call', params: {} });
  send({ method: 'item/reasoning/summaryTextDelta', params: { delta: 'private' } });
  await nextTick();
  assert.deepEqual(frames.at(-1), {
    id: 'unknown',
    error: { code: -32601, message: 'Unsupported server request: item/tool/call' },
  });
  assert.deepEqual(events, []);
});

void test('the accepted protocol baseline covers all notifications and requests', async (t) => {
  const { engine, events, frames, send } = client(t);
  await engine.connect();

  const notifications: Array<[string, Record<string, unknown>]> = [
    ['turn/started', { threadId: 't1', turn: { id: 'turn-1' } }],
    ['turn/plan/updated', { threadId: 't1', turnId: 'turn-1', explanation: null, plan: [] }],
    ['item/started', { threadId: 't1', turnId: 'turn-1', item: { type: 'agentMessage' } }],
    ['item/completed', { threadId: 't1', turnId: 'turn-1', item: { type: 'agentMessage' } }],
    ['turn/completed', { threadId: 't1', turn: { id: 'turn-1' } }],
    ['serverRequest/resolved', { threadId: 't1', requestId: 'resolved-1' }],
    ['thread/status/changed', { threadId: 't1', status: { type: 'idle' } }],
    ['error', { threadId: 't1', turnId: 'turn-1', error: { message: 'boom' }, willRetry: false }],
  ];
  const requests: Array<[string, string]> = [
    ['item/commandExecution/requestApproval', 'request-command'],
    ['item/fileChange/requestApproval', 'request-file'],
    ['item/permissions/requestApproval', 'request-permissions'],
    ['item/tool/requestUserInput', 'request-user-input'],
    ['mcpServer/elicitation/request', 'request-elicitation'],
  ];

  for (const [method, params] of notifications) {
    send({ method, params });
  }
  send({ id: 7, method: requests[0][0], params: { threadId: 't1' } });
  send({ id: 7, method: requests[0][0], params: { threadId: 't1' } });
  for (const [method, requestId] of requests.slice(1)) {
    send({ id: requestId, method, params: { threadId: 't1' } });
  }
  send({ id: 'unknown-request', method: 'item/tool/call', params: {} });
  send({ method: 'item/reasoning/textDelta', params: { delta: 'private' } });
  await nextTick();

  assert.deepEqual(
    events.map((event) => (event.payload as { method: string }).method),
    [...notifications.map(([method]) => method), ...requests.map(([method]) => method)],
  );
  assert.deepEqual(frames.at(-1), {
    id: 'unknown-request',
    error: { code: -32601, message: 'Unsupported server request: item/tool/call' },
  });
});

void test('only one steer per thread can be in flight and rejection does not block the next steer', async (t) => {
  const { engine, send, frames } = client(t);
  await engine.connect();
  const first = assert.rejects(engine.steerTurn('t1', 'turn-1', input, 'op1'), /already completed/);
  const firstId = frames.at(-1)?.id;
  await assert.rejects(engine.steerTurn('t1', 'turn-1', input, 'op2'), /already pending/);
  const other = engine.steerTurn('t2', 'turn-2', input, 'op3');
  send({ id: frames.at(-1)?.id, result: { turnId: 'turn-2' } });
  await other;
  send({ id: firstId, error: { code: -32602, message: 'already completed' } });
  await first;
  const next = engine.steerTurn('t1', 'turn-3', input, 'op4');
  send({ id: frames.at(-1)?.id, result: { turnId: 'turn-3' } });
  assert.equal((await next).turnId, 'turn-3');
});

void test('timeout rejects only the promise, ignores late responses and never retries an execution request', async (t) => {
  const { engine, frames, events, send } = client(t);
  await engine.connect();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = assert.rejects(engine.startTurn('t1', input, 'op1'), /timed out/);
  const rpcId = frames.at(-1)?.id;
  t.mock.timers.tick(29_999);
  assert.deepEqual(events, []);
  t.mock.timers.tick(1);
  await pending;
  assert.deepEqual(events, []);
  send({ id: rpcId, result: { turn: { id: 'late' } } });
  assert.deepEqual(events, []);
  assert.equal(frames.filter((frame) => frame.method === 'turn/start').length, 1);
});

void test('connection loss invalidates pending approvals and a new epoch cannot receive old input', async (t) => {
  const { engine, send, stdout, streams, frames, events } = client(t);
  await engine.connect();
  send({ id: 7, method: 'item/fileChange/requestApproval', params: {} });
  const pending = assert.rejects(engine.startTurn('t1', input, 'op1'), /closed/);
  stdout.end();
  await pending;
  assert.equal(events.at(-1)?.eventType, EventType['appServer.unavailable']);
  const replacement = streams('epoch-2');
  await Promise.all([engine.connect(), engine.connect()]);
  replacement.send({ id: 7, method: 'item/fileChange/requestApproval', params: {} });
  await assert.rejects(engine.respond('epoch-1', 7, {}), /old.*epoch/);
  await engine.respond('epoch-2', 7, { decision: 'decline' });
  assert.equal(frames.filter((frame) => frame.method === 'turn/start').length, 1);
  assert.equal(events.at(-1)?.payload.serverEpoch, 'epoch-2');
});

void test('malformed results and repeated pagination cursors fail without fabricating references', async (t) => {
  const { engine } = client(t, (frame, send) => {
    if (frame.method === 'thread/start') {
      send({ id: frame.id, result: { thread: { id: 12 } } });
    }
    if (frame.method === 'thread/resume') {
      send({ id: frame.id, result: { thread: { id: 'different', cwd: '/workspace' } } });
    }
    if (frame.method === 'thread/list') {
      send({ id: frame.id, result: { data: [], nextCursor: 'loop' } });
    }
    if (frame.method === 'turn/steer') {
      send({ id: frame.id, result: { turnId: 'different' } });
    }
  });
  await engine.connect();
  await assert.rejects(engine.startThread('/workspace'), /Invalid Codex payload/);
  await assert.rejects(engine.resumeThread('t1'), /different thread/);
  await assert.rejects(engine.listThread(), /Repeated thread\/list cursor/);
  await assert.rejects(engine.steerTurn('t1', 'turn1', input, 'op1'), /different turn/);
});

void test('readThread hydrates paginated turns and partial items, keeping protocol metadata', async (t) => {
  const { engine, frames } = client(t, (frame, send) => {
    if (frame.method === 'thread/read') {
      send({
        id: frame.id,
        result: {
          thread: {
            id: 't1',
            cwd: '/workspace',
            historyMode: 'paginated',
            turns: [],
            name: 'history',
          },
          readState: null,
        },
      });
    }
    if (frame.method === 'thread/turns/list') {
      send({
        id: frame.id,
        result:
          frame.params?.cursor === null
            ? { data: [], nextCursor: 'turn-page-2' }
            : {
                data: [{ id: 'turn1', status: 'completed', items: [], itemsView: 'summary' }],
                nextCursor: null,
              },
      });
    }
    if (frame.method === 'thread/items/list') {
      send({
        id: frame.id,
        result:
          frame.params?.cursor === null
            ? {
                data: [
                  { turnId: 'turn1', item: { id: 'user', type: 'userMessage', clientId: 'op1' } },
                ],
                nextCursor: 'item-page-2',
              }
            : {
                data: [
                  {
                    turnId: 'turn1',
                    item: {
                      id: 'answer',
                      type: 'agentMessage',
                      text: 'done',
                      phase: 'final_answer',
                    },
                  },
                ],
                nextCursor: null,
              },
      });
    }
  });
  await engine.connect();
  assert.deepEqual(await engine.readThread('t1'), {
    thread: {
      id: 't1',
      cwd: '/workspace',
      historyMode: 'paginated',
      name: 'history',
      turns: [
        {
          id: 'turn1',
          status: 'completed',
          itemsView: 'full',
          items: [
            { id: 'user', type: 'userMessage', clientId: 'op1' },
            { id: 'answer', type: 'agentMessage', text: 'done', phase: 'final_answer' },
          ],
        },
      ],
    },
    readState: null,
  });
  assert.deepEqual(frames[2].params, { threadId: 't1', includeTurns: true });
  assert.deepEqual(frames[3].params, {
    threadId: 't1',
    sortDirection: 'asc',
    itemsView: 'full',
    cursor: null,
  });
  assert.deepEqual(frames[5].params, {
    threadId: 't1',
    turnId: 'turn1',
    sortDirection: 'asc',
    cursor: null,
  });
});

void test('readThread returns complete legacy history without extra RPCs', async (t) => {
  const result = {
    thread: {
      id: 't1',
      cwd: '/workspace',
      historyMode: 'legacy',
      turns: [{ id: 'turn1', items: [], itemsView: 'full' }],
    },
  };
  const { engine, frames } = client(t, (frame, send) => {
    if (frame.method === 'thread/read') {
      send({ id: frame.id, result });
    }
  });
  await engine.connect();
  assert.deepEqual(await engine.readThread('t1'), result);
  assert.equal(frames.length, 3);
});

void test('replayed approval requests cannot reopen a response that has already been sent', async (t) => {
  const { engine, send, events } = client(t);
  await engine.connect();
  const request = { id: 'approval', method: 'item/fileChange/requestApproval', params: {} };
  send(request);
  await engine.respond('epoch-1', 'approval', { decision: 'decline' });
  send(request);
  await assert.rejects(
    engine.respond('epoch-1', 'approval', { decision: 'accept' }),
    /not pending/,
  );
  assert.equal(events.length, 1);
});

void test('dispatch errors without an error callback propagate without closing the connection', async (t) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const failure = new Error('event store unavailable');
  const engine = new CodexRpcEngine(
    () => ({ kind: 'stdio', stdin, stdout, serverEpoch: 'epoch-1' }),
    () => {
      throw failure;
    },
  );
  t.after(() => engine.disconnect());
  stdin.on('data', (chunk: Buffer) => {
    const frame = JSON.parse(chunk.toString()) as Frame;
    if (frame.method === 'initialize') {
      stdout.write(JSON.stringify({ id: frame.id, result: {} }) + '\n');
    }
  });
  await engine.connect();
  assert.throws(
    () => stdout.write(JSON.stringify({ method: 'turn/started', params: {} }) + '\n'),
    (error) => error === failure,
  );
  assert.equal(engine.isConnected(), true);
});

void test('replacing an epoch rejects old responses and ignores old stream notifications', async (t) => {
  const { engine, send, frames, streams, events } = client(t);
  await engine.connect();
  const pending = assert.rejects(engine.startTurn('t1', input, 'op1'), /epoch changed/);
  const rpcId = frames.at(-1)?.id;
  send({ id: rpcId, result: { turn: { id: 'old-turn' } } });
  streams('epoch-2');
  await pending;
  await engine.connect();
  const count = events.length;
  send({ method: 'turn/completed', params: { threadId: 't1' } });
  assert.equal(events.length, count);
});
