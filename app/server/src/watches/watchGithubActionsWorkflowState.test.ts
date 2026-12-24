/**
 * A workflow Watch's saved state (`savedActionsWorkflowState` in
 * `watchGithubActionsWorkflow.ts`): the one strict read every check,
 * delivery, recovery, approval and projection runs first. An owed match
 * lives beside exactly the frozen evidence its check counted, and its
 * count, named runs, frequency and cursor agree with it; a settled match
 * carries none and stands on its own facts, whatever the cursor or the
 * frequency became since. Anything else is damage. Pure: no I/O.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubActionsWorkflowState.test.ts
 */
import { describe, expect, it } from "vitest";
import type { GithubActionsWorkflowWatchDefinition } from "../db/watchStore.ts";
import type { GithubWorkflowRun } from "../githubActionsWorkflowEvidence.ts";
import {
  actionsWorkflowClaimsOwed,
  githubActionsWorkflowObservation,
  publicActionsWorkflowProgress,
  savedActionsWorkflowState,
} from "./watchGithubActionsWorkflow.ts";
import { WatchGithubError } from "./watchGithub.ts";
import {
  advanceGithubWorkflowCursor,
  githubWorkflowBaseline,
} from "./watchGithubActionsWorkflowScan.ts";

const SESSION = "session-workflow-state";
const AT = 1_790_000_000_000;
const BATCH = "5b0c1a52-3f0e-4b8a-9d55-0f4c2c1d7e21";

const definition = (
  over: Partial<GithubActionsWorkflowWatchDefinition> = {},
): GithubActionsWorkflowWatchDefinition => ({
  name: "Deploy",
  source: {
    kind: "githubActionsWorkflow",
    repo: "acme/web",
    workflowFile: "deploy.yml",
    event: "completed",
  },
  reaction: { kind: "promptSession", prompt: "Check it." },
  frequency: "continuous",
  authority: { route: "local-pat", accountId: 42, login: "octo" },
  actionsWorkflowPin: {
    repositoryId: 41,
    repositoryNodeId: "R_kgDOState",
    workflowId: 3160,
    workflowNodeId: "W_kwDOState",
  },
  ...over,
});

function run(
  n: number,
  state: "waiting" | "failure" | "success" | "cancelled",
  attempt = 1,
): GithubWorkflowRun {
  const identity = {
    runNumber: n,
    runId: 70_000 + n,
    nodeId: `WFR_${n}`,
    attempt,
  };
  return state === "waiting"
    ? { ...identity, status: "waiting" }
    : { ...identity, status: "completed", conclusion: state };
}

const prefix = (runs: GithubWorkflowRun[]) => ({
  total: runs.length,
  pages: 1,
  runs,
  end: true,
});

/** A Watch's progress after the plan's two checks: baseline, then a match. */
function owedProgress(
  frequency: "once" | "continuous" = "continuous",
  event: "completed" | "failures" = "completed",
) {
  const start = githubWorkflowBaseline(
    prefix([run(8, "failure"), run(7, "waiting")]),
  );
  const step = advanceGithubWorkflowCursor(
    start,
    prefix([run(9, "cancelled"), run(8, "failure"), run(7, "failure")]),
    event,
  );
  if (step.kind !== "advanced") throw new Error("expected advanced");
  const source = { repo: "acme/web", workflowFile: "deploy.yml", event };
  const observation = githubActionsWorkflowObservation(source, frequency, step);
  return {
    cursor: observation.cursor,
    actionsWorkflowSessionId: SESSION,
    lastCheckedAtMs: AT,
    lastMatch: { id: BATCH, matchedAtMs: AT, ...observation.match! },
    delivery: { state: "pending", atMs: AT },
    actionsWorkflowOwed: observation.owed!,
  } as Record<string, unknown>;
}

