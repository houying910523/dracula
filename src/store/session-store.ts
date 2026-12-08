import type { DatabaseSync } from 'node:sqlite';
import type { Session } from '../session/types';

export class SessionStore {
  constructor(private readonly database: DatabaseSync) {}

  persist(session: Omit<Session, 'id'> & { id?: number }): Session {
    this.database
      .prepare(
        `INSERT INTO sessions (
          session_key,
          name,
          chat_id,
          open_id,
          message_id,
          kind,
          reply_target,
          codex_thread_id,
          project_name,
          cwd,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key) DO NOTHING`,
      )
      .run(
        session.key,
        session.name,
        session.chatId,
        session.openId ?? '',
        session.messageId ?? '',
        session.kind,
        JSON.stringify(session.replyTarget),
        session.codexThreadId,
        session.projectName,
        session.cwd,
        session.createdAt,
      );

    const persisted = this.findByKey(session.key);
    if (!persisted) {
      throw new Error(`Persisted session not found: ${session.key}`);
    }
    return persisted;
  }

  list(kind: Session['kind'], openId: string, chatId: string): Session[] {
    return this.database
      .prepare('SELECT * FROM sessions where kind = ? and open_id = ? and chat_id = ? ORDER BY id')
      .all(kind, openId, chatId)
      .map((row) => rowToSession(row));
  }

  getSession(sessionKey: string): Session | undefined {
    return this.findByKey(sessionKey);
  }

  getSessionById(sessionId: number): Session | undefined {
    const row = this.database.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    return row ? rowToSession(row) : undefined;
  }

  getLatestSession(kind: 'chat' | 'group', sessionKey: string): Session | undefined {
    const row = this.database
      .prepare(
        `SELECT * FROM sessions
         WHERE session_key = ? 
           AND kind = ?
         ORDER BY created_at DESC, id DESC 
         LIMIT 1`,
      )
      .get(sessionKey, kind);
    return row ? rowToSession(row) : undefined;
  }

  private findByKey(sessionKey: string): Session | undefined {
    const row = this.database
      .prepare('SELECT * FROM sessions WHERE session_key = ?')
      .get(sessionKey);
    return row ? rowToSession(row) : undefined;
  }
}

function rowToSession(row: Record<string, unknown>): Session {
  return {
    id: Number(row.id),
    name: String(row.name),
    key: String(row.session_key),
    openId: String(row.open_id),
    chatId: String(row.chat_id),
    messageId: String(row.message_id),
    kind: row.kind as Session['kind'],
    replyTarget: JSON.parse(String(row.reply_target)) as Session['replyTarget'],
    codexThreadId: nullableString(row.codex_thread_id) ?? null,
    projectName: String(row.project_name),
    cwd: String(row.cwd),
    createdAt: Number(row.created_at),
  };
}

function nullableString(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}
