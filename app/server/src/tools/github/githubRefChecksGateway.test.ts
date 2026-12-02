/**
 * V3c (Task-1449, PD2): `github_get_ref_checks` on a repository the gateway
 * covers goes through `github.api`. Every request is encoded and decoded as
 * on the wire and matched by the REAL edge allowlist (`matchGithubApi`); a
 * ref that is not a commit id is resolved to one by a `graphql.query` on
 * every read, so the checks paths carry the 40-hex oid the allowlist takes
 * and a branch wait follows new pushes. With an edge before gateway client
 * 1.7 an uncovered repository keeps the PAT path; with a 1.7 edge it goes
 * through the gateway with `credential: "pat"` (Task-1566 V5), never this
 * server's token.
 */
import { readFileSync } from "node:fs";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest";
import { backgroundWorkStore } from "../../db/backgroundWorkStore.ts";
import { sessionStore } from "../../db/sessionStore.ts";
import {
  decodeGithubApiAnswer,
  decodeGithubApiRequest,
  encodeClientMessage,
  encodeGithubApiAnswer,
} from "../../gateway/clientMethods.ts";
import {
  matchGithubApi,
  type GithubApiMatch,
} from "../../gateway/githubApi.ts";
import { updateGithubSettings } from "../../githubSettings.ts";
import type { ToolCallContext } from "../../mcp/tool.ts";
import { sessionArtifactFile } from "../../mcp/toolGroups/packRuntime.ts";
import {
  githubGatewayConfigFor,
  installRemoteGithub,
  type RemoteGithubHandle,
} from "../../remoteGithub.ts";
import { githubGetRefChecksTool } from "./githubTools.ts";

const OID_X = "1111111111111111111111111111111111111111";
const OID_Y = "2222222222222222222222222222222222222222";
const OID_TAGGED = "3333333333333333333333333333333333333333";
const OID_EMPTY = "4444444444444444444444444444444444444444";
const UPPER_OID = "ABCDEF0123456789ABCDEF0123456789ABCDEF01";
/** Not a real token prefix; it must never reach the gateway path. */
const FAKE_PAT = "FAKE-GITHUB-TOKEN-SENTINEL-0001";

/** What the fake GitHub holds: where `main` points, each oid's checks. */
let mainOid = OID_X;
const checksOf = new Map<string, "pending" | "success" | "none">();

/** Each request the fake edge admitted, by allowlist id. */
let edgeRequests: Array<{
  id: string;
  path: string;
  variables?: Record<string, unknown>;
  credential?: "pat";
}> = [];
const refusals: string[] = [];

type Answer = [status: number, body: unknown];

function objectFor(expr: string): unknown {
  switch (expr) {
    case "main":
      return { __typename: "Commit", oid: mainOid };
    case "empty":
      return { __typename: "Commit", oid: OID_EMPTY };
    case "v1":
      return {
        __typename: "Tag",
        target: { __typename: "Commit", oid: OID_TAGGED },
      };
    case "v1-of-v1":
      return { __typename: "Tag", target: { __typename: "Tag" } };
    case "main^{tree}":
      return { __typename: "Tree" };
    default:
      return null;
  }
}

function github(match: GithubApiMatch, body: unknown): Answer {
  const input = (body ?? {}) as {
    query?: string;
    variables?: Record<string, unknown>;
  };
  const oid = /\/commits\/([^/]+)\//.exec(match.path)?.[1] ?? "";
  switch (match.id) {
    case "user.installations":
      return [
        200,
        {
          installations: [
            { id: 1, account: { login: "acme" }, repository_selection: "all" },
          ],
        },
      ];
    case "graphql.query":
      return [
        200,
        {
          data: {
            repository: { object: objectFor(String(input.variables?.expr)) },
          },
        },
      ];
    case "checks.runs": {
      const state = checksOf.get(oid) ?? "none";
      return [
        200,
        state === "none"
          ? { total_count: 0, check_runs: [] }
          : {
              total_count: 1,
              check_runs: [
                state === "success"
                  ? { name: "ci", status: "completed", conclusion: "success" }
                  : { name: "ci", status: "in_progress", conclusion: null },
              ],
            },
      ];
    }
    case "checks.status":
      return [200, { sha: oid, total_count: 0, statuses: [] }];
    default:
      return [404, { message: "unexpected" }];
  }
}

let handle: RemoteGithubHandle;

