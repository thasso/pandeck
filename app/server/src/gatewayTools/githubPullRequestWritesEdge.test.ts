/**
 * Task-1630 V3: the eight pull-request writes on `/mcp`, through the host's
 * MCP call path with every GitHub request scripted and recorded: flags and
 * schemas, malformed input refused before credentials, request sequences and
 * pinned answers, the close outcome's facts, the mapped failures, the route,
 * the prepare fence and the apply cutoff on a fake clock, and vetting.
 */
import { afterEach, expect, test, vi } from "vitest";
import {
  MARK_READY,
  RESOLVE_REVIEW_THREAD,
  REVIEW_THREAD_OF,
  UNRESOLVE_REVIEW_THREAD,
} from "../githubGraphqlDocuments.ts";
import { FAKE_GITHUB_USER, startGithubFake } from "../test/githubFake.ts";
import { githubPrWriteTools } from "../tools/github/githubPrWriteTools.ts";
import {
  GITHUB_NOT_FOUND_TEXT,
  GITHUB_PAT_REJECTED_TEXT,
  GITHUB_REJECTED_TEXT,
} from "./github.ts";
import { GITHUB_APPLY_FAILURE } from "./githubWriteFailure.ts";
import { createToolHost, type ToolCaller } from "./host.ts";
import { EDGE_TOOLS } from "./tools.ts";
import { STOP_TEXT } from "./writeCall.ts";

const CREATE = "github_create_pull_request";
const EDIT = "github_edit_pull_request";
const READY = "github_ready_pull_request";
const REVIEW = "github_review_pull_request";
const COMMENT = "github_comment_pull_request";
const RESOLVE = "github_resolve_review_thread";
const ASSIGN = "github_assign_pull_request";
const CLOSE = "github_close_pull_request";
const NAMES = [CREATE, EDIT, READY, REVIEW, COMMENT, RESOLVE, ASSIGN, CLOSE];

const bearerFixture = "test-bearer-".repeat(4);
const json = (data: unknown, status = 200) => Response.json(data, { status });
const repo = "acme/app";
const pr = { repo, number: 7 };
const sha = "a".repeat(40);
const moved = "b".repeat(40);
const pullUrl = "https://github.com/acme/app/pull/7";
const commentUrl = "https://github.com/acme/app/pull/7#issuecomment-1";
const tooLong =
  "Preparing the changes took too long; nothing was written to GitHub. Try again with a smaller change.";
const nothing = " Nothing was written to GitHub.";
const onMcp =
  " Writes immediately when called; no approval card on /mcp. Enabled per user on the gateway page. A cancelled request already sent to GitHub may still apply.";

type Request = readonly [method: string, path: string, body: unknown];
type Exchange = readonly [Request, () => Response | Promise<Response>];

function fixture(exchanges: Exchange[], caller: Partial<ToolCaller> = {}) {
  const calls: Request[] = [];
  const headers: Array<string | null> = [];
  const lines: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(input);
      expect(url.origin).toBe("https://api.github.com");
      const response = exchanges[calls.length]?.[1];
      calls.push([
        init?.method ?? "GET",
        `${url.pathname}${url.search}`,
        init?.body == null ? undefined : JSON.parse(String(init.body)),
      ]);
      headers.push(new Headers(init?.headers).get("authorization"));
      if (!response) throw new Error("unexpected fetch");
      return response();
    }),
  );
  const credential = vi.fn(async () => ({
    ok: true as const,
    credential: JSON.stringify({
      kind: "github-oauth",
      login: "dev",
      githubUserId: FAKE_GITHUB_USER.id,
      accessToken: bearerFixture,
    }),
  }));
  const host = createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) });
  return {
    calls,
    headers,
    lines,
    credential,
    call: (name: string, args: object) =>
      host.mcpCall(name, args, {
        clientId: "client-test",
        exposed: () => true,
        credential,
        ...caller,
      }),
    exact: () =>
      expect(calls).toStrictEqual(exchanges.map(([request]) => request)),
  };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function succeeded(
  name: string,
  input: object,
  exchanges: Exchange[],
  output: object,
) {
  const call = fixture(exchanges);
  expect(await call.call(name, input)).toStrictEqual({
    ok: true,
    text: JSON.stringify(output),
  });
  call.exact();
  expect(call.headers).toEqual(exchanges.map(() => `Bearer ${bearerFixture}`));
  expect(call.lines[0]).toBe(`github route ${name} client client-test user`);
  return call;
}

