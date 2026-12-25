/**
 * Workflow Watch facts that must belong together (`docs/watches.md`): the
 * owed evidence and the checkpoint of the one scan that found it, the hold a
 * late throttle leaves, and the delivery chosen for that checkpoint. The
 * production poller and delivery scheduler run against temporary SQLite, a
 * fake session runtime and a stubbed GitHub REST API on the local PAT route
 * (`test/githubWorkflowWatchFake.ts`). Saved rows are rewritten with raw SQL,
 * as a restore or another writer could, so no revision moves with them. No
 * live GitHub, credentials or model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubActionsWorkflowFences.test.ts
 */
import type { GithubActionsWorkflowEvent } from "@assistant/shared/watches";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  isGithubActionsWorkflowWatch,
  watchStore,
  type GithubActionsWorkflowWatchCursor,
} from "../db/watchStore.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import { SessionBusyError } from "../session/runtime/errors.ts";
import {
  finishedRun,
  installWorkflowGithub,
  runIdOf,
  runRange,
  runsPage,
  waitingRun,
  WORKFLOW_FILE,
  WORKFLOW_PATH,
  WORKFLOW_TOKEN,
  type FakeWorkflowGithub,
} from "../test/githubWorkflowWatchFake.ts";
import { fakeHub } from "../test/scheduledPromptSeams.ts";
import {
  fixture,
  until,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
import { changeWatch } from "./watchCommands.ts";
import { recoverWatchDeliveries } from "./watchDelivery.ts";
import {
  GITHUB_WATCH_INTERVAL_MS,
  resetGithubWatchCooldown,
} from "./watchGithubPolling.ts";
import { makeWatchPoller } from "./watchPolling.ts";

vi.mock("../hub.ts", async () =>
  (await import("../test/scheduledPromptSeams.ts")).hubMock(),
);
vi.mock("../harnesses/models.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).modelsMock(await load()),
);
vi.mock("../webPush.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).webPushMock(await load()),
);
vi.mock("../stateTopics.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).stateTopicsMock(
    await load(),
  ),
);

/**
 * A stand-in runtime turn while `turn.fn` is set: it gets the delivery's
 * options and returns what the turn did, as a receipt like the real one, a
 * promise that carries `append` and `boundOutcome`. Unset, the real runtime.
 */
const turn = vi.hoisted(() => ({
  fn: undefined as
    | ((options: { admit?: () => void }) => {
        append: boolean;
        stopReason: "end" | "aborted" | "error";
      })
    | undefined,
}));
vi.mock("../session/runtimePrompt.ts", async (load) => {
  const real = await load<typeof import("../session/runtimePrompt.ts")>();
  return {
    ...real,
    promptRuntimeSession: (
      ...args: Parameters<typeof real.promptRuntimeSession>
    ) => {
      if (!turn.fn) return real.promptRuntimeSession(...args);
      try {
        const done = turn.fn(args[2] ?? {});
        return Object.assign(Promise.resolve(), {
          append: done.append,
          boundOutcome: { stopReason: done.stopReason },
        });
      } catch (error) {
        return Promise.reject(error);
      }
    },
  };
});

useScheduledLaneHooks();

let now: number;
let github: FakeWorkflowGithub;
const signal = () => new AbortController().signal;

beforeEach(async () => {
  // The user's own create checks the session against the real public session
  // list: lend this file's hub stand-in the real hub's list.
  const real = await vi.importActual<typeof import("../hub.ts")>("../hub.ts");
  Object.assign(fakeHub, {
    listSessions: real.hub.listSessions.bind(real.hub),
  });
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  resetGithubWatchCooldown();
  updateGithubSettings({ enabled: true, token: WORKFLOW_TOKEN });
  github = installWorkflowGithub();
  now = Date.now();
});

afterEach(() => {
  turn.fn = undefined;
  delete (fakeHub as { listSessions?: unknown }).listSessions;
  vi.unstubAllGlobals();
  resetGithubWatchCooldown();
});

function plainSession(): string {
  const id = `s-${Math.random().toString(36).slice(2)}`;
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "GitHub workflow session",
    messageCount: 1,
  });
  return id;
}

