/**
 * The scheduled prompts lane (T4.23-T4.27, T5.6-T5.8): outcomes with no append and boot recovery. Through the REAL delivery
 * scheduler, production lanes, runtime and canonical log with a faked provider
 * turn (`src/test/scheduledPromptLane.ts`); seams are labelled where used and
 * never runtime evidence (`src/test/scheduledPromptSeams.ts`).
 *   pnpm --filter @assistant/server test src/schedules/scheduledPromptsLaneRecovery.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, it, vi } from "vitest";
import { SCHEDULE_INTERRUPTED_START_REASON } from "@assistant/shared/schedules";
import * as hold from "../automaticTurnHold.ts";
import { addLink } from "../db/links.ts";
import {
  scheduleStore,
  type ScheduleOccurrenceRecord,
} from "../db/scheduleStore.ts";
import { SessionBusyError } from "../session/runtime/errors.ts";
import { LiveRuntimeSession } from "../session/runtime/liveSession.ts";
import { upsertProject } from "../projectRegistry.ts";
import { canonicalSessionLogPath } from "../sessionStorage.ts";
import {
  appendedThenRestarted,
  claim,
  hideAttempt,
  keyed,
  owed,
  row,
} from "../test/scheduledOccurrences.ts";
import {
  D10,
  D10A,
  DEC1,
  cleanups,
  fixture,
  seed,
  until,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
import { PendingRuntimeHeldError } from "../sessionPendingRuntime.ts";
import {
  drivers,
  readerOverride,
  scripted,
} from "../test/scheduledPromptSeams.ts";
import {
  forgetScheduledOpeningsForTests,
  oweScheduledOpening,
} from "./scheduledOpenings.ts";
import {
  forgetScheduledAppendsForTests,
  recoverScheduledPromptsOnBoot,
  scheduledPromptKey,
} from "./scheduledPrompts.ts";

vi.mock("../hub.ts", async () =>
  (await import("../test/scheduledPromptSeams.ts")).hubMock(),
);
vi.mock("../harnesses/models.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).modelsMock(await load()),
);
vi.mock("../webPush.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).webPushMock(await load()),
);
vi.mock("../session/runtimePrompt.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).runtimePromptMock(
    await load(),
  ),
);
vi.mock("../session/log/admittedUserEntry.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).readerMock(await load()),
);
vi.mock("../stateTopics.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).stateTopicsMock(
    await load(),
  ),
);

useScheduledLaneHooks();

describe("scheduled prompts lane: outcomes with no append and boot recovery", () => {
  describe("T4.23-T4.27 outcomes with no append (RECEIPT seam unless noted)", () => {
    it("T4.23 resolved without an append, key absent: failed (D10a), no hold, the next owed is delivered in the same pass", async () => {
      const f = fixture();
      const a = owed(f.id).occurrence;
      const b = owed(f.id).occurrence;
      scripted.set(scheduledPromptKey(a.id), async () => {});
      await f.scheduler.wake(f.id);
      await until(() => row(b.id).state === "delivered");
      assert.equal(row(a.id).state, "failed");
      assert.equal(row(a.id).error, D10A);
      scripted.clear();
      await f.scheduler.wake(f.id);
      assert.equal(f.driver.promptTexts.length, 1, "A is never offered again");
    });

    it("T4.24 runtime: a throw between the handled key and the append fails with that reason", async () => {
      const f = fixture();
      const a = owed(f.id).occurrence;
      const proto = LiveRuntimeSession.prototype as unknown as {
        appendUserEntry: (...args: unknown[]) => string;
      };
      vi.spyOn(proto, "appendUserEntry").mockImplementationOnce(() => {
        throw new Error("append failed");
      });
      await f.scheduler.wake(f.id);
      await until(() => row(a.id).state === "failed");
      assert.equal(row(a.id).error, "append failed");
      assert.ok(row(a.id).attemptedAtMs !== undefined);
      assert.equal(keyed(f.id, a.id).length, 0);
    });

    it("T4.24 a duplicate answer with the key absent: failed (D10a), never a hold", async () => {
      const f = fixture();
      const a = owed(f.id).occurrence;
      scripted.set(scheduledPromptKey(a.id), async (receipt) => {
        receipt.duplicate = true;
      });
      await f.scheduler.wake(f.id);
      assert.equal(row(a.id).state, "failed");
      assert.equal(row(a.id).error, D10A);
    });

    it("T4.25 a duplicate answer with the key in the log: delivered, no new append", async () => {
      const f = fixture();
      const a = owed(f.id).occurrence;
      await appendedThenRestarted(f, a);
      hideAttempt(a.id);
      scripted.set(scheduledPromptKey(a.id), async (receipt) => {
        receipt.duplicate = true;
      });
      await f.scheduler.wake(f.id);
      assert.equal(row(a.id).state, "delivered");
      assert.equal(keyed(f.id, a.id).length, 1);
      assert.equal(f.driver.promptTexts.length, 1);
    });

    for (const error of ["SessionBusyError", "AutomaticTurnsHeldError"])
      it(`T4.26 a ${error} after admission, key absent: a hold; the next idle wake delivers once`, async () => {
        const f = fixture();
        const a = owed(f.id).occurrence;
        const b = owed(f.id).occurrence;
        scripted.set(scheduledPromptKey(a.id), async () => {
          throw error === "SessionBusyError"
            ? new SessionBusyError(f.id)
            : new hold.AutomaticTurnsHeldError(f.id);
        });
        await f.scheduler.wake(f.id);
        assert.equal(row(a.id).state, "claimed");
        assert.ok(row(a.id).attemptedAtMs !== undefined);
        assert.equal(row(b.id).attemptedAtMs, undefined, "the pass ended");
        scripted.clear();
        await f.scheduler.wake(f.id);
        await until(() => row(b.id).state === "delivered");
        assert.equal(row(a.id).state, "delivered");
        assert.equal(keyed(f.id, a.id).length, 1);
        assert.equal(f.driver.promptTexts.length, 2);
      });

    it("T4.27 resolved without an append and an unreadable log: the D10 text, not D10a", async () => {
      const f = fixture();
      const a = owed(f.id).occurrence;
      mkdirSync(canonicalSessionLogPath(f.id), { recursive: true });
      cleanups.push(() =>
        rmSync(canonicalSessionLogPath(f.id), { recursive: true }),
      );
      scripted.set(scheduledPromptKey(a.id), async () => {});
      await f.scheduler.wake(f.id);
      assert.equal(row(a.id).state, "failed");
      assert.equal(row(a.id).error, D10);
    });
  });
});

describe("boot recovery", () => {
  it("T5.6 attempted with a keyed entry: delivered, no new append", async () => {
    const f = fixture();
    const { occurrence } = owed(f.id);
    await appendedThenRestarted(f, occurrence);
    const offered: string[] = [];
    recoverScheduledPromptsOnBoot((id) => offered.push(id));
    assert.equal(row(occurrence.id).state, "delivered");
    assert.equal(row(occurrence.id).sessionId, f.id);
    assert.deepEqual(offered, []);
    assert.equal(f.driver.promptTexts.length, 1);
  });

  it("T5.7 and T5.9 attempted with no key stays claimed; it and a not-attempted one are offered and delivered once", async () => {
    const f = fixture();
    const attempted = owed(f.id).occurrence;
    assert.equal(scheduleStore.markAttempted(attempted.id), true);
    const other = fixture();
    const fresh = owed(other.id).occurrence;
    const offered: string[] = [];
    recoverScheduledPromptsOnBoot((id) => offered.push(id));
    assert.equal(row(attempted.id).state, "claimed");
    assert.deepEqual(new Set(offered), new Set([f.id, other.id]));
    assert.equal(offered.length, 2);
    await f.scheduler.wake(f.id);
    await other.scheduler.wake(other.id);
    await until(
      () =>
        row(attempted.id).state === "delivered" &&
        row(fresh.id).state === "delivered",
    );
    assert.equal(keyed(f.id, attempted.id).length, 1);
    assert.equal(keyed(other.id, fresh.id).length, 1);
  });

  it("T5.8 attempted with an unreadable log or a torn keyed tail: failed with the D10 text", () => {
    const unreadable = seed();
    const torn = seed();
    const a = owed(unreadable.sessionId).occurrence;
    const b = owed(torn.sessionId).occurrence;
    for (const o of [a, b])
      assert.equal(scheduleStore.markAttempted(o.id), true);
    mkdirSync(canonicalSessionLogPath(unreadable.sessionId), {
      recursive: true,
    });
    const path = canonicalSessionLogPath(torn.sessionId);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `${JSON.stringify({ v: 1, sessionId: torn.sessionId, createdAt: "x" })}\n{"type":"message","role":"user","seq":1,"clientRequestId":"${scheduledPromptKey(b.id)}"`,
    );
    try {
      const offered: string[] = [];
      recoverScheduledPromptsOnBoot((id) => offered.push(id));
      for (const o of [a, b]) {
        assert.equal(row(o.id).state, "failed");
        assert.equal(row(o.id).error, D10);
      }
      assert.deepEqual(offered, []);
    } finally {
      rmSync(canonicalSessionLogPath(unreadable.sessionId), {
        recursive: true,
      });
      rmSync(path);
    }
  });
});

/**
 * A new-session opening as the start leaves it in this process: its Project
 * exists (a start whose Project is gone fails, D3), the occurrence claimed,
 * its session linked and attached, and the opening owed here. Only this
 * process's set makes a lane owe it.
 */
