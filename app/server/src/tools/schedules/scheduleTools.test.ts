/**
 * `schedule_manage` rows (T6.1–T6.4): cardless writes for near targets this
 * session controls, everything else queued for approval and never written
 * here (the table itself: `scheduleToolsProposal.test.ts`), and ordered
 * independent rows.
 *   pnpm --filter @assistant/server test src/tools/schedules/scheduleTools.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "vitest";
import { scheduleStore } from "../../db/scheduleStore.ts";
import { sessionStore } from "../../db/sessionStore.ts";
import {
  BERLIN,
  createDaily,
  manage,
  manageOne,
  manageThrows,
  resetScheduleTools,
  seedSession,
  spawnChild,
  useSettings,
} from "../../test/scheduleToolsFixture.ts";

/** A seeded session the user can see, so a queued row may target it. */
function visible(id: string): string {
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    messageCount: 1,
  });
  return id;
}

/** Rows queued for approval: their pending marks, or their errors. */
const outcomes = (results: Array<{ ok: boolean; error?: string }>) =>
  results.map(
    (r) => r.error ?? (r as { pending?: string }).pending ?? "written",
  );

beforeEach(() => useSettings());
afterEach(() => resetScheduleTools());

const once = (target: string, at = "in 45m") => ({
  operation: "create",
  name: "PR CI check",
  prompt: "Check CI for PR #382 in pandeck; merge if green.",
  targetSessionId: target,
  timing: { kind: "once", at },
});

describe("T6.1 create for the own session", () => {
  it("creates a cardless Schedule the caller created and controls, in the profile zone", async () => {
    const me = seedSession();
    const result = await manageOne(me, once(me));
    assert.deepEqual(result, {
      operation: "create",
      ok: true,
      schedule: {
        id: result.schedule.id,
        name: "PR CI check",
        enabled: true,
        target: { sessionId: me },
        timing: {
          kind: "once",
          date: "2026-11-25",
          time: "08:45",
          timeZone: BERLIN,
        },
        timeZone: BERLIN,
        nextOccurrences: ["Wed 25 Nov 2026 08:45 Europe/Berlin (UTC+01:00)"],
      },
    });
    const stored = scheduleStore.get(result.schedule.id)!;
    assert.equal(stored.cardless, true);
    assert.deepEqual(stored.createdBy, { kind: "session", sessionId: me });
    assert.deepEqual(stored.controlledBy, { kind: "session", sessionId: me });
    assert.equal(stored.prompt, once(me).prompt);
  });

  it("never takes authority, cardlessness or a zone from the row", async () => {
    const me = seedSession();
    const rows = [
      { ...once(me), createdBy: "user" },
      { ...once(me), controlledBy: "user" },
      { ...once(me), cardless: false },
      { ...once(me), timeZone: "UTC" },
      { ...once(me), timing: { kind: "once", at: "in 1h", timeZone: "UTC" } },
      {
        ...once(me),
        timing: { kind: "daily", time: "09:00", timeZone: "UTC" },
      },
      { ...once(me), id: "sch_1" },
    ];
    const message = await manageThrows(me, rows);
    assert.match(message, /does not take createdBy/);
    const results = await manage(me, [...rows, once(me)]);
    assert.deepEqual(
      results.map((r) => r.ok),
      [false, false, false, false, false, false, false, true],
    );
    assert.deepEqual(
      results.slice(0, 7).map((r) => r.error),
      [
        "A create operation does not take createdBy.",
        "A create operation does not take controlledBy.",
        "A create operation does not take cardless.",
        "A create operation does not take timeZone.",
        "timing does not take timeZone.",
        "timing does not take timeZone.",
        "A create operation does not take id.",
      ],
    );
    assert.equal(scheduleStore.list().length, 1);
  });

  it("keeps the prompt and name exactly as given", async () => {
    const me = seedSession();
    const prompt = "  Line one\n\n  line two  ";
    const result = await manageOne(me, {
      ...once(me),
      name: "  Spaced   name ",
      prompt,
    });
    const stored = scheduleStore.get(result.schedule.id)!;
    assert.equal(stored.prompt, prompt);
    assert.equal(stored.name, "  Spaced   name ");
  });
});

