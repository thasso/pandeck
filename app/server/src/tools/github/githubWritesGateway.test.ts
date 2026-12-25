/**
 * V2 (Task-1450 plan-v03 §Verification): the GitHub write tools' inventory
 * in client mode. Each tool's proposal and its approved executor run against
 * the client link's real port (`remoteGithub.ts`) whose link encodes and
 * decodes every request as on the wire and matches it with the edge's REAL
 * allowlist (`matchGithubApi`); a fake GitHub keyed by allowlist id answers.
 * Global `fetch` fails, and Settings holds a sentinel token that must never
 * appear in a request: everything goes through the gateway.
 *
 * `acme/web` is covered by the App installation (the user route);
 * `gamma/noapp` is not, so its requests carry `credential: "pat"`.
 *
 * The runbook's inputs (L1-L5) are cases here; their recorded write
 * attempts are the plan's §Expected writes (26 on the issue path, 28 on the
 * pull-request path). V4: one approve per card kind is among them, and a
 * reject per card kind sends nothing. V7: the same tools behind a frozen
 * pre-Task-1450 matcher (`gateway/githubApiPrePr7.test.ts`).
 */
import assert from "node:assert/strict";
import type {
  ApprovalCard,
  GithubIssueApprovalBody,
  GithubPullRequestApprovalBody,
} from "@assistant/shared";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import {
  decodeGithubApiAnswer,
  decodeGithubApiRequest,
  encodeClientMessage,
  encodeGithubApiAnswer,
} from "../../gateway/clientMethods.ts";
import {
  GITHUB_API_IDS,
  matchGithubApi,
  type GithubApiMatch,
} from "../../gateway/githubApi.ts";
import { matchGithubApiPrePr7 } from "../../gateway/githubApiPrePr7.test.ts";
import {
  DELETE_REF,
  MARK_READY,
  RESOLVE_REVIEW_THREAD,
  REVIEW_THREAD_OF,
  UNRESOLVE_REVIEW_THREAD,
} from "../../githubGraphqlDocuments.ts";
import { updateGithubSettings } from "../../githubSettings.ts";
import {
  approvalsForSession,
  resolveApproval,
  setApprovalBroadcastForTests,
} from "../../pendingApprovals.ts";
import {
  githubGatewayConfigFor,
  installRemoteGithub,
  type RemoteGithubHandle,
} from "../../remoteGithub.ts";
import { githubMutateIssueTool } from "./githubIssueWriteTools.ts";
import {
  githubAssignPullRequestTool,
  githubClosePullRequestTool,
  githubCommentPullRequestTool,
  githubCreatePullRequestTool,
  githubEditPullRequestTool,
  githubReadyPullRequestTool,
  githubResolveReviewThreadTool,
  githubReviewPullRequestTool,
} from "./githubPrWriteTools.ts";
import {
  githubDeleteBranchTool,
  githubRerunActionsRunTool,
} from "./githubRepoWriteTools.ts";

const SENTINEL = "local-settings-sentinel-v2";
const USER_LOGIN = "octo-user";
const PAT_LOGIN = "octo-pat";
const COVERED = "acme/web";
const UNCOVERED = "gamma/noapp";
const GATEWAY_REFUSAL = "The gateway does not forward this GitHub request.";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

/** L8's write ids: every other id is a read. */
const WRITE_IDS = new Set<string>([
  "pulls.create",
  "pulls.update",
  "pulls.merge",
  "pulls.reviewCreate",
  "pulls.commentReply",
  "pulls.reviewersSet",
  "issues.create",
  "issues.update",
  "issues.comment",
  "issues.labelsAdd",
  "issues.labelRemove",
  "issues.assignees",
  "refs.delete",
  "actions.rerun",
  "graphql.markReady",
  "graphql.deleteRef",
  "graphql.resolveThread",
  "graphql.unresolveThread",
]);

// --- the recording edge ------------------------------------------------------

interface Sent {
  id: string;
  method: string;
  path: string;
  search: string;
  pat: boolean;
  body: unknown;
  status: number;
}

/** Every admitted request, with GitHub's status. */
let sent: Sent[] = [];
/** Every id any test here sent, for the closing coverage check. */
const hits = new Set<string>();
/** Every refused request, as `METHOD path`. */
let refused: string[] = [];
/** Every raw request as it crossed the link, to scan for the sentinel. */
let wire: string[] = [];
let matcher: (
  request: ReturnType<typeof decodeGithubApiRequest>,
) => Pick<GithubApiMatch, "id" | "path" | "search"> | undefined =
  matchGithubApi;
/** Overrides the login an answer is made under, per route. */
let answerLogin: { user: string; pat: string } = {
  user: USER_LOGIN,
  pat: PAT_LOGIN,
};
/** Overrides `GET /user`'s answer. */
let userAnswer: ((pat: boolean) => Answer) | undefined;
/** A one-shot status for the next request to an id. */
const failNext = new Map<string, number>();

// --- the fake GitHub -----------------------------------------------------------

type Answer = [status: number, body: unknown, headers?: Record<string, string>];

interface FakePull {
  number: number;
  state: "open" | "closed";
  draft: boolean;
  base: string;
  head: string;
  sha: string;
  body: string;
  author: string;
}
interface FakeIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  stateReason: string | null;
  labels: string[];
  assignees: string[];
}
interface FakeThread {
  id: string;
  number: number;
  repo: string;
  isResolved: boolean;
}
interface FakeRepo {
  nodeId: string;
  pulls: Map<number, FakePull>;
  issues: Map<number, FakeIssue>;
  labels: string[];
  branches: Map<string, { sha: string; protected: boolean }>;
  next: number;
}

const repos = new Map<string, FakeRepo>();
const threads = new Map<string, FakeThread>();
const runs = new Map<number, { status: string; conclusion: string | null }>();
const jobs = new Map<number, { run_id: number; status: string }>();

function repoOf(name: string): FakeRepo {
  let repo = repos.get(name);
  if (!repo) {
    repo = {
      nodeId: `R_${name.replace("/", "_")}`,
      pulls: new Map(),
      issues: new Map(),
      labels: [
        "bug",
        "Needs Triage",
        "area/ui",
        "with space",
        "ünïcode",
        "100%",
      ],
      branches: new Map([["main", { sha: "c".repeat(40), protected: true }]]),
      next: 1,
    };
    repos.set(name, repo);
  }
  return repo;
}

function resetGithub(): void {
  repos.clear();
  threads.clear();
  runs.clear();
  jobs.clear();
  failNext.clear();
  userAnswer = undefined;
  answerLogin = { user: USER_LOGIN, pat: PAT_LOGIN };
}

