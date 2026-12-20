/**
 * Automatic GitHub Watch reads stop once nothing still needs them
 * (`docs/watches.md`, F011): the shared account proof, a pull request
 * group's first read and a resolution Watch's delivery proof are each
 * checked for demand at every actual send through the gateway, after a queue
 * wait and before every busy retry. Temporary SQLite, the production poller
 * and delivery, a fake session runtime and a fake gateway link whose sends
 * are counted. No live GitHub, credentials or model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubResolutionDemand.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  watchStore,
  type GithubThreadResolutionWatchCursor,
  type GithubWatchDefinition,
  type WatchRecord,
} from "../db/watchStore.ts";
import { githubRequest, type GithubGatewayRequest } from "../githubClient.ts";
import {
  githubConfigForRepo,
  updateGithubSettings,
} from "../githubSettings.ts";
import {
  installRemoteGithub,
  type RemoteGithubHandle,
  type RemoteGithubLimits,
  type RemoteGithubResult,
} from "../remoteGithub.ts";
import { deferred } from "../test/fakeLoginHoldLink.ts";
import {
  fixture,
  seed,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
import { deliverWatchEvent } from "./watchDelivery.ts";
import { watchGithubBatch } from "./watchGithub.ts";
import { resetGithubWatchCooldown } from "./watchGithubPolling.ts";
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

const TOKEN = "fake-github-demand-watch-token-0001";
const NODE7 = "PR_kwDODemand7";
const NODE8 = "PR_kwDODemand8";
const T51 = "PRRT_kwDODemand51";
const USER = "/user";
const PULL7 = "/repos/acme/web/pulls/7";
const PULL8 = "/repos/acme/web/pulls/8";
const HOLD = "/repos/acme/hold";
const STATE = (thread: string) => `/graphql:${thread}`;
const AUTHORITY = {
  route: "gateway-app",
  accountId: 42,
  login: "octo",
} as const;
const BUSY: RemoteGithubResult = { ok: false, code: "github_busy" };

let now: number;
/** Every request the fake edge saw, in order; a state read names its thread. */
let edge: string[];
let answer: (
  request: GithubGatewayRequest,
  path: string,
) => Promise<RemoteGithubResult>;
let handle: RemoteGithubHandle | undefined;

function ok(body: unknown): RemoteGithubResult {
  return {
    ok: true,
    answer: {
      status: 200,
      headers: {},
      body: JSON.stringify(body),
      login: "octo",
    },
  };
}

function pullOf(number: number, node: string) {
  return {
    number,
    node_id: node,
    state: "open",
    merged: false,
    merged_at: null,
    title: "t",
    body: "b",
    head: { sha: "a1".repeat(20), ref: "h" },
    base: { ref: "main", sha: "e".repeat(40), repo: { full_name: "acme/web" } },
    mergeable: true,
  };
}

/** GitHub as the edge forwards it: account 42, both pulls open, T51 resolved. */
function edgeDefault(path: string): RemoteGithubResult {
  if (path === USER) return ok({ id: 42, login: "Octo" });
  if (path === PULL7) return ok(pullOf(7, NODE7));
  if (path === PULL8) return ok(pullOf(8, NODE8));
  if (path === STATE(T51))
    return ok({
      data: {
        node: {
          __typename: "PullRequestReviewThread",
          id: T51,
          isResolved: true,
          pullRequest: {
            number: 7,
            repository: { nameWithOwner: "acme/web" },
          },
        },
      },
    });
  throw new Error(`Unexpected GitHub request: ${path}`);
}

/** Client mode with an edge whose App covers every repository of `acme`. */
async function gateway(limits: Partial<RemoteGithubLimits>): Promise<void> {
  handle = installRemoteGithub(
    {
      async call(request) {
        if (request.path === "/user/installations")
          return ok({
            installations: [
              {
                id: 1,
                account: { login: "acme" },
                repository_selection: "all",
              },
            ],
          });
        const path =
          request.path === "/graphql"
            ? STATE(
                String(
                  (request.body as { variables?: { id?: unknown } }).variables
                    ?.id,
                ),
              )
            : request.path;
        edge.push(path);
        return answer(request, path);
      },
    },
    { limits: { refreshMs: 1e9, disconnectedRefreshMs: 1e9, ...limits } },
  );
  handle.connected(true);
  // The App route once the coverage read lands; the PAT route before it.
  await vi.waitFor(() => {
    const config = githubConfigForRepo("acme", "web");
    expect(config).toHaveProperty("gateway");
    expect(config).not.toHaveProperty("credential");
  });
  edge = [];
}

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  resetGithubWatchCooldown();
  now = Date.now();
  edge = [];
  answer = async (_request, path) => edgeDefault(path);
  updateGithubSettings({ enabled: true, token: TOKEN });
});

