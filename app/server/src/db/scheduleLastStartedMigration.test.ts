/**
 * Migration regression for 0110: the previous-session locator is backfilled
 * from the newest retained `started` occurrence of each Schedule, and left
 * empty where history holds none.
 *   pnpm --filter @assistant/server exec vitest run src/db/scheduleLastStartedMigration.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "migrations",
);
const MIGRATION = "0110_schedule_last_started.sql";

function apply(db: DatabaseSync, names: string[]): void {
  for (const name of names) {
    const sql = readFileSync(join(MIGRATIONS_DIR, name), "utf8");
    const foreignKeysOff = sql.includes(
      "-- assistant:migration:foreign_keys_off",
    );
    if (foreignKeysOff) db.exec("PRAGMA foreign_keys = OFF");
    db.exec("BEGIN IMMEDIATE");
    db.exec(sql);
    db.exec("COMMIT");
    if (foreignKeysOff) {
      db.exec("PRAGMA legacy_alter_table = OFF");
      db.exec("PRAGMA foreign_keys = ON");
    }
  }
}

function schedule(db: DatabaseSync, id: string, kind: string): void {
  db.prepare(
    `INSERT INTO schedules (
       id, name, prompt, enabled, timing_json, target_kind, target_session_id,
       target_agent_type, target_project_id, target_runtime_json,
       created_by_json, controlled_by_json, cardless, next_due_at_ms, revision,
       created_at_ms, updated_at_ms
     ) VALUES (?, 'Roadmap', 'Update the roadmap', 1,
       '{"kind":"daily","time":"09:00","timeZone":"UTC"}', ?, ?, ?, ?, ?,
       '{"kind":"user"}', '{"kind":"user"}', 0, 900, 1, 100, 100)`,
  ).run(
    id,
    kind,
    kind === "session" ? "s-target" : null,
    kind === "session" ? null : "assistant",
    kind === "session" ? null : "pandeck",
    kind === "session" ? null : "{}",
  );
}

function occurrence(
  db: DatabaseSync,
  id: string,
  scheduleId: string,
  dueAtMs: number,
  state: string,
  sessionId: string | null,
): void {
  db.prepare(
    `INSERT INTO schedule_occurrences (
       id, schedule_id, due_at_ms, claimed_at_ms, state, prompt, name,
       time_zone, target_kind, session_id, ended_at_ms
     ) VALUES (?, ?, ?, ?, ?, 'Update the roadmap', 'Roadmap', 'UTC',
       'newSession', ?, ?)`,
  ).run(id, scheduleId, dueAtMs, dueAtMs, state, sessionId, dueAtMs + 1);
}

test("0110 backfills the previous-session locator from the newest retained started occurrence", () => {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d+_.+\.sql$/.test(name))
    .sort();
  const at = files.indexOf(MIGRATION);
  assert.ok(at > 0, "the migration exists");
  const db = new DatabaseSync(":memory:");
  apply(db, files.slice(0, at));
  schedule(db, "sch_started", "newSession");
  occurrence(db, "occ_1", "sch_started", 100, "started", "s-1");
  occurrence(db, "occ_2", "sch_started", 200, "started", "s-2");
  // Newer, but not started: an interrupted start keeps its session.
  occurrence(db, "occ_3", "sch_started", 300, "failed", "s-3");
  occurrence(db, "occ_4", "sch_started", 400, "missed", null);
  schedule(db, "sch_none", "newSession");
  occurrence(db, "occ_5", "sch_none", 100, "failed", "s-5");
  schedule(db, "sch_session", "session");
  apply(db, files.slice(at, at + 1));

  const read = (id: string) =>
    db
      .prepare(
        "SELECT last_started_session_id, last_started_due_at_ms FROM schedules WHERE id = ?",
      )
      .get(id) as Record<string, unknown>;
  assert.deepEqual(
    { ...read("sch_started") },
    { last_started_session_id: "s-2", last_started_due_at_ms: 200 },
  );
  assert.deepEqual(
    { ...read("sch_none") },
    { last_started_session_id: null, last_started_due_at_ms: null },
  );
  assert.deepEqual(
    { ...read("sch_session") },
    { last_started_session_id: null, last_started_due_at_ms: null },
  );
});
