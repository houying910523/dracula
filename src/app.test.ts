import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { App } from './app';
import { CodexAppServer } from './codex/codex-app-server';
import { CodexRpcEngine } from './codex/codex-rpc-engine';
import type { Config } from './config';
import { EventType } from './event/types';
import type { EventDispatcher } from './event/event-dispatcher';
import { LarkTransport } from './lark/lark';
import type { SessionManager } from './session/session-manager';
import type { Session } from './session/types';

type AppInternals = {
  eventDispatcher: EventDispatcher;
  taskManager: { sessionManager: SessionManager };
};

void test('App waits for an in-flight task before closing the database', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dracula-app-stop-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const config: Config = {
    defaultWorkspace: dir,
    projects: [],
    databasePath: join(dir, 'dracula.sqlite'),
    larkAppId: 'app-id',
    larkAppSecret: 'app-secret',
    codexBin: 'codex',
    codexTransport: 'stdio',
  };
  const calls: string[] = [];
  let resolveStartTurn: () => void = () => {};
  const deferredStartTurn = new Promise<void>((resolve) => {
    resolveStartTurn = resolve;
  });

  t.mock.method(CodexAppServer.prototype, 'start', async () => {
    calls.push('codexStart');
  });
  t.mock.method(CodexAppServer.prototype, 'stop', async () => {
    calls.push('codexStop');
  });
  t.mock.method(CodexRpcEngine.prototype, 'connect', async () => {
    calls.push('connect');
  });
  t.mock.method(CodexRpcEngine.prototype, 'disconnect', async () => {
    calls.push('disconnect');
  });
  t.mock.method(CodexRpcEngine.prototype, 'startThread', async () => ({
    serverEpoch: 'server-1',
    threadId: 'thread-1',
    name: null,
    cwd: dir,
  }));
  t.mock.method(CodexRpcEngine.prototype, 'startTurn', async () => {
    await deferredStartTurn;
    calls.push('turnResolved');
    return {
      serverEpoch: 'server-1',
      threadId: 'thread-1',
      turnId: 'turn-1',
    };
  });
  t.mock.method(LarkTransport.prototype, 'start', async () => {
    calls.push('larkStart');
  });
  t.mock.method(LarkTransport.prototype, 'stop', async () => {
    calls.push('larkStop');
  });
  t.mock.method(DatabaseSync.prototype, 'close', () => {
    calls.push('dbClose');
  });

  const app = new App(config);
  const internals = app as unknown as AppInternals;
  const session: Omit<Session, 'id'> = {
    name: 'session-1',
    kind: 'chat',
    replyTarget: { kind: 'p2p', chatId: 'chat-1' },
    projectName: 'default',
    cwd: dir,
    createdAt: 1,
    codexThreadId: null,
    openId: 'user-1',
    chatId: 'chat-1',
    messageId: 'message-1',
  };
  const createdSession = internals.taskManager.sessionManager.createSession(session);
  await app.start();
  internals.eventDispatcher.dispatch({
    eventType: EventType['input.routed'],
    payload: {
      kind: 'user_input',
      chatType: 'chat',
      text: 'hello',
      openId: 'user-1',
      chatId: 'chat-1',
      messageId: 'message-1',
      sessionId: createdSession.id,
      seq: 1,
      replyTarget: { kind: 'p2p', chatId: 'chat-1' },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));

  const stopping = app.stop();
  resolveStartTurn();
  await stopping;

  assert.equal(calls.indexOf('turnResolved') < calls.indexOf('larkStop'), true);
  assert.equal(calls.indexOf('turnResolved') < calls.indexOf('dbClose'), true);
  assert.equal(calls.at(-1), 'dbClose');
});