afterEach(() => {
  handle?.uninstall();
  handle = undefined;
  resetGithubWatchCooldown();
});

function plainSession(): string {
  const id = `s-${Math.random().toString(36).slice(2)}`;
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "GitHub demand session",
    messageCount: 1,
  });
  return id;
}

function resolutionWatch(sessionId: string): string {
  return watchStore.createGithub(
    sessionId,
    {
      name: "Resolution of 51",
      source: {
        kind: "githubReviewThreadResolved",
        repo: "acme/web",
        number: 7,
        rootCommentId: 51,
        start: { kind: "now" },
      },
      reaction: { kind: "promptSession", prompt: "Continue after 51." },
      frequency: "continuous",
      authority: AUTHORITY,
      pullRequestNodeId: NODE7,
      threadId: T51,
    },
    { rootCommentId: 51, threadId: T51, resolved: false },
    now,
    now,
  );
}

function lifecycleWatch(sessionId: string, number = 7): string {
  const definition: GithubWatchDefinition = {
    name: `PR ${number} closed`,
    source: {
      kind: "githubPullRequestState",
      repo: "acme/web",
      number,
      event: "closed",
      start: { kind: "now" },
    },
    reaction: { kind: "promptSession", prompt: "Handle the close." },
    frequency: "continuous",
    authority: AUTHORITY,
    pullRequestNodeId: number === 7 ? NODE7 : NODE8,
  };
  return watchStore.createGithub(
    sessionId,
    definition,
    { prState: "open" },
    now,
    now,
  );
}

const row = (id: string): WatchRecord => watchStore.get(id)!;
const cursorOf = (id: string) =>
  row(id).progress.cursor as GithubThreadResolutionWatchCursor;
const count = (path: string) => edge.filter((sent) => sent === path).length;

/** A normal pause: a new revision and generation, as the store saves one. */
function pause(id: string): void {
  const current = row(id);
  watchStore.save(current, {
    ...current,
    state: "paused",
    generation: current.generation + 1,
  });
}

/** The first send of `path` runs `effect`, then GitHub is busy once. */
function busyOnce(path: string, effect: () => void): void {
  let seen = false;
  answer = async (_request, sent) => {
    if (sent === path && !seen) {
      seen = true;
      effect();
      return BUSY;
    }
    return edgeDefault(sent);
  };
}

async function tick(): Promise<void> {
  await makeWatchPoller({ now: () => now }).tick(new AbortController().signal);
}

/** Everything already queued runs: no timer, only pending callbacks. */
const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

/** One gateway slot, held by another flow's request until `release`. */
async function holdTheSlot(): Promise<{
  release: () => void;
  done: Promise<unknown>;
}> {
  const held = deferred<void>();
  const started = deferred<void>();
  const previous = answer;
  answer = async (request, path) => {
    if (path !== HOLD) return previous(request, path);
    started.resolve();
    await held.promise;
    return ok({});
  };
  const done = githubRequest(
    githubConfigForRepo("acme", "web")!,
    "GET",
    HOLD,
  ).catch(() => undefined);
  await started.promise;
  return { release: () => held.resolve(), done };
}