function pullJson(name: string, pull: FakePull) {
  return {
    number: pull.number,
    title: `Pull ${pull.number}`,
    state: pull.state,
    draft: pull.draft,
    merged: false,
    merged_at: null,
    mergeable: true,
    node_id: `PR_${pull.number}`,
    body: pull.body,
    html_url: `https://github.com/${name}/pull/${pull.number}`,
    user: { login: pull.author },
    head: {
      ref: pull.head,
      sha: pull.sha,
      repo: { full_name: name, node_id: repoOf(name).nodeId },
    },
    base: { ref: pull.base, repo: { full_name: name } },
  };
}

function issueJson(name: string, issue: FakeIssue) {
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body,
    state: issue.state,
    state_reason: issue.stateReason,
    html_url: `https://github.com/${name}/issues/${issue.number}`,
    labels: issue.labels.map((label) => ({ name: label })),
    assignees: issue.assignees.map((login) => ({ login })),
  };
}

/** The issue behind a number: a pull request's, or a fresh one. */
function issueOf(repo: FakeRepo, number: number): FakeIssue {
  let issue = repo.issues.get(number);
  if (!issue) {
    issue = {
      number,
      title: `Issue ${number}`,
      body: "",
      state: "open",
      stateReason: null,
      labels: [],
      assignees: [],
    };
    repo.issues.set(number, issue);
  }
  return issue;
}

const segments = (path: string) =>
  path.split("/").slice(1).map(decodeURIComponent);

