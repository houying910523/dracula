import type { Store } from '../store/store';
import type { Session } from './types';
import { pino } from 'pino';

export class SessionManager {
  private readonly logger: pino.Logger = pino({ name: 'session-manager', level: 'info' });
  private readonly sessionsById = new Map<number, Session>();
  private readonly sessionsByGroup = new Map<string, Session>();

  private readonly currentByChat = new Map<string, number>();

  constructor(private readonly store: Store) {}

  createSession(session: Omit<Session, 'id'>): Session {
    const created = this.store.persistSession(session);
    this.addSession(created);
    if (created.kind === 'chat') {
      this.currentByChat.set(chatCacheKey(created), created.id);
    }
    return created;
  }

  listSessions(openId: string, chatId: string): Session[] {
    const sessions = [...this.sessionsById.values()];
    if (!sessions) {
      return sessions;
    }
    return this.store.listChatSessions(openId, chatId);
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
    this.addSession(session);
    if (session.kind === 'chat') {
      this.currentByChat.set(chatCacheKey(session), sessionId);
    }
    return session;
  }

  getGroupCurrentSession(chatId: string, rootMessageId: string): Session | undefined {
    const cached = this.sessionsByGroup.get(groupCacheKey(chatId, rootMessageId));
    if (cached) {
      return cached;
    }

    const session = this.store.getLatestGroupSession(chatId, rootMessageId);
    if (session) {
      this.addSession(session);
    }
    return session;
  }

  getChatCurrentSession(openId: string, chatId: string): Session | undefined {
    const key = chatCacheKey({ chatId, openId });
    const sessionId = this.currentByChat.get(key);
    if (sessionId !== undefined) {
      return this.sessionsById.get(sessionId);
    }

    const session = this.store.getLatestChatSession(openId, chatId);
    if (session) {
      this.addSession(session);
      this.currentByChat.set(key, session.id);
    }
    return session;
  }

  private addSession(session: Session): void {
    this.sessionsById.set(session.id, session);
    if (session.kind === 'group') {
      this.sessionsByGroup.set(groupCacheKey(session.chatId, session.messageId), session);
    }
  }
}

function chatCacheKey(session: Pick<Session, 'chatId' | 'openId'>): string {
  return `${session.chatId}:${session.openId}`;
}

function groupCacheKey(chatId: string, messageId: string): string {
  return `${chatId}:${messageId}`;
}