describe("polling stops an unsent automatic read once no Watch needs it", () => {
  it.each([
    ["identity", USER, [USER]],
    ["initial pull request", PULL7, [USER, PULL7]],
  ] as const)(
    "the last resolution Watch paused while its %s read is busy: no retry, no failure, no match",
    async (_name, busyPath, expected) => {
      await gateway({ busyRetryMs: [1] });
      const id = resolutionWatch(plainSession());
      const before = row(id).nextCheckAtMs;
      busyOnce(busyPath, () => pause(id));
      await tick();
      expect(edge).toEqual(expected);
      expect(row(id)).toMatchObject({ state: "paused", nextCheckAtMs: before });
      expect(row(id).progress.lastMatch).toBeUndefined();
      expect(row(id).progress.checkError).toBeUndefined();
      expect(row(id).progress.failures).toBeUndefined();
      expect(cursorOf(id).resolved).toBe(false);
    },
  );

  it.each([
    ["identity", USER, [USER, USER, PULL7, STATE(T51)]],
    ["initial pull request", PULL7, [USER, PULL7, PULL7, STATE(T51)]],
  ] as const)(
    "control: a second subscriber of the thread still needs the busy %s read; it is retried and serves that subscriber alone",
    async (_name, busyPath, expected) => {
      await gateway({ busyRetryMs: [1] });
      const paused = resolutionWatch(plainSession());
      const kept = resolutionWatch(plainSession());
      busyOnce(busyPath, () => pause(paused));
      await tick();
      expect(edge).toEqual(expected);
      expect(row(paused).progress.lastMatch).toBeUndefined();
      expect(row(kept).progress.lastMatch).toBeDefined();
      expect(row(kept).progress.delivery?.state).toBe("pending");
    },
  );

  it("control: an active Watch's busy identity and pull request reads are each retried and it matches", async () => {
    await gateway({ busyRetryMs: [1] });
    const id = resolutionWatch(plainSession());
    let user = 0;
    let pull = 0;
    answer = async (_request, path) => {
      if (path === USER && ++user === 1) return BUSY;
      if (path === PULL7 && ++pull === 1) return BUSY;
      return edgeDefault(path);
    };
    await tick();
    expect(edge).toEqual([USER, USER, PULL7, PULL7, STATE(T51)]);
    expect(row(id).progress.lastMatch).toBeDefined();
  });

  it.each([
    ["identity", USER, [USER, USER, PULL7]],
    ["initial pull request", PULL7, [USER, PULL7, PULL7]],
  ] as const)(
    "control: a lifecycle Watch of the same pull request still needs the busy %s read; no thread read leaves for the paused resolution Watch",
    async (_name, busyPath, expected) => {
      await gateway({ busyRetryMs: [1] });
      const s = plainSession();
      const resolution = resolutionWatch(s);
      const lifecycle = lifecycleWatch(s);
      busyOnce(busyPath, () => pause(resolution));
      await tick();
      expect(edge).toEqual(expected);
      expect(row(lifecycle).progress.lastCheckedAtMs).toBe(now);
      expect(row(resolution).progress.lastMatch).toBeUndefined();
    },
  );

  it("the shared proof outlives the group that started it while a concurrent group still needs it; that group alone is read", async () => {
    await gateway({ busyRetryMs: [1] });
    const s = plainSession();
    const resolution = resolutionWatch(s);
    const other = lifecycleWatch(s, 8);
    busyOnce(USER, () => pause(resolution));
    await tick();
    expect(edge).toEqual([USER, USER, PULL8]);
    expect(row(other).progress.lastCheckedAtMs).toBe(now);
    expect(row(resolution).progress.lastMatch).toBeUndefined();
  });

  it("another pull request's live Watch never justifies retrying this pull request's busy first read", async () => {
    await gateway({ busyRetryMs: [1] });
    const s = plainSession();
    const resolution = resolutionWatch(s);
    const other = lifecycleWatch(s, 8);
    busyOnce(PULL7, () => pause(resolution));
    await tick();
    expect([count(USER), count(PULL7), count(PULL8)]).toEqual([1, 1, 1]);
    expect(edge).not.toContain(STATE(T51));
    expect(row(other).progress.lastCheckedAtMs).toBe(now);
    expect(row(resolution).progress.checkError).toBeUndefined();
  });

  it.each([USER, PULL7])(
    "control: a successful %s answer already in flight when the Watch pauses is accepted once; nothing later leaves",
    async (path) => {
      await gateway({ busyRetryMs: [1] });
      const id = resolutionWatch(plainSession());
      answer = async (_request, sent) => {
        if (sent === path) pause(id);
        return edgeDefault(sent);
      };
      await tick();
      expect(edge).toEqual(path === USER ? [USER] : [USER, PULL7]);
      expect(row(id).progress.checkError).toBeUndefined();
    },
  );

  it.each(["paused", "active"] as const)(
    "an identity read waiting in the gateway queue, the Watch %s when the slot frees",
    async (state) => {
      await gateway({ inFlight: 1 });
      const id = resolutionWatch(plainSession());
      const slot = await holdTheSlot();
      const ticking = tick();
      await drain();
      // Queued, not sent: the only slot is still taken.
      expect(edge).toEqual([HOLD]);
      if (state === "paused") pause(id);
      slot.release();
      await slot.done;
      await ticking;
      expect(edge).toEqual(
        state === "paused" ? [HOLD] : [HOLD, USER, PULL7, STATE(T51)],
      );
      expect(row(id).progress.checkError).toBeUndefined();
      if (state === "active") expect(row(id).progress.lastMatch).toBeDefined();
    },
  );
});

