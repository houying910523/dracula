import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { createCodexEndpoint, type CodexEndpoint } from './codex-endpoint';

function stdio() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const messages: { id?: number; method: string }[] = [];
  stdin.on('data', (data: Buffer) => {
    const message = JSON.parse(data.toString()) as { id?: number; method: string };
    messages.push(message);
    if (message.id !== undefined) {
      stdout.write(JSON.stringify({ id: message.id, result: { ok: true } }) + '\n');
    }
  });
  return { stdin, stdout, messages };
}

void test('Endpoint.request owns connection readiness and returns the RPC result', async () => {
  const { stdin, stdout, messages } = stdio();
  const endpoint = createCodexEndpoint(
    { kind: 'stdio', stdin, stdout, serverEpoch: 'test' },
    { onFrame: () => {}, onClose: () => {} },
  );
  try {
    assert.deepEqual(await endpoint.request('thread/read', { threadId: 'test' }), { ok: true });
    assert.deepEqual(
      messages.map((message) => message.method),
      ['initialize', 'initialized', 'thread/read'],
    );
    assert.equal(endpoint.isConnected(), true);
  } finally {
    await endpoint.disconnect();
  }
  await assert.rejects(endpoint.request('thread/read'), /not connected/i);
});

void test('stdio frames split UTF-8 and multiple lines and forwards notifications', async () => {
  const { stdin, stdout } = stdio();
  const frames: string[] = [];
  const closed: Error[] = [];
  const endpoint = createCodexEndpoint(
    { kind: 'stdio', stdin, stdout, serverEpoch: 'test' },
    { onFrame: (frame) => frames.push(frame), onClose: (error) => closed.push(error) },
  );
  await endpoint.connect();
  const first = '{"method":"你好"}';
  const second = '{"method":"second"}';
  const bytes = Buffer.from(`${first}\n${second}\r\n`);
  const split = bytes.indexOf('你好') + 2;
  stdout.write(bytes.subarray(0, split));
  assert.deepEqual(frames, []);
  stdout.write(bytes.subarray(split));
  assert.deepEqual(frames, [first, second]);
  await endpoint.disconnect();
  assert.equal(stdout.listenerCount('data'), 0);
  assert.equal(stdin.writable, true);
  assert.equal(stdout.readable, true);
  assert.deepEqual(closed, []);
});

void test('stdio waits for the write callback and rejects blocked writes on close', async () => {
  let flush!: (error?: Error | null) => void;
  const stdout = new PassThrough();
  const stdin = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, callback) {
      const message = JSON.parse(chunk.toString()) as { id?: number; method: string };
      if (message.method === 'initialize') {
        stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\n');
        callback();
      } else if (message.method === 'initialized') {
        callback();
      } else {
        flush = callback;
      }
    },
  });
  const closed: Error[] = [];
  const endpoint = createCodexEndpoint(
    { kind: 'stdio', stdin, stdout, serverEpoch: 'test' },
    { onFrame: () => {}, onClose: (error) => closed.push(error) },
  );
  await endpoint.connect();
  const transport = endpoint as CodexEndpoint & { writeFrame(frame: string): Promise<void> };
  let sent = false;
  const sending = transport.writeFrame('{}').then(() => {
    sent = true;
  });
  await Promise.resolve();
  assert.equal(sent, false);
  flush();
  await sending;
  assert.equal(sent, true);
  const blocked = assert.rejects(transport.writeFrame('{}'), /closed/i);
  stdout.emit('end');
  await blocked;
  assert.equal(closed.length, 1);
  await endpoint.disconnect();
  assert.equal(stdin.listenerCount('error'), 0);
  flush();
});

void test('stdio reports handshake write errors and rejects connects on an ended stream', async () => {
  const stdin = new Writable({
    write(_chunk, _encoding, callback) {
      callback(new Error('broken pipe'));
    },
  });
  const stdout = new PassThrough();
  const closed: Error[] = [];
  const endpoint = createCodexEndpoint(
    { kind: 'stdio', stdin, stdout, serverEpoch: 'test' },
    { onFrame: () => {}, onClose: (error) => closed.push(error) },
  );
  await assert.rejects(endpoint.connect(), /broken pipe/);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(closed.length, 1);
  await assert.rejects(endpoint.connect(), /closed/i);
});

void test('stdio reports stdout errors once and removes its listeners', async () => {
  const { stdin, stdout } = stdio();
  const closed: Error[] = [];
  const endpoint = createCodexEndpoint(
    { kind: 'stdio', stdin, stdout, serverEpoch: 'test' },
    { onFrame: () => {}, onClose: (error) => closed.push(error) },
  );
  await endpoint.connect();
  const error = new Error('read failed');
  assert.doesNotThrow(() => stdout.emit('error', error));
  assert.deepEqual(closed, [error]);
  assert.equal(stdout.listenerCount('data'), 0);
  assert.equal(stdout.listenerCount('error'), 0);
});
