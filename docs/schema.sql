-- Dracula v1 design artifact: SQLite 3.53 / node:sqlite.
-- Run once on an empty database; subsequent changes require a versioned migration.
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA busy_timeout = 3000;

BEGIN IMMEDIATE;

CREATE TABLE endpoints (
  id INTEGER PRIMARY KEY,
  tenant_key TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('p2p', 'topic')),
  root_message_id TEXT NOT NULL DEFAULT '',
  lark_thread_id TEXT,
  current_session_id INTEGER,
  created_at INTEGER NOT NULL,
  CHECK ((kind = 'p2p' AND root_message_id = '') OR
         (kind = 'topic' AND root_message_id <> '')),
  UNIQUE (tenant_key, chat_id, root_message_id),
  FOREIGN KEY (current_session_id, id) REFERENCES sessions(id, endpoint_id)
) STRICT;

CREATE UNIQUE INDEX endpoints_thread ON endpoints(tenant_key, chat_id, lark_thread_id)
  WHERE lark_thread_id IS NOT NULL;

CREATE TABLE sessions (
  id INTEGER PRIMARY KEY,
  endpoint_id INTEGER NOT NULL REFERENCES endpoints(id),
  codex_thread_id TEXT UNIQUE,
  project_name TEXT NOT NULL,
  cwd TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ready', 'unavailable')),
  created_at INTEGER NOT NULL,
  UNIQUE (id, endpoint_id),
  UNIQUE (id, cwd)
) STRICT;

CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id),
  cwd TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'queued', 'starting', 'running', 'stopping', 'uncertain',
    'interrupted', 'completed', 'failed', 'stopped'
  )),
  queue_seq INTEGER NOT NULL,
  codex_turn_id TEXT,
  start_operation_id TEXT REFERENCES operations(id),
  stop_requested INTEGER NOT NULL DEFAULT 0 CHECK (stop_requested IN (0, 1)),
  resume_from_state TEXT,
  view_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(view_json)),
  final_text TEXT,
  error_text TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (session_id, cwd) REFERENCES sessions(id, cwd)
) STRICT;

CREATE UNIQUE INDEX runs_one_open_per_session ON runs(session_id)
  WHERE state IN ('queued', 'starting', 'running', 'stopping', 'uncertain', 'interrupted');
CREATE UNIQUE INDEX runs_one_owner_per_cwd ON runs(cwd)
  WHERE state IN ('starting', 'running', 'stopping', 'uncertain');
CREATE INDEX runs_queue ON runs(cwd, queue_seq, id) WHERE state = 'queued';

-- Only control events, never per-token output. Applied payloads may be cleared.
CREATE TABLE domain_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  process_epoch TEXT NOT NULL,
  server_epoch TEXT,
  kind TEXT NOT NULL,
  source_key TEXT UNIQUE,
  payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
  state TEXT NOT NULL CHECK (state IN ('pending', 'applied', 'recovery_required', 'failed')),
  error_text TEXT,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX domain_events_pending ON domain_events(seq) WHERE state = 'pending';

CREATE TABLE inbox (
  seq INTEGER PRIMARY KEY,
  tenant_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  event_id TEXT,
  arrival_event_seq INTEGER NOT NULL UNIQUE REFERENCES domain_events(seq),
  sender_open_id TEXT NOT NULL,
  endpoint_id INTEGER REFERENCES endpoints(id),
  session_id INTEGER REFERENCES sessions(id),
  run_id INTEGER REFERENCES runs(id),
  envelope_json TEXT NOT NULL CHECK (json_valid(envelope_json)),
  text TEXT NOT NULL,
  input_role TEXT CHECK (input_role IN ('initial', 'supplement', 'command')),
  bound_at INTEGER,
  state TEXT NOT NULL CHECK (state IN ('pending', 'handled', 'rejected', 'recovery_required')),
  received_at INTEGER NOT NULL,
  UNIQUE (tenant_key, message_id)
) STRICT;

CREATE INDEX inbox_pending ON inbox(seq) WHERE state = 'pending';
CREATE INDEX inbox_run ON inbox(run_id, seq);

CREATE TRIGGER inbox_binding_immutable
BEFORE UPDATE OF endpoint_id, session_id, run_id, input_role, bound_at ON inbox
WHEN OLD.bound_at IS NOT NULL AND (
  NEW.endpoint_id IS NOT OLD.endpoint_id OR
  NEW.session_id IS NOT OLD.session_id OR
  NEW.run_id IS NOT OLD.run_id OR
  NEW.input_role IS NOT OLD.input_role OR
  NEW.bound_at IS NOT OLD.bound_at
)
BEGIN
  SELECT RAISE(ABORT, 'inbox binding is immutable');