const state = (
  progress: unknown,
  over: {
    state?: string;
    frequency?: "once" | "continuous";
    event?: "completed" | "failures";
    sessionId?: string;
  } = {},
) =>
  savedActionsWorkflowState({
    sessionId: over.sessionId ?? SESSION,
    state: (over.state ?? "active") as "active",
    definition: definition({
      frequency: over.frequency ?? "continuous",
      source: {
        kind: "githubActionsWorkflow",
        repo: "acme/web",
        workflowFile: "deploy.yml",
        event: over.event ?? "completed",
      },
    }),
    progress,
  });

const ok = (result: ReturnType<typeof state>) => !("error" in result);

describe("an owed match", () => {
  it("is read with its frozen evidence: all matches, the count and up to three examples highest first", () => {
    const progress = owedProgress();
    const result = state(progress);
    if ("error" in result) throw new Error("expected a state");
    expect(result.owed).toEqual([
      { runNumber: 9, runId: 70_009, attempt: 1, conclusion: "cancelled" },
      { runNumber: 7, runId: 70_007, attempt: 1, conclusion: "failure" },
    ]);
    expect(result.batch).toMatchObject({
      count: 2,
      actionsWorkflow: {
        runs: [
          { runNumber: 9, conclusion: "cancelled" },
          { runNumber: 7, conclusion: "failure" },
        ],
      },
    });
    expect(ok(state(progress, { state: "paused" }))).toBe(true);
    expect(
      ok(state({ ...progress, delivery: { state: "delivering", atMs: AT } })),
    ).toBe(true);
  });

  it("on a Once Watch names only the lowest run, counts one and keeps every match as evidence", () => {
    const progress = owedProgress("once");
    const result = state(progress, { frequency: "once" });
    if ("error" in result) throw new Error("expected a state");
    expect(result.batch).toMatchObject({
      count: 1,
      actionsWorkflow: { runs: [{ runNumber: 7 }] },
    });
    expect(result.owed).toHaveLength(2);
  });

  it.each<[string, (p: Record<string, unknown>) => void, object?]>([
    ["without its evidence", (p) => void delete p.actionsWorkflowOwed],
    [
      "with a count that disagrees",
      (p) => void ((p.lastMatch as Record<string, unknown>).count = 3),
    ],
    [
      "naming runs its evidence lacks",
      (p) =>
        void ((
          (p.lastMatch as Record<string, Record<string, unknown>>)
            .actionsWorkflow!.runs as Array<Record<string, unknown>>
        )[0]!.runNumber = 10),
    ],
    [
      "with evidence its cursor never saw",
      (p) =>
        void ((
          p.actionsWorkflowOwed as Array<Record<string, unknown>>
        )[0]!.attempt = 2),
    ],
    ["with evidence its filter rejects", () => {}, { event: "failures" }],
    ["under the other frequency", () => {}, { frequency: "once" }],
    [
      "matched at another time than its check",
      (p) => void (p.lastCheckedAtMs = AT + 1),
    ],
    [
      "beside a failed check",
      (p) => {
        p.failures = 1;
        p.checkError = "x";
      },
    ],
    ["on a completed Watch", () => {}, { state: "completed" }],
    ["on an expired Watch", () => {}, { state: "expired" }],
    [
      "bound to another session",
      (p) => void (p.actionsWorkflowSessionId = "x"),
    ],
    ["with no session binding", (p) => void delete p.actionsWorkflowSessionId],
    ["with an unknown key", (p) => void (p.actionsRunOwed = [])],
    [
      "with a run Watch's ref beside its own",
      (p) =>
        void ((p.lastMatch as Record<string, unknown>).actionsRun = {
          kind: "githubActionsRun",
        }),
    ],
  ])("%s is damage", (_name, edit, over = {}) => {
    const progress = structuredClone(owedProgress());
    edit(progress);
    expect(state(progress, over)).toEqual({ error: "progress" });
    expect(actionsWorkflowClaimsOwed(progress)).toBe(true);
  });
});

