/**
 * An issue group's automatic reads need a Watch still usable at every
 * actual send (`docs/watches.md`): the shared account proof, each comment
 * list page and the state-only read are refused once the only Watch that
 * needed them is damaged in storage while its revision stays the same,
 * after a gateway queue wait and before every busy retry alike. Live
 * siblings still sustain their own reads, a proven state stays, and a
 * throttle stays honoured. Temporary SQLite, the production poller, a fake
 * session runtime and a fake gateway link whose sends are counted. No live
 * GitHub, credentials or model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubIssueCommentDemand.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  watchStore,
  type GithubIssueCommentWatchCursor,
  type GithubIssueCommentWatchDefinition,
  type GithubIssueWatchDefinition,
  type WatchRecord,
} from "../db/watchStore.ts";
import { githubRequest, type GithubGatewayRequest } from "../githubClient.ts";
import { GITHUB_ISSUE_COMMENTS } from "../githubIssueCommentEvidence.ts";
import { GITHUB_ISSUE_STATE } from "../githubIssueEvidence.ts";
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
import { useScheduledLaneHooks } from "../test/scheduledPromptLane.ts";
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

const TOKEN = "fake-github-issue-demand-token-0001";
const NUMBER = 4_242;
const OTHER_NUMBER = 4_243;
const NODES: Record<number, string> = {
  [NUMBER]: "I_kwDOIssueDemand42",
  [OTHER_NUMBER]: "I_kwDOIssueDemand43",
};
const NAMED_ID = 9_001;
const USER = "/user";
const HOLD = "/repos/acme/hold";
/** One comment list page of `number`, by its position: 1 first. */
const LIST = (page: number, number = NUMBER) =>
  `/graphql:list:${number}:${page}`;
const ISSUE = (number = NUMBER) => `/graphql:issue:${number}`;
const AUTHORITY = {
  route: "gateway-app",
  accountId: 42,
  login: "octo",
} as const;
const BUSY: RemoteGithubResult = { ok: false, code: "github_busy" };
const OTHER = { __typename: "User", databaseId: 500 };

let now: number;
/** Every request the fake edge saw, in order. */
let edge: string[];
/** The comments each issue lists, oldest first. */
let comments: Record<number, number[]>;
let answer: (
  request: GithubGatewayRequest,
  path: string,
) => Promise<RemoteGithubResult>;
let handle: RemoteGithubHandle | undefined;

function ok(body: unknown, status = 200): RemoteGithubResult {
  return {
    ok: true,
    answer: {
      status,
      headers: {},
      body: JSON.stringify(body),
      login: "octo",
    },
  };
}

function issueNode(number: number): Record<string, unknown> {
  return {
    __typename: "Issue",
    id: NODES[number],
    number,
    state: "CLOSED",
    repository: { nameWithOwner: "acme/web" },
  };
}

function listAnswer(number: number, page: number): RemoteGithubResult {
  const ids = comments[number] ?? [];
  const from = (page - 1) * 100;
  const slice = ids.slice(from, from + 100);
  const more = from + slice.length < ids.length;
  return ok({
    data: {
      repository: {
        nameWithOwner: "acme/web",
        issueOrPullRequest: {
          ...issueNode(number),
          comments: {
            totalCount: ids.length,
            pageInfo: {
              hasNextPage: more,
              endCursor: more ? `c${page}` : null,
            },
            nodes: slice.map((id) => ({
              fullDatabaseId: String(id),
              createdAt: new Date(now - 60_000).toISOString(),
              author: OTHER,
            })),
          },
        },
      },
    },
  });
}

/** GitHub as the edge forwards it: account 42, both issues closed. */
function edgeDefault(path: string): RemoteGithubResult {
  if (path === USER) return ok({ id: 42, login: "Octo" });
  const [, kind, number, page] = path.split(":");
  if (kind === "list") return listAnswer(Number(number), Number(page));
  if (kind === "issue")
    return ok({
      data: {
        repository: {
          nameWithOwner: "acme/web",
          issueOrPullRequest: issueNode(Number(number)),
        },
      },
    });
  throw new Error(`Unexpected GitHub request: ${path}`);
}

/** The path a request is counted under: a GraphQL read names its issue and page. */
function pathOf(request: GithubGatewayRequest): string {
  if (request.path !== "/graphql") return request.path;
  const body = request.body as {
    query?: string;
    variables?: { number?: unknown; after?: unknown };
  };
  const number = Number(body.variables?.number);
  if (body.query === GITHUB_ISSUE_STATE) return ISSUE(number);
  if (body.query === GITHUB_ISSUE_COMMENTS) {
    const after = body.variables?.after;
    return LIST(after ? Number(String(after).slice(1)) + 1 : 1, number);
  }
  return "/graphql:other";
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
        const path = pathOf(request);
        edge.push(path);
        return answer(request, path);
      },
    },
    { limits: { refreshMs: 1e9, disconnectedRefreshMs: 1e9, ...limits } },
  );
  handle.connected(true);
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
  // Two pages on the watched issue unless a test says otherwise.
  comments = {
    [NUMBER]: Array.from({ length: 150 }, (_, index) => 1_000 + index),
    [OTHER_NUMBER]: [2_000],
  };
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
    title: "GitHub issue demand session",
    messageCount: 1,
  });
  return id;
}

