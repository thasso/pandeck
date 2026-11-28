/**
 * The in-process start of a new-session occurrence (`startScheduledSession`,
 * plan §2b; AC18 IN1-IN6). The REAL schedule store, session store claim
 * (`claimScope` with its scheduled option), Project and Task stores, delivery
 * scheduler, scheduled prompts lane and canonical log. Labelled stand-ins:
 * - `createSession` registers a `FakeRuntimeDriver` under the id the harness
 *   would use (Claude: the supplied id; pi: a minted one) after the REAL
 *   scheduled claim; the engines' own creation is pinned in
 *   `harnesses/create.test.ts`;
 * - `resolveScheduledRuntime` answers per test; its real refusals and texts
 *   are pinned in `scheduledRuntime.test.ts`;
 * - the compaction window setter records its calls.
 *   pnpm --filter @assistant/server exec vitest run src/schedules/scheduledSessions.test.ts
 */
import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { SCHEDULE_INTERRUPTED_START_REASON } from "@assistant/shared/schedules";
import type { ScheduleNewSessionTarget } from "@assistant/shared/schedules";
import { outgoing } from "../db/links.ts";
import { projectStore } from "../db/projectStore.ts";
import {
  scheduleStore,
  type ScheduleOccurrenceRecord,
} from "../db/scheduleStore.ts";
import { sessionStore } from "../db/sessionStore.ts";
import type { NewSession } from "../harnesses/create.ts";
import { deleteProject, upsertProject } from "../projectRegistry.ts";
import * as compaction from "../sessionCompactionWindow.ts";
import { createTask, deleteTask, readTask } from "../tasks.ts";
import { claim, keyed, row } from "../test/scheduledOccurrences.ts";
import {
  DEC1,
  DEC2,
  GRACE,
  fixture,
  holdTurn,
  until,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
import { drivers } from "../test/scheduledPromptSeams.ts";
import { promptRuntimeSession } from "../session/runtimePrompt.ts";
import {
  forgetScheduledOpeningsForTests,
  openingsOwedInProcess,
} from "./scheduledOpenings.ts";
import {
  forgetScheduledAppendsForTests,
  recoverScheduledPromptsOnBoot,
} from "./scheduledPrompts.ts";
import {
  ScheduledRuntimeRefusedError,
  type ScheduledRuntime,
} from "./scheduledRuntime.ts";
import {
  forgetScheduledStartsForTests,
  setScheduledSessionStepHookForTests,
  startScheduledSession,
} from "./scheduledSessions.ts";

const stand = vi.hoisted(() => ({
  created: [] as Array<{ spec: unknown; id: string }>,
  minted: 0,
  runtime: undefined as undefined | ((target: unknown) => unknown),
}));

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
vi.mock("../sessionCompactionWindow.ts", () => ({
  setSessionCompactionWindow: vi.fn(async (_id: string, tokens: number) => ({
    ok: true,
    tokens,
  })),
}));
vi.mock("../piSdk/models.ts", async (load) => ({
  ...(await load<typeof import("../piSdk/models.ts")>()),
  findModelForProfile: async (_profile: string, provider: string, id: string) =>
    ({ provider, id }) as never,
}));
vi.mock("./scheduledRuntime.ts", async (load) => {
  const real = await load<typeof import("./scheduledRuntime.ts")>();
  return {
    ...real,
    resolveScheduledRuntime: async (target: unknown) => {
      if (!stand.runtime) throw new Error("no runtime answer set");
      return stand.runtime(target);
    },
  };
});
vi.mock("../harnesses/create.ts", async (load) => {
  const real = await load<typeof import("../harnesses/create.ts")>();
  const { sessionStore: store } = await import("../db/sessionStore.ts");
  const lane = await import("../test/scheduledPromptLane.ts");
  return {
    ...real,
    createSession: async (spec: NewSession) => {
      const id =
        spec.harness === "claude-sdk"
          ? (spec.id ?? "missing-id")
          : `pi-minted-${++stand.minted}`;
      const model =
        spec.harness === "claude-sdk"
          ? { provider: "claude", id: spec.modelId }
          : spec.model;
      // The REAL scheduled claim, as both engines run it before registering.
      store.claimScope({
        id,
        harness: spec.harness,
        agentType: spec.agentType,
        ...(spec.scheduled
          ? {
              scheduled: {
                ...spec.scheduled,
                row: {
                  title: spec.title ?? "",
                  provider: model?.provider ?? "",
                  model: model?.id ?? "",
                  thinkingLevel: spec.thinkingLevel ?? "",
                  credentialProfileId: spec.credentialProfileId,
                },
              },
            }
          : {}),
      });
      stand.created.push({ spec, id });
      return lane.seed(id) as never;
    },
  };
});

useScheduledLaneHooks();

let projectSeq = 0;
function project(): string {
  projectSeq += 1;
  const id = `sched-project-${projectSeq}`;
  upsertProject({
    id,
    name: `Scheduled ${projectSeq}`,
    key: `SP${projectSeq}`,
  });
  return id;
}

function runtime(
  harness: "pi" | "claude-sdk",
  extra: Partial<ScheduledRuntime> = {},
): ScheduledRuntime {
  return {
    agentType: "assistant",
    harness,
    provider: harness === "pi" ? "openai-compatible" : "claude",
    modelId: harness === "pi" ? "chosen" : "sonnet",
    thinkingLevel: harness === "pi" ? "off" : "low",
    credentialProfileId: "profile-scheduled",
    source: { model: "explicit", thinkingLevel: "explicit", account: "pinned" },
    ...extra,
  };
}

/** A claimed new-session occurrence at DEC1 (`once` unless repeating). */
function newSession(
  opts: {
    projectId?: string;
    taskId?: string;
    once?: boolean;
  } = {},
): ScheduleOccurrenceRecord {
  const target: ScheduleNewSessionTarget = {
    kind: "newSession",
    agentType: "assistant",
    projectId: opts.projectId ?? project(),
    ...(opts.taskId ? { taskId: opts.taskId } : {}),
    runtime: {
      provider: "openai-compatible",
      modelId: "chosen",
      thinkingLevel: "off",
    },
  };
  const created = scheduleStore.create(
    {
      name: "Roadmap update",
      prompt: "Update the roadmap",
      timing: opts.once
        ? { kind: "once", date: "2027-12-01", time: "09:00", timeZone: "UTC" }
        : { kind: "daily", time: "09:00", timeZone: "UTC" },
      target,
      createdBy: { kind: "user" },
    },
    DEC1 - 60_000,
  );
  return claim(created.id);
}

function linked(occurrenceId: string): string | undefined {
  return scheduleStore.linkedSessionForOccurrence(occurrenceId);
}

/** Reset this file's stand-ins and the in-process start guard. */
function reset(): void {
  stand.created.length = 0;
  stand.runtime = undefined;
  setScheduledSessionStepHookForTests(undefined);
  forgetScheduledStartsForTests();
  forgetScheduledOpeningsForTests();
  vi.mocked(compaction.setSessionCompactionWindow).mockClear();
}

describe("startScheduledSession: a new-session occurrence starts once, in this process", () => {
  for (const harness of ["pi", "claude-sdk"] as const) {
    it(`${harness}: resolves, creates a top-level session with the claim, initializes once, attaches and sends the opening`, async () => {
      reset();
      const f = fixture();
      const projectId = project();
      const task = createTask({
        title: "Roadmap",
        status: "todo",
        projectId,
        source: { createdBy: "user" },
      });
      stand.runtime = () => runtime(harness, { compactionWindow: 120_000 });
      const o = newSession({ projectId, taskId: task.id });
      await startScheduledSession(o);
      assert.equal(stand.created.length, 1);
      const { spec, id: S } = stand.created[0]!;
      const made = spec as NewSession;
      assert.equal(made.harness, harness);
      if (made.harness === "claude-sdk")
        assert.ok(made.id, "Claude: a supplied id");
      else assert.equal("id" in made, false, "pi mints its own id");
      assert.equal(made.title, "Roadmap update — Wed 1 Dec");
      assert.equal(made.worktree, undefined);
      assert.equal(made.cwd, undefined);
      assert.equal(made.credentialProfileId, "profile-scheduled");
      assert.deepEqual(made.promptEvidence, { projectId });
      // The row and link were committed by the claim; scope is the user's.
      assert.equal(sessionStore.get(S)?.scope, "user");
      assert.equal(linked(o.id), S);
      // Initialized once: Project pinned, Task edges and nudge, the window.
      assert.equal(projectStore.sessionProjectOf(S), projectId);
      const taskEdges = outgoing(
        { type: "task", id: task.id },
        "context",
      ).filter((e) => e.toId === S);
      assert.equal(taskEdges.length, 1);
      assert.equal(
        (taskEdges[0]?.metadata as { origin?: string } | undefined)?.origin,
        "task-start",
      );
      assert.equal(readTask(task.id)?.status, "doing");
      assert.deepEqual(
        vi.mocked(compaction.setSessionCompactionWindow).mock.calls,
        [[S, 120_000, { spawn: "definition" }]],
      );
      // Attached and sent: `started`, keyed once.
      await until(() => row(o.id).state === "started");
      assert.equal(row(o.id).sessionId, S);
      assert.equal(keyed(S, o.id).length, 1);
      assert.equal(scheduleStore.owesTarget(S, openingsOwedInProcess), false);
      // A second call is a no-op.
      await startScheduledSession(o);
      assert.equal(stand.created.length, 1);
      await f.scheduler.wake(S);
      assert.equal(keyed(S, o.id).length, 1);
    });
  }

  it("IN1 a permanent refusal on a once Schedule fails it and leaves nothing owed", async () => {
    for (const reason of [
      'Agent "roadmap" was not found.',
      "“Scheduled” is disabled.",
    ]) {
      reset();
      fixture();
      stand.runtime = () => {
        throw new ScheduledRuntimeRefusedError(reason);
      };
      const o = newSession({ once: true });
      await startScheduledSession(o);
      assert.equal(row(o.id).state, "failed");
      assert.equal(row(o.id).error, reason);
      assert.equal(row(o.id).sessionId, undefined);
      assert.equal(stand.created.length, 0);
      assert.equal(linked(o.id), undefined);
      assert.ok(scheduleStore.get(o.scheduleId)?.doneAtMs !== undefined);
    }
  });

  it("IN1 D3: a Project or Task gone before creation fails with its own reason and creates nothing", async () => {
    reset();
    fixture();
    stand.runtime = () => runtime("pi");
    const gone = project();
    const o = newSession({ projectId: gone });
    deleteProject(gone);
    await startScheduledSession(o);
    assert.equal(row(o.id).state, "failed");
    assert.equal(row(o.id).error, `Project not found: ${gone}`);
    assert.equal(stand.created.length, 0);

    reset();
    stand.runtime = () => runtime("pi");
    const task = createTask({
      title: "Vanishing",
      status: "todo",
      source: { createdBy: "user" },
    });
    const t = newSession({ taskId: task.id });
    deleteTask(task.id);
    await startScheduledSession(t);
    assert.equal(row(t.id).state, "failed");
    assert.equal(row(t.id).error, `Task not found: ${task.id}`);
    assert.equal(stand.created.length, 0);
  });

  it("a resolved runtime whose definition turned developer, or names another persona, is refused before creation", async () => {
    reset();
    fixture();
    const agent = { name: "roadmap", persona: "developer" } as never;
    stand.runtime = () => runtime("pi", { agent });
    const o = newSession();
    await startScheduledSession(o);
    assert.equal(row(o.id).state, "failed");
    assert.match(row(o.id).error ?? "", /can't start developer sessions/);
    assert.equal(stand.created.length, 0);
  });

  it("IN2 an initialization error fails the start as interrupted, once, with no retry", async () => {
    reset();
    const f = fixture();
    const task = createTask({
      title: "Link fails",
      status: "todo",
      source: { createdBy: "user" },
    });
    stand.runtime = () => runtime("pi");
    setScheduledSessionStepHookForTests((step) => {
      if (step === "init:task") throw new Error("task link failed");
    });
    const o = newSession({ taskId: task.id });
    await startScheduledSession(o);
    const S = stand.created[0]?.id;
    assert.ok(S);
    assert.equal(row(o.id).state, "failed");
    assert.equal(row(o.id).error, SCHEDULE_INTERRUPTED_START_REASON);
    assert.equal(row(o.id).sessionId, S);
    assert.ok(sessionStore.get(S), "the row is kept");
    assert.equal(linked(o.id), S, "and linked");
    assert.equal(openingsOwedInProcess.has(o.id), false);
    assert.equal(scheduleStore.owesTarget(S, openingsOwedInProcess), false);
    await startScheduledSession(o);
    assert.equal(stand.created.length, 1, "never a second session");
    await f.scheduler.wake(S);
    assert.equal(drivers.get(S)?.promptTexts.length, 0);
    assert.equal(keyed(S, o.id).length, 0);
  });

  it("IN3 D3: a Project or Task deleted during initialization fails with its own reason", async () => {
    for (const step of ["init:project", "init:task"] as const) {
      reset();
      const f = fixture();
      const projectId = project();
      const task = createTask({
        title: "Deleted",
        status: "todo",
        projectId,
        source: { createdBy: "user" },
      });
      stand.runtime = () => runtime("pi");
      setScheduledSessionStepHookForTests((at) => {
        if (at !== step) return;
        if (step === "init:project") deleteProject(projectId);
        else deleteTask(task.id);
      });
      const o = newSession({ projectId, taskId: task.id });
      await startScheduledSession(o);
      const S = stand.created[0]?.id;
      assert.ok(S);
      assert.equal(row(o.id).state, "failed");
      assert.equal(
        row(o.id).error,
        step === "init:project"
          ? `Project not found: ${projectId}`
          : `Task not found: ${task.id}`,
      );
      assert.equal(row(o.id).sessionId, S);
      await f.scheduler.wake(S);
      assert.equal(keyed(S, o.id).length, 0);
    }
  });

  it("IN4 before admission, a running user turn holds the opening, which is sent once after it", async () => {
    reset();
    const f = fixture();
    stand.runtime = () => runtime("pi");
    let release: (() => void) | undefined;
    setScheduledSessionStepHookForTests((step) => {
      if (step !== "attached") return;
      const S = stand.created[0]!.id;
      const driver = drivers.get(S)!;
      release = holdTurn(driver);
      void promptRuntimeSession(driver, "U");
    });
    const o = newSession();
    await startScheduledSession(o);
    const S = stand.created[0]!.id;
    await until(() => drivers.get(S)!.isRunning);
    await f.scheduler.wake(S);
    assert.equal(row(o.id).state, "claimed");
    assert.equal(keyed(S, o.id).length, 0);
    release?.();
    await until(() => row(o.id).state === "started");
    assert.equal(keyed(S, o.id).length, 1);
  });

  it("IN5 killed after attach, before the append, the start fails as interrupted", async () => {
    reset();
    fixture();
    stand.runtime = () => runtime("pi");
    const offered: string[] = [];
    setScheduledSessionStepHookForTests((step) => {
      if (step !== "attached") return;
      // A restart right here: this process's records are gone, then boot.
      forgetScheduledAppendsForTests();
      forgetScheduledOpeningsForTests();
      recoverScheduledPromptsOnBoot((id) => offered.push(id));
    });
    const o = newSession();
    await startScheduledSession(o);
    const S = stand.created[0]!.id;
    assert.equal(row(o.id).state, "failed");
    assert.equal(row(o.id).error, SCHEDULE_INTERRUPTED_START_REASON);
    assert.equal(row(o.id).sessionId, S);
    assert.deepEqual(offered, []);
    assert.equal(drivers.get(S)?.promptTexts.length, 0);
    assert.equal(keyed(S, o.id).length, 0);
  });

  it("IN6 a newer claim or a disable during the start ends it without an opening", async () => {
    for (const end of ["supersede", "disable"] as const) {
      reset();
      const f = fixture();
      stand.runtime = () => runtime("pi");
      let scheduleId = "";
      setScheduledSessionStepHookForTests((step) => {
        if (step !== "created") return;
        if (end === "supersede")
          assert.ok(scheduleStore.claimDue(scheduleId, DEC2, GRACE).claimed);
        else scheduleStore.setEnabled(scheduleId, false, DEC1, GRACE);
      });
      const o = newSession();
      scheduleId = o.scheduleId;
      await startScheduledSession(o);
      const S = stand.created[0]!.id;
      assert.equal(
        row(o.id).state,
        end === "supersede" ? "superseded" : "withdrawn",
      );
      assert.ok(sessionStore.get(S), "kept");
      assert.equal(linked(o.id), S, "and linked");
      assert.equal(openingsOwedInProcess.has(o.id), false);
      await f.scheduler.wake(S);
      assert.equal(keyed(S, o.id).length, 0);
      assert.equal(drivers.get(S)?.promptTexts.length, 0);
    }
  });

  it("a claim lost before creation creates nothing and settles nothing", async () => {
    reset();
    fixture();
    stand.runtime = () => runtime("pi");
    let scheduleId = "";
    setScheduledSessionStepHookForTests((step) => {
      if (step === "admit")
        scheduleStore.setEnabled(scheduleId, false, DEC1, GRACE);
    });
    const o = newSession();
    scheduleId = o.scheduleId;
    await startScheduledSession(o);
    assert.equal(row(o.id).state, "withdrawn");
    assert.equal(stand.created.length, 0);
    assert.equal(linked(o.id), undefined);
  });
});
