import type { DatabaseSync } from 'node:sqlite';
import { EventType, type XEvent } from '../event/types';

export class ControlEventsStore {
  constructor(
    private readonly database: DatabaseSync,
    private readonly processEpoch: string,
  ) {}

  append(event: XEvent, sourceKey: string | null = null): number {
    const result = this.database
      .prepare(
        `INSERT INTO control_events (
          process_epoch,
          server_epoch,
          kind,
          source_key,
          payload_json,
          state,
          created_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        this.processEpoch,
        event.payload.serverEpoch ?? null,
        EventType[event.eventType],
        sourceKey,
        JSON.stringify(event.payload),
        Date.now(),
      );
    return Number(result.lastInsertRowid);
  }
}
