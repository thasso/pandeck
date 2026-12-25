/**
 * GitHub Actions workflow Watches end to end (`docs/watches.md`): temporary
 * SQLite, direct creation, the production poller and delivery scheduler, a
 * fake session runtime and a stubbed GitHub REST API on the local PAT route
 * (`test/githubWorkflowWatchFake.ts`), counted at `fetch`. Setup saves a
 * silent baseline; each check reads one workflow once for every compatible
 * Watch of it, as deep as the deepest still undecided one needs, and each
 * Watch judges its own prefix by its own cursor and filter. A match is
 * committed with its cursor, frozen evidence and history before any wake,
 * owes one turn and proves only the account at delivery. No live GitHub,
 * credentials or model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubActionsWorkflowFlow.test.ts
 */
import type {
  GithubActionsWorkflowEvent,
  GithubActionsWorkflowRunRef,
} from "@assistant/shared/watches";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  isGithubActionsWorkflowWatch,
  watchStore,
  type GithubActionsWorkflowWatchCursor,
} from "../db/watchStore.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import {
  finishedRun,
  installWorkflowGithub,
  runIdOf,
  runRange,
  runsPage,
  SETUP_READS,
  waitingRun,
  WORKFLOW_FILE,
  WORKFLOW_PATH,
  WORKFLOW_REPO_NODE,
  WORKFLOW_NODE,
  WORKFLOW_SENTINEL,
  WORKFLOW_TOKEN,
  type FakeWorkflowGithub,
} from "../test/githubWorkflowWatchFake.ts";
import { expectNoPrivateValues } from "../test/privateValues.ts";
import { userEntries } from "../test/scheduledOccurrenceReads.ts";
import { fakeHub } from "../test/scheduledPromptSeams.ts";
import {
  fixture,
  until,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
import { changeWatch } from "./watchCommands.ts";
import { recoverWatchDeliveries } from "./watchDelivery.ts";
import { WATCH_DELIVERY_REASONS } from "./watchDeliveryReasons.ts";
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

useScheduledLaneHooks();

/** What a summary, list, history, origin or prompt must never show. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "actionsWorkflowPin",
    "actionsWorkflowOwed",
    "actionsWorkflowSessionId",
    "nodeId",
    "repositoryId",
    "repositoryNodeId",
    "workflowId",
    "workflowNodeId",
    "cursor",
  ],
  texts: [
    WORKFLOW_REPO_NODE,
    WORKFLOW_NODE,
    "R_kgDO",
    "WFR_",
    WORKFLOW_TOKEN,
    WORKFLOW_SENTINEL,
    "local-pat",
  ],
  values: ["octo", "Octo"],
  numbers: [42, 41, 3160],
};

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
  prompt = `Check ${event} ${frequency}.`,
): Promise<string> {
  // A lane fixture's session has no messages yet, so the public list hides
  // it: give it one, as a session the user opened would have.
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
      prompt,
      repo: "acme/web",
      workflowFile: WORKFLOW_FILE,
      event,
      frequency,
    },
    () => true,
  );
  const id = watchStore.forSession(sessionId).at(-1)!.id;
  // Checks run on the test clock from here, never before the saved next check.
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
const pageNumbers = (id: string) =>
  cursorOf(id).page.map((mark) => mark.runNumber);
const owed = (id: string) => {
  const state = watchStore.get(id)?.progress.delivery?.state;
  return state === "pending" || state === "delivering";
};
const history = (id: string) => watchStore.detail(id)!.history;
const matchOf = (id: string) =>
  row(id).progress.lastMatch as
    | {
        id: string;
        count: number;
        actionsWorkflow: { runs: GithubActionsWorkflowRunRef[] };
      }
    | undefined;
const matched = (id: string) =>
  matchOf(id)?.actionsWorkflow.runs.map((run) => [
    run.runNumber,
    run.attempt,
    run.conclusion,
  ]);
const raw = (id: string) =>
  getDb()
    .prepare(
      "SELECT definition_json, progress_json FROM session_watches WHERE id = ?",
    )
    .get(id) as { definition_json: string; progress_json: string };

async function tick(): Promise<void> {
  await makeWatchPoller({ now: () => now }).tick(signal());
}

const HOUR = 60 * 60_000;

/**
 * One check interval (or `step`, past a failure's backoff) later, then a
 * tick and every resulting delivery.
 */
async function next(
  ids: string[] = [],
  step = GITHUB_WATCH_INTERVAL_MS,
): Promise<void> {
  now += step;
  github.calls = [];
  await tick();
  await until(
    () => ids.every((id) => !owed(id)),
    () =>
      JSON.stringify(
        ids.map((id) => [
          watchStore.get(id)?.state,
          watchStore.get(id)?.progress.delivery,
          watchStore.get(id)?.progress.checkError,
        ]),
      ),
  );
}

/** Rewrite a Watch's saved definition directly, as a restore would. */
function rewriteDefinition(
  id: string,
  edit: (definition: Record<string, unknown>) => void,
): void {
  const definition = JSON.parse(raw(id).definition_json) as Record<
    string,
    unknown
  >;
  edit(definition);
  getDb()
    .prepare("UPDATE session_watches SET definition_json = ? WHERE id = ?")
    .run(JSON.stringify(definition), id);
}

const pause = (id: string) => {
  const current = row(id);
  watchStore.save(current, {
    ...current,
    state: "paused",
    generation: current.generation + 1,
  });
};

/** A check's reads: the account, then (pinned) the workflow and its pages. */
const scanReads = (pages: number) => [
  "/user",
  WORKFLOW_PATH,
  ...Array.from({ length: pages }, (_, i) => runsPage(i + 1)),
];

describe("workflow Watches", () => {
  it("the plan's walk-through: a silent baseline, then each Watch's own filter and frequency over one shared read, a restart and a repeat stay silent, and a retry matches both Continuous Watches once", async () => {
    github.runs = new Map([
      [8, finishedRun("failure")],
      [7, waitingRun()],
    ]);
    const all = fixture();
    const failures = fixture();
    const once = fixture();
    const a = await create(all.id, "completed", "continuous");
    const f = await create(failures.id, "failures", "continuous");
    const o = await create(once.id, "completed", "once");
    expect(github.calls).toEqual([
      ...SETUP_READS,
      ...SETUP_READS,
      ...SETUP_READS,
    ]);
    for (const id of [a, f, o]) {
      expect(pageNumbers(id)).toEqual([8, 7]);
      expect(row(id).progress.lastMatch).toBeUndefined();
      expect(row(id).progress.delivery).toBeUndefined();
      expect(history(id)).toEqual([]);
    }

    github.runs = new Map([
      [9, finishedRun("cancelled")],
      [8, finishedRun("failure")],
      [7, finishedRun("timed_out")],
    ]);
    await next([a, f]);
    // Two GitHub delivery proofs run at once; the third session waits for
    // its next wake.
    await once.scheduler.wake(once.id);
    await until(() => !owed(o));
    // One proof and one scan for the three, then one proof per delivery.
    expect(github.calls).toEqual([...scanReads(1), "/user", "/user", "/user"]);
    expect([matchOf(a)?.count, matched(a)]).toEqual([
      2,
      [
        [9, 1, "cancelled"],
        [7, 1, "timed_out"],
      ],
    ]);
    expect([matchOf(f)?.count, matched(f)]).toEqual([1, [[7, 1, "timed_out"]]]);
    expect([matchOf(o)?.count, matched(o)]).toEqual([1, [[7, 1, "timed_out"]]]);
    expect(row(o).state).toBe("completed");
    expect(row(a).state).toBe("active");
    for (const id of [a, f, o])
      expect(row(id).progress.delivery?.state).toBe("delivered");
    // Frozen evidence never outlives its delivery.
    for (const id of [a, f, o])
      expect(JSON.parse(raw(id).progress_json)).not.toHaveProperty(
        "actionsWorkflowOwed",
      );

    expect(all.driver.promptTexts).toHaveLength(1);
    const text = all.driver.promptTexts[0]!;
    expect(text).toContain("untrusted external data");
    expect(text).toContain(
      `{"repo":"acme/web","workflowFile":"deploy.yml","event":"completed","totalMatches":2,`,
    );
    expect(text).toContain(
      `"workflowUrl":"https://github.com/acme/web/actions/workflows/deploy.yml","runs":[{"runNumber":9,"runId":${runIdOf(9)},"attempt":1,"conclusion":"cancelled","url":"https://github.com/acme/web/actions/runs/${runIdOf(9)}"},{"runNumber":7,`,
    );
    expect(text.slice(text.lastIndexOf("}\n\n") + 3)).toBe(
      "Check completed continuous.",
    );
    expect(once.driver.promptTexts[0]).toContain("a matching run");
    expect(once.driver.promptTexts[0]).toContain('"totalMatches":1');
    // What a check sees (F012): catch-up to the checkpoint; a retry of a run
    // last seen finished is picked up only among the newest 100, but a
    // followed run's latest attempt counts deeper too.
    expect(text).toContain("older pages back to its last checkpoint");
    expect(text).toContain(
      "It picks up a rerun of a run it last saw finished only among the newest 100",
    );
    expect(text).toContain(
      "counts the latest attempt of a run it follows wherever it finishes in that range, even one that replaced the attempt it saw",
    );
    expect(text).toContain("GitHub can replace attempts between checks");
    expect(text).not.toContain("is seen only among the newest 100");
    expect(text).not.toContain("newest runs the workflow lists");

    expect(history(a)).toEqual([
      {
        id: matchOf(a)!.id,
        count: 2,
        matchedAtMs: now,
        actionsWorkflow: matchOf(a)!.actionsWorkflow,
        delivery: expect.objectContaining({ state: "delivered" }),
      },
    ]);
    const origins = userEntries(all.id).map((entry) => entry.origin);
    expect(origins).toEqual([
      expect.objectContaining({
        kind: "watch",
        watchId: a,
        count: 2,
        actionsWorkflow: matchOf(a)!.actionsWorkflow,
      }),
    ]);

    // The identical answer again, then after a restart: silent.
    await next();
    expect(github.calls).toEqual(scanReads(1));
    closeDb();
    await next();
    expect(github.calls).toEqual(scanReads(1));
    for (const [f2, n] of [
      [all, 1],
      [failures, 1],
      [once, 1],
    ] as const)
      expect(f2.driver.promptTexts).toHaveLength(n);

    // Run 8's second attempt fails to start: once for each Continuous Watch.
    github.runs.set(8, finishedRun("startup_failure", 2));
    await next([a, f]);
    expect(matched(a)).toEqual([[8, 2, "startup_failure"]]);
    expect(matched(f)).toEqual([[8, 2, "startup_failure"]]);
    expect(all.driver.promptTexts).toHaveLength(2);
    expect(failures.driver.promptTexts).toHaveLength(2);
    expect(once.driver.promptTexts).toHaveLength(1);
    await next([a, f]);
    expect(all.driver.promptTexts).toHaveLength(2);
    expect(history(a)).toHaveLength(2);

    expectNoPrivateValues(
      [
        [a, f, o].map((id) => watchStore.summary(id)),
        [a, f, o].map((id) => watchStore.detail(id)),
        watchStore.list(),
        all.driver.promptTexts,
        failures.driver.promptTexts,
        once.driver.promptTexts,
        origins,
      ],
      PRIVATE,
    );
    for (const x of [all, failures, once]) expect(x.errors).toEqual([]);
  });

  it("a higher run waiting then finishing counts once; a lower or reversed attempt is evidence that keeps the cursor; skipped attempts count once at the latest", async () => {
    github.runs = new Map([[5, finishedRun("success")]]);
    const f = fixture();
    const id = await create(f.id, "completed", "continuous");
    github.runs.set(6, waitingRun());
    await next();
    expect(pageNumbers(id)).toEqual([6, 5]);
    expect(matchOf(id)).toBeUndefined();

    github.runs.set(6, finishedRun("failure", 3));
    await next([id]);
    expect(matched(id)).toEqual([[6, 3, "failure"]]);
    const cursor = structuredClone(cursorOf(id));

    for (const stale of [finishedRun("failure", 2), waitingRun(3)]) {
      github.runs.set(6, stale);
      await next([], HOUR);
      expect(cursorOf(id)).toEqual(cursor);
      expect(watchStore.summary(id)?.checkError).toBe(
        "GitHub returned an incomplete or inconsistent answer for this workflow or its runs.",
      );
    }
    github.runs.set(6, finishedRun("failure", 3));
    await next([], HOUR);
    expect(github.calls).toEqual(scanReads(1));
    expect(watchStore.summary(id)?.checkError).toBeUndefined();
    expect(row(id).progress.failures).toBeUndefined();
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(history(id)).toHaveLength(1);
  });

  it("paused through 150 new runs, it catches up over two pages; a delayed completion of the run it follows below them counts once, later", async () => {
    github.runs = new Map([
      [7, waitingRun()],
      [6, finishedRun("success")],
    ]);
    const f = fixture();
    const id = await create(f.id, "failures", "continuous");
    pause(id);
    for (let n = 157; n >= 8; n--) github.runs.set(n, finishedRun("failure"));
    await next();
    expect(github.calls).toEqual([]);
    await changeWatch({ kind: "setPaused", id, paused: false }, () => true);
    await next([id]);
    expect(github.calls.slice(0, 4)).toEqual(scanReads(2));
    expect(matchOf(id)?.count).toBe(150);
    expect(matched(id)).toEqual([
      [157, 1, "failure"],
      [156, 1, "failure"],
      [155, 1, "failure"],
    ]);
    expect(cursorOf(id).tracked.map((mark) => mark.runNumber)).toEqual([7]);
    github.runs.set(7, finishedRun("timed_out"));
    await next([id]);
    expect([matchOf(id)?.count, matched(id)]).toEqual([
      1,
      [[7, 1, "timed_out"]],
    ]);
    await next();
    expect(f.driver.promptTexts).toHaveLength(2);
    expect(cursorOf(id).tracked).toEqual([]);
  });

  it.each([
    [99, 1],
    [100, 2],
  ])(
    "%i new runs above a full first page put the anchor where %i page(s) prove it",
    async (fresh, pages) => {
      github.runs = runRange(100, 1);
      const f = fixture();
      const id = await create(f.id, "completed", "continuous");
      for (let n = 100 + fresh; n > 100; n--)
        github.runs.set(n, finishedRun("success"));
      await next([id]);
      expect(github.calls.slice(0, 2 + pages)).toEqual(scanReads(pages));
      expect(github.calls.slice(2 + pages)).toEqual(["/user"]);
      expect(matchOf(id)?.count).toBe(fresh);
      expect(pageNumbers(id)[0]).toBe(100 + fresh);
    },
  );

  it("a followed run at position 1,000 is reached; at 1,001 the Watch stops at the limit and keeps its place", async () => {
    github.runs = runRange(100, 1);
    github.runs.set(1, waitingRun());
    const f = fixture();
    const reached = await create(f.id, "completed", "continuous");
    const limited = await create(plainSession(), "completed", "continuous");
    for (let n = 1_000; n > 100; n--)
      github.runs.set(n, finishedRun("success"));
    // Only `reached` is checked at position 1,000.
    pause(limited);
    github.runs.set(1, finishedRun("failure"));
    await next([reached]);
    expect(github.calls.slice(0, 12)).toEqual(scanReads(10));
    // 900 new runs and the followed run 1 at position 1,000.
    expect(matchOf(reached)?.count).toBe(901);
    expect(matched(reached)?.map(([n]) => n)).toEqual([1_000, 999, 998]);
    expect(cursorOf(reached).tracked).toEqual([]);

    // The other, still following run 1, sees it at position 1,001.
    github.runs.set(1, waitingRun());
    github.runs.set(1_001, finishedRun("success"));
    pause(reached);
    const before = structuredClone(cursorOf(limited));
    await changeWatch(
      { kind: "setPaused", id: limited, paused: false },
      () => true,
    );
    await next();
    expect(github.calls).toEqual(scanReads(10));
    expect(cursorOf(limited)).toEqual(before);
    expect(matchOf(limited)).toBeUndefined();
    expect(watchStore.summary(limited)?.checkError).toContain("at most 1,000");
  });

  it.each([
    [1_000, 1_000],
    [1_001, undefined],
  ])(
    "an empty baseline then %i runs: every run to the end of the list counts, at most 1,000",
    async (count, expected) => {
      const f = fixture();
      const id = await create(f.id, "failures", "once");
      expect(cursorOf(id)).toEqual({ page: [], tracked: [] });
      github.runs = runRange(count, 1, () => finishedRun("failure"));
      await next(expected ? [id] : []);
      expect(github.calls.slice(0, 12)).toEqual(scanReads(10));
      if (expected) {
        // Once: the lowest run number, the rest never owed.
        expect([matchOf(id)?.count, matched(id)]).toEqual([
          1,
          [[1, 1, "failure"]],
        ]);
        expect(row(id).state).toBe("completed");
      } else {
        expect(matchOf(id)).toBeUndefined();
        expect(cursorOf(id)).toEqual({ page: [], tracked: [] });
        expect(watchStore.summary(id)?.checkError).toContain("at most 1,000");
      }
    },
  );

  it("old runs back on the first page after deletions are a silent baseline: their finish is consumed, only a later retry counts", async () => {
    github.runs = runRange(200, 1);
    github.runs.set(60, waitingRun());
    const f = fixture();
    const id = await create(f.id, "completed", "continuous");
    expect(pageNumbers(id)[99]).toBe(101);
    for (let n = 150; n > 100; n--) github.runs.delete(n);
    await next();
    expect(github.calls).toEqual(scanReads(1));
    expect(matchOf(id)).toBeUndefined();
    github.runs.set(60, finishedRun("failure"));
    await next();
    expect(matchOf(id)).toBeUndefined();
    github.runs.set(60, finishedRun("failure", 2));
    await next([id]);
    expect(matched(id)).toEqual([[60, 2, "failure"]]);
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("an owed Watch reads nothing until its match settles, and its frozen evidence is what it delivers", async () => {
    github.runs = new Map([[1, finishedRun("success")]]);
    const f = fixture();
    const id = await create(f.id, "completed", "continuous");
    sessionStore.setArchived(f.id, true);
    github.runs.set(2, finishedRun("cancelled"));
    await next();
    expect(owed(id)).toBe(true);
    const frozen = JSON.parse(raw(id).progress_json) as Record<string, unknown>;
    expect(frozen.actionsWorkflowOwed).toEqual([
      {
        runNumber: 2,
        runId: runIdOf(2),
        attempt: 1,
        conclusion: "cancelled",
      },
    ]);
    // Later runs wait: no scan while owed.
    github.runs.set(3, finishedRun("failure"));
    await next();
    expect(github.calls).toEqual([]);
    sessionStore.setArchived(f.id, false);
    github.calls = [];
    await f.scheduler.wake(f.id);
    await until(() => !owed(id));
    expect(github.calls).toEqual(["/user"]);
    expect(f.driver.promptTexts[0]).toContain('"runNumber":2');
    expect(f.driver.promptTexts[0]).not.toContain('"runNumber":3');
    await next([id]);
    expect(matched(id)).toEqual([[3, 1, "failure"]]);
  });

  it("a match not yet admitted at a crash is delivered exactly once after restart, proving only the account", async () => {
    const f = fixture();
    const id = await create(f.id, "completed", "once");
    sessionStore.setArchived(f.id, true);
    github.runs.set(1, finishedRun("failure"));
    await next();
    const pending = row(id);
    watchStore.save(pending, {
      ...pending,
      progress: {
        ...pending.progress,
        delivery: { state: "delivering", atMs: now },
      },
    });
    closeDb();
    recoverWatchDeliveries();
    expect(row(id).progress.delivery?.state).toBe("pending");
    expect(JSON.parse(raw(id).progress_json)).toHaveProperty(
      "actionsWorkflowOwed",
    );
    sessionStore.setArchived(f.id, false);
    github.calls = [];
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(github.calls).toEqual(["/user"]);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(row(id).state).toBe("completed");
  });

  it.each([
    ["present", "once", "completed", "interrupted"],
    ["unknown", "once", "completed", "uncertain"],
    ["absent", "once", "active", "pending"],
    ["present", "continuous", "active", "interrupted"],
    ["unknown", "continuous", "active", "uncertain"],
    ["absent", "continuous", "active", "pending"],
  ] as const)(
    "a delivering match with %s admission evidence on a %s Watch settles %s/%s and is never replayed",
    async (evidence, frequency, state, delivery) => {
      const session = plainSession();
      const id = await create(session, "completed", frequency);
      sessionStore.setArchived(session, true);
      github.runs.set(1, finishedRun("failure"));
      await next();
      const pending = row(id);
      watchStore.save(pending, {
        ...pending,
        progress: {
          ...pending.progress,
          delivery: { state: "delivering", atMs: now },
        },
      });
      const keys: string[] = [];
      recoverWatchDeliveries((_session, key) => {
        keys.push(key);
        return evidence;
      });
      expect(keys).toEqual([`watch:${matchOf(id)!.id}`]);
      expect(row(id).state).toBe(state);
      expect(row(id).progress.delivery?.state).toBe(delivery);
      if (delivery !== "pending")
        expect(row(id).progress.delivery?.detail).toBe(
          WATCH_DELIVERY_REASONS[delivery],
        );
      expect(history(id)[0]?.delivery?.state).toBe(delivery);
      // Settled evidence is gone; owed evidence stays frozen.
      expect(
        Object.hasOwn(
          JSON.parse(raw(id).progress_json) as object,
          "actionsWorkflowOwed",
        ),
      ).toBe(delivery === "pending");
    },
  );
});

describe("one read for a group, judged per Watch", () => {
  /** A deep Watch following run 5 under 155 newer runs, and a shallow one created after them. */
  async function twoDepths() {
    github.runs = new Map([
      [5, waitingRun()],
      [4, finishedRun("success")],
    ]);
    const deepSession = fixture();
    const deep = await create(deepSession.id, "completed", "continuous");
    for (let n = 160; n >= 6; n--) github.runs.set(n, finishedRun("success"));
    pause(deep);
    const shallowSession = fixture();
    const shallow = await create(shallowSession.id, "failures", "continuous");
    await changeWatch(
      { kind: "setPaused", id: deep, paused: false },
      () => true,
    );
    github.runs.set(161, finishedRun("failure"));
    return { deep, shallow, deepSession, shallowSession };
  }

  it("two checkpoint depths: the shallow Watch is decided on page 1, the deep one on page 2, each by its own prefix", async () => {
    const { deep, shallow } = await twoDepths();
    await next([deep, shallow]);
    expect(github.calls.slice(0, 4)).toEqual(scanReads(2));
    expect(matched(shallow)).toEqual([[161, 1, "failure"]]);
    expect(matchOf(shallow)?.count).toBe(1);
    expect(matchOf(deep)?.count).toBe(156);
    expect(pageNumbers(shallow)).toEqual(pageNumbers(deep));
  });

  it("a failed deeper page fails only the Watch that needed it; the one decided on page 1 commits", async () => {
    const { deep, shallow } = await twoDepths();
    const before = structuredClone(cursorOf(deep));
    github.override = (_path, page) =>
      page === 2
        ? Response.json({ message: WORKFLOW_SENTINEL }, { status: 500 })
        : undefined;
    await next([shallow]);
    expect(github.calls.slice(0, 4)).toEqual(scanReads(2));
    expect(matched(shallow)).toEqual([[161, 1, "failure"]]);
    expect(cursorOf(deep)).toEqual(before);
    expect(matchOf(deep)).toBeUndefined();
    expect(row(deep).progress.failures).toBe(1);
    expect(watchStore.summary(shallow)?.checkError).toBeUndefined();
    expect(JSON.stringify(watchStore.summary(deep))).not.toContain(
      WORKFLOW_SENTINEL,
    );
  });

  it("the deep Watch paused while page 1 is read: page 2 is never sent and the shallow one commits", async () => {
    const { deep, shallow } = await twoDepths();
    const before = structuredClone(row(deep).progress);
    github.override = (_path, page) => {
      if (page === 1) pause(deep);
    };
    await next([shallow]);
    expect(github.calls.slice(0, 3)).toEqual(scanReads(1));
    expect(github.calls).not.toContain(runsPage(2));
    expect(matched(shallow)).toEqual([[161, 1, "failure"]]);
    expect(row(deep).state).toBe("paused");
    expect(row(deep).progress).toEqual(before);
  });

  it("a lone Watch paused during the account proof sends no workflow read", async () => {
    const id = await create(plainSession(), "completed", "continuous");
    const before = structuredClone(row(id).progress);
    github.override = (path) => {
      if (path === "/user") pause(id);
    };
    await next();
    expect(github.calls).toEqual(["/user"]);
    expect(row(id).progress).toEqual(before);
  });

  it("the integration disabled between pages commits nothing for anyone", async () => {
    const { deep, shallow } = await twoDepths();
    const before = [deep, shallow].map((id) =>
      structuredClone(row(id).progress.cursor),
    );
    github.override = (_path, page) => {
      if (page === 1) updateGithubSettings({ enabled: false });
    };
    await next();
    updateGithubSettings({ enabled: true });
    expect(github.calls).not.toContain(runsPage(2));
    expect([deep, shallow].map((id) => row(id).progress.cursor)).toEqual(
      before,
    );
    expect([deep, shallow].map((id) => matchOf(id))).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("another account behind the token reads no workflow", async () => {
    const id = await create(plainSession(), "completed", "continuous");
    github.user = { id: 43, login: "Other" };
    await next();
    expect(github.calls).toEqual(["/user"]);
    expect(row(id).progress.failures).toBe(1);
  });

  it("a replaced workflow fails the Watch and keeps its cursor", async () => {
    github.runs = new Map([[1, finishedRun("success")]]);
    const id = await create(plainSession(), "completed", "continuous");
    const before = structuredClone(cursorOf(id));
    github.workflowNode = "W_kwDOReplaced";
    github.runs.set(2, finishedRun("failure"));
    await next();
    expect(github.calls).toEqual(["/user", WORKFLOW_PATH]);
    expect(cursorOf(id)).toEqual(before);
    expect(watchStore.summary(id)?.checkError).toContain(
      "no longer names the workflow",
    );
  });

  it("Watches of one workflow under another account or pin are read apart; a different filter, frequency or session is not", async () => {
    const one = await create(plainSession(), "completed", "continuous");
    await create(plainSession(), "failures", "once");
    const other = await create(plainSession(), "completed", "continuous");
    rewriteDefinition(other, (definition) => {
      (
        definition.actionsWorkflowPin as Record<string, unknown>
      ).workflowNodeId = "W_kwDOOther";
    });
    await next();
    expect(github.calls.filter((path) => path === WORKFLOW_PATH)).toHaveLength(
      2,
    );
    expect(row(one).progress.failures).toBeUndefined();
    expect(row(other).progress.failures).toBe(1);
  });

  it("a throttled page moves no Watch of the group, and the shared cooldown holds the next tick", async () => {
    const a = await create(plainSession(), "completed", "continuous");
    const b = await create(plainSession(), "failures", "once");
    github.override = (_path, page) =>
      page === 1
        ? new Response("{}", { status: 429, headers: { "retry-after": "600" } })
        : undefined;
    await next();
    expect(github.calls).toEqual(scanReads(1));
    for (const id of [a, b]) {
      expect(cursorOf(id)).toEqual({ page: [], tracked: [] });
      expect(matchOf(id)).toBeUndefined();
    }
    github.override = undefined;
    await next();
    expect(github.calls).toEqual([]);
  });

  it("a saved expiry stops checks; an expired Watch owes nothing new", async () => {
    const id = await create(plainSession(), "completed", "continuous");
    rewriteDefinition(id, (definition) => {
      definition.expiresAtMs = now + 60_000;
    });
    github.runs.set(1, finishedRun("success"));
    await next();
    expect(github.calls).toEqual([]);
    expect(matchOf(id)).toBeUndefined();
    expect(watchStore.summary(id)?.state).toBe("expired");
  });

  /**
   * The two depths, the shallow Watch's only match a retry of run 62, which
   * it last saw finished: its second attempt fails at position 100 of page 1,
   * the last place such a retry counts.
   */
  async function retryAtTheEdge() {
    const watches = await twoDepths();
    github.runs.set(161, finishedRun("success"));
    github.runs.set(62, finishedRun("failure", 2));
    return watches;
  }

  /**
   * The poller's real 120-second tick deadline, aborted on demand with the
   * test clock moved to it. Every other timeout stays real; nothing sleeps.
   */
  function tickDeadline() {
    const realTimeout = AbortSignal.timeout;
    const deadlines: AbortController[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      if (ms !== 120_000) return realTimeout(ms);
      const deadline = new AbortController();
      deadlines.push(deadline);
      return deadline.signal;
    });
    const clock = {
      deadlines,
      expired: false,
      expire() {
        const deadline = deadlines[0];
        if (!deadline) return;
        now += 120_000;
        clock.expired = true;
        deadline.abort(
          new DOMException("Test tick budget expired", "TimeoutError"),
        );
      },
    };
    return clock;
  }

  it("the tick deadline on page 2 fails only the deep Watch: the shallow one keeps the retry page 1 proved at position 100, delivered once, even after a newer run pushes it out of the window", async () => {
    const { deep, shallow, deepSession, shallowSession } =
      await retryAtTheEdge();
    const deepCursor = structuredClone(cursorOf(deep));
    const clock = tickDeadline();
    let checkedAt = 0;
    github.override = (_path, page) => {
      if (page === 1) checkedAt = now;
      if (page === 2) clock.expire();
    };
    await next([shallow]);
    expect(clock.expired).toBe(true);
    expect(clock.deadlines).toHaveLength(1);
    // Saved on page 1's proof, before page 2 was asked: once, and woken.
    expect(matched(shallow)).toEqual([[62, 2, "failure"]]);
    expect(matchOf(shallow)?.count).toBe(1);
    expect(row(shallow).progress.failures).toBeUndefined();
    expect(watchStore.summary(shallow)?.checkError).toBeUndefined();
    expect(row(shallow).nextCheckAtMs).toBe(
      checkedAt + GITHUB_WATCH_INTERVAL_MS,
    );
    expect(pageNumbers(shallow)).toEqual([...runRange(161, 62).keys()]);
    expect(history(shallow)).toEqual([
      {
        id: matchOf(shallow)!.id,
        count: 1,
        matchedAtMs: checkedAt,
        actionsWorkflow: matchOf(shallow)!.actionsWorkflow,
        delivery: expect.objectContaining({ state: "delivered" }),
      },
    ]);
    expect(shallowSession.driver.promptTexts).toHaveLength(1);
    expect(shallowSession.driver.promptTexts[0]).toContain(
      `{"runNumber":62,"runId":${runIdOf(62)},"attempt":2,"conclusion":"failure",`,
    );
    // The deep Watch alone fails: its checkpoint kept, backed off.
    expect(cursorOf(deep)).toEqual(deepCursor);
    expect(matchOf(deep)).toBeUndefined();
    expect(row(deep).progress.failures).toBe(1);
    expect(row(deep).nextCheckAtMs).toBe(now + GITHUB_WATCH_INTERVAL_MS);
    expect(history(deep)).toEqual([]);
    expect(deepSession.driver.promptTexts).toEqual([]);
    // One scan to page 2, then the shallow Watch's delivery proof.
    expect(github.calls.slice(0, 3)).toEqual(scanReads(1));
    expect(github.calls.slice(3).sort()).toEqual([runsPage(2), "/user"].sort());

    // A newer run puts run 62 at position 101: the saved match stands, and
    // nothing counts it again.
    github.override = undefined;
    github.runs.set(162, finishedRun("success"));
    const saved = matchOf(shallow)!.id;
    await next([shallow, deep]);
    expect(github.calls).toEqual([...scanReads(2), "/user"]);
    expect(matchOf(shallow)?.id).toBe(saved);
    expect(history(shallow)).toHaveLength(1);
    expect(shallowSession.driver.promptTexts).toHaveLength(1);
    expect(row(shallow).progress.failures).toBeUndefined();
    expect(pageNumbers(shallow)).toEqual([...runRange(162, 63).keys()]);
    expect(matchOf(deep)?.count).toBe(157);
    expect(row(deep).progress.failures).toBeUndefined();
    expect(deepSession.driver.promptTexts).toHaveLength(1);
    for (const x of [deepSession, shallowSession]) expect(x.errors).toEqual([]);
  });

  it("control: the tick deadline before page 1 is proven commits nothing; both Watches keep their checkpoint and back off", async () => {
    const { deep, shallow, deepSession, shallowSession } =
      await retryAtTheEdge();
    const before = [deep, shallow].map((id) => structuredClone(cursorOf(id)));
    const clock = tickDeadline();
    github.override = (_path, page) => {
      if (page === 1) clock.expire();
    };
    await next();
    expect(clock.expired).toBe(true);
    expect(github.calls).toEqual(scanReads(1));
    expect([deep, shallow].map((id) => cursorOf(id))).toEqual(before);
    for (const id of [deep, shallow]) {
      expect(matchOf(id)).toBeUndefined();
      expect(row(id).progress.failures).toBe(1);
      expect(row(id).nextCheckAtMs).toBe(now + GITHUB_WATCH_INTERVAL_MS);
      expect(history(id)).toEqual([]);
    }
    for (const x of [deepSession, shallowSession])
      expect(x.driver.promptTexts).toEqual([]);
  });

  it("control: the shallow Watch paused while page 1 is read, then the tick deadline on page 2: neither Watch advances, and the paused one is left as it is", async () => {
    const { deep, shallow, shallowSession } = await retryAtTheEdge();
    const deepCursor = structuredClone(cursorOf(deep));
    const clock = tickDeadline();
    let paused: ReturnType<typeof row> | undefined;
    github.override = (_path, page) => {
      if (page === 1) {
        pause(shallow);
        paused = structuredClone(row(shallow));
      }
      if (page === 2) clock.expire();
    };
    await next();
    expect(clock.expired).toBe(true);
    expect(github.calls).toEqual(scanReads(2));
    expect(paused?.state).toBe("paused");
    expect(row(shallow)).toEqual(paused);
    expect(shallowSession.driver.promptTexts).toEqual([]);
    expect(cursorOf(deep)).toEqual(deepCursor);
    expect(matchOf(deep)).toBeUndefined();
    expect(row(deep).progress.failures).toBe(1);
  });

  it("control: the caller's cancellation while page 1 is read commits nothing and fails no one", async () => {
    const { deep, shallow, shallowSession } = await retryAtTheEdge();
    const before = [deep, shallow].map((id) => structuredClone(row(id)));
    const caller = new AbortController();
    github.override = (_path, page) => {
      if (page === 1) caller.abort();
    };
    now += GITHUB_WATCH_INTERVAL_MS;
    github.calls = [];
    await makeWatchPoller({ now: () => now }).tick(caller.signal);
    expect(github.calls).toEqual(scanReads(1));
    expect([deep, shallow].map((id) => row(id))).toEqual(before);
    expect(shallowSession.driver.promptTexts).toEqual([]);
  });

  it("control: the integration disabled while page 1 is read commits neither Watch, whatever page 1 proved", async () => {
    const { deep, shallow, shallowSession } = await retryAtTheEdge();
    const before = [deep, shallow].map((id) => structuredClone(cursorOf(id)));
    github.override = (_path, page) => {
      if (page === 1) updateGithubSettings({ enabled: false });
    };
    await next();
    updateGithubSettings({ enabled: true });
    expect(github.calls).toEqual(scanReads(1));
    expect([deep, shallow].map((id) => cursorOf(id))).toEqual(before);
    for (const id of [deep, shallow]) {
      expect(matchOf(id)).toBeUndefined();
      expect(history(id)).toEqual([]);
    }
    expect(shallowSession.driver.promptTexts).toEqual([]);
  });

  it("the shallow Watch paused after its page-1 commit, then a throttled page 2: its saved match stays owed and untouched through the cooldown, and is delivered once on resume", async () => {
    const { deep, shallow, shallowSession } = await retryAtTheEdge();
    const deepCursor = structuredClone(cursorOf(deep));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let served = false;
    let checkedAt = 0;
    let paused: ReturnType<typeof row> | undefined;
    github.override = (path, page) => {
      // The shallow Watch's delivery proof is answered only after the tick.
      if (path === "/user" && served)
        return gate.then(() =>
          Response.json({ ...github.user, name: WORKFLOW_SENTINEL }),
        );
      if (page === 1) {
        served = true;
        checkedAt = now;
      }
      if (page === 2) {
        pause(shallow);
        paused = structuredClone(row(shallow));
        return new Response("{}", {
          status: 429,
          headers: { "retry-after": "600" },
        });
      }
      return undefined;
    };
    await next();
    // Saved on page 1's proof; the later pause holds it, and neither the
    // throttle nor a stale snapshot rewrites it.
    expect(matched(shallow)).toEqual([[62, 2, "failure"]]);
    expect(paused?.state).toBe("paused");
    expect(paused?.progress.delivery?.state).toBe("pending");
    expect(row(shallow)).toEqual(paused);
    expect(row(shallow).nextCheckAtMs).toBe(
      checkedAt + GITHUB_WATCH_INTERVAL_MS,
    );
    expect(row(shallow).progress.failures).toBeUndefined();
    expect(JSON.parse(raw(shallow).progress_json)).toHaveProperty(
      "actionsWorkflowOwed",
    );
    expect(cursorOf(deep)).toEqual(deepCursor);
    expect(matchOf(deep)).toBeUndefined();
    expect(row(deep).progress.failures).toBe(1);
    expect(github.calls[0]).toBe("/user");
    expect(github.calls.filter((call) => call !== "/user")).toEqual(
      scanReads(2).slice(1),
    );

    release();
    await shallowSession.scheduler.wake(shallowSession.id);
    expect(shallowSession.driver.promptTexts).toEqual([]);
    expect(owed(shallow)).toBe(true);
    expect(matched(shallow)).toEqual([[62, 2, "failure"]]);
    // The shared cooldown holds the next tick.
    await next();
    expect(github.calls).toEqual([]);

    // Once it has passed, a resume delivers the saved match once.
    resetGithubWatchCooldown();
    await changeWatch(
      { kind: "setPaused", id: shallow, paused: false },
      () => true,
    );
    await until(() => !owed(shallow));
    expect(shallowSession.driver.promptTexts).toHaveLength(1);
    expect(history(shallow)).toEqual([
      {
        id: matchOf(shallow)!.id,
        count: 1,
        matchedAtMs: checkedAt,
        actionsWorkflow: matchOf(shallow)!.actionsWorkflow,
        delivery: expect.objectContaining({ state: "delivered" }),
      },
    ]);
    expect(shallowSession.errors).toEqual([]);
  });
});

describe("delivery proves only the account and delivers only the batch it chose", () => {
  /** Let the scheduler finish whatever the last step queued. */
  async function settleQueued(): Promise<void> {
    for (let n = 0; n < 5; n++) await new Promise((r) => setImmediate(r));
  }

  /** A Continuous Watch owing run 1's failure while its archived target waits. */
  async function owedWhileArchived(sessionId: string): Promise<string> {
    const id = await create(sessionId, "failures", "continuous");
    sessionStore.setArchived(sessionId, true);
    github.runs.set(1, finishedRun("failure"));
    await next();
    sessionStore.setArchived(sessionId, false);
    expect(row(id).progress.delivery?.state).toBe("pending");
    github.calls = [];
    return id;
  }

  /** Rewrite a Watch's saved definition and progress, as a restore would. */
  function rewrite(
    id: string,
    edit: (
      definition: Record<string, unknown>,
      progress: Record<string, unknown>,
    ) => void,
  ): void {
    const stored = raw(id);
    const definition = JSON.parse(stored.definition_json) as Record<
      string,
      unknown
    >;
    const progress = JSON.parse(stored.progress_json) as Record<
      string,
      unknown
    >;
    edit(definition, progress);
    getDb()
      .prepare(
        "UPDATE session_watches SET definition_json = ?, progress_json = ? WHERE id = ?",
      )
      .run(JSON.stringify(definition), JSON.stringify(progress), id);
  }

  it.each<[string, (id: string, other: string) => void, "kept" | "held"]>([
    [
      "moved to another session",
      (id, other) =>
        void getDb()
          .prepare("UPDATE session_watches SET session_id = ? WHERE id = ?")
          .run(other, id),
      "kept",
    ],
    [
      "given other frozen evidence under the same batch",
      (id) =>
        rewrite(id, (_d, p) => {
          (
            p.actionsWorkflowOwed as Array<Record<string, unknown>>
          )[0]!.attempt = 2;
        }),
      "kept",
    ],
    [
      "bound to another session",
      (id, other) =>
        rewrite(id, (_d, p) => void (p.actionsWorkflowSessionId = other)),
      "kept",
    ],
    [
      "given another event",
      (id) =>
        rewrite(
          id,
          (d) =>
            void ((d.source as Record<string, unknown>).event = "completed"),
        ),
      "kept",
    ],
    ["paused", (id) => pause(id), "held"],
    [
      "renamed",
      (id) => rewriteDefinition(id, (d) => void (d.name = "New")),
      "kept",
    ],
  ])(
    "a Watch %s during its delivery proof gets no turn from it",
    async (_name, change, outcome) => {
      const f = fixture();
      const other = fixture();
      const id = await owedWhileArchived(f.id);
      let changed: ReturnType<typeof watchStore.get>;
      github.override = (path) => {
        if (path !== "/user" || changed) return;
        change(id, other.id);
        changed = watchStore.get(id);
      };
      await f.scheduler.wake(f.id);
      await until(() => changed !== undefined);
      await settleQueued();
      expect(github.calls).toEqual(["/user"]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(other.driver.promptTexts).toEqual([]);
      if (outcome === "kept") expect(watchStore.get(id)).toEqual(changed);
      else expect(row(id).progress.delivery?.state).toBe("pending");
    },
  );

  it("control: an unchanged Watch is delivered with the proof alone", async () => {
    const f = fixture();
    const id = await owedWhileArchived(f.id);
    await f.scheduler.wake(f.id);
    await until(() => !owed(id));
    expect(github.calls).toEqual(["/user"]);
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("another account behind the token at delivery leaves the batch owed, unsent", async () => {
    const f = fixture();
    const id = await owedWhileArchived(f.id);
    github.user = { id: 43, login: "Other" };
    await f.scheduler.wake(f.id);
    await until(() => github.calls.length > 0);
    await settleQueued();
    expect(github.calls).toEqual(["/user"]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(row(id).progress.delivery?.state).toBe("pending");
    expect(JSON.parse(raw(id).progress_json)).toHaveProperty(
      "actionsWorkflowOwed",
    );
  });

  it("an owed match that expires drops its frozen evidence and its history records the expiry", async () => {
    const f = fixture();
    const id = await owedWhileArchived(f.id);
    rewriteDefinition(id, (d) => void (d.expiresAtMs = now + 1));
    await next();
    expect(watchStore.summary(id)?.state).toBe("expired");
    expect(JSON.parse(raw(id).progress_json)).not.toHaveProperty(
      "actionsWorkflowOwed",
    );
    expect(history(id)[0]?.delivery?.state).not.toBe("pending");
    await f.scheduler.wake(f.id);
    await settleQueued();
    expect(f.driver.promptTexts).toEqual([]);
  });
});
