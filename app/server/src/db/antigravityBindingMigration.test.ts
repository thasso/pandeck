import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, test } from "vitest";
import { databaseBefore } from "../test/schemaBefore.ts";

const dataDir = mkdtempSync(join(tmpdir(), "agy-binding-upgrade-"));
process.env.DATA_DIR = dataDir;
const { closeDb, getDb } = await import("./index.ts");
const file = join(dataDir, "app.sqlite3");
const migration = "0117_antigravity_session_binding.sql";

const privateColumns = [
  "antigravity_account_id",
  "antigravity_slot_id",
  "antigravity_installation",
];

afterEach(() => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"])
    rmSync(file + suffix, { force: true });
});
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

function seed(db: DatabaseSync) {
  db.exec(`
    INSERT INTO session_index (
      id, scope, purpose, harness, agent_type, title, created_at_ms, updated_at_ms,
      message_count, provider, provider_session_id, model, thinking_level,
      credential_profile_id, mode, archived_at_ms, settled_at_ms, last_error_at_ms,
      last_error_text, read_at_ms, fork_origin_json, fork_auto_rename_pending,
      deleted_at_ms, interrupted_run_at_ms, attention_revision, attention_settled_revision,
      attention_kind, attention_at_ms, inbox_position, requires_enterprise,
      interrupted_run_json, peer_turn_cap, compaction_window, compaction_window_note,
      pending_runtime, last_error_continue_json, last_error_run_id
    ) VALUES (
      'claude', 'internal', 'usage', 'claude-sdk', 'developer', 'An existing row', 1, 21,
      7, 'claude', 'native-claude', 'opus', 'high', 'enterprise', 'plan', 19, 18, 17,
      'old error', 16, '{"sessionId":"pi"}', 1, 22, 15, 14, 12, 'failed', 13, 1.5, 1,
      '{"seq":9}', 3, 25000, 'low water', '{"pending":true}', '{"choice":7}', 'old-error-run'
    );
    INSERT INTO session_index (id, scope, harness, agent_type, title, created_at_ms, updated_at_ms)
      VALUES ('pi', 'user', 'pi', 'assistant', 'A sparse row', 2, 4),
             ('legacy', 'subagent', 'pi', 'assistant', 'A legacy scope', 3, 6);
    INSERT INTO session_engine_binding (
      session_id, seq, harness, credential_profile_id, provider, model, thinking_level,
      native_session_id, started_seq, started_run_id, created_at_ms, ended_at_ms,
      resumed_seq, usage_base
    ) VALUES
      ('claude', 1, 'claude-sdk', 'a', 'claude', 'opus', 'low', 'native-claude', 0, NULL, 1, 5, NULL, NULL),
      ('claude', 2, 'pi', 'b', 'openai', 'gpt', 'high', 'native-pi', 45, 'run-pi', 5, 6, NULL, NULL),
      ('claude', 3, 'claude-sdk', 'enterprise', 'claude', 'opus', 'high', 'native-claude', 67, 'run-return', 6, NULL, 1, ' { "totalTokens" : 25 } '),
      ('pi', 1, 'pi', NULL, NULL, NULL, NULL, 'pi', 0, NULL, 2, NULL, NULL, NULL);
    INSERT INTO session_links (parent_session_id, child_session_id, relation_type, label, created_at_ms, metadata_json)
      VALUES ('pi', 'claude', 'spawned', 'child', 20, '{"ownership":"owned"}');
    INSERT INTO session_usage_totals (session_id, total_tokens, updated_at_ms) VALUES ('claude', 99, 21);
    INSERT INTO session_list_revisions (session_id, revision) VALUES ('claude', 25), ('rowless', 17);
    INSERT INTO sequences (entity_type, next_id) VALUES ('session_list_revision', 26);
    INSERT INTO background_hosts (
      id, owner_session_id, backend, epoch_key, boot_epoch, provenance, state,
      empty_grace_ms, settings_generation, created_at_ms, updated_at_ms, revision
    ) VALUES ('host', 'claude', 'claude-query', 'epoch', 'boot', 'reserved', 'live', 10, 1, 1, 2, 14);
  `);
}

const tables = [
  ["session_index", "id"],
  ["session_engine_binding", "session_id, seq"],
  ["session_links", "parent_session_id, child_session_id, relation_type"],
  ["session_usage_totals", "session_id"],
  ["session_list_revisions", "session_id"],
  ["sequences", "entity_type"],
  ["background_hosts", "id"],
] as const;

function snapshot(db: DatabaseSync, upgraded = false) {
  const all = (sql: string) =>
    db
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }));
  const preservedColumn = (name: unknown) =>
    !privateColumns.includes(String(name));
  return {
    data: tables.map(([table, order]) =>
      all(`SELECT * FROM ${table} ORDER BY ${order}`).map((row) =>
        Object.fromEntries(
          Object.entries(row).filter(
            ([name]) => !upgraded || preservedColumn(name),
          ),
        ),
      ),
    ),
    columns: tables.map(([table]) =>
      all(`PRAGMA table_xinfo(${table})`).filter(
        ({ name }) => !upgraded || preservedColumn(name),
      ),
    ),
    indexes: all(
      `SELECT name, sql FROM sqlite_master WHERE type = 'index' ORDER BY name`,
    ),
    foreignKeys:
      all(`SELECT m.name AS owner, f.* FROM sqlite_master AS m, pragma_foreign_key_list(m.name) AS f
      WHERE m.type = 'table' ORDER BY m.name, f.id, f.seq`),
    otherSchema:
      all(`SELECT type, name, sql FROM sqlite_master WHERE type <> 'index'
      AND name NOT IN ('session_index', 'session_engine_binding') ORDER BY type, name`),
    stamps: all(
      `SELECT * FROM schema_migrations${upgraded ? " WHERE version < 117" : ""} ORDER BY version`,
    ),
  };
}