async function refused(
  name: string,
  input: object,
  exchanges: Exchange[],
  message: string,
  caller?: Partial<ToolCaller>,
) {
  const call = fixture(exchanges, caller);
  expect(await call.call(name, input)).toStrictEqual({
    ok: false,
    code: "tool_error",
    message,
  });
  call.exact();
  expect(message).not.toContain("GitHub API returned HTTP");
  expect(message).not.toContain("/repos/acme/app");
  expect(JSON.stringify(call.lines)).not.toContain(bearerFixture);
  return call;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** A response that moves the clock past the apply cutoff as it answers. */
const late =
  (response: () => Response): (() => Response) =>
  () => {
    vi.setSystemTime(38_001);
    return response();
  };

// --- requests -------------------------------------------------------------

const pullRead = ["GET", "/repos/acme/app/pulls/7", undefined] as const;
const pullAnswer = (overrides: object = {}) =>
  json({
    number: 7,
    state: "open",
    draft: false,
    merged: false,
    node_id: "PR_7",
    title: "Title",
    html_url: pullUrl,
    head: {
      ref: "topic",
      sha,
      repo: { full_name: "acme/app", node_id: "R_app" },
    },
    base: { ref: "main" },
    ...overrides,
  });
const openPull = (overrides: object = {}): Exchange => [
  pullRead,
  () => pullAnswer(overrides),
];
const closedPull = (overrides: object = {}): Exchange =>
  openPull({ state: "closed", ...overrides });
const closeWrite = [
  "PATCH",
  "/repos/acme/app/pulls/7",
  { state: "closed" },
] as const;
const commentWrite = (body: string): Request => [
  "POST",
  "/repos/acme/app/issues/7/comments",
  { body },
];
const headList = [
  "GET",
  "/repos/acme/app/pulls?state=open&head=acme%3Atopic&per_page=10",
  undefined,
] as const;
const baseList = [
  "GET",
  "/repos/acme/app/pulls?state=open&base=topic&per_page=10",
  undefined,
] as const;
const deleteWrite = (branch = "topic"): Request => [
  "POST",
  "/graphql",
  {
    query:
      "mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }",
    variables: {
      input: {
        repositoryId: "R_app",
        refUpdates: [
          {
            name: `refs/heads/${branch}`,
            beforeOid: sha,
            afterOid: "0".repeat(40),
            force: true,
          },
        ],
      },
    },
  },
];
const deleted = () =>
  json({ data: { updateRefs: { clientMutationId: null } } });
const markReady = [
  "POST",
  "/graphql",
  { query: MARK_READY, variables: { id: "PR_7" } },
] as const;
const markedReady = () =>
  json({
    data: { markPullRequestReadyForReview: { pullRequest: { title: "T" } } },
  });
const threadRead = [
  "POST",
  "/graphql",
  { query: REVIEW_THREAD_OF, variables: { id: "PRRT_1" } },
] as const;
const threadAnswer = (isResolved: boolean, overrides: object = {}) =>
  json({
    data: {
      node: {
        __typename: "PullRequestReviewThread",
        id: "PRRT_1",
        isResolved,
        pullRequest: { number: 7, repository: { nameWithOwner: "acme/app" } },
        ...overrides,
      },
    },
  });
const resolveWrite = (resolved: boolean): Request => [
  "POST",
  "/graphql",
  {
    query: resolved ? RESOLVE_REVIEW_THREAD : UNRESOLVE_REVIEW_THREAD,
    variables: { threadId: "PRRT_1" },
  },
];
const resolvedAnswer = (resolved: boolean) =>
  json({
    data: {
      [resolved ? "resolveReviewThread" : "unresolveReviewThread"]: {
        thread: { id: "PRRT_1", isResolved: resolved },
      },
    },
  });
const userRead = ["GET", "/user", undefined] as const;
const reviewers = (method: string, body: object): Request => [
  method,
  "/repos/acme/app/pulls/7/requested_reviewers",
  body,
];
const assignees = (method: string, names: string[]): Request => [
  method,
  "/repos/acme/app/issues/7/assignees",
  { assignees: names },
];
const retarget = (base: string): Request => [
  "PATCH",
  "/repos/acme/app/pulls/7",
  { base },
];
const bodyEdit = (body: string): Request => [
  "PATCH",
  "/repos/acme/app/pulls/7",
  { body },
];

// --- flags and schemas ------------------------------------------------------

test.each(NAMES)(
  "%s is an /mcp-only write with a 45s deadline, no phases, and the local tool's parameters",
  (name) => {
    const edge = EDGE_TOOLS.find((tool) => tool.name === name)!;
    const local = githubPrWriteTools.find((tool) => tool.name === name)!;
    expect(edge).toMatchObject({
      name,
      integration: "github",
      actionKey: "github:write",
      effect: "write",
      mcpOnly: true,
      deadlineMs: 45_000,
    });
    expect(edge).not.toHaveProperty("phases");
    expect(edge.description.endsWith(onMcp)).toBe(true);
    // No card wording is left from the local description.
    expect(edge.description).not.toMatch(
      /user to approve|pending|until (the user )?approv|stages/i,
    );
    // Same properties, types, enums, nested items and descriptions; `repo`
    // is required as owner/repo on both.
    expect(edge.inputSchema).toStrictEqual(local.parameters);
  },
);

test("the close description keeps the deleteBranch rule and resolve points to the thread read", () => {
  const close = EDGE_TOOLS.find((tool) => tool.name === CLOSE)!;
  expect(
    (close.inputSchema.properties.deleteBranch as { description: string })
      .description,
  ).toBe(
    "Also delete the head branch after a confirmed close. Defaults to false. Kept anyway when it lives on a fork, moved past the closed head, or another open pull request targets it.",
  );
  expect(
    EDGE_TOOLS.find((tool) => tool.name === RESOLVE)!.description,
  ).toContain("github_get_pull_request with includeReviewThreads");
});

test.each([
  [CREATE, { repo, title: 5, head: "topic", base: "main" }],
  [CREATE, { repo, title: "T", base: "main" }],
  [CREATE, { repo, title: "T", head: "topic", base: "main", draft: "yes" }],
  [EDIT, { repo, number: "7", body: "B" }],
  [EDIT, { repo, number: 7, base: ["next"] }],
  [READY, { repo }],
  [READY, { repo, number: null }],
  [REVIEW, { ...pr, event: "MAYBE" }],
  [REVIEW, { ...pr, event: "COMMENT", comments: "inline" }],
  [
    REVIEW,
    { ...pr, event: "COMMENT", comments: [{ path: 1, line: 2, body: "b" }] },
  ],
  [REVIEW, { ...pr, event: "COMMENT", comments: [{ path: "a", line: 2 }] }],
  [
    REVIEW,
    {
      ...pr,
      event: "COMMENT",
      comments: [{ path: "a", line: "2", body: "b" }],
    },
  ],
  [
    REVIEW,
    {
      ...pr,
      event: "COMMENT",
      comments: [{ path: "a", line: 2, body: "b", side: "UP" }],
    },
  ],
  [
    REVIEW,
    {
      ...pr,
      event: "COMMENT",
      comments: [{ path: "a", line: 2, body: "b", extra: 1 }],
    },
  ],
  [REVIEW, { ...pr, event: "COMMENT", comments: ["a.ts:2"] }],
  [COMMENT, { ...pr, body: null }],
  [COMMENT, { ...pr, body: "Hi", replyToCommentId: 99 }],
  [RESOLVE, { ...pr, threadId: 5, resolved: true }],
  [RESOLVE, { ...pr, threadId: "PRRT_1", resolved: "yes" }],
  [ASSIGN, { ...pr, addReviewers: "dev" }],
  [ASSIGN, { ...pr, addAssignees: [1] }],
  [ASSIGN, { ...pr, removeReviewerTeams: [{ slug: "x" }] }],
  [CLOSE, { ...pr, deleteBranch: "true" }],
  [CLOSE, { ...pr, comment: 1 }],
  [CLOSE, { ...pr, merge: true }],
  [CLOSE, { number: 7 }],
  [CLOSE, "acme/app#7"],
  [READY, { repo, number: Number.NaN }],
  [CLOSE, { repo, number: Number.POSITIVE_INFINITY }],
  [
    REVIEW,
    {
      ...pr,
      event: "COMMENT",
      comments: [{ path: "a", line: Number.NEGATIVE_INFINITY, body: "b" }],
    },
  ],
] as const)(
  "%s refuses malformed input %j as invalid_params before credentials or GitHub",
  async (name, args) => {
    const call = fixture([]);
    const answer = await call.call(name, args as object);
    expect(answer).toMatchObject({ ok: false, code: "invalid_params" });
    expect((answer as { message: string }).message).toMatch(
      /^Invalid arguments: /,
    );
    expect(call.credential).not.toHaveBeenCalled();
    expect(call.calls).toEqual([]);
  },
);

// --- request sequences and answers (V0 scenarios that apply to /mcp) -------

test("create trims every field and opens a draft with one POST", async () => {
  await succeeded(
    CREATE,
    {
      repo,
      title: "  Title  ",
      head: " topic ",
      base: " main ",
      body: " Body ",
      draft: true,
    },
    [
      [
        [
          "POST",
          "/repos/acme/app/pulls",
          {
            title: "Title",
            body: "Body",
            head: "topic",
            base: "main",
            draft: true,
          },
        ],
        () =>
          json({ number: 12, html_url: "https://github.com/acme/app/pull/12" }),
      ],
    ],
    {
      repo,
      number: 12,
      draft: true,
      summary: "Opened pull request #12",
      url: "https://github.com/acme/app/pull/12",
    },
  );
});

test("create without a description or draft flag sends an empty body and draft false", async () => {
  await succeeded(
    CREATE,
    { repo, title: "Title", head: "topic", base: "main" },
    [
      [
        [
          "POST",
          "/repos/acme/app/pulls",
          {
            title: "Title",
            body: "",
            head: "topic",
            base: "main",
            draft: false,
          },
        ],
        () => json({ number: 13 }),
      ],
    ],
    { repo, number: 13, draft: false, summary: "Opened pull request #13" },
  );
});

test.each([
  [
    { repo, title: " ", head: "topic", base: "main" },
    "title must be a non-empty pull-request title.",
  ],
  [
    { repo, title: "T", head: " ", base: "main" },
    "head and base branches are required.",
  ],
  [
    { repo, title: "T", head: "topic", base: "" },
    "head and base branches are required.",
  ],
])("create refuses %j before any request", async (input, text) => {
  await refused(CREATE, input, [], text + nothing);
});

test("a description edit reads no snapshot and PATCHes only the body", async () => {
  await succeeded(
    EDIT,
    { ...pr, body: "New description" },
    [
      [
        bodyEdit("New description"),
        () => json({ html_url: `${pullUrl}#edited` }),
      ],
    ],
    {
      repo,
      number: 7,
      summary: "Updated description on #7",
      url: `${pullUrl}#edited`,
    },
  );
});

test("base and body retarget first, then PATCH the body; an empty body clears it", async () => {
  await succeeded(
    EDIT,
    { ...pr, base: " next ", body: "" },
    [
      [retarget("next"), () => json({})],
      [bodyEdit(""), () => json({})],
    ],
    {
      repo,
      number: 7,
      summary: "Retargeted #7 onto next; Updated description on #7",
      url: pullUrl,
    },
  );
});

test("a body-only empty edit clears the description with one PATCH", async () => {
  await succeeded(EDIT, { ...pr, body: "" }, [[bodyEdit(""), () => json({})]], {
    repo,
    number: 7,
    summary: "Updated description on #7",
    url: pullUrl,
  });
});

test("a base-only edit retargets with one PATCH", async () => {
  await succeeded(
    EDIT,
    { ...pr, base: "next" },
    [[retarget("next"), () => json({})]],
    { repo, number: 7, summary: "Retargeted #7 onto next", url: pullUrl },
  );
});

test.each([
  [{ ...pr }, "Provide a body, a base, or both."],
  [{ ...pr, base: " " }, "base must name a branch; omit it to keep the base."],
  [
    { ...pr, number: 7.5, body: "B" },
    "number must be a valid pull-request number.",
  ],
  [
    { ...pr, number: 0, body: "B" },
    "number must be a valid pull-request number.",
  ],
])("edit refuses %j before any request", async (input, text) => {
  await refused(EDIT, input, [], text + nothing);
});

test("ready reads the draft in prepare and sends only MARK_READY in apply", async () => {
  await succeeded(
    READY,
    pr,
    [openPull({ draft: true }), [markReady, markedReady]],
    {
      repo,
      number: 7,
      summary: "Marked pull request #7 ready for review",
      url: pullUrl,
    },
  );
});

test.each([
  [
    "not a draft",
    { draft: false },
    "Pull request #7 is not an open draft; nothing was changed.",
  ],
  [
    "closed",
    { draft: true, state: "closed" },
    "Pull request #7 is not an open draft; nothing was changed.",
  ],
  [
    "merged",
    { draft: true, merged: true },
    "Pull request #7 is not an open draft; nothing was changed.",
  ],
  [
    "without a node id",
    { draft: true, node_id: undefined },
    "GitHub pull request #7 has no GraphQL node id.",
  ],
])(
  "ready refuses a pull request %s after its one read",
  async (_name, overrides, text) => {
    await refused(READY, pr, [openPull(overrides)], text + nothing);
  },
);

test("ready refuses an invalid number before any request", async () => {
  await refused(
    READY,
    { ...pr, number: -1 },
    [],
    "number must be a valid pull-request number." + nothing,
  );
});

test("ready's read 404 is the route's not-found text and writes nothing", async () => {
  await refused(
    READY,
    pr,
    [[pullRead, () => json({ message: "Not Found" }, 404)]],
    GITHUB_NOT_FOUND_TEXT + nothing,
  );
});

test("REQUEST_CHANGES truncates the number, filters and fences inline comments", async () => {
  await succeeded(
    REVIEW,
    {
      ...pr,
      number: 7.9,
      event: "REQUEST_CHANGES",
      summary: " Please fix ",
      comments: [
        { path: " src/a.ts ", line: 3.7, body: "Fix", suggestion: "x = 1" },
        { path: "  ", line: 1, body: "dropped" },
        { path: "src/b.ts", line: 4, side: "LEFT", body: "Old" },
      ],
    },
    [
      [
        [
          "POST",
          "/repos/acme/app/pulls/7/reviews",
          {
            event: "REQUEST_CHANGES",
            body: "Please fix",
            comments: [
              {
                path: "src/a.ts",
                line: 3,
                side: "RIGHT",
                body: "Fix\n\n```suggestion\nx = 1\n```",
              },
              { path: "src/b.ts", line: 4, side: "LEFT", body: "Old" },
            ],
          },
        ],
        () => json({ html_url: `${pullUrl}#pullrequestreview-1` }),
      ],
    ],
    {
      repo,
      number: 7,
      summary: "Submitted REQUEST_CHANGES review on #7",
      url: `${pullUrl}#pullrequestreview-1`,
    },
  );
});

test("a COMMENT with a summary only", async () => {
  await succeeded(
    REVIEW,
    { ...pr, event: "COMMENT", summary: " Looks fine. " },
    [
      [
        [
          "POST",
          "/repos/acme/app/pulls/7/reviews",
          { event: "COMMENT", body: "Looks fine." },
        ],
        () => json({ html_url: `${pullUrl}#pullrequestreview-1` }),
      ],
    ],
    {
      repo,
      number: 7,
      summary: "Submitted COMMENT review on #7",
      url: `${pullUrl}#pullrequestreview-1`,
    },
  );
});

test("review refuses an invalid number before any request", async () => {
  await refused(
    REVIEW,
    { ...pr, number: 0, event: "COMMENT" },
    [],
    "number must be a valid pull-request number." + nothing,
  );
});

test("an APPROVE without a summary sends the verdict only", async () => {
  await succeeded(
    REVIEW,
    { ...pr, event: "APPROVE" },
    [
      [
        ["POST", "/repos/acme/app/pulls/7/reviews", { event: "APPROVE" }],
        () => json({}),
      ],
    ],
    { repo, number: 7, summary: "Submitted APPROVE review on #7" },
  );
});

test("a timeline comment posts on the issue", async () => {
  await succeeded(
    COMMENT,
    { ...pr, body: " Looks good " },
    [[commentWrite("Looks good"), () => json({ html_url: commentUrl })]],
    { repo, number: 7, summary: "Commented on #7", url: commentUrl },
  );
});

test("a reply targets the review comment's replies endpoint", async () => {
  await succeeded(
    COMMENT,
    { ...pr, body: "Done", replyToCommentId: "99" },
    [
      [
        [
          "POST",
          "/repos/acme/app/pulls/7/comments/99/replies",
          { body: "Done" },
        ],
        () => json({ html_url: `${pullUrl}#discussion_r100` }),
      ],
    ],
    {
      repo,
      number: 7,
      summary: "Replied to review comment on #7",
      url: `${pullUrl}#discussion_r100`,
    },
  );
});

test.each<[object, string]>([
  [{ ...pr, body: " " }, "body must be a non-empty comment."],
  ...["0x1", "0123", "abc", "-1", "9007199254740993"].map(
    (replyToCommentId): [object, string] => [
      { ...pr, body: "Hi", replyToCommentId },
      "replyToCommentId must be a positive safe decimal-string comment id.",
    ],
  ),
  [
    { ...pr, number: 0, body: "Hi" },
    "number must be a valid pull-request number.",
  ],
])("comment refuses %j before any request", async (input, text) => {
  await refused(COMMENT, input, [], text + nothing);
});

test("resolve reads the thread in prepare and sends the mutation in apply", async () => {
  await succeeded(
    RESOLVE,
    { ...pr, threadId: " PRRT_1 ", resolved: true },
    [
      [threadRead, () => threadAnswer(false)],
      [resolveWrite(true), () => resolvedAnswer(true)],
    ],
    {
      repo,
      number: 7,
      resolved: true,
      summary: "Resolved review thread on #7",
      url: pullUrl,
    },
  );
});

test("reopen reads the thread, then unresolves it", async () => {
  await succeeded(
    RESOLVE,
    { ...pr, threadId: "PRRT_1", resolved: false },
    [
      [threadRead, () => threadAnswer(true)],
      [resolveWrite(false), () => resolvedAnswer(false)],
    ],
    {
      repo,
      number: 7,
      resolved: false,
      summary: "Reopened review thread on #7",
      url: pullUrl,
    },
  );
});

test("a thread already in the asked state sends no mutation", async () => {
  await succeeded(
    RESOLVE,
    { ...pr, threadId: "PRRT_1", resolved: true },
    [[threadRead, () => threadAnswer(true)]],
    {
      repo,
      number: 7,
      resolved: true,
      summary: "Resolved review thread on #7",
      url: pullUrl,
    },
  );
});

test.each([
  [
    "another pull request",
    { pullRequest: { number: 8, repository: { nameWithOwner: "acme/app" } } },
  ],
  [
    "another repository",
    { pullRequest: { number: 7, repository: { nameWithOwner: "acme/other" } } },
  ],
  ["not a thread", { __typename: "IssueComment" }],
  ["another id", { id: "PRRT_two" }],
])(
  "resolve refuses a thread of %s after its read",
  async (_name, overrides) => {
    await refused(
      RESOLVE,
      { ...pr, threadId: "PRRT_1", resolved: true },
      [[threadRead, () => threadAnswer(false, overrides)]],
      "Review thread does not belong to pull request acme/app#7, or is unavailable." +
        nothing,
    );
  },
);

test.each([
  [
    { ...pr, threadId: "  ", resolved: true },
    "threadId must be a non-empty review-thread id.",
  ],
  [
    { ...pr, number: 1.5, threadId: "PRRT_1", resolved: true },
    "number must be a valid pull-request number.",
  ],
])("resolve refuses %j before any request", async (input, text) => {
  await refused(RESOLVE, input, [], text + nothing);
});

test("'@me' resolves in prepare; every list runs in the fixed order", async () => {
  await succeeded(
    ASSIGN,
    {
      ...pr,
      addReviewers: ["@me"],
      addReviewerTeams: ["@acme/platform"],
      removeReviewers: ["old"],
      removeReviewerTeams: ["acme/legacy"],
      addAssignees: ["@me", "pair"],
      removeAssignees: ["gone"],
    },
    [
      [userRead, () => json({ login: "dev" })],
      [
        reviewers("POST", { reviewers: ["dev"], team_reviewers: ["platform"] }),
        () => json({}),
      ],
      [
        reviewers("DELETE", {
          reviewers: ["old"],
          team_reviewers: ["legacy"],
        }),
        () => json({ html_url: pullUrl }),
      ],
      [
        assignees("POST", ["dev", "pair"]),
        () => json({ html_url: `${pullUrl}#x` }),
      ],
      [assignees("DELETE", ["gone"]), () => json({})],
    ],
    {
      repo,
      number: 7,
      summary:
        "#7 — request review: dev, team:platform; cancel review request: old, team:legacy; assign: dev, pair; unassign: gone",
      url: pullUrl,
    },
  );
});

test("only the lists with work run; the URL comes from the first answer that has one", async () => {
  await succeeded(
    ASSIGN,
    { ...pr, addAssignees: ["me"], removeReviewers: [] },
    [
      [
        assignees("POST", ["me"]),
        () => json({ html_url: "https://github.com/acme/app/issues/7" }, 201),
      ],
    ],
    {
      repo,
      number: 7,
      summary: "#7 — assign: me",
      url: "https://github.com/acme/app/issues/7",
    },
  );
});

test.each([
  [
    "only blank names",
    { ...pr, addReviewers: ["  ", "@"], removeAssignees: [] },
    [],
    "Name at least one reviewer, reviewer team, or assignee to add or remove.",
  ],
  [
    "an invalid number",
    { ...pr, number: 0, addReviewers: ["octo"] },
    [],
    "number must be a valid pull-request number.",
  ],
  [
    "no change",
    { ...pr },
    [],
    "Name at least one reviewer, reviewer team, or assignee to add or remove.",
  ],
  [
    "an unresolvable '@me'",
    { ...pr, addAssignees: ["@me"] },
    [[userRead, () => json({ message: "Bad credentials" }, 401)]] as Exchange[],
    "Could not resolve '@me': the configured GitHub token did not return an authenticated user.",
  ],
])(
  "assign refuses %s with nothing written",
  async (_name, input, exchanges, text) => {
    await refused(ASSIGN, input, exchanges as Exchange[], text + nothing);
  },
);

test("a plain close reads in prepare, then reads, closes and confirms", async () => {
  await succeeded(
    CLOSE,
    pr,
    [openPull(), openPull(), [closeWrite, () => json({})], closedPull()],
    {
      repo,
      number: 7,
      closed: true,
      commentPosted: false,
      summary: "Closed #7 without merging.",
      url: pullUrl,
    },
  );
});

test("a comment is posted, the head proven again, then the pull request closed", async () => {
  await succeeded(
    CLOSE,
    { ...pr, comment: " Superseded by #8. " },
    [
      openPull(),
      openPull(),
      [
        commentWrite("Superseded by #8."),
        () => json({ html_url: commentUrl }, 201),
      ],
      openPull(),
      [closeWrite, () => json({})],
      closedPull(),
    ],
    {
      repo,
      number: 7,
      closed: true,
      commentPosted: true,
      summary: "Closed #7 without merging. Posted the comment.",
      url: commentUrl,
    },
  );
});

test("comment, close and a confirmed branch deletion", async () => {
  await succeeded(
    CLOSE,
    { ...pr, comment: " Superseded ", deleteBranch: true },
    [
      openPull(),
      openPull(),
      [commentWrite("Superseded"), () => json({ html_url: commentUrl })],
      openPull(),
      [closeWrite, () => json({})],
      closedPull(),
      [headList, () => json([])],
      [baseList, () => json([])],
      [deleteWrite(), deleted],
    ],
    {
      repo,
      number: 7,
      closed: true,
      commentPosted: true,
      branchDeleted: true,
      summary: "Closed #7 without merging. Posted the comment. Deleted topic.",
      url: commentUrl,
    },
  );
});

const keptCases: Array<{
  name: string;
  pull?: object;
  after: Exchange[];
  reason: string;
}> = [
  {
    name: "a fork's head",
    pull: {
      head: {
        ref: "topic",
        sha,
        repo: { full_name: "fork/app", node_id: "R_fork" },
      },
    },
    after: [],
    reason:
      "the head branch is not one of this repository's own branches (a fork, or unreported)",
  },
  {
    name: "an unreported head repository",
    pull: { head: { ref: "topic", sha, repo: null } },
    after: [],
    reason:
      "the head branch is not one of this repository's own branches (a fork, or unreported)",
  },
  {
    name: "another open pull request headed by it",
    after: [
      [
        headList,
        () =>
          json([
            {
              number: 7,
              head: { ref: "topic", repo: { full_name: "acme/app" } },
            },
            {
              number: 8,
              head: { ref: "topic", repo: { full_name: "acme/app" } },
            },
          ]),
      ],
    ],
    reason:
      "#8 still uses it as head, and deleting it would close that pull request",
  },
  {
    name: "a failed head-sharing read",
    after: [[headList, () => json({ message: "boom" }, 500)]],
    reason:
      "whether another open pull request uses it as head could not be checked (GitHub answered HTTP 500.)",
  },
  {
    name: "an open pull request based on it",
    after: [
      [headList, () => json([])],
      [baseList, () => json([{ number: 9 }])],
    ],
    reason:
      "#9 still targets it as base, and deleting it could close that pull request; delete it once nothing targets it",
  },
  {
    name: "a failed dependents read",
    after: [
      [headList, () => json([])],
      [baseList, () => json({ message: "boom" }, 502)],
    ],
    reason:
      "whether another open pull request targets it could not be checked (GitHub answered HTTP 502.)",
  },
  {
    name: "a moved tip updateRefs rejects",
    after: [
      [headList, () => json([])],
      [baseList, () => json([])],
      [deleteWrite(), () => json({ errors: [{ message: "Ref moved" }] })],
    ],
    reason: "GitHub refused the change: Ref moved",
  },
  {
    name: "a failed updateRefs request",
    after: [
      [headList, () => json([])],
      [baseList, () => json([])],
      [deleteWrite(), () => json({ message: "down" }, 503)],
    ],
    // The outcome sentence drops the reason's own final period.
    reason: "GitHub answered HTTP 503",
  },
  {
    name: "a head repository without a node id",
    pull: { head: { ref: "topic", sha, repo: { full_name: "acme/app" } } },
    after: [
      [headList, () => json([])],
      [baseList, () => json([])],
    ],
    reason:
      "GitHub reported no repository id for the head branch, so none was deleted",
  },
];

test.each(keptCases)(
  "a confirmed close keeps the branch for $name: success with branchDeleted false",
  async ({ pull, after, reason }) => {
    await succeeded(
      CLOSE,
      { ...pr, deleteBranch: true },
      [
        openPull(pull),
        openPull(pull),
        [closeWrite, () => json({})],
        closedPull(pull),
        ...after,
      ],
      {
        repo,
        number: 7,
        closed: true,
        commentPosted: false,
        branchDeleted: false,
        summary: `Closed #7 without merging. Warning: kept topic (${reason}).`,
        url: pullUrl,
      },
    );
  },
);

test("an unconfirmed close answers closed false and keeps the branch without reading dependents", async () => {
  await succeeded(
    CLOSE,
    { ...pr, deleteBranch: true },
    [openPull(), openPull(), [closeWrite, () => json({})], openPull()],
    {
      repo,
      number: 7,
      closed: false,
      commentPosted: false,
      branchDeleted: false,
      summary:
        "Warning: sent the close for #7, but the close was sent but the pull request still reports state open. Warning: kept topic (closure was not confirmed).",
      url: pullUrl,
    },
  );
});

test("closed comes from the provider's result even when the summary says Closed", async () => {
  // The head moved to a value that spells a confirmed close in the summary.
  const spelled = "Closed #7 without merging.";
  await succeeded(
    CLOSE,
    pr,
    [
      openPull(),
      openPull(),
      [closeWrite, () => json({})],
      closedPull({
        head: { ref: "topic", sha: spelled, repo: { full_name: "acme/app" } },
      }),
    ],
    {
      repo,
      number: 7,
      closed: false,
      commentPosted: false,
      summary: `Warning: sent the close for #7, but the close was sent, but the pull request head moved from ${sha} to ${spelled} before closure could be confirmed.`,
      url: pullUrl,
    },
  );
});

test("a failed close request whose read shows it closed is a confirmed close", async () => {
  await succeeded(
    CLOSE,
    pr,
    [openPull(), openPull(), [closeWrite, () => json({}, 502)], closedPull()],
    {
      repo,
      number: 7,
      closed: true,
      commentPosted: false,
      summary: "Closed #7 without merging.",
      url: pullUrl,
    },
  );
});

test("a close whose confirmation read fails is unconfirmed with the mapped reason", async () => {
  await succeeded(
    CLOSE,
    pr,
    [
      openPull(),
      openPull(),
      [closeWrite, () => json({})],
      [pullRead, () => json({ message: "boom" }, 500)],
    ],
    {
      repo,
      number: 7,
      closed: false,
      commentPosted: false,
      summary:
        "Warning: sent the close for #7, but the close was sent but its state could not be confirmed (GitHub answered HTTP 500.).",
      url: pullUrl,
    },
  );
});

test("a failed close request whose confirmation read also fails is unconfirmed with both reasons", async () => {
  await succeeded(
    CLOSE,
    pr,
    [
      openPull(),
      openPull(),
      [closeWrite, () => json({ message: "x" }, 502)],
      [pullRead, () => json({ message: "boom" }, 500)],
    ],
    {
      repo,
      number: 7,
      closed: false,
      commentPosted: false,
      summary:
        "Warning: sent the close for #7, but the close request failed (GitHub answered HTTP 502.) and whether it landed could not be confirmed (GitHub answered HTTP 500.).",
      url: pullUrl,
    },
  );
});

test.each([
  [
    "already closed",
    { state: "closed" },
    "Pull request #7 is already closed; there is nothing to close.",
  ],
  [
    "already merged",
    { merged: true },
    "Pull request #7 is already merged; there is nothing to close.",
  ],
  [
    "without a head",
    { head: { ref: "topic", sha: "" } },
    "Pull request #7 reports no head commit, so a close could not be bound to one.",
  ],
])(
  "close refuses a pull request %s after its one prepare read",
  async (_name, overrides, text) => {
    await refused(CLOSE, pr, [openPull(overrides)], text + nothing);
  },
);

test("close refuses an empty comment before any request", async () => {
  await refused(
    CLOSE,
    { ...pr, comment: "  " },
    [],
    "comment must not be empty; omit it to close silently." + nothing,
  );
});

test.each([
  [
    "closed",
    { state: "closed" },
    "Pull request #7 is closed; nothing was closed.",
  ],
  [
    "merged",
    { state: "closed", merged: true },
    "Pull request #7 is already merged.",
  ],
])(
  "a pull request %s between prepare and apply is refused with nothing sent",
  async (_name, overrides, text) => {
    await refused(CLOSE, pr, [openPull(), openPull(overrides)], text);
  },
);

test.each([
  [
    "an invalid number",
    { ...pr, number: 0 },
    [],
    "number must be a valid pull-request number." + nothing,
  ],
  [
    "a comment over the limit",
    { ...pr, comment: "x".repeat(65_537) },
    [],
    "comment exceeds 65536 characters." + nothing,
  ],
  [
    "an unreadable pull request",
    pr,
    [[pullRead, () => json({ message: "Not Found" }, 404)]],
    GITHUB_NOT_FOUND_TEXT + nothing,
  ],
] as Array<[string, object, Exchange[], string]>)(
  "close refuses %s with nothing written",
  async (_name, input, exchanges, text) => {
    await refused(CLOSE, input, exchanges, text);
  },
);

test("a head that moved before closure was confirmed is an unconfirmed close", async () => {
  await succeeded(
    CLOSE,
    pr,
    [
      openPull(),
      openPull(),
      [closeWrite, () => json({})],
      closedPull({
        head: { ref: "topic", sha: moved, repo: { full_name: "acme/app" } },
      }),
    ],
    {
      repo,
      number: 7,
      closed: false,
      commentPosted: false,
      summary: `Warning: sent the close for #7, but the close was sent, but the pull request head moved from ${sha} to ${moved} before closure could be confirmed.`,
      url: pullUrl,
    },
  );
});

test("a head that moved before the apply refuses with nothing sent", async () => {
  await refused(
    CLOSE,
    { ...pr, comment: "Bye" },
    [openPull(), openPull({ head: { ref: "topic", sha: moved } })],
    `Pull request #7 head moved from ${sha} to ${moved}; nothing was closed.`,
  );
});

test("a head that moved after the comment names the posted comment", async () => {
  await refused(
    CLOSE,
    { ...pr, comment: "Bye" },
    [
      openPull(),
      openPull(),
      [commentWrite("Bye"), () => json({ html_url: commentUrl })],
      openPull({ head: { ref: "topic", sha: moved } }),
    ],
    `Pull request #7 head moved from ${sha} to ${moved}; nothing was closed. The closing comment was already posted (${commentUrl}).`,
  );
});

test("a failed close request the read shows open is refused with the mapped error", async () => {
  await refused(
    CLOSE,
    pr,
    [
      openPull(),
      openPull(),
      [closeWrite, () => json({ message: "x" }, 500)],
      openPull(),
    ],
    "GitHub answered HTTP 500. Pull request #7 is still open.",
  );
});

test("a pull request merged during the close is an unconfirmed close, not a closed one", async () => {
  await succeeded(
    CLOSE,
    pr,
    [
      openPull(),
      openPull(),
      [closeWrite, () => json({})],
      closedPull({ merged: true }),
    ],
    {
      repo,
      number: 7,
      closed: false,
      commentPosted: false,
      summary:
        "Warning: sent the close for #7, but the close was sent but its state could not be confirmed (Pull request #7 merged while it was being closed; it was not closed.).",
      url: pullUrl,
    },
  );
});

// --- failures through the host ---------------------------------------------

test("create 422 passes only message and errors[].message", async () => {
  await refused(
    CREATE,
    { repo, title: "T", head: "topic", base: "main" },
    [
      [
        [
          "POST",
          "/repos/acme/app/pulls",
          { title: "T", body: "", head: "topic", base: "main", draft: false },
        ],
        () =>
          json(
            {
              message: "Validation Failed",
              errors: [
                {
                  message: "A pull request already exists",
                  resource: "PullRequest",
                },
              ],
              documentation_url: "https://docs.github.com/rest",
            },
            422,
          ),
      ],
    ],
    "GitHub refused the change (HTTP 422): Validation Failed; A pull request already exists",
  );
});

test.each([
  [
    "a network error",
    () => Promise.reject(new Error("network diagnostic with request body")),
    GITHUB_APPLY_FAILURE,
  ],
  [
    "a 307 redirect",
    () =>
      new Response(null, {
        status: 307,
        headers: { location: "https://api.github.com/never-send-here" },
      }),
    "GitHub answered with a redirect that is not followed.",
  ],
] as const)(
  "create maps %s on its single POST without replay",
  async (_name, response, text) => {
    await refused(
      CREATE,
      { repo, title: "T", head: "topic", base: "main" },
      [
        [
          [
            "POST",
            "/repos/acme/app/pulls",
            { title: "T", body: "", head: "topic", base: "main", draft: false },
          ],
          response,
        ],
      ],
      text,
    );
  },
);

test("review 422 without reasons is the bare refusal", async () => {
  await refused(
    REVIEW,
    { ...pr, event: "COMMENT", summary: "S" },
    [
      [
        [
          "POST",
          "/repos/acme/app/pulls/7/reviews",
          { event: "COMMENT", body: "S" },
        ],
        () => json({ errors: [{ code: "invalid" }] }, 422),
      ],
    ],
    "GitHub refused the change (HTTP 422).",
  );
});

test("comment 401 under the user route is the reconnect text", async () => {
  await refused(
    COMMENT,
    { ...pr, body: "Hi" },
    [[commentWrite("Hi"), () => json({ message: "Bad credentials" }, 401)]],
    GITHUB_REJECTED_TEXT,
  );
});

test("reply 404 is the write's own refusal with GitHub's reason", async () => {
  await refused(
    COMMENT,
    { ...pr, body: "Hi", replyToCommentId: "99" },
    [
      [
        ["POST", "/repos/acme/app/pulls/7/comments/99/replies", { body: "Hi" }],
        () => json({ message: "Not Found" }, 404),
      ],
    ],
    "GitHub refused the change (HTTP 404): Not Found",
  );
});

test("a rejected APPROVE keeps GitHub's message and skips non-object errors", async () => {
  await refused(
    REVIEW,
    { ...pr, event: "APPROVE" },
    [
      [
        ["POST", "/repos/acme/app/pulls/7/reviews", { event: "APPROVE" }],
        () =>
          json(
            {
              message: "Unprocessable Entity",
              errors: ["Can not approve your own pull request"],
            },
            422,
          ),
      ],
    ],
    "GitHub refused the change (HTTP 422): Unprocessable Entity",
  );
});

const partialAssign = {
  ...pr,
  addReviewers: ["octo"],
  addAssignees: ["carol"],
  removeAssignees: ["bob"],
};

test("an assignment whose first step fails names nothing as applied", async () => {
  await refused(
    ASSIGN,
    partialAssign,
    [
      [
        reviewers("POST", { reviewers: ["octo"] }),
        () =>
          json(
            { message: "Reviews may only be requested from collaborators." },
            422,
          ),
      ],
    ],
    "GitHub refused the change (HTTP 422): Reviews may only be requested from collaborators.",
  );
});

test("an assignment that fails after two steps names both", async () => {
  await refused(
    ASSIGN,
    partialAssign,
    [
      [reviewers("POST", { reviewers: ["octo"] }), () => json({}, 201)],
      [assignees("POST", ["carol"]), () => json({}, 201)],
      [
        assignees("DELETE", ["bob"]),
        () => json({ message: "Server Error" }, 500),
      ],
    ],
    "GitHub answered HTTP 500. — already applied: request review: octo; assign: carol",
  );
});

test("reviewers 403 is the permission text", async () => {
  await refused(
    ASSIGN,
    { ...pr, addReviewers: ["dev"] },
    [
      [
        reviewers("POST", { reviewers: ["dev"] }),
        () => json({ message: "SSO" }, 403),
      ],
    ],
    "GitHub refused the request: permission, SSO or rate limit.",
  );
});

test("assign partial maps the failing step, then names the landed one", async () => {
  await refused(
    ASSIGN,
    { ...pr, addReviewers: ["dev"], addAssignees: ["pair"] },
    [
      [reviewers("POST", { reviewers: ["dev"] }), () => json({})],
      [
        assignees("POST", ["pair"]),
        () => json({ message: "Cannot assign" }, 422),
      ],
    ],
    "GitHub refused the change (HTTP 422): Cannot assign — already applied: request review: dev",
  );
});

test("edit partial maps the body failure, then names the retarget", async () => {
  await refused(
    EDIT,
    { ...pr, base: "next", body: "B" },
    [
      [retarget("next"), () => json({})],
      [bodyEdit("B"), () => json({ message: "x" }, 500)],
    ],
    "GitHub answered HTTP 500. — already applied: Retargeted #7 onto next",
  );
});

test("a rejected retarget fails before the body is sent", async () => {
  await refused(
    EDIT,
    { ...pr, base: "gone", body: "B" },
    [[retarget("gone"), () => json({ message: "No base" }, 422)]],
    "GitHub refused the change (HTTP 422): No base",
  );
});

test.each([
  [
    "GraphQL errors in a 200",
    () =>
      json({ errors: [{ message: "Not allowed" }, { message: "Try later" }] }),
    "GitHub refused the change: Not allowed; Try later",
  ],
  [
    "a 422 on the POST",
    () => json({ message: "Nope" }, 422),
    "GitHub refused the change (HTTP 422): Nope",
  ],
  [
    "an unconfirmed mark",
    () => json({ data: { markPullRequestReadyForReview: null } }),
    "GitHub did not confirm pull request #7 was marked ready.",
  ],
] as const)("ready maps %s", async (_name, response, text) => {
  await refused(
    READY,
    pr,
    [openPull({ draft: true }), [markReady, response]],
    text,
  );
});

test.each([
  [
    "an unconfirmed mutation",
    () =>
      json({
        data: {
          resolveReviewThread: { thread: { id: "PRRT_1", isResolved: false } },
        },
      }),
    "GitHub did not confirm the requested review-thread state; read the thread again before retrying.",
  ],
  [
    "a GraphQL rejection",
    () => json({ errors: [{ message: "Resource not accessible" }] }),
    "GitHub refused the change: Resource not accessible",
  ],
] as const)("resolve maps %s", async (_name, response, text) => {
  await refused(
    RESOLVE,
    { ...pr, threadId: "PRRT_1", resolved: true },
    [
      [threadRead, () => threadAnswer(false)],
      [resolveWrite(true), response],
    ],
    text,
  );
});

test("close comment 422 is mapped inside the sequence's text; nothing was closed", async () => {
  await refused(
    CLOSE,
    { ...pr, comment: "Bye" },
    [
      openPull(),
      openPull(),
      [commentWrite("Bye"), () => json({ message: "Locked" }, 422)],
    ],
    "The closing comment on pull request #7 could not be posted (GitHub refused the change (HTTP 422): Locked); nothing was closed.",
  );
});

// --- the route ---------------------------------------------------------------

test("a covered repository writes as the user; an uncovered one with a proven PAT writes as the PAT", async () => {
  const github = await startGithubFake();
  try {
    const pat = github.addPat(FAKE_GITHUB_USER);
    const patRecord = {
      ok: true as const,
      credential: JSON.stringify({
        kind: "github-pat",
        v: 1,
        login: FAKE_GITHUB_USER.login,
        githubUserId: FAKE_GITHUB_USER.id,
        tokenKind: "classic",
        token: pat,
        addedAt: 1234,
      }),
    };
    const exchanges: Exchange[] = [
      [commentWrite("Hi"), () => json({ html_url: commentUrl })],
    ];
    const output = JSON.stringify({
      repo,
      number: 7,
      summary: "Commented on #7",
      url: commentUrl,
    });
    const covered = fixture(exchanges, {
      githubPat: async () => patRecord,
      githubCoverage: async () => "covered",
    });
    expect(await covered.call(COMMENT, { ...pr, body: "Hi" })).toStrictEqual({
      ok: true,
      text: output,
    });
    covered.exact();
    expect(covered.headers).toEqual([`Bearer ${bearerFixture}`]);
    expect(covered.lines[0]).toBe(
      `github route ${COMMENT} client client-test user`,
    );
    const uncovered = fixture(exchanges, {
      githubPat: async () => patRecord,
      githubCoverage: async () => "uncovered",
    });
    expect(await uncovered.call(COMMENT, { ...pr, body: "Hi" })).toStrictEqual({
      ok: true,
      text: output,
    });
    uncovered.exact();
    expect(uncovered.headers).toEqual([`Bearer ${pat}`]);
    expect(uncovered.lines[0]).toBe(
      `github route ${COMMENT} client client-test pat`,
    );
    for (const line of [...covered.lines, ...uncovered.lines]) {
      expect(line).not.toContain(pat);
      expect(line).not.toContain(bearerFixture);
    }
    // A 401 under the PAT route is the PAT's own text.
    await refused(
      COMMENT,
      { ...pr, body: "Hi" },
      [[commentWrite("Hi"), () => json({}, 401)]],
      GITHUB_PAT_REJECTED_TEXT,
      {
        githubPat: async () => patRecord,
        githubCoverage: async () => "uncovered",
      },
    );
  } finally {
    await github.close();
  }
});

// --- the prepare fence (fake clock) -------------------------------------------

test.each([23_000, 23_001])(
  "ready's read settling at absolute time %i cannot cross the fence even before the timer fires",
  async (time) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const readStarted = deferred<void>();
    const result = deferred<Response>();
    const call = fixture([
      [
        pullRead,
        () => {
          readStarted.resolve();
          return result.promise;
        },
      ],
    ]);
    const pending = call.call(READY, pr);
    await readStarted.promise;
    vi.setSystemTime(time);
    result.resolve(pullAnswer({ draft: true }));
    expect(await pending).toStrictEqual({
      ok: false,
      code: "tool_error",
      message: tooLong,
    });
    call.exact();
  },
);