function github(
  match: Pick<GithubApiMatch, "id" | "path" | "search">,
  method: string,
  body: unknown,
  pat: boolean,
): Answer {
  const failure = failNext.get(match.id);
  if (failure !== undefined) {
    failNext.delete(match.id);
    return [failure, { message: "Validation Failed" }];
  }
  const parts = segments(match.path);
  const name = parts[0] === "repos" ? `${parts[1]}/${parts[2]}` : "";
  const repo = name ? repoOf(name) : undefined;
  const number = Number(parts[4]);
  const input = (body ?? {}) as Record<string, unknown>;
  const query = new URLSearchParams(match.search);
  const pullOf = () => {
    const pull = repo!.pulls.get(number);
    if (!pull) throw new Error(`no pull ${name}#${number}`);
    return pull;
  };
  switch (match.id) {
    case "user.get":
      return (
        userAnswer?.(pat) ?? [
          200,
          { login: pat ? answerLogin.pat : answerLogin.user },
        ]
      );
    case "repo.get":
      return [
        200,
        { full_name: name, default_branch: "main", node_id: repo!.nodeId },
      ];
    case "pulls.list": {
      const head = query.get("head");
      const base = query.get("base");
      return [
        200,
        [...repo!.pulls.values()]
          .filter(
            (pull) =>
              pull.state === "open" &&
              (!head || head === `${parts[1]}:${pull.head}`) &&
              (!base || base === pull.base),
          )
          .map((pull) => pullJson(name, pull)),
      ];
    }
    case "pulls.create": {
      const pull: FakePull = {
        number: repo!.next++,
        state: "open",
        draft: input.draft === true,
        base: String(input.base),
        head: String(input.head),
        sha: repo!.branches.get(String(input.head))?.sha ?? HEAD_A,
        body: String(input.body ?? ""),
        author: pat ? answerLogin.pat : answerLogin.user,
      };
      repo!.pulls.set(pull.number, pull);
      return [201, pullJson(name, pull)];
    }
    case "pulls.get":
      return [200, pullJson(name, pullOf())];
    case "pulls.update": {
      const pull = pullOf();
      if (input.state === "closed") pull.state = "closed";
      if (typeof input.base === "string") pull.base = input.base;
      if (typeof input.body === "string") pull.body = input.body;
      return [200, pullJson(name, pull)];
    }
    case "pulls.reviewCreate":
      return [
        200,
        {
          id: 300,
          html_url: `https://github.com/${name}/pull/${number}#pullrequestreview-300`,
        },
      ];
    case "pulls.commentReply":
      return [
        201,
        {
          id: 301,
          html_url: `https://github.com/${name}/pull/${number}#discussion_r301`,
        },
      ];
    case "pulls.reviewersSet": {
      const pull = pullOf();
      const reviewers = (input.reviewers ?? []) as string[];
      if (
        reviewers.some(
          (login) => login.toLowerCase() === pull.author.toLowerCase(),
        )
      )
        return [
          422,
          { message: "Review cannot be requested from pull request author." },
        ];
      return [201, pullJson(name, pull)];
    }
    case "issues.assignees": {
      const issue = issueOf(repo!, number);
      const logins = input.assignees as string[];
      issue.assignees =
        method === "POST"
          ? [...new Set([...issue.assignees, ...logins])]
          : issue.assignees.filter((login) => !logins.includes(login));
      return [method === "POST" ? 201 : 200, issueJson(name, issue)];
    }
    case "issues.create": {
      const issue = issueOf(repo!, repo!.next++);
      issue.title = String(input.title);
      issue.body = String(input.body ?? "");
      issue.labels = (input.labels ?? []) as string[];
      issue.assignees = (input.assignees ?? []) as string[];
      return [201, issueJson(name, issue)];
    }
    case "issues.update": {
      const issue = issueOf(repo!, number);
      if (typeof input.title === "string") issue.title = input.title;
      if (typeof input.body === "string") issue.body = input.body;
      if (input.state === "open" || input.state === "closed")
        issue.state = input.state;
      if (typeof input.state_reason === "string")
        issue.stateReason = input.state_reason;
      return [200, issueJson(name, issue)];
    }
    case "issues.get":
      return [200, issueJson(name, issueOf(repo!, number))];
    case "issues.comment":
      return [
        201,
        {
          id: 400,
          html_url: `https://github.com/${name}/issues/${number}#issuecomment-400`,
        },
      ];
    case "issues.labelsAdd": {
      const issue = issueOf(repo!, number);
      for (const label of input.labels as string[])
        if (!issue.labels.includes(label)) issue.labels.push(label);
      return [200, issue.labels.map((label) => ({ name: label }))];
    }
    case "issues.labelRemove": {
      const issue = issueOf(repo!, number);
      const label = parts[6]!;
      if (!issue.labels.includes(label))
        return [404, { message: "Label does not exist" }];
      issue.labels = issue.labels.filter((item) => item !== label);
      return [200, issue.labels.map((item) => ({ name: item }))];
    }
    case "repo.labels": {
      const page = Number(query.get("page") ?? "1");
      const size = Number(query.get("per_page") ?? "30");
      const slice = repo!.labels.slice((page - 1) * size, page * size);
      // GitHub names the next page by the numeric repository path, which
      // the gateway does not forward: following it would be refused.
      const more = page * size < repo!.labels.length;
      return [
        200,
        slice.map((label) => ({ name: label })),
        more
          ? {
              link: `<https://api.github.com/repositories/4242/labels?per_page=${size}&page=${page + 1}>; rel="next"`,
            }
          : {},
      ];
    }
    case "branches.get": {
      const branch = parts.slice(4).join("/");
      const found = repo!.branches.get(branch);
      if (!found) return [404, { message: "Branch not found" }];
      return [
        200,
        {
          name: branch,
          protected: found.protected,
          commit: { sha: found.sha },
        },
      ];
    }
    case "actions.run": {
      const run = runs.get(Number(parts[5]));
      if (!run) return [404, { message: "Not Found" }];
      return [
        200,
        {
          id: Number(parts[5]),
          ...run,
          run_attempt: 1,
          head_branch: "feature",
          html_url: `https://github.com/${name}/actions/runs/${parts[5]}`,
        },
      ];
    }
    case "actions.job": {
      const job = jobs.get(Number(parts[5]));
      if (!job) return [404, { message: "Not Found" }];
      return [200, { id: Number(parts[5]), ...job }];
    }
    case "actions.rerun":
      return [201, {}];
    case "graphql.reviewThread": {
      expect(input.query).toBe(REVIEW_THREAD_OF);
      const id = (input.variables as { id: string }).id;
      const thread = threads.get(id);
      return [
        200,
        {
          data: {
            node: thread
              ? {
                  __typename: "PullRequestReviewThread",
                  id: thread.id,
                  isResolved: thread.isResolved,
                  pullRequest: {
                    number: thread.number,
                    repository: { nameWithOwner: thread.repo },
                  },
                }
              : null,
          },
        },
      ];
    }
    case "graphql.resolveThread":
    case "graphql.unresolveThread": {
      const resolved = match.id === "graphql.resolveThread";
      expect(input.query).toBe(
        resolved ? RESOLVE_REVIEW_THREAD : UNRESOLVE_REVIEW_THREAD,
      );
      const id = (input.variables as { threadId: string }).threadId;
      const thread = threads.get(id)!;
      thread.isResolved = resolved;
      return [
        200,
        {
          data: {
            [resolved ? "resolveReviewThread" : "unresolveReviewThread"]: {
              thread: { id, isResolved: resolved },
            },
          },
        },
      ];
    }
    case "graphql.markReady": {
      expect(input.query).toBe(MARK_READY);
      const id = (input.variables as { id: string }).id;
      const pullNumber = Number(/^PR_(\d+)$/.exec(id)![1]);
      for (const candidate of repos.values()) {
        const pull = candidate.pulls.get(pullNumber);
        if (pull) pull.draft = false;
      }
      return [
        200,
        {
          data: {
            markPullRequestReadyForReview: {
              pullRequest: { title: `Pull ${pullNumber}` },
            },
          },
        },
      ];
    }
    case "graphql.deleteRef": {
      expect(input.query).toBe(DELETE_REF);
      const { repositoryId, refUpdates } = (
        input.variables as {
          input: {
            repositoryId: string;
            refUpdates: Array<{ name: string; beforeOid: string }>;
          };
        }
      ).input;
      const owner = [...repos.values()].find(
        (candidate) => candidate.nodeId === repositoryId,
      )!;
      for (const update of refUpdates) {
        const branch = update.name.replace(/^refs\/heads\//, "");
        if (owner.branches.get(branch)?.sha !== update.beforeOid)
          return [200, { errors: [{ message: "ref moved" }] }];
        owner.branches.delete(branch);
      }
      return [200, { data: { updateRefs: { clientMutationId: null } } }];
    }
    default:
      throw new Error(`${match.id} is not a write tool's request`);
  }
}

let handle: RemoteGithubHandle;
let fetchSpy: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  setApprovalBroadcastForTests(() => {});
  fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("a direct GitHub request in client mode"));
  handle = installRemoteGithub(
    {
      async call(request) {
        const encoded = encodeClientMessage(request);
        wire.push(JSON.stringify(request));
        let decoded;
        try {
          decoded = decodeGithubApiRequest(encoded);
        } catch {
          refused.push(`invalid ${request.method} ${request.path}`);
          return { ok: false, code: "invalid_params" };
        }
        if (decoded.path === "/user/installations")
          return answer(
            200,
            {
              installations: [
                {
                  id: 1,
                  account: { login: "acme" },
                  repository_selection: "all",
                },
              ],
            },
            USER_LOGIN,
          );
        const match = matcher(decoded);
        if (!match) {
          refused.push(`${decoded.method} ${decoded.path}`);
          return { ok: false, code: "github_not_allowed" };
        }
        const pat = decoded.credential === "pat";
        const [status, body, headers = {}] = github(
          match,
          decoded.method,
          decoded.body?.value,
          pat,
        );
        hits.add(match.id);
        sent.push({
          id: match.id,
          method: decoded.method,
          path: match.path,
          search: match.search,
          pat,
          body: decoded.body?.value,
          status,
        });
        return answer(
          status,
          body,
          pat ? answerLogin.pat : answerLogin.user,
          headers,
        );
      },
    },
    { limits: { refreshMs: 1e9, disconnectedRefreshMs: 1e9 } },
  );
  handle.connected(true);
  await vi.waitFor(() => {
    if (!githubGatewayConfigFor("acme", "web"))
      throw new Error("the coverage read has not completed");
  });
});

function answer(
  status: number,
  body: unknown,
  login: string,
  headers: Record<string, string> = {},
) {
  return {
    ok: true as const,
    answer: decodeGithubApiAnswer(
      encodeGithubApiAnswer({
        status,
        headers,
        body: body === null ? "" : JSON.stringify(body),
        login,
      }),
    ),
  };
}

afterAll(() => {
  handle.uninstall();
  fetchSpy.mockRestore();
  setApprovalBroadcastForTests(null);
});

beforeEach(() => {
  updateGithubSettings({ enabled: true, token: SENTINEL });
  matcher = matchGithubApi;
  resetGithub();
  sent = [];
  refused = [];
  wire = [];
});

