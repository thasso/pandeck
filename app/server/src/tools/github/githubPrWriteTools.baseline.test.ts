/**
 * V0 frozen baseline (Task-1630, W-PARITY) for the eight GitHub pull-request
 * write tools, captured from the unmodified tools at aec5b0b70cd6 before their
 * cores move into edge-safe modules.
 *
 * Every scenario pins, as literals: the complete request sequence (method,
 * path, query string, JSON body, GraphQL document and variables), the proposal
 * text, the staged card (kind, title, summary, body), the executor's
 * `resultSummary`/`resultUrl` or failure text, and the inventory invalidation
 * calls. A failure here means Pandeck's behavior changed; the code is what gets
 * fixed, never a literal. `same` also pins key order, which is what reaches the
 * wire and the persisted card.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { GithubApiConfig } from "../../githubClient.ts";
import type { GithubPullRequestApprovalBody } from "@assistant/shared";
import type { ApprovalExecutor } from "../../pendingApprovals.ts";

vi.mock("../../githubSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../githubSettings.ts")>()),
  githubWriteConfigFor: vi.fn(),
  getGithubDefaultOwner: vi.fn(() => ""),
}));

vi.mock("../../pullRequestInventorySync.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../pullRequestInventorySync.ts")>()),
  invalidateGithubPullRequestWrite: vi.fn(),
}));

// What the registered executor itself returned or threw, captured before the
// approval store projects it onto the card: the store keeps only
// `resultSummary` and a non-empty `resultUrl`, so extra fields, an explicit
// `undefined` and an empty URL would all vanish there.
const executorOutcomes = vi.hoisted(
  () => [] as Array<{ returned: unknown } | { thrown: unknown }>,
);
vi.mock("../../pendingApprovals.ts", async (importActual) => {
  const actual =
    await importActual<typeof import("../../pendingApprovals.ts")>();
  return {
    ...actual,
    registerApprovalExecutor: (
      kind: Parameters<typeof actual.registerApprovalExecutor>[0],
      executor: ApprovalExecutor,
    ) =>
      actual.registerApprovalExecutor(
        kind,
        Object.assign(Object.create(executor) as ApprovalExecutor, {
          async execute(
            ...args: Parameters<ApprovalExecutor["execute"]>
          ): ReturnType<ApprovalExecutor["execute"]> {
            try {
              const returned = await executor.execute(...args);
              executorOutcomes.push({ returned });
              return returned;
            } catch (thrown) {
              executorOutcomes.push({ thrown });
              throw thrown;
            }
          },
        }),
      ),
  };
});

const { githubWriteConfigFor } = await import("../../githubSettings.ts");
const { invalidateGithubPullRequestWrite } =
  await import("../../pullRequestInventorySync.ts");
// Importing the tools module also registers the real approval executor.
const {
  githubCreatePullRequestTool,
  githubEditPullRequestTool,
  githubReadyPullRequestTool,
  githubReviewPullRequestTool,
  githubCommentPullRequestTool,
  githubResolveReviewThreadTool,
  githubAssignPullRequestTool,
  githubClosePullRequestTool,
} = await import("./githubPrWriteTools.ts");
const { resolveApproval, approvalsForSession, setApprovalBroadcastForTests } =
  await import("../../pendingApprovals.ts");
const { withHostedPullRequestMutation } =
  await import("../../pullRequestMerge.ts");

const config: GithubApiConfig = {
  token: "ghp_v0_baseline",
  apiBaseUrl: "https://api.github.com",
};
const originalFetch = globalThis.fetch;
const ctxFor = (sessionId: string) => ({
  toolCallId: "c",
  session: {
    sessionId,
    harness: "pi" as const,
    agentType: "developer" as const,
  },
  signal: new AbortController().signal,
});

type Tool = {
  execute(params: never, ctx: never): Promise<unknown>;
};
type RecordedRequest = readonly [
  method: string,
  path: string,
  search: string,
  body: unknown,
];
type Exchange = readonly [request: RecordedRequest, response: () => Response];

/** Answer the exchanges in order, recording every request actually sent. */
function mockGithub(...exchanges: Exchange[]): RecordedRequest[] {
  const calls: RecordedRequest[] = [];
  globalThis.fetch = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const exchange = exchanges[calls.length];
      calls.push([
        init?.method ?? "GET",
        url.pathname,
        url.search,
        init?.body == null ? undefined : JSON.parse(String(init.body)),
      ]);
      if (!exchange)
        throw new Error(`unexpected ${init?.method ?? "GET"} ${url.pathname}`);
      return exchange[1]();
    },
  ) as typeof fetch;
  return calls;
}
const json =
  (value: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(value), { status });

/** Deep equality plus key order: both reach the wire and the stored card. */
function same(actual: unknown, expected: unknown) {
  expect(actual).toStrictEqual(expected);
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
}

beforeEach(() => {
  vi.mocked(githubWriteConfigFor).mockReturnValue(config);
  setApprovalBroadcastForTests(() => {});
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  setApprovalBroadcastForTests(null);
  vi.clearAllMocks();
  // Last, so a failure here leaves the other resets done.
  const unpinned = unpinnedReturn;
  unpinnedReturn = NOTHING_TO_PIN;
  if (unpinned !== NOTHING_TO_PIN)
    throw new Error("an executed approval's executor return was not pinned");
});

async function propose(
  tool: Tool,
  sessionId: string,
  params: Record<string, unknown>,
  reads: Exchange[],
  expected: {
    title: string;
    summary: string;
    body: GithubPullRequestApprovalBody;
    text: string;
  },
): Promise<string> {
  const calls = mockGithub(...reads);
  const result = await tool.execute(
    { repo: "acme/app", ...params } as never,
    ctxFor(sessionId) as never,
  );
  same(
    calls,
    reads.map(([request]) => request),
  );
  const cards = approvalsForSession(sessionId);
  expect(cards).toHaveLength(1);
  const { id, createdAt, ...card } = cards[0]!;
  expect(createdAt).toEqual(expect.any(Number));
  same(card, {
    renderKind: "approval",
    sessionId,
    kind: "githubPullRequest",
    status: "pending",
    title: expected.title,
    summary: expected.summary,
    sourceToolCallId: "c",
    body: expected.body,
  });
  same(result, {
    content: [{ type: "text", text: expected.text.replace("<card-id>", id) }],
    terminate: true,
  });
  expect(invalidateGithubPullRequestWrite).not.toHaveBeenCalled();
  return id;
}

async function refused(
  tool: Tool,
  sessionId: string,
  params: Record<string, unknown>,
  reads: Exchange[],
  message: string,
) {
  const calls = mockGithub(...reads);
  const error = await tool
    .execute(
      { repo: "acme/app", ...params } as never,
      ctxFor(sessionId) as never,
    )
    .then(
      () => undefined,
      (err: unknown) => err,
    );
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe(message);
  same(
    calls,
    reads.map(([request]) => request),
  );
  expect(approvalsForSession(sessionId)).toHaveLength(0);
}

async function approve(
  id: string,
  exchanges: Exchange[],
  expected: {
    status: "executed" | "failed";
    body: GithubPullRequestApprovalBody;
    resultSummary?: string;
    resultUrl?: string;
    error?: string;
    invalidations: unknown[][];
  },
) {
  const calls = mockGithub(...exchanges);
  const { card } = await resolveApproval(id, "approved");
  const outcomes = executorOutcomes.splice(0);
  expect(outcomes).toHaveLength(1);
  const [outcome] = outcomes as [{ returned?: unknown; thrown?: unknown }];
  if (expected.status === "failed") {
    expect(Object.keys(outcome)).toStrictEqual(["thrown"]);
    expect(outcome.thrown).toBeInstanceOf(Error);
    expect((outcome.thrown as Error).message).toBe(expected.error);
  } else {
    expect(Object.keys(outcome)).toStrictEqual(["returned"]);
    unpinnedReturn = outcome.returned;
  }
  same(
    calls,
    exchanges.map(([request]) => request),
  );
  const { invalidations, ...result } = expected;
  same(
    {
      status: card.status,
      body: card.body,
      resultSummary: card.resultSummary,
      resultUrl: card.resultUrl,
      error: card.error,
    },
    {
      status: result.status,
      body: result.body,
      resultSummary: result.resultSummary,
      resultUrl: result.resultUrl,
      error: result.error,
    },
  );
  same(vi.mocked(invalidateGithubPullRequestWrite).mock.calls, invalidations);
}

const PENDING =
  "Do not claim it succeeded until the approved result appears. When you ask the user to decide, link the card:";

const NOTHING_TO_PIN = Symbol("nothing to pin");
let unpinnedReturn: unknown = NOTHING_TO_PIN;
/**
 * Pin the executor's exact return for the executed approval just before:
 * every key, its presence and its order. A structured close outcome or any
 * other field beyond `resultSummary`/`resultUrl` fails here.
 */