test.each([
  {
    name: READY,
    params: pr,
    reads: [],
    late: pullRead,
    value: () => pullAnswer({ draft: true }),
  },
  {
    name: RESOLVE,
    params: { ...pr, threadId: "PRRT_1", resolved: true },
    reads: [],
    late: threadRead,
    value: () => threadAnswer(false),
  },
  {
    name: CLOSE,
    params: { ...pr, deleteBranch: true },
    reads: [],
    late: pullRead,
    value: () => pullAnswer(),
  },
  {
    name: ASSIGN,
    params: { ...pr, addAssignees: ["@me"] },
    reads: [],
    late: userRead,
    value: () => json({ login: "dev" }),
  },
] satisfies Array<{
  name: string;
  params: object;
  reads: Exchange[];
  late: Request;
  value: () => Response;
}>)(
  "late $name prepare read ignoring abort cannot send a write",
  async ({ name, params, reads, late, value }) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const readStarted = deferred<void>();
    const result = deferred<Response>();
    const call = fixture([
      ...reads,
      [
        late,
        () => {
          readStarted.resolve();
          return result.promise;
        },
      ],
    ]);
    const pending = call.call(name, params);
    await readStarted.promise;
    await vi.advanceTimersByTimeAsync(23_001);
    expect(await pending).toStrictEqual({
      ok: false,
      code: "tool_error",
      message: tooLong,
    });
    result.resolve(value());
    await vi.advanceTimersByTimeAsync(0);
    call.exact();
  },
);

