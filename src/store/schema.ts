export const storeSchemaSql = `
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA busy_timeout = 3000;

CREATE TABLE IF NOT EXISTS control_events (
  -- Global FIFO sequence for every state-changing control event.
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Local process epoch that accepted this event.
  process_epoch TEXT NOT NULL,
  -- Codex app-server epoch when the event came from Codex, otherwise NULL.
  server_epoch TEXT,
  -- Typed event name, for example input.received or codex.notification.
  kind TEXT NOT NULL,
  -- Optional idempotency key for events that must only be accepted once.
  source_key TEXT UNIQUE,
  -- JSON payload needed by the handler; applied large payloads may be cleared later.
  payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
  -- Processing state of this control event.
  state TEXT NOT NULL CHECK (state IN ('pending', 'applied', 'recovery_required', 'failed')),
  -- Last handler or recovery error, if state is failed or recovery_required.
  error_text TEXT,
  -- UTC epoch milliseconds when the event was accepted.
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS control_events_pending
  ON control_events(seq)
  WHERE state = 'pending';

CREATE TABLE IF NOT EXISTS inbox (
  -- Local input-message sequence, separate from the global control event sequence.
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Lark message id; unique for accepted input in this deployment.
  message_id TEXT NOT NULL,
  -- Lark event id when available; useful for audit but not the primary dedupe key.
  event_id TEXT,
  -- control_events.seq for the input.received event that admitted this message.
  arrival_event_seq INTEGER UNIQUE REFERENCES control_events(seq),
  -- Sender open_id from the normalized incoming message.
  sender_open_id TEXT NOT NULL,
  -- Lark chat id where the message was received.
  chat_id TEXT NOT NULL,
  -- Lark chat type before full business routing.
  chat_type TEXT NOT NULL CHECK (chat_type IN ('p2p', 'group', 'card_action')),
  -- Root message id for topic sessions, otherwise NULL.
  root_message_id TEXT,
  -- Parent metadata is kept for later topic root resolution.
  parent_message_id TEXT,
  -- Original normalized input envelope as JSON for recovery and debugging.
  envelope_json TEXT NOT NULL CHECK (json_valid(envelope_json)),
  -- Plain text submitted by the user.
  text TEXT NOT NULL,
  -- Processing state of this external input.
  state TEXT NOT NULL CHECK (state IN ('pending', 'handled', 'rejected', 'recovery_required')),
  -- UTC epoch milliseconds when this input was received.
  received_at INTEGER NOT NULL,
  UNIQUE (message_id)
) STRICT;

CREATE INDEX IF NOT EXISTS inbox_pending
  ON inbox(seq)
  WHERE state = 'pending';

CREATE INDEX IF NOT EXISTS inbox_arrival_event
  ON inbox(arrival_event_seq);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  open_id TEXT,
  message_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('chat', 'group')),
  reply_target TEXT NOT NULL CHECK (json_valid(reply_target)),
  codex_thread_id TEXT,
  project_name TEXT NOT NULL,
  cwd TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS sessions_chat
  ON sessions(chat_id, open_id) WHERE kind = 'chat';

CREATE UNIQUE INDEX IF NOT EXISTS sessions_chat_message
  ON sessions(chat_id, open_id, message_id) WHERE kind = 'chat';

CREATE UNIQUE INDEX IF NOT EXISTS sessions_group_root
  ON sessions(chat_id, message_id) WHERE kind = 'group';

CREATE TABLE IF NOT EXISTS task_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES sessions(id),
  workspace_path TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'stopping', 'completed', 'failed', 'stopped')),
  queue_seq INTEGER NOT NULL,
  thread_id TEXT,
  turn_id TEXT,
  result TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS task_runs_session_open
  ON task_runs(session_id)
  WHERE state IN ('queued', 'running', 'stopping');

DROP INDEX IF EXISTS task_runs_workspace_owner;

CREATE TABLE IF NOT EXISTS task_inputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES task_runs(id),
  message_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  text TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('initial', 'supplement')),
  received_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (message_id)
) STRICT;

CREATE TABLE IF NOT EXISTS task_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES task_runs(id),
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('approval', 'answer')),
  state TEXT NOT NULL CHECK (state IN ('pending', 'responding', 'resolved', 'expired', 'failed')),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  responder_id TEXT,
  answer TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (request_id)
) STRICT;

PRAGMA user_version = 2;
`;