/** Create a workflow Watch by hand, as the session's own connection would. */
async function create(
  sessionId: string,
  event: GithubActionsWorkflowEvent,
  frequency: "once" | "continuous",
): Promise<string> {
  sessionStore.upsert({
    id: sessionId,
    harness: "pi",
    agentType: sessionStore.get(sessionId)?.agentType ?? "developer",
    title: "GitHub workflow session",
    messageCount: 1,
  });
  await changeWatch(
    {
      kind: "create",
      source: "githubActionsWorkflow",
      sessionId,
      name: `${event} ${frequency}`,
      prompt: `Check ${event} ${frequency}.`,
      repo: "acme/web",
      workflowFile: WORKFLOW_FILE,
      event,
      frequency,
    },
    () => true,
  );
  const id = watchStore.forSession(sessionId).at(-1)!.id;
  now = Math.max(now, Date.now());
  return id;
}

const row = (id: string) => {
  const found = watchStore.get(id)!;
  if (!isGithubActionsWorkflowWatch(found))
    throw new Error("Expected a workflow Watch");
  return found;
};
const cursorOf = (id: string) =>
  (row(id).progress.cursor as GithubActionsWorkflowWatchCursor).actionsWorkflow;
const owed = (id: string) => {
  const state = watchStore.get(id)?.progress.delivery?.state;
  return state === "pending" || state === "delivering";
};
const raw = (id: string) =>
  getDb()
    .prepare(
      "SELECT definition_json, progress_json, revision, next_check_at_ms FROM session_watches WHERE id = ?",
    )
    .get(id) as {
    definition_json: string;
    progress_json: string;
    revision: number;
    next_check_at_ms: number;
  };

type Saved = Record<string, any>;

/**
 * Rewrite a Watch's saved progress (and definition) in place, as a restore
 * or another writer could: no revision or generation moves with it.
 */
function rewrite(
  id: string,
  edit: (progress: Saved, definition: Saved) => void,
): void {
  const before = raw(id);
  const progress = JSON.parse(before.progress_json) as Saved;
  const definition = JSON.parse(before.definition_json) as Saved;
  edit(progress, definition);
  getDb()
    .prepare(
      "UPDATE session_watches SET progress_json = ?, definition_json = ? WHERE id = ?",
    )
    .run(JSON.stringify(progress), JSON.stringify(definition), id);
}

const pause = (id: string) => {
  const current = row(id);
  watchStore.save(current, {
    ...current,
    state: "paused",
    generation: current.generation + 1,
  });
};

async function tick(): Promise<void> {
  await makeWatchPoller({ now: () => now }).tick(signal());
}

async function next(step = GITHUB_WATCH_INTERVAL_MS): Promise<void> {
  now += step;
  github.calls = [];
  await tick();
}

