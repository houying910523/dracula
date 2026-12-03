import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { CodexAppServer } from './codex-app-server';
import { CodexProtocolError, createCodexEndpoint } from './codex-endpoint';
import { CodexRpcEngine } from './codex-rpc-engine';
import type { CodexEvent } from './types';

async function client(t: TestContext, transport: 'stdio' | 'websocket') {
  const server = new CodexAppServer({
    codexBin: process.env.CODEX_BIN ?? 'codex',
    codexTransport: transport,
    defaultWorkspace: process.cwd(),
    projects: {},
    ownerOpenId: '',
    botOpenId: '',
    larkAppId: '',
    larkAppSecret: '',
  });
  const engine = new CodexRpcEngine(
    () => server.endpoint(),
    (_: CodexEvent) => {},
  );
  t.after(async () => {
    try {
      await engine.disconnect();
    } finally {
      await server.stop();
    }
    assert.throws(() => server.endpoint(), /not ready/i);
  });
  await server.start();
  return { server, engine };
}

for (const transport of ['stdio', 'websocket'] as const) {
  void test(`live ${transport}: AppServer → RpcEngine → Endpoint completes handshake and reads`, async (t) => {
    const { server, engine } = await client(t, transport);
    const config = server.endpoint();
    assert.equal(config.kind, transport);
    await server.start();
    assert.equal(server.endpoint(), config);
    await Promise.all([engine.connect(), engine.connect()]);

    const response = await engine.request<{ data: unknown[] }>('thread/list', { limit: 1 });
    assert.ok(Array.isArray(response.data));
    const threads = await engine.listThread();
    for (const thread of threads) {
      assert.equal(thread.serverEpoch, config.serverEpoch);
      assert.equal(typeof thread.threadId, 'string');
      assert.equal(typeof thread.cwd, 'string');
    }
    await assert.rejects(engine.readThread('codex-driver-nonexistent-thread'), (error: unknown) => {
      assert.ok(error instanceof CodexProtocolError);
      assert.match(error.message, /thread|id/i);
      return true;
    });
  });

  void test(`live ${transport}: RpcEngine disconnect rejects sends afterwards`, async (t) => {
    const { engine } = await client(t, transport);
    await engine.connect();
    await engine.disconnect();
    await assert.rejects(engine.request('thread/list', { limit: 1 }), /not connected/i);
  });

  void test(`live ${transport}: Endpoint reports app-server exit through onClose`, async (t) => {
    const { server } = await client(t, transport);
    const events = new EventEmitter();
    const endpoint = createCodexEndpoint(server.endpoint(), {
      onFrame: () => {},
      onClose: (error) => {
        events.emit('closed', error);
      },
    });
    try {
      await endpoint.connect();
      const closed = once(events, 'closed', { signal: AbortSignal.timeout(2000) });
      const [[error]] = await Promise.all([closed, server.stop()]);
      assert.ok(error instanceof Error);
    } finally {
      await endpoint.disconnect();
    }
  });
}
