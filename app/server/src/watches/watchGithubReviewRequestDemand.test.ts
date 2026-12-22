/**
 * A review request group's automatic reads and writes need each Watch to be
 * still exactly the one its check began with (`docs/watches.md`): the
 * account proof, each scan page, the team read, a busy retry of any of them
 * and every failure, hold or commit are refused for a Watch whose stored
 * source, pin, account or expiry was replaced while its revision stayed the
 * same. A healthy peer still commits from the same reads, and a throttle
 * GitHub really answered still holds a compatible successor. Temporary
 * SQLite, the production poller, a fake session runtime and a fake gateway
 * link whose sends are counted. No live GitHub, credentials or model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubReviewRequestDemand.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  watchStore,
  type GithubReviewRequestWatchDefinition,
  type WatchRecord,
} from "../db/watchStore.ts";
import type { GithubGatewayRequest } from "../githubClient.ts";
import { GITHUB_REVIEW_REQUESTS } from "../githubReviewRequestEvidence.ts";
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

const TOKEN = "fake-github-review-request-demand-0001";
const REPO_ID = "R_kgDOReviewRequestDemand";
const USER = "/user";
const TEAMS = "/user/teams";
/** One scan page, by its position: 1 first. */
const SCAN = (page: number) => `/graphql:scan:${page}`;
const AUTHORITY = {
  route: "gateway-app",
  accountId: 42,
  login: "octo",
} as const;
const BUSY: RemoteGithubResult = { ok: false, code: "github_busy" };
/** The only pull request with a request: team 7's, on the second page. */
const REQUESTED = 120;

let now: number;
/** Every request the fake edge saw, in order. */
let edge: string[];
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

/** 150 open pull requests over two pages; only #120 has a request. */
function scanAnswer(page: number): RemoteGithubResult {
  const all = Array.from({ length: 150 }, (_, index) => index + 1);
  const from = (page - 1) * 100;
  const slice = all.slice(from, from + 100);
  const more = from + slice.length < all.length;
  return ok({
    data: {
      repository: {
        id: REPO_ID,
        nameWithOwner: "acme/web",
        pullRequests: {
          totalCount: all.length,
          pageInfo: { hasNextPage: more, endCursor: more ? `c${page}` : null },
          nodes: slice.map((number) => ({
            id: `PR_${number}`,
            number,
            state: "OPEN",
            reviewRequests: {
              totalCount: number === REQUESTED ? 1 : 0,
              pageInfo: { hasNextPage: false },
              nodes:
                number === REQUESTED
                  ? [
                      {
                        id: "RR_120a",
                        requestedReviewer: {
                          __typename: "Team",
                          databaseId: 7,
                        },
                      },
                    ]
                  : [],
            },
          })),
        },
      },
    },
  });
}

/** GitHub as the edge forwards it: account 42 on team 7. */
function edgeDefault(path: string): RemoteGithubResult {
  if (path === USER) return ok({ id: 42, login: "Octo" });
  if (path === TEAMS) return ok([{ id: 7 }]);
  const scan = /^\/graphql:scan:(\d+)$/.exec(path);
  if (scan) return scanAnswer(Number(scan[1]));
  throw new Error(`Unexpected GitHub request: ${path}`);
}

/** The path a request is counted under: a scan names its page. */
function pathOf(request: GithubGatewayRequest): string {
  if (request.path !== "/graphql") return request.path.split("?")[0]!;
  const body = request.body as {
    query?: string;
    variables?: { after?: unknown };
  };
  if (body.query !== GITHUB_REVIEW_REQUESTS) return "/graphql:other";
  const after = body.variables?.after;
  return SCAN(after ? Number(String(after).slice(1)) + 1 : 1);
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
    title: "GitHub review request demand session",
    messageCount: 1,
  });
  return id;
}

function teamWatch(sessionId: string, name = "Team reviews"): string {
  const definition: GithubReviewRequestWatchDefinition = {
    name,
    source: {
      kind: "githubReviewRequest",
      repo: "acme/web",
      recipient: "teams",
      start: { kind: "includeCurrent" },
    },
    reaction: { kind: "promptSession", prompt: "Review it." },
    frequency: "continuous",
    authority: AUTHORITY,
    repositoryNodeId: REPO_ID,
  };
  return watchStore.createGithub(
    sessionId,
    definition,
    { reviewRequests: [] },
    now,
    now,
  );
}

const row = (id: string): WatchRecord => watchStore.get(id)!;
const rawOf = (id: string) =>
  getDb()
    .prepare(
      "SELECT revision, next_check_at_ms, definition_json, progress_json FROM session_watches WHERE id = ?",
    )
    .get(id);

/**
 * Replace a Watch's stored definition as another writer or a restore could,
 * with a structurally valid value and the revision left as it was.
 */
