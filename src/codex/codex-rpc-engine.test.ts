import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import { CodexProtocolError, type CodexEndpoint } from './codex-endpoint';
import { CodexRpcEngine } from './codex-rpc-engine';

type Request = { id?: number; method: string };

// 保留 WebSocket 实现的行为与资源清理断言，不扩展生产侧的传输接口。
type WebsocketEndpointUnderTest = CodexEndpoint & {
  send(method: string, params: Record<string, unknown>): Promise<unknown>;
  isConnected(): boolean;
  logger: { level: string };
  ws?: WebSocket;
  pendingRequests: ReadonlyMap<number, unknown>;
  reconnectTimer?: NodeJS.Timeout;
};

async function within<T>(promise: Promise<T>, milliseconds = 1000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Promise stayed pending')), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function client(t: TestContext, url: string) {
  const engine = new CodexRpcEngine(() => ({ kind: 'websocket', url, serverEpoch: 'test' }));
  const endpoint = engine['codexEndpoint'] as WebsocketEndpointUnderTest;
  endpoint['logger'].level = 'silent';
  t.after(() => endpoint.disconnect());
  return { engine, endpoint };
}

async function server(t: TestContext, respond: (ws: WebSocket, request: Request) => void) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const address = wss.address();
  assert.ok(address && typeof address !== 'string');
  const messages: Request[] = [];
  let connections = 0;
  wss.on('connection', (ws) => {
    connections++;
    ws.on('message', (data) => {
      const request = JSON.parse(data.toString()) as Request;
      messages.push(request);
      respond(ws, request);
    });
  });
  const result = client(t, `ws://127.0.0.1:${address.port}`);
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });
  return { ...result, wss, messages, connections: () => connections };
}

void test('connection refusal rejects and leaves no usable socket', async (t) => {
  const { engine, endpoint, wss } = await server(t, () => {});
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  await assert.rejects(within(engine.connect()), /ECONNREFUSED/);
  assert.equal(endpoint.isConnected(), false);
  assert.equal(endpoint['ws'], undefined);
});

void test('closing before WebSocket upgrade rejects connect', async (t) => {
  const http = createServer();
  http.on('upgrade', (_request, socket) => socket.destroy());
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  const { engine, endpoint } = client(t, `ws://127.0.0.1:${address.port}`);
  t.after(() => new Promise<void>((resolve) => http.close(() => resolve())));
  await assert.rejects(within(engine.connect()), /socket hang up|closed/i);
  assert.equal(endpoint.isConnected(), false);
});

