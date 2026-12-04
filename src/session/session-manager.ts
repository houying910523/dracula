import type { ThreadReference } from '../codex/types';
import type { Store, Transaction } from '../store/store';
import type { Session, SessionKey } from './types';
import { pino } from 'pino';

export type SessionRuntime = {
  sessionId: number;
  loadedEpoch: string | null;
  loading: Promise<ThreadReference> | null;
};

export class SessionManager {
  private readonly logger: pino.Logger = pino({ name: 'session-manager', level: 'info' });
  private nextSessionId = 1;
  private readonly sessionsById = new Map<number, Session>();
  private readonly sessionsByKey = new Map<string, Session>();
  private readonly currentByChat = new Map<string, number>();

  constructor(private readonly store: Store) {
    void this.store;
  }

  createSession(session: Omit<Session, 'id'> & { id?: number }): Session {
    const key = sessionKeyString(session.key);
    const existing = this.sessionsByKey.get(key);
    if (existing) {
      this.selectSession(existing.id);
      return existing;
    }

    const created: Session = {
      ...session,
      id: session.id ?? this.nextSessionId++,
    };
    this.nextSessionId = Math.max(this.nextSessionId, created.id + 1);
    this.sessionsById.set(created.id, created);
    this.sessionsByKey.set(key, created);
    this.selectSession(created.id);
    return created;
  }

  listSessions(sessionKey?: Pick<SessionKey, 'openId' | 'chatId'>): Session[] {
    const sessions = [...this.sessionsById.values()];
    if (!sessionKey) {
      return sessions;
    }
    return sessions.filter(
      (session) =>
        session.key.openId === sessionKey.openId && session.key.chatId === sessionKey.chatId,
    );
  }

  selectSession(sessionId: number): Session {
    const session = this.sessionsById.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    this.currentByChat.set(chatKey(session.key), session.id);
    this.logger.info(session, 'select session');
    return session;
  }

  getSession(sessionIdOrKey: number | SessionKey): Session | undefined {
    if (typeof sessionIdOrKey === 'number') {
      return this.sessionsById.get(sessionIdOrKey);
    }
    return this.sessionsByKey.get(sessionKeyString(sessionIdOrKey));
  }

  getCurrentSession(sessionKey: Pick<SessionKey, 'openId' | 'chatId'>): Session | undefined {
    const sessionId = this.currentByChat.get(chatKey(sessionKey));
    return sessionId === undefined ? undefined : this.sessionsById.get(sessionId);
  }

  // RPC 在事务外发起；thread 关联仍须通过已入序的结果提交。
  async ensureThread(_sessionId: number): Promise<ThreadReference> {
    throw new Error('SessionManager.ensureThread is not implemented');
  }

  restoreSessions(_tx: Transaction): void {
    throw new Error('SessionManager.restoreSessions is not implemented');
  }
}

function chatKey(sessionKey: Pick<SessionKey, 'openId' | 'chatId'>): string {
  return `${sessionKey.openId}\0${sessionKey.chatId}`;
}

function sessionKeyString(sessionKey: SessionKey): string {
  return `${chatKey(sessionKey)}\0${sessionKey.messageId ?? ''}`;
}