function before(body: (db: DatabaseSync) => ReturnType<typeof snapshot>) {
  const raw = databaseBefore(dataDir, migration);
  try {
    seed(raw);
    return body(raw);
  } finally {
    raw.close();
  }
}

function assertConstraints(db: DatabaseSync) {
  const exec = (sql: string) => db.exec(sql);
  const add = db.prepare(`INSERT INTO session_index (
    id, scope, harness, agent_type, title, created_at_ms, updated_at_ms, provider, provider_session_id
  ) VALUES (?, 'user', ?, 'assistant', 'A new row', 31, 31, 'antigravity', ?)`);
  add.run("pilot", "antigravity", "pilot-native");
  assert.throws(
    () => add.run("duplicate", "pi", "pilot-native"),
    /UNIQUE constraint/,
  );
  assert.throws(
    () => add.run("invalid", "unrecognized", null),
    /CHECK constraint/,
  );
  assert.throws(
    () => exec("UPDATE session_index SET scope = 'bad' WHERE id = 'pilot'"),
    /CHECK constraint/,
  );
  assert.throws(
    () => exec("UPDATE session_index SET mode = 'bad' WHERE id = 'pilot'"),
    /CHECK constraint/,
  );
  assert.throws(
    () =>
      exec("UPDATE session_index SET peer_turn_cap = 17 WHERE id = 'pilot'"),
    /CHECK constraint/,
  );
  const addBinding = db.prepare(`INSERT INTO session_engine_binding (
    session_id, seq, harness, created_at_ms, antigravity_account_id,
    antigravity_slot_id, antigravity_installation
  ) VALUES ('pilot', ?, ?, 31, ?, ?, ?)`);
  assert.throws(
    () => addBinding.run(1, "antigravity", null, "slot", "installation"),
    /CHECK constraint/,
  );
  assert.throws(
    () => addBinding.run(1, "antigravity", "account", "", "installation"),
    /CHECK constraint/,
  );
  assert.throws(
    () => addBinding.run(1, "antigravity", "account", "slot", null),
    /CHECK constraint/,
  );
  assert.throws(
    () => addBinding.run(1, "pi", "account", "slot", "installation"),
    /CHECK constraint/,
  );
  assert.throws(
    () => addBinding.run(1, "unrecognized", null, null, null),
    /CHECK constraint/,
  );
  assert.throws(
    () => addBinding.run(0, "claude-sdk", null, null, null),
    /CHECK constraint/,
  );
  addBinding.run(1, "antigravity", "account", "slot", "installation");
  assert.throws(
    () => addBinding.run(2, "pi", null, null, null),
    /UNIQUE constraint/,
  );
  assert.throws(
    () =>
      exec(
        "UPDATE session_engine_binding SET resumed_seq = 0 WHERE session_id = 'pilot'",
      ),
    /CHECK constraint/,
  );
  assert.throws(
    () =>
      exec(
        "UPDATE session_engine_binding SET started_seq = -1 WHERE session_id = 'pilot'",
      ),
    /CHECK constraint/,
  );
  exec(
    "INSERT INTO session_usage_totals (session_id, updated_at_ms) VALUES ('pilot', 31)",
  );
  exec("DELETE FROM session_index WHERE id = 'pilot'");
  assert.equal(
    db
      .prepare("SELECT 1 FROM session_usage_totals WHERE session_id = 'pilot'")
      .get(),
    undefined,
  );
  assert.equal(
    db
      .prepare(
        "SELECT 1 FROM session_engine_binding WHERE session_id = 'pilot'",
      )
      .get(),
    undefined,
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
}

test("0117 preserves every earlier field, dependent record and index across reopen", () => {
  const expected = before((db) => snapshot(db));
  getDb();
  closeDb();
  const db = getDb();
  assert.deepEqual(snapshot(db, true), expected);
  const legacyPrivateFields = db
    .prepare(`SELECT ${privateColumns.join(", ")} FROM session_engine_binding`)
    .all();
  assert.equal(legacyPrivateFields.length, 4);
  assert.ok(
    legacyPrivateFields.every((row) =>
      Object.values(row).every((value) => value === null),
    ),
  );
  assert.equal(
    db.prepare("SELECT name FROM schema_migrations WHERE version = 117").get()
      ?.name,
    migration,
  );
  assertConstraints(db);
});

test("the fresh database installs the same constraints", () => {
  assertConstraints(getDb());
});

test("FK failure rolls both rebuilds back and leaves no migration stamp", () => {
  const expected = before((db) => {
    db.exec(
      "PRAGMA foreign_keys = OFF; UPDATE background_hosts SET owner_session_id = 'missing'",
    );
    return snapshot(db);
  });
  assert.throws(
    () => getDb(),
    /0117_antigravity_session_binding.sql left 1 foreign-key violation/,
  );
  closeDb();
  const raw = new DatabaseSync(file);
  try {
    assert.deepEqual(snapshot(raw), expected);
    assert.equal(
      raw.prepare("SELECT 1 FROM schema_migrations WHERE version = 117").get(),
      undefined,
    );
  } finally {
    raw.close();
  }
});
