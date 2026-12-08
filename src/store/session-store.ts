import type { DatabaseSync } from 'node:sqlite';
import type { Session } from '../session/types';

export class SessionStore {
  constructor(private readonly database: DatabaseSync) {}

  persist(session: Omit<Session, 'id'> & { id?: number }): Session {
    this.insertSession(session);
    const persisted =
      session.kind === 'chat'
        ? this.findChatSession(session.chatId, session.openId ?? '', session.messageId ?? '')
        : this.findGroupSession(session.chatId, session.messageId ?? '');
    if (!persisted) {
      throw new Error('Persisted session not found');
    }
    return persisted;
  }

  list(kind: Session['kind'], openId: string, chatId: string): Session[] {
    return this.database
      .prepare('SELECT * FROM sessions where kind = ? and open_id = ? and chat_id = ? ORDER BY id')
      .all(kind, openId, chatId)
      .map((row) => rowToSession(row));
  }

  getSessionById(sessionId: number): Session | undefined {
    const row = this.database.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    return row ? rowToSession(row) : undefined;
  }

  getLatestChatSession(openId: string, chatId: string): Session | undefined {
    const row = this.database
      .prepare(
        `SELECT * FROM sessions
         WHERE kind = 'chat' AND open_id = ? AND chat_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      )
      .get(openId, chatId);
    return row ? rowToSession(row) : undefined;
  }

  getLatestGroupSession(chatId: string, messageId: string): Session | undefined {
    const row = this.database
      .prepare(
        `SELECT * FROM sessions
         WHERE kind = 'group' AND chat_id = ? AND message_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      )
      .get(chatId, messageId);
    return row ? rowToSession(row) : undefined;
  }

  private insertSession(session: Omit<Session, 'id'> & { id?: number }): void {
    const values = [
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
    ];

    if (session.kind === 'chat') {
      this.database
        .prepare(
          `INSERT INTO sessions (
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
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(chat_id, open_id, message_id) WHERE kind = 'chat' DO NOTHING`,
        )
        .run(...values);
      return;
    }

    this.database
      .prepare(
        `INSERT INTO sessions (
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
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_id, message_id) WHERE kind = 'group' DO NOTHING`,
      )
      .run(...values);
  }

  private findChatSession(chatId: string, openId: string, messageId: string): Session | undefined {
    const row = this.database
      .prepare(
        'SELECT * FROM sessions WHERE kind = ? AND chat_id = ? AND open_id = ? AND message_id = ?',
      )
      .get('chat', chatId, openId, messageId);
    return row ? rowToSession(row) : undefined;
  }

  private findGroupSession(chatId: string, messageId: string): Session | undefined {
    const row = this.database
      .prepare('SELECT * FROM sessions WHERE kind = ? AND chat_id = ? AND message_id = ?')
      .get('group', chatId, messageId);
    return row ? rowToSession(row) : undefined;
  }
}

function rowToSession(row: Record<string, unknown>): Session {
  return {
    id: Number(row.id),
    name: String(row.name),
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
