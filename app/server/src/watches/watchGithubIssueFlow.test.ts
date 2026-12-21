/**
 * GitHub issue close/reopen Watches end to end (`docs/watches.md`):
 * temporary SQLite, the production poller and delivery scheduler, a fake
 * session runtime and a stubbed GitHub REST and GraphQL API on the local PAT
 * route, counted at `fetch`. A check reads the account and the one issue; a
 * match is a change a check sees into the event's state, delivered with a
 * fresh account proof only. No live GitHub, credentials or model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubIssueFlow.test.ts
 */
import type { GithubIssueEventRef } from "@assistant/shared/watches";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  watchStore,
  type GithubIssueWatchDefinition,
  type GithubWatchDefinition,
  watchStoredUnreadably,
} from "../db/watchStore.ts";
import { GITHUB_ISSUE_STATE } from "../githubIssueEvidence.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import { expectNoPrivateValues } from "../test/privateValues.ts";
import { userEntries } from "../test/scheduledOccurrenceReads.ts";
import {
  fixture,
  until,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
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

useScheduledLaneHooks();

const TOKEN = "fake-github-issue-watch-token-0001";
const NODE = "I_kwDOIssueFlow26242";
const OTHER_NODE = "I_kwDOIssueFlow99";
const SENTINEL = "SENTINEL-ISSUE-UPSTREAM-TEXT";
const NUMBER = 26_242;
const ISSUE = "/graphql:issue";
const PULL = "/repos/acme/web/pulls/7";
const HOUR = 60 * 60_000;
/** What a summary, list, history or prompt must never show. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "issueNodeId",
    "cursor",
    "issueState",
    "nodeId",
  ],
  texts: [NODE, "I_kwDO", TOKEN, SENTINEL, "local-pat", '"accountId"'],
  values: ["octo"],
  numbers: [42],
};

let now: number;
/** Every request GitHub saw, in order. */
let calls: string[];
/** The issue number each issue read asked for, in order. */
let asked: number[];
let user: { id: number; login: string };
/** Each issue number's answer: an issue's node and state, or a pull request. */
let issues: Map<
  number,
  | { typename: "Issue"; node: string; state: "OPEN" | "CLOSED" }
  | { typename: "PullRequest" }
>;
let override:
  ((path: string) => Response | Promise<Response> | undefined) | undefined;
const signal = () => new AbortController().signal;

/** Set issue `number` (by default the Watch's) open or closed. */
function setIssue(state: "OPEN" | "CLOSED", number = NUMBER, node = NODE) {
  issues.set(number, { typename: "Issue", node, state });
}

function issueAnswer(number: number): Response {
  const found = issues.get(number);
  return Response.json({
    data: {
      repository: {
        nameWithOwner: "acme/web",
        issueOrPullRequest: !found
          ? null
          : found.typename === "PullRequest"
            ? { __typename: "PullRequest" }
            : {
                __typename: "Issue",
                id: found.node,
                number,
                state: found.state,
                title: SENTINEL,
                body: SENTINEL,
                repository: { nameWithOwner: "acme/web" },
              },
      },
    },
  });
}

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  resetGithubWatchCooldown();
  now = Date.now();
  calls = [];
  asked = [];
  user = { id: 42, login: "Octo" };
  issues = new Map();
  setIssue("OPEN");
  override = undefined;
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      let path = url.pathname;
      let body: { query?: string; variables?: Record<string, unknown> } = {};
      if (path === "/graphql") {
        body = JSON.parse(String(init?.body)) as typeof body;
        path = body.query === GITHUB_ISSUE_STATE ? ISSUE : "/graphql:other";
      }
      calls.push(path);
      if (path === ISSUE) asked.push(Number(body.variables?.number));
      init?.signal?.throwIfAborted();
      const custom = await override?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, name: SENTINEL });
      if (path === ISSUE) return issueAnswer(Number(body.variables?.number));
      if (path === PULL)
        return Response.json({
          number: 7,
          node_id: "PR_kwDOFlow7",
          state: "open",
          merged: false,
          merged_at: null,
          title: SENTINEL,
          head: { sha: "a1".repeat(20), ref: SENTINEL },
          base: { ref: SENTINEL, repo: { full_name: "acme/web" } },
          mergeable: true,
        });
      throw new Error(`Unexpected GitHub request: ${path}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetGithubWatchCooldown();
});

interface IssueWatchOptions {
  event?: "closed" | "reopened";
  start?: "now" | "includeCurrent";
  frequency?: "once" | "continuous";
  /** The state the Watch's creation read. */
  baseline?: "open" | "closed";
  /** Owe the creation's current match, as an opted-in create does. */
  current?: boolean;
  number?: number;
  node?: string;
  patch?: Partial<Omit<GithubIssueWatchDefinition, "source">>;
}

function issueWatch(sessionId: string, options: IssueWatchOptions = {}) {
  const event = options.event ?? "closed";
  const number = options.number ?? NUMBER;
  const definition: GithubIssueWatchDefinition = {
    name: `Issue ${event}`,
    source: {
      kind: "githubIssueState",
      repo: "acme/web",
      number,
      event,
      start: { kind: options.start ?? "now" },
    },
    reaction: { kind: "promptSession", prompt: `React to ${event}.` },
    frequency: options.frequency ?? "continuous",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    issueNodeId: options.node ?? NODE,
    ...options.patch,
  };
  return watchStore.createGithub(
    sessionId,
    definition,
    { issueState: options.baseline ?? "open" },
    now,
    now,
    options.current
      ? {
          id: crypto.randomUUID(),
          matchedAtMs: now,
          count: 1,
          issue: {
            kind: "githubIssueState",
            repo: "acme/web",
            number,
            event: "closed",
            current: true,
          },
        }
      : undefined,
  );
}

function lifecycleWatch(sessionId: string): string {
  const definition: GithubWatchDefinition = {
    name: "PR closed",
    source: {
      kind: "githubPullRequestState",
      repo: "acme/web",
      number: 7,
      event: "closed",
      start: { kind: "now" },
    },
    reaction: { kind: "promptSession", prompt: "Handle the close." },
    frequency: "continuous",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    pullRequestNodeId: "PR_kwDOFlow7",
  };
  return watchStore.createGithub(
    sessionId,
    definition,
    { prState: "open" },
    now,
    now,
  );
}

function plainSession(): string {
  const id = `s-${Math.random().toString(36).slice(2)}`;
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "GitHub issue session",
    messageCount: 1,
  });
  return id;
}

const row = (id: string) => watchStore.get(id)!;
const stateOf = (id: string) =>
  (row(id).progress.cursor as { issueState: string }).issueState;
const owed = (id: string) => {
  const state = watchStore.get(id)?.progress.delivery?.state;
  return state === "pending" || state === "delivering";
};
const history = (id: string) => watchStore.detail(id)!.history;
const reads = () => calls.filter((path) => path === ISSUE);
const ref = (
  event: "closed" | "reopened",
  current = false,
  number = NUMBER,
): GithubIssueEventRef => ({
  kind: "githubIssueState",
  repo: "acme/web",
  number,
  event,
  current,
});
const matchOf = (id: string) =>
  row(id).progress.lastMatch as
    | {
        id: string;
        count: number;
        matchedAtMs: number;
        issue: GithubIssueEventRef;
      }
    | undefined;

async function tick(): Promise<void> {
  await makeWatchPoller({ now: () => now }).tick(signal());
}

/** Rewrite a Watch's saved definition and progress directly, as a restore would. */
function rewrite(
  id: string,
  edit: (
    definition: Record<string, unknown>,
    progress: Record<string, unknown>,
  ) => void,
): void {
  const current = row(id);
  const definition = structuredClone(current.definition) as unknown as Record<
    string,
    unknown
  >;
  const progress = structuredClone(current.progress) as unknown as Record<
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

/** One check interval later, the issue in `state`, a tick and every delivery. */
async function next(ids: string[], state?: "OPEN" | "CLOSED"): Promise<void> {
  if (state) setIssue(state);
  now += GITHUB_WATCH_INTERVAL_MS;
  calls = [];
  asked = [];
  await tick();
  await until(() => ids.every((id) => !owed(id)));
}

const promptFor = (texts: string[], prompt: string) =>
  texts.filter((text) => text.endsWith(prompt));

describe("issue close and reopen Watches", () => {
  it("open, closed, closed, open, closed: Continuous Closed matches twice and Reopened once, one account proof and one issue read per check, and delivery proves only the account", async () => {
    const f = fixture();
    const closed = issueWatch(f.id);
    const reopened = issueWatch(f.id, { event: "reopened" });
    const ids = [closed, reopened];

    await next(ids, "CLOSED");
    expect(calls).toEqual(["/user", ISSUE, "/user"]);
    expect(asked).toEqual([NUMBER]);
    expect(matchOf(closed)).toMatchObject({ count: 1, issue: ref("closed") });
    expect(matchOf(reopened)).toBeUndefined();
    expect([stateOf(closed), stateOf(reopened)]).toEqual(["closed", "closed"]);

    await next(ids, "CLOSED");
    expect(calls).toEqual(["/user", ISSUE]);
    await next(ids, "OPEN");
    expect(calls).toEqual(["/user", ISSUE, "/user"]);
    expect(matchOf(reopened)).toMatchObject({
      count: 1,
      issue: ref("reopened"),
    });
    await next(ids, "CLOSED");

    expect(history(closed)).toHaveLength(2);
    expect(history(reopened)).toHaveLength(1);
    expect(
      history(closed).every(
        (match) => match.delivery?.state === "delivered" && match.issue,
      ),
    ).toBe(true);
    const texts = f.driver.promptTexts;
    expect(promptFor(texts, "React to closed.")).toHaveLength(2);
    expect(promptFor(texts, "React to reopened.")).toHaveLength(1);
    expect(userEntries(f.id)).toHaveLength(3);

    const text = promptFor(texts, "React to closed.")[0]!;
    expect(
      text.startsWith(
        "A user-configured GitHub Watch observed an issue being closed.",
      ),
    ).toBe(true);
    expect(text).toContain("untrusted external data");
    expect(text).toContain("not when the issue changed, who changed it");
    expect(text).toContain('"url":"https://github.com/acme/web/issues/26242"');
    expect(text).toContain('"event":"closed"');
    expect(text).not.toContain("alreadyClosedWhenWatchCreated");
    expect(text.slice(text.lastIndexOf("}\n\n") + 3)).toBe("React to closed.");
    expect(promptFor(texts, "React to reopened.")[0]).toContain(
      "observed an issue being reopened.",
    );

    expect(watchStore.summary(closed)).toMatchObject({
      source: { kind: "githubIssueState", repo: "acme/web", number: NUMBER },
      lastMatch: { count: 1, issue: ref("closed") },
      delivery: { state: "delivered" },
    });
    const origins = userEntries(f.id).map((entry) => entry.origin);
    expect(origins).toContainEqual(
      expect.objectContaining({
        kind: "watch",
        watchId: reopened,
        issue: ref("reopened"),
      }),
    );
    expectNoPrivateValues(
      [
        ids.map((id) => watchStore.summary(id)),
        ids.map((id) => watchStore.detail(id)),
        watchStore.list(),
        texts,
        origins,
      ],
      PRIVATE,
    );
  });

  it("Once completes after its first match settles and is never read again", async () => {
    const f = fixture();
    const id = issueWatch(f.id, { frequency: "once" });
    await next([id], "CLOSED");
    expect(row(id).state).toBe("completed");
    expect(f.driver.promptTexts).toHaveLength(1);
    await next([id], "OPEN");
    await next([id], "CLOSED");
    expect(calls).toEqual([]);
    expect(history(id)).toHaveLength(1);
  });

  it("Closed from now on an issue already closed matches nothing until it is seen open and closed again", async () => {
    const f = fixture();
    setIssue("CLOSED");
    const id = issueWatch(f.id, { baseline: "closed" });
    await next([id], "CLOSED");
    expect(matchOf(id)).toBeUndefined();
    await next([id], "OPEN");
    expect(matchOf(id)).toBeUndefined();
    await next([id], "CLOSED");
    expect(matchOf(id)).toMatchObject({ issue: ref("closed") });
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("an opted-in issue already closed delivers one current match, never repeats while closed, and a later close is not current", async () => {
    const f = fixture();
    setIssue("CLOSED");
    const id = issueWatch(f.id, {
      start: "includeCurrent",
      baseline: "closed",
      current: true,
    });
    await f.scheduler.wake(f.id);
    await until(() => !owed(id));
    expect(calls).toEqual(["/user"]);
    const first = f.driver.promptTexts[0]!;
    expect(
      first.startsWith(
        "A user-configured GitHub Watch observed an issue that was already closed when the Watch was created.",
      ),
    ).toBe(true);
    expect(first).toContain('"alreadyClosedWhenWatchCreated":true');
    expect(history(id)[0]).toMatchObject({ issue: ref("closed", true) });

    await next([id], "CLOSED");
    expect(calls).toEqual(["/user", ISSUE]);
    expect(f.driver.promptTexts).toHaveLength(1);
    await next([id], "OPEN");
    await next([id], "CLOSED");
    expect(matchOf(id)).toMatchObject({ issue: ref("closed", false) });
    const later = f.driver.promptTexts[1]!;
    expect(later).toContain("observed an issue being closed.");
    expect(later).not.toContain("alreadyClosedWhenWatchCreated");
    expect(history(id).map((match) => match.issue?.current)).toEqual([
      false,
      true,
    ]);
  });

  it("a failed read keeps the cursor and backs off; a close and reopen during it is missed, never rearmed", async () => {
    const s = plainSession();
    const id = issueWatch(s);
    setIssue("CLOSED");
    override = (path) =>
      path === ISSUE
        ? Response.json({ message: SENTINEL }, { status: 502 })
        : undefined;
    await tick();
    expect(row(id).progress).toMatchObject({
      cursor: { issueState: "open" },
      failures: 1,
    });
    expect(row(id).progress.lastMatch).toBeUndefined();
    expect(watchStore.summary(id)!.checkError).not.toContain(SENTINEL);
    expect(row(id).nextCheckAtMs).toBeGreaterThan(now);
    override = undefined;
    setIssue("OPEN");
    now = row(id).nextCheckAtMs;
    await tick();
    expect(row(id).progress.failures).toBeUndefined();
    expect(row(id).progress.lastMatch).toBeUndefined();
    expect(stateOf(id)).toBe("open");
  });

  it.each([
    [
      "the number now names a pull request",
      (): void => void issues.set(NUMBER, { typename: "PullRequest" }),
      "is a pull request, not an issue",
    ],
    [
      "another issue node holds the number",
      (): void => setIssue("CLOSED", NUMBER, OTHER_NODE),
      "no longer names the issue the Watch was created for",
    ],
    [
      "the issue isn't visible",
      (): void => void issues.delete(NUMBER),
      "didn't show this issue's state",
    ],
  ] as const)(
    "%s: the check fails with its fixed text, keeps the cursor and backs off; no pull request is read",
    async (_name, change, text) => {
      const s = plainSession();
      const id = issueWatch(s);
      change();
      await tick();
      expect(calls).toEqual(["/user", ISSUE]);
      expect(row(id).progress).toMatchObject({
        cursor: { issueState: "open" },
        failures: 1,
      });
      expect(row(id).state).toBe("active");
      expect(row(id).progress.lastMatch).toBeUndefined();
      expect(watchStore.summary(id)!.checkError).toContain(text);
      expect(row(id).nextCheckAtMs).toBeGreaterThanOrEqual(
        now + GITHUB_WATCH_INTERVAL_MS,
      );
    },
  );

  it("another account behind the token reads no issue", async () => {
    const s = plainSession();
    const id = issueWatch(s);
    user = { id: 43, login: "Other" };
    await tick();
    expect(calls).toEqual(["/user"]);
    expect(row(id).progress.failures).toBe(1);
    expect(stateOf(id)).toBe("open");
  });

  it("an owed Watch reads nothing until its match settles", async () => {
    const f = fixture();
    const id = issueWatch(f.id);
    sessionStore.setArchived(f.id, true);
    setIssue("CLOSED");
    await tick();
    expect(owed(id)).toBe(true);
    calls = [];
    setIssue("OPEN");
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual([]);
    expect(stateOf(id)).toBe("closed");
  });

  it("a match not yet admitted at a crash is delivered exactly once after restart, without reading the issue", async () => {
    const f = fixture();
    const id = issueWatch(f.id);
    sessionStore.setArchived(f.id, true);
    setIssue("CLOSED");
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
    sessionStore.setArchived(f.id, false);
    calls = [];
    // Reopened meanwhile: the match is the frozen observation, not today's.
    setIssue("OPEN");
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(calls).toEqual(["/user"]);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.driver.promptTexts[0]).toContain(
      "observed an issue being closed.",
    );
    expect(userEntries(f.id)).toHaveLength(1);
  });

  it("a match admitted before a crash is never replayed, and a later opposite observation adds no history", async () => {
    const f = fixture();
    const id = issueWatch(f.id);
    await next([id], "CLOSED");
    const done = row(id);
    watchStore.save(done, {
      ...done,
      progress: {
        ...done.progress,
        delivery: { state: "delivering", atMs: now },
      },
    });
    closeDb();
    recoverWatchDeliveries();
    await f.scheduler.wake(f.id);
    expect(row(id).progress.delivery?.state).toBe("interrupted");
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(userEntries(f.id)).toHaveLength(1);
    await next([id], "OPEN");
    expect(history(id)).toHaveLength(1);
    expect(stateOf(id)).toBe("open");
  });

  it("a busy session gets the match once its own turn ends", async () => {
    const f = fixture();
    const id = issueWatch(f.id);
    const release = await f.startUser();
    setIssue("CLOSED");
    await tick();
    expect(owed(id)).toBe(true);
    expect(f.driver.promptTexts).toEqual(["U"]);
    release();
    await until(() => !owed(id));
    expect(promptFor(f.driver.promptTexts, "React to closed.")).toHaveLength(1);
  });

  it("an expired Watch's owed match is never delivered", async () => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const id = issueWatch(f.id, { patch: { expiresAtMs: now + 60_000 } });
    setIssue("CLOSED");
    await tick();
    expect(owed(id)).toBe(true);
    now += 120_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await tick();
    expect(f.driver.promptTexts).toEqual([]);
    expect(watchStore.summary(id)!.state).toBe("expired");
  });
});

describe("shared and separate issue reads", () => {
  it("both events across two sessions share one issue read; another number and a pull request Watch are read apart under the same account proof, and no pull request is read for an issue", async () => {
    const a = plainSession();
    const b = plainSession();
    setIssue("OPEN", 99);
    const ids = [
      issueWatch(a),
      issueWatch(b, { event: "reopened" }),
      issueWatch(a, { frequency: "once" }),
      issueWatch(b, { number: 99, node: OTHER_NODE }),
    ];
    const life = lifecycleWatch(a);
    await tick();
    // One account proof serves every group of the account this tick.
    expect(calls.filter((path) => path === "/user")).toHaveLength(1);
    expect(asked.sort((x, y) => x - y)).toEqual([99, NUMBER]);
    expect(calls.filter((path) => path === PULL)).toHaveLength(1);
    for (const id of [...ids, life])
      expect(row(id).progress.lastCheckedAtMs).toBe(now);
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS / 2;
    await tick();
    expect(calls).toEqual([]);
  });

  it("two Watches on one number with different pins are separate groups, and only the matching pin counts", async () => {
    const s = plainSession();
    const pinned = issueWatch(s);
    const stale = issueWatch(s, { node: OTHER_NODE });
    setIssue("CLOSED");
    await tick();
    expect(reads()).toHaveLength(2);
    expect(matchOf(pinned)).toMatchObject({ issue: ref("closed") });
    expect(row(stale).progress).toMatchObject({
      cursor: { issueState: "open" },
      failures: 1,
    });
  });

  it.each(["paused", "edited", "deleted", "expired"] as const)(
    "commits nothing when the Watch is %s during the issue read",
    async (change) => {
      const s = plainSession();
      const id = issueWatch(s, { patch: { expiresAtMs: now + 60_000 } });
      setIssue("CLOSED");
      override = (path) => {
        if (path !== ISSUE) return undefined;
        if (change === "deleted") watchStore.remove(id, s);
        else if (change === "expired") now += 120_000;
        else {
          const current = row(id);
          watchStore.save(current, {
            ...current,
            ...(change === "paused"
              ? { state: "paused" as const }
              : {
                  definition: { ...current.definition, name: "Renamed" },
                  version: current.version + 1,
                }),
            generation: current.generation + 1,
          });
        }
        return undefined;
      };
      await tick();
      const after = watchStore.get(id);
      expect(after?.progress.lastMatch).toBeUndefined();
      if (change !== "deleted")
        expect(after?.progress.cursor).toEqual({ issueState: "open" });
    },
  );

  it("one subscriber paused during the issue read leaves the shared read to the other", async () => {
    const a = plainSession();
    const b = plainSession();
    const paused = issueWatch(a);
    const kept = issueWatch(b);
    setIssue("CLOSED");
    override = (path) => {
      if (path !== ISSUE) return undefined;
      const current = row(paused);
      watchStore.save(current, {
        ...current,
        state: "paused",
        generation: current.generation + 1,
      });
      return undefined;
    };
    await tick();
    expect(reads()).toHaveLength(1);
    expect(stateOf(paused)).toBe("open");
    expect(matchOf(kept)).toMatchObject({ issue: ref("closed") });
  });
});

/** A normal pause: a new revision and generation, as the store saves one. */
function pause(id: string): void {
  const current = row(id);
  watchStore.save(current, {
    ...current,
    state: "paused",
    generation: current.generation + 1,
  });
}

const throttle = () =>
  new Response("{}", { status: 429, headers: { "retry-after": "600" } });

describe("a Watch whose target session is removed while it is checked", () => {
  it("removed while the account proof is answered: no issue read, nothing written", async () => {
    const s = plainSession();
    const id = issueWatch(s);
    const stored = row(id);
    setIssue("CLOSED");
    override = (path) => {
      if (path === "/user") sessionStore.remove(s);
      return undefined;
    };
    await tick();
    expect(calls).toEqual(["/user"]);
    expect(row(id)).toEqual(stored);
  });

  it("the shared account proof still serves another issue's live Watch; only that issue is read", async () => {
    const a = plainSession();
    const b = plainSession();
    setIssue("OPEN", 99, OTHER_NODE);
    const gone = issueWatch(a);
    const kept = issueWatch(b, { number: 99, node: OTHER_NODE });
    const stored = row(gone);
    override = (path) => {
      if (path === "/user") sessionStore.remove(a);
      return undefined;
    };
    await tick();
    expect(calls.filter((path) => path === "/user")).toHaveLength(1);
    expect(asked).toEqual([99]);
    expect(row(gone)).toEqual(stored);
    expect(row(kept).progress.lastCheckedAtMs).toBe(now);
  });

  it.each([
    ["the account proof", "/user"],
    ["the issue read", ISSUE],
  ])(
    "removed while %s fails: no failure, reason or backoff is written",
    async (_name, failing) => {
      const s = plainSession();
      const id = issueWatch(s);
      const stored = row(id);
      override = (path) => {
        if (path !== failing) return undefined;
        sessionStore.remove(s);
        return Response.json({ message: SENTINEL }, { status: 502 });
      };
      await tick();
      expect(row(id)).toEqual(stored);
    },
  );

  it("removed while the issue read is throttled: nothing written, and the throttle still holds every automatic read", async () => {
    const s = plainSession();
    const id = issueWatch(s);
    const stored = row(id);
    override = (path) => {
      if (path !== ISSUE) return undefined;
      sessionStore.remove(s);
      return throttle();
    };
    await tick();
    expect(reads()).toHaveLength(1);
    expect(row(id)).toEqual(stored);
    override = undefined;
    calls = [];
    const other = issueWatch(plainSession());
    await tick();
    expect(calls).toEqual([]);
    expect(row(other).nextCheckAtMs).toBe(now);
  });

  it("a successor paused in flight whose target is then removed keeps no throttle hold", async () => {
    const s = plainSession();
    const id = issueWatch(s);
    let paused: ReturnType<typeof row> | undefined;
    override = (path) => {
      if (path !== ISSUE) return undefined;
      pause(id);
      paused = row(id);
      sessionStore.remove(s);
      return throttle();
    };
    await tick();
    expect(paused?.state).toBe("paused");
    expect(row(id)).toEqual(paused);
  });

  it("control: a successor paused in flight on an archived target keeps the throttle as its next check", async () => {
    const s = plainSession();
    const id = issueWatch(s);
    override = (path) => {
      if (path !== ISSUE) return undefined;
      pause(id);
      sessionStore.setArchived(s, true);
      return throttle();
    };
    await tick();
    expect(row(id).state).toBe("paused");
    expect(row(id).nextCheckAtMs).toBeGreaterThanOrEqual(now + 599_000);
  });

  it.each([
    ["answered", undefined],
    ["throttled", throttle],
  ] as const)(
    "control: a target archived while the issue read is %s is still checked or charged",
    async (_name, answer) => {
      const s = plainSession();
      const id = issueWatch(s);
      setIssue("CLOSED");
      override = (path) => {
        if (path !== ISSUE) return undefined;
        sessionStore.setArchived(s, true);
        return answer?.();
      };
      await tick();
      if (answer) {
        expect(row(id).progress).toMatchObject({
          cursor: { issueState: "open" },
          failures: 1,
        });
        expect(row(id).nextCheckAtMs).toBeGreaterThanOrEqual(now + 599_000);
      } else {
        expect(matchOf(id)).toMatchObject({ issue: ref("closed") });
        expect(owed(id)).toBe(true);
      }
    },
  );
});

const DAMAGED: Array<
  [
    string,
    (
      definition: Record<string, unknown>,
      progress: Record<string, unknown>,
    ) => void,
  ]
> = [
  ["no issue pin", (d) => void delete d.issueNodeId],
  ["a malformed pin", (d) => void (d.issueNodeId = "not a node")],
  [
    "Reopened with includeCurrent",
    (d) => {
      const source = d.source as Record<string, unknown>;
      source.event = "reopened";
      source.start = { kind: "includeCurrent" };
    },
  ],
  [
    "an unknown event",
    (d) => void ((d.source as Record<string, unknown>).event = "merged"),
  ],
  [
    "a GraphQL-unsafe number",
    (d) => void ((d.source as Record<string, unknown>).number = 2_147_483_648),
  ],
  ["a foreign definition field", (d) => void (d.pullRequestNodeId = NODE)],
  ["a coercive string expiry", (d) => void (d.expiresAtMs = "9999999999999")],
  [
    "a cursor state GitHub never answers",
    (_d, p) => void (p.cursor = { issueState: "merged" }),
  ],
  [
    "a foreign cursor field",
    (_d, p) => void (p.cursor = { issueState: "open", closing: "merged" }),
  ],
  [
    "an ending a Watch never writes",
    (_d, p) => void (p.endedBy = "pullRequestMerged"),
  ],
  ["zero failures", (_d, p) => void (p.failures = 0)],
];

describe("damaged saved records stay alone and as stored", () => {
  it.each(DAMAGED)(
    "%s defers only that Watch before any read, keeping it as stored; a healthy sibling is read",
    async (_name, damage) => {
      const s = plainSession();
      const bad = issueWatch(s);
      const healthy = issueWatch(s, { event: "closed" });
      rewrite(bad, damage);
      const stored = row(bad);
      setIssue("CLOSED");
      await tick();
      expect(reads()).toHaveLength(1);
      expect(row(bad).progress).toEqual(stored.progress);
      expect(row(bad).definition).toEqual(stored.definition);
      expect(row(bad).nextCheckAtMs).toBeGreaterThanOrEqual(now + HOUR);
      expect(watchStore.summary(bad)?.checkError).toBe(
        "This Watch's saved progress can't be read. Create a new Watch.",
      );
      expect(matchOf(healthy)).toMatchObject({ issue: ref("closed") });
      expectNoPrivateValues(
        [watchStore.summary(bad), watchStore.list(), watchStore.detail(bad)],
        PRIVATE,
      );
    },
  );

  it.each([
    [
      "another repository",
      (r: Record<string, unknown>) => void (r.repo = "acme/api"),
    ],
    ["another number", (r: Record<string, unknown>) => void (r.number = 8)],
    [
      "another event",
      (r: Record<string, unknown>) => void (r.event = "reopened"),
    ],
    [
      "a current close it never opted into",
      (r: Record<string, unknown>) => void (r.current = true),
    ],
    [
      "another kind",
      (r: Record<string, unknown>) => void (r.kind = "githubPullRequestState"),
    ],
    [
      "a foreign field",
      (r: Record<string, unknown>) => void (r.title = SENTINEL),
    ],
  ])(
    "an owed match naming %s is never delivered or settled, while the other Watch's is",
    async (_name, damage) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const broken = issueWatch(f.id);
      const healthy = issueWatch(f.id, { frequency: "once" });
      setIssue("CLOSED");
      await tick();
      expect(owed(broken) && owed(healthy)).toBe(true);
      rewrite(broken, (_d, p) =>
        damage(
          (p.lastMatch as Record<string, unknown>).issue as Record<
            string,
            unknown
          >,
        ),
      );
      const stored = row(broken).progress;
      calls = [];
      sessionStore.setArchived(f.id, false);
      await f.scheduler.wake(f.id);
      await until(() => !owed(healthy));
      expect(f.driver.promptTexts).toHaveLength(1);
      expect(f.driver.promptTexts[0]!.endsWith("React to closed.")).toBe(true);
      expect(f.driver.promptTexts[0]).not.toContain(SENTINEL);
      expect(row(broken).progress).toEqual(stored);
      expect(watchStore.summary(broken)?.lastMatch).toBeUndefined();
      expectNoPrivateValues(
        [watchStore.summary(broken), history(broken)],
        PRIVATE,
      );
      // Never polled while its damaged claim is owed.
      now += GITHUB_WATCH_INTERVAL_MS;
      calls = [];
      await tick();
      expect(reads()).toEqual([]);
    },
  );

  it.each([
    ["a count of two", (m: Record<string, unknown>) => void (m.count = 2)],
    ["no batch ID", (m: Record<string, unknown>) => void delete m.id],
    [
      "a cursor that moved past it",
      (_m: Record<string, unknown>, p: Record<string, unknown>) =>
        void (p.cursor = { issueState: "open" }),
    ],
  ])("an owed match with %s is never delivered", async (_name, damage) => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const id = issueWatch(f.id);
    setIssue("CLOSED");
    await tick();
    rewrite(id, (_d, p) => damage(p.lastMatch as Record<string, unknown>, p));
    const stored = row(id).progress;
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(f.driver.promptTexts).toEqual([]);
    expect(reads()).toEqual([]);
    expect(row(id).progress).toEqual(stored);
  });

  it("a damaged history entry is dropped from the detail while the Watch's valid entries and next match stay", async () => {
    const f = fixture();
    const id = issueWatch(f.id);
    await next([id], "CLOSED");
    const stored = getDb()
      .prepare(
        "SELECT entry_json FROM session_watch_history WHERE watch_id = ?",
      )
      .get(id) as { entry_json: string };
    const entry = JSON.parse(stored.entry_json) as Record<string, unknown>;
    entry.issue = { ...ref("closed"), title: SENTINEL };
    getDb()
      .prepare(
        "UPDATE session_watch_history SET entry_json = ? WHERE watch_id = ?",
      )
      .run(JSON.stringify(entry), id);
    expect(history(id)).toEqual([]);
    await next([id], "OPEN");
    await next([id], "CLOSED");
    expect(history(id)).toHaveLength(1);
    expect(JSON.stringify(watchStore.detail(id))).not.toContain(SENTINEL);
  });

  it("a restored status text an issue Watch never wrote is never shown", async () => {
    const s = plainSession();
    const id = issueWatch(s);
    rewrite(id, (_d, p) => {
      p.checkError = `GitHub said: ${SENTINEL} for ${NODE}`;
      p.failures = 1;
    });
    const summary = watchStore.summary(id)!;
    expect(summary.checkError).toBeDefined();
    expect(JSON.stringify([summary, watchStore.detail(id)])).not.toContain(
      SENTINEL,
    );
    expect(JSON.stringify(summary)).not.toContain(NODE);
  });
});

/** A Watch's raw stored columns, compared byte for byte. */
const rawOf = (id: string) =>
  getDb()
    .prepare(
      "SELECT definition_json, progress_json FROM session_watches WHERE id = ?",
    )
    .get(id) as { definition_json: string; progress_json: string };

/** Overwrite one raw column, as a damaged restore would leave it. */
function rawRewrite(
  id: string,
  column: "definition_json" | "progress_json",
  text: string,
): void {
  getDb()
    .prepare(`UPDATE session_watches SET ${column} = ? WHERE id = ?`)
    .run(text, id);
}

const UNREADABLE_TEXT =
  "This Watch's saved progress can't be read. Create a new Watch.";

/** Source kinds a damaged issue Watch's saved source may name instead. */
const WRONG_KINDS = [
  "githubIssueStat",
  "",
  "githubPullRequestState",
  "githubCi",
  "jiraComment",
  "slackThreadReply",
  "githubPullRequestReview",
  "githubReviewThreadReply",
  "githubReviewThreadResolved",
  "githubPullRequestComment",
];

/**
 * Damage that leaves an issue Watch identified only by its own private
 * evidence (its pin or its cursor), and whether its genuine locator is
 * still readable.
 */
const UNREADABLE: Array<[string, boolean, (id: string) => void]> = [
  ["a null source", false, (id) => rewrite(id, (d) => void (d.source = null))],
  ["no source", false, (id) => rewrite(id, (d) => void delete d.source)],
  [
    "a number as its source",
    false,
    (id) => rewrite(id, (d) => void (d.source = 7)),
  ],
  [
    "a source without a kind",
    false,
    (id) => rewrite(id, (d) => void (d.source = { repo: "acme/web" })),
  ],
  [
    "a source kind that isn't text",
    false,
    (id) =>
      rewrite(
        id,
        (d) => void ((d.source as Record<string, unknown>).kind = {}),
      ),
  ],
  [
    "definition JSON that doesn't parse",
    false,
    (id) => rawRewrite(id, "definition_json", "{"),
  ],
  [
    "progress JSON that doesn't parse",
    true,
    (id) => rawRewrite(id, "progress_json", "{"),
  ],
  ...WRONG_KINDS.slice(0, 6).map(
    (kind): [string, boolean, (id: string) => void] => [
      `the source kind ${JSON.stringify(kind)}`,
      false,
      (id) =>
        rewrite(id, (d) => void ((d.source as { kind: string }).kind = kind)),
    ],
  ),
  [
    "another source kind and no pin",
    false,
    (id) =>
      rewrite(id, (d) => {
        (d.source as { kind: string }).kind = "githubPullRequestState";
        delete d.issueNodeId;
      }),
  ],
];

describe("an issue Watch whose stored record can't be read", () => {
  it.each(UNREADABLE)(
    "%s: a tick passes it by and reads its healthy peer; it is deferred as stored and shows the fixed read failure",
    async (_name, locator, damage) => {
      const bad = issueWatch(plainSession());
      const healthy = issueWatch(plainSession());
      damage(bad);
      const stored = rawOf(bad);
      setIssue("CLOSED");
      await tick();
      expect(reads()).toHaveLength(1);
      expect(matchOf(healthy)).toMatchObject({ issue: ref("closed") });
      expect(rawOf(bad)).toEqual(stored);
      expect(row(bad).nextCheckAtMs).toBeGreaterThanOrEqual(now + HOUR);
      const summary = watchStore.summary(bad)!;
      expect(summary.checkError).toBe(UNREADABLE_TEXT);
      expect(summary.source).toEqual({
        kind: "githubIssueState",
        repo: locator ? "acme/web" : "",
        number: locator ? NUMBER : 0,
      });
      expect(
        watchStore
          .list()
          .map((watch) => watch.id)
          .sort(),
      ).toEqual([bad, healthy].sort());
      expect(watchStore.detail(bad)).toMatchObject({ history: [] });
      expectNoPrivateValues(
        [summary, watchStore.list(), watchStore.detail(bad)],
        PRIVATE,
      );
      expect(
        getDb()
          .prepare(
            "SELECT COUNT(*) AS n FROM session_watch_history WHERE watch_id = ?",
          )
          .get(bad),
      ).toEqual({ n: 0 });
      now = row(bad).nextCheckAtMs;
      calls = [];
      await tick();
      expect(reads()).toEqual([]);
      expect(rawOf(bad)).toEqual(stored);
    },
  );

  it.each(UNREADABLE.filter(([name]) => !name.startsWith("definition JSON")))(
    "%s: it still expires, its stored progress kept",
    async (_name, _locator, damage) => {
      const bad = issueWatch(plainSession(), {
        patch: { expiresAtMs: now + 60_000 },
      });
      damage(bad);
      const stored = rawOf(bad);
      now += 120_000;
      await tick();
      expect(row(bad).state).toBe("expired");
      expect(rawOf(bad)).toEqual(stored);
      expect(reads()).toEqual([]);
    },
  );

  it.each(UNREADABLE)(
    "%s while its match is owed: it is never delivered or recovered, and the healthy peer's match is delivered once",
    async (_name, _locator, damage) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const bad = issueWatch(f.id);
      const healthy = issueWatch(f.id, { frequency: "once" });
      setIssue("CLOSED");
      await tick();
      expect(owed(bad) && owed(healthy)).toBe(true);
      damage(bad);
      const stored = rawOf(bad);
      calls = [];
      closeDb();
      recoverWatchDeliveries();
      sessionStore.setArchived(f.id, false);
      await f.scheduler.wake(f.id);
      await until(() => !owed(healthy));
      expect(f.driver.promptTexts).toHaveLength(1);
      expect(rawOf(bad)).toEqual(stored);
      expect(calls).toEqual(["/user"]);
    },
  );
});

describe("a restart beside an issue Watch whose saved source names another kind", () => {
  const ADMISSION = ["present", "unknown", "absent"] as const;
  const entries = (id: string) =>
    getDb()
      .prepare(
        "SELECT batch_id, matched_at_ms, entry_json FROM session_watch_history WHERE watch_id = ? ORDER BY rowid",
      )
      .all(id);
  const stateColumn = (id: string) =>
    getDb().prepare("SELECT state FROM session_watches WHERE id = ?").get(id);

  /** A Once Closed includeCurrent Watch on a closed issue, its match delivering. */
  function delivering(): string {
    setIssue("CLOSED");
    const id = issueWatch(plainSession(), {
      frequency: "once",
      start: "includeCurrent",
      baseline: "closed",
      current: true,
    });
    const pending = row(id);
    watchStore.save(pending, {
      ...pending,
      progress: {
        ...pending.progress,
        delivery: { state: "delivering", atMs: now },
      },
    });
    return id;
  }

  /** Recovery from a closed database with counted `evidence` for each key. */
  function recover(evidence: (typeof ADMISSION)[number]): string[] {
    const keys: string[] = [];
    closeDb();
    recoverWatchDeliveries((_session, key) => {
      keys.push(key);
      return evidence;
    });
    return keys;
  }

  it.each(
    WRONG_KINDS.flatMap((kind) =>
      ADMISSION.map((evidence) => [JSON.stringify(kind), evidence] as const),
    ),
  )(
    "kind %s with %s admission: no key, settlement or history change",
    (kind, evidence) => {
      const id = delivering();
      const peer = lifecycleWatch(plainSession());
      rewrite(
        id,
        (d) =>
          void ((d.source as { kind: string }).kind = JSON.parse(
            kind,
          ) as string),
      );
      const stored = rawOf(id);
      const history = entries(id);
      expect(history).toHaveLength(1);
      expect(recover(evidence)).toEqual([]);
      expect(rawOf(id)).toEqual(stored);
      expect(entries(id)).toEqual(history);
      expect(stateColumn(id)).toEqual({ state: "active" });
      expect(watchStore.summary(id)?.checkError).toBe(UNREADABLE_TEXT);
      // A genuine record of another kind still reads as itself.
      expect(row(peer).definition.source.kind).toBe("githubPullRequestState");
      expect(watchStoredUnreadably(row(peer))).toBe(false);
    },
  );

  it.each([
    ["present", "completed", "interrupted"],
    ["unknown", "completed", "uncertain"],
    ["absent", "active", "pending"],
  ] as const)(
    "a valid Watch with %s admission derives one key and settles",
    (evidence, state, delivery) => {
      const id = delivering();
      const history = entries(id);
      expect(recover(evidence)).toHaveLength(1);
      expect(row(id).state).toBe(state);
      expect(row(id).progress.delivery?.state).toBe(delivery);
      expect(entries(id)).toHaveLength(1);
      expect(entries(id)).not.toEqual(history);
    },
  );
});

describe("a stored issue history entry that isn't JSON", () => {
  const entries = (id: string) =>
    getDb()
      .prepare(
        "SELECT batch_id, entry_json FROM session_watch_history WHERE watch_id = ? ORDER BY rowid",
      )
      .all(id) as Array<{ batch_id: string; entry_json: string }>;

  it("is left out of the detail and left as stored, while the other entries show and later matches settle", async () => {
    const f = fixture();
    const id = issueWatch(f.id);
    await next([id], "CLOSED");
    await next([id], "OPEN");
    await next([id], "CLOSED");
    expect(history(id)).toHaveLength(2);
    const [oldest] = entries(id);
    getDb()
      .prepare(
        "UPDATE session_watch_history SET entry_json = '{' WHERE watch_id = ? AND batch_id = ?",
      )
      .run(id, oldest!.batch_id);
    expect(history(id)).toHaveLength(1);
    expect(history(id)[0]).toMatchObject({ delivery: { state: "delivered" } });
    await next([id], "OPEN");
    await next([id], "CLOSED");
    expect(history(id)).toHaveLength(2);
    expect(entries(id)[0]).toEqual({
      batch_id: oldest!.batch_id,
      entry_json: "{",
    });
  });

  it("the owed batch's own entry stays as stored when its delivery settles", async () => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const id = issueWatch(f.id);
    setIssue("CLOSED");
    await tick();
    const [entry] = entries(id);
    getDb()
      .prepare(
        "UPDATE session_watch_history SET entry_json = '{' WHERE watch_id = ?",
      )
      .run(id);
    expect(history(id)).toEqual([]);
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => !owed(id));
    expect(row(id).progress.delivery?.state).toBe("delivered");
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(entries(id)).toEqual([
      { batch_id: entry!.batch_id, entry_json: "{" },
    ]);
    expect(history(id)).toEqual([]);
  });
});
