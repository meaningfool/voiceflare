-- The Lab database's tables and indexes. A later schema change is a new migration.

CREATE TABLE lab_runs (
  run_id TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('ended', 'failed')),
  prompt_provenance_json TEXT,
  transcript_json TEXT NOT NULL DEFAULT '{"turns":[]}',
  end_reason TEXT CHECK (
    end_reason IS NULL
    OR end_reason IN (
      'participant_stopped',
      'timebox_reached',
      'agent_requested_end',
      'participant_disconnected',
      'runtime_failed'
    )
  ),
  transcript_revision INTEGER,
  transcript_digest TEXT,
  transcript_turn_count INTEGER,
  execution_model TEXT,
  max_output_tokens TEXT,
  startup_expires_at INTEGER,
  startup_status TEXT NOT NULL DEFAULT 'pending' CHECK (startup_status IN ('pending', 'succeeded', 'failed')),
  startup_decided_at INTEGER,
  startup_reason TEXT,
  runtime_dispatch_intent_at INTEGER,
  startup_stop_required INTEGER NOT NULL DEFAULT 0,
  startup_stop_acknowledged_at INTEGER,
  startup_stop_retry_at INTEGER,
  startup_stop_attempt_count INTEGER NOT NULL DEFAULT 0,
  terminal_result_json TEXT,
  start_request_json TEXT
);

CREATE TABLE lab_prompts (
  id TEXT PRIMARY KEY,
  file_name TEXT NOT NULL UNIQUE,
  content TEXT NOT NULL
);

CREATE INDEX idx_lab_runs_started_at ON lab_runs (started_at DESC);

CREATE INDEX lab_startup_recovery ON lab_runs(startup_status, startup_expires_at, startup_stop_retry_at);