function commentWatch(sessionId: string, number = NUMBER): string {
  const definition: GithubIssueCommentWatchDefinition = {
    name: `Comments on ${number}`,
    source: {
      kind: "githubIssueComment",
      repo: "acme/web",
      number,
      authors: "user",
      authorLogin: "Ada-Lovelace",
      start: { kind: "now" },
    },
    reaction: { kind: "promptSession", prompt: `Answer on ${number}.` },
    frequency: "continuous",
    authority: AUTHORITY,
    issueNodeId: NODES[number]!,
    authorAccountId: NAMED_ID,
  };
  return watchStore.createGithub(
    sessionId,
    definition,
    { issueCommentIds: [] },
    now,
    now,
  );
}

function stateWatch(sessionId: string): string {
  const definition: GithubIssueWatchDefinition = {
    name: "Issue closed",
    source: {
      kind: "githubIssueState",
      repo: "acme/web",
      number: NUMBER,
      event: "closed",
      start: { kind: "now" },
    },
    reaction: { kind: "promptSession", prompt: "React to closed." },
    frequency: "continuous",
    authority: AUTHORITY,
    issueNodeId: NODES[NUMBER]!,
  };
  return watchStore.createGithub(
    sessionId,
    definition,
    { issueState: "open" },
    now,
    now,
  );
}

const row = (id: string): WatchRecord => watchStore.get(id)!;
const seenOf = (id: string) =>
  (row(id).progress.cursor as GithubIssueCommentWatchCursor).issueCommentIds;
const stateOf = (id: string) =>
  (row(id).progress.cursor as { issueState?: string }).issueState;
const rawOf = (id: string) =>
  getDb()
    .prepare(
      "SELECT revision, next_check_at_ms, definition_json, progress_json FROM session_watches WHERE id = ?",
    )
    .get(id);

/**
 * Storage damage as a restore or another writer leaves it: the row's
 * revision stays the same, so only its saved state tells.
 */
const DAMAGE = [
  [
    "its private author pin removed",
    (id: string) => {
      const definition = JSON.parse(
        (
          getDb()
            .prepare("SELECT definition_json FROM session_watches WHERE id = ?")
            .get(id) as { definition_json: string }
        ).definition_json,
      ) as Record<string, unknown>;
      delete definition.authorAccountId;
      getDb()
        .prepare("UPDATE session_watches SET definition_json = ? WHERE id = ?")
        .run(JSON.stringify(definition), id);
    },
  ],
  [
    "its progress no longer JSON",
    (id: string) =>
      void getDb()
        .prepare(
          "UPDATE session_watches SET progress_json = '{\"cursor\":' WHERE id = ?",
        )
        .run(id),
  ],
] as const;

/** The first send of `path` runs `effect`, then GitHub answers `result`. */
function onFirst(
  path: string,
  effect: () => void,
  result?: RemoteGithubResult,
): void {
  let seen = false;
  answer = async (_request, sent) => {
    if (sent === path && !seen) {
      seen = true;
      effect();
      if (result) return result;
    }
    return edgeDefault(sent);
  };
}

async function tick(): Promise<void> {
  await makeWatchPoller({ now: () => now }).tick(new AbortController().signal);
}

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