void test('WebSocket handshake timeout rejects connect and releases the socket', async (t) => {
  const http = createServer();
  let upgradeSocket: Duplex | undefined;
  http.on('upgrade', (_request, socket) => {
    upgradeSocket = socket;
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  const { engine, endpoint } = client(t, `ws://127.0.0.1:${address.port}`);
  t.after(() => {
    upgradeSocket?.destroy();
    return new Promise<void>((resolve) => http.close(() => resolve()));
  });
  await assert.rejects(within(engine.connect(), 12_000), /handshake.*timed out/i);
  assert.equal(endpoint.isConnected(), false);
  assert.equal(endpoint['ws'], undefined);
});

void test('initialize error rejects connect, closes the socket, and permits a fresh handshake', async (t) => {
  let rejectInitialize = true;
  const { engine, endpoint, messages, connections } = await server(t, (ws, request) => {
    if (request.method !== 'initialize') return;
    ws.send(
      JSON.stringify(
        rejectInitialize
          ? { id: request.id, error: { code: -32600, message: 'initialize denied' } }
          : { id: request.id, result: {} },
      ),
    );
  });
  await assert.rejects(within(engine.connect()), (error: unknown) => {
    assert.ok(error instanceof CodexProtocolError);
    assert.match(error.message, /initialize.*-32600.*initialize denied/);
    return true;
  });
  assert.equal(endpoint.isConnected(), false);
  assert.equal(endpoint['ws'], undefined);
  assert.equal(
    messages.some((message) => message.method === 'initialized'),
    false,
  );
  rejectInitialize = false;
  await within(engine.connect());
  assert.equal(endpoint.isConnected(), true);
  assert.equal(connections(), 2);
});

void test('RPC errors reject the matching request without breaking a ready connection', async (t) => {
  const { engine, endpoint } = await server(t, (ws, request) => {
    if (request.id === undefined) return;
    ws.send(
      JSON.stringify(
        request.method === 'initialize'
          ? { id: request.id, result: {} }
          : { id: request.id, error: { code: -32602, message: 'invalid thread' } },
      ),
    );
  });
  await within(engine.connect());
  await assert.rejects(
    within(endpoint.send('thread/read', {})),
    /thread\/read.*-32602.*invalid thread/,
  );
  assert.equal(endpoint.isConnected(), true);
  assert.equal(endpoint['pendingRequests'].size, 0);
});

void test('concurrent connects and sends share the full handshake and send initialized first', async (t) => {
  let onInitialize!: (release: () => void) => void;
  const initialize = new Promise<() => void>((resolve) => {
    onInitialize = resolve;
  });
  const { engine, endpoint, messages, connections } = await server(t, (ws, request) => {
    if (request.method === 'initialize') {
      onInitialize(() => ws.send(JSON.stringify({ id: request.id, result: {} })));
    } else if (request.id !== undefined) {
      ws.send(JSON.stringify({ id: request.id, result: { ok: true } }));
    }
  });
  let completed = 0;
  const first = engine.connect().then(() => completed++);
  const second = engine.connect().then(() => completed++);
  const release = await within(initialize);
  const third = engine.connect().then(() => completed++);
  const request = endpoint.send('thread/read', {});
  await delay(20);
  const beforeHandshake = {
    completed,
    ready: endpoint.isConnected(),
    methods: messages.map((m) => m.method),
  };
  release();
  await within(Promise.all([first, second, third, request]));
  assert.deepEqual(beforeHandshake, { completed: 0, ready: false, methods: ['initialize'] });
  assert.equal(connections(), 1);
  assert.deepEqual(
    messages.map((m) => m.method),
    ['initialize', 'initialized', 'thread/read'],
  );
  assert.equal(Object.hasOwn(messages[1], 'id'), false);
  assert.deepEqual(await request, { ok: true });
  assert.equal(endpoint.isConnected(), true);
});

void test('a socket closing during initialize rejects connect and clears pending requests', async (t) => {
  const { engine, endpoint } = await server(t, (ws) => ws.close());
  await assert.rejects(within(engine.connect()), /closed/i);
  assert.equal(endpoint.isConnected(), false);
  assert.equal(endpoint['pendingRequests'].size, 0);
});

void test('disconnect during initialize rejects connect and cancels reconnect', async (t) => {
  let onInitialize!: () => void;
  const initialize = new Promise<void>((resolve) => {
    onInitialize = resolve;
  });
  const { engine, endpoint } = await server(t, () => onInitialize());
  const connecting = assert.rejects(within(engine.connect()), /closed/i);
  await within(initialize);
  await within(endpoint.disconnect());
  await connecting;
  assert.equal(endpoint.isConnected(), false);
  assert.equal(endpoint['pendingRequests'].size, 0);
  assert.equal(endpoint['reconnectTimer'], undefined);
});

void test('failure to send initialized rejects connect and clears readiness', async (t) => {
  const { engine, endpoint } = await server(t, (ws, request) => {
    ws.send(JSON.stringify({ id: request.id, result: {} }));
  });
  const sendFrame = endpoint.sendFrame.bind(endpoint);
  t.mock.method(
    endpoint,
    'sendFrame',
    (id: number | undefined, method: string, params?: Record<string, unknown>) => {
      if (method === 'initialized') return Promise.reject(new Error('notification write failed'));
      return sendFrame(id, method, params);
    },
  );
  await assert.rejects(within(engine.connect()), /notification write failed/);
  assert.equal(endpoint.isConnected(), false);
  assert.equal(endpoint['ws'], undefined);
});

void test('an unexpected close reconnects with a complete new handshake', async (t) => {
  let onReconnected!: () => void;
  const reconnected = new Promise<void>((resolve) => {
    onReconnected = resolve;
  });
  let initialized = 0;
  const { engine, endpoint, connections } = await server(t, (ws, request) => {
    if (request.method === 'initialize') {
      ws.send(JSON.stringify({ id: request.id, result: {} }));
    } else if (request.method === 'initialized') {
      if (++initialized === 1) ws.close();
      else onReconnected();
    }
  });
  await within(engine.connect());
  await within(reconnected, 4500);
  assert.equal(endpoint.isConnected(), true);
  assert.equal(connections(), 2);
});