afterEach(() => {
  // Nothing went around the gateway, and the local token never left.
  assert.equal(fetchSpy.mock.calls.length, 0);
  assert.ok(!wire.join("\n").includes(SENTINEL));
  // Every request took its repository's route.
  for (const request of sent)
    if (request.path.startsWith("/repos/"))
      assert.equal(
        request.pat,
        request.path.startsWith("/repos/gamma/"),
        `${request.id} ${request.path}`,
      );
});

// --- driving the tools ---------------------------------------------------------

let callId = 0;
const ctxFor = (sessionId: string) => ({
  toolCallId: `call-${++callId}`,
  session: {
    sessionId,
    harness: "pi" as const,
    agentType: "developer" as const,
  },
  signal: new AbortController().signal,
});

type Tool = {
  execute(
    params: never,
    ctx: never,
  ): Promise<{ content: Array<{ type: string; text?: string }> }>;
};

/** Runs a tool; returns the card it staged, if any. */
async function propose(
  tool: Tool,
  params: Record<string, unknown>,
  sessionId = "v2",
): Promise<ApprovalCard | undefined> {
  const before = approvalsForSession(sessionId).length;
  await tool.execute(params as never, ctxFor(sessionId) as never);
  const all = approvalsForSession(sessionId);
  return all.length > before ? all.at(-1) : undefined;
}

async function approve(card: ApprovalCard | undefined): Promise<ApprovalCard> {
  expect(card).toBeDefined();
  return (await resolveApproval(card!.id, "approved")).card;
}

/** Proposes, approves, and returns the executed card. */
async function run(
  tool: Tool,
  params: Record<string, unknown>,
): Promise<ApprovalCard> {
  return approve(await propose(tool, params));
}

const ids = (from = 0) => sent.slice(from).map((request) => request.id);
const writes = (from = 0) =>
  sent
    .slice(from)
    .filter((request) => WRITE_IDS.has(request.id))
    .map((request) => `${request.id} ${Math.floor(request.status / 100)}xx`);

function seedPull(
  name: string,
  head: string,
  sha: string,
  author = USER_LOGIN,
): FakePull {
  const repo = repoOf(name);
  repo.branches.set(head, { sha, protected: false });
  const pull: FakePull = {
    number: repo.next++,
    state: "open",
    draft: false,
    base: "main",
    head,
    sha,
    body: "Old",
    author,
  };
  repo.pulls.set(pull.number, pull);
  return pull;
}

// --- the runbook's inputs (L1-L5) --------------------------------------------

/** Write attempts per id and status class, as L8 counts them. */
function tally(lines: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of lines) out[line] = (out[line] ?? 0) + 1;
  return out;
}