test.each([CREATE, EDIT, REVIEW, COMMENT])(
  "%s's prepare sends nothing: past the prepare budget no request goes out",
  async (name) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const input = {
      [CREATE]: { repo, title: "T", head: "topic", base: "main" },
      [EDIT]: { ...pr, body: "B" },
      [REVIEW]: { ...pr, event: "COMMENT" },
      [COMMENT]: { ...pr, body: "Hi" },
    }[name]!;
    // The call starts with the prepare budget already spent.
    const call = fixture([], {
      credential: async () => {
        vi.setSystemTime(23_000);
        return {
          ok: true,
          credential: JSON.stringify({
            kind: "github-oauth",
            login: "dev",
            githubUserId: FAKE_GITHUB_USER.id,
            accessToken: bearerFixture,
          }),
        };
      },
    });
    expect(await call.call(name, input)).toStrictEqual({
      ok: false,
      code: "tool_error",
      message: tooLong,
    });
    expect(call.calls).toEqual([]);
  },
);

// --- the apply cutoff (fake clock) ----------------------------------------------

test.each([{}, { comment: "Bye" }])(
  "close: a late head read in apply sends no comment, PATCH or deletion (%j)",
  async (extra) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    await refused(
      CLOSE,
      { ...pr, deleteBranch: true, ...extra },
      [openPull(), [pullRead, late(() => pullAnswer())]],
      STOP_TEXT,
    );
  },
);