/** Settle whatever delivery work a wake queued. */
async function settled(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

const throttle = () =>
  new Response("{}", { status: 429, headers: { "retry-after": "3600" } });

/**
 * A Watch from an empty baseline whose first check found runs #106 to #1,
 * #2 still waiting: owed with 105 completions, its first page #106-#7, #2
 * tracked and #6-#3 and #1 owed below the page. Its session is open again.
 */
async function deepBatch(
  f: ReturnType<typeof fixture>,
  frequency: "once" | "continuous" = "continuous",
): Promise<string> {
  const id = await create(f.id, "failures", frequency);
  sessionStore.setArchived(f.id, true);
  github.runs = runRange(106, 1, (n) =>
    n === 2 ? waitingRun() : finishedRun("failure"),
  );
  await next();
  expect(owed(id)).toBe(true);
  expect(cursorOf(id).tracked.map((mark) => mark.runNumber)).toEqual([2]);
  sessionStore.setArchived(f.id, false);
  github.calls = [];
  return id;
}

describe("owed evidence must be the facts of one scan (F008)", () => {
  it.each([
    ["once", "a completion numbered as the tracked waiting run"],
    ["continuous", "a completion numbered as the tracked waiting run"],
    ["once", "a completion with the tracked waiting run's ID"],
    ["continuous", "a completion with the tracked waiting run's ID"],
  ] as const)(
    "a %s Watch owing %s is refused before the account proof: no read, prompt or write, and a healthy sibling still delivers",
    async (frequency, damage) => {
      const f = fixture();
      const id = await deepBatch(f, frequency);
      const sibling = await create(f.id, "failures", "continuous");
      sessionStore.setArchived(f.id, true);
      github.runs.set(107, finishedRun("failure"));
      await next();
      expect(owed(sibling)).toBe(true);
      sessionStore.setArchived(f.id, false);
      rewrite(id, (progress) => {
        const tail = progress.actionsWorkflowOwed.at(-1);
        expect(tail.runNumber).toBe(1);
        const selected = progress.lastMatch.actionsWorkflow.runs.at(-1);
        const change = (run: Saved) => {
          if (damage.includes("numbered")) run.runNumber = 2;
          else run.runId = runIdOf(2);
        };
        change(tail);
        if (frequency === "once") change(selected);
      });
      const before = raw(id);
      github.calls = [];
      await f.scheduler.wake(f.id);
      await until(() => !owed(sibling));
      await settled();
      expect(github.calls).toEqual(["/user"]);
      expect(f.driver.promptTexts).toHaveLength(1);
      expect(f.driver.promptTexts[0]).toContain('"runNumber":107');
      expect(raw(id)).toEqual(before);
      expect(watchStore.summary(id)?.checkError).toBeTruthy();
      expect(watchStore.summary(id)?.lastMatch).toBeUndefined();
    },
  );

  it.each(["once", "continuous"] as const)(
    "control: a valid deep %s batch delivers once, proving only the account",
    async (frequency) => {
      const f = fixture();
      const id = await deepBatch(f, frequency);
      await f.scheduler.wake(f.id);
      await until(() => !owed(id));
      expect(github.calls).toEqual(["/user"]);
      expect(f.driver.promptTexts).toHaveLength(1);
    },
  );

  it.each([
    ["a completion numbered as the tracked run", "present"],
    ["a completion numbered as the tracked run", "absent"],
    ["a completion numbered as the tracked run", "unknown"],
    ["a completion with the tracked run's ID", "present"],
    ["a completion with the tracked run's ID", "absent"],
    ["a completion with the tracked run's ID", "unknown"],
    ["nothing", "present"],
    ["nothing", "absent"],
    ["nothing", "unknown"],
  ] as const)(
    "recovery of a delivering batch owing %s with %s admission evidence",
    async (damage, evidence) => {
      const f = fixture();
      const id = await deepBatch(f);
      rewrite(id, (progress) => {
        progress.delivery.state = "delivering";
        const tail = progress.actionsWorkflowOwed.at(-1);
        if (damage.includes("numbered")) tail.runNumber = 2;
        else if (damage.includes("ID")) tail.runId = runIdOf(2);
      });
      closeDb();
      const before = raw(id);
      let lookups = 0;
      recoverWatchDeliveries(() => {
        lookups++;
        return evidence;
      });
      if (damage === "nothing") {
        expect(lookups).toBe(1);
        expect(row(id).progress.delivery?.state).toBe(
          evidence === "present"
            ? "interrupted"
            : evidence === "unknown"
              ? "uncertain"
              : "pending",
        );
        return;
      }
      expect({ lookups, after: raw(id) }).toEqual({
        lookups: 0,
        after: before,
      });
    },
  );
});

describe("a late throttle holds only the same checkpoint and owed facts (F009)", () => {
  it.each(
    [WORKFLOW_PATH, "/user", runsPage(1)].flatMap((path) =>
      (["checkpoint", "pause", "pin"] as const).map(
        (change) => [path, change] as const,
      ),
    ),
  )("a check throttled at %s after a %s change", async (path, change) => {
    github.runs.set(1, waitingRun());
    const id = await create(plainSession(), "failures", "continuous");
    let saved: ReturnType<typeof raw> | undefined;
    github.override = (pathname, page) => {
      const at = page === undefined ? pathname : runsPage(page);
      if (at !== path || saved) return undefined;
      if (change === "pause") pause(id);
      else
        rewrite(id, (progress, definition) => {
          if (change === "checkpoint")
            progress.cursor.actionsWorkflow.page[0].attempt++;
          else definition.actionsWorkflowPin.workflowId++;
        });
      saved = raw(id);
      return throttle();
    };
    await next();
    expect(saved).toBeDefined();
    if (change === "pause") {
      // The same checkpoint, paused: the throttle's deadline holds it.
      expect(row(id).nextCheckAtMs).toBeGreaterThan(now);
    } else {
      expect(raw(id)).toEqual(saved);
    }
    expect(watchStore.summary(id)?.checkError).toBeUndefined();
    // The cooldown itself binds every automatic read meanwhile.
    await next();
    expect(github.calls).toEqual([]);
  });

  it.each([
    "a private fourth completion",
    "an off-page completion",
    "the checkpoint",
    "a pause",
    "the workflow pin",
  ] as const)(
    "a delivery throttled at its account proof after a change to %s",
    async (change) => {
      const f = fixture();
      const id = await deepBatch(f);
      let saved: ReturnType<typeof raw> | undefined;
      github.override = (pathname) => {
        if (pathname !== "/user" || saved) return undefined;
        if (change === "a pause") pause(id);
        else
          rewrite(id, (progress, definition) => {
            const owedRuns = progress.actionsWorkflowOwed;
            if (change === "a private fourth completion") {
              expect(owedRuns[3].runNumber).toBe(103);
              owedRuns[3].attempt++;
              progress.cursor.actionsWorkflow.page[3].attempt++;
            } else if (change === "an off-page completion")
              owedRuns.at(-1).attempt++;
            else if (change === "the checkpoint")
              progress.cursor.actionsWorkflow.tracked[0].attempt++;
            else definition.actionsWorkflowPin.workflowId++;
          });
        saved = raw(id);
        return throttle();
      };
      await f.scheduler.wake(f.id);
      await until(() => !!saved);
      await settled();
      expect(f.driver.promptTexts).toHaveLength(0);
      const after = raw(id);
      if (change === "a pause") {
        expect(row(id).progress.deliveryRetryAtMs).toBeGreaterThan(Date.now());
        expect(after.revision).toBe(saved!.revision + 1);
      } else expect(after).toEqual(saved);
      expect(watchStore.summary(id)?.checkError).toBeUndefined();
    },
  );
});

describe("a delivery belongs to the checkpoint it was chosen with (F010)", () => {
  const bump = (id: string) =>
    rewrite(id, (progress) => {
      progress.cursor.actionsWorkflow.tracked[0].attempt++;
    });

  it.each([
    ["a successful account proof", undefined],
    ["an account proof answered 500", 500],
    ["an account proof with no core requests left", 403],
  ] as const)(
    "a tracked attempt changed during %s sends no prompt and writes nothing",
    async (_name, status) => {
      const f = fixture();
      const id = await deepBatch(f);
      let saved: ReturnType<typeof raw> | undefined;
      github.override = (pathname) => {
        if (pathname !== "/user" || saved) return undefined;
        bump(id);
        saved = raw(id);
        if (status === 500) return new Response("{}", { status: 500 });
        if (status === 403)
          return new Response("{}", {
            status: 403,
            headers: { "x-ratelimit-remaining": "0" },
          });
        return undefined;
      };
      await f.scheduler.wake(f.id);
      await until(() => !!saved);
      await settled();
      expect(f.driver.promptTexts).toHaveLength(0);
      expect(raw(id)).toEqual(saved);
    },
  );

  it("control: an unchanged checkpoint answered 500 stays owed with a retry", async () => {
    const f = fixture();
    const id = await deepBatch(f);
    github.override = (pathname) =>
      pathname === "/user" ? new Response("{}", { status: 500 }) : undefined;
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.deliveryRetryAtMs !== undefined);
    expect(row(id).progress.delivery?.state).toBe("pending");
  });

  type Window = "admission" | "end" | "aborted" | "error" | "no append";
  const windows: Window[] = [
    "admission",
    "end",
    "aborted",
    "error",
    "no append",
  ];

  it.each(
    windows.flatMap((window) =>
      (["the checkpoint", "nothing", "a pause"] as const).map(
        (change) => [window, change] as const,
      ),
    ),
  )("a turn whose %s window sees a change to %s", async (window, change) => {
    const f = fixture();
    const id = await deepBatch(f);
    let seen: ReturnType<typeof raw> | undefined;
    let admitted = false;
    const edit = () => {
      if (change === "the checkpoint") bump(id);
      else if (change === "a pause") pause(id);
      seen = raw(id);
    };
    turn.fn = (options) => {
      if (window === "admission") edit();
      options.admit?.();
      admitted = true;
      if (window !== "admission") edit();
      if (window === "no append") throw new Error("The turn never started.");
      return {
        append: true,
        stopReason: window === "admission" ? "end" : window,
      };
    };
    await f.scheduler.wake(f.id);
    await until(() => !!seen);
    await settled();
    const current = row(id);
    if (change === "the checkpoint") {
      expect(admitted).toBe(window !== "admission");
      expect(raw(id)).toEqual(seen);
      return;
    }
    if (change === "a pause" && window === "admission") {
      // Paused before admission: the turn is held and the match stays owed.
      expect(admitted).toBe(false);
      expect([current.state, current.progress.delivery?.state]).toEqual([
        "paused",
        "pending",
      ]);
      return;
    }
    expect(current.progress.delivery?.state).toBe(
      window === "aborted"
        ? "interrupted"
        : window === "error"
          ? "failed"
          : window === "no append"
            ? "pending"
            : "delivered",
    );
    if (change === "a pause" && window !== "admission")
      expect(current.state).toBe("paused");
  });

  it.each(["the checkpoint", "nothing"] as const)(
    "a busy session after admission, with a change to %s",
    async (change) => {
      const f = fixture();
      const id = await deepBatch(f);
      let seen: ReturnType<typeof raw> | undefined;
      turn.fn = (options) => {
        options.admit?.();
        if (change === "the checkpoint") bump(id);
        seen = raw(id);
        throw new SessionBusyError(f.id);
      };
      await f.scheduler.wake(f.id);
      await until(() => !!seen);
      await settled();
      if (change === "the checkpoint") expect(raw(id)).toEqual(seen);
      else expect(row(id).progress.delivery?.state).toBe("pending");
    },
  );
});

