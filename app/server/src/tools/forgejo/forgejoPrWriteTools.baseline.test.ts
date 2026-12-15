/**
 * V0 frozen baseline (Task-1630, W-PARITY) for the Forgejo paths that share
 * the code the GitHub pull-request writes extract: `forgejo_edit_pull_request`
 * (`tools/pullRequestEdit.ts`) and `forgejo_close_pull_request`
 * (`tools/pullRequestClose.ts` and the close sequence in `gitHosting.ts`),
 * captured from the unmodified tools at aec5b0b70cd6.
 *
 * Every scenario pins, as literals, the complete request sequence, the
 * proposal text, the staged card, the executor's result or failure text and
 * the inventory invalidation calls. A failure means Forgejo's behavior changed;
 * the code is what gets fixed, never a literal.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ForgejoApiConfig } from "../../forgejoClient.ts";
import type { ForgejoPullRequestApprovalBody } from "@assistant/shared";

vi.mock("../../forgejoSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../forgejoSettings.ts")>()),
  getForgejoToolConfig: vi.fn(),
  getForgejoDefaultOwner: vi.fn(() => ""),
  getForgejoBaseUrl: vi.fn(() => ""),
}));

vi.mock("../../pullRequestInventorySync.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../pullRequestInventorySync.ts")>()),
  invalidateForgejoPullRequestWrite: vi.fn(),
}));

const { getForgejoToolConfig, getForgejoDefaultOwner, getForgejoBaseUrl } =
  await import("../../forgejoSettings.ts");
const { invalidateForgejoPullRequestWrite } =
  await import("../../pullRequestInventorySync.ts");
// Importing the tools module also registers the "forgejoPullRequest" executor.
const { forgejoEditPullRequestTool, forgejoClosePullRequestTool } =
  await import("./forgejoPrWriteTools.ts");
const { resolveApproval, approvalsForSession, setApprovalBroadcastForTests } =
  await import("../../pendingApprovals.ts");
const { withHostedPullRequestMutation } =
  await import("../../pullRequestMerge.ts");

const config: ForgejoApiConfig = {
  baseUrl: "https://git.example.com",
  token: "fj_v0_baseline",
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
function mockForgejo(...exchanges: Exchange[]): RecordedRequest[] {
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
const empty = (status: number) => () => new Response(null, { status });

/** Deep equality plus key order: both reach the wire and the stored card. */
function same(actual: unknown, expected: unknown) {
  expect(actual).toStrictEqual(expected);
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
}

beforeEach(() => {
  vi.mocked(getForgejoToolConfig).mockReturnValue(config);
  vi.mocked(getForgejoDefaultOwner).mockReturnValue("");
  vi.mocked(getForgejoBaseUrl).mockReturnValue(config.baseUrl);
  setApprovalBroadcastForTests(() => {});
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  setApprovalBroadcastForTests(null);
  vi.clearAllMocks();
});

async function propose(
  tool: Tool,
  sessionId: string,
  params: Record<string, unknown>,
  reads: Exchange[],
  expected: {
    title: string;
    summary: string;
    body: ForgejoPullRequestApprovalBody;
    text: string;
  },
): Promise<string> {
  const calls = mockForgejo(...reads);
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
    kind: "forgejoPullRequest",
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
  expect(invalidateForgejoPullRequestWrite).not.toHaveBeenCalled();
  return id;
}

async function refused(
  tool: Tool,
  sessionId: string,
  params: Record<string, unknown>,
  reads: Exchange[],
  message: string,
) {
  const calls = mockForgejo(...reads);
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
    body: ForgejoPullRequestApprovalBody;
    resultSummary?: string;
    resultUrl?: string;
    error?: string;
    invalidations: unknown[][];
  },
) {
  const calls = mockForgejo(...exchanges);
  const { card } = await resolveApproval(id, "approved");
  same(
    calls,
    exchanges.map(([request]) => request),
  );
  same(
    {
      status: card.status,
      body: card.body,
      resultSummary: card.resultSummary,
      resultUrl: card.resultUrl,
      error: card.error,
    },
    {
      status: expected.status,
      body: expected.body,
      resultSummary: expected.resultSummary,
      resultUrl: expected.resultUrl,
      error: expected.error,
    },
  );
  same(
    vi.mocked(invalidateForgejoPullRequestWrite).mock.calls,
    expected.invalidations,
  );
}

const PENDING =
  "Do not claim it succeeded until the approved result appears. When you ask the user to decide, link the card:";
