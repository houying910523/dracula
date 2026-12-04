import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough, type Duplex } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import type { CodexEvent, CodexStdioEndpointConfig } from './types';
import { CodexProtocolError, type CodexEndpoint } from './codex-endpoint';
import { CodexRpcEngine } from './codex-rpc-engine';
import { EventType } from '../event/types';

type Request = { id?: number; method: string };

function endpointState(engine: CodexRpcEngine) {
  return engine['codexEndpoint'] as CodexEndpoint & {
    reconnectTimer?: NodeJS.Timeout;
    ws?: WebSocket;
  };
}

function rawRequest<T = unknown>(
  engine: CodexRpcEngine,
  method: string,
  params?: Record<string, unknown>,
): Promise<T> {
  return engine['requestForResponse']<T>(method, params);
}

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
  const engine = new CodexRpcEngine(
    () => ({ kind: 'websocket', url, serverEpoch: 'test' }),
    (_: CodexEvent) => {},
  );
  t.after(() => engine.disconnect());
  return { engine };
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
  const url = `ws://127.0.0.1:${address.port}`;
  const result = client(t, url);
  t.after(async () => {
    for (const ws of wss.clients) {
      ws.terminate();
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });
  return { ...result, url, wss, messages, connections: () => connections };
}

void test('connection refusal rejects and leaves no usable socket', async (t) => {
  const { engine, wss } = await server(t, () => {});
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  await assert.rejects(within(engine.connect()), /ECONNREFUSED/);
  assert.equal(engine.isConnected(), false);
  assert.equal(endpointState(engine).ws, undefined);
});

void test('closing before WebSocket upgrade rejects connect', async (t) => {
  const http = createServer();
  http.on('upgrade', (_request, socket) => socket.destroy());
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  const { engine } = client(t, `ws://127.0.0.1:${address.port}`);
  t.after(() => new Promise<void>((resolve) => http.close(() => resolve())));
  await assert.rejects(within(engine.connect()), /socket hang up|closed/i);
  assert.equal(engine.isConnected(), false);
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
  const { engine } = client(t, `ws://127.0.0.1:${address.port}`);
  t.after(() => {
    upgradeSocket?.destroy();
    return new Promise<void>((resolve) => http.close(() => resolve()));
  });
  await assert.rejects(within(engine.connect(), 12_000), /handshake.*timed out/i);
  assert.equal(engine.isConnected(), false);
  assert.equal(endpointState(engine).ws, undefined);
});