test("close: a late re-proof after the comment sends no PATCH and names the comment", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  await refused(
    CLOSE,
    { ...pr, comment: "Bye" },
    [
      openPull(),
      openPull(),
      [commentWrite("Bye"), () => json({ html_url: commentUrl })],
      [pullRead, late(() => pullAnswer())],
    ],
    `${STOP_TEXT} The closing comment was already posted (${commentUrl}).`,
  );
});

test("close: a late dependents read keeps the branch of the landed close", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  await succeeded(
    CLOSE,
    { ...pr, deleteBranch: true },
    [
      openPull(),
      openPull(),
      [closeWrite, () => json({})],
      closedPull(),
      [headList, () => json([])],
      [baseList, late(() => json([]))],
    ],
    {
      repo,
      number: 7,
      closed: true,
      commentPosted: false,
      branchDeleted: false,
      summary:
        "Closed #7 without merging. Warning: kept topic (the call ran out of time before the branch could be deleted).",
      url: pullUrl,
    },
  );
});

test("assign: steps after the cutoff are not sent and the text names the landed ones", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  await refused(
    ASSIGN,
    {
      ...pr,
      addReviewers: ["dev"],
      removeReviewers: ["old"],
      addAssignees: ["pair"],
    },
    [
      [reviewers("POST", { reviewers: ["dev"] }), () => json({})],
      [reviewers("DELETE", { reviewers: ["old"] }), late(() => json({}))],
    ],
    `${STOP_TEXT} — already applied: request review: dev; cancel review request: old`,
  );
});