describe("one batch's shared account proof", () => {
  class Gone extends Error {}

  it("abandoned before a send, it is not shared with a later compatible connect, even one made before the abandonment settles; ordinary answers stay shared", async () => {
    await gateway({ busyRetryMs: [1] });
    const batch = watchGithubBatch();
    let wanted = true;
    let later: ReturnType<typeof batch.connect> | undefined;
    busyOnce(USER, () => (wanted = false));
    const first = batch
      .connect({ owner: "acme", repo: "web" }, undefined, {
        demand: () => {
          if (wanted) return;
          // Right after this refusal, before the proof's rejection settles.
          queueMicrotask(() => {
            later ??= batch.connect({ owner: "acme", repo: "web" }, undefined, {
              demand: () => {},
            });
          });
          throw new Gone();
        },
      })
      .catch((error: unknown) => error);
    expect(await first).toBeInstanceOf(Gone);
    await vi.waitFor(() => expect(later).toBeDefined());
    expect((await later!).binding).toEqual(AUTHORITY);
    // A third connect shares the later proof's answer.
    await batch.connect({ owner: "acme", repo: "web" });
    expect(edge).toEqual([USER, USER]);
  });

  it("a genuine failure is shared by every waiting connect and not retried for one that still wants it", async () => {
    await gateway({ busyRetryMs: [1] });
    const batch = watchGithubBatch();
    answer = async (_request, path) =>
      path === USER
        ? { ok: false, code: "github_unreachable" }
        : edgeDefault(path);
    const connects = [0, 1].map(() =>
      batch
        .connect({ owner: "acme", repo: "web" }, undefined, {
          demand: () => {},
        })
        .catch((error: unknown) => error),
    );
    const [a, b] = await Promise.all(connects);
    expect(a).toBe(b);
    expect(edge).toEqual([USER]);
  });
});

describe("a resolution Watch's delivery proof", () => {
  /** A genuine owed match, saved while no session runtime was there to run it. */
  async function owedMatch(): Promise<{ id: string; sessionId: string }> {
    await gateway({ busyRetryMs: [1] });
    const sessionId = plainSession();
    const id = resolutionWatch(sessionId);
    await tick();
    expect(row(id).progress.delivery?.state).toBe("pending");
    edge = [];
    return { id, sessionId };
  }

  it("the Watch paused while its proof is busy: no retry, no prompt, the batch left as stored", async () => {
    const { id, sessionId } = await owedMatch();
    const f = fixture({ driver: seed(sessionId) });
    busyOnce(USER, () => pause(id));
    await deliverWatchEvent(f.driver, () => true);
    expect(edge).toEqual([USER]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(row(id).progress.delivery).toEqual({
      state: "pending",
      atMs: expect.any(Number),
    });
    expect(row(id).progress.deliveryRetryAtMs).toBeUndefined();
  });

  it("losing permission to start while the proof is busy yields: no retry, nothing written; a later permitted attempt delivers once", async () => {
    const { id, sessionId } = await owedMatch();
    const f = fixture({ driver: seed(sessionId) });
    let allowed = true;
    busyOnce(USER, () => (allowed = false));
    const stored = row(id);
    await deliverWatchEvent(f.driver, () => allowed);
    expect(edge).toEqual([USER]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(row(id)).toEqual(stored);

    allowed = true;
    edge = [];
    answer = async (_request, path) => edgeDefault(path);
    await deliverWatchEvent(f.driver, () => allowed);
    expect(edge).toEqual([USER]);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(row(id).progress.delivery?.state).toBe("delivered");
  });

  it("control: a busy proof of a batch still owed is retried once and delivers once", async () => {
    const { id, sessionId } = await owedMatch();
    const f = fixture({ driver: seed(sessionId) });
    busyOnce(USER, () => {});
    await deliverWatchEvent(f.driver, () => true);
    expect(edge).toEqual([USER, USER]);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(row(id).progress.delivery?.state).toBe("delivered");
  });

  it("a proof waiting in the gateway queue is never sent once the Watch is paused", async () => {
    const { id, sessionId } = await owedMatch();
    handle!.uninstall();
    await gateway({ inFlight: 1 });
    const f = fixture({ driver: seed(sessionId) });
    const slot = await holdTheSlot();
    const delivering = deliverWatchEvent(f.driver, () => true);
    await drain();
    expect(edge).toEqual([HOLD]);
    pause(id);
    slot.release();
    await slot.done;
    await delivering;
    expect(edge).toEqual([HOLD]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(row(id).progress.deliveryRetryAtMs).toBeUndefined();
  });
});
