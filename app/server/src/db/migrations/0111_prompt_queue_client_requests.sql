-- The idempotency keys of HTTP prompt-queue requests
-- (`POST /api/sessions/<id>/queued-prompts`). A client retries a request whose
-- answer it never saw under the same `client_request_id`; the key maps it to
-- the row the first request queued, so the retry queues nothing.
--
-- The key outlives its queued row, which is deleted once sent: a retry after
-- delivery must still be recognised. Rows are kept for a bounded window and
-- pruned on insert by `promptQueueStore`.

CREATE TABLE prompt_queue_client_requests (
  client_request_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  queued_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX prompt_queue_client_requests_age_idx
  ON prompt_queue_client_requests(created_at_ms);
