/**
 * GitHub Actions run Watches end to end (`docs/watches.md`): temporary
 * SQLite, the production poller and delivery scheduler, a fake session
 * runtime and a stubbed GitHub REST API on the local PAT route, counted at
 * `fetch`. A check proves the account and reads each watched run once for
 * every Watch of it; a run seen completed is owed once, whatever its
 * conclusion, and the Watch completes on delivery. Delivery proves the
 * account again and reads nothing else. No live GitHub, credentials or
 * model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubActionsRunFlow.test.ts
 */
import { randomUUID } from "node:crypto";
import type { GithubActionsRunEventRef } from "@assistant/shared/watches";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  watchStore,
  type GithubActionsRunWatchCursor,
  type GithubActionsRunWatchDefinition,
} from "../db/watchStore.ts";
import { updateGithubSettings } from "../githubSettings.ts";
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
import { WatchGithubError } from "./watchGithub.ts";
import {
  githubActionsRunStep,
  savedActionsRunState,
} from "./watchGithubActionsRun.ts";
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

const TOKEN = "fake-github-actions-run-flow-token-0001";
const SENTINEL = "SENTINEL-ACTIONS-RUN-UPSTREAM-TEXT";
const RUN_A = 51288089270;
const RUN_B = 51288089999;
const PATH_A = `/repos/acme/web/actions/runs/${RUN_A}`;
const PATH_B = `/repos/acme/web/actions/runs/${RUN_B}`;
const REPO_NODE = "R_kgDOActionsRunFlow";
const NODE = (runId: number) => `WFR_kwLOActionsRun${runId}`;
const HOUR = 60 * 60_000;
/** What a summary, list, history, origin or prompt must never show. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "actionsRunPin",
    "nodeId",
    "repositoryId",
    "repositoryNodeId",
    "cursor",
  ],
  texts: [REPO_NODE, "R_kgDO", "WFR_", TOKEN, SENTINEL, "local-pat"],
  values: ["octo", "Octo"],
  numbers: [42, 41],
};
const UNREADABLE_TEXT =
  "This Watch's saved progress can't be read. Create a new Watch.";

interface RunState {
  status: string;
  conclusion: string | null;
  attempt: number;
}

let now: number;
/** Every request GitHub saw, in order, by path. */
let calls: string[];
let user: { id: number; login: string };
/** Each run's current answer, by run ID. */
let runs: Map<number, RunState>;
/** The run node ID GitHub answers with, by run ID. */
let nodes: Map<number, string>;
let override:
  ((path: string) => Response | Promise<Response> | undefined) | undefined;
const signal = () => new AbortController().signal;

