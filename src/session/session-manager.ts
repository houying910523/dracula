import type { CodexAppServer } from '../codex/codex-app-server';
import type { ThreadReference } from '../codex/types';
import type { Project } from '../config';
import type { ControlResult } from '../event-dispatcher';
import type { Endpoint, Store, Transaction } from '../store/store';

export type Session = {
  id: number;
  endpointId: number;
  codexThreadId: string | null;
  projectName: string;
  cwd: string;
  state: 'ready' | 'unavailable';
  createdAt: number;
};

export type SessionRuntime = {
  sessionId: number;
  loadedEpoch: string | null;
  loading: Promise<ThreadReference> | null;
};

export class SessionManager {
  constructor(
    private readonly store: Store,
    private readonly codex: CodexAppServer,
  ) {}

  createSession(
    tx: Transaction,
    endpoint: Endpoint,
    project: Project,
  ): ControlResult & { session: Session } {
    throw new Error('SessionManager.createSession is not implemented');
  }

  listSessions(tx: Transaction, endpoint: Endpoint): Session[] {
    throw new Error('SessionManager.listSessions is not implemented');
  }

  selectSession(
    tx: Transaction,
    endpoint: Endpoint,
    sessionId: number,
  ): ControlResult & { session: Session } {
    throw new Error('SessionManager.selectSession is not implemented');
  }

  getSession(tx: Transaction, endpoint: Endpoint, sessionId: number): Session | undefined {
    throw new Error('SessionManager.getSession is not implemented');
  }

  // RPC 在事务外发起；thread 关联仍须通过已入序的结果提交。
  async ensureThread(sessionId: number): Promise<ThreadReference> {
    throw new Error('SessionManager.ensureThread is not implemented');
  }

  restoreSessions(tx: Transaction): void {
    throw new Error('SessionManager.restoreSessions is not implemented');
  }
}
