import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createConnection } from 'node:net';
import { App } from '../app';
import { CodexRpcEngine } from './codex-rpc-engine';
import type { Config } from '../config';
import { CodexAppServer } from './codex-app-server';
import { LarkTransport } from '../lark/lark';

async function fixture(t: TestContext, mode = 'normal', transport?: Config['codexTransport']) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-app-server-'));
  const bin = join(dir, 'codex');
  const record = join(dir, 'started.json');
  await writeFile(
    bin,
    `#!${process.execPath}
const fs = require('node:fs');
const net = require('node:net');
const mode = ${JSON.stringify(mode)};
const url = process.argv[4];
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }));
if (mode === 'exit') { process.stderr.write('fixture startup failed'); process.exit(7); }
if (mode === 'ignore-term') process.on('SIGTERM', () => {});
if (url === 'stdio://') {
  if (mode === 'descendant') {
    const child = require('node:child_process').spawn(process.execPath, ['-e',
      "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000);"
    ], { stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.once('data', () => process.stdout.write(JSON.stringify({ descendantPid: child.pid }) + '\\n'));
  } else {
    process.stdout.write('ready\\n');
  }
  process.stdin.on('data', data => {
    if (data.toString() === 'exit') process.exit(9);
    process.stdout.write(data);
  });
} else if (mode === 'hang') {
  setInterval(() => {}, 1000);
} else {
  const address = new URL(url);
  const listener = net.createServer(socket => socket.on('data', data => {
    if (data.toString() === 'exit') process.exit(9);
    if (data.toString() === 'noise') {
      process.stderr.write('x'.repeat(9000), () => setTimeout(() => socket.end('logged'), 20));
    }
  }));
  setTimeout(() => listener.listen(Number(address.port), address.hostname, () => {
    const port = String(listener.address().port);
    const prefix = mode === 'colored'
      ? '  \\x1b[2mlistening on:\\x1b[0m \\x1b[32mws://127.0.0.1:'
      : '  listening on: ws://127.0.0.1:';
    const suffix = mode === 'colored' ? '\\x1b[0m\\n' : '\\n';
    process.stderr.write(prefix + port.slice(0, 2));
    setTimeout(() => process.stderr.write(port.slice(2) + suffix), 10);
  }), 100);
}
`,
    { mode: 0o755 },
  );
  const config: Config = {
    defaultWorkspace: dir,
    projects: [],
    databasePath: join(dir, 'dracula.sqlite'),
    larkAppId: 'app-id',
    larkAppSecret: 'app-secret',
    codexBin: bin,
    codexTransport: transport,
  };
  const server = new CodexAppServer(config);
  t.after(async () => {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  });
  return { server, config, record };
}

async function started(record: string): Promise<{ pid: number; args: string[] }> {
  return JSON.parse(await readFile(record, 'utf8')) as { pid: number; args: string[] };
}

function assertExited(pid: number): void {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

async function eventually(check: () => void | Promise<void>): Promise<void> {
  const deadline = Date.now() + 2000;
  while (true) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() >= deadline) {
        throw error;
      }
      await delay(10);
    }
  }
}

void test('stdio supports sequential start/stop and rejects overlapping lifecycle calls', async (t) => {
  const { server, record } = await fixture(t);
  assert.throws(() => server.endpoint(), /not ready/i);
  const first = server.start();
  await Promise.all([
    first,
    assert.rejects(server.start(), /in progress/i),
    assert.rejects(server.stop(), /in progress/i),
  ]);
  const endpoint = server.endpoint();
  assert.equal(endpoint.kind, 'stdio');
  assert.ok(endpoint.serverEpoch);
  if (endpoint.kind !== 'stdio') {
    assert.fail('Expected stdio endpoint');
  }
  const [ready] = await once(endpoint.stdout, 'data');
  assert.equal(String(ready), 'ready\n');
  const { pid, args } = await started(record);
  assert.deepEqual(args, ['app-server', '--listen', 'stdio://']);
  const reply = once(endpoint.stdout, 'data');
  endpoint.stdin.write('hello\n');
  assert.equal(String((await reply)[0]), 'hello\n');
  await server.start();
  assert.equal(server.endpoint(), endpoint);
  const stopping = server.stop();
  await assert.rejects(server.start(), /in progress/i);
  assert.throws(() => server.endpoint(), /not ready/i);
  await stopping;
  assertExited(pid);
  await server.stop();
  await server.start();
  assert.notEqual(server.endpoint().serverEpoch, endpoint.serverEpoch);
});