describe("the runbook's inputs record §Expected writes", () => {
  test("L1-L5: 26 write attempts on the issue path, 28 on the pull-request path, each through its repository's route", async () => {
    const steps: Record<string, string[]> = {};
    const step = async (name: string, body: () => Promise<void>) => {
      const from = sent.length;
      await body();
      steps[name] = [...(steps[name] ?? []), ...writes(from)];
    };
    repoOf(COVERED).branches.set("live/t1450-a", {
      sha: HEAD_A,
      protected: false,
    });
    let prNumber = 0;

    await step("L1", async () => {
      const created = await run(githubCreatePullRequestTool, {
        repo: COVERED,
        title: "T1450 live",
        head: "live/t1450-a",
        base: "main",
        draft: true,
      });
      expect(created.status).toBe("executed");
      prNumber = (created.body as GithubPullRequestApprovalBody).resultNumber!;
      const review = await run(githubReviewPullRequestTool, {
        repo: COVERED,
        number: prNumber,
        event: "COMMENT",
        comments: [
          { path: "live/t1450.txt", line: 2, body: "R" },
          { path: "live/t1450.txt", line: 4, body: "U" },
        ],
      });
      expect(review.status).toBe("executed");
      for (const id of ["PRRT_R", "PRRT_U"])
        threads.set(id, {
          id,
          number: prNumber,
          repo: COVERED,
          isResolved: false,
        });
      for (const [threadId, resolved] of [
        ["PRRT_R", true],
        ["PRRT_U", true],
        ["PRRT_U", false],
      ] as const)
        expect(
          (
            await run(githubResolveReviewThreadTool, {
              repo: COVERED,
              number: prNumber,
              threadId,
              resolved,
            })
          ).status,
        ).toBe("executed");
      expect(threads.get("PRRT_R")!.isResolved).toBe(true);
      expect(threads.get("PRRT_U")!.isResolved).toBe(false);
    });

    await step("L2", async () => {
      expect(
        (
          await run(githubEditPullRequestTool, {
            repo: COVERED,
            number: prNumber,
            body: "New body",
          })
        ).status,
      ).toBe("executed");
      expect(
        (
          await run(githubCommentPullRequestTool, {
            repo: COVERED,
            number: prNumber,
            body: "General",
          })
        ).status,
      ).toBe("executed");
      expect(
        (
          await run(githubCommentPullRequestTool, {
            repo: COVERED,
            number: prNumber,
            body: "Reply to R",
            replyToCommentId: "501",
          })
        ).status,
      ).toBe("executed");
      for (const key of ["addAssignees", "removeAssignees"])
        expect(
          (
            await run(githubAssignPullRequestTool, {
              repo: COVERED,
              number: prNumber,
              [key]: ["@me"],
            })
          ).status,
        ).toBe("executed");
      // The author can't be requested: GitHub's 422 on the card.
      const self = await run(githubAssignPullRequestTool, {
        repo: COVERED,
        number: prNumber,
        addReviewers: ["@me"],
      });
      expect(self.status).toBe("failed");
      expect(self.error).toContain("HTTP 422");
      expect(
        (
          await run(githubReadyPullRequestTool, {
            repo: COVERED,
            number: prNumber,
          })
        ).status,
      ).toBe("executed");
      runs.set(77, { status: "completed", conclusion: "success" });
      await githubRerunActionsRunTool.execute(
        { repo: COVERED, runId: 77, failedOnly: false } as never,
        ctxFor("v2") as never,
      );
    });

    await step("L3", async () => {
      const created = await run(githubMutateIssueTool, {
        repo: COVERED,
        operation: "create",
        title: "Live issue",
        labels: ["bug"],
        assignees: ["@me"],
      });
      expect(created.status).toBe("executed");
      const number = (created.body as GithubIssueApprovalBody).resultNumber!;
      for (const params of [
        { operation: "edit", title: "Live issue, retitled" },
        { operation: "comment", comment: "A comment" },
        { operation: "label", addLabels: ["Needs Triage"] },
        { operation: "label", removeLabels: ["Needs Triage"] },
        { operation: "edit", state: "closed", stateReason: "not_planned" },
      ])
        expect(
          (
            await run(githubMutateIssueTool, {
              repo: COVERED,
              number,
              ...params,
            })
          ).status,
        ).toBe("executed");
      const issue = repoOf(COVERED).issues.get(number)!;
      expect(issue).toMatchObject({
        title: "Live issue, retitled",
        state: "closed",
        stateReason: "not_planned",
        labels: ["bug"],
        assignees: [USER_LOGIN],
      });
    });

    await step("L4", async () => {
      const closed = await run(githubClosePullRequestTool, {
        repo: COVERED,
        number: prNumber,
        comment: "Closing the live test",
        deleteBranch: true,
      });
      expect(closed.status).toBe("executed");
      expect(repoOf(COVERED).branches.has("live/t1450-a")).toBe(false);
      repoOf(COVERED).branches.set("live/t1450-b", {
        sha: HEAD_B,
        protected: false,
      });
      expect(
        (
          await run(githubDeleteBranchTool, {
            repo: COVERED,
            branches: ["live/t1450-b"],
          })
        ).status,
      ).toBe("executed");
      expect(repoOf(COVERED).branches.has("live/t1450-b")).toBe(false);
    });

    await step("L5 issue path", async () => {
      const created = await run(githubMutateIssueTool, {
        repo: UNCOVERED,
        operation: "create",
        title: "PAT route issue",
      });
      const number = (created.body as GithubIssueApprovalBody).resultNumber!;
      for (const params of [
        { operation: "comment", comment: "PAT comment" },
        { operation: "edit", state: "closed" },
      ])
        expect(
          (
            await run(githubMutateIssueTool, {
              repo: UNCOVERED,
              number,
              ...params,
            })
          ).status,
        ).toBe("executed");
    });

    await step("L5 PR path", async () => {
      repoOf(UNCOVERED).branches.set("live/t1450-c", {
        sha: HEAD_A,
        protected: false,
      });
      const created = await run(githubCreatePullRequestTool, {
        repo: UNCOVERED,
        title: "PAT route PR",
        head: "live/t1450-c",
        base: "main",
      });
      const number = (created.body as GithubPullRequestApprovalBody)
        .resultNumber!;
      for (const [tool, params] of [
        [githubCommentPullRequestTool, { body: "PAT comment" }],
        [
          githubReviewPullRequestTool,
          { event: "COMMENT", summary: "PAT review" },
        ],
        [githubClosePullRequestTool, { deleteBranch: true }],
      ] as const)
        expect(
          (await run(tool, { repo: UNCOVERED, number, ...params })).status,
        ).toBe("executed");
      expect(repoOf(UNCOVERED).branches.has("live/t1450-c")).toBe(false);
    });

    const expected = {
      L1: {
        "pulls.create 2xx": 1,
        "pulls.reviewCreate 2xx": 1,
        "graphql.resolveThread 2xx": 2,
        "graphql.unresolveThread 2xx": 1,
      },
      L2: {
        "pulls.update 2xx": 1,
        "issues.comment 2xx": 1,
        "pulls.commentReply 2xx": 1,
        "issues.assignees 2xx": 2,
        "pulls.reviewersSet 4xx": 1,
        "graphql.markReady 2xx": 1,
        "actions.rerun 2xx": 1,
      },
      L3: {
        "issues.create 2xx": 1,
        "issues.update 2xx": 2,
        "issues.comment 2xx": 1,
        "issues.labelsAdd 2xx": 1,
        "issues.labelRemove 2xx": 1,
      },
      L4: {
        "issues.comment 2xx": 1,
        "pulls.update 2xx": 1,
        "graphql.deleteRef 2xx": 2,
      },
      "L5 issue path": {
        "issues.create 2xx": 1,
        "issues.comment 2xx": 1,
        "issues.update 2xx": 1,
      },
      "L5 PR path": {
        "pulls.create 2xx": 1,
        "issues.comment 2xx": 1,
        "pulls.reviewCreate 2xx": 1,
        "pulls.update 2xx": 1,
        "graphql.deleteRef 2xx": 1,
      },
    };
    const got = Object.fromEntries(
      Object.entries(steps).map(([name, lines]) => [name, tally(lines)]),
    );
    expect(got).toEqual(expected);
    const total = (names: string[]) =>
      names.reduce((sum, name) => sum + steps[name]!.length, 0);
    expect(total(["L1", "L2", "L3", "L4", "L5 issue path"])).toBe(26);
    expect(total(["L1", "L2", "L3", "L4", "L5 PR path"])).toBe(28);
    expect(refused).toEqual([]);
    // The PAT route only for -s1-noapp, the user route only for -s1.
    expect(
      sent
        .filter((request) => request.path.startsWith("/repos/gamma/"))
        .every((request) => request.pat),
    ).toBe(true);
  });
});

// --- variants --------------------------------------------------------------------

describe("rerun", () => {
  test("all three modes POST `{}` to their endpoint after the run (and job) reads", async () => {
    runs.set(55, { status: "completed", conclusion: "failure" });
    jobs.set(66, { run_id: 55, status: "completed" });
    for (const params of [{}, { failedOnly: false }, { jobId: 66 }])
      await githubRerunActionsRunTool.execute(
        { repo: UNCOVERED, runId: 55, ...params } as never,
        ctxFor("v2") as never,
      );
    expect(sent.map((request) => `${request.method} ${request.path}`)).toEqual([
      "GET /repos/gamma/noapp/actions/runs/55",
      "POST /repos/gamma/noapp/actions/runs/55/rerun-failed-jobs",
      "GET /repos/gamma/noapp/actions/runs/55",
      "POST /repos/gamma/noapp/actions/runs/55/rerun",
      "GET /repos/gamma/noapp/actions/runs/55",
      "GET /repos/gamma/noapp/actions/jobs/66",
      "POST /repos/gamma/noapp/actions/jobs/66/rerun",
    ]);
    expect(
      sent.filter((request) => request.method === "POST").map((r) => r.body),
    ).toEqual([{}, {}, {}]);
  });

  test("a job from another run is refused before any POST", async () => {
    runs.set(55, { status: "completed", conclusion: "failure" });
    jobs.set(67, { run_id: 99, status: "completed" });
    await expect(
      githubRerunActionsRunTool.execute(
        { repo: COVERED, runId: 55, jobId: 67 } as never,
        ctxFor("v2") as never,
      ),
    ).rejects.toThrow("Job 67 belongs to run 99, not run 55.");
    expect(ids()).toEqual(["actions.run", "actions.job"]);
  });
});

