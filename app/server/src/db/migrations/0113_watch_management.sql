-- Watch management (docs/watches.md). Watches become a state-sync domain:
-- `revision` is now stamped from the `watch_revision` sequence, which starts
-- above every existing revision. A removed Watch stays as a tombstone with its
-- definition and progress emptied until it is purged. `version` counts user
-- edits of the definition, which an edit must name.
ALTER TABLE session_watches ADD COLUMN deleted_at_ms INTEGER;
ALTER TABLE session_watches ADD COLUMN version INTEGER NOT NULL DEFAULT 0;

INSERT INTO sequences (entity_type, next_id)
  SELECT 'watch_revision', COALESCE(MAX(revision), 0) FROM session_watches
  WHERE true
  ON CONFLICT(entity_type) DO UPDATE SET next_id = MAX(next_id, excluded.next_id);

-- The newest match batches per Watch and the outcome each reached. Locators
-- only: no comment bodies or author names.
CREATE TABLE session_watch_history (
  watch_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  matched_at_ms INTEGER NOT NULL,
  entry_json TEXT NOT NULL,
  PRIMARY KEY (watch_id, batch_id)
);

CREATE INDEX session_watch_history_order
  ON session_watch_history(watch_id, matched_at_ms);