test("edit: a retarget that lands past the cutoff sends no body and names the retarget", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  await refused(
    EDIT,
    { ...pr, base: "next", body: "B" },
    [[retarget("next"), late(() => json({}))]],
    `${STOP_TEXT} — already applied: Retargeted #7 onto next`,
  );
});

// --- vetting ---------------------------------------------------------------------

test("a token never leaves in a URL, branch name, GitHub message, GraphQL error, kept reason or log", async () => {
  const token = new RegExp(bearerFixture);
  const created = await succeeded(
    CREATE,
    { repo, title: "T", head: "topic", base: "main" },
    [
      [
        [
          "POST",
          "/repos/acme/app/pulls",
          { title: "T", body: "", head: "topic", base: "main", draft: false },
        ],
        () =>
          json({
            number: 12,
            html_url: `https://github.com/acme/app/pull/12?t=${bearerFixture}`,
          }),
      ],
    ],
    { repo, number: 12, draft: false, summary: "Opened pull request #12" },
  );
  // A URL off https://github.com/ is dropped.
  await succeeded(
    COMMENT,
    { ...pr, body: "Hi" },
    [
      [
        commentWrite("Hi"),
        () => json({ html_url: "https://example.test/acme/app/pull/7" }),
      ],
    ],
    { repo, number: 7, summary: "Commented on #7" },
  );
  // A branch name holding the token, and a kept reason holding it.
  const branchPull = {
    head: {
      ref: bearerFixture,
      sha,
      repo: { full_name: "acme/app", node_id: "R_app" },
    },
  };
  const kept = await succeeded(
    CLOSE,
    { ...pr, deleteBranch: true },
    [
      openPull(branchPull),
      openPull(branchPull),
      [closeWrite, () => json({})],
      closedPull(branchPull),
      [
        [
          "GET",
          `/repos/acme/app/pulls?state=open&head=acme%3A${bearerFixture}&per_page=10`,
          undefined,
        ],
        () => json([]),
      ],
      [
        [
          "GET",
          `/repos/acme/app/pulls?state=open&base=${bearerFixture}&per_page=10`,
          undefined,
        ],
        () => json([]),
      ],
      [
        deleteWrite(bearerFixture),
        () => json({ errors: [{ message: `Ref ${bearerFixture} moved` }] }),
      ],
    ],
    {
      repo,
      number: 7,
      closed: true,
      commentPosted: false,
      branchDeleted: false,
      summary:
        "Closed #7 without merging. Warning: kept [redacted] (GitHub refused the change: Ref [redacted] moved).",
      url: pullUrl,
    },
  );
  const message = await refused(
    COMMENT,
    { ...pr, body: "Hi" },
    [
      [
        commentWrite("Hi"),
        () => json({ message: `Invalid ${bearerFixture}` }, 422),
      ],
    ],
    "GitHub refused the change (HTTP 422): Invalid [redacted]",
  );
  const graphql = await refused(
    READY,
    pr,
    [
      openPull({ draft: true }),
      [markReady, () => json({ errors: [{ message: `No ${bearerFixture}` }] })],
    ],
    "GitHub refused the change: No [redacted]",
  );
  // A head GitHub reports in the apply's proof.
  const proof = await refused(
    CLOSE,
    pr,
    [openPull(), openPull({ head: { ref: "topic", sha: bearerFixture } })],
    `Pull request #7 head moved from ${sha} to [redacted]; nothing was closed.`,
  );
  const lines = [
    ...created.lines,
    ...kept.lines,
    ...message.lines,
    ...graphql.lines,
    ...proof.lines,
  ];
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines)
    expect(line).toMatch(
      /^(github route github_[a-z_]+ client client-test user|tool github_[a-z_]+ client client-test [a-z_]+ \d+ms)$/,
    );
  expect(JSON.stringify(lines)).not.toMatch(token);
});

