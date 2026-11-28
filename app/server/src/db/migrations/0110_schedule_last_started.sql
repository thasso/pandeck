-- The previous-session locator of a new-session Schedule (docs/schedules.md,
-- What the agent sees), kept on the Schedule itself so that pruning terminal
-- history beyond its retained rows never loses it.
--
-- `last_started_session_id` is the session the Schedule's newest `started`
-- occurrence started, and `last_started_due_at_ms` that occurrence's due time.
-- Settling an occurrence `started` moves both, and only forward in due time.
-- A claim freezes the newer of this locator and the retained `started` rows.
ALTER TABLE schedules ADD COLUMN last_started_session_id TEXT;
ALTER TABLE schedules ADD COLUMN last_started_due_at_ms INTEGER;

-- Backfill from the retained history, the only evidence there is.
UPDATE schedules
SET last_started_session_id = (
      SELECT session_id FROM schedule_occurrences o
      WHERE o.schedule_id = schedules.id AND o.state = 'started'
        AND o.session_id IS NOT NULL
      ORDER BY o.due_at_ms DESC, o.id DESC LIMIT 1
    ),
    last_started_due_at_ms = (
      SELECT due_at_ms FROM schedule_occurrences o
      WHERE o.schedule_id = schedules.id AND o.state = 'started'
        AND o.session_id IS NOT NULL
      ORDER BY o.due_at_ms DESC, o.id DESC LIMIT 1
    );