describe("T6.2 near targets on create", () => {
  it("accepts a child the caller spawned and still owns, archived too", async () => {
    const me = seedSession();
    const child = spawnChild(me);
    const archived = spawnChild(me);
    sessionStore.setArchived(archived, true);
    const results = await manage(me, [once(child), once(archived)]);
    assert.deepEqual(
      results.map((r) => [r.ok, r.schedule?.target.sessionId]),
      [
        [true, child],
        [true, archived],
      ],
    );
  });

  it("queues a taken-over child, a grandchild and an unrelated session for approval, refusing one the user cannot see", async () => {
    const me = seedSession();
    const takenOver = visible(spawnChild(me, "taken-over"));
    const grandchild = visible(spawnChild(spawnChild(me)));
    const unrelated = visible(seedSession());
    const hidden = spawnChild(seedSession());
    const results = await manage(me, [
      once(takenOver),
      once(grandchild),
      once(unrelated),
      once(hidden),
      once(me),
    ]);
    assert.deepEqual(outcomes(results), [
      "approval",
      "approval",
      "approval",
      `Session not found: ${hidden}`,
      "written",
    ]);
    assert.equal(scheduleStore.list().length, 1);
  });

  it("refuses a missing or deleted session", async () => {
    const me = seedSession();
    const deleted = spawnChild(me);
    sessionStore.remove(deleted);
    const results = await manage(me, [
      once("no-such-session"),
      once(deleted),
      once(me),
    ]);
    assert.deepEqual(
      results.map((r) => r.error ?? "ok"),
      [
        "Session not found: no-such-session",
        `Session not found: ${deleted}`,
        "ok",
      ],
    );
  });
});

describe("T6.3 cardless changes only by the controller, on a still-near target", () => {
  const changes = (id: string, target: string) => [
    { operation: "update", id, prompt: "New prompt" },
    { operation: "update", id, targetSessionId: target },
    { operation: "enable", id },
    { operation: "disable", id },
    { operation: "delete", id },
  ];

  it("queues every write to a Schedule the user or another session controls, writing nothing", async () => {
    const me = visible(seedSession());
    const other = seedSession();
    const userOwned = scheduleStore.create(
      {
        name: "User's",
        prompt: "Daily summary",
        timing: { kind: "daily", time: "09:00", timeZone: BERLIN },
        target: { kind: "session", sessionId: me },
        createdBy: { kind: "user" },
      },
      Date.parse("2026-11-25T07:00:00Z"),
    );
    const othersId = await createDaily(other);
    for (const id of [userOwned.id, othersId]) {
      const before = scheduleStore.get(id);
      const results = await manage(me, changes(id, me));
      assert.deepEqual(
        outcomes(results),
        changes(id, me).map(() => "approval"),
      );
      assert.deepEqual(scheduleStore.get(id), before);
    }
  });

  it("queues every write once the stored target is no longer near", async () => {
    const me = visible(seedSession());
    const child = spawnChild(me);
    const id = await createDaily(me, child);
    sessionStore.setSpawnedOwnership(child, "taken-over");
    const before = scheduleStore.get(id);
    for (const row of changes(id, me))
      assert.deepEqual(outcomes(await manage(me, [row])), ["approval"]);
    assert.deepEqual(scheduleStore.get(id), before);

    const gone = spawnChild(me);
    const goneId = await createDaily(me, gone);
    sessionStore.remove(gone);
    assert.equal(
      await manageThrows(me, [{ operation: "delete", id: goneId }]),
      `Session not found: ${gone}`,
    );
    assert.ok(scheduleStore.get(goneId));
  });

  it("queues every write to a new-session Schedule, even one this session controls", async () => {
    const me = visible(seedSession());
    const preseeded = scheduleStore.create(
      {
        name: "Roadmap update",
        prompt: "Update the roadmap",
        timing: { kind: "daily", time: "09:00", timeZone: BERLIN },
        target: {
          kind: "newSession",
          agentType: "assistant",
          projectId: "pandeck",
          runtime: {
            provider: "openai",
            modelId: "gpt-5.5",
            thinkingLevel: "low",
          },
        },
        createdBy: { kind: "session", sessionId: me },
        controlledBy: { kind: "session", sessionId: me },
      },
      Date.parse("2026-11-25T07:00:00Z"),
    );
    const before = scheduleStore.get(preseeded.id);
    // Only the rows that need no runtime preview: the classifier's cardless
    // refusal of a new-session Schedule is what this pins.
    const rows = [
      { operation: "update", id: preseeded.id, targetSessionId: me },
      { operation: "enable", id: preseeded.id },
      { operation: "disable", id: preseeded.id },
      { operation: "delete", id: preseeded.id },
    ];
    const results = await manage(me, [
      ...rows,
      { operation: "update", id: await createDaily(me), prompt: "Still mine" },
    ]);
    assert.deepEqual(outcomes(results), [
      ...rows.map(() => "approval"),
      "written",
    ]);
    assert.deepEqual(scheduleStore.get(preseeded.id), before);
  });

  it("checks a new target too, and writes a near one", async () => {
    const me = seedSession();
    const child = spawnChild(me);
    const unrelated = seedSession();
    const id = await createDaily(me);
    const results = await manage(me, [
      { operation: "update", id, targetSessionId: unrelated },
      { operation: "update", id, targetSessionId: "missing-session" },
      { operation: "update", id, targetSessionId: child, prompt: "To child" },
    ]);
    assert.deepEqual(
      results.map((r) => r.error ?? r.schedule?.target.sessionId),
      [
        `Session not found: ${unrelated}`,
        "Session not found: missing-session",
        child,
      ],
    );
    assert.equal(scheduleStore.get(id)!.prompt, "To child");
    assert.deepEqual(scheduleStore.get(id)!.controlledBy, {
      kind: "session",
      sessionId: me,
    });
  });
});

