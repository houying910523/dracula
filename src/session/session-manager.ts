import type { CodexRpcEngine } from '../codex/codex-rpc-engine';
import type { ThreadReference } from '../codex/types';
import type { Project } from '../config';
import type { ControlResult } from '../event/event-dispatcher';
import type { Endpoint, Store, Transaction } from '../store/store';
import type { Session, SessionKey } from './types';

export type SessionRuntime = {
  sessionId: number;
  loadedEpoch: string | null;
  loading: Promise<ThreadReference> | null;
};

export class SessionManager {
  private sessions: Map<SessionKey, Session>;
  constructor(private readonly store: Store) {
    this.sessions = new Map<SessionKey, Session>();
  }

  createSession(session: Session): void {
    this.sessions.set(session.key, session);
  }

  listSessions(): Session[] {
    return [...this.sessions.values()];
  }

  selectSession(sessionKey: SessionKey): Session {
    throw new Error('SessionManager.selectSession is not implemented');
  }

  getSession(sessionKey: SessionKey): Session | undefined {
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
