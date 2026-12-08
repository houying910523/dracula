import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Store } from '../store/store';
import { SessionManager } from './session-manager';
import type { Session } from './types';

function fixture(t: TestContext) {
  const database = new DatabaseSync(':memory:');
  const store = new Store(database, 'process-1');
  t.after(() => database.close());
  return { store, manager: new SessionManager(store) };
}

function chatSession(projectName: string, messageId: string): Omit<Session, 'id'> {
  return {
    name: 'test',
    kind: 'chat',
    chatId: 'chat-1',
    openId: 'open-1',
    messageId,
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
    codexThreadId: null,
    projectName,
    cwd: `/tmp/${projectName}`,
    createdAt: 1,
  };
}

void test('creates and selects another p2p session for the same chat', (t) => {
  const { manager } = fixture(t);
  const first = manager.createSession(chatSession('first', 'message-1'));
  const second = manager.createSession(chatSession('second', 'message-2'));

  assert.notEqual(first.id, second.id);
  assert.equal(manager.getChatCurrentSession('open-1', 'chat-1')?.id, second.id);
});

void test('reloads the latest p2p session after a restart', (t) => {
  const { store, manager } = fixture(t);
  manager.createSession(chatSession('first', 'message-1'));
  const second = manager.createSession(chatSession('second', 'message-2'));

  const managerWithColdCache = new SessionManager(store);
  assert.equal(managerWithColdCache.getChatCurrentSession('open-1', 'chat-1')?.id, second.id);
});

void test('selects a database-backed p2p session with a cold cache', (t) => {
  const { store, manager } = fixture(t);
  manager.createSession(chatSession('first', 'message-1'));
  const second = manager.createSession(chatSession('second', 'message-2'));

  const managerWithColdCache = new SessionManager(store);
  managerWithColdCache.selectSession(second.id);
  assert.equal(managerWithColdCache.getChatCurrentSession('open-1', 'chat-1')?.id, second.id);
});

void test('caches a group session by chat and root message', (t) => {
  const { manager } = fixture(t);
  const session = manager.createSession({
    name: 'group-task',
    kind: 'group',
    replyTarget: { kind: 'group', chatId: 'group-1' },
    projectName: 'default',
    cwd: '/tmp',
    createdAt: 1,
    codexThreadId: null,
    openId: 'open-1',
    chatId: 'group-1',
    messageId: 'root-1',
  });

  assert.equal(manager.getGroupCurrentSession('group-1', 'root-1')?.id, session.id);
});
