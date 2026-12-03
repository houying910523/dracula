import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { createCodexEndpoint } from './codex-endpoint';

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

void test('frame callback errors propagate without closing the transport', async (t) => {
  const { stdin, stdout } = stdio();
  const error = new Error('consumer failed');
  const closed: Error[] = [];
  const endpoint = createCodexEndpoint(
    { kind: 'stdio', stdin, stdout, serverEpoch: 'test' },
    {
      onFrame: () => {
        throw error;
      },
      onClose: (error) => closed.push(error),
    },
  );
  t.after(() => endpoint.disconnect());
  await endpoint.connect();
  assert.throws(
    () => stdout.write('{}\n'),
    (cause) => cause === error,
  );
  assert.equal(endpoint.isConnected(), true);
  assert.deepEqual(closed, []);
});

void test('open callback errors reject connect without being treated as transport failures', async (t) => {
  const { stdin, stdout } = stdio();
  const error = new Error('initialization failed');
  const endpoint = createCodexEndpoint(
    { kind: 'stdio', stdin, stdout, serverEpoch: 'test' },
    { onOpen: () => Promise.reject(error), onFrame: () => {}, onClose: () => {} },
  );
  t.after(() => endpoint.disconnect());
  await assert.rejects(endpoint.connect(), (cause) => cause === error);
  assert.equal(endpoint.isConnected(), true);
});

void test('Endpoint connects without a handshake and sends and forwards raw frames', async () => {
  const { stdin, stdout, messages } = stdio();
  const frames: string[] = [];
  const endpoint = createCodexEndpoint(
    { kind: 'stdio', stdin, stdout, serverEpoch: 'test' },
    { onFrame: (frame) => frames.push(frame), onClose: () => {} },
  );
  try {
    await endpoint.connect();
    assert.deepEqual(messages, []);
    await endpoint.sendFrame('{"id":7,"method":"thread/read"}');
    assert.deepEqual(messages, [{ id: 7, method: 'thread/read' }]);
    assert.deepEqual(frames, ['{"id":7,"result":{"ok":true}}']);
    stdout.write('not json\n');
    assert.equal(frames.at(-1), 'not json');
    assert.equal(endpoint.isConnected(), true);
  } finally {
    await endpoint.disconnect();
  }
  await assert.rejects(endpoint.sendFrame('{}'), /not connected/i);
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
    write(_chunk, _encoding, callback) {
      flush = callback;
    },
  });
  const closed: Error[] = [];
  const endpoint = createCodexEndpoint(
    { kind: 'stdio', stdin, stdout, serverEpoch: 'test' },
    { onFrame: () => {}, onClose: (error) => closed.push(error) },
  );
  await endpoint.connect();
  let sent = false;
  const sending = endpoint.sendFrame('{}').then(() => {
    sent = true;
  });
  await Promise.resolve();
  assert.equal(sent, false);
  flush();
  await sending;
  assert.equal(sent, true);
  const blocked = assert.rejects(endpoint.sendFrame('{}'), /closed/i);
  stdout.emit('end');
  await blocked;
  assert.equal(closed.length, 1);
  await endpoint.disconnect();
  assert.equal(stdin.listenerCount('error'), 0);
  flush();
});

void test('stdio reports frame write errors and rejects connects on an ended stream', async () => {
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
  await endpoint.connect();
  await assert.rejects(endpoint.sendFrame('{}'), /broken pipe/);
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