void test('initialize error rejects connect, closes the socket, and permits a fresh handshake', async (t) => {
  let rejectInitialize = true;
  const { engine, messages, connections } = await server(t, (ws, request) => {
    if (request.method !== 'initialize') {
      return;
    }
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
  assert.equal(engine.isConnected(), false);
  assert.equal(endpointState(engine).ws, undefined);
  assert.equal(
    messages.some((message) => message.method === 'initialized'),
    false,
  );
  assert.equal(endpointState(engine).reconnectTimer, undefined);
  rejectInitialize = false;
  await within(engine.connect());
  assert.equal(engine.isConnected(), true);
  assert.equal(connections(), 2);
});

void test('RPC errors reject the matching request without breaking a ready connection', async (t) => {
  const { engine } = await server(t, (ws, request) => {
    if (request.id === undefined) {
      return;
    }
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
    within(rawRequest(engine, 'thread/read', {})),
    /thread\/read.*-32602.*invalid thread/,
  );
  assert.equal(engine.isConnected(), true);
  assert.equal(engine['pendingRequests'].size, 0);
});

void test('concurrent connects share the full handshake and send initialized first', async (t) => {
  let onInitialize!: (release: () => void) => void;
  const initialize = new Promise<() => void>((resolve) => {
    onInitialize = resolve;
  });
  const { engine, messages, connections } = await server(t, (ws, request) => {
    if (request.method === 'initialize') {
      onInitialize(() => ws.send(JSON.stringify({ id: request.id, result: {} })));
    }
  });
  let completed = 0;
  const first = engine.connect().then(() => completed++);
  const second = engine.connect().then(() => completed++);
  const release = await within(initialize);
  const third = engine.connect().then(() => completed++);
  await delay(20);
  const beforeHandshake = {
    completed,
    ready: engine.isConnected(),
    methods: messages.map((m) => m.method),
  };
  release();
  await within(Promise.all([first, second, third]));
  await delay(0);
  assert.deepEqual(beforeHandshake, { completed: 0, ready: false, methods: ['initialize'] });
  assert.equal(connections(), 1);
  assert.deepEqual(
    messages.map((m) => m.method),
    ['initialize', 'initialized'],
  );
  assert.equal(Object.hasOwn(messages[1], 'id'), false);
  assert.equal(engine.isConnected(), true);
});

void test('a socket closing during initialize rejects connect and clears pending requests', async (t) => {
  const { engine } = await server(t, (ws) => ws.close());
  await assert.rejects(within(engine.connect()), /closed/i);
  assert.equal(engine.isConnected(), false);
  assert.equal(engine['pendingRequests'].size, 0);
});

void test('disconnect during initialize rejects connect and cancels reconnect', async (t) => {
  let onInitialize!: () => void;
  const initialize = new Promise<void>((resolve) => {
    onInitialize = resolve;
  });
  const { engine } = await server(t, () => onInitialize());
  const connecting = assert.rejects(within(engine.connect()), /closed/i);
  await within(initialize);
  await within(engine.disconnect());
  await connecting;
  assert.equal(engine.isConnected(), false);
  assert.equal(engine['pendingRequests'].size, 0);
  assert.equal(endpointState(engine).reconnectTimer, undefined);
});

void test('failure to send initialized rejects connect and clears readiness', async (t) => {
  const { engine } = await server(t, (ws, request) => {
    ws.send(JSON.stringify({ id: request.id, result: {} }));
  });
  const connecting = engine.connect();
  const endpoint = endpointState(engine);
  assert.ok(endpoint);
  const writeFrame = endpoint.sendFrame.bind(endpoint);
  t.mock.method(endpoint, 'sendFrame', (frame: string) => {
    if (JSON.parse(frame).method === 'initialized') {
      return Promise.reject(new Error('notification write failed'));
    }
    return writeFrame(frame);
  });
  await assert.rejects(within(connecting), /notification write failed/);
  assert.equal(engine.isConnected(), false);
  assert.equal(endpointState(engine).ws, undefined);
});

void test('RpcEngine repeats the handshake after Endpoint reconnects', async (t) => {
  let onReconnected!: () => void;
  const reconnected = new Promise<void>((resolve) => {
    onReconnected = resolve;
  });
  let initialized = 0;
  const { engine, connections } = await server(t, (ws, request) => {
    if (request.method === 'initialize') {
      ws.send(JSON.stringify({ id: request.id, result: {} }));
    } else if (request.method === 'initialized') {
      if (++initialized === 1) {
        ws.close();
      } else {
        onReconnected();
      }
    }
  });
  await within(engine.connect());
  await within(reconnected, 4500);
  assert.equal(engine.isConnected(), true);
  assert.equal(connections(), 2);
  assert.equal(initialized, 2);
});

void test('a rejected handshake during automatic reconnect stops further retries', async (t) => {
  let attempts = 0;
  const { engine, connections } = await server(t, (ws, request) => {
    if (request.method === 'initialize') {
      ws.send(
        JSON.stringify(
          ++attempts === 1
            ? { id: request.id, result: {} }
            : { id: request.id, error: { code: -32600, message: 'initialize denied' } },
        ),
      );
    } else if (request.method === 'initialized') {
      ws.close();
    }
  });
  let onRejected!: () => void;
  const rejected = new Promise<void>((resolve) => {
    onRejected = resolve;
  });
  const onClose = engine.onClose.bind(engine);
  t.mock.method(engine, 'onClose', (error: Error) => {
    onClose(error);
    if (error.message.includes('initialize denied')) {
      onRejected();
    }
  });
  await within(engine.connect());
  await within(rejected, 4500);
  await delay(0);
  assert.equal(engine.isConnected(), false);
  assert.equal(endpointState(engine).reconnectTimer, undefined);
  assert.equal(connections(), 2);
});

for (const frame of ['{', JSON.stringify({ method: 'serverRequest/resolved', params: {} })]) {
  void test(`protocol failure ${frame} rejects pending RPCs and stops automatic reconnect`, async (t) => {
    const { engine } = await server(t, (ws, request) => {
      if (request.method === 'initialize') {
        ws.send(JSON.stringify({ id: request.id, result: {} }));
      } else if (request.id !== undefined) {
        ws.send(frame);
      }
    });
    await within(engine.connect());
    await assert.rejects(within(rawRequest(engine, 'thread/read')), /Invalid Codex/);
    assert.equal(engine.isConnected(), false);
    assert.equal(endpointState(engine).reconnectTimer, undefined);
    await assert.rejects(engine.listThread(), /not connected/);
  });
}

function stdioClient(t: TestContext) {
  let config: CodexStdioEndpointConfig;
  const messages: Request[] = [];
  const events: CodexEvent[] = [];
  const engine = new CodexRpcEngine(
    () => config,
    (event) => events.push(event),
  );
  t.after(() => engine.disconnect());
  const replaceStreams = () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    config = { kind: 'stdio', stdin, stdout, serverEpoch: String(messages.length) };
    stdin.on('data', (chunk: Buffer) => {
      const request = JSON.parse(chunk.toString()) as Request;
      messages.push(request);
      if (request.method === 'initialize') {
        stdout.write(JSON.stringify({ id: request.id, result: {} }) + '\n');
      }
    });
    return { stdin, stdout };
  };
  return { engine, messages, events, replaceStreams, ...replaceStreams() };
}

void test('stdio matches out-of-order responses and keeps server requests separate from replies', async (t) => {
  const { engine, messages, events, stdout } = stdioClient(t);
  await engine.connect();
  const first = rawRequest(engine, 'first');
  const second = rawRequest(engine, 'second');
  await delay(0);
  const [firstId, secondId] = messages.slice(-2).map((message) => message.id);
  stdout.write(
    JSON.stringify({ id: firstId, method: 'item/fileChange/requestApproval', params: {} }) + '\n',
  );
  stdout.write(JSON.stringify({ method: 'turn/started', params: {} }) + '\n');
  assert.equal(engine['pendingRequests'].size, 2);
  stdout.write(JSON.stringify({ id: secondId, result: 'second result' }) + '\n');
  stdout.write(JSON.stringify({ id: firstId, result: 'first result' }) + '\n');
  assert.deepEqual(await Promise.all([first, second]), ['first result', 'second result']);
  assert.deepEqual(events, [
    {
      eventType: EventType['codex.request'],
      payload: {
        serverEpoch: '0',
        rpcId: firstId,
        method: 'item/fileChange/requestApproval',
        params: {},
      },
    },
    {
      eventType: EventType['codex.notification'],
      payload: { serverEpoch: '0', method: 'turn/started', params: {} },
    },
  ]);
  assert.equal(engine['pendingRequests'].size, 0);
});

void test('stdio EOF fails pending RPCs and connect resolves new streams after process restart', async (t) => {
  const { engine, messages, stdout, replaceStreams } = stdioClient(t);
  await engine.connect();
  const pending = assert.rejects(rawRequest(engine, 'thread/read'), /closed/i);
  await delay(0);
  stdout.end();
  await pending;
  assert.equal(engine.isConnected(), false);
  assert.equal(engine['pendingRequests'].size, 0);
  assert.equal(endpointState(engine).reconnectTimer, undefined);
  replaceStreams();
  await engine.connect();
  assert.equal(engine.isConnected(), true);
  assert.deepEqual(
    messages.map((message) => message.method),
    ['initialize', 'initialized', 'thread/read', 'initialize', 'initialized'],
  );
});

for (const frame of ['{', 'null', '{"id":2}', '{"id":2,"error":null}']) {
  void test(`invalid RPC frame ${frame} closes stdio and rejects pending RPCs`, async (t) => {
    const { engine, stdout } = stdioClient(t);
    await engine.connect();
    const pending = assert.rejects(rawRequest(engine, 'thread/read'), /Invalid Codex RPC frame/);
    await delay(0);
    stdout.write(frame + '\n');
    await pending;
    assert.equal(engine.isConnected(), false);
    assert.equal(stdout.listenerCount('data'), 0);
  });
}

void test('RPC timeout removes the request and a late response cannot settle a later request', async (t) => {
  const { engine, messages, stdout } = stdioClient(t);
  await engine.connect();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timeout = assert.rejects(rawRequest(engine, 'slow'), /timed out: slow/);
  await delay(0);
  const id = messages.at(-1)?.id;
  t.mock.timers.tick(30_000);
  await timeout;
  assert.equal(engine['pendingRequests'].size, 0);
  const next = rawRequest(engine, 'next');
  await delay(0);
  stdout.write(JSON.stringify({ id, result: 'late' }) + '\n');
  assert.equal(engine['pendingRequests'].size, 1);
  stdout.write(JSON.stringify({ id: messages.at(-1)?.id, result: 'current' }) + '\n');
  assert.equal(await next, 'current');
});

void test('unserializable params reject before registering a pending RPC', async (t) => {
  const { engine, messages } = stdioClient(t);
  const params: Record<string, unknown> = {};
  params.self = params;
  await engine.connect();
  await assert.rejects(rawRequest(engine, 'thread/read', params), /circular/i);
  assert.equal(engine['pendingRequests'].size, 0);
  assert.deepEqual(
    messages.map((message) => message.method),
    ['initialize', 'initialized'],
  );
});