function opening(
  sessionId: string,
  attach: { link?: boolean; attach?: boolean; owe?: boolean } = {},
): ScheduleOccurrenceRecord {
  upsertProject({ id: "pandeck", name: "Pandeck", key: "PD" });
  const created = scheduleStore.create(
    {
      name: "Roadmap update",
      prompt: "Update the roadmap",
      timing: { kind: "daily", time: "09:00", timeZone: "UTC" },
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
      createdBy: { kind: "user" },
    },
    DEC1 - 60_000,
  );
  const occurrence = claim(created.id);
  if (attach.link !== false)
    addLink(
      { type: "session", id: sessionId },
      "scheduled_by",
      { type: "schedule", id: created.id },
      { metadata: { occurrenceId: occurrence.id } },
    );
  if (attach.attach !== false)
    assert.equal(
      scheduleStore.attachOccurrenceSession(occurrence.id, sessionId),
      true,
    );
  if (attach.owe !== false) oweScheduledOpening(occurrence.id);
  return row(occurrence.id);
}

/** A restart: this process's append records and owed openings are gone. */
function restart(): void {
  forgetScheduledAppendsForTests();
  forgetScheduledOpeningsForTests();
}

describe("AC18 new-session openings: the lane gate and the fail-closed boot branch", () => {
  it("LG1 a new-session opening admitted before a restart settles started and is never re-sent", async () => {
    const f = fixture();
    const o = opening(f.id);
    await appendedThenRestarted(f, o);
    restart();
    const offered: string[] = [];
    recoverScheduledPromptsOnBoot((id) => offered.push(id));
    assert.equal(row(o.id).state, "started");
    assert.equal(row(o.id).sessionId, f.id);
    assert.deepEqual(offered, []);
    await f.scheduler.wake(f.id);
    assert.equal(keyed(f.id, o.id).length, 1);
    assert.equal(f.driver.promptTexts.length, 1);
  });

  it("LG1 the durable replay gate settles an admitted opening started without a second send", async () => {
    const f = fixture();
    const o = opening(f.id);
    await appendedThenRestarted(f, o);
    // Still owed in this process; the attempt is hidden from the walk, so only
    // the gate before the send can find the keyed entry.
    hideAttempt(o.id);
    await f.scheduler.wake(f.id);
    assert.equal(row(o.id).state, "started");
    assert.equal(keyed(f.id, o.id).length, 1);
    assert.equal(f.driver.promptTexts.length, 1);
  });

  it("LG1 an unreadable transcript before an opening's send: failed with the D10 text, and nothing is sent", async () => {
    const f = fixture();
    const o = opening(f.id);
    readerOverride.set(scheduledPromptKey(o.id), "unknown");
    await f.scheduler.wake(f.id);
    assert.equal(row(o.id).state, "failed");
    assert.equal(row(o.id).error, D10);
    assert.equal(f.driver.promptTexts.length, 0);
  });

  it("an owed opening is delivered once, settles started (never delivered), and is owed only in this process", async () => {
    const f = fixture();
    const before = opening(f.id, { owe: false });
    assert.equal(scheduleStore.owesTarget(f.id), false, "not owed before");
    oweScheduledOpening(before.id);
    await f.scheduler.wake(f.id);
    await until(() => row(before.id).state === "started");
    assert.equal(keyed(f.id, before.id).length, 1);
    assert.equal(f.driver.promptTexts.length, 1);
    const after = opening(f.id);
    restart();
    assert.equal(scheduleStore.owesTarget(f.id), false, "never after restart");
    await f.scheduler.wake(f.id);
    assert.equal(row(after.id).state, "claimed");
    assert.equal(f.driver.promptTexts.length, 1);
  });

  it("boot fails a claimed new-session occurrence with no session as interrupted, and offers nothing", () => {
    const f = fixture();
    const o = opening(f.id, { link: false, attach: false, owe: false });
    restart();
    const offered: string[] = [];
    recoverScheduledPromptsOnBoot((id) => offered.push(id));
    assert.equal(row(o.id).state, "failed");
    assert.equal(row(o.id).error, SCHEDULE_INTERRUPTED_START_REASON);
    assert.equal(row(o.id).sessionId, undefined);
    assert.deepEqual(offered, []);
  });

  it("boot fails a linked, not attached, attempted start with no admission as interrupted and records the linked session", () => {
    const f = fixture();
    const o = opening(f.id, { attach: false, owe: false });
    assert.equal(scheduleStore.markAttempted(o.id), true);
    restart();
    const offered: string[] = [];
    recoverScheduledPromptsOnBoot((id) => offered.push(id));
    assert.equal(row(o.id).state, "failed");
    assert.equal(row(o.id).error, SCHEDULE_INTERRUPTED_START_REASON);
    assert.equal(row(o.id).sessionId, f.id);
    assert.deepEqual(offered, []);
  });

  it("IN5 boot: killed after attach, before the append, the start fails as interrupted; nothing is offered or sent", async () => {
    const f = fixture();
    const existing = owed(f.id).occurrence;
    const o = opening(f.id);
    restart();
    const offered: string[] = [];
    recoverScheduledPromptsOnBoot((id) => offered.push(id));
    assert.equal(row(o.id).state, "failed");
    assert.equal(row(o.id).error, SCHEDULE_INTERRUPTED_START_REASON);
    assert.equal(row(o.id).sessionId, f.id);
    // The existing-session occurrence on the same session is still offered.
    assert.deepEqual(offered, [f.id]);
    await f.scheduler.wake(f.id);
    await until(() => row(existing.id).state === "delivered");
    assert.equal(keyed(f.id, o.id).length, 0);
    assert.equal(f.driver.promptTexts.length, 1);
  });

  it("IN4 lane: before admission a running turn and a Stop hold an opening; it is delivered once after", async () => {
    const f = fixture();
    const o = opening(f.id);
    const release = await f.startUser();
    await f.scheduler.wake(f.id);
    assert.equal(row(o.id).state, "claimed", "a running turn holds");
    hold.holdAutomaticTurns(f.id);
    release();
    await until(() => !f.driver.isRunning);
    await f.scheduler.wake(f.id);
    assert.equal(row(o.id).state, "claimed", "a Stop holds");
    hold.resumeAutomaticTurns(f.id);
    await until(() => row(o.id).state === "started");
    assert.equal(keyed(f.id, o.id).length, 1);
  });

  it("IN4 lane: a pending runtime selection fails an opening with its message; an existing-session occurrence keeps its hold", async () => {
    const f = fixture();
    const o = opening(f.id);
    scripted.set(scheduledPromptKey(o.id), async () => {
      throw new PendingRuntimeHeldError(
        f.id,
        "The selected model is not ready",
      );
    });
    await f.scheduler.wake(f.id);
    assert.equal(row(o.id).state, "failed");
    assert.equal(row(o.id).error, "The selected model is not ready");
    assert.equal(row(o.id).sessionId, f.id);
    const g = fixture();
    const existing = owed(g.id).occurrence;
    scripted.set(scheduledPromptKey(existing.id), async () => {
      throw new PendingRuntimeHeldError(
        g.id,
        "The selected model is not ready",
      );
    });
    await g.scheduler.wake(g.id);
    assert.equal(row(existing.id).state, "claimed");
  });

  it("IN4 lane: a session that cannot be acquired fails an opening with the acquisition reason; existing-session occurrences stay owed", async () => {
    const f = fixture();
    const o = opening(f.id);
    const existing = owed(f.id).occurrence;
    drivers.delete(f.id);
    await f.scheduler.wake(f.id);
    assert.equal(row(o.id).state, "failed");
    assert.equal(row(o.id).error, "target session could not be resumed");
    assert.equal(row(existing.id).state, "claimed");
  });

  it("boot settles an unreadable new-session admission as failed with the D10 text", () => {
    const f = fixture();
    const o = opening(f.id, { owe: false });
    readerOverride.set(scheduledPromptKey(o.id), "unknown");
    restart();
    recoverScheduledPromptsOnBoot(() => {});
    assert.equal(row(o.id).state, "failed");
    assert.equal(row(o.id).error, D10);
  });
});