const waiting = (attempt = 1): RunState => ({
  status: "in_progress",
  conclusion: null,
  attempt,
});
const completed = (conclusion: string | null, attempt = 1): RunState => ({
  status: "completed",
  conclusion,
  attempt,
});

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  resetGithubWatchCooldown();
  now = Date.now();
  calls = [];
  user = { id: 42, login: "Octo" };
  runs = new Map([
    [RUN_A, waiting()],
    [RUN_B, waiting()],
  ]);
  nodes = new Map();
  override = undefined;
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      init?.signal?.throwIfAborted();
      const custom = await override?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, name: SENTINEL });
      const match = /^\/repos\/acme\/web\/actions\/runs\/(\d+)$/.exec(path);
      const runId = match ? Number(match[1]) : undefined;
      const state = runId === undefined ? undefined : runs.get(runId);
      if (runId !== undefined && state)
        return Response.json({
          id: runId,
          node_id: nodes.get(runId) ?? NODE(runId),
          name: SENTINEL,
          display_title: SENTINEL,
          head_branch: SENTINEL,
          status: state.status,
          conclusion: state.conclusion,
          run_attempt: state.attempt,
          html_url: `https://github.com/acme/web/actions/runs/${runId}`,
          actor: { login: SENTINEL },
          repository: { id: 41, node_id: REPO_NODE, full_name: "acme/web" },
        });
      throw new Error(`Unexpected GitHub request: ${path}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetGithubWatchCooldown();
});

function runWatch(
  sessionId: string,
  runId = RUN_A,
  cursor: GithubActionsRunWatchCursor = { actionsRun: { attempt: 1 } },
  patch: Partial<GithubActionsRunWatchDefinition> = {},
): string {
  const definition: GithubActionsRunWatchDefinition = {
    name: `Run ${runId}`,
    source: { kind: "githubActionsRun", repo: "acme/web", runId },
    reaction: { kind: "promptSession", prompt: `Check run ${runId}.` },
    frequency: "once",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    actionsRunPin: {
      nodeId: NODE(runId),
      repositoryId: 41,
      repositoryNodeId: REPO_NODE,
    },
    ...patch,
  };
  return watchStore.createGithub(sessionId, definition, cursor, now, now);
}

function plainSession(): string {
  const id = `s-${Math.random().toString(36).slice(2)}`;
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "GitHub Actions run session",
    messageCount: 1,
  });
  return id;
}

const row = (id: string) => watchStore.get(id)!;
const cursorOf = (id: string) =>
  row(id).progress.cursor as GithubActionsRunWatchCursor;
const owed = (id: string) => {
  const state = watchStore.get(id)?.progress.delivery?.state;
  return state === "pending" || state === "delivering";
};
const history = (id: string) => watchStore.detail(id)!.history;
const ref = (
  conclusion: GithubActionsRunEventRef["conclusion"],
  attempt = 1,
  runId = RUN_A,
  current = false,
): GithubActionsRunEventRef => ({
  kind: "githubActionsRun",
  repo: "acme/web",
  runId,
  attempt,
  conclusion,
  current,
});
const matchOf = (id: string) =>
  row(id).progress.lastMatch as
    | { id: string; count: number; actionsRun: GithubActionsRunEventRef }
    | undefined;

async function tick(): Promise<void> {
  await makeWatchPoller({ now: () => now }).tick(signal());
}

/** One check interval later, then a tick and every resulting delivery. */
async function next(ids: string[]): Promise<void> {
  now += GITHUB_WATCH_INTERVAL_MS;
  calls = [];
  await tick();
  await until(() => ids.every((id) => !owed(id)));
}

/** Rewrite a Watch's saved definition and progress directly, as a restore would. */
function rewrite(
  id: string,
  edit: (
    definition: Record<string, unknown>,
    progress: Record<string, unknown>,
  ) => void,
): void {
  const stored = rawOf(id);
  const definition = JSON.parse(stored.definition_json) as Record<
    string,
    unknown
  >;
  const progress = JSON.parse(stored.progress_json) as Record<string, unknown>;
  edit(definition, progress);
  getDb()
    .prepare(
      "UPDATE session_watches SET definition_json = ?, progress_json = ? WHERE id = ?",
    )
    .run(JSON.stringify(definition), JSON.stringify(progress), id);
}

const rawOf = (id: string) =>
  getDb()
    .prepare(
      "SELECT definition_json, progress_json FROM session_watches WHERE id = ?",
    )
    .get(id) as { definition_json: string; progress_json: string };

const pause = (id: string) => {
  const current = row(id);
  watchStore.save(current, {
    ...current,
    state: "paused",
    generation: current.generation + 1,
  });
};

/** The prompt delivered for the Watch whose prompt is `prompt`. */
const promptFor = (texts: string[], prompt: string) =>
  texts.filter((text) => text.endsWith(prompt));

describe("Actions run Watches", () => {
  it("two sessions on one run and a third on another: one proof and two run reads a tick, no turn while running; the first run's completion owes one turn per Watch, each proving only the account, and completes them", async () => {
    const one = fixture();
    const two = fixture();
    const three = fixture();
    const a1 = runWatch(one.id);
    const a2 = runWatch(two.id);
    const b = runWatch(three.id, RUN_B);
    await tick();
    expect(calls).toEqual(["/user", PATH_A, PATH_B]);
    for (const id of [a1, a2, b]) {
      expect(row(id).progress.lastCheckedAtMs).toBe(now);
      expect(row(id).progress.lastMatch).toBeUndefined();
      expect(cursorOf(id)).toEqual({ actionsRun: { attempt: 1 } });
    }
    expect(one.driver.promptTexts).toEqual([]);
    expect(three.driver.promptTexts).toEqual([]);

    runs.set(RUN_A, completed("failure"));
    now += GITHUB_WATCH_INTERVAL_MS;
    calls = [];
    await tick();
    expect(calls.slice(0, 3)).toEqual(["/user", PATH_A, PATH_B]);
    await until(() => !owed(a1) && !owed(a2));
    // One more account proof per delivery, nothing else.
    expect(calls.slice(3)).toEqual(["/user", "/user"]);
    for (const id of [a1, a2]) {
      expect(matchOf(id)).toMatchObject({
        count: 1,
        actionsRun: ref("failure"),
      });
      expect(row(id).state).toBe("completed");
      expect(row(id).progress.delivery?.state).toBe("delivered");
    }
    expect(row(b).state).toBe("active");
    expect(row(b).progress.lastMatch).toBeUndefined();

    const text = one.driver.promptTexts[0]!;
    expect(one.driver.promptTexts).toHaveLength(1);
    expect(two.driver.promptTexts).toHaveLength(1);
    expect(three.driver.promptTexts).toHaveLength(0);
    expect(
      text.startsWith(
        "A user-configured GitHub Watch saw one GitHub Actions workflow run completed.",
      ),
    ).toBe(true);
    expect(text).toContain("untrusted external data");
    expect(text).toContain(
      `{"repo":"acme/web","runId":${RUN_A},"attempt":1,"conclusion":"failure","observedAt":"${new Date(now).toISOString()}","url":"https://github.com/acme/web/actions/runs/${RUN_A}"}`,
    );
    expect(text).not.toContain("alreadyCompletedWhenWatchCreated");
    expect(text.slice(text.lastIndexOf("}\n\n") + 3)).toBe(
      `Check run ${RUN_A}.`,
    );

    expect(watchStore.summary(a1)).toMatchObject({
      state: "completed",
      frequency: "once",
      lastMatch: { count: 1, actionsRun: ref("failure") },
      delivery: { state: "delivered" },
    });
    expect(watchStore.summary(a1)!.source).toEqual({
      kind: "githubActionsRun",
      repo: "acme/web",
      runId: RUN_A,
    });
    expect(history(a1)).toEqual([
      {
        id: matchOf(a1)!.id,
        count: 1,
        matchedAtMs: now,
        actionsRun: ref("failure"),
        delivery: expect.objectContaining({ state: "delivered" }),
      },
    ]);
    const origins = userEntries(one.id).map((entry) => entry.origin);
    expect(origins).toEqual([
      expect.objectContaining({
        kind: "watch",
        watchId: a1,
        actionsRun: ref("failure"),
        count: 1,
      }),
    ]);
    expectNoPrivateValues(
      [
        [a1, a2, b].map((id) => watchStore.summary(id)),
        [a1, a2, b].map((id) => watchStore.detail(id)),
        watchStore.list(),
        one.driver.promptTexts,
        origins,
      ],
      PRIVATE,
    );
    for (const f of [one, two, three]) expect(f.errors).toEqual([]);

    // Completed Watches read nothing more; the other run is still read.
    await next([b]);
    expect(calls).toEqual(["/user", PATH_B]);
    expect(one.driver.promptTexts).toHaveLength(1);
  });

  it.each([
    "success",
    "cancelled",
    "timed_out",
    "action_required",
    "neutral",
    "skipped",
    "stale",
    "startup_failure",
  ] as const)("a %s completion is owed the same way", async (conclusion) => {
    const f = fixture();
    const id = runWatch(f.id);
    runs.set(RUN_A, completed(conclusion));
    await tick();
    await until(() => !owed(id));
    expect(matchOf(id)?.actionsRun).toEqual(ref(conclusion));
    expect(row(id).state).toBe("completed");
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("a future conclusion is owed as other and a missing one as unavailable", async () => {
    const f = fixture();
    const later = runWatch(f.id);
    const none = runWatch(plainSession(), RUN_B);
    runs.set(RUN_A, completed("some_future_value"));
    runs.set(RUN_B, completed(null));
    await tick();
    await until(() => !owed(later));
    expect(matchOf(later)?.actionsRun).toEqual(ref("other"));
    expect(matchOf(none)?.actionsRun).toEqual(ref("unavailable", 1, RUN_B));
    expect(f.driver.promptTexts[0]).toContain('"conclusion":"other"');
  });

  it("attempt 2 running, then a stale completed attempt 1, then failed attempt 2: only the last is owed", async () => {
    const f = fixture();
    const id = runWatch(f.id);
    runs.set(RUN_A, waiting(2));
    await tick();
    expect(cursorOf(id)).toEqual({ actionsRun: { attempt: 2 } });
    expect(matchOf(id)).toBeUndefined();
    // A stale answer for a lower attempt: checked, nothing owed or moved.
    runs.set(RUN_A, completed("success", 1));
    await next([id]);
    expect(cursorOf(id)).toEqual({ actionsRun: { attempt: 2 } });
    expect(matchOf(id)).toBeUndefined();
    expect(row(id).progress.lastCheckedAtMs).toBe(now);
    expect(row(id).progress.failures).toBeUndefined();
    expect(f.driver.promptTexts).toEqual([]);
    runs.set(RUN_A, completed("failure", 2));
    await next([id]);
    expect(matchOf(id)?.actionsRun).toEqual(ref("failure", 2));
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.driver.promptTexts[0]).toContain('"attempt":2');
    expect(row(id).state).toBe("completed");
  });

  it("an owed Watch reads nothing until its match settles", async () => {
    const f = fixture();
    const id = runWatch(f.id);
    sessionStore.setArchived(f.id, true);
    runs.set(RUN_A, completed("success"));
    await tick();
    expect(owed(id)).toBe(true);
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual([]);
  });

  it("paused before admission holds the match; resumed, it is delivered once and completes", async () => {
    const f = fixture();
    const id = runWatch(f.id);
    sessionStore.setArchived(f.id, true);
    runs.set(RUN_A, completed("success"));
    await tick();
    expect(owed(id)).toBe(true);
    pause(id);
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    expect(f.driver.promptTexts).toEqual([]);
    expect(row(id).progress.delivery?.state).toBe("pending");
    const paused = row(id);
    watchStore.save(paused, {
      ...paused,
      state: "active",
      generation: paused.generation + 1,
    });
    calls = [];
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(calls).toEqual(["/user"]);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(row(id).state).toBe("completed");
  });

  it("a match not yet admitted at a crash is delivered exactly once after restart, proving only the account", async () => {
    const f = fixture();
    const id = runWatch(f.id);
    sessionStore.setArchived(f.id, true);
    runs.set(RUN_A, completed("failure"));
    await tick();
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
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual([]);
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(calls).toEqual(["/user"]);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(row(id).state).toBe("completed");
  });

  it.each([
    ["present", "completed", "interrupted"],
    ["unknown", "completed", "uncertain"],
    ["absent", "active", "pending"],
  ] as const)(
    "a delivering match with %s admission evidence settles %s/%s and is never replayed",
    async (evidence, state, delivery) => {
      const id = runWatch(plainSession());
      runs.set(RUN_A, completed("failure"));
      sessionStore.setArchived(row(id).sessionId, true);
      await tick();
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
    },
  );

  it("another account behind the token reads no run", async () => {
    const id = runWatch(plainSession());
    user = { id: 43, login: "Other" };
    await tick();
    expect(calls).toEqual(["/user"]);
    expect(row(id).progress.failures).toBe(1);
    expect(cursorOf(id)).toEqual({ actionsRun: { attempt: 1 } });
  });

  it("a replaced run fails the Watch, keeps its cursor and matches nothing", async () => {
    const id = runWatch(plainSession());
    nodes.set(RUN_A, "WFR_kwLOReplaced");
    runs.set(RUN_A, completed("success"));
    await tick();
    expect(calls).toEqual(["/user", PATH_A]);
    expect(row(id).progress).toMatchObject({
      failures: 1,
      cursor: { actionsRun: { attempt: 1 } },
    });
    expect(row(id).progress.lastMatch).toBeUndefined();
    expect(watchStore.summary(id)?.checkError).toBeTypeOf("string");
  });

  it("Watches of one run under another pin are read apart", async () => {
    const s = plainSession();
    runWatch(s);
    runWatch(s, RUN_A, undefined, {
      actionsRunPin: {
        nodeId: "WFR_kwLOOther",
        repositoryId: 41,
        repositoryNodeId: REPO_NODE,
      },
    });
    await tick();
    expect(calls.filter((path) => path === PATH_A)).toHaveLength(2);
  });

  it("a saved expiry stops checks; an expired Watch owes nothing new", async () => {
    const id = runWatch(plainSession(), RUN_A, undefined, {
      expiresAtMs: now + HOUR,
    });
    now += 2 * HOUR;
    runs.set(RUN_A, completed("success"));
    calls = [];
    await tick();
    expect(calls.filter((path) => path === PATH_A)).toEqual([]);
    expect(row(id).progress.lastMatch).toBeUndefined();
    expect(watchStore.summary(id)?.state).toBe("expired");
  });
});

describe("demand at every send", () => {
  it("a lone Watch paused during the account proof sends no run read", async () => {
    const id = runWatch(plainSession());
    override = (path) => {
      if (path === "/user") pause(id);
      return undefined;
    };
    await tick();
    expect(calls).toEqual(["/user"]);
    expect(row(id)).toMatchObject({
      state: "paused",
      progress: { cursor: { actionsRun: { attempt: 1 } } },
    });
    expect(row(id).progress.failures).toBeUndefined();
  });

  it("a Watch paused during the run read commits nothing; its peer on the same run commits", async () => {
    const a = runWatch(plainSession());
    const b = runWatch(plainSession());
    const before = structuredClone(row(a).progress);
    runs.set(RUN_A, completed("success"));
    override = (path) => {
      if (path === PATH_A) pause(a);
      return undefined;
    };
    await tick();
    expect(calls).toEqual(["/user", PATH_A]);
    expect(row(a).state).toBe("paused");
    expect(row(a).progress).toEqual(before);
    expect(matchOf(b)?.actionsRun).toEqual(ref("success"));
  });

  it("a throttled run read holds every Watch of the run without a failure", async () => {
    const a = runWatch(plainSession());
    const b = runWatch(plainSession());
    override = (path) =>
      path === PATH_A
        ? new Response("{}", {
            status: 429,
            headers: { "retry-after": "600" },
          })
        : undefined;
    await tick();
    expect(calls).toEqual(["/user", PATH_A]);
    for (const id of [a, b]) {
      expect(row(id).progress.lastMatch).toBeUndefined();
      expect(cursorOf(id)).toEqual({ actionsRun: { attempt: 1 } });
    }
    // The shared cooldown holds the next tick too.
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual([]);
  });

  it("a throttled delivery proof holds the match, reading nothing else", async () => {
    const f = fixture();
    const id = runWatch(f.id);
    sessionStore.setArchived(f.id, true);
    runs.set(RUN_A, completed("success"));
    await tick();
    sessionStore.setArchived(f.id, false);
    calls = [];
    override = (path) =>
      path === "/user"
        ? new Response("{}", { status: 429, headers: { "retry-after": "600" } })
        : undefined;
    await f.scheduler.wake(f.id);
    await until(() => calls.length > 0);
    expect(calls.every((path) => path === "/user")).toBe(true);
    expect(owed(id)).toBe(true);
    expect(f.driver.promptTexts).toHaveLength(0);
  });

  it("more watched runs than one tick reads are all read over later ticks, none starved", async () => {
    const s = plainSession();
    const ids = Array.from({ length: 9 }, (_, i) => {
      const runId = 7000 + i;
      runs.set(runId, waiting());
      return runWatch(s, runId);
    });
    const read = new Set<string>();
    for (let i = 0; i < 4 && read.size < ids.length; i++) {
      calls = [];
      await tick();
      for (const path of calls) if (path !== "/user") read.add(path);
      now += GITHUB_WATCH_INTERVAL_MS / 2;
    }
    expect(read.size).toBe(ids.length);
    for (const id of ids)
      expect(row(id).progress.lastCheckedAtMs).toBeTypeOf("number");
  });
});

describe("the step", () => {
  const source = {
    kind: "githubActionsRun" as const,
    repo: "acme/web",
    runId: RUN_A,
  };
  const evidence = (status: "waiting" | "completed", attempt: number) =>
    status === "waiting"
      ? {
          runId: RUN_A,
          nodeId: NODE(RUN_A),
          repositoryId: 41,
          repositoryNodeId: REPO_NODE,
          attempt,
          status,
        }
      : {
          runId: RUN_A,
          nodeId: NODE(RUN_A),
          repositoryId: 41,
          repositoryNodeId: REPO_NODE,
          attempt,
          status,
          conclusion: "failure" as const,
        };

  it("keeps the cursor on a lower attempt, moves it on a higher one and owes a completed run once, marked current only at creation", () => {
    const cursor = { actionsRun: { attempt: 3 } };
    expect(
      githubActionsRunStep(source, cursor, evidence("completed", 2)),
    ).toEqual({ cursor });
    expect(
      githubActionsRunStep(source, cursor, evidence("waiting", 4)),
    ).toEqual({ cursor: { actionsRun: { attempt: 4 } } });
    expect(
      githubActionsRunStep(source, undefined, evidence("completed", 1), true),
    ).toEqual({
      cursor: { actionsRun: { attempt: 1 } },
      match: { count: 1, actionsRun: ref("failure", 1, RUN_A, true) },
    });
    expect(
      githubActionsRunStep(source, cursor, evidence("completed", 3)),
    ).toEqual({
      cursor,
      match: { count: 1, actionsRun: ref("failure", 3) },
    });
  });
});

describe("damaged saved records stay alone and as stored", () => {
  it.each<
    [string, (d: Record<string, unknown>, p: Record<string, unknown>) => void]
  >([
    ["a missing pin", (d) => void delete d.actionsRunPin],
    [
      "a pin with an extra key",
      (d) =>
        void ((d.actionsRunPin as Record<string, unknown>).extra = SENTINEL),
    ],
    ["Continuous", (d) => void (d.frequency = "continuous")],
    [
      "a cursor attempt of 0",
      (_d, p) => void (p.cursor = { actionsRun: { attempt: 0 } }),
    ],
    [
      "a cursor with an extra key",
      (_d, p) =>
        void (p.cursor = { actionsRun: { attempt: 1, nodeId: SENTINEL } }),
    ],
    [
      "an owed match whose attempt differs from the cursor",
      (_d, p) => {
        p.cursor = { actionsRun: { attempt: 2 } };
        p.lastMatch = {
          id: randomUUID(),
          matchedAtMs: p.lastCheckedAtMs,
          count: 1,
          actionsRun: ref("failure", 1),
        };
        p.delivery = { state: "pending", atMs: p.lastCheckedAtMs };
      },
    ],
    [
      "an owed match with a count of 2",
      (_d, p) => {
        p.lastMatch = {
          id: randomUUID(),
          matchedAtMs: p.lastCheckedAtMs,
          count: 2,
          actionsRun: ref("failure", 1),
        };
        p.delivery = { state: "pending", atMs: p.lastCheckedAtMs };
      },
    ],
    [
      "a match that names another run",
      (_d, p) => {
        p.lastMatch = {
          id: randomUUID(),
          matchedAtMs: p.lastCheckedAtMs,
          count: 1,
          actionsRun: ref("failure", 1, RUN_B),
        };
        p.delivery = { state: "pending", atMs: p.lastCheckedAtMs };
      },
    ],
  ])(
    "%s fails alone with the fixed text, is never read or delivered, and a healthy peer works",
    async (_name, damage) => {
      const f = fixture();
      const damaged = runWatch(f.id);
      const healthy = runWatch(fixture().id);
      // Checked once, so the damage below is the only change.
      await tick();
      rewrite(damaged, damage);
      const stored = rawOf(damaged);
      runs.set(RUN_A, completed("success"));
      calls = [];
      now += GITHUB_WATCH_INTERVAL_MS;
      await tick();
      await until(() => !owed(healthy));
      // One read serves the healthy peer alone.
      expect(calls.slice(0, 2)).toEqual(["/user", PATH_A]);
      expect(matchOf(healthy)?.actionsRun).toEqual(ref("success"));
      expect(rawOf(damaged)).toEqual(stored);
      expect(watchStore.summary(damaged)?.checkError).toBe(UNREADABLE_TEXT);
      expect(f.driver.promptTexts).toEqual([]);
      expectNoPrivateValues(
        [watchStore.summary(damaged), watchStore.detail(damaged)],
        PRIVATE,
      );
    },
  );

  it("progress JSON that doesn't parse is never read and keeps its source", async () => {
    const id = runWatch(plainSession());
    getDb()
      .prepare("UPDATE session_watches SET progress_json = '{' WHERE id = ?")
      .run(id);
    await tick();
    expect(calls.filter((path) => path === PATH_A)).toEqual([]);
    expect(watchStore.summary(id)).toMatchObject({
      source: { kind: "githubActionsRun", repo: "acme/web", runId: RUN_A },
      checkError: UNREADABLE_TEXT,
    });
  });

  it("run evidence on another kind's record only ever refuses", async () => {
    const id = runWatch(plainSession());
    rewrite(id, (d) => {
      d.source = {
        kind: "githubReviewRequest",
        repo: "acme/web",
        recipient: "me",
        start: { kind: "includeCurrent" },
      };
      d.repositoryNodeId = REPO_NODE;
      d.frequency = "continuous";
    });
    const stored = rawOf(id);
    await tick();
    expect(calls).toEqual([]);
    expect(rawOf(id)).toEqual(stored);
    expect(watchStore.summary(id)?.checkError).toBe(UNREADABLE_TEXT);
  });
});

describe("a delivery is built only from the Watch it was chosen for", () => {
  it.each<
    [string, (d: Record<string, unknown>, p: Record<string, unknown>) => void]
  >([
    [
      "another account",
      (d) =>
        void (d.authority = {
          route: "local-pat",
          accountId: 43,
          login: "octo",
        }),
    ],
    [
      "another run in the source",
      (d) => {
        d.source = { kind: "githubActionsRun", repo: "acme/web", runId: RUN_B };
      },
    ],
  ])(
    "an owed match on a Watch rewritten to %s is never delivered",
    async (_name, edit) => {
      const f = fixture();
      const id = runWatch(f.id);
      sessionStore.setArchived(f.id, true);
      runs.set(RUN_A, completed("failure"));
      await tick();
      expect(owed(id)).toBe(true);
      rewrite(id, edit);
      sessionStore.setArchived(f.id, false);
      calls = [];
      await f.scheduler.wake(f.id);
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
      expect(f.driver.promptTexts).toEqual([]);
      expect(userEntries(f.id)).toEqual([]);
    },
  );

  it("control: an already completed run at creation is delivered with its current flag", async () => {
    const f = fixture();
    const batch = randomUUID();
    const definition: GithubActionsRunWatchDefinition = {
      name: "Done already",
      source: { kind: "githubActionsRun", repo: "acme/web", runId: RUN_A },
      reaction: { kind: "promptSession", prompt: "Look." },
      frequency: "once",
      authority: { route: "local-pat", accountId: 42, login: "octo" },
      actionsRunPin: {
        nodeId: NODE(RUN_A),
        repositoryId: 41,
        repositoryNodeId: REPO_NODE,
      },
    };
    const id = watchStore.createGithub(
      f.id,
      definition,
      { actionsRun: { attempt: 1 } },
      now,
      now + GITHUB_WATCH_INTERVAL_MS,
      {
        id: batch,
        matchedAtMs: now,
        count: 1,
        actionsRun: ref("success", 1, RUN_A, true),
      },
    );
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(calls).toEqual(["/user"]);
    const text = promptFor(f.driver.promptTexts, "Look.")[0]!;
    expect(text).toContain(
      "A user-configured GitHub Watch saw one GitHub Actions workflow run completed, already when the Watch was created.",
    );
    expect(text).toContain('"alreadyCompletedWhenWatchCreated":true');
    expect(userEntries(f.id).map((entry) => entry.origin)).toEqual([
      expect.objectContaining({
        eventId: batch,
        actionsRun: ref("success", 1, RUN_A, true),
      }),
    ]);
    expect(row(id).state).toBe("completed");
  });
});

const THROTTLE = () =>
  new Response("{}", { status: 429, headers: { "retry-after": "600" } });
const FAILED_TEXT = new WatchGithubError("failed").message;
const THROTTLED_TEXT = new WatchGithubError("throttled").message;

/** Let the scheduler finish whatever the last step queued. */
async function settleQueued(): Promise<void> {
  for (let n = 0; n < 5; n++) await new Promise((r) => setImmediate(r));
}

/** A Watch owing a failed completion while its archived target waits. */
async function owedWhileArchived(sessionId: string): Promise<string> {
  const id = runWatch(sessionId);
  sessionStore.setArchived(sessionId, true);
  runs.set(RUN_A, completed("failure"));
  await tick();
  sessionStore.setArchived(sessionId, false);
  expect(row(id).progress.delivery?.state).toBe("pending");
  calls = [];
  return id;
}

describe("a throttle holds only the Watch whose read it answered", () => {
  it.each<[string, (id: string, other: string) => void, boolean]>([
    [
      "moved to another session",
      (id, other) =>
        void getDb()
          .prepare("UPDATE session_watches SET session_id = ? WHERE id = ?")
          .run(other, id),
      false,
    ],
    [
      "given another conclusion under the same batch ID",
      (id) =>
        rewrite(
          id,
          (_d, p) =>
            void ((
              (p.lastMatch as Record<string, unknown>).actionsRun as Record<
                string,
                unknown
              >
            ).conclusion = "success"),
        ),
      false,
    ],
    ["paused", (id) => pause(id), true],
    ["renamed", (id) => rewrite(id, (d) => void (d.name = "Renamed")), true],
    ["unchanged", () => {}, true],
  ])(
    "a delivery proof throttled while its Watch was %s",
    async (_name, change, held) => {
      const f = fixture();
      const other = fixture();
      const peer = runWatch(plainSession(), RUN_B);
      const id = await owedWhileArchived(f.id);
      let changed: ReturnType<typeof row> | undefined;
      override = (path) => {
        if (path !== "/user") return undefined;
        change(id, other.id);
        changed = row(id);
        return THROTTLE();
      };
      await f.scheduler.wake(f.id);
      await until(() => changed !== undefined);
      await settleQueued();
      expect(calls).toEqual(["/user"]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(other.driver.promptTexts).toEqual([]);
      if (held)
        expect(row(id).progress.deliveryRetryAtMs).toBeGreaterThan(
          Date.now() + 500_000,
        );
      // A stale answer writes nothing to a row it no longer describes.
      else expect(row(id)).toEqual(changed);
      // The throttle itself still holds every automatic read.
      override = undefined;
      calls = [];
      now += GITHUB_WATCH_INTERVAL_MS;
      await tick();
      expect(calls).toEqual([]);
      expect(row(peer).progress.lastMatch).toBeUndefined();
    },
  );

  it.each<[string, string, (id: string, other: string) => void, boolean]>([
    [
      "account proof",
      "/user",
      (id, other) =>
        void getDb()
          .prepare("UPDATE session_watches SET session_id = ? WHERE id = ?")
          .run(other, id),
      false,
    ],
    [
      "run read",
      PATH_A,
      (id, other) =>
        void getDb()
          .prepare("UPDATE session_watches SET session_id = ? WHERE id = ?")
          .run(other, id),
      false,
    ],
    ["account proof", "/user", (id) => pause(id), true],
    ["run read", PATH_A, (id) => pause(id), true],
    [
      "run read",
      PATH_A,
      (id) => rewrite(id, (d) => void (d.name = "Renamed")),
      true,
    ],
  ])(
    "a throttled %s moves the next check only of the same Watch (%#)",
    async (_stage, path, change, held) => {
      const id = runWatch(plainSession());
      const other = plainSession();
      let changed: ReturnType<typeof row> | undefined;
      override = (sent) => {
        if (sent !== path) return undefined;
        change(id, other);
        changed = row(id);
        return THROTTLE();
      };
      await tick();
      expect(changed).toBeDefined();
      if (held)
        expect(row(id).nextCheckAtMs).toBeGreaterThanOrEqual(now + 600_000);
      else expect(row(id)).toEqual(changed);
      override = undefined;
      calls = [];
      now += GITHUB_WATCH_INTERVAL_MS;
      await tick();
      expect(calls).toEqual([]);
    },
  );
});

describe("restored waiting and settled progress is trusted only as its writers save it", () => {
  // The user's own commands check the session against the real public
  // session list: lend this file's hub stand-in the real hub's list.
  beforeEach(async () => {
    const real = await vi.importActual<typeof import("../hub.ts")>("../hub.ts");
    Object.assign(fakeHub, {
      listSessions: real.hub.listSessions.bind(real.hub),
    });
  });
  afterEach(() => {
    delete (fakeHub as { listSessions?: unknown }).listSessions;
  });

  it.each<[string, (p: Record<string, unknown>) => void]>([
    ["without its check time", (p) => void delete p.lastCheckedAtMs],
    [
      "with a check error but no failure count",
      (p) => void (p.checkError = FAILED_TEXT),
    ],
    ["with a failure count but no check error", (p) => void (p.failures = 2)],
    [
      "with an unknown check error and its count",
      (p) => {
        p.failures = 2;
        p.checkError = SENTINEL;
      },
    ],
  ])(
    "waiting progress %s is never read, delivered or rewritten, beside a healthy peer",
    async (_name, damage) => {
      const f = fixture();
      // A session the user can see has a conversation.
      sessionStore.upsert({
        id: f.id,
        harness: "pi",
        agentType: "assistant",
        messageCount: 1,
      });
      const healthyTarget = fixture();
      const damaged = runWatch(f.id, RUN_B);
      const healthy = runWatch(healthyTarget.id);
      await tick();
      rewrite(damaged, (_d, p) => damage(p));
      const stored = rawOf(damaged);
      runs.set(RUN_A, completed("success"));
      runs.set(RUN_B, completed("failure"));
      calls = [];
      now += GITHUB_WATCH_INTERVAL_MS;
      await tick();
      await until(() => !owed(healthy));
      await settleQueued();
      // The healthy peer is read and delivered; the damaged Watch never is.
      expect(calls).not.toContain(PATH_B);
      expect(calls.filter((sent) => sent === PATH_A)).toHaveLength(1);
      expect(healthyTarget.driver.promptTexts).toHaveLength(1);
      expect(row(healthy).progress.delivery?.state).toBe("delivered");
      expect(rawOf(damaged)).toEqual(stored);
      expect(history(damaged)).toEqual([]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(userEntries(f.id)).toEqual([]);
      const summary = watchStore.summary(damaged);
      expect(summary?.checkError).toBe(UNREADABLE_TEXT);
      expect(JSON.stringify(summary)).not.toContain(SENTINEL);
      // Its safe controls still work.
      await changeWatch(
        { kind: "setPaused", id: damaged, paused: true },
        () => false,
      );
      expect(row(damaged).state).toBe("paused");
      await changeWatch({ kind: "delete", id: damaged }, () => false);
      expect(watchStore.get(damaged)).toBeUndefined();
    },
  );

  it("control: a real failed check keeps its count and text, retries and is delivered once", async () => {
    const f = fixture();
    const id = runWatch(f.id);
    override = (path) =>
      path === PATH_A ? new Response("nope", { status: 500 }) : undefined;
    await tick();
    expect(row(id).progress).toMatchObject({
      failures: 1,
      checkError: FAILED_TEXT,
      lastCheckedAtMs: now,
    });
    expect(watchStore.summary(id)?.checkError).toBe(FAILED_TEXT);
    override = undefined;
    runs.set(RUN_A, completed("failure"));
    await next([id]);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(row(id).state).toBe("completed");
    expect(row(id).progress.failures).toBeUndefined();
    expect(row(id).progress.checkError).toBeUndefined();
    expect(watchStore.summary(id)?.checkError).toBeUndefined();
  });

  it.each<[string, (p: Record<string, unknown>) => void]>([
    [
      "a check time other than the match's",
      (p) => void (p.lastCheckedAtMs = (p.lastCheckedAtMs as number) + 1),
    ],
    ["no check time", (p) => void delete p.lastCheckedAtMs],
    ["a retry deadline", (p) => void (p.deliveryRetryAtMs = now + 1_000)],
    [
      "an unknown delivery detail",
      (p) => void ((p.delivery as Record<string, unknown>).detail = SENTINEL),
    ],
    [
      "a pending reason on a delivered status",
      (p) =>
        void ((p.delivery as Record<string, unknown>).detail =
          WATCH_DELIVERY_REASONS.turnNotStarted),
    ],
  ])(
    "a settled Watch with %s claims no outcome and shows the fixed text",
    async (_name, damage) => {
      const f = fixture();
      const id = runWatch(f.id);
      runs.set(RUN_A, completed("failure"));
      await tick();
      await until(() => row(id).state === "completed");
      rewrite(id, (_d, p) => damage(p));
      const summary = watchStore.summary(id);
      expect(JSON.stringify(summary)).not.toContain(SENTINEL);
      expect(summary?.checkError).toBe(UNREADABLE_TEXT);
      expect(summary?.lastMatch).toBeUndefined();
      expect(summary?.delivery).toBeUndefined();
      expect(summary?.lastCheckedAtMs).toBeUndefined();
      // History recorded by the check is its own, validated apart.
      expect(history(id)).toMatchObject([
        { actionsRun: ref("failure"), delivery: { state: "delivered" } },
      ]);
    },
  );

  it("control: a settled Watch as delivery saves it shows its outcome", async () => {
    const f = fixture();
    const id = runWatch(f.id);
    runs.set(RUN_A, completed("failure"));
    await tick();
    await until(() => row(id).state === "completed");
    const summary = watchStore.summary(id);
    expect(summary?.checkError).toBeUndefined();
    expect(summary?.lastMatch).toMatchObject({ actionsRun: ref("failure") });
    expect(summary?.delivery?.state).toBe("delivered");
  });

  it("control: every status its writers save is usable", () => {
    const definition = {
      name: "Run",
      source: { kind: "githubActionsRun", repo: "acme/web", runId: RUN_A },
      reaction: { kind: "promptSession", prompt: "Check." },
      frequency: "once",
      authority: { route: "local-pat", accountId: 42, login: "octo" },
      actionsRunPin: {
        nodeId: NODE(RUN_A),
        repositoryId: 41,
        repositoryNodeId: REPO_NODE,
      },
    } as const;
    const at = 1_800_000_000_000;
    const match = {
      id: randomUUID(),
      count: 1,
      matchedAtMs: at,
      actionsRun: ref("failure"),
    };
    const usable = (
      state: string,
      progress: Record<string, unknown>,
    ): boolean =>
      !(
        "error" in
        savedActionsRunState({
          sessionId: "s-writer-table",
          state: state as "active",
          definition,
          progress: {
            cursor: { actionsRun: { attempt: 1 } },
            actionsRunSessionId: "s-writer-table",
            ...progress,
          },
        })
      );
    const owedAt = (delivery: Record<string, unknown>, extra = {}) => ({
      lastCheckedAtMs: at,
      lastMatch: match,
      delivery: { atMs: at + 5, ...delivery },
      ...extra,
    });
    // Waiting: after a create or a check, after a failed check.
    expect(usable("active", { lastCheckedAtMs: at })).toBe(true);
    expect(usable("paused", { lastCheckedAtMs: at })).toBe(true);
    expect(usable("expired", { lastCheckedAtMs: at })).toBe(true);
    for (const text of [FAILED_TEXT, THROTTLED_TEXT])
      expect(
        usable("active", {
          lastCheckedAtMs: at,
          failures: 3,
          checkError: text,
        }),
      ).toBe(true);
    // Owed: as a check or create writes it, and each deferral.
    expect(usable("active", owedAt({ state: "pending" }))).toBe(true);
    for (const detail of [
      THROTTLED_TEXT,
      FAILED_TEXT,
      WATCH_DELIVERY_REASONS.githubConnection,
      WATCH_DELIVERY_REASONS.targetUnavailable,
      WATCH_DELIVERY_REASONS.turnNotStarted,
    ])
      expect(
        usable(
          "active",
          owedAt({ state: "pending", detail }, { deliveryRetryAtMs: at + 9 }),
        ),
      ).toBe(true);
    expect(usable("paused", owedAt({ state: "pending" }))).toBe(true);
    expect(usable("active", owedAt({ state: "delivering" }))).toBe(true);
    expect(usable("expired", owedAt({ state: "delivering" }))).toBe(true);
    // Settled: each outcome delivery records, and expiry.
    expect(usable("completed", owedAt({ state: "delivered" }))).toBe(true);
    expect(usable("expired", owedAt({ state: "delivered" }))).toBe(true);
    for (const [state, detail] of [
      ["interrupted", WATCH_DELIVERY_REASONS.interrupted],
      ["interrupted", WATCH_DELIVERY_REASONS.turnStopped],
      ["failed", WATCH_DELIVERY_REASONS.turnFailed],
      ["uncertain", WATCH_DELIVERY_REASONS.uncertain],
    ])
      expect(usable("completed", owedAt({ state, detail }))).toBe(true);
    expect(usable("expired", owedAt({ state: "expired" }))).toBe(true);
    expect(
      usable(
        "expired",
        owedAt(
          { state: "expired", detail: THROTTLED_TEXT },
          { deliveryRetryAtMs: at + 9 },
        ),
      ),
    ).toBe(true);
  });
});

describe("a damaged Watch claims no current outcome", () => {
  it.each<
    [string, (d: Record<string, unknown>, p: Record<string, unknown>) => void]
  >([
    [
      "a cursor at another attempt",
      (_d, p) => void (p.cursor = { actionsRun: { attempt: 2 } }),
    ],
    [
      "a check time other than the match's",
      (_d, p) => void (p.lastCheckedAtMs = (p.lastCheckedAtMs as number) + 1),
    ],
    ["no delivery status", (_d, p) => void delete p.delivery],
    ["a lost pin", (d) => void (d.actionsRunPin = null)],
    ["a foreign progress field", (_d, p) => void (p.unknown = 2)],
  ])(
    "a stored failure restored as a success with %s shows no match, outcome or check time after reopen",
    async (_name, damage) => {
      const f = fixture();
      const id = await owedWhileArchived(f.id);
      sessionStore.setArchived(f.id, true);
      rewrite(id, (d, p) => {
        (
          (p.lastMatch as Record<string, unknown>).actionsRun as Record<
            string,
            unknown
          >
        ).conclusion = "success";
        damage(d, p);
      });
      closeDb();
      const summary = watchStore.summary(id)!;
      expect(summary.checkError).toBe(UNREADABLE_TEXT);
      expect(summary.lastMatch).toBeUndefined();
      expect(summary.lastCheckedAtMs).toBeUndefined();
      expect(JSON.stringify(summary)).not.toContain("success");
      // At most the safe sign that an obligation is blocked.
      if (summary.delivery)
        expect(summary.delivery).toEqual({
          state: "pending",
          atMs: expect.any(Number),
          detail: UNREADABLE_TEXT,
        });
      // Its settings and the history its check recorded stay.
      expect(summary.name).toBe(`Run ${RUN_A}`);
      expect(watchStore.detail(id)?.history).toMatchObject([
        { actionsRun: ref("failure"), delivery: { state: "pending" } },
      ]);
      expect(watchStore.detail(id)?.prompt).toBe(`Check run ${RUN_A}.`);
    },
  );
});

describe("an Actions run Watch is bound to the session it was created for", () => {
  const BINDING = "actionsRunSessionId";
  const bindingOf = (id: string) =>
    (JSON.parse(rawOf(id).progress_json) as Record<string, unknown>)[BINDING];
  const visible = (sessionId: string) =>
    sessionStore.upsert({
      id: sessionId,
      harness: "pi",
      agentType: "assistant",
      messageCount: 1,
    });
  // The user's own commands check the session against the real public
  // session list: lend this file's hub stand-in the real hub's list.
  beforeEach(async () => {
    const real = await vi.importActual<typeof import("../hub.ts")>("../hub.ts");
    Object.assign(fakeHub, {
      listSessions: real.hub.listSessions.bind(real.hub),
    });
  });
  afterEach(() => {
    delete (fakeHub as { listSessions?: unknown }).listSessions;
  });

  it("a waiting Watch moved to another session is never read, delivered or rewritten there, beside a healthy peer", async () => {
    const a = fixture();
    const b = fixture();
    const healthyTarget = fixture();
    const moved = runWatch(a.id, RUN_B);
    const healthy = runWatch(healthyTarget.id);
    await tick();
    getDb()
      .prepare("UPDATE session_watches SET session_id = ? WHERE id = ?")
      .run(b.id, moved);
    expect(row(moved).sessionId).toBe(b.id);
    const stored = rawOf(moved);
    runs.set(RUN_A, completed("success"));
    runs.set(RUN_B, completed("failure"));
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    await until(() => !owed(healthy));
    await b.scheduler.wake(b.id);
    await a.scheduler.wake(a.id);
    await settleQueued();
    expect(calls).not.toContain(PATH_B);
    expect(calls.filter((sent) => sent === PATH_A)).toHaveLength(1);
    expect(healthyTarget.driver.promptTexts).toHaveLength(1);
    expect(row(healthy).progress.delivery?.state).toBe("delivered");
    expect(rawOf(moved)).toEqual(stored);
    expect(history(moved)).toEqual([]);
    expect(a.driver.promptTexts).toEqual([]);
    expect(b.driver.promptTexts).toEqual([]);
    expect(userEntries(b.id)).toEqual([]);
    expect(watchStore.summary(moved)?.checkError).toBe(UNREADABLE_TEXT);
  });

  it.each<[string, (p: Record<string, unknown>, other: string) => void]>([
    ["no session binding", (p) => void delete p[BINDING]],
    ["a malformed session binding", (p) => void (p[BINDING] = 7)],
    ["an empty session binding", (p) => void (p[BINDING] = "")],
    ["another session's binding", (p, other) => void (p[BINDING] = other)],
  ])(
    "a delivering match with %s is never looked up, proven, delivered or repaired, after a restart too",
    async (_name, damage) => {
      const f = fixture();
      const other = fixture();
      const id = await owedWhileArchived(f.id);
      rewrite(id, (_d, p) => {
        // As a crash during its delivery leaves it.
        p.delivery = { state: "delivering", atMs: now };
        damage(p, other.id);
      });
      const stored = rawOf(id);
      closeDb();
      const looked: string[] = [];
      recoverWatchDeliveries((sessionId, key) => {
        looked.push(`${sessionId} ${key}`);
        return "absent";
      });
      await f.scheduler.wake(f.id);
      await other.scheduler.wake(other.id);
      await settleQueued();
      now += GITHUB_WATCH_INTERVAL_MS;
      await tick();
      await settleQueued();
      expect(looked).toEqual([]);
      expect(calls).toEqual([]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(other.driver.promptTexts).toEqual([]);
      expect(userEntries(f.id)).toEqual([]);
      expect(rawOf(id)).toEqual(stored);
      expect(history(id)).toMatchObject([
        { actionsRun: ref("failure"), delivery: { state: "pending" } },
      ]);
      const summary = watchStore.summary(id);
      expect(summary?.checkError).toBe(UNREADABLE_TEXT);
      expect(summary?.delivery).toMatchObject({
        state: "delivering",
        detail: UNREADABLE_TEXT,
      });
      expect(summary?.lastMatch).toBeUndefined();
      // Its safe controls still work.
      visible(f.id);
      await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
      expect(row(id).state).toBe("paused");
      expect(rawOf(id).progress_json).toBe(stored.progress_json);
      await changeWatch({ kind: "delete", id }, () => false);
      expect(watchStore.get(id)).toBeUndefined();
    },
  );

  it("its binding is written at creation, kept by every writer through delivery and shown nowhere", async () => {
    const f = fixture();
    visible(f.id);
    const id = runWatch(f.id);
    expect(bindingOf(id)).toBe(f.id);
    override = (path) =>
      path === PATH_A ? new Response("nope", { status: 500 }) : undefined;
    await tick();
    expect(row(id).progress.failures).toBe(1);
    expect(bindingOf(id)).toBe(f.id);
    override = undefined;
    await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
    await changeWatch(
      {
        kind: "update",
        id,
        version: row(id).version,
        edit: { name: "Renamed run" },
      },
      () => false,
    );
    await changeWatch({ kind: "setPaused", id, paused: false }, () => false);
    expect(row(id).definition.name).toBe("Renamed run");
    expect(bindingOf(id)).toBe(f.id);
    runs.set(RUN_A, completed("failure"));
    now += 60 * 60_000;
    await tick();
    await until(() => row(id).state === "completed");
    expect(row(id).progress.delivery?.state).toBe("delivered");
    expect(bindingOf(id)).toBe(f.id);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(history(id)).toMatchObject([
      { actionsRun: ref("failure"), delivery: { state: "delivered" } },
    ]);
    for (const shown of [watchStore.summary(id), watchStore.detail(id)])
      expect(JSON.stringify(shown)).not.toContain(BINDING);
  });

  it("an owed match that expires keeps its binding and its history records the expiry", async () => {
    const f = fixture();
    const id = await owedWhileArchived(f.id);
    sessionStore.setArchived(f.id, true);
    rewrite(id, (d) => void (d.expiresAtMs = now + 1_000));
    now += 2_000;
    await tick();
    expect(row(id).state).toBe("expired");
    expect(row(id).progress.delivery?.state).toBe("expired");
    expect(bindingOf(id)).toBe(f.id);
    expect(history(id)).toMatchObject([
      { actionsRun: ref("failure"), delivery: { state: "expired" } },
    ]);
    expect(watchStore.summary(id)?.checkError).toBeUndefined();
  });
});