function replace(
  id: string,
  edit: (definition: Record<string, unknown>) => void,
): void {
  const definition = JSON.parse(
    (
      getDb()
        .prepare("SELECT definition_json FROM session_watches WHERE id = ?")
        .get(id) as { definition_json: string }
    ).definition_json,
  ) as Record<string, unknown>;
  edit(definition);
  getDb()
    .prepare("UPDATE session_watches SET definition_json = ? WHERE id = ?")
    .run(JSON.stringify(definition), id);
}

const REPLACEMENTS = [
  [
    "its repository pin replaced",
    (d: Record<string, unknown>) =>
      void (d.repositoryNodeId = "R_kgDOAnotherRepository"),
  ],
  [
    "its expiry moved into the past",
    (d: Record<string, unknown>) => void (d.expiresAtMs = now - 1),
  ],
] as const;

const FENCED = [
  ...REPLACEMENTS,
  [
    "its account replaced",
    (d: Record<string, unknown>) =>
      void (d.authority = { ...AUTHORITY, accountId: 43, login: "other" }),
  ],
  [
    "its recipient replaced",
    (d: Record<string, unknown>) =>
      void ((d.source as Record<string, unknown>).recipient = "me"),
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

const STAGES = [
  ["account proof", USER, [USER]],
  ["first scan page", SCAN(1), [USER, SCAN(1)]],
  ["second scan page", SCAN(2), [USER, SCAN(1), SCAN(2)]],
  ["team read", TEAMS, [USER, SCAN(1), SCAN(2), TEAMS]],
] as const;

describe.each(REPLACEMENTS)(
  "a lone team Watch with %s at the same revision",
  (_name, edit) => {
    it.each(STAGES)(
      "while its %s is answered sends nothing more for it and writes nothing to it",
      async (_point, path, expected) => {
        await gateway({});
        const id = teamWatch(plainSession());
        let stored: unknown;
        onFirst(path, () => {
          replace(id, edit);
          stored = rawOf(id);
        });
        await tick();
        expect(edge).toEqual(expected);
        expect(rawOf(id)).toEqual(stored);
      },
    );

    it.each(STAGES)(
      "busy at its %s is not retried for it, and nothing is written to it",
      async (_point, path, expected) => {
        await gateway({ busyRetryMs: [1] });
        const id = teamWatch(plainSession());
        let stored: unknown;
        onFirst(
          path,
          () => {
            replace(id, edit);
            stored = rawOf(id);
          },
          BUSY,
        );
        await tick();
        expect(edge).toEqual(expected);
        expect(rawOf(id)).toEqual(stored);
      },
    );
  },
);

describe("two team Watches sharing the reads", () => {
  it.each(FENCED)(
    "one with %s at the last team answer commits nothing, while its healthy peer commits",
    async (_name, edit) => {
      await gateway({});
      const s = plainSession();
      const healthy = teamWatch(s, "Healthy");
      const stale = teamWatch(s, "Stale");
      let stored: unknown;
      onFirst(TEAMS, () => {
        replace(stale, edit);
        stored = rawOf(stale);
      });
      await tick();
      expect(edge).toEqual([USER, SCAN(1), SCAN(2), TEAMS]);
      expect(row(healthy).progress.lastMatch).toMatchObject({
        count: 1,
        reviewRequests: { numbers: [REQUESTED] },
      });
      expect(rawOf(stale)).toEqual(stored);
      expect(watchStore.detail(stale)!.history).toEqual([]);
    },
  );

  it("control: a real throttle on the team read holds a compatible successor's next check, deadline only", async () => {
    await gateway({});
    const s = plainSession();
    const healthy = teamWatch(s, "Healthy");
    const renamed = teamWatch(s, "Renamed");
    onFirst(
      TEAMS,
      () => replace(renamed, (d) => void (d.name = "Renamed elsewhere")),
      ok({}, 429),
    );
    await tick();
    expect(edge).toEqual([USER, SCAN(1), SCAN(2), TEAMS]);
    const held = row(renamed);
    expect(held.definition.name).toBe("Renamed elsewhere");
    expect(held.nextCheckAtMs).toBeGreaterThan(now);
    expect(held.progress).toEqual({
      cursor: { reviewRequests: [] },
      lastCheckedAtMs: now,
    });
    expect(row(healthy).progress.checkError).toBeDefined();
    expect(row(healthy).progress.lastMatch).toBeUndefined();
  });

  it("control: a saved expiry the clock passes during the team read stops the commit", async () => {
    await gateway({});
    const id = teamWatch(plainSession());
    replace(id, (d) => void (d.expiresAtMs = now + 1_000));
    onFirst(TEAMS, () => void (now += 2_000));
    await tick();
    expect(edge).toEqual([USER, SCAN(1), SCAN(2), TEAMS]);
    expect(row(id).progress.lastMatch).toBeUndefined();
  });
});