describe("assign", () => {
  test("reviewers add and remove with users and teams, then assignees add and remove, each its own request", async () => {
    const pull = seedPull(COVERED, "feature/assign", HEAD_A, "someone");
    const card = await run(githubAssignPullRequestTool, {
      repo: COVERED,
      number: pull.number,
      addReviewers: ["ada"],
      addReviewerTeams: ["acme/platform"],
      removeReviewers: ["bob"],
      removeReviewerTeams: ["core"],
      addAssignees: ["ada"],
      removeAssignees: ["bob"],
    });
    expect(card.status).toBe("executed");
    expect(
      sent.map((request) => [request.id, request.method, request.body]),
    ).toEqual([
      [
        "pulls.reviewersSet",
        "POST",
        { reviewers: ["ada"], team_reviewers: ["platform"] },
      ],
      [
        "pulls.reviewersSet",
        "DELETE",
        { reviewers: ["bob"], team_reviewers: ["core"] },
      ],
      ["issues.assignees", "POST", { assignees: ["ada"] }],
      ["issues.assignees", "DELETE", { assignees: ["bob"] }],
    ]);
  });

  test("a partial failure (the second step answers 422) names the step that landed", async () => {
    const pull = seedPull(UNCOVERED, "feature/partial", HEAD_A, "someone");
    failNext.set("issues.assignees", 422);
    const card = await run(githubAssignPullRequestTool, {
      repo: UNCOVERED,
      number: pull.number,
      addReviewers: ["ada"],
      addAssignees: ["ada"],
    });
    expect(card.status).toBe("failed");
    expect(card.error).toContain("HTTP 422");
    expect(card.error).toContain("already applied: request review: ada");
    expect(writes()).toEqual([
      "pulls.reviewersSet 2xx",
      "issues.assignees 4xx",
    ]);
  });
});

describe("issue labels", () => {
  test("create with labels pages the repository's labels explicitly past 100, never by `Link`, and resolves an `@me` assignee", async () => {
    const repo = repoOf(COVERED);
    repo.labels = Array.from({ length: 150 }, (_, i) => `label-${i}`);
    repo.labels[120] = "Late Label";
    const card = await propose(githubMutateIssueTool, {
      repo: COVERED,
      operation: "create",
      title: "Many labels",
      labels: ["late label", "label-3", "brand-new"],
      assignees: ["@me"],
    });
    expect(sent.map((request) => `${request.id} ${request.search}`)).toEqual([
      "user.get ",
      "repo.labels per_page=100&page=1",
      "repo.labels per_page=100&page=2",
    ]);
    expect(card!.body).toMatchObject({
      labels: ["Late Label", "label-3", "brand-new"],
      newLabels: ["brand-new"],
      assignees: [USER_LOGIN],
    });
    expect((await approve(card)).status).toBe("executed");
    expect(writes()).toEqual(["issues.create 2xx"]);
  });

  test("label pages stop on a short (empty) page, and at the 5-page bound with no sixth request", async () => {
    const repo = repoOf(COVERED);
    repo.labels = Array.from({ length: 100 }, (_, i) => `label-${i}`);
    await propose(githubMutateIssueTool, {
      repo: COVERED,
      operation: "label",
      number: 3,
      addLabels: ["label-1"],
    });
    expect(sent.map((request) => request.search)).toEqual([
      "per_page=100&page=1",
      "per_page=100&page=2",
    ]);
    sent = [];
    repo.labels = Array.from({ length: 700 }, (_, i) => `label-${i}`);
    const card = await propose(githubMutateIssueTool, {
      repo: COVERED,
      operation: "label",
      number: 3,
      addLabels: ["label-650"],
    });
    expect(sent.map((request) => request.search)).toEqual(
      [1, 2, 3, 4, 5].map((page) => `per_page=100&page=${page}`),
    );
    // Beyond the bound the label reads as new: the card says so.
    expect(card!.body).toMatchObject({ newLabels: ["label-650"] });
  });

  test("label add, and removal of `area/ui`, `with space`, `ünïcode` and `100%` through the label exception", async () => {
    const issue = issueOf(repoOf(COVERED), 9);
    issue.labels = ["area/ui", "with space", "ünïcode", "100%"];
    const card = await run(githubMutateIssueTool, {
      repo: COVERED,
      operation: "label",
      number: 9,
      addLabels: ["bug"],
      removeLabels: ["area/ui", "with space", "ünïcode", "100%"],
    });
    expect(card.status).toBe("executed");
    expect(
      sent
        .filter((request) => request.id !== "repo.labels")
        .map((request) => `${request.id} ${request.method} ${request.path}`),
    ).toEqual([
      "issues.labelsAdd POST /repos/acme/web/issues/9/labels",
      "issues.labelRemove DELETE /repos/acme/web/issues/9/labels/area%2Fui",
      "issues.labelRemove DELETE /repos/acme/web/issues/9/labels/with%20space",
      "issues.labelRemove DELETE /repos/acme/web/issues/9/labels/%C3%BCn%C3%AFcode",
      "issues.labelRemove DELETE /repos/acme/web/issues/9/labels/100%25",
    ]);
    expect(issue.labels).toEqual(["bug"]);
  });

  test("a remove-label 404 is confirmed by an issue read", async () => {
    issueOf(repoOf(UNCOVERED), 4).labels = [];
    const card = await run(githubMutateIssueTool, {
      repo: UNCOVERED,
      operation: "label",
      number: 4,
      removeLabels: ["gone"],
    });
    expect(card.status).toBe("executed");
    expect(sent.map((request) => `${request.id} ${request.status}`)).toEqual([
      "issues.labelRemove 404",
      "issues.get 200",
    ]);
  });

  test.each([
    [".", "only dots"],
    ["..", "only dots"],
    ["bad\u0007bell", "no control characters"],
    ["x".repeat(257), "at most 256 characters"],
  ])(
    "removing %j is refused before any card or request (%s)",
    async (label, why) => {
      await expect(
        propose(githubMutateIssueTool, {
          repo: COVERED,
          operation: "label",
          number: 4,
          removeLabels: [label],
        }),
      ).rejects.toThrow(why === "only dots" ? "only dots" : why);
      expect(sent).toEqual([]);
      expect(refused).toEqual([]);
    },
  );

  test("a 256-character label is still removable", async () => {
    const long = "y".repeat(256);
    issueOf(repoOf(COVERED), 4).labels = [long];
    expect(
      (
        await run(githubMutateIssueTool, {
          repo: COVERED,
          operation: "label",
          number: 4,
          removeLabels: [long],
        })
      ).status,
    ).toBe("executed");
    expect(writes()).toEqual(["issues.labelRemove 2xx"]);
  });
});

