import { randomUUID } from "node:crypto";
import type { SessionWatch } from "@assistant/shared/watches";
import { getDb, inDbTransaction } from "./index.ts";

export const WATCH_INTERVAL_MS = 3 * 60_000;

export interface WatchCursor {
  createdAtMs: number;
  // Missing only for a wall-clock starting point; excludes that millisecond.
  commentId?: string;
}

type Definition = Pick<
  SessionWatch,
  "name" | "source" | "reaction" | "frequency" | "expiresAtMs"
> & { authority: { mode: "local" | "gateway"; accountId: string } };

type Progress = Pick<
  SessionWatch,
  "lastCheckedAtMs" | "checkError" | "lastMatch" | "delivery"
> & {
  cursor: WatchCursor;
  failures?: number;
  deliveryRetryAtMs?: number;
  /** Keep this timed-out backlog separate until it completes a check. */
  scanIndependently?: true;
};

export interface WatchRecord {
  id: string;
  sessionId: string;
  state: SessionWatch["state"];
  revision: number;
  generation: number;
  nextCheckAtMs: number;
  definition: Definition;
  progress: Progress;
}

interface Row {
  id: string;
  session_id: string;
  state: WatchRecord["state"];
  revision: number;
  generation: number;
  next_check_at_ms: number;
  definition_json: string;
  progress_json: string;
}

const MAX_WATCHES = 200;
const MAX_PER_SESSION = 20;

export class WatchCapacityError extends Error {}

function record(row: Row): WatchRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    state: row.state,
    revision: row.revision,
    generation: row.generation,
    nextCheckAtMs: row.next_check_at_ms,
    definition: JSON.parse(row.definition_json) as Definition,
    progress: JSON.parse(row.progress_json) as Progress,
  };
}

function get(id: string): WatchRecord | undefined {
  const row = getDb()
    .prepare("SELECT * FROM session_watches WHERE id = ?")
    .get(id) as Row | undefined;
  return row && record(row);
}

function forSession(sessionId: string): WatchRecord[] {
  const rows = getDb()
    .prepare(
      "SELECT * FROM session_watches WHERE session_id = ? ORDER BY rowid",
    )
    .all(sessionId) as unknown as Row[];
  return rows.map(record);
}

function all(): WatchRecord[] {
  return (
    getDb()
      .prepare("SELECT * FROM session_watches ORDER BY rowid")
      .all() as unknown as Row[]
  ).map(record);
}

function due(now: number): WatchRecord[] {
  return (
    getDb()
      .prepare(
        "SELECT * FROM session_watches WHERE state = 'active' AND next_check_at_ms <= ? ORDER BY next_check_at_ms, rowid",
      )
      .all(now) as unknown as Row[]
  )
    .map(record)
    .filter((row) => !hasPending(row));
}

function create(
  sessionId: string,
  definition: Definition,
  cursor: WatchCursor,
  now: number,
): string {
  return inDbTransaction(() => {
    const db = getDb();
    const { total, own } = db
      .prepare(
        "SELECT count(*) AS total, count(CASE WHEN session_id = ? THEN 1 END) AS own FROM session_watches",
      )
      .get(sessionId) as { total: number; own: number };
    if (total >= MAX_WATCHES || own >= MAX_PER_SESSION)
      throw new WatchCapacityError(
        "Watch limit reached. Remove an existing Watch first.",
      );
    const id = randomUUID();
    db.prepare(
      "INSERT INTO session_watches(id, session_id, state, next_check_at_ms, definition_json, progress_json) VALUES (?, ?, 'active', ?, ?, ?)",
    ).run(
      id,
      sessionId,
      now,
      JSON.stringify(definition),
      JSON.stringify({ cursor }),
    );
    return id;
  });
}

/** A compare-and-swap fences a check that crossed pause/resume, expiry or deletion. */
function save(before: WatchRecord, after: WatchRecord): boolean {
  return (
    getDb()
      .prepare(
        "UPDATE session_watches SET state = ?, revision = revision + 1, generation = ?, next_check_at_ms = ?, progress_json = ? WHERE id = ? AND revision = ?",
      )
      .run(
        after.state,
        after.generation,
        after.nextCheckAtMs,
        JSON.stringify(after.progress),
        before.id,
        before.revision,
      ).changes === 1
  );
}

function remove(id: string, sessionId: string): boolean {
  return (
    getDb()
      .prepare("DELETE FROM session_watches WHERE id = ? AND session_id = ?")
      .run(id, sessionId).changes === 1
  );
}

function removeForSession(sessionId: string): void {
  getDb()
    .prepare("DELETE FROM session_watches WHERE session_id = ?")
    .run(sessionId);
}

export function watchExpired(row: WatchRecord, now: number): boolean {
  return (
    row.definition.expiresAtMs !== undefined &&
    row.definition.expiresAtMs <= now
  );
}

export function hasPending(row: WatchRecord): boolean {
  return (
    row.progress.delivery?.state === "pending" ||
    row.progress.delivery?.state === "delivering"
  );
}

function summaries(sessionId: string): SessionWatch[] {
  return forSession(sessionId).map(({ id, state, definition, progress }) => ({
    id,
    state,
    name: definition.name,
    source: definition.source,
    reaction: definition.reaction,
    frequency: definition.frequency,
    ...(definition.expiresAtMs === undefined
      ? {}
      : { expiresAtMs: definition.expiresAtMs }),
    ...(progress.lastCheckedAtMs === undefined
      ? {}
      : { lastCheckedAtMs: progress.lastCheckedAtMs }),
    ...(progress.checkError ? { checkError: progress.checkError } : {}),
    ...(progress.lastMatch ? { lastMatch: progress.lastMatch } : {}),
    ...(progress.delivery ? { delivery: progress.delivery } : {}),
  }));
}

export const watchStore = {
  get,
  all,
  due,
  forSession,
  create,
  save,
  remove,
  removeForSession,
  summaries,
};
