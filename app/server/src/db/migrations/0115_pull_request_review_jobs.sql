-- One-click review jobs (`docs/pull-requests.md`, "Start review"). One row per
-- pull request identity and head: a second Start review for the same head finds
-- this row instead of adding one. `session_id` is written the moment the
-- session's id is known (before creation for an engine that takes ours), so a
-- retry or a restart resumes that session rather than creating a second.
-- `selection_json` is the runtime Start review pinned when the job was created
-- (engine, model, effort, account, persona, agent, prompt template): every
-- retry and resume runs on it, never on the defaults as they stand later.
-- `detail_json` carries the evolving fields under `format_version`.
CREATE TABLE pull_request_review_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  repository_key TEXT NOT NULL,
  number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  state TEXT NOT NULL CHECK (
    state IN ('queued', 'preparing', 'starting', 'started', 'refused', 'failed')
  ),
  revision INTEGER NOT NULL DEFAULT 0,
  format_version INTEGER NOT NULL,
  session_id TEXT,
  session_attempted_at_ms INTEGER,
  selection_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  detail_json TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX pull_request_review_jobs_head ON pull_request_review_jobs(
  project_id, provider, repository_key, number, head_sha
);
CREATE INDEX pull_request_review_jobs_state ON pull_request_review_jobs(state);