describe("pull-request edits and threads", () => {
  test("an edit with base and body is two `pulls.update` calls, base first", async () => {
    const pull = seedPull(COVERED, "feature/edit", HEAD_A);
    repoOf(COVERED).branches.set("develop", { sha: HEAD_B, protected: false });
    const card = await run(githubEditPullRequestTool, {
      repo: COVERED,
      number: pull.number,
      body: "Rewritten",
      base: "develop",
    });
    expect(card.status).toBe("executed");
    expect(
      sent.map((request) => [request.id, request.method, request.body]),
    ).toEqual([
      ["pulls.get", "GET", undefined],
      ["pulls.update", "PATCH", { base: "develop" }],
      ["pulls.update", "PATCH", { body: "Rewritten" }],
    ]);
  });

  test("resolve: another pull request's thread is refused after the read, an already resolved one sends no mutation, else one mutation", async () => {
    const pull = seedPull(COVERED, "feature/threads", HEAD_A);
    threads.set("PRRT_other", {
      id: "PRRT_other",
      number: pull.number + 1,
      repo: COVERED,
      isResolved: false,
    });
    threads.set("PRRT_done", {
      id: "PRRT_done",
      number: pull.number,
      repo: COVERED,
      isResolved: true,
    });
    threads.set("PRRT_open", {
      id: "PRRT_open",
      number: pull.number,
      repo: COVERED,
      isResolved: false,
    });
    const resolve = (threadId: string) =>
      run(githubResolveReviewThreadTool, {
        repo: COVERED,
        number: pull.number,
        threadId,
        resolved: true,
      });
    const wrong = await resolve("PRRT_other");
    expect(wrong.status).toBe("failed");
    expect(wrong.error).toContain("does not belong to pull request");
    expect(ids()).toEqual(["graphql.reviewThread"]);
    sent = [];
    expect((await resolve("PRRT_done")).status).toBe("executed");
    expect(ids()).toEqual(["graphql.reviewThread"]);
    sent = [];
    expect((await resolve("PRRT_open")).status).toBe("executed");
    expect(ids()).toEqual(["graphql.reviewThread", "graphql.resolveThread"]);
  });
});

describe("@me", () => {
  const assignMe = (repo: string, number: number, list = "addAssignees") =>
    propose(githubAssignPullRequestTool, {
      repo,
      number,
      [list]: ["@me"],
    });

  test("on the covered route it is the App user's login, on the PAT route the PAT owner's: the identity that writes", async () => {
    const covered = await assignMe(COVERED, 3);
    const uncovered = await assignMe(UNCOVERED, 3);
    expect(covered!.body).toMatchObject({ addAssignees: [USER_LOGIN] });
    expect(uncovered!.body).toMatchObject({ addAssignees: [PAT_LOGIN] });
    expect(sent.map((request) => [request.id, request.pat])).toEqual([
      ["user.get", false],
      ["user.get", true],
    ]);
  });

  test("it is asked every time: a login changed between two calls is the new one", async () => {
    await assignMe(COVERED, 3);
    answerLogin = { user: "renamed-user", pat: PAT_LOGIN };
    const second = await assignMe(COVERED, 3);
    expect(second!.body).toMatchObject({ addAssignees: ["renamed-user"] });
    expect(ids()).toEqual(["user.get", "user.get"]);
  });

  test("a body login other than the gateway's, or a non-2xx answer, is the tool's own @me error, with no card", async () => {
    userAnswer = () => [200, { login: "someone-else" }];
    await expect(assignMe(COVERED, 3)).rejects.toThrow(
      "Could not resolve '@me'",
    );
    userAnswer = () => [401, { message: "Bad credentials" }];
    await expect(assignMe(COVERED, 3)).rejects.toThrow(
      "Could not resolve '@me'",
    );
    expect(approvalsForSession("v2-none")).toEqual([]);
    expect(ids()).toEqual(["user.get", "user.get"]);
  });

  test("a literal `me` is a login, never resolved", async () => {
    const card = await propose(githubMutateIssueTool, {
      repo: COVERED,
      operation: "create",
      title: "For me",
      assignees: ["me"],
    });
    expect(card!.body).toMatchObject({ assignees: ["me"] });
    expect(sent).toEqual([]);
  });
});

describe("V4 in client mode: a reject sends nothing", () => {
  test.each([
    [
      "githubPullRequest",
      () =>
        propose(githubCommentPullRequestTool, {
          repo: COVERED,
          number: 3,
          body: "never",
        }),
    ],
    [
      "githubIssue",
      () =>
        propose(githubMutateIssueTool, {
          repo: UNCOVERED,
          operation: "comment",
          number: 3,
          comment: "never",
        }),
    ],
    [
      "githubBranchDelete",
      async () => {
        repoOf(COVERED).branches.set("doomed", {
          sha: HEAD_A,
          protected: false,
        });
        return propose(githubDeleteBranchTool, {
          repo: COVERED,
          branches: ["doomed"],
        });
      },
    ],
  ] as const)("%s", async (kind, stage) => {
    const card = await stage();
    expect(card!.kind).toBe(kind);
    const from = sent.length;
    const { card: rejected } = await resolveApproval(card!.id, "rejected");
    expect(rejected.status).toBe("rejected");
    expect(sent.slice(from)).toEqual([]);
  });
});

// --- V7: an edge without Task-1450 ---------------------------------------------

