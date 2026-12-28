-- assistant:migration:foreign_keys_off
-- Keep dependent foreign keys pointing at session_index, not the old table.
PRAGMA legacy_alter_table = ON;

ALTER TABLE session_engine_binding RENAME TO session_engine_binding_old;
ALTER TABLE session_index RENAME TO session_index_old;

CREATE TABLE session_index (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('user', 'internal', 'subagent')),
  purpose TEXT NOT NULL DEFAULT 'chat',
  harness TEXT NOT NULL CHECK (harness IN ('pi', 'claude-sdk', 'antigravity')),
  agent_type TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  provider TEXT,
  provider_session_id TEXT,
  model TEXT,
  thinking_level TEXT,
  credential_profile_id TEXT,
  mode TEXT NOT NULL DEFAULT 'build' CHECK (mode IN ('build', 'plan')),
  archived_at_ms INTEGER,
  settled_at_ms INTEGER,
  last_error_at_ms INTEGER,
  last_error_text TEXT,
  read_at_ms INTEGER NOT NULL DEFAULT 0,
  fork_origin_json TEXT,
  fork_auto_rename_pending INTEGER NOT NULL DEFAULT 0,
  deleted_at_ms INTEGER,
  interrupted_run_at_ms INTEGER,
  attention_revision INTEGER NOT NULL DEFAULT 0,
  attention_settled_revision INTEGER NOT NULL DEFAULT 0,
  attention_kind TEXT,
  attention_at_ms INTEGER,
  inbox_position REAL,
  requires_enterprise INTEGER NOT NULL DEFAULT 0,
  interrupted_run_json TEXT,
  peer_turn_cap INTEGER CHECK (peer_turn_cap BETWEEN 1 AND 16),
  compaction_window INTEGER,
  compaction_window_note TEXT,
  pending_runtime TEXT,
  last_error_continue_json TEXT,
  last_error_run_id TEXT
);

INSERT INTO session_index (
  id, scope, purpose, harness, agent_type, title, created_at_ms, updated_at_ms,
  message_count, provider, provider_session_id, model, thinking_level,
  credential_profile_id, mode, archived_at_ms, settled_at_ms, last_error_at_ms,
  last_error_text, read_at_ms, fork_origin_json, fork_auto_rename_pending,
  deleted_at_ms, interrupted_run_at_ms, attention_revision,
  attention_settled_revision, attention_kind, attention_at_ms, inbox_position,
  requires_enterprise, interrupted_run_json, peer_turn_cap, compaction_window,
  compaction_window_note, pending_runtime, last_error_continue_json,
  last_error_run_id
)
SELECT
  id, scope, purpose, harness, agent_type, title, created_at_ms, updated_at_ms,
  message_count, provider, provider_session_id, model, thinking_level,
  credential_profile_id, mode, archived_at_ms, settled_at_ms, last_error_at_ms,
  last_error_text, read_at_ms, fork_origin_json, fork_auto_rename_pending,
  deleted_at_ms, interrupted_run_at_ms, attention_revision,
  attention_settled_revision, attention_kind, attention_at_ms, inbox_position,
  requires_enterprise, interrupted_run_json, peer_turn_cap, compaction_window,
  compaction_window_note, pending_runtime, last_error_continue_json,
  last_error_run_id
FROM session_index_old;

CREATE TABLE session_engine_binding (
  session_id TEXT NOT NULL REFERENCES session_index(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  harness TEXT NOT NULL CHECK (harness IN ('pi', 'claude-sdk', 'antigravity')),
  credential_profile_id TEXT,
  provider TEXT,
  model TEXT,
  thinking_level TEXT,
  native_session_id TEXT,
  started_seq INTEGER NOT NULL DEFAULT 0 CHECK (started_seq >= 0),
  started_run_id TEXT,
  created_at_ms INTEGER NOT NULL,
  ended_at_ms INTEGER,
  resumed_seq INTEGER CHECK (resumed_seq IS NULL OR resumed_seq >= 1),
  usage_base TEXT,
  antigravity_account_id TEXT,
  antigravity_slot_id TEXT,
  antigravity_installation TEXT,
  PRIMARY KEY (session_id, seq),
  CHECK (
    (harness = 'antigravity'
      AND credential_profile_id IS NULL
      AND antigravity_account_id IS NOT NULL AND length(trim(antigravity_account_id)) > 0
      AND antigravity_slot_id IS NOT NULL AND length(trim(antigravity_slot_id)) > 0
      AND antigravity_installation IS NOT NULL AND length(trim(antigravity_installation)) > 0)
    OR
    (harness IN ('pi', 'claude-sdk')
      AND antigravity_account_id IS NULL
      AND antigravity_slot_id IS NULL
      AND antigravity_installation IS NULL)
  )
);

INSERT INTO session_engine_binding (
  session_id, seq, harness, credential_profile_id, provider, model,
  thinking_level, native_session_id, started_seq, started_run_id,
  created_at_ms, ended_at_ms, resumed_seq, usage_base
)
SELECT
  session_id, seq, harness, credential_profile_id, provider, model,
  thinking_level, native_session_id, started_seq, started_run_id,
  created_at_ms, ended_at_ms, resumed_seq, usage_base
FROM session_engine_binding_old;

DROP TABLE session_engine_binding_old;
DROP TABLE session_index_old;

CREATE INDEX session_index_scope_updated_idx
  ON session_index(scope, updated_at_ms DESC)
  WHERE deleted_at_ms IS NULL;

CREATE INDEX session_index_scope_unarchived_updated_idx
  ON session_index(scope, updated_at_ms DESC)
  WHERE deleted_at_ms IS NULL AND archived_at_ms IS NULL;

CREATE UNIQUE INDEX session_index_provider_session_idx
  ON session_index(provider, provider_session_id)
  WHERE provider_session_id IS NOT NULL;

CREATE INDEX session_index_credential_profile_id_idx
  ON session_index(credential_profile_id);

CREATE UNIQUE INDEX session_engine_binding_active_idx
  ON session_engine_binding(session_id)
  WHERE ended_at_ms IS NULL;

PRAGMA legacy_alter_table = OFF;