function executorReturned(expected: {
  resultSummary: string;
  resultUrl?: string;
}) {
  expect(unpinnedReturn).not.toBe(NOTHING_TO_PIN);
  const returned = unpinnedReturn;
  unpinnedReturn = NOTHING_TO_PIN;
  same(returned, expected);
}

/** The pull request the fixtures read: open #42, feature → main at `abc`. */
const pull = (over: Record<string, unknown> = {}) => ({
  number: 42,
  state: "open",
  merged: false,
  draft: false,
  node_id: "PR_42",
  title: "Add widget",
  html_url: "https://github.com/acme/app/pull/42",
  head: {
    ref: "feature",
    sha: "abc",
    repo: { full_name: "acme/app", node_id: "R_app" },
  },
  base: { ref: "main" },
  ...over,
});
const PULL_42: RecordedRequest = [
  "GET",
  "/repos/acme/app/pulls/42",
  "",
  undefined,
];

// The GraphQL documents as sent at aec5b0b70cd6, verbatim.
const MARK_READY_DOC =
  "mutation MarkReady($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { title } } }";
const REVIEW_THREAD_OF_DOC = `query($id: ID!) {
    node(id: $id) { __typename ... on PullRequestReviewThread {
      id isResolved pullRequest { number repository { nameWithOwner } }
    } }
  }`;
const RESOLVE_DOC =
  "mutation($threadId: ID!) { resolveReviewThread(input: {threadId: $threadId}) { thread { id isResolved } } }";
const UNRESOLVE_DOC =
  "mutation($threadId: ID!) { unresolveReviewThread(input: {threadId: $threadId}) { thread { id isResolved } } }";
const DELETE_REF_DOC =
  "mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }";

describe("V0 tool definitions", () => {
  // SHA-256 of each tool's JSON `{name, label, description, parameters}`:
  // the surfaces both harnesses render, pinned without restating them here.
  test("names, labels, descriptions and parameters are unchanged", () => {
    const tools = [
      githubCreatePullRequestTool,
      githubEditPullRequestTool,
      githubReadyPullRequestTool,
      githubReviewPullRequestTool,
      githubCommentPullRequestTool,
      githubResolveReviewThreadTool,
      githubAssignPullRequestTool,
      githubClosePullRequestTool,
    ];
    const digests = Object.fromEntries(
      tools.map(({ name, label, description, parameters }) => [
        name,
        createHash("sha256")
          .update(JSON.stringify({ name, label, description, parameters }))
          .digest("hex"),
      ]),
    );
    const expected: Record<string, string> = {
      github_create_pull_request:
        "f241d47f60c9f96312bebb1e4f61e5d751f3da02a6e276578027ad81ca69bae0",
      github_edit_pull_request:
        "ba54b89651b5c334d0006ab091385da39b0739a24d2bbaa04ff11813b96d713b",
      github_ready_pull_request:
        "bdac1453ea8a238fc7b501b627f52ee7f9ded8bca2e797ae3ad2837a5829b6f6",
      github_review_pull_request:
        "5e00dfcc3699c1d9abf9d5aded3461102aba79f325c588ce5fda65a315759dbd",
      github_comment_pull_request:
        "55b179b93fc2d26ccce31ede7a2b226eb4b949748dde24c4ce0ad929efa8b4d0",
      github_resolve_review_thread:
        "41cc172e6d2482444057af284b4702fd32cc62fdad8521a3b89f87d74159d774",
      github_assign_pull_request:
        "bb9d0a8ca83cc44abe3edd0b882ea6cb9800aa6fb9beee74b4a208ad80ab63af",
      github_close_pull_request:
        "5009b7e37f47d8e9b0822f48e52858b788a35ebd999be01130e4808d9ae91e9d",
    };
    // A digest alone says only THAT a definition changed. On a mismatch the
    // failure prints each changed definition as it now reads, so the change
    // can be compared with the base (`git show aec5b0b70cd6:<tools file>`).
    const changed = tools
      .filter(({ name }) => digests[name] !== expected[name])
      .map(
        ({ name, label, description, parameters }) =>
          `${name} no longer matches its frozen digest ${expected[name]} (now ${digests[name]}). Its definition now reads:\n` +
          `label: ${label}\n` +
          `description:\n${description}\n` +
          `parameters:\n${JSON.stringify(parameters, null, 2)}`,
      );
    expect(changed, changed.join("\n\n")).toStrictEqual([]);
    same(digests, expected);
  });
});