describe("a settled match", () => {
  const settled = (
    delivery: Record<string, unknown> = {
      state: "delivered",
      atMs: AT + 5,
    },
  ) => {
    const { actionsWorkflowOwed: _owed, ...progress } = owedProgress();
    return { ...progress, delivery };
  };

  const settledOnce = (
    delivery: Record<string, unknown> = {
      state: "delivered",
      atMs: AT + 5,
    },
  ) => {
    const { actionsWorkflowOwed: _owed, ...progress } = owedProgress("once");
    return { ...progress, delivery } as Record<string, any>;
  };

  it("carries no evidence and stands on its own facts, whatever the cursor or frequency became", () => {
    const progress = settled();
    expect(ok(state(progress))).toBe(true);
    // A Continuous Watch edited to Once after its delivery.
    expect(ok(state(progress, { frequency: "once" }))).toBe(true);
    // A later check moved the cursor on: the settled match is unchanged.
    const later = githubWorkflowBaseline(prefix([run(20, "success")]));
    expect(
      ok(
        state({
          ...progress,
          cursor: { actionsWorkflow: later },
          lastCheckedAtMs: AT + 99,
        }),
      ),
    ).toBe(true);
    expect(actionsWorkflowClaimsOwed(progress)).toBe(false);
    expect(
      ok(
        state({
          ...progress,
          actionsWorkflowOwed: owedProgress().actionsWorkflowOwed,
        }),
      ),
    ).toBe(false);
  });

  it("completes only a Once Watch, never by expiry", () => {
    const once = settledOnce();
    expect(ok(state(once, { state: "completed", frequency: "once" }))).toBe(
      true,
    );
    expect(ok(state(once, { state: "completed" }))).toBe(false);
    const expired = settledOnce({ state: "expired", atMs: AT + 5 });
    expect(ok(state(expired, { state: "expired", frequency: "once" }))).toBe(
      true,
    );
    expect(ok(state(expired, { state: "completed", frequency: "once" }))).toBe(
      false,
    );
  });
});

describe("a Watch without a match", () => {
  const fresh = () => ({
    cursor: { actionsWorkflow: { page: [], tracked: [] } },
    actionsWorkflowSessionId: SESSION,
    lastCheckedAtMs: AT,
  });

  it("is a baseline, never completed, never with evidence or a retry deadline", () => {
    expect(ok(state(fresh()))).toBe(true);
    expect(ok(state(fresh(), { state: "completed", frequency: "once" }))).toBe(
      false,
    );
    expect(ok(state({ ...fresh(), actionsWorkflowOwed: [] }))).toBe(false);
    expect(ok(state({ ...fresh(), deliveryRetryAtMs: AT }))).toBe(false);
  });

  it.each<[string, unknown]>([
    ["no progress", undefined],
    ["progress that is not an object", "x"],
    [
      "another kind's cursor",
      { ...fresh(), cursor: { actionsRun: { attempt: 1 } } },
    ],
    [
      "a cursor whose runs go up",
      {
        ...fresh(),
        cursor: {
          actionsWorkflow: {
            page: [
              {
                runNumber: 1,
                runId: 1,
                nodeId: "a",
                attempt: 1,
                status: "waiting",
              },
              {
                runNumber: 2,
                runId: 2,
                nodeId: "b",
                attempt: 1,
                status: "waiting",
              },
            ],
            tracked: [],
          },
        },
      },
    ],
    ["a check error without a count", { ...fresh(), checkError: "x" }],
  ])("with %s is damage", (_name, progress) => {
    expect(state(progress)).toEqual({ error: "progress" });
  });
});

it("a public projection shows the match and never the cursor, evidence or binding", () => {
  const progress = owedProgress();
  const shown = JSON.stringify(
    publicActionsWorkflowProgress({
      sessionId: SESSION,
      state: "active",
      definition: definition(),
      progress,
    } as unknown as Parameters<typeof publicActionsWorkflowProgress>[0]),
  );
  for (const hidden of [
    "cursor",
    "actionsWorkflowOwed",
    "actionsWorkflowSessionId",
    "WFR_",
    SESSION,
  ])
    expect(shown).not.toContain(hidden);
  expect(shown).toContain('"count":2');
});

