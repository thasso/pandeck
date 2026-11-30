-- The new-session Schedule target (docs/schedules.md, A new session), added as
-- columns beside `target_session_id` (the open union of 0107). Existing rows
-- keep `target_kind = 'session'` and read unchanged.
--
-- A `newSession` target stores its persona (`target_agent_type`), optional
-- agent definition (`target_agent`), Project, optional Task, and its explicit
-- runtime overrides as JSON (`target_runtime_json`: provider, modelId,
-- thinkingLevel, credentialProfileId, each only when set). The enterprise
-- requirement is sealed: writes only ever OR it in.
ALTER TABLE schedules ADD COLUMN target_agent_type TEXT;
ALTER TABLE schedules ADD COLUMN target_agent TEXT;
ALTER TABLE schedules ADD COLUMN target_project_id TEXT;
ALTER TABLE schedules ADD COLUMN target_task_id TEXT;
ALTER TABLE schedules ADD COLUMN target_runtime_json TEXT;
ALTER TABLE schedules ADD COLUMN requires_enterprise INTEGER NOT NULL DEFAULT 0
  CHECK (requires_enterprise IN (0, 1));

-- Claiming freezes the same target columns and the requirement into the
-- occurrence. `previous_session_id` is the session the newest earlier
-- `started` occurrence of the Schedule started, frozen at claim. The started
-- session itself is the existing `session_id`; there is no start record.
ALTER TABLE schedule_occurrences ADD COLUMN target_agent_type TEXT;
ALTER TABLE schedule_occurrences ADD COLUMN target_agent TEXT;
ALTER TABLE schedule_occurrences ADD COLUMN target_project_id TEXT;
ALTER TABLE schedule_occurrences ADD COLUMN target_task_id TEXT;
ALTER TABLE schedule_occurrences ADD COLUMN target_runtime_json TEXT;
ALTER TABLE schedule_occurrences ADD COLUMN requires_enterprise INTEGER NOT NULL
  DEFAULT 0 CHECK (requires_enterprise IN (0, 1));
ALTER TABLE schedule_occurrences ADD COLUMN previous_session_id TEXT;

-- A new-session occurrence is owed to the session it started (`session_id`),
-- not to a `target_session_id`; the scheduled prompts lane looks it up there.
CREATE INDEX schedule_occurrences_session_state
  ON schedule_occurrences (session_id, state);