beforeAll(async () => {
  updateGithubSettings({ enabled: true, clearToken: true });
  handle = installRemoteGithub(
    {
      async call(request) {
        const decoded = decodeGithubApiRequest(encodeClientMessage(request));
        const match = matchGithubApi(decoded);
        if (!match) {
          refusals.push(`${decoded.method} ${decoded.path}`);
          return { ok: false, code: "github_not_allowed" };
        }
        const value = decoded.body?.value as
          { variables?: Record<string, unknown> } | undefined;
        edgeRequests.push({
          id: match.id,
          path: match.path,
          ...(match.id === "graphql.query"
            ? { variables: value?.variables ?? {} }
            : {}),
          ...(decoded.credential ? { credential: decoded.credential } : {}),
        });
        const [status, answer] = github(match, decoded.body?.value);
        return {
          ok: true,
          answer: decodeGithubApiAnswer(
            encodeGithubApiAnswer({
              status,
              headers: {},
              body: JSON.stringify(answer),
              login: "octo-user",
            }),
          ),
        };
      },
    },
    { limits: { refreshMs: 1e9, disconnectedRefreshMs: 1e9 } },
  );
  // An edge before 1.7 (PR5's routing) unless a test says otherwise.
  handle.connected(false);
  await vi.waitFor(() => {
    if (!githubGatewayConfigFor("acme", "web"))
      throw new Error("the coverage read has not completed");
  });
});

afterAll(() => {
  handle.uninstall();
  updateGithubSettings({ enabled: false, clearToken: true });
});