/**
 * The progress of a Watch whose first check, from an empty baseline, read
 * runs `from` down to `to`: `waiting` names the runs still unfinished, every
 * other one failed. Owed, matched at `AT`.
 */
function deepOwed(
  from: number,
  to: number,
  waiting: (n: number) => boolean,
  frequency: "once" | "continuous" = "continuous",
): Record<string, any> {
  const runs: GithubWorkflowRun[] = [];
  for (let n = from; n >= to; n--)
    runs.push(run(n, waiting(n) ? "waiting" : "failure"));
  const step = advanceGithubWorkflowCursor(
    githubWorkflowBaseline(prefix([])),
    {
      total: runs.length,
      pages: Math.ceil(runs.length / 100),
      runs,
      end: true,
    },
    "failures",
  );
  if (step.kind !== "advanced")
    throw new Error(`expected advanced: ${step.kind}`);
  const observation = githubActionsWorkflowObservation(
    { repo: "acme/web", workflowFile: "deploy.yml", event: "failures" },
    frequency,
    step,
  );
  return {
    cursor: observation.cursor,
    actionsWorkflowSessionId: SESSION,
    lastCheckedAtMs: AT,
    lastMatch: { id: BATCH, matchedAtMs: AT, ...observation.match! },
    delivery: { state: "pending", atMs: AT },
    actionsWorkflowOwed: observation.owed!,
  };
}

const failures = (
  progress: unknown,
  over: { state?: string; frequency?: "once" | "continuous" } = {},
) => state(progress, { event: "failures", ...over });

describe("owed evidence and its checkpoint are the facts of one scan (F008)", () => {
  const deep = (frequency: "once" | "continuous") =>
    deepOwed(106, 1, (n) => n === 2, frequency);

  it.each(["once", "continuous"] as const)(
    "control: a %s batch found two pages deep, #2 still followed, is whole",
    (frequency) => {
      const progress = deep(frequency);
      expect(progress.cursor.actionsWorkflow.tracked).toEqual([
        expect.objectContaining({ runNumber: 2, status: "waiting" }),
      ]);
      expect(progress.actionsWorkflowOwed.at(-1)).toMatchObject({
        runNumber: 1,
      });
      expect(ok(failures(progress, { frequency }))).toBe(true);
    },
  );

  it.each(
    (["once", "continuous"] as const).flatMap((frequency) =>
      (["number", "ID", "number and ID"] as const).map(
        (field) => [frequency, field] as const,
      ),
    ),
  )(
    "a %s batch owing an off-page completion with the followed waiting run's %s is damage",
    (frequency, field) => {
      const progress = deep(frequency);
      const change = (item: Record<string, any>) => {
        if (field.includes("number")) item.runNumber = 2;
        if (field.includes("ID")) item.runId = 70_002;
      };
      change(progress.actionsWorkflowOwed.at(-1));
      if (frequency === "once")
        change(progress.lastMatch.actionsWorkflow.runs[0]);
      expect(failures(progress, { frequency })).toEqual({ error: "progress" });
      // Pending or delivering, active or paused: the same damage.
      progress.delivery.state = "delivering";
      expect(failures(progress, { frequency, state: "paused" })).toEqual({
        error: "progress",
      });
    },
  );

  /**
   * 1,000 runs #1001-#2: #1001-#902 on the first page, #901-#3 followed
   * while waiting and #2 owed below them, exactly 1,000 distinct runs.
   */
  const limit = (frequency: "once" | "continuous") =>
    deepOwed(1001, 2, (n) => n <= 901 && n >= 3, frequency);

  it.each(["once", "continuous"] as const)(
    "control: a %s batch of exactly 1,000 distinct runs, its first-page completions counted once, is whole",
    (frequency) => {
      const progress = limit(frequency);
      const { page, tracked } = progress.cursor.actionsWorkflow;
      expect([page.length, tracked.length]).toEqual([100, 899]);
      expect(progress.actionsWorkflowOwed).toHaveLength(101);
      expect(ok(failures(progress, { frequency }))).toBe(true);
    },
  );

  it.each(["once", "continuous"] as const)(
    "a %s batch owing one more distinct run than one scan can read is damage, though each part fits",
    (frequency) => {
      const progress = limit(frequency);
      const extra = {
        runNumber: 1,
        runId: 70_001,
        attempt: 1,
        conclusion: "failure",
      };
      progress.actionsWorkflowOwed.push(extra);
      if (frequency === "once")
        progress.lastMatch.actionsWorkflow.runs = [extra];
      else progress.lastMatch.count += 1;
      expect(failures(progress, { frequency })).toEqual({ error: "progress" });
    },
  );
});

