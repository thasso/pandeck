CREATE TABLE slack_watch_quota (
    authority_key TEXT PRIMARY KEY NOT NULL,
    cooldown_until_ms INTEGER NOT NULL,
    paced_until_ms INTEGER NOT NULL,
    poll_after_ms INTEGER NOT NULL DEFAULT 0,
    delivery_after_ms INTEGER NOT NULL DEFAULT 0
) STRICT;