// --- comment URLs composed into text (F005) ----------------------------------------

/** GitHub's comment URLs that must never reach a composed text. */
const unvettedCommentUrls = [
  ["off GitHub", "https://outside.example/review-comment"],
  ["holding the token", `${pullUrl}#issuecomment-1?t=${bearerFixture}`],
] as const;
const posted = " The closing comment was already posted.";

test.each(
  unvettedCommentUrls.flatMap(([kind, url]) => [
    {
      kind,
      path: "a head that moved after the comment",
      url,
      after: [openPull({ head: { ref: "topic", sha: moved } })],
      text: `Pull request #7 head moved from ${sha} to ${moved}; nothing was closed.`,
    },
    {
      kind,
      path: "a failed re-proof read after the comment",
      url,
      after: [[pullRead, () => json({ message: "boom" }, 500)] as Exchange],
      text: "GitHub answered HTTP 500.",
    },
    {
      kind,
      path: "a failed close the read shows open",
      url,
      after: [
        openPull(),
        [closeWrite, () => json({ message: "x" }, 500)] as Exchange,
        openPull(),
      ],
      text: "GitHub answered HTTP 500. Pull request #7 is still open.",
    },
  ]),
)(
  "a comment URL $kind is dropped from the note of $path; the posted comment is still named",
  async ({ url, after, text }) => {
    const call = await refused(
      CLOSE,
      { ...pr, comment: "Bye" },
      [
        openPull(),
        openPull(),
        [commentWrite("Bye"), () => json({ html_url: url })],
        ...after,
      ],
      text + posted,
    );
    expect(JSON.stringify(call.lines)).not.toContain("outside.example");
  },
);