describe("V0 github_create_pull_request", () => {
  test("a draft with a description trims every field and opens on approval", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "create",
      repo: "acme/app",
      title: "Add widget",
      head: "feature",
      base: "main",
      prBody: "Why.",
      draft: true,
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubCreatePullRequestTool,
      "v0-create-draft",
      {
        title: " Add widget ",
        head: " feature ",
        base: " main ",
        body: " Why. ",
        draft: true,
      },
      [],
      {
        title: "Create pull request",
        summary: "acme/app: feature → main",
        body,
        text: `Prepared a pull-request proposal (acme/app: feature → main) pending your approval. ${PENDING} [Create pull request](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          [
            "POST",
            "/repos/acme/app/pulls",
            "",
            {
              title: "Add widget",
              body: "Why.",
              head: "feature",
              base: "main",
              draft: true,
            },
          ],
          json(
            {
              number: 43,
              html_url: "https://github.com/acme/app/pull/43",
              title: "Add widget",
              state: "open",
            },
            201,
          ),
        ],
      ],
      {
        status: "executed",
        body: { ...body, resultNumber: 43 },
        resultSummary: "Opened pull request #43",
        resultUrl: "https://github.com/acme/app/pull/43",
        invalidations: [["acme", "app", 43]],
      },
    );
    executorReturned({
      resultSummary: "Opened pull request #43",
      resultUrl: "https://github.com/acme/app/pull/43",
    });
  });

  test("without a description or draft flag it sends an empty body and draft false", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "create",
      repo: "acme/app",
      title: "T",
      head: "f",
      base: "main",
      draft: false,
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubCreatePullRequestTool,
      "v0-create-plain",
      { title: "T", head: "f", base: "main", body: "   " },
      [],
      {
        title: "Create pull request",
        summary: "acme/app: f → main",
        body,
        text: `Prepared a pull-request proposal (acme/app: f → main) pending your approval. ${PENDING} [Create pull request](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          [
            "POST",
            "/repos/acme/app/pulls",
            "",
            { title: "T", body: "", head: "f", base: "main", draft: false },
          ],
          json({}, 201),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "Opened pull request",
        invalidations: [["acme", "app", undefined]],
      },
    );
    executorReturned({ resultSummary: "Opened pull request" });
  });

  test("a rejected create fails with GitHub's diagnostic", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "create",
      repo: "acme/app",
      title: "T",
      head: "f",
      base: "main",
      draft: false,
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubCreatePullRequestTool,
      "v0-create-422",
      { title: "T", head: "f", base: "main" },
      [],
      {
        title: "Create pull request",
        summary: "acme/app: f → main",
        body,
        text: `Prepared a pull-request proposal (acme/app: f → main) pending your approval. ${PENDING} [Create pull request](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          [
            "POST",
            "/repos/acme/app/pulls",
            "",
            { title: "T", body: "", head: "f", base: "main", draft: false },
          ],
          json({ message: "Validation Failed" }, 422),
        ],
      ],
      {
        status: "failed",
        body,
        error:
          'GitHub API returned HTTP 422 for POST /repos/acme/app/pulls: {"message":"Validation Failed"}',
        invalidations: [["acme", "app", undefined]],
      },
    );
  });

  test.each([
    [
      { title: "  ", head: "f", base: "main" },
      "title must be a non-empty pull-request title.",
    ],
    [
      { title: "T", head: " ", base: "main" },
      "head and base branches are required.",
    ],
    [
      { title: "T", head: "f", base: "" },
      "head and base branches are required.",
    ],
  ])("refuses %j", async (params, message) => {
    await refused(
      githubCreatePullRequestTool,
      `v0-create-refused-${JSON.stringify(params)}`,
      params,
      [],
      message,
    );
  });
});

describe("V0 github_edit_pull_request", () => {
  test("a description edit snapshots the current one and PATCHes only the body", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "edit",
      repo: "acme/app",
      pullNumber: 42,
      prBody: "New text",
      previousPrBody: "Old text",
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubEditPullRequestTool,
      "v0-edit-body",
      { number: 42, body: "New text" },
      [[PULL_42, json({ body: "Old text" })]],
      {
        title: "Edit pull request description",
        summary: "acme/app#42",
        body,
        text: `Prepared a description edit for acme/app#42 pending your approval. ${PENDING} [Edit pull request description](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          ["PATCH", "/repos/acme/app/pulls/42", "", { body: "New text" }],
          json({ html_url: "https://github.com/acme/app/pull/42#edited" }),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "Updated description on #42",
        resultUrl: "https://github.com/acme/app/pull/42#edited",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultUrl: "https://github.com/acme/app/pull/42#edited",
      resultSummary: "Updated description on #42",
    });
  });

  test("a failing snapshot leaves previousPrBody out; an empty body clears the description", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "edit",
      repo: "acme/app",
      pullNumber: 42,
      prBody: "",
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubEditPullRequestTool,
      "v0-edit-snapshot-failed",
      { number: 42, body: "" },
      [[PULL_42, json({ message: "Server Error" }, 500)]],
      {
        title: "Edit pull request description",
        summary: "acme/app#42",
        body,
        text: `Prepared a description edit for acme/app#42 pending your approval. ${PENDING} [Edit pull request description](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [[["PATCH", "/repos/acme/app/pulls/42", "", { body: "" }], json({})]],
      {
        status: "executed",
        body,
        resultSummary: "Updated description on #42",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultUrl: "https://github.com/acme/app/pull/42",
      resultSummary: "Updated description on #42",
    });
  });

  test("a base-only edit reads nothing and retargets", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "edit",
      repo: "acme/app",
      pullNumber: 42,
      base: "release",
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubEditPullRequestTool,
      "v0-edit-base",
      { number: 42, base: " release " },
      [],
      {
        title: "Edit pull request base",
        summary: "acme/app#42 → release",
        body,
        text: `Prepared a retarget onto release for acme/app#42 pending your approval. ${PENDING} [Edit pull request base](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          ["PATCH", "/repos/acme/app/pulls/42", "", { base: "release" }],
          json(pull({ base: { ref: "release" } })),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "Retargeted #42 onto release",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultUrl: "https://github.com/acme/app/pull/42",
      resultSummary: "Retargeted #42 onto release",
    });
  });

  test("base and body retarget first, then PATCH the body", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "edit",
      repo: "acme/app",
      pullNumber: 42,
      prBody: "B",
      base: "release",
      previousPrBody: "A",
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubEditPullRequestTool,
      "v0-edit-both",
      { number: 42, body: "B", base: "release" },
      [[PULL_42, json({ body: "A" })]],
      {
        title: "Edit pull request base",
        summary: "acme/app#42 → release",
        body,
        text: `Prepared a retarget onto release and a description edit for acme/app#42 pending your approval. ${PENDING} [Edit pull request base](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          ["PATCH", "/repos/acme/app/pulls/42", "", { base: "release" }],
          json(pull({ base: { ref: "release" } })),
        ],
        [
          ["PATCH", "/repos/acme/app/pulls/42", "", { body: "B" }],
          json({ html_url: "https://github.com/acme/app/pull/42" }),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary:
          "Retargeted #42 onto release; Updated description on #42",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultUrl: "https://github.com/acme/app/pull/42",
      resultSummary: "Retargeted #42 onto release; Updated description on #42",
    });
  });

  test("a body rejected after the retarget names the retarget that landed", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "edit",
      repo: "acme/app",
      pullNumber: 42,
      prBody: "B",
      base: "release",
      previousPrBody: "A",
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubEditPullRequestTool,
      "v0-edit-partial",
      { number: 42, body: "B", base: "release" },
      [[PULL_42, json({ body: "A" })]],
      {
        title: "Edit pull request base",
        summary: "acme/app#42 → release",
        body,
        text: `Prepared a retarget onto release and a description edit for acme/app#42 pending your approval. ${PENDING} [Edit pull request base](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          ["PATCH", "/repos/acme/app/pulls/42", "", { base: "release" }],
          json(pull({ base: { ref: "release" } })),
        ],
        [
          ["PATCH", "/repos/acme/app/pulls/42", "", { body: "B" }],
          json({ message: "Validation Failed" }, 422),
        ],
      ],
      {
        status: "failed",
        body,
        error:
          'GitHub API returned HTTP 422 for PATCH /repos/acme/app/pulls/42: {"message":"Validation Failed"} — already applied: Retargeted #42 onto release',
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test("a rejected retarget fails before the body is sent", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "edit",
      repo: "acme/app",
      pullNumber: 42,
      prBody: "B",
      base: "gone",
      previousPrBody: "A",
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubEditPullRequestTool,
      "v0-edit-retarget-422",
      { number: 42, body: "B", base: "gone" },
      [[PULL_42, json({ body: "A" })]],
      {
        title: "Edit pull request base",
        summary: "acme/app#42 → gone",
        body,
        text: `Prepared a retarget onto gone and a description edit for acme/app#42 pending your approval. ${PENDING} [Edit pull request base](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          ["PATCH", "/repos/acme/app/pulls/42", "", { base: "gone" }],
          json({ message: "Validation Failed" }, 422),
        ],
      ],
      {
        status: "failed",
        body,
        error:
          'GitHub API returned HTTP 422 for PATCH /repos/acme/app/pulls/42: {"message":"Validation Failed"}',
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test("an approved retarget is refused while another mutation owns the pull request", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "edit",
      repo: "acme/app",
      pullNumber: 42,
      base: "release",
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubEditPullRequestTool,
      "v0-edit-busy",
      { number: 42, base: "release" },
      [],
      {
        title: "Edit pull request base",
        summary: "acme/app#42 → release",
        body,
        text: `Prepared a retarget onto release for acme/app#42 pending your approval. ${PENDING} [Edit pull request base](pa://approval/<card-id>).`,
      },
    );
    await withHostedPullRequestMutation(
      {
        providerKind: "github",
        repoUrl: "https://github.com/acme/app",
        number: 42,
      },
      "a merge",
      () =>
        approve(id, [], {
          status: "failed",
          body,
          error:
            "Pull request #42 is busy: a merge is running. Nothing was done — try again once it finishes.",
          invalidations: [["acme", "app", 42]],
        }),
    );
  });

  test.each([
    [{ number: 0, body: "x" }, "number must be a valid pull-request number."],
    [{ number: 4.2, body: "x" }, "number must be a valid pull-request number."],
    [
      { number: 42, base: "  " },
      "base must name a branch; omit it to keep the base.",
    ],
    [{ number: 42 }, "Provide a body, a base, or both."],
  ])("refuses %j", async (params, message) => {
    await refused(
      githubEditPullRequestTool,
      `v0-edit-refused-${JSON.stringify(params)}`,
      params,
      [],
      message,
    );
  });
});

