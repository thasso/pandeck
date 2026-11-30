/**
 * The authority classifier (`docs/schedules.md` "Who may change what"): the
 * first matching row of card always, cardless, card or grant. REAL schedule
 * and session stores (spawned edges, their ownership, `controlledBy`) through
 * `liveScheduleAuthority`; the one pure-port test is labelled.
 *   pnpm --filter @assistant/server exec vitest run src/schedules/scheduleAuthority.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import type {
  ScheduleActor,
  ScheduleNewSessionTarget,
  ScheduleTarget,
} from "@assistant/shared/schedules";
import { scheduleStore } from "../db/scheduleStore.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  NOV25_0800,
  resetScheduleTools,
  seedSession,
  spawnChild,
  useSettings,
} from "../test/scheduleToolsFixture.ts";
import {
  classifyScheduleOperation,
  isNearTarget,
  liveScheduleAuthority,
  type ScheduleAuthorityOperation,
} from "./scheduleAuthority.ts";

beforeEach(() => useSettings());
afterEach(() => resetScheduleTools());

const at = (sessionId: string): ScheduleTarget => ({
  kind: "session",
  sessionId,
});
const NEW: ScheduleNewSessionTarget = {
  kind: "newSession",
  agentType: "assistant",
  projectId: "pandeck",
  runtime: { provider: "openai", modelId: "gpt-5.5", thinkingLevel: "low" },
};
const self = (sessionId: string): ScheduleActor => ({
  kind: "session",
  sessionId,
});
const USER: ScheduleActor = { kind: "user" };

function stored(target: ScheduleTarget, controlledBy: ScheduleActor): string {
  return scheduleStore.create(
    {
      name: "Roadmap",
      prompt: "Update the roadmap",
      timing: { kind: "daily", time: "09:00", timeZone: "Europe/Berlin" },
      target,
      createdBy: controlledBy,
      controlledBy,
    },
    NOV25_0800,
  ).id;
}

const classify = (op: ScheduleAuthorityOperation, caller: string) =>
  classifyScheduleOperation(op, liveScheduleAuthority, caller);

const CHANGES = ["enable", "disable", "delete"] as const;

describe("row 1: card, always", () => {
  it("a new-session create, from any caller", () => {
    const me = seedSession();
    assert.equal(classify({ operation: "create", target: NEW }, me), "card");
  });

  it("an update to a new-session target, even of a near Schedule this session controls", () => {
    const me = seedSession();
    for (const target of [me, spawnChild(me)]) {
      const id = stored(at(target), self(me));
      assert.equal(
        classify({ operation: "update", id, target: NEW }, me),
        "card",
        target,
      );
    }
    const user = stored(at(seedSession()), USER);
    assert.equal(
      classify({ operation: "update", id: user, target: NEW }, me),
      "card",
    );
  });

  it("a prompt, target or runtime change of a new-session Schedule, even one this session controls; back to an existing near session too", () => {
    const me = seedSession();
    const id = stored(NEW, self(me));
    const runtime = { ...NEW, runtime: { ...NEW.runtime, modelId: "other" } };
    const ops: ScheduleAuthorityOperation[] = [
      { operation: "update", id, prompt: "Something else" },
      // A field sent unchanged still counts: the card protects it.
      { operation: "update", id, prompt: "Update the roadmap" },
      { operation: "update", id, target: runtime },
      { operation: "update", id, target: NEW },
      { operation: "update", id, target: at(me) },
      { operation: "update", id, target: at(spawnChild(me)) },
      { operation: "update", id, name: "Renamed", prompt: "New" },
    ];
    for (const op of ops)
      assert.equal(classify(op, me), "card", JSON.stringify(op));
  });

  it("an existing-session Schedule switched to a new session and back", () => {
    const me = seedSession();
    const id = stored(at(me), self(me));
    assert.equal(
      classify({ operation: "update", id, target: NEW }, me),
      "card",
    );
    const asNew = stored(NEW, self(me));
    assert.equal(
      classify({ operation: "update", id: asNew, target: at(me) }, me),
      "card",
    );
  });
});

describe("row 2: cardless", () => {
  it("a create for this session or a direct child it still owns, archived too", () => {
    const me = seedSession();
    const child = spawnChild(me);
    const archived = spawnChild(me);
    sessionStore.setArchived(archived, true);
    for (const target of [me, child, archived])
      assert.equal(
        classify({ operation: "create", target: at(target) }, me),
        "cardless",
        target,
      );
  });

  it("a change, enable, disable or delete of a Schedule this session controls whose target is and stays near", () => {
    const me = seedSession();
    const child = spawnChild(me);
    for (const target of [me, child]) {
      const id = stored(at(target), self(me));
      const ops: ScheduleAuthorityOperation[] = [
        { operation: "update", id, name: "N", prompt: "P" },
        {
          operation: "update",
          id,
          timing: { kind: "daily", time: "10:00", timeZone: "Europe/Berlin" },
        },
        { operation: "update", id, target: at(target) },
        { operation: "update", id, target: at(target === me ? child : me) },
        ...CHANGES.map((operation) => ({ operation, id })),
      ];
      for (const op of ops)
        assert.equal(classify(op, me), "cardless", JSON.stringify(op));
    }
  });
});

describe("row 3: card or the grant", () => {
  it("a create for a grandchild, a taken-over child, another parent's child or an unrelated session", () => {
    const me = seedSession();
    const targets = [
      spawnChild(spawnChild(me)),
      spawnChild(me, "taken-over"),
      spawnChild(seedSession()),
      seedSession(),
    ];
    for (const target of targets)
      assert.equal(
        classify({ operation: "create", target: at(target) }, me),
        "grant",
        target,
      );
  });

  it("an existing-session update whose stored or new target is not near", () => {
    const me = seedSession();
    const far = seedSession();
    const nearToFar = stored(at(me), self(me));
    assert.equal(
      classify({ operation: "update", id: nearToFar, target: at(far) }, me),
      "grant",
    );
    const farToNear = stored(at(far), self(me));
    for (const op of [
      { operation: "update", id: farToNear, target: at(me) },
      { operation: "update", id: farToNear, prompt: "P" },
      ...CHANGES.map((operation) => ({ operation, id: farToNear })),
    ] as ScheduleAuthorityOperation[])
      assert.equal(classify(op, me), "grant", JSON.stringify(op));
  });

  it("a near target never stands in for control: the user's or another session's Schedule", () => {
    const me = seedSession();
    const other = seedSession();
    for (const controller of [USER, self(other)]) {
      const id = stored(at(me), controller);
      for (const op of [
        { operation: "update", id, prompt: "P" },
        ...CHANGES.map((operation) => ({ operation, id })),
      ] as ScheduleAuthorityOperation[])
        assert.equal(
          classify(op, me),
          "grant",
          `${controller.kind} ${op.operation}`,
        );
    }
  });

  it("the name, timing, enabling, disabling or deletion of a new-session Schedule, whoever controls it", () => {
    const me = seedSession();
    for (const controller of [self(me), USER]) {
      const id = stored(NEW, controller);
      for (const op of [
        { operation: "update", id, name: "Renamed" },
        {
          operation: "update",
          id,
          name: "Retimed",
          timing: { kind: "daily", time: "10:00", timeZone: "Europe/Berlin" },
        },
        ...CHANGES.map((operation) => ({ operation, id })),
      ] as ScheduleAuthorityOperation[])
        assert.equal(
          classify(op, me),
          "grant",
          `${controller.kind} ${op.operation}`,
        );
    }
  });

  it("a Schedule that is gone is left to the write's refusal: grant, unless the card row matches", () => {
    const me = seedSession();
    assert.equal(
      classify({ operation: "update", id: "missing", prompt: "P" }, me),
      "grant",
    );
    assert.equal(classify({ operation: "delete", id: "missing" }, me), "grant");
    assert.equal(
      classify({ operation: "update", id: "missing", target: NEW }, me),
      "card",
    );
  });
});

describe("live: every call reads the Schedule and the ownership as they are now", () => {
  it("a child taken over, then handed back; a Schedule the user took over", () => {
    const me = seedSession();
    const child = spawnChild(me);
    const id = stored(at(child), self(me));
    const create = { operation: "create", target: at(child) } as const;
    const disable = { operation: "disable", id } as const;
    assert.equal(classify(create, me), "cardless");
    assert.equal(classify(disable, me), "cardless");
    assert.equal(isNearTarget(me, child), true);

    sessionStore.setSpawnedOwnership(child, "taken-over");
    assert.equal(isNearTarget(me, child), false, "the edge remains, not near");
    assert.equal(classify(create, me), "grant");
    assert.equal(classify(disable, me), "grant");

    sessionStore.setSpawnedOwnership(child, "coordinator");
    assert.equal(classify(disable, me), "cardless");

    scheduleStore.update(id, { controlledBy: USER }, { graceMs: 0 });
    assert.equal(classify(disable, me), "grant", "same caller, no control");
  });

  it("near is this session or a DIRECT child it owns, never a further spawned descendant", () => {
    const me = seedSession();
    const child = spawnChild(me);
    const grandchild = spawnChild(child);
    assert.equal(isNearTarget(me, me), true);
    assert.equal(isNearTarget(me, child), true);
    assert.equal(isNearTarget(me, grandchild), false);
    assert.equal(isNearTarget(child, grandchild), true);
    assert.equal(isNearTarget(child, me), false, "a parent is not near");
  });

  it("classifying writes nothing", () => {
    const me = seedSession();
    const child = spawnChild(me);
    const ids = [stored(at(child), self(me)), stored(NEW, USER)];
    const before = ids.map((id) => scheduleStore.get(id));
    const sessions = [me, child].map((id) => sessionStore.get(id));
    const writes = [
      vi.spyOn(scheduleStore, "create"),
      vi.spyOn(scheduleStore, "update"),
      vi.spyOn(scheduleStore, "setEnabled"),
      vi.spyOn(scheduleStore, "delete"),
      vi.spyOn(sessionStore, "upsert"),
      vi.spyOn(sessionStore, "setSpawnedOwnership"),
      vi.spyOn(sessionStore, "setArchived"),
    ];
    for (const id of ids)
      for (const op of [
        { operation: "update", id, prompt: "P", target: NEW },
        { operation: "update", id, target: at(me) },
        ...CHANGES.map((operation) => ({ operation, id })),
      ] as ScheduleAuthorityOperation[])
        classify(op, me);
    classify({ operation: "create", target: at(child) }, me);
    for (const spy of writes) {
      assert.equal(spy.mock.calls.length, 0);
      spy.mockRestore();
    }
    assert.deepEqual(
      ids.map((id) => scheduleStore.get(id)),
      before,
    );
    assert.deepEqual(
      [me, child].map((id) => sessionStore.get(id)),
      sessions,
    );
  });

  it("pure port (labelled seam): only what the reads answer decides", () => {
    const answers = {
      schedule: () => ({
        target: at("t"),
        controlledBy: self("c"),
      }),
      isNear: (caller: string, target: string) =>
        caller === "c" && target === "t",
    };
    assert.equal(
      classifyScheduleOperation({ operation: "delete", id: "x" }, answers, "c"),
      "cardless",
    );
    assert.equal(
      classifyScheduleOperation({ operation: "delete", id: "x" }, answers, "d"),
      "grant",
    );
  });
});