test.each(unvettedCommentUrls)(
  "a comment URL %s is dropped from the note of a post-comment cutoff",
  async (_kind, url) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    await refused(
      CLOSE,
      { ...pr, comment: "Bye" },
      [
        openPull(),
        openPull(),
        [commentWrite("Bye"), () => json({ html_url: url })],
        [pullRead, late(() => pullAnswer())],
      ],
      STOP_TEXT + posted,
    );
  },
);

test.each(unvettedCommentUrls)(
  "a closed pull request whose comment URL is %s answers commentPosted true with the pull request's URL",
  async (_kind, url) => {
    await succeeded(
      CLOSE,
      { ...pr, comment: "Bye", deleteBranch: true },
      [
        openPull(),
        openPull(),
        [commentWrite("Bye"), () => json({ html_url: url })],
        openPull(),
        [closeWrite, () => json({})],
        openPull(),
      ],
      {
        repo,
        number: 7,
        closed: false,
        commentPosted: true,
        branchDeleted: false,
        summary:
          "Warning: sent the close for #7, but the close was sent but the pull request still reports state open. Posted the comment. Warning: kept topic (closure was not confirmed).",
        url: pullUrl,
      },
    );
  },
);

test("a comment answer without a URL still counts as posted and names the comment", async () => {
  await refused(
    CLOSE,
    { ...pr, comment: "Bye" },
    [
      openPull(),
      openPull(),
      [commentWrite("Bye"), () => json({})],
      openPull({ head: { ref: "topic", sha: moved } }),
    ],
    `Pull request #7 head moved from ${sha} to ${moved}; nothing was closed.${posted}`,
  );
});