for (const mode of ['normal', 'colored']) {
  void test(`websocket start reads ${mode} chunked logs and waits for a loopback listener`, async (t) => {
    const { server, record } = await fixture(t, mode, 'websocket');
    await server.start();
    const endpoint = server.endpoint();
    assert.equal(endpoint.kind, 'websocket');
    if (endpoint.kind !== 'websocket') {
      assert.fail('Expected websocket endpoint');
    }
    const url = new URL(endpoint.url);
    assert.equal(url.hostname, '127.0.0.1');
    assert.ok(Number(url.port) > 0);
    const socket = createConnection({ host: url.hostname, port: Number(url.port) });
    try {
      await once(socket, 'connect');
    } finally {
      socket.destroy();
    }
    const { pid, args } = await started(record);
    assert.deepEqual(args, ['app-server', '--listen', 'ws://127.0.0.1:0']);
    await server.stop();
    assertExited(pid);
  });
}

void test('stdio buffers initial output until its consumer attaches', async (t) => {
  const { server, record } = await fixture(t);
  await server.start();
  await eventually(async () => {
    await started(record);
  });
  await delay(100);
  const endpoint = server.endpoint();
  if (endpoint.kind !== 'stdio') {
    assert.fail('Expected stdio endpoint');
  }
  const [data] = await once(endpoint.stdout, 'data', { signal: AbortSignal.timeout(1000) });
  assert.equal(String(data), 'ready\n');
});

void test('websocket endpoint survives later stderr and expires when its process exits', async (t) => {
  const { server, record } = await fixture(t, 'normal', 'websocket');
  await server.start();
  const endpoint = server.endpoint();
  if (endpoint.kind !== 'websocket') {
    assert.fail('Expected websocket endpoint');
  }
  const url = new URL(endpoint.url);
  const noisy = createConnection({ host: url.hostname, port: Number(url.port) });
  try {
    const logged = once(noisy, 'data');
    noisy.write('noise');
    assert.equal(String((await logged)[0]), 'logged');
    await delay(20);
    assert.equal(server.endpoint(), endpoint);
  } finally {
    noisy.destroy();
  }
  const { pid } = await started(record);
  const exiting = createConnection({ host: url.hostname, port: Number(url.port) });
  try {
    await once(exiting, 'connect');
    exiting.write('exit');
    await eventually(() => {
      assertExited(pid);
      assert.throws(() => server.endpoint(), /not ready/i);
    });
  } finally {
    exiting.destroy();
  }
  await server.start();
  assert.notEqual(server.endpoint().serverEpoch, endpoint.serverEpoch);
});

void test('spawn failure rejects start and a later start can recover', async (t) => {
  const { server, config } = await fixture(t);
  const bin = config.codexBin;
  config.codexBin += '-missing';
  await assert.rejects(server.start(), /ENOENT/);
  assert.throws(() => server.endpoint(), /not ready/i);
  config.codexBin = bin;
  await server.start();
  assert.equal(server.endpoint().kind, 'stdio');
});

void test('exit before websocket readiness rejects startup and retains diagnostics', async (t) => {
  const { server, record } = await fixture(t, 'exit', 'websocket');
  await assert.rejects(server.start(), /fixture startup failed/);
  assert.throws(() => server.endpoint(), /not ready/i);
  assertExited((await started(record)).pid);
});

