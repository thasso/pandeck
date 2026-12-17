-- Definitions and bounded operational state (one cursor, one batch and its
-- outcome per Watch). The cursor and batch are committed in the same row.
CREATE TABLE session_watches (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'completed', 'expired')),
  revision INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 0,
  next_check_at_ms INTEGER NOT NULL,
  definition_json TEXT NOT NULL,
  progress_json TEXT NOT NULL
);

CREATE INDEX session_watches_target ON session_watches(session_id);
CREATE INDEX session_watches_due ON session_watches(state, next_check_at_ms);