END;

CREATE TABLE operations (
  id TEXT PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  source_message_seq INTEGER REFERENCES inbox(seq),
  method TEXT NOT NULL CHECK (method IN ('turn/start', 'turn/steer', 'turn/interrupt')),
  server_epoch TEXT NOT NULL,
  rpc_id TEXT NOT NULL,
  params_json TEXT NOT NULL CHECK (json_valid(params_json)),
  baseline_turn_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(baseline_turn_ids_json)),
  bound_turn_id TEXT,
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  state TEXT NOT NULL CHECK (state IN ('prepared', 'sending', 'accepted', 'rejected', 'uncertain', 'cancelled')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (server_epoch, rpc_id)
) STRICT;

-- One start/resume request may contain several original messages.
CREATE TABLE operation_inputs (
  operation_id TEXT NOT NULL REFERENCES operations(id),
  inbox_seq INTEGER NOT NULL REFERENCES inbox(seq),
  ordinal INTEGER NOT NULL,
  PRIMARY KEY (operation_id, inbox_seq),
  UNIQUE (operation_id, ordinal)
) STRICT;

CREATE INDEX operation_inputs_message ON operation_inputs(inbox_seq, operation_id);

CREATE TRIGGER operation_inputs_same_run
BEFORE INSERT ON operation_inputs
WHEN NOT EXISTS (
  SELECT 1 FROM operations o JOIN inbox i ON i.run_id = o.run_id
  WHERE o.id = NEW.operation_id AND i.seq = NEW.inbox_seq
    AND i.bound_at IS NOT NULL AND i.input_role IN ('initial', 'supplement')
)
BEGIN
  SELECT RAISE(ABORT, 'operation input must be bound to the same run');
END;

CREATE TABLE requests (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  server_epoch TEXT NOT NULL,
  rpc_id_json TEXT NOT NULL CHECK (json_valid(rpc_id_json)),
  method TEXT NOT NULL,
  blocking INTEGER NOT NULL CHECK (blocking IN (0, 1)),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  response_json TEXT CHECK (response_json IS NULL OR json_valid(response_json)),
  state TEXT NOT NULL CHECK (state IN ('pending', 'responding', 'sent', 'resolved', 'expired', 'uncertain')),
  actor_open_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (server_epoch, rpc_id_json)
) STRICT;

CREATE INDEX requests_run ON requests(run_id, state);

CREATE TABLE request_answers (
  request_id INTEGER NOT NULL REFERENCES requests(id),
  question_id TEXT NOT NULL,
  sender_open_id TEXT NOT NULL,
  answer_json TEXT NOT NULL CHECK (json_valid(answer_json)),
  source_message_seq INTEGER NOT NULL UNIQUE REFERENCES inbox(seq),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (request_id, question_id)
) STRICT;

CREATE TABLE deliveries (
  id INTEGER PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  endpoint_id INTEGER NOT NULL REFERENCES endpoints(id),
  session_id INTEGER REFERENCES sessions(id),
  run_id INTEGER REFERENCES runs(id),
  kind TEXT NOT NULL CHECK (kind IN ('main', 'result_part', 'command_reply')),
  anchor_message_id TEXT,
  message_id TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  send_uuid TEXT NOT NULL UNIQUE,
  desired_snapshot_json TEXT NOT NULL CHECK (json_valid(desired_snapshot_json)),
  rendered_json TEXT CHECK (rendered_json IS NULL OR json_valid(rendered_json)),
  rendered_revision INTEGER,
  render_state TEXT NOT NULL DEFAULT 'pending' CHECK (render_state IN ('pending', 'ready', 'failed')),
  render_error TEXT,
  sending_json TEXT CHECK (sending_json IS NULL OR json_valid(sending_json)),
  desired_revision INTEGER NOT NULL DEFAULT 1,
  sending_revision INTEGER,
  sent_revision INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'sent', 'uncertain', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX deliveries_render_due ON deliveries(next_attempt_at, id)
  WHERE render_state = 'pending';
CREATE INDEX deliveries_due ON deliveries(next_attempt_at, id)
  WHERE state = 'uncertain' OR (state = 'pending' AND render_state = 'ready');

PRAGMA user_version = 1;
COMMIT;