describe("a completed Once Watch's match is its final check's (F011)", () => {
  /** A Once match of #7, settled: the Watch completed. */
  const completed = () => {
    const { actionsWorkflowOwed: _owed, ...progress } = owedProgress("once");
    return {
      ...progress,
      delivery: { state: "delivered", atMs: AT + 5 },
    } as Record<string, any>;
  };
  const done = (progress: unknown) =>
    state(progress, { state: "completed", frequency: "once" });

  it("control: its match on the first page, or below a full one, is whole", () => {
    expect(ok(done(completed()))).toBe(true);
    const deep = deepOwed(106, 1, (n) => n === 2, "once");
    delete deep.actionsWorkflowOwed;
    deep.delivery = { state: "delivered", atMs: AT + 5 };
    expect(deep.lastMatch.actionsWorkflow.runs).toEqual([
      expect.objectContaining({ runNumber: 1 }),
    ]);
    expect(
      ok(
        state(deep, {
          state: "completed",
          frequency: "once",
          event: "failures",
        }),
      ),
    ).toBe(true);
  });

  it.each<[string, (progress: Record<string, any>) => void]>([
    [
      "another run ID",
      (p) => void (p.lastMatch.actionsWorkflow.runs[0].runId = 70_099),
    ],
    [
      "another run number",
      (p) => void (p.lastMatch.actionsWorkflow.runs[0].runNumber = 6),
    ],
    [
      "another attempt",
      (p) => void (p.lastMatch.actionsWorkflow.runs[0].attempt = 2),
    ],
    [
      "its only first-page row gone",
      (p) =>
        void (p.cursor.actionsWorkflow.page =
          p.cursor.actionsWorkflow.page.filter(
            (mark: { runNumber: number }) => mark.runNumber !== 7,
          )),
    ],
    [
      "its run waiting again",
      (p) => {
        const mark = p.cursor.actionsWorkflow.page.find(
          (item: { runNumber: number }) => item.runNumber === 7,
        );
        mark.status = "waiting";
        delete mark.conclusion;
      },
    ],
    ["a later check time", (p) => void (p.lastCheckedAtMs = AT + 60_000)],
    ["a count of two", (p) => void (p.lastMatch.count = 2)],
    [
      "a failed check beside it",
      (p) => {
        p.failures = 1;
        p.checkError = new WatchGithubError("throttled").message;
      },
    ],
  ])("one with %s is damage", (_name, edit) => {
    const progress = completed();
    edit(progress);
    expect(done(progress)).toEqual({ error: "progress" });
  });

  it("control: an active or paused Once Watch, edited from Continuous after a batch of two settled, is checked again later and stays whole", () => {
    const { actionsWorkflowOwed: _owed, ...progress } = owedProgress();
    const later = {
      ...progress,
      delivery: { state: "delivered", atMs: AT + 5 },
      lastCheckedAtMs: AT + 60_000,
    };
    for (const watchState of ["active", "paused"])
      expect(ok(state(later, { state: watchState, frequency: "once" }))).toBe(
        true,
      );
  });
});