describe.each(DAMAGE)("an issue comment Watch with %s", (_name, damage) => {
  it.each([
    ["account proof", USER, [USER]],
    ["first list page", LIST(1), [USER, LIST(1)]],
  ] as const)(
    "while its %s is answered sends nothing more for it and writes nothing to it",
    async (_point, path, expected) => {
      await gateway({});
      const id = commentWatch(plainSession());
      let stored: unknown;
      onFirst(path, () => {
        damage(id);
        stored = rawOf(id);
      });
      await tick();
      expect(edge).toEqual(expected);
      expect(rawOf(id)).toEqual(stored);
    },
  );

  it.each([
    ["account proof", USER, [USER]],
    ["first list page", LIST(1), [USER, LIST(1)]],
    ["second list page", LIST(2), [USER, LIST(1), LIST(2)]],
  ] as const)(
    "busy at its %s is not retried for it, and nothing is written to it",
    async (_point, path, expected) => {
      await gateway({ busyRetryMs: [1] });
      const id = commentWatch(plainSession());
      let stored: unknown;
      onFirst(
        path,
        () => {
          damage(id);
          stored = rawOf(id);
        },
        BUSY,
      );
      await tick();
      expect(edge).toEqual(expected);
      expect(rawOf(id)).toEqual(stored);
    },
  );

  it("damaged while its account proof waits for the gateway sends nothing for it", async () => {
    await gateway({ inFlight: 1 });
    const id = commentWatch(plainSession());
    const slot = await holdTheSlot();
    const ticking = tick();
    await drain();
    expect(edge).toEqual([HOLD]);
    damage(id);
    const stored = rawOf(id);
    slot.release();
    await slot.done;
    await ticking;
    expect(edge).toEqual([HOLD]);
    expect(rawOf(id)).toEqual(stored);
  });

  it("damaged while the shared account proof waits sends nothing for it, while another issue's live Watch still gets that proof and its own list", async () => {
    await gateway({ inFlight: 1 });
    const s = plainSession();
    const id = commentWatch(s);
    const live = commentWatch(s, OTHER_NUMBER);
    const slot = await holdTheSlot();
    const ticking = tick();
    await drain();
    damage(id);
    const stored = rawOf(id);
    slot.release();
    await slot.done;
    await ticking;
    expect(edge).toEqual([HOLD, USER, LIST(1, OTHER_NUMBER)]);
    expect(seenOf(live)).toEqual([2_000]);
    expect(rawOf(id)).toEqual(stored);
  });

  it("damaged at the account proof, its issue's state Watch alone takes one state read, never the list", async () => {
    await gateway({});
    const s = plainSession();
    const id = commentWatch(s);
    const state = stateWatch(s);
    onFirst(USER, () => damage(id));
    await tick();
    expect(edge).toEqual([USER, ISSUE()]);
    expect(stateOf(state)).toBe("closed");
  });

  it("damaged at the first page, the state that page proved stays committed and no second page leaves", async () => {
    await gateway({});
    const s = plainSession();
    const id = commentWatch(s);
    const state = stateWatch(s);
    onFirst(LIST(1), () => damage(id));
    await tick();
    expect(edge).toEqual([USER, LIST(1)]);
    expect(stateOf(state)).toBe("closed");
  });

  it("control: a live comment sibling still sustains every page and its own save", async () => {
    await gateway({ busyRetryMs: [1] });
    const s = plainSession();
    const id = commentWatch(s);
    const live = commentWatch(s);
    let stored: unknown;
    onFirst(
      LIST(1),
      () => {
        damage(id);
        stored = rawOf(id);
      },
      BUSY,
    );
    await tick();
    expect(edge).toEqual([USER, LIST(1), LIST(1), LIST(2)]);
    expect(seenOf(live)).toHaveLength(150);
    expect(rawOf(id)).toEqual(stored);
  });

  it("control: a throttle its list met is still honoured, with nothing written to it", async () => {
    await gateway({});
    const s = plainSession();
    const id = commentWatch(s);
    let stored: unknown;
    onFirst(
      LIST(1),
      () => {
        damage(id);
        stored = rawOf(id);
      },
      ok({}, 429),
    );
    await tick();
    expect(edge).toEqual([USER, LIST(1)]);
    expect(rawOf(id)).toEqual(stored);
    // The cooldown holds a healthy Watch's next check unsent.
    commentWatch(s, OTHER_NUMBER);
    edge = [];
    await tick();
    expect(edge).toEqual([]);
  });
});

describe("an issue state Watch's own state read", () => {
  it.each([
    ["no longer JSON", '{"cursor":'],
    ["naming no state", '{"cursor":{"issueState":"ajar"}}'],
  ])(
    "busy, after its progress became %s, is not retried",
    async (_name, text) => {
      await gateway({ busyRetryMs: [1] });
      const id = stateWatch(plainSession());
      let stored: unknown;
      onFirst(
        ISSUE(),
        () => {
          getDb()
            .prepare(
              "UPDATE session_watches SET progress_json = ? WHERE id = ?",
            )
            .run(text, id);
          stored = rawOf(id);
        },
        BUSY,
      );
      await tick();
      expect(edge).toEqual([USER, ISSUE()]);
      expect(rawOf(id)).toEqual(stored);
    },
  );

  it("as the fallback after a failed list, is never sent once its Watch is damaged", async () => {
    await gateway({});
    const s = plainSession();
    commentWatch(s);
    const state = stateWatch(s);
    let stored: unknown;
    onFirst(
      LIST(1),
      () => {
        getDb()
          .prepare(
            "UPDATE session_watches SET progress_json = '{\"cursor\":' WHERE id = ?",
          )
          .run(state);
        stored = rawOf(state);
      },
      ok({ message: "bad gateway" }, 502),
    );
    await tick();
    expect(edge).toEqual([USER, LIST(1)]);
    expect(rawOf(state)).toEqual(stored);
  });

  it("control: as the fallback after a failed list, it is sent for a usable Watch", async () => {
    await gateway({});
    const s = plainSession();
    commentWatch(s);
    const state = stateWatch(s);
    onFirst(LIST(1), () => {}, ok({ message: "bad gateway" }, 502));
    await tick();
    expect(edge).toEqual([USER, LIST(1), ISSUE()]);
    expect(stateOf(state)).toBe("closed");
  });
});
