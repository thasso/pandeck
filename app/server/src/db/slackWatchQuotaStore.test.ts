import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { closeDb } from "./index.ts";
import { slackWatchQuotaStore as quota } from "./slackWatchQuotaStore.ts";

it("adds the quota table without changing existing Watch definitions, cursors or history", () => {
  const db = new DatabaseSync(":memory:");
  const apply = (file: string) =>
    db.exec(
      readFileSync(
        new URL(`./migrations/${file}.sql`, import.meta.url),
        "utf8",
      ),
    );
  try {
    apply("0002_tasks"); // owns sequences
    apply("0112_session_watches");
    apply("0113_watch_management");
    db.exec(`INSERT INTO session_watches
      (id, session_id, state, next_check_at_ms, definition_json, progress_json)
      VALUES ('watch', 'session', 'active', 50, '{"name":"Synthetic"}', '{"cursor":{"ts":"1.000001"}}');
      INSERT INTO session_watch_history (watch_id, batch_id, matched_at_ms, entry_json)
      VALUES ('watch', 'batch', 40, '{"count":1}');`);
    const watches = () => db.prepare("SELECT * FROM session_watches").all();
    const history = () =>
      db.prepare("SELECT * FROM session_watch_history").all();
    const before = [watches(), history()];
    apply("0114_slack_watch_quota");
    expect([watches(), history()]).toEqual(before);
    expect(db.prepare("SELECT * FROM slack_watch_quota").all()).toEqual([]);
  } finally {
    db.close();
  }
});

it("keeps the longest limit on reopen, isolates scopes and drops expired quota state", () => {
  const local = '["T123","U123","local-settings"]';
  const gateway = '["T123","U123","gateway-token"]';
  const other = '["T123","U999","local-settings"]';
  expect(quota.limit(local, 3600, 0)).toBe(3600);
  expect(quota.limit(local, 60, 5000)).toBe(3600);
  quota.pace(local, "delivery", 3550, 4000);
  closeDb();
  expect(quota.dispatchStatus(local, 100, "poll")).toEqual({
    blockedUntil: 3600,
    paced: true,
    cooldownUntil: 3600,
    pollAfter: 0,
    deliveryAfter: 4000,
  });
  expect(quota.dispatchStatus(local, 3650, "delivery").blockedUntil).toBe(4000);
  expect(quota.dispatchStatus(local, 3650, "poll")).toEqual({
    blockedUntil: 3600,
    paced: true,
    cooldownUntil: 3600,
    pollAfter: 0,
    deliveryAfter: 4000,
  });
  for (const key of [gateway, other]) {
    expect(quota.dispatchStatus(key, 100, "poll")).toEqual({
      blockedUntil: 0,
      paced: false,
      cooldownUntil: 0,
      pollAfter: 0,
      deliveryAfter: 0,
    });
  }
  quota.purge(4999);
  expect(quota.dispatchStatus(local, 4999).blockedUntil).toBe(3600);
  quota.purge(5000);
  expect(quota.dispatchStatus(local, 5000)).toEqual({
    blockedUntil: 0,
    paced: false,
    cooldownUntil: 0,
    pollAfter: 0,
    deliveryAfter: 0,
  });
});
