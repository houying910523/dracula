import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { EventType } from '../event/types';
import type { LarkInput } from '../lark/types';
import { Store } from './store';
import type { Session } from '../session/types';

function fixture(t: TestContext) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  return { database, store: new Store(database, 'process-1') };
}

function input(overrides: Partial<LarkInput> = {}): LarkInput {
  return {
    messageId: 'message-1',
    eventId: 'event-1',
    tenantKey: 'tenant-1',
    senderOpenId: 'alice',
    chatId: 'chat-1',
    chatType: 'p2p',
    messageType: 'text',
    mentionedBot: true,
    text: 'hello',
    receivedAt: 1,
    actionValue: null,
    ...overrides,
  };
}

void test('appendEvent persists a pending control event with readable kind and payload', (t) => {
  const { database, store } = fixture(t);

  const seq = store.appendEvent({
    eventType: EventType['codex.notification'],
    payload: { serverEpoch: 'server-1', method: 'turn/completed' },
  });

  const row = database.prepare('SELECT * FROM control_events WHERE seq = ?').get(seq);
  assert.equal(row?.process_epoch, 'process-1');
  assert.equal(row?.server_epoch, 'server-1');
  assert.equal(row?.kind, 'codex.notification');
  assert.equal(row?.state, 'pending');
  assert.deepEqual(JSON.parse(String(row?.payload_json)), {
    serverEpoch: 'server-1',
    method: 'turn/completed',
  });
});

void test('appendInput writes one control event and one inbox row, then dedupes message replay', (t) => {
  const { database, store } = fixture(t);

  const first = store.appendInput(input());
  const second = store.appendInput(input());

  assert.deepEqual(second, { inputSeq: first.inputSeq, eventSeq: first.eventSeq, accepted: false });
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM control_events').get()?.count, 1);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM inbox').get()?.count, 1);

  const inbox = database.prepare('SELECT * FROM inbox WHERE message_id = ?').get('message-1');
  assert.equal(inbox?.arrival_event_seq, first.eventSeq);
  assert.equal(inbox?.sender_open_id, 'alice');
  assert.equal(inbox?.chat_id, 'chat-1');
  assert.equal(inbox?.chat_type, 'p2p');
  assert.equal(inbox?.text, 'hello');
  assert.equal(inbox?.state, 'pending');

  assert.deepEqual(store.getInboxEvent(first.inputSeq), {
    seq: first.inputSeq,
    ...input(),
  });
});

void test('persistSession stores the session name and dedupes chat sessions by identity', (t) => {
  const { database, store } = fixture(t);
  const session: Omit<Session, 'id'> = {
    name: 'project-1',
    kind: 'chat',
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
    projectName: 'project-1',
    cwd: '/tmp/project-1',
    createdAt: 1,
    codexThreadId: null,
    openId: 'alice',
    chatId: 'chat-1',
    messageId: 'message-1',
  };

  store.persistSession(session);
  store.persistSession(session);

  const row = database
    .prepare('SELECT * FROM sessions WHERE chat_id = ? AND open_id = ?')
    .get('chat-1', 'alice');
  assert.equal(row?.name, 'project-1');
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM sessions').get()?.count, 1);
});

void test('persistSession dedupes group sessions by chat and root message', (t) => {
  const { database, store } = fixture(t);
  const session: Omit<Session, 'id'> = {
    name: 'group-task',
    kind: 'group',
    replyTarget: { kind: 'group', chatId: 'group-1' },
    projectName: 'default',
    cwd: '/tmp',
    createdAt: 1,
    codexThreadId: null,
    openId: 'alice',
    chatId: 'group-1',
    messageId: 'root-1',
  };

  store.persistSession(session);
  store.persistSession(session);

  const sessionById = store.getLatestGroupSession('group-1', 'root-1');
  assert.equal(sessionById?.name, 'group-task');
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM sessions').get()?.count, 1);
});

void test('appendInput emits an event for unmentioned group input so router can decide binding', (t) => {
  const { database, store } = fixture(t);

  const first = store.appendInput(
    input({ chatType: 'group', rootMessageId: 'root-1', mentionedBot: false }),
  );

  assert.deepEqual(first, { inputSeq: 1, eventSeq: 1, accepted: true });
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM control_events').get()?.count, 1);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM inbox').get()?.count, 1);
});

void test('transaction rolls back writes when the callback fails', (t) => {
  const { database, store } = fixture(t);

  assert.throws(() =>
    store.transaction((tx) => {
      tx.prepare(
        `INSERT INTO control_events (
          process_epoch,
          kind,
          payload_json,
          state,
          created_at
        ) VALUES ('process-1', 'schedule', '{}', 'pending', 1)`,
      ).run();
      throw new Error('boom');
    }),
  );

  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM control_events').get()?.count, 0);
});