void test('unexpected exit invalidates the endpoint and permits manual restart', async (t) => {
  const { server, record } = await fixture(t);
  await server.start();
  const endpoint = server.endpoint();
  if (endpoint.kind !== 'stdio') {
    assert.fail('Expected stdio endpoint');
  }
  await once(endpoint.stdout, 'data');
  const { pid } = await started(record);
  const closed = once(endpoint.stdout, 'close');
  endpoint.stdin.write('exit');
  await closed;
  await eventually(() => {
    assert.throws(() => server.endpoint(), /not ready/i);
    assertExited(pid);
  });
  await server.start();
  assert.notEqual(server.endpoint().serverEpoch, endpoint.serverEpoch);
});

void test(
  'websocket startup times out and cleans up a process that never listens',
  { timeout: 13_000 },
  async (t) => {
    const { server, record } = await fixture(t, 'hang', 'websocket');
    await assert.rejects(server.start(), /timeout/i);
    assert.throws(() => server.endpoint(), /not ready/i);
    assertExited((await started(record)).pid);
  },
);

void test('stop kills a process that ignores SIGTERM', { timeout: 7000 }, async (t) => {
  const { server, record } = await fixture(t, 'ignore-term');
  await server.start();
  const endpoint = server.endpoint();
  if (endpoint.kind !== 'stdio') {
    assert.fail('Expected stdio endpoint');
  }
  await once(endpoint.stdout, 'data');
  const { pid } = await started(record);
  await server.stop();
  assertExited(pid);
});

for (const action of ['stop', 'exit'] as const) {
  void test(`${action} cleans up descendants that ignore SIGTERM and hold stderr open`, async (t) => {
    const { server } = await fixture(t, 'descendant');
    await server.start();
    const endpoint = server.endpoint();
    if (endpoint.kind !== 'stdio') {
      assert.fail('Expected stdio endpoint');
    }
    const [data] = await once(endpoint.stdout, 'data');
    const { descendantPid } = JSON.parse(String(data)) as { descendantPid: number };
    if (action === 'stop') {
      await server.stop();
    } else {
      endpoint.stdin.write('exit');
    }
    await eventually(() => {
      assertExited(descendantPid);
      assert.throws(() => server.endpoint(), /not ready/i);
    });
  });
}

void test('App connects after process start and disconnects before stopping the process', async (t) => {
  const { config } = await fixture(t);
  const calls: string[] = [];
  t.mock.method(CodexAppServer.prototype, 'start', async () => {
    calls.push('start');
  });
  t.mock.method(CodexRpcEngine.prototype, 'connect', async () => {
    calls.push('connect');
  });
  t.mock.method(CodexRpcEngine.prototype, 'disconnect', async () => {
    calls.push('disconnect');
  });
  t.mock.method(LarkTransport.prototype, 'start', async () => {
    calls.push('larkStart');
  });
  t.mock.method(LarkTransport.prototype, 'stop', async () => {
    calls.push('larkStop');
  });
  t.mock.method(CodexAppServer.prototype, 'stop', async () => {
    calls.push('stop');
  });
  const app = new App(config);
  await app.start();
  await app.stop();
  assert.deepEqual(calls, ['start', 'connect', 'larkStart', 'larkStop', 'disconnect', 'stop']);
});

void test('App releases RPC and process resources when the handshake fails', async (t) => {
  const { config } = await fixture(t);
  const calls: string[] = [];
  t.mock.method(CodexAppServer.prototype, 'start', async () => {
    calls.push('start');
  });
  t.mock.method(CodexRpcEngine.prototype, 'connect', async () => {
    throw new Error('handshake failed');
  });
  t.mock.method(CodexRpcEngine.prototype, 'disconnect', async () => {
    calls.push('disconnect');
  });
  t.mock.method(LarkTransport.prototype, 'start', async () => {
    calls.push('larkStart');
  });
  t.mock.method(LarkTransport.prototype, 'stop', async () => {
    calls.push('larkStop');
  });
  t.mock.method(CodexAppServer.prototype, 'stop', async () => {
    calls.push('stop');
  });
  const app = new App(config);
  await assert.rejects(app.start(), /handshake failed/);
  assert.deepEqual(calls, ['start', 'larkStop', 'disconnect', 'stop']);
});