const INVALIDATED_42 = [["https://git.example.com", "acme", "app", 42]];

/** The pull request the fixtures read: open #42, feature → main at `abc`. */
const pull = (over: Record<string, unknown> = {}) => ({
  number: 42,
  title: "Add widget",
  state: "open",
  merged: false,
  html_url: "https://git.example.com/acme/app/pulls/42",
  head: { ref: "feature", sha: "abc", repo: { full_name: "acme/app" } },
  base: { ref: "main" },
  ...over,
});
const PULL_42: RecordedRequest = [
  "GET",
  "/api/v1/repos/acme/app/pulls/42",
  "",
  undefined,
];

describe("V0 forgejo_edit_pull_request", () => {
  test("a description edit snapshots the current one and PATCHes only the body", async () => {
    const body = {
      kind: "forgejoPullRequest",
      operation: "edit",
      repo: "acme/app",
      pullNumber: 42,
      prBody: "New text",
      previousPrBody: "Old text",
    } satisfies ForgejoPullRequestApprovalBody;
    const id = await propose(
      forgejoEditPullRequestTool,
      "v0-fj-edit-body",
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
          [
            "PATCH",
            "/api/v1/repos/acme/app/pulls/42",
            "",
            { body: "New text" },
          ],
          json({
            html_url: "https://git.example.com/acme/app/pulls/42#edited",
          }),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "Updated description on #42",
        resultUrl: "https://git.example.com/acme/app/pulls/42#edited",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("a failing snapshot leaves previousPrBody out", async () => {
    const body = {
      kind: "forgejoPullRequest",
      operation: "edit",
      repo: "acme/app",
      pullNumber: 42,
      prBody: "",
    } satisfies ForgejoPullRequestApprovalBody;
    const id = await propose(
      forgejoEditPullRequestTool,
      "v0-fj-edit-snapshot-failed",
      { number: 42, body: "" },
      [[PULL_42, json({ message: "boom" }, 500)]],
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
          ["PATCH", "/api/v1/repos/acme/app/pulls/42", "", { body: "" }],
          json({}),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "Updated description on #42",
        resultUrl: "https://git.example.com/acme/app/pulls/42",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("a base-only edit reads nothing and retargets", async () => {
    const body = {
      kind: "forgejoPullRequest",
      operation: "edit",
      repo: "acme/app",
      pullNumber: 42,
      base: "release",
    } satisfies ForgejoPullRequestApprovalBody;
    const id = await propose(
      forgejoEditPullRequestTool,
      "v0-fj-edit-base",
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
          ["PATCH", "/api/v1/repos/acme/app/pulls/42", "", { base: "release" }],
          json(pull({ base: { ref: "release" } })),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "Retargeted #42 onto release",
        resultUrl: "https://git.example.com/acme/app/pulls/42",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("base and body retarget first, then PATCH the body", async () => {
    const body = {
      kind: "forgejoPullRequest",
      operation: "edit",
      repo: "acme/app",
      pullNumber: 42,
      prBody: "B",
      base: "release",
      previousPrBody: "A",
    } satisfies ForgejoPullRequestApprovalBody;
    const id = await propose(
      forgejoEditPullRequestTool,
      "v0-fj-edit-both",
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
          ["PATCH", "/api/v1/repos/acme/app/pulls/42", "", { base: "release" }],
          json(pull({ base: { ref: "release" } })),
        ],
        [
          ["PATCH", "/api/v1/repos/acme/app/pulls/42", "", { body: "B" }],
          json({ html_url: "https://git.example.com/acme/app/pulls/42" }),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary:
          "Retargeted #42 onto release; Updated description on #42",
        resultUrl: "https://git.example.com/acme/app/pulls/42",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("a body rejected after the retarget names the retarget that landed", async () => {
    const body = {
      kind: "forgejoPullRequest",
      operation: "edit",
      repo: "acme/app",
      pullNumber: 42,
      prBody: "B",
      base: "release",
      previousPrBody: "A",
    } satisfies ForgejoPullRequestApprovalBody;
    const id = await propose(
      forgejoEditPullRequestTool,
      "v0-fj-edit-partial",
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
          ["PATCH", "/api/v1/repos/acme/app/pulls/42", "", { base: "release" }],
          json(pull({ base: { ref: "release" } })),
        ],
        [
          ["PATCH", "/api/v1/repos/acme/app/pulls/42", "", { body: "B" }],
          json({ message: "Validation Failed" }, 422),
        ],
      ],
      {
        status: "failed",
        body,
        error:
          "Forgejo API returned HTTP 422 for PATCH /api/v1/repos/acme/app/pulls/42: Validation Failed — already applied: Retargeted #42 onto release",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("an approved retarget is refused while another mutation owns the pull request", async () => {
    const body = {
      kind: "forgejoPullRequest",
      operation: "edit",
      repo: "acme/app",
      pullNumber: 42,
      base: "release",
    } satisfies ForgejoPullRequestApprovalBody;
    const id = await propose(
      forgejoEditPullRequestTool,
      "v0-fj-edit-busy",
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
        providerKind: "forgejo",
        repoUrl: "https://git.example.com/acme/app",
        number: 42,
      },
      "a merge",
      () =>
        approve(id, [], {
          status: "failed",
          body,
          error:
            "Pull request #42 is busy: a merge is running. Nothing was done — try again once it finishes.",
          invalidations: INVALIDATED_42,
        }),
    );
  });

  test.each([
    [
      "an invalid number",
      { number: 0, body: "x" },
      "number must be a valid pull-request number.",
    ],
    [
      "an empty base",
      { number: 42, base: "  " },
      "base must name a branch; omit it to keep the base.",
    ],
    ["no change", { number: 42 }, "Provide a body, a base, or both."],
  ] as Array<[string, Record<string, unknown>, string]>)(
    "refuses %s",
    async (name, params, message) => {
      await refused(
        forgejoEditPullRequestTool,
        `v0-fj-edit-refused-${name}`,
        params,
        [],
        message,
      );
    },
  );
});

describe("V0 forgejo_close_pull_request", () => {
  const COMMENTS = "/api/v1/repos/acme/app/issues/42/comments";
  const CLOSE: RecordedRequest = [
    "PATCH",
    "/api/v1/repos/acme/app/pulls/42",
    "",
    { state: "closed" },
  ];
  const OPEN_PULLS: RecordedRequest = [
    "GET",
    "/api/v1/repos/acme/app/pulls",
    "?state=open&limit=50&page=1",
    undefined,
  ];
  const BRANCH: RecordedRequest = [
    "GET",
    "/api/v1/repos/acme/app/branches/feature",
    "",
    undefined,
  ];
  const DELETE_BRANCH: RecordedRequest = [
    "DELETE",
    "/api/v1/repos/acme/app/branches/feature",
    "",
    undefined,
  ];
  const COMMENT_URL =
    "https://git.example.com/acme/app/pulls/42#issuecomment-1";
  const closed = () => json(pull({ state: "closed" }));

  const plainBody = {
    kind: "forgejoPullRequest",
    operation: "close",
    repo: "acme/app",
    pullNumber: 42,
    head: "feature",
    base: "main",
    headSha: "abc",
  } satisfies ForgejoPullRequestApprovalBody;
  const commentBody = {
    ...plainBody,
    commentBody: "Not needed.",
  } satisfies ForgejoPullRequestApprovalBody;
  const deletingBody = {
    ...plainBody,
    deleteBranch: true,
  } satisfies ForgejoPullRequestApprovalBody;

  const proposePlain = (sessionId: string) =>
    propose(
      forgejoClosePullRequestTool,
      sessionId,
      { number: 42 },
      [[PULL_42, json(pull())]],
      {
        title: "Close pull request",
        summary: "acme/app#42: feature → main",
        body: plainBody,
        text: `Prepared closing acme/app#42 without merging pending your approval. ${PENDING} [Close pull request](pa://approval/<card-id>).`,
      },
    );
  const proposeComment = (sessionId: string) =>
    propose(
      forgejoClosePullRequestTool,
      sessionId,
      { number: 42, comment: " Not needed. " },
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
      forgejoClosePullRequestTool,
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
  /** Read, close and confirm, the prefix every deleting scenario shares. */
  const closedAt = (read = pull()): Exchange[] => [
    [PULL_42, json(read)],
    [CLOSE, json({ ...read, state: "closed" })],
    [PULL_42, json({ ...read, state: "closed" })],
  ];

  test("a plain close reads, closes and confirms", async () => {
    const id = await proposePlain("v0-fj-close-plain");
    await approve(id, closedAt(), {
      status: "executed",
      body: plainBody,
      resultSummary: "Closed #42 without merging.",
      resultUrl: "https://git.example.com/acme/app/pulls/42",
      invalidations: INVALIDATED_42,
    });
  });

  test("a comment is posted, the head proven again, then the pull request closed", async () => {
    const id = await proposeComment("v0-fj-close-comment");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [
          ["POST", COMMENTS, "", { body: "Not needed." }],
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
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("a confirmed close deletes the unmoved branch and confirms it is gone", async () => {
    const id = await proposeDeleting("v0-fj-close-deleted");
    await approve(
      id,
      [
        ...closedAt(),
        [
          OPEN_PULLS,
          json([
            pull({
              number: 50,
              head: { ref: "other", sha: "x", repo: { full_name: "acme/app" } },
            }),
          ]),
        ],
        [OPEN_PULLS, json([])],
        [BRANCH, json({ name: "feature", commit: { id: "abc" } })],
        [DELETE_BRANCH, empty(204)],
        [BRANCH, json({ message: "branch does not exist" }, 404)],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary: "Closed #42 without merging. Deleted feature.",
        resultUrl: "https://git.example.com/acme/app/pulls/42",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("an unconfirmed close keeps the branch without reading dependents", async () => {
    const id = await proposeDeleting("v0-fj-close-kept-unconfirmed");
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
        resultUrl: "https://git.example.com/acme/app/pulls/42",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("a fork's head branch is kept", async () => {
    const fork = pull({
      head: { ref: "feature", sha: "abc", repo: { full_name: "someone/app" } },
    });
    const id = await proposeDeleting("v0-fj-close-kept-fork", fork);
    await approve(id, closedAt(fork), {
      status: "executed",
      body: deletingBody,
      resultSummary:
        "Closed #42 without merging. Warning: kept feature (the head branch is not one of this repository's own branches (a fork, or unreported)).",
      resultUrl: "https://git.example.com/acme/app/pulls/42",
      invalidations: INVALIDATED_42,
    });
  });

  test("other open pull requests headed by the branch keep it", async () => {
    const id = await proposeDeleting("v0-fj-close-kept-headed");
    await approve(
      id,
      [
        ...closedAt(),
        [OPEN_PULLS, json([pull({ number: 44 }), pull({ number: 45 })])],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          "Closed #42 without merging. Warning: kept feature (#44, #45 still use it as head, and deleting it would close them).",
        resultUrl: "https://git.example.com/acme/app/pulls/42",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("an open pull request targeting the branch keeps it", async () => {
    const id = await proposeDeleting("v0-fj-close-kept-targeted");
    await approve(
      id,
      [
        ...closedAt(),
        [OPEN_PULLS, json([])],
        [
          OPEN_PULLS,
          json([
            pull({
              number: 46,
              head: { ref: "child", sha: "c", repo: { full_name: "acme/app" } },
              base: { ref: "feature" },
            }),
          ]),
        ],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          "Closed #42 without merging. Warning: kept feature (#46 still targets it as base, and deleting it could close that pull request; delete it once nothing targets it).",
        resultUrl: "https://git.example.com/acme/app/pulls/42",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("a failed dependents read keeps the branch", async () => {
    const id = await proposeDeleting("v0-fj-close-kept-dependents-unread");
    await approve(
      id,
      [
        ...closedAt(),
        [OPEN_PULLS, json([])],
        [OPEN_PULLS, json({ message: "boom" }, 500)],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          "Closed #42 without merging. Warning: kept feature (whether another open pull request targets it could not be checked (Forgejo API returned HTTP 500 for GET /api/v1/repos/acme/app/pulls: boom)).",
        resultUrl: "https://git.example.com/acme/app/pulls/42",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("a branch that moved past the closed head is kept", async () => {
    const id = await proposeDeleting("v0-fj-close-kept-moved");
    await approve(
      id,
      [
        ...closedAt(),
        [OPEN_PULLS, json([])],
        [OPEN_PULLS, json([])],
        [BRANCH, json({ name: "feature", commit: { id: "def" } })],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          "Closed #42 without merging. Warning: kept feature (it moved to def after the closed head abc).",
        resultUrl: "https://git.example.com/acme/app/pulls/42",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("an unreadable branch tip deletes nothing", async () => {
    const id = await proposeDeleting("v0-fj-close-kept-tip-unread");
    await approve(
      id,
      [
        ...closedAt(),
        [OPEN_PULLS, json([])],
        [OPEN_PULLS, json([])],
        [BRANCH, json({ message: "boom" }, 500)],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          "Closed #42 without merging. Warning: kept feature (the branch tip could not be read (Forgejo API returned HTTP 500 for GET /api/v1/repos/acme/app/branches/feature: boom)).",
        resultUrl: "https://git.example.com/acme/app/pulls/42",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("a branch that survives the deletion is not reported as deleted", async () => {
    const id = await proposeDeleting("v0-fj-close-kept-protected");
    await approve(
      id,
      [
        ...closedAt(),
        [OPEN_PULLS, json([])],
        [OPEN_PULLS, json([])],
        [BRANCH, json({ name: "feature", commit: { id: "abc" } })],
        [DELETE_BRANCH, json({ message: "branch is protected" }, 403)],
        [BRANCH, json({ name: "feature", commit: { id: "abc" } })],
      ],
      {
        status: "executed",
        body: deletingBody,
        resultSummary:
          "Closed #42 without merging. Warning: kept feature (the branch still exists on the remote (it may be protected)).",
        resultUrl: "https://git.example.com/acme/app/pulls/42",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("a comment that cannot be posted closes nothing", async () => {
    const id = await proposeComment("v0-fj-close-comment-failed");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [
          ["POST", COMMENTS, "", { body: "Not needed." }],
          json({ message: "Forbidden" }, 403),
        ],
      ],
      {
        status: "failed",
        body: commentBody,
        error:
          "The closing comment on pull request #42 could not be posted (Forgejo API returned HTTP 403 for POST /api/v1/repos/acme/app/issues/42/comments: Forbidden); nothing was closed.",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("a head that moved after the comment names the posted comment", async () => {
    const id = await proposeComment("v0-fj-close-moved-after");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [
          ["POST", COMMENTS, "", { body: "Not needed." }],
          json({ html_url: COMMENT_URL }, 201),
        ],
        [
          PULL_42,
          json(
            pull({
              head: {
                ref: "feature",
                sha: "def",
                repo: { full_name: "acme/app" },
              },
            }),
          ),
        ],
      ],
      {
        status: "failed",
        body: commentBody,
        error:
          "Pull request #42 head moved from abc to def; nothing was closed. The closing comment was already posted (https://git.example.com/acme/app/pulls/42#issuecomment-1).",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("a failed close request the read shows open is refused", async () => {
    const id = await proposePlain("v0-fj-close-request-failed-open");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [CLOSE, json({ message: "Validation Failed" }, 422)],
        [PULL_42, json(pull())],
      ],
      {
        status: "failed",
        body: plainBody,
        error:
          "Forgejo API returned HTTP 422 for PATCH /api/v1/repos/acme/app/pulls/42: Validation Failed Pull request #42 is still open.",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("a close whose confirmation read fails is an unconfirmed partial", async () => {
    const id = await proposePlain("v0-fj-close-confirm-unread");
    await approve(
      id,
      [
        [PULL_42, json(pull())],
        [CLOSE, closed()],
        [PULL_42, json({ message: "boom" }, 500)],
      ],
      {
        status: "executed",
        body: plainBody,
        resultSummary:
          "Warning: sent the close for #42, but the close was sent but its state could not be confirmed (Forgejo API returned HTTP 500 for GET /api/v1/repos/acme/app/pulls/42: boom).",
        resultUrl: "https://git.example.com/acme/app/pulls/42",
        invalidations: INVALIDATED_42,
      },
    );
  });

  test("an approved close is refused while another mutation owns the pull request", async () => {
    const id = await proposePlain("v0-fj-close-busy");
    await withHostedPullRequestMutation(
      {
        providerKind: "forgejo",
        repoUrl: "https://git.example.com/acme/app",
        number: 42,
      },
      "a merge",
      () =>
        approve(id, [], {
          status: "failed",
          body: plainBody,
          error:
            "Pull request #42 is busy: a merge is running. Nothing was done — try again once it finishes.",
          invalidations: INVALIDATED_42,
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
      "a closed pull request",
      { number: 42 },
      [[PULL_42, json(pull({ state: "closed" }))]],
      "Pull request #42 is already closed; there is nothing to close.",
    ],
    [
      "a pull request without a head commit",
      { number: 42 },
      [[PULL_42, json(pull({ head: { ref: "feature" } }))]],
      "Pull request #42 reports no head commit, so a close could not be bound to one.",
    ],
  ] as Array<[string, Record<string, unknown>, Exchange[], string]>)(
    "refuses %s",
    async (name, params, reads, message) => {
      await refused(
        forgejoClosePullRequestTool,
        `v0-fj-close-refused-${name}`,
        params,
        reads,
        message,
      );
    },
  );
});