describe("V7 behind the frozen pre-Task-1450 matcher", () => {
  beforeEach(() => {
    matcher = matchGithubApiPrePr7;
  });

  test("operations that need only existing ids, without @me, still work under the old rules", async () => {
    repoOf(COVERED).branches.set("feature/old", {
      sha: HEAD_A,
      protected: false,
    });
    const created = await run(githubCreatePullRequestTool, {
      repo: COVERED,
      title: "Old edge",
      head: "feature/old",
      base: "main",
      draft: true,
    });
    expect(created.status).toBe("executed");
    const number = (created.body as GithubPullRequestApprovalBody)
      .resultNumber!;
    for (const [tool, params] of [
      [githubEditPullRequestTool, { body: "Edited on an old edge" }],
      [githubReadyPullRequestTool, {}],
      [githubCommentPullRequestTool, { body: "Old edge comment" }],
      [githubClosePullRequestTool, { comment: "Closing, branch kept" }],
    ] as const)
      expect(
        (await run(tool, { repo: COVERED, number, ...params })).status,
      ).toBe("executed");
    expect(
      (
        await run(githubMutateIssueTool, {
          repo: UNCOVERED,
          operation: "comment",
          number: 2,
          comment: "Issue comment on an old edge",
        })
      ).status,
    ).toBe("executed");
    expect(refused).toEqual([]);
    expect(new Set(ids())).toEqual(
      new Set([
        "pulls.create",
        "pulls.get",
        "pulls.update",
        "graphql.markReady",
        "issues.comment",
      ]),
    );
  });

  /**
   * Each card that needs an id Task-1450 adds: the first such request is
   * refused with the gateway's text, and no write went out before it.
   * `stage` "proposal" fails in the tool; "executor" fails the approved card.
   */
  const NEEDS_NEW_ID: ReadonlyArray<
    [
      name: string,
      stage: "proposal" | "executor",
      firstRefused: string,
      setup: () => Promise<ApprovalCard | undefined>,
    ]
  > = [
    [
      "issue create with labels",
      "proposal",
      "GET /repos/acme/web/labels",
      () =>
        propose(githubMutateIssueTool, {
          repo: COVERED,
          operation: "create",
          title: "Labelled",
          labels: ["bug"],
        }),
    ],
    [
      "issue edit",
      "executor",
      "PATCH /repos/acme/web/issues/5",
      () =>
        propose(githubMutateIssueTool, {
          repo: COVERED,
          operation: "edit",
          number: 5,
          title: "New title",
          removeLabels: ["bug"],
        }),
    ],
    [
      "label add",
      "proposal",
      "GET /repos/acme/web/labels",
      () =>
        propose(githubMutateIssueTool, {
          repo: COVERED,
          operation: "label",
          number: 5,
          addLabels: ["bug"],
        }),
    ],
    [
      "label removal",
      "executor",
      "DELETE /repos/acme/web/issues/5/labels/bug",
      () =>
        propose(githubMutateIssueTool, {
          repo: COVERED,
          operation: "label",
          number: 5,
          removeLabels: ["bug", "area/ui"],
        }),
    ],
    [
      "assign reviewers then assignees",
      "executor",
      "POST /repos/acme/web/pulls/1/requested_reviewers",
      async () => {
        seedPull(COVERED, "feature/v7", HEAD_A, "someone");
        return propose(githubAssignPullRequestTool, {
          repo: COVERED,
          number: 1,
          addReviewers: ["ada"],
          addAssignees: ["ada"],
        });
      },
    ],
    [
      "assignees only",
      "executor",
      "POST /repos/gamma/noapp/issues/5/assignees",
      () =>
        propose(githubAssignPullRequestTool, {
          repo: UNCOVERED,
          number: 5,
          addAssignees: ["ada"],
        }),
    ],
    [
      "review",
      "executor",
      "POST /repos/acme/web/pulls/5/reviews",
      () =>
        propose(githubReviewPullRequestTool, {
          repo: COVERED,
          number: 5,
          event: "APPROVE",
        }),
    ],
    [
      "reply",
      "executor",
      "POST /repos/acme/web/pulls/5/comments/9/replies",
      () =>
        propose(githubCommentPullRequestTool, {
          repo: COVERED,
          number: 5,
          body: "Reply",
          replyToCommentId: "9",
        }),
    ],
    [
      "resolve",
      "executor",
      "POST /graphql",
      () =>
        propose(githubResolveReviewThreadTool, {
          repo: COVERED,
          number: 5,
          threadId: "PRRT_x",
          resolved: true,
        }),
    ],
    [
      "branch delete",
      "proposal",
      "GET /repos/acme/web/branches/feature/x",
      async () => {
        repoOf(COVERED).branches.set("feature/x", {
          sha: HEAD_A,
          protected: false,
        });
        return propose(githubDeleteBranchTool, {
          repo: COVERED,
          branches: ["feature/x"],
        });
      },
    ],
    [
      "re-run",
      "proposal",
      "GET /repos/acme/web/actions/runs/55",
      async () => {
        runs.set(55, { status: "completed", conclusion: "failure" });
        await githubRerunActionsRunTool.execute(
          { repo: COVERED, runId: 55 } as never,
          ctxFor("v2") as never,
        );
        return undefined;
      },
    ],
  ];

  test.each(NEEDS_NEW_ID)(
    "%s fails at the first new id (%s, %s) with the gateway's text and nothing written",
    async (_name, stage, firstRefused, setup) => {
      if (stage === "proposal") {
        await expect(setup()).rejects.toThrow(GATEWAY_REFUSAL);
      } else {
        const card = await setup();
        expect(card).toBeDefined();
        const executed = await approve(card);
        expect(executed.status).toBe("failed");
        expect(executed.error).toContain(GATEWAY_REFUSAL);
        expect(executed.error).not.toContain("already applied");
      }
      expect(refused).toEqual([firstRefused]);
      expect(writes()).toEqual([]);
    },
  );

  test("an `@me` card fails at proposal on `GET /user`, with nothing staged or written", async () => {
    await expect(
      propose(githubAssignPullRequestTool, {
        repo: COVERED,
        number: 5,
        addAssignees: ["@me"],
      }),
    ).rejects.toThrow("Could not resolve '@me'");
    expect(refused).toEqual(["GET /user"]);
    expect(sent).toEqual([]);
  });
});

test("every id Task-1450 adds was sent by a write tool above, and no later id", () => {
  // PR5's 22, then Task-1450's 17, then the reply Watch's review comments,
  // the comment Watch's username read and the workflow Watch's file read
  // and run pages. No write tool sends any id after Task-1450's.
  const task1450 = GITHUB_API_IDS.slice(22, 39);
  expect(task1450).toHaveLength(17);
  expect(task1450[0]).toBe("user.get");
  expect(task1450.filter((id) => !hits.has(id))).toEqual([]);
  expect(GITHUB_API_IDS.slice(39)).toEqual([
    "pulls.reviewComments",
    "graphql.watchUser",
    "actions.workflow",
    "actions.workflowRuns",
  ]);
  expect(hits.has("pulls.reviewComments")).toBe(false);
  expect(hits.has("graphql.watchUser")).toBe(false);
  expect(hits.has("actions.workflow")).toBe(false);
  expect(hits.has("actions.workflowRuns")).toBe(false);
});