describe("V0 github_ready_pull_request", () => {
  const body = {
    kind: "githubPullRequest",
    operation: "ready",
    repo: "acme/app",
    pullNumber: 42,
  } satisfies GithubPullRequestApprovalBody;
  const proposeReady = (sessionId: string) =>
    propose(githubReadyPullRequestTool, sessionId, { number: 42 }, [], {
      title: "Mark draft pull request ready",
      summary: "acme/app#42",
      body,
      text: "Prepared a ready-for-review proposal for acme/app#42 pending your approval. Do not claim it succeeded until the approved result appears.",
    });
  const MARK_READY: RecordedRequest = [
    "POST",
    "/graphql",
    "",
    { query: MARK_READY_DOC, variables: { id: "PR_42" } },
  ];

  test("a draft is read twice, then published through MARK_READY", async () => {
    const id = await proposeReady("v0-ready");
    await approve(
      id,
      [
        [PULL_42, json(pull({ draft: true }))],
        [PULL_42, json(pull({ draft: true }))],
        [
          MARK_READY,
          json({
            data: {
              markPullRequestReadyForReview: {
                pullRequest: { title: "Add widget" },
              },
            },
          }),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "Marked pull request #42 ready for review",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary: "Marked pull request #42 ready for review",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("a pull request that is no longer a draft is refused after one read", async () => {
    const id = await proposeReady("v0-ready-not-draft");
    await approve(id, [[PULL_42, json(pull())]], {
      status: "failed",
      body,
      error: "Pull request #42 is not an open draft; nothing was changed.",
      invalidations: [["acme", "app", 42]],
    });
  });

  test("GraphQL errors in a successful answer compose GitHub's reasons", async () => {
    const id = await proposeReady("v0-ready-graphql-errors");
    await approve(
      id,
      [
        [PULL_42, json(pull({ draft: true }))],
        [PULL_42, json(pull({ draft: true }))],
        [
          MARK_READY,
          json({
            errors: [
              { message: "Pull request is in clean status" },
              { message: "second reason" },
            ],
          }),
        ],
      ],
      {
        status: "failed",
        body,
        error:
          "GitHub could not mark pull request #42 ready: Pull request is in clean status; second reason",
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test("an HTTP rejection of MARK_READY keeps the client's diagnostic", async () => {
    const id = await proposeReady("v0-ready-http-422");
    await approve(
      id,
      [
        [PULL_42, json(pull({ draft: true }))],
        [PULL_42, json(pull({ draft: true }))],
        [MARK_READY, json({ message: "Unprocessable" }, 422)],
      ],
      {
        status: "failed",
        body,
        error:
          'GitHub API returned HTTP 422 for POST /graphql: {"message":"Unprocessable"}',
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test("an unconfirmed MARK_READY fails with its own text", async () => {
    const id = await proposeReady("v0-ready-unconfirmed");
    await approve(
      id,
      [
        [PULL_42, json(pull({ draft: true }))],
        [PULL_42, json(pull({ draft: true }))],
        [MARK_READY, json({ data: {} })],
      ],
      {
        status: "failed",
        body,
        error: "GitHub did not confirm pull request #42 was marked ready.",
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test("a draft without a GraphQL node id sends no mutation", async () => {
    const id = await proposeReady("v0-ready-no-node");
    await approve(
      id,
      [
        [PULL_42, json(pull({ draft: true, node_id: undefined }))],
        [PULL_42, json(pull({ draft: true, node_id: undefined }))],
      ],
      {
        status: "failed",
        body,
        error: "GitHub pull request #42 has no GraphQL node id.",
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test("refuses an invalid number", async () => {
    await refused(
      githubReadyPullRequestTool,
      "v0-ready-refused",
      { number: -1 },
      [],
      "number must be a valid pull-request number.",
    );
  });
});

describe("V0 github_review_pull_request", () => {
  test("a COMMENT with a summary only", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "review",
      repo: "acme/app",
      pullNumber: 42,
      reviewEvent: "COMMENT",
      reviewSummary: "Looks fine.",
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubReviewPullRequestTool,
      "v0-review-comment",
      { number: 42, event: "COMMENT", summary: " Looks fine. " },
      [],
      {
        title: "Submit review (COMMENT)",
        summary: "acme/app#42 · 0 inline comment(s)",
        body,
        text: `Prepared a COMMENT review proposal for acme/app#42 (0 inline comment(s)) pending your approval. ${PENDING} [Submit review (COMMENT)](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          [
            "POST",
            "/repos/acme/app/pulls/42/reviews",
            "",
            { event: "COMMENT", body: "Looks fine." },
          ],
          json({
            html_url: "https://github.com/acme/app/pull/42#pullrequestreview-1",
          }),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "Submitted COMMENT review on #42",
        resultUrl: "https://github.com/acme/app/pull/42#pullrequestreview-1",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary: "Submitted COMMENT review on #42",
      resultUrl: "https://github.com/acme/app/pull/42#pullrequestreview-1",
    });
  });

  test("an APPROVE without a summary truncates the number and sends the verdict only", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "review",
      repo: "acme/app",
      pullNumber: 42,
      reviewEvent: "APPROVE",
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubReviewPullRequestTool,
      "v0-review-approve",
      { number: 42.9, event: "APPROVE", summary: "  " },
      [],
      {
        title: "Submit review (APPROVE)",
        summary: "acme/app#42 · 0 inline comment(s)",
        body,
        text: `Prepared a APPROVE review proposal for acme/app#42 (0 inline comment(s)) pending your approval. ${PENDING} [Submit review (APPROVE)](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          [
            "POST",
            "/repos/acme/app/pulls/42/reviews",
            "",
            { event: "APPROVE" },
          ],
          json({}),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "Submitted APPROVE review on #42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({ resultSummary: "Submitted APPROVE review on #42" });
  });

  test("REQUEST_CHANGES filters, truncates and fences inline comments", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "review",
      repo: "acme/app",
      pullNumber: 42,
      reviewEvent: "REQUEST_CHANGES",
      reviewSummary: "Two fixes.",
      inlineComments: [
        { path: "src/a.ts", line: 10, body: "Fix this" },
        {
          path: "src/b.ts",
          line: 3,
          side: "LEFT",
          body: "Old",
          suggestion: "const x = 1;",
        },
      ],
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubReviewPullRequestTool,
      "v0-review-changes",
      {
        number: 42,
        event: "REQUEST_CHANGES",
        summary: "Two fixes.",
        comments: [
          { path: " src/a.ts ", line: 10.7, body: "Fix this" },
          {
            path: "src/b.ts",
            line: 3,
            side: "LEFT",
            body: "Old",
            suggestion: "const x = 1;",
          },
          { path: "  ", line: 5, body: "dropped: no path" },
          { path: "src/c.ts", line: Number.NaN, body: "dropped: no line" },
        ],
      },
      [],
      {
        title: "Submit review (REQUEST_CHANGES)",
        summary: "acme/app#42 · 2 inline comment(s)",
        body,
        text: `Prepared a REQUEST_CHANGES review proposal for acme/app#42 (2 inline comment(s)) pending your approval. ${PENDING} [Submit review (REQUEST_CHANGES)](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          [
            "POST",
            "/repos/acme/app/pulls/42/reviews",
            "",
            {
              event: "REQUEST_CHANGES",
              body: "Two fixes.",
              comments: [
                {
                  path: "src/a.ts",
                  line: 10,
                  side: "RIGHT",
                  body: "Fix this",
                },
                {
                  path: "src/b.ts",
                  line: 3,
                  side: "LEFT",
                  body: "Old\n\n```suggestion\nconst x = 1;\n```",
                },
              ],
            },
          ],
          json({
            html_url: "https://github.com/acme/app/pull/42#pullrequestreview-2",
          }),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "Submitted REQUEST_CHANGES review on #42",
        resultUrl: "https://github.com/acme/app/pull/42#pullrequestreview-2",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary: "Submitted REQUEST_CHANGES review on #42",
      resultUrl: "https://github.com/acme/app/pull/42#pullrequestreview-2",
    });
  });

  test("a rejected review fails with GitHub's diagnostic", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "review",
      repo: "acme/app",
      pullNumber: 42,
      reviewEvent: "APPROVE",
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubReviewPullRequestTool,
      "v0-review-422",
      { number: 42, event: "APPROVE" },
      [],
      {
        title: "Submit review (APPROVE)",
        summary: "acme/app#42 · 0 inline comment(s)",
        body,
        text: `Prepared a APPROVE review proposal for acme/app#42 (0 inline comment(s)) pending your approval. ${PENDING} [Submit review (APPROVE)](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          [
            "POST",
            "/repos/acme/app/pulls/42/reviews",
            "",
            { event: "APPROVE" },
          ],
          json(
            {
              message: "Unprocessable Entity",
              errors: ["Can not approve your own pull request"],
            },
            422,
          ),
        ],
      ],
      {
        status: "failed",
        body,
        error:
          'GitHub API returned HTTP 422 for POST /repos/acme/app/pulls/42/reviews: {"message":"Unprocessable Entity","errors":["Can not approve your own pull request"]}',
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test("refuses an invalid number", async () => {
    await refused(
      githubReviewPullRequestTool,
      "v0-review-refused",
      { number: 0, event: "COMMENT" },
      [],
      "number must be a valid pull-request number.",
    );
  });
});

describe("V0 github_comment_pull_request", () => {
  test("a timeline comment posts on the issue and does not invalidate", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "comment",
      repo: "acme/app",
      pullNumber: 42,
      commentBody: "Thanks!",
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubCommentPullRequestTool,
      "v0-comment",
      { number: 42, body: " Thanks! " },
      [],
      {
        title: "Comment on pull request",
        summary: "acme/app#42",
        body,
        text: `Prepared a comment proposal for acme/app#42 pending your approval. ${PENDING} [Comment on pull request](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          [
            "POST",
            "/repos/acme/app/issues/42/comments",
            "",
            { body: "Thanks!" },
          ],
          json(
            {
              html_url: "https://github.com/acme/app/pull/42#issuecomment-7",
            },
            201,
          ),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "Commented on #42",
        resultUrl: "https://github.com/acme/app/pull/42#issuecomment-7",
        invalidations: [],
      },
    );
    executorReturned({
      resultSummary: "Commented on #42",
      resultUrl: "https://github.com/acme/app/pull/42#issuecomment-7",
    });
  });

  test("a reply targets the review comment's replies endpoint", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "comment",
      repo: "acme/app",
      pullNumber: 42,
      commentBody: "Done",
      replyToCommentId: 123,
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubCommentPullRequestTool,
      "v0-comment-reply",
      { number: 42, body: "Done", replyToCommentId: "123" },
      [],
      {
        title: "Reply to review comment",
        summary: "acme/app#42",
        body,
        text: `Prepared a comment proposal for acme/app#42 pending your approval. ${PENDING} [Reply to review comment](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          [
            "POST",
            "/repos/acme/app/pulls/42/comments/123/replies",
            "",
            { body: "Done" },
          ],
          json(
            { html_url: "https://github.com/acme/app/pull/42#discussion_r124" },
            201,
          ),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "Replied to review comment on #42",
        resultUrl: "https://github.com/acme/app/pull/42#discussion_r124",
        invalidations: [],
      },
    );
    executorReturned({
      resultSummary: "Replied to review comment on #42",
      resultUrl: "https://github.com/acme/app/pull/42#discussion_r124",
    });
  });

  test("a rejected reply fails with GitHub's diagnostic and still does not invalidate", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "comment",
      repo: "acme/app",
      pullNumber: 42,
      commentBody: "Done",
      replyToCommentId: 9,
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubCommentPullRequestTool,
      "v0-comment-reply-404",
      { number: 42, body: "Done", replyToCommentId: "9" },
      [],
      {
        title: "Reply to review comment",
        summary: "acme/app#42",
        body,
        text: `Prepared a comment proposal for acme/app#42 pending your approval. ${PENDING} [Reply to review comment](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          [
            "POST",
            "/repos/acme/app/pulls/42/comments/9/replies",
            "",
            { body: "Done" },
          ],
          json({ message: "Not Found" }, 404),
        ],
      ],
      {
        status: "failed",
        body,
        error:
          'GitHub API returned HTTP 404 for POST /repos/acme/app/pulls/42/comments/9/replies: {"message":"Not Found"}',
        invalidations: [],
      },
    );
  });

  test.each([
    [{ number: 42, body: "  " }, "body must be a non-empty comment."],
    [{ number: 0, body: "x" }, "number must be a valid pull-request number."],
    ...["0123", "abc", "-1", "9007199254740993"].map((replyToCommentId) => [
      { number: 42, body: "x", replyToCommentId },
      "replyToCommentId must be a positive safe decimal-string comment id.",
    ]),
  ] as Array<[Record<string, unknown>, string]>)(
    "refuses %j",
    async (params, message) => {
      await refused(
        githubCommentPullRequestTool,
        `v0-comment-refused-${JSON.stringify(params)}`,
        params,
        [],
        message,
      );
    },
  );
});

describe("V0 github_resolve_review_thread", () => {
  const thread = (over: Record<string, unknown> = {}) => ({
    data: {
      node: {
        __typename: "PullRequestReviewThread",
        id: "PRRT_one",
        isResolved: false,
        pullRequest: { number: 42, repository: { nameWithOwner: "acme/app" } },
        ...over,
      },
    },
  });
  const READ_THREAD: RecordedRequest = [
    "POST",
    "/graphql",
    "",
    { query: REVIEW_THREAD_OF_DOC, variables: { id: "PRRT_one" } },
  ];
  const RESOLVE: RecordedRequest = [
    "POST",
    "/graphql",
    "",
    { query: RESOLVE_DOC, variables: { threadId: "PRRT_one" } },
  ];
  const UNRESOLVE: RecordedRequest = [
    "POST",
    "/graphql",
    "",
    { query: UNRESOLVE_DOC, variables: { threadId: "PRRT_one" } },
  ];
  const resolveBody = {
    kind: "githubPullRequest",
    operation: "resolveThread",
    repo: "acme/app",
    pullNumber: 42,
    threadId: "PRRT_one",
    resolved: true,
  } satisfies GithubPullRequestApprovalBody;
  const proposeResolve = (sessionId: string) =>
    propose(
      githubResolveReviewThreadTool,
      sessionId,
      { number: 42, threadId: " PRRT_one ", resolved: true },
      [],
      {
        title: "Resolve review thread",
        summary: "acme/app#42",
        body: resolveBody,
        text: `Prepared a proposal to resolve a review thread on acme/app#42. ${PENDING} [Resolve review thread](pa://approval/<card-id>).`,
      },
    );

  test("resolve reads the thread, then resolves it", async () => {
    const id = await proposeResolve("v0-resolve");
    await approve(
      id,
      [
        [READ_THREAD, json(thread())],
        [
          RESOLVE,
          json({
            data: {
              resolveReviewThread: {
                thread: { id: "PRRT_one", isResolved: true },
              },
            },
          }),
        ],
      ],
      {
        status: "executed",
        body: resolveBody,
        resultSummary: "Resolved review thread on #42",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary: "Resolved review thread on #42",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("reopen reads the thread, then unresolves it", async () => {
    const body = {
      ...resolveBody,
      resolved: false,
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubResolveReviewThreadTool,
      "v0-reopen",
      { number: 42, threadId: "PRRT_one", resolved: false },
      [],
      {
        title: "Reopen review thread",
        summary: "acme/app#42",
        body,
        text: `Prepared a proposal to reopen a review thread on acme/app#42. ${PENDING} [Reopen review thread](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [READ_THREAD, json(thread({ isResolved: true }))],
        [
          UNRESOLVE,
          json({
            data: {
              unresolveReviewThread: {
                thread: { id: "PRRT_one", isResolved: false },
              },
            },
          }),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "Reopened review thread on #42",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary: "Reopened review thread on #42",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("a thread already in the requested state sends no mutation", async () => {
    const id = await proposeResolve("v0-resolve-already");
    await approve(id, [[READ_THREAD, json(thread({ isResolved: true }))]], {
      status: "executed",
      body: resolveBody,
      resultSummary: "Resolved review thread on #42",
      resultUrl: "https://github.com/acme/app/pull/42",
      invalidations: [["acme", "app", 42]],
    });
    executorReturned({
      resultSummary: "Resolved review thread on #42",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test.each([
    [
      "another pull request",
      { pullRequest: { number: 7, repository: { nameWithOwner: "acme/app" } } },
    ],
    [
      "another repository",
      {
        pullRequest: { number: 42, repository: { nameWithOwner: "other/app" } },
      },
    ],
    ["another node type", { __typename: "IssueComment" }],
    ["another id", { id: "PRRT_two" }],
  ])("a thread of %s is refused without a mutation", async (_name, over) => {
    const id = await proposeResolve(`v0-resolve-foreign-${_name}`);
    await approve(id, [[READ_THREAD, json(thread(over))]], {
      status: "failed",
      body: resolveBody,
      error:
        "Review thread does not belong to pull request acme/app#42, or is unavailable.",
      invalidations: [["acme", "app", 42]],
    });
  });

  test("an unconfirmed mutation fails with its own text", async () => {
    const id = await proposeResolve("v0-resolve-unconfirmed");
    await approve(
      id,
      [
        [READ_THREAD, json(thread())],
        [
          RESOLVE,
          json({
            data: {
              resolveReviewThread: {
                thread: { id: "PRRT_one", isResolved: false },
              },
            },
          }),
        ],
      ],
      {
        status: "failed",
        body: resolveBody,
        error:
          "GitHub did not confirm the requested review-thread state; read the thread again before retrying.",
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test("a GraphQL rejection of the mutation keeps the client's diagnostic", async () => {
    const id = await proposeResolve("v0-resolve-graphql-error");
    await approve(
      id,
      [
        [READ_THREAD, json(thread())],
        [
          RESOLVE,
          json({
            errors: [{ message: "Resource not accessible by integration" }],
          }),
        ],
      ],
      {
        status: "failed",
        body: resolveBody,
        error:
          "GitHub GraphQL query failed: Resource not accessible by integration",
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test.each([
    [
      { number: 42, threadId: "  ", resolved: true },
      "threadId must be a non-empty review-thread id.",
    ],
    [
      { number: 1.5, threadId: "PRRT_one", resolved: true },
      "number must be a valid pull-request number.",
    ],
    [
      { number: 42, threadId: "PRRT_one", resolved: "yes" },
      "resolved must be a boolean.",
    ],
  ])("refuses %j", async (params, message) => {
    await refused(
      githubResolveReviewThreadTool,
      `v0-resolve-refused-${JSON.stringify(params)}`,
      params,
      [],
      message,
    );
  });
});

describe("V0 github_assign_pull_request", () => {
  const REVIEWERS = "/repos/acme/app/pulls/42/requested_reviewers";
  const ASSIGNEES = "/repos/acme/app/issues/42/assignees";

  test("'@me' resolves at proposal time; every list runs in the fixed order", async () => {
    vi.mocked(githubWriteConfigFor).mockReturnValue({
      ...config,
      token: "ghp_v0_assign_self",
    });
    const body = {
      kind: "githubPullRequest",
      operation: "assign",
      repo: "acme/app",
      pullNumber: 42,
      addReviewers: ["octo", "alice"],
      removeReviewers: ["old"],
      addAssignees: ["alice"],
      removeAssignees: ["bob"],
      addReviewerTeams: ["platform"],
      removeReviewerTeams: ["legacy"],
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubAssignPullRequestTool,
      "v0-assign",
      {
        number: 42,
        addReviewers: ["@octo", "octo", "@me"],
        removeReviewers: ["old"],
        addReviewerTeams: ["@acme/platform", "platform"],
        removeReviewerTeams: ["acme/legacy"],
        addAssignees: ["@me"],
        removeAssignees: ["@bob", " bob "],
      },
      [[["GET", "/user", "", undefined], json({ login: "alice" })]],
      {
        title: "Change pull-request reviewers/assignees",
        summary:
          "acme/app#42 · request review: octo, alice, team:platform · cancel review request: old, team:legacy · assign: alice · unassign: bob",
        body,
        text: `Prepared a reviewer/assignee change for acme/app#42 (request review: octo, alice, team:platform; cancel review request: old, team:legacy; assign: alice; unassign: bob) pending your approval. ${PENDING} [Change pull-request reviewers/assignees](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          [
            "POST",
            REVIEWERS,
            "",
            { reviewers: ["octo", "alice"], team_reviewers: ["platform"] },
          ],
          json({ html_url: "https://github.com/acme/app/pull/42" }, 201),
        ],
        [
          [
            "DELETE",
            REVIEWERS,
            "",
            { reviewers: ["old"], team_reviewers: ["legacy"] },
          ],
          json({}),
        ],
        [
          ["POST", ASSIGNEES, "", { assignees: ["alice"] }],
          json({ html_url: "https://github.com/acme/app/issues/42" }, 201),
        ],
        [["DELETE", ASSIGNEES, "", { assignees: ["bob"] }], json({})],
      ],
      {
        status: "executed",
        body,
        resultSummary:
          "#42 — request review: octo, alice, team:platform; cancel review request: old, team:legacy; assign: alice; unassign: bob",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary:
        "#42 — request review: octo, alice, team:platform; cancel review request: old, team:legacy; assign: alice; unassign: bob",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("only the lists with work run; the URL comes from the first answer that has one", async () => {
    const body = {
      kind: "githubPullRequest",
      operation: "assign",
      repo: "acme/app",
      pullNumber: 42,
      addAssignees: ["me"],
    } satisfies GithubPullRequestApprovalBody;
    const id = await propose(
      githubAssignPullRequestTool,
      "v0-assign-one",
      { number: 42, addAssignees: ["me"], removeReviewers: [] },
      [],
      {
        title: "Change pull-request reviewers/assignees",
        summary: "acme/app#42 · assign: me",
        body,
        text: `Prepared a reviewer/assignee change for acme/app#42 (assign: me) pending your approval. ${PENDING} [Change pull-request reviewers/assignees](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [
          ["POST", ASSIGNEES, "", { assignees: ["me"] }],
          json({ html_url: "https://github.com/acme/app/issues/42" }, 201),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "#42 — assign: me",
        resultUrl: "https://github.com/acme/app/issues/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary: "#42 — assign: me",
      resultUrl: "https://github.com/acme/app/issues/42",
    });
  });

  const partialBody = {
    kind: "githubPullRequest",
    operation: "assign",
    repo: "acme/app",
    pullNumber: 42,
    addReviewers: ["octo"],
    addAssignees: ["carol"],
    removeAssignees: ["bob"],
  } satisfies GithubPullRequestApprovalBody;
  const proposePartial = (sessionId: string) =>
    propose(
      githubAssignPullRequestTool,
      sessionId,
      {
        number: 42,
        addReviewers: ["octo"],
        addAssignees: ["carol"],
        removeAssignees: ["bob"],
      },
      [],
      {
        title: "Change pull-request reviewers/assignees",
        summary:
          "acme/app#42 · request review: octo · assign: carol · unassign: bob",
        body: partialBody,
        text: `Prepared a reviewer/assignee change for acme/app#42 (request review: octo; assign: carol; unassign: bob) pending your approval. ${PENDING} [Change pull-request reviewers/assignees](pa://approval/<card-id>).`,
      },
    );
  const REQUEST_OCTO: RecordedRequest = [
    "POST",
    REVIEWERS,
    "",
    { reviewers: ["octo"] },
  ];
  const ASSIGN_CAROL: RecordedRequest = [
    "POST",
    ASSIGNEES,
    "",
    { assignees: ["carol"] },
  ];
  const UNASSIGN_BOB: RecordedRequest = [
    "DELETE",
    ASSIGNEES,
    "",
    { assignees: ["bob"] },
  ];

  test("a first step that fails names nothing as applied", async () => {
    const id = await proposePartial("v0-assign-fail-first");
    await approve(
      id,
      [
        [
          REQUEST_OCTO,
          json(
            { message: "Reviews may only be requested from collaborators." },
            422,
          ),
        ],
      ],
      {
        status: "failed",
        body: partialBody,
        error:
          'GitHub API returned HTTP 422 for POST /repos/acme/app/pulls/42/requested_reviewers: {"message":"Reviews may only be requested from collaborators."}',
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test("a failure after one step names it", async () => {
    const id = await proposePartial("v0-assign-fail-second");
    await approve(
      id,
      [
        [REQUEST_OCTO, json({}, 201)],
        [ASSIGN_CAROL, json({ message: "Validation Failed" }, 422)],
      ],
      {
        status: "failed",
        body: partialBody,
        error:
          'GitHub API returned HTTP 422 for POST /repos/acme/app/issues/42/assignees: {"message":"Validation Failed"} — already applied: request review: octo',
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test("a failure after two steps names both", async () => {
    const id = await proposePartial("v0-assign-fail-third");
    await approve(
      id,
      [
        [REQUEST_OCTO, json({}, 201)],
        [ASSIGN_CAROL, json({}, 201)],
        [UNASSIGN_BOB, json({ message: "Server Error" }, 500)],
      ],
      {
        status: "failed",
        body: partialBody,
        error:
          'GitHub API returned HTTP 500 for DELETE /repos/acme/app/issues/42/assignees: {"message":"Server Error"} — already applied: request review: octo; assign: carol',
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test("'@me' that the token cannot resolve is refused", async () => {
    vi.mocked(githubWriteConfigFor).mockReturnValue({
      ...config,
      token: "ghp_v0_assign_no_user",
    });
    await refused(
      githubAssignPullRequestTool,
      "v0-assign-no-user",
      { number: 42, addAssignees: ["@me"] },
      [
        [
          ["GET", "/user", "", undefined],
          json({ message: "Bad credentials" }, 401),
        ],
      ],
      "Could not resolve '@me': the configured GitHub token did not return an authenticated user.",
    );
  });

  test.each([
    [
      { number: 42, addReviewers: ["  ", "@"], removeAssignees: [] },
      "Name at least one reviewer, reviewer team, or assignee to add or remove.",
    ],
    [
      { number: 42 },
      "Name at least one reviewer, reviewer team, or assignee to add or remove.",
    ],
    [
      { number: 0, addReviewers: ["octo"] },
      "number must be a valid pull-request number.",
    ],
  ])("refuses %j", async (params, message) => {
    await refused(
      githubAssignPullRequestTool,
      `v0-assign-refused-${JSON.stringify(params)}`,
      params,
      [],
      message,
    );
  });
});

describe("V0 github_close_pull_request", () => {
  const COMMENTS = "/repos/acme/app/issues/42/comments";
  const CLOSE: RecordedRequest = [
    "PATCH",
    "/repos/acme/app/pulls/42",
    "",
    { state: "closed" },
  ];
  const HEADED_BY: RecordedRequest = [
    "GET",
    "/repos/acme/app/pulls",
    "?state=open&head=acme%3Afeature&per_page=10",
    undefined,
  ];
  const TARGETING: RecordedRequest = [
    "GET",
    "/repos/acme/app/pulls",
    "?state=open&base=feature&per_page=10",
    undefined,
  ];
  const DELETE_FEATURE: RecordedRequest = [
    "POST",
    "/graphql",
    "",
    {
      query: DELETE_REF_DOC,
      variables: {
        input: {
          repositoryId: "R_app",
          refUpdates: [
            {
              name: "refs/heads/feature",
              beforeOid: "abc",
              afterOid: "0000000000000000000000000000000000000000",
              force: true,
            },
          ],
        },
      },
    },
  ];
  const COMMENT_URL = "https://github.com/acme/app/pull/42#issuecomment-1";
  const closed = () => json(pull({ state: "closed" }));

  const plainBody = {
    kind: "githubPullRequest",
    operation: "close",
    repo: "acme/app",
    pullNumber: 42,
    head: "feature",
    base: "main",
    headSha: "abc",
  } satisfies GithubPullRequestApprovalBody;
  const commentBody = {
    ...plainBody,
    commentBody: "Superseded by #43.",
  } satisfies GithubPullRequestApprovalBody;
  const deletingBody = {
    ...plainBody,
    deleteBranch: true,
  } satisfies GithubPullRequestApprovalBody;
  const fullBody = {
    ...plainBody,
    commentBody: "Superseded by #43.",
    deleteBranch: true,
  } satisfies GithubPullRequestApprovalBody;

  const proposePlain = (sessionId: string, read = pull()) =>
    propose(
      githubClosePullRequestTool,
      sessionId,
      { number: 42 },
      [[PULL_42, json(read)]],
      {
        title: "Close pull request",
        summary: "acme/app#42: feature → main",
        body: plainBody,
        text: `Prepared closing acme/app#42 without merging pending your approval. ${PENDING} [Close pull request](pa://approval/<card-id>).`,
      },
    );
  const proposeComment = (sessionId: string) =>
    propose(
      githubClosePullRequestTool,
      sessionId,
      { number: 42, comment: " Superseded by #43. " },
      [[PULL_42, json(pull())]],
      {
        title: "Close pull request",
        summary: "acme/app#42: feature → main",
        body: commentBody,
        text: `Prepared closing acme/app#42 without merging pending your approval. ${PENDING} [Close pull request](pa://approval/<card-id>).`,
      },
    );
  const proposeDeleting = (sessionId: string, read = pull()) =>
    propose(
      githubClosePullRequestTool,
      sessionId,
      { number: 42, deleteBranch: true },
      [[PULL_42, json(read)]],
      {
        title: "Close pull request and delete branch",
        summary: "acme/app#42: feature → main",
        body: deletingBody,
        text: `Prepared closing acme/app#42 without merging pending your approval. ${PENDING} [Close pull request and delete branch](pa://approval/<card-id>).`,
      },
    );

  test("a plain close reads, closes and confirms", async () => {
    const id = await proposePlain("v0-close-plain");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [CLOSE, closed()],
        [PULL_42, closed()],
      ],
      {
        status: "executed",
        body: plainBody,
        resultSummary: "Closed #42 without merging.",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary: "Closed #42 without merging.",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("a comment is posted, the head proven again, then the pull request closed", async () => {
    const id = await proposeComment("v0-close-comment");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [
          ["POST", COMMENTS, "", { body: "Superseded by #43." }],
          json({ html_url: COMMENT_URL }, 201),
        ],
        [PULL_42, json(pull())],
        [CLOSE, closed()],
        [PULL_42, closed()],
      ],
      {
        status: "executed",
        body: commentBody,
        resultSummary: "Closed #42 without merging. Posted the comment.",
        resultUrl: COMMENT_URL,
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary: "Closed #42 without merging. Posted the comment.",
      resultUrl: "https://github.com/acme/app/pull/42#issuecomment-1",
    });
  });

  test("comment, close and a confirmed branch deletion", async () => {
    const id = await propose(
      githubClosePullRequestTool,
      "v0-close-full",
      { number: 42, comment: "Superseded by #43.", deleteBranch: true },
      [[PULL_42, json(pull())]],
      {
        title: "Close pull request and delete branch",
        summary: "acme/app#42: feature → main",
        body: fullBody,
        text: `Prepared closing acme/app#42 without merging pending your approval. ${PENDING} [Close pull request and delete branch](pa://approval/<card-id>).`,
      },
    );
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [
          ["POST", COMMENTS, "", { body: "Superseded by #43." }],
          json({ html_url: COMMENT_URL }, 201),
        ],
        [PULL_42, json(pull())],
        [CLOSE, closed()],
        [PULL_42, closed()],
        [HEADED_BY, json([pull({ state: "open" })])],
        [TARGETING, json([])],
        [
          DELETE_FEATURE,
          json({ data: { updateRefs: { clientMutationId: null } } }),
        ],
      ],
      {
        status: "executed",
        body: fullBody,
        resultSummary:
          "Closed #42 without merging. Posted the comment. Deleted feature.",
        resultUrl: COMMENT_URL,
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary:
        "Closed #42 without merging. Posted the comment. Deleted feature.",
      resultUrl: "https://github.com/acme/app/pull/42#issuecomment-1",
    });
  });

  test("an unconfirmed close keeps the branch without reading dependents", async () => {
    const id = await proposeDeleting("v0-close-kept-unconfirmed");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [CLOSE, json(pull())],
        [PULL_42, json(pull())],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          "Warning: sent the close for #42, but the close was sent but the pull request still reports state open. Warning: kept feature (closure was not confirmed).",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary:
        "Warning: sent the close for #42, but the close was sent but the pull request still reports state open. Warning: kept feature (closure was not confirmed).",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("a fork's head branch is kept", async () => {
    const fork = pull({
      head: {
        ref: "feature",
        sha: "abc",
        repo: { full_name: "someone/app", node_id: "R_fork" },
      },
    });
    const id = await proposeDeleting("v0-close-kept-fork", fork);
    await approve(
      id,
      [
        [PULL_42, json(fork)],
        [CLOSE, json({ ...fork, state: "closed" })],
        [PULL_42, json({ ...fork, state: "closed" })],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          "Closed #42 without merging. Warning: kept feature (the head branch is not one of this repository's own branches (a fork, or unreported)).",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary:
        "Closed #42 without merging. Warning: kept feature (the head branch is not one of this repository's own branches (a fork, or unreported)).",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("an unreported head repository is kept", async () => {
    const unreported = pull({
      head: { ref: "feature", sha: "abc", repo: null },
    });
    const id = await proposeDeleting("v0-close-kept-unreported", unreported);
    await approve(
      id,
      [
        [PULL_42, json(unreported)],
        [CLOSE, json({ ...unreported, state: "closed" })],
        [PULL_42, json({ ...unreported, state: "closed" })],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          "Closed #42 without merging. Warning: kept feature (the head branch is not one of this repository's own branches (a fork, or unreported)).",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary:
        "Closed #42 without merging. Warning: kept feature (the head branch is not one of this repository's own branches (a fork, or unreported)).",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("another open pull request headed by the branch keeps it", async () => {
    const id = await proposeDeleting("v0-close-kept-headed");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [CLOSE, closed()],
        [PULL_42, closed()],
        [
          HEADED_BY,
          json([
            pull(),
            pull({ number: 44 }),
            pull({
              number: 45,
              head: {
                ref: "feature",
                sha: "abc",
                repo: { full_name: "acme-fork/app" },
              },
            }),
          ]),
        ],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          "Closed #42 without merging. Warning: kept feature (#44 still uses it as head, and deleting it would close that pull request).",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary:
        "Closed #42 without merging. Warning: kept feature (#44 still uses it as head, and deleting it would close that pull request).",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("a failed head-sharing read keeps the branch", async () => {
    const id = await proposeDeleting("v0-close-kept-headed-unread");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [CLOSE, closed()],
        [PULL_42, closed()],
        [HEADED_BY, json({ message: "Server Error" }, 500)],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          'Closed #42 without merging. Warning: kept feature (whether another open pull request uses it as head could not be checked (GitHub API returned HTTP 500 for GET /repos/acme/app/pulls: {"message":"Server Error"})).',
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary:
        'Closed #42 without merging. Warning: kept feature (whether another open pull request uses it as head could not be checked (GitHub API returned HTTP 500 for GET /repos/acme/app/pulls: {"message":"Server Error"})).',
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("open pull requests targeting the branch keep it", async () => {
    const id = await proposeDeleting("v0-close-kept-targeted");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [CLOSE, closed()],
        [PULL_42, closed()],
        [HEADED_BY, json([])],
        [TARGETING, json([{ number: 45 }, { number: 46 }])],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          "Closed #42 without merging. Warning: kept feature (#45, #46 still target it as base, and deleting it could close them; delete it once nothing targets it).",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary:
        "Closed #42 without merging. Warning: kept feature (#45, #46 still target it as base, and deleting it could close them; delete it once nothing targets it).",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("a failed dependents read keeps the branch", async () => {
    const id = await proposeDeleting("v0-close-kept-dependents-unread");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [CLOSE, closed()],
        [PULL_42, closed()],
        [HEADED_BY, json([])],
        [TARGETING, json({ message: "not a list" })],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          "Closed #42 without merging. Warning: kept feature (whether another open pull request targets it could not be checked (The hosting provider answered open pull requests in a shape this app does not understand.)).",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary:
        "Closed #42 without merging. Warning: kept feature (whether another open pull request targets it could not be checked (The hosting provider answered open pull requests in a shape this app does not understand.)).",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("a moved tip rejected by updateRefs keeps the branch", async () => {
    const id = await proposeDeleting("v0-close-kept-moved");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [CLOSE, closed()],
        [PULL_42, closed()],
        [HEADED_BY, json([])],
        [TARGETING, json([])],
        [
          DELETE_FEATURE,
          json({
            errors: [{ message: "Expected refs/heads/feature to be at abc." }],
          }),
        ],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          "Closed #42 without merging. Warning: kept feature (GitHub GraphQL query failed: Expected refs/heads/feature to be at abc).",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary:
        "Closed #42 without merging. Warning: kept feature (GitHub GraphQL query failed: Expected refs/heads/feature to be at abc).",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("a head repository without a node id deletes nothing", async () => {
    const noId = pull({
      head: { ref: "feature", sha: "abc", repo: { full_name: "acme/app" } },
    });
    const id = await proposeDeleting("v0-close-kept-no-repository-id", noId);
    await approve(
      id,
      [
        [PULL_42, json(noId)],
        [CLOSE, json({ ...noId, state: "closed" })],
        [PULL_42, json({ ...noId, state: "closed" })],
        [HEADED_BY, json([])],
        [TARGETING, json([])],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          "Closed #42 without merging. Warning: kept feature (GitHub reported no repository id for the head branch, so none was deleted).",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary:
        "Closed #42 without merging. Warning: kept feature (GitHub reported no repository id for the head branch, so none was deleted).",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("a comment that cannot be posted closes nothing", async () => {
    const id = await proposeComment("v0-close-comment-failed");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [
          ["POST", COMMENTS, "", { body: "Superseded by #43." }],
          json({ message: "Forbidden" }, 403),
        ],
      ],
      {
        status: "failed",
        body: commentBody,
        error:
          'The closing comment on pull request #42 could not be posted (GitHub API returned HTTP 403 for POST /repos/acme/app/issues/42/comments: {"message":"Forbidden"}); nothing was closed.',
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test("a head that moved before the comment refuses with nothing sent", async () => {
    const id = await proposeComment("v0-close-moved-before");
    await approve(
      id,
      [
        [
          PULL_42,
          json(
            pull({
              head: {
                ref: "feature",
                sha: "def",
                repo: { full_name: "acme/app", node_id: "R_app" },
              },
            }),
          ),
        ],
      ],
      {
        status: "failed",
        body: commentBody,
        error:
          "Pull request #42 head moved from abc to def; nothing was closed.",
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test("a head that moved after the comment names the posted comment", async () => {
    const id = await proposeComment("v0-close-moved-after");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [
          ["POST", COMMENTS, "", { body: "Superseded by #43." }],
          json({ html_url: COMMENT_URL }, 201),
        ],
        [
          PULL_42,
          json(
            pull({
              head: {
                ref: "feature",
                sha: "def",
                repo: { full_name: "acme/app", node_id: "R_app" },
              },
            }),
          ),
        ],
      ],
      {
        status: "failed",
        body: commentBody,
        error:
          "Pull request #42 head moved from abc to def; nothing was closed. The closing comment was already posted (https://github.com/acme/app/pull/42#issuecomment-1).",
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test.each([
    [
      "closed",
      pull({ state: "closed" }),
      "Pull request #42 is closed; nothing was closed.",
    ],
    [
      "merged",
      pull({ state: "closed", merged: true }),
      "Pull request #42 is already merged.",
    ],
  ])(
    "a pull request %s by approval time is refused",
    async (name, read, error) => {
      const id = await proposePlain(`v0-close-already-${name}`);
      await approve(id, [[PULL_42, json(read)]], {
        status: "failed",
        body: plainBody,
        error,
        invalidations: [["acme", "app", 42]],
      });
    },
  );

  test("a failed close request the read shows closed is a confirmed close", async () => {
    const id = await proposePlain("v0-close-request-failed-closed");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [CLOSE, json({ message: "Bad Gateway" }, 502)],
        [PULL_42, closed()],
      ],
      {
        status: "executed",
        body: plainBody,
        resultSummary: "Closed #42 without merging.",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary: "Closed #42 without merging.",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("a failed close request the read shows open is refused", async () => {
    const id = await proposeComment("v0-close-request-failed-open");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [
          ["POST", COMMENTS, "", { body: "Superseded by #43." }],
          json({ html_url: COMMENT_URL }, 201),
        ],
        [PULL_42, json(pull())],
        [CLOSE, json({ message: "Validation Failed" }, 422)],
        [PULL_42, json(pull())],
      ],
      {
        status: "failed",
        body: commentBody,
        error:
          'GitHub API returned HTTP 422 for PATCH /repos/acme/app/pulls/42: {"message":"Validation Failed"} Pull request #42 is still open. The closing comment was already posted (https://github.com/acme/app/pull/42#issuecomment-1).',
        invalidations: [["acme", "app", 42]],
      },
    );
  });

  test("a close whose confirmation read fails is an unconfirmed partial", async () => {
    const id = await proposeDeleting("v0-close-confirm-unread");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [CLOSE, closed()],
        [PULL_42, json({ message: "Server Error" }, 500)],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          'Warning: sent the close for #42, but the close was sent but its state could not be confirmed (GitHub API returned HTTP 500 for GET /repos/acme/app/pulls/42: {"message":"Server Error"}). Warning: kept feature (closure was not confirmed).',
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary:
        'Warning: sent the close for #42, but the close was sent but its state could not be confirmed (GitHub API returned HTTP 500 for GET /repos/acme/app/pulls/42: {"message":"Server Error"}). Warning: kept feature (closure was not confirmed).',
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("a failed close request whose confirmation read also fails is unconfirmed", async () => {
    const id = await proposePlain("v0-close-request-and-confirm-failed");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [CLOSE, json({ message: "Bad Gateway" }, 502)],
        [PULL_42, json({ message: "Server Error" }, 500)],
      ],
      {
        status: "executed",
        body: plainBody,
        resultSummary:
          'Warning: sent the close for #42, but the close request failed (GitHub API returned HTTP 502 for PATCH /repos/acme/app/pulls/42: {"message":"Bad Gateway"}) and whether it landed could not be confirmed (GitHub API returned HTTP 500 for GET /repos/acme/app/pulls/42: {"message":"Server Error"}).',
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary:
        'Warning: sent the close for #42, but the close request failed (GitHub API returned HTTP 502 for PATCH /repos/acme/app/pulls/42: {"message":"Bad Gateway"}) and whether it landed could not be confirmed (GitHub API returned HTTP 500 for GET /repos/acme/app/pulls/42: {"message":"Server Error"}).',
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("a head that moved before closure was confirmed is unconfirmed", async () => {
    const id = await proposePlain("v0-close-moved-at-confirm");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [CLOSE, closed()],
        [
          PULL_42,
          json(
            pull({
              state: "closed",
              head: {
                ref: "feature",
                sha: "def",
                repo: { full_name: "acme/app", node_id: "R_app" },
              },
            }),
          ),
        ],
      ],
      {
        status: "executed",
        body: plainBody,
        resultSummary:
          "Warning: sent the close for #42, but the close was sent, but the pull request head moved from abc to def before closure could be confirmed.",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary:
        "Warning: sent the close for #42, but the close was sent, but the pull request head moved from abc to def before closure could be confirmed.",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("a pull request merged during the close is reported, not closed", async () => {
    const id = await proposePlain("v0-close-merged-during");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [CLOSE, json(pull({ state: "closed", merged: true }))],
        [PULL_42, json(pull({ state: "closed", merged: true }))],
      ],
      {
        status: "executed",
        body: plainBody,
        resultSummary:
          "Warning: sent the close for #42, but the close was sent but its state could not be confirmed (Pull request #42 merged while it was being closed; it was not closed.).",
        resultUrl: "https://github.com/acme/app/pull/42",
        invalidations: [["acme", "app", 42]],
      },
    );
    executorReturned({
      resultSummary:
        "Warning: sent the close for #42, but the close was sent but its state could not be confirmed (Pull request #42 merged while it was being closed; it was not closed.).",
      resultUrl: "https://github.com/acme/app/pull/42",
    });
  });

  test("an approved close is refused while another mutation owns the pull request", async () => {
    const id = await proposePlain("v0-close-busy");
    await withHostedPullRequestMutation(
      {
        providerKind: "github",
        repoUrl: "https://github.com/acme/app",
        number: 42,
      },
      "a merge",
      () =>
        approve(id, [], {
          status: "failed",
          body: plainBody,
          error:
            "Pull request #42 is busy: a merge is running. Nothing was done — try again once it finishes.",
          invalidations: [["acme", "app", 42]],
        }),
    );
  });

  test.each([
    [
      "an invalid number",
      { number: 0 },
      [],
      "number must be a valid pull-request number.",
    ],
    [
      "an empty comment",
      { number: 42, comment: "  " },
      [],
      "comment must not be empty; omit it to close silently.",
    ],
    [
      "a comment over the limit",
      { number: 42, comment: "x".repeat(65_537) },
      [],
      "comment exceeds 65536 characters.",
    ],
    [
      "a closed pull request",
      { number: 42 },
      [[PULL_42, json(pull({ state: "closed" }))]],
      "Pull request #42 is already closed; there is nothing to close.",
    ],
    [
      "a merged pull request",
      { number: 42 },
      [[PULL_42, json(pull({ state: "closed", merged: true }))]],
      "Pull request #42 is already merged; there is nothing to close.",
    ],
    [
      "a pull request without a head commit",
      { number: 42 },
      [[PULL_42, json(pull({ head: { ref: "feature" } }))]],
      "Pull request #42 reports no head commit, so a close could not be bound to one.",
    ],
    [
      "an unreadable pull request",
      { number: 42 },
      [[PULL_42, json({ message: "Not Found" }, 404)]],
      'GitHub API returned HTTP 404 for GET /repos/acme/app/pulls/42: {"message":"Not Found"}',
    ],
  ] as Array<[string, Record<string, unknown>, Exchange[], string]>)(
    "refuses %s",
    async (name, params, reads, message) => {
      await refused(
        githubClosePullRequestTool,
        `v0-close-refused-${name}`,
        params,
        reads,
        message,
      );
    },
  );
});