describe("T6.4 independent ordered rows", () => {
  it("reports a failing row in place and writes the others", async () => {
    const me = seedSession();
    const id = await createDaily(me);
    const results = await manage(me, [
      once(me),
      { operation: "delete", id: "sch_missing" },
      { operation: "update", id, name: "Renamed" },
    ]);
    assert.deepEqual(
      results.map(({ operation, ok, id: rowId, error }) => ({
        operation,
        ok,
        ...(rowId ? { id: rowId } : {}),
        ...(error ? { error } : {}),
      })),
      [
        { operation: "create", ok: true },
        {
          operation: "delete",
          ok: false,
          id: "sch_missing",
          error: "Schedule not found: sch_missing",
        },
        { operation: "update", ok: true },
      ],
    );
    assert.equal(scheduleStore.get(id)!.name, "Renamed");
    assert.equal(scheduleStore.list().length, 2);
  });

  it("isolates malformed rows", async () => {
    const me = seedSession();
    const id = await createDaily(me);
    const results = await manage(me, [
      "not a row",
      null,
      { operation: "rename", id },
      { id },
      { operation: "disable" },
      { operation: "disable", id: 7 },
      { operation: "update", id, enabled: false },
      { operation: "create", name: "x", prompt: "y", timing: {} },
      { operation: "update", id, name: 5 },
      { operation: "update", id, timing: { kind: "hourly", time: "09:00" } },
      { operation: "update", id, timing: { kind: "once", at: "soon" } },
      { operation: "disable", id },
    ]);
    assert.deepEqual(
      results.map((r) => r.error ?? "ok"),
      [
        "An operation must be an object.",
        "An operation must be an object.",
        "operation must be create, update, enable, disable or delete.",
        "operation must be create, update, enable, disable or delete.",
        "A disable operation needs id.",
        "id must be a string.",
        "An update operation does not take enabled.",
        "A create operation needs targetSessionId or newSession.",
        "Schedule name must be a non-empty string",
        "timing.kind must be once, daily, weekdays, weekly or monthly",
        'timing.at must be a local date-time ("2026-11-25 15:45"), an ISO time with offset, or a relative time ("in 45m", "in 2h", "in 1d").',
        "ok",
      ],
    );
    assert.equal(scheduleStore.get(id)!.enabled, false);
    assert.equal(scheduleStore.get(id)!.name, "Daily check");
  });

  it("throws the first error when every row failed", async () => {
    const me = seedSession();
    assert.equal(
      await manageThrows(me, [
        { operation: "delete", id: "sch_a" },
        { operation: "delete", id: "sch_b" },
      ]),
      "Schedule not found: sch_a",
    );
  });

  it("throws for a malformed top level", async () => {
    const me = seedSession();
    const row = once(me);
    assert.equal(
      await manageThrows(me, undefined),
      "operations must be an array of operation objects.",
    );
    assert.equal(
      await manageThrows(me, "create"),
      "operations must be an array of operation objects.",
    );
    assert.equal(
      await manageThrows(me, []),
      "operations takes 1 to 20 operations; got 0.",
    );
    assert.equal(
      await manageThrows(
        me,
        Array.from({ length: 21 }, () => row),
      ),
      "operations takes 1 to 20 operations; got 21.",
    );
    assert.equal(scheduleStore.list().length, 0);
  });
});
