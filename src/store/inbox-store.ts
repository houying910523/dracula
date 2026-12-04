import type { DatabaseSync } from 'node:sqlite';
import type { LarkInput } from '../lark/types';

export class InboxStore {
  constructor(private readonly database: DatabaseSync) {}

  getMessage(
    seq: number,
  ): { seq: number; arrivalEventSeq: number | null; message: LarkInput } | undefined {
    const row = this.database.prepare('SELECT * FROM inbox WHERE seq = ?').get(seq);
    if (!row) {
      return undefined;
    }
    return {
      seq: Number(row.seq),
      arrivalEventSeq: row.arrival_event_seq === null ? null : Number(row.arrival_event_seq),
      message: JSON.parse(String(row.envelope_json)) as LarkInput,
    };
  }

  findMessage(messageId: string): { inputSeq: number; eventSeq?: number } | undefined {
    const row = this.database
      .prepare('SELECT seq, arrival_event_seq FROM inbox WHERE message_id = ?')
      .get(messageId);
    if (!row) {
      return undefined;
    }
    return {
      inputSeq: Number(row.seq),
      eventSeq: row.arrival_event_seq === null ? undefined : Number(row.arrival_event_seq),
    };
  }

  append(input: LarkInput, arrivalEventSeq: number | null): number {
    const result = this.database
      .prepare(
        `INSERT INTO inbox (
          message_id,
          event_id,
          arrival_event_seq,
          sender_open_id,
          chat_id,
          chat_type,
          root_message_id,
          parent_message_id,
          envelope_json,
          text,
          state,
          received_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        input.messageId,
        input.eventId ?? null,
        arrivalEventSeq,
        input.senderOpenId,
        input.chatId,
        input.chatType,
        input.rootMessageId ?? null,
        input.parentMessageId ?? null,
        JSON.stringify(input),
        input.text,
        input.receivedAt,
      );
    return Number(result.lastInsertRowid);
  }

  setArrivalEventSeq(messageId: string, eventSeq: number): void {
    this.database
      .prepare('UPDATE inbox SET arrival_event_seq = ? WHERE message_id = ?')
      .run(eventSeq, messageId);
  }
}