describe("catch-up after a pause reaches the checkpoint; a retry deeper than the newest 100 counts only once followed (F012)", () => {
  it.each([
    [true, 2],
    [true, 3],
    [false, 2],
    [false, 3],
  ] as const)(
    "#1's retry seen waiting: %s; after a pause #1 fails at position 101 on attempt %i",
    async (seen, attempt) => {
      github.runs.set(1, finishedRun("success"));
      const id = await create(plainSession(), "failures", "continuous");
      if (seen) github.runs.set(1, waitingRun(2));
      await next();
      expect(cursorOf(id).page[0]).toMatchObject(
        seen
          ? { runNumber: 1, attempt: 2, status: "waiting" }
          : { runNumber: 1, attempt: 1, status: "completed" },
      );
      expect(row(id).progress.lastMatch).toBeUndefined();
      const base = row(id);
      watchStore.save(base, { ...base, state: "paused" });
      // Attempt 3, when asked, replaces the followed attempt 2 unseen.
      github.runs = runRange(101, 1, (n) =>
        n === 1 ? finishedRun("failure", attempt) : finishedRun("success"),
      );
      const paused = row(id);
      watchStore.save(paused, { ...paused, state: "active" });
      sessionStore.setArchived(row(id).sessionId, true);
      await next();
      expect(github.calls).toEqual([
        "/user",
        WORKFLOW_PATH,
        runsPage(1),
        runsPage(2),
      ]);
      expect(row(id).progress.checkError).toBeUndefined();
      const match = row(id).progress.lastMatch as
        | {
            count: number;
            actionsWorkflow: {
              runs: Array<{ runNumber: number; attempt: number }>;
            };
          }
        | undefined;
      // Followed, its latest attempt counts wherever it finishes; last seen
      // finished, a retry first seen at 101 is not picked up.
      expect(
        match && [
          match.count,
          match.actionsWorkflow.runs.map((run) => [run.runNumber, run.attempt]),
        ],
      ).toEqual(seen ? [1, [[1, attempt]]] : undefined);
    },
  );

  it.each([false, true])(
    "a paused Watch with only #1 finished counts #2 two pages deep after #2-#102 (rerun of #1 too: %s)",
    async (rerun) => {
      github.runs.set(1, finishedRun("success"));
      const id = await create(plainSession(), "completed", "continuous");
      const base = row(id);
      watchStore.save(base, { ...base, state: "paused" });
      github.runs = runRange(102, 1, (n) =>
        n === 1
          ? finishedRun("success", rerun ? 2 : 1)
          : n === 2
            ? finishedRun("failure")
            : waitingRun(),
      );
      const paused = row(id);
      watchStore.save(paused, { ...paused, state: "active" });
      sessionStore.setArchived(row(id).sessionId, true);
      await next();
      expect(github.calls).toEqual([
        "/user",
        WORKFLOW_PATH,
        runsPage(1),
        runsPage(2),
      ]);
      const match = row(id).progress.lastMatch as {
        count: number;
        actionsWorkflow: {
          runs: Array<{ runNumber: number; attempt: number }>;
        };
      };
      expect(match.count).toBe(1);
      expect(match.actionsWorkflow.runs).toEqual([
        expect.objectContaining({ runNumber: 2, attempt: 1 }),
      ]);
    },
  );
});
