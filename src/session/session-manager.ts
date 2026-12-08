import type { Store } from '../store/store';
import type { Session, SessionKey } from './types';
import { pino } from 'pino';

export class SessionManager {
  private readonly logger: pino.Logger = pino({ name: 'session-manager', level: 'info' });
  private readonly sessionsById = new Map<number, Session>();
  private readonly sessionsByKey = new Map<string, Session>();
  private readonly currentByChat = new Map<string, number>();

  constructor(private readonly store: Store) {}

  createSession(session: Omit<Session, 'id'>): Session {
    const key = sessionKey(session);
    const existing = this.sessionsByKey.get(key);
    if (existing) {
      return existing;
    }

    const created = this.store.persistSession(session);
    this.addSession(created);
    if (created.kind === 'chat') {
      this.currentByChat.set(key, created.id);
    }
    return created;
  }

  listSessions(openId: string, chatId: string): Session[] {
    const sessions = [...this.sessionsById.values()];
    if (!sessionKey) {
      return sessions;
    }
    // this.store.listChatSessions(sessionKey.openId, sessionKey.chatId)
    return sessions.filter((session) => session.openId === openId && session.chatId === chatId);
  }

  getSession(sessionId: number): Session | undefined {
    const session = this.sessionsById.get(sessionId);
    if (session !== undefined) {
      return session;
    }
    return this.store.getSessionById(sessionId);
  }

  selectSession(sessionId: number): Session | undefined {
    const session = this.getSession(sessionId);
    if (!session) {
      return undefined;
    }
    this.currentByChat.set(sessionKey(session), sessionId);
    return session;
  }
  getGroupCurrentSession(chatId: string, rootMessageId: string): Session | undefined {
    const key = sessionKey({
      kind: 'group',
      chatId,
      messageId: rootMessageId,
    });
    let session = this.sessionsByKey.get(key);
    if (session) {
      return session;
    }
    session = this.store.getLatestSession('group', key);
    if (session) {
      this.addSession(session);
    }
    return session;
  }

  getChatCurrentSession(openId: string, chatId: string): Session | undefined {
    const key = sessionKey({
      kind: 'chat',
      openId,
      chatId,
    });
    const sessionId = this.currentByChat.get(key);
    if (sessionId !== undefined) {
      return this.sessionsById.get(sessionId);
    }

    const session = this.store.getLatestSession('chat', key);
    if (session) {
      this.addSession(session);
      this.currentByChat.set(key, session.id);
    }
    return session;
  }

  private addSession(session: Session): void {
    this.sessionsById.set(session.id, session);
    this.sessionsByKey.set(sessionKey(session), session);
  }
}

export function sessionKey(session: SessionKey): string {
  if (session.kind === 'chat') {
    return session.chatId + ':' + session.openId;
  } else if (session.kind === 'group') {
    return session.chatId + ':' + session.messageId;
  } else {
    throw new Error('unsupported Session.kind');
  }
}
