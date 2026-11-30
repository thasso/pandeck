/**
 * Migration regression for 0109: a Schedule and an occurrence written before
 * it keep every value and read as existing-session targets, with no
 * new-session columns set and no enterprise requirement.
 *   pnpm --filter @assistant/server exec vitest run src/db/scheduleNewSessionMigration.test.ts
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
const MIGRATION = "0109_schedule_new_session.sql";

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

const NEW_COLUMNS = [
  "target_agent_type",
  "target_agent",
  "target_project_id",
  "target_task_id",
  "target_runtime_json",
];

test("Schedules and occurrences written before 0109 read unchanged as existing-session targets", () => {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d+_.+\.sql$/.test(name))
    .sort();
  const at = files.indexOf(MIGRATION);
  assert.ok(at > 0, "the migration exists");
  const db = new DatabaseSync(":memory:");
  apply(db, files.slice(0, at));
  db.prepare(
    `INSERT INTO schedules (
       id, name, prompt, enabled, timing_json, target_kind, target_session_id,
       created_by_json, controlled_by_json, cardless, next_due_at_ms, revision,
       created_at_ms, updated_at_ms
     ) VALUES ('sch_1', 'Check CI', 'Check CI for PR #1', 1,
       '{"kind":"daily","time":"09:00","timeZone":"UTC"}', 'session', 's1',
       '{"kind":"session","sessionId":"s1"}',
       '{"kind":"session","sessionId":"s1"}', 1, 200, 3, 100, 100)`,
  ).run();
  db.prepare(
    `INSERT INTO schedule_occurrences (
       id, schedule_id, due_at_ms, claimed_at_ms, state, prompt, name,
       time_zone, target_kind, target_session_id, attempted_at_ms, session_id,
       ended_at_ms
     ) VALUES ('occ_1', 'sch_1', 150, 150, 'delivered', 'Check CI for PR #1',
       'Check CI', 'UTC', 'session', 's1', 151, 's1', 152)`,
  ).run();
  apply(db, files.slice(at, at + 1));

  const schedule = {
    ...(db.prepare("SELECT * FROM schedules").get() as Record<string, unknown>),
  };
  assert.equal(schedule.target_kind, "session");
  assert.equal(schedule.target_session_id, "s1");
  assert.equal(schedule.revision, 3);
  assert.equal(schedule.next_due_at_ms, 200);
  assert.equal(schedule.requires_enterprise, 0);
  for (const column of NEW_COLUMNS)
    assert.equal(schedule[column], null, `schedules.${column}`);

  const occurrence = {
    ...(db.prepare("SELECT * FROM schedule_occurrences").get() as Record<
      string,
      unknown
    >),
  };
  assert.equal(occurrence.state, "delivered");
  assert.equal(occurrence.target_kind, "session");
  assert.equal(occurrence.target_session_id, "s1");
  assert.equal(occurrence.session_id, "s1");
  assert.equal(occurrence.attempted_at_ms, 151);
  assert.equal(occurrence.requires_enterprise, 0);
  assert.equal(occurrence.previous_session_id, null);
  for (const column of NEW_COLUMNS)
    assert.equal(occurrence[column], null, `schedule_occurrences.${column}`);

  // The sealed requirement is a flag: anything but 0 or 1 is refused.
  assert.throws(() =>
    db.exec("UPDATE schedules SET requires_enterprise = 2 WHERE id = 'sch_1'"),
  );
  assert.throws(() =>
    db.exec(
      "UPDATE schedule_occurrences SET requires_enterprise = 2 WHERE id = 'occ_1'",
    ),
  );
});