const originalFetch = globalThis.fetch;
beforeEach(() => {
  edgeRequests = [];
  mainOid = OID_X;
  checksOf.clear();
  // Nothing on the gateway path may use fetch: the PAT path stubs its own.
  globalThis.fetch = vi.fn(async () => {
    throw new Error("unexpected direct fetch");
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
});

const ctx = (): ToolCallContext => ({
  toolCallId: "call",
  session: { sessionId: "ref-checks", harness: "pi", agentType: "developer" },
  signal: new AbortController().signal,
});

async function refChecks(
  params: Record<string, unknown>,
  context: ToolCallContext = ctx(),
) {
  const result = await githubGetRefChecksTool.execute(params as never, context);
  return JSON.parse(
    result.content[0]!.type === "text" ? result.content[0]!.text : "{}",
  );
}

const checksPaths = () =>
  edgeRequests
    .filter((r) => r.id === "checks.runs" || r.id === "checks.status")
    .map((r) => r.path);

test("a branch is resolved by one graphql.query, then both checks requests carry its oid", async () => {
  checksOf.set(OID_X, "success");
  const payload = await refChecks({ repo: "acme/web", ref: "main" });
  expect(edgeRequests.map((r) => r.id)).toEqual([
    "graphql.query",
    "checks.runs",
    "checks.status",
  ]);
  expect(edgeRequests[0]!.variables).toEqual({
    owner: "acme",
    name: "web",
    expr: "main",
  });
  expect(checksPaths()).toEqual([
    `/repos/acme/web/commits/${OID_X}/check-runs`,
    `/repos/acme/web/commits/${OID_X}/status`,
  ]);
  // The payload keeps the caller's ref.
  expect(payload).toMatchObject({
    repo: "acme/web",
    ref: "main",
    state: "success",
    total: 1,
  });
});

test("a covered ref with no checks answers neutral with total 0 (A4)", async () => {
  const payload = await refChecks({ repo: "acme/web", ref: "empty" });
  expect(checksPaths()).toEqual([
    `/repos/acme/web/commits/${OID_EMPTY}/check-runs`,
    `/repos/acme/web/commits/${OID_EMPTY}/status`,
  ]);
  expect(payload).toMatchObject({ ref: "empty", state: "neutral", total: 0 });
});

test("an annotated tag peels to its commit", async () => {
  checksOf.set(OID_TAGGED, "success");
  const payload = await refChecks({ repo: "acme/web", ref: "v1" });
  expect(checksPaths()[0]).toBe(
    `/repos/acme/web/commits/${OID_TAGGED}/check-runs`,
  );
  expect(payload).toMatchObject({ ref: "v1", state: "success" });
});

test.each(["v1-of-v1", "main^{tree}", "missing"])(
  "%s is refused with the fixed text and no checks request",
  async (ref) => {
    await expect(refChecks({ repo: "acme/web", ref })).rejects.toThrow(
      /^That ref does not name a commit in this repository\.$/,
    );
    expect(edgeRequests.map((r) => r.id)).toEqual(["graphql.query"]);
  },
);

test("an uppercase commit id is lowercased, with no graphql.query", async () => {
  const lower = UPPER_OID.toLowerCase();
  checksOf.set(lower, "success");
  const payload = await refChecks({ repo: "acme/web", ref: UPPER_OID });
  expect(edgeRequests.map((r) => r.id)).toEqual([
    "checks.runs",
    "checks.status",
  ]);
  expect(checksPaths()).toEqual([
    `/repos/acme/web/commits/${lower}/check-runs`,
    `/repos/acme/web/commits/${lower}/status`,
  ]);
  expect(payload.ref).toBe(UPPER_OID);
});

test("a branch wait follows a push: each poll resolves the ref again", async () => {
  vi.useFakeTimers();
  checksOf.set(OID_X, "pending");
  checksOf.set(OID_Y, "success");
  const waiting = refChecks({
    repo: "acme/web",
    ref: "main",
    wait: true,
    pollIntervalSeconds: 30,
  });
  // Poll 1 runs at once, on X.
  await vi.advanceTimersByTimeAsync(0);
  expect(checksPaths()[0]).toBe(`/repos/acme/web/commits/${OID_X}/check-runs`);
  // The branch moves before poll 2.
  mainOid = OID_Y;
  await vi.advanceTimersByTimeAsync(30_000);
  const payload = await waiting;
  expect(
    edgeRequests.filter((r) => r.id === "graphql.query").length,
  ).toBeGreaterThanOrEqual(2);
  expect(
    edgeRequests
      .filter((r) => r.id === "checks.runs")
      .map((r) => /\/commits\/([^/]+)\//.exec(r.path)![1]),
  ).toEqual([OID_X, OID_Y]);
  expect(payload).toMatchObject({ ref: "main", state: "success" });
  expect(payload.observation.headSha).toBe(OID_Y);
});

test("background mode runs on the gateway too", async () => {
  vi.useFakeTimers();
  sessionStore.upsert({
    id: "ref-checks-background",
    scope: "user",
    harness: "pi",
    agentType: "developer",
  });
  const context = {
    toolCallId: "background-call",
    session: {
      sessionId: "ref-checks-background",
      harness: "pi" as const,
      agentType: "developer" as const,
    },
    signal: new AbortController().signal,
  } satisfies ToolCallContext;
  checksOf.set(OID_X, "pending");
  checksOf.set(OID_Y, "success");
  const started = await refChecks(
    { repo: "acme/web", ref: "main", background: true },
    context,
  );
  expect(started).toMatchObject({ state: "running" });
  mainOid = OID_Y;
  await vi.advanceTimersByTimeAsync(120_000);
  const item = backgroundWorkStore.getItem(started.taskId)!;
  expect(item.state).toBe("completed");
  const file = sessionArtifactFile(
    item.ownerSessionId,
    item.evidence!.artifactId!,
  )!;
  const artifact = JSON.parse(readFileSync(file.path, "utf8"));
  expect(artifact).toMatchObject({ ref: "main", state: "success" });
  expect(new Set(edgeRequests.map((r) => r.id))).toEqual(
    new Set(["graphql.query", "checks.runs", "checks.status"]),
  );
});

test("an uncovered repository keeps the PAT path: the ref as given, no gateway request", async () => {
  updateGithubSettings({ token: FAKE_PAT });
  const urls: string[] = [];
  const authorizations: Array<string | null> = [];
  globalThis.fetch = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      authorizations.push(new Headers(init?.headers).get("authorization"));
      return new Response(
        JSON.stringify(
          url.includes("/check-runs")
            ? { total_count: 0, check_runs: [] }
            : { statuses: [] },
        ),
        { status: 200 },
      );
    },
  ) as unknown as typeof fetch;
  try {
    const payload = await refChecks({ repo: "other/app", ref: "main" });
    expect(edgeRequests).toEqual([]);
    expect(urls.map((u) => new URL(u).pathname).sort()).toEqual([
      "/repos/other/app/commits/main/check-runs",
      "/repos/other/app/commits/main/status",
    ]);
    expect(authorizations.every((a) => a === `Bearer ${FAKE_PAT}`)).toBe(true);
    expect(payload).toMatchObject({ repo: "other/app", state: "neutral" });
  } finally {
    updateGithubSettings({ clearToken: true });
  }
});

test("an uncovered repository without a PAT gets the Settings hint", async () => {
  await expect(refChecks({ repo: "other/app", ref: "main" })).rejects.toThrow(
    "Missing GitHub token. Add a personal access token in Settings → GitHub.",
  );
  expect(edgeRequests).toEqual([]);
});

test('V5, 1.7 edge: an uncovered repository goes through the gateway with credential "pat", never this server\'s token', async () => {
  updateGithubSettings({ token: FAKE_PAT });
  handle.connected(true);
  try {
    // The connect's coverage read, before the call under test.
    await vi.waitFor(() =>
      expect(edgeRequests.map((r) => r.id)).toContain("user.installations"),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    edgeRequests = [];
    checksOf.set(OID_X, "success");
    const payload = await refChecks({ repo: "other/app", ref: "main" });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(edgeRequests.map((r) => [r.id, r.credential ?? "user"])).toEqual([
      ["graphql.query", "pat"],
      ["checks.runs", "pat"],
      ["checks.status", "pat"],
    ]);
    expect(checksPaths()).toEqual([
      `/repos/other/app/commits/${OID_X}/check-runs`,
      `/repos/other/app/commits/${OID_X}/status`,
    ]);
    expect(payload).toMatchObject({ repo: "other/app", state: "success" });
    // A covered repository keeps the user config.
    edgeRequests = [];
    await refChecks({ repo: "acme/web", ref: OID_X });
    expect(edgeRequests.every((r) => r.credential === undefined)).toBe(true);
    expect(edgeRequests.length).toBe(2);
  } finally {
    updateGithubSettings({ clearToken: true });
    handle.connected(false);
  }
});

// A refused request also fails its own test (the tool throws the forwarder's
// text); this names every one the run saw.
test("no request was refused by the edge's allowlist", () => {
  expect(refusals).toEqual([]);
});
