import { afterEach, expect, test, vi } from "vitest";
import type { PullRequestCloseResult } from "@assistant/shared/githubMutation";
import type { GithubTokenConfig } from "./githubClient.ts";
import { GithubMutationError } from "./githubMutationErrors.ts";
import {
  applyAssign,
  applyClose,
  applyComment,
  applyCreate,
  applyEdit,
  applyGithubReady,
  applyGithubResolveThread,
  applyReview,
  githubPullRequestPort,
  prepareAssign,
  prepareClose,
  prepareComment,
  prepareCreate,
  prepareEdit,
  prepareGithubReady,
  prepareGithubResolveThread,
  prepareReview,
  type PullRequestWritePort,
} from "./githubPullRequestMutate.ts";

const config: GithubTokenConfig = {
  token: "fake-pr-mutate-token",
  apiBaseUrl: "https://api.github.com",
  stateless: true,
};
const ref = { owner: "acme", repo: "app" };
const SHA = "a".repeat(40);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

// Copied, not imported, so a moved or edited document fails here.
const MARK_READY =
  "mutation MarkReady($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { title } } }";
const REVIEW_THREAD_OF = `query($id: ID!) {
    node(id: $id) { __typename ... on PullRequestReviewThread {
      id isResolved pullRequest { number repository { nameWithOwner } }
    } }
  }`;
const RESOLVE =
  "mutation($threadId: ID!) { resolveReviewThread(input: {threadId: $threadId}) { thread { id isResolved } } }";

/** Answer each request in order; record method, path with query and parsed body. */
function answer(...responses: Response[]) {
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected request");
    return response;
  });
  vi.stubGlobal("fetch", fetch);
  return {
    calls: () =>
      fetch.mock.calls.map(([url, init]) => {
        const target = new URL(url);
        return [
          init.method,
          `${target.pathname}${target.search}`,
          init.body === undefined ? undefined : JSON.parse(String(init.body)),
        ];
      }),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Deep and key-order equality: key order reaches the wire and the cards. */
function same(actual: unknown, expected: unknown) {
  expect(actual).toStrictEqual(expected);
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
}

const pull = (state: string, extra: Record<string, unknown> = {}) => ({
  number: 7,
  title: "Add it",
  html_url: "https://github.com/acme/app/pull/7",
  state,
  draft: false,
  node_id: "PR_7",
  head: {
    ref: "feature",
    sha: SHA,
    repo: { full_name: "acme/app", node_id: "R_1" },
  },
  base: { ref: "main" },
  ...extra,
});

/** A refusal of the core's own: its class and its exact text. */
async function refusal(run: () => unknown) {
  const error = await Promise.resolve()
    .then(run)
    .catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(GithubMutationError);
  return (error as Error).message;
}

const edgePort = (hooks = {}) => githubPullRequestPort(config, ref, hooks);

test("prepares keep the proposals' fields, key order and refusals", async () => {
  same(
    prepareCreate({
      title: " T ",
      head: " h ",
      base: " main ",
      body: "  ",
      draft: true,
    }),
    { title: "T", head: "h", base: "main", draft: true },
  );
  expect(
    await refusal(() => prepareCreate({ title: " ", head: "h", base: "b" })),
  ).toBe("title must be a non-empty pull-request title.");
  same(
    prepareReview({
      number: 4.7,
      event: "COMMENT",
      summary: " s ",
      comments: [
        { path: " a.ts ", line: 3.2, body: "b", suggestion: "x" },
        { path: " ", line: 1, body: "dropped" },
      ],
    }),
    {
      pullNumber: 4,
      reviewEvent: "COMMENT",
      reviewSummary: "s",
      inlineComments: [{ path: "a.ts", line: 3, body: "b", suggestion: "x" }],
    },
  );
  same(prepareComment({ number: 4, body: " hi ", replyToCommentId: "12" }), {
    pullNumber: 4,
    commentBody: "hi",
    replyToCommentId: 12,
  });
  expect(
    await refusal(() =>
      prepareComment({ number: 4, body: "x", replyToCommentId: "012" }),
    ),
  ).toBe("replyToCommentId must be a positive safe decimal-string comment id.");
  expect(
    await refusal(() => prepareReview({ number: 0, event: "APPROVE" })),
  ).toBe("number must be a valid pull-request number.");
});

test("edit reads the replaced description only through its snapshot hook", async () => {
  const snapshot = vi.fn(async () => "old");
  const edit = await prepareEdit(
    { number: 7, body: "new", base: " dev " },
    { snapshot },
  );
  same(edit, {
    fields: {
      pullNumber: 7,
      prBody: "new",
      base: "dev",
      previousPrBody: "old",
    },
    title: "Edit pull request base",
    what: "a retarget onto dev and a description edit",
  });
  expect(snapshot).toHaveBeenCalledTimes(1);
  // Base only: nothing to compare, so no snapshot read.
  same((await prepareEdit({ number: 7, base: "dev" }, { snapshot })).fields, {
    pullNumber: 7,
    base: "dev",
  });
  expect(snapshot).toHaveBeenCalledTimes(1);
  // The edge passes no hook and reads nothing.
  const { calls } = answer();
  same((await prepareEdit({ number: 7, body: "" })).fields, {
    pullNumber: 7,
    prBody: "",
  });
  expect(calls()).toStrictEqual([]);
  expect(await refusal(() => prepareEdit({ number: 7, base: " " }))).toBe(
    "base must name a branch; omit it to keep the base.",
  );
});

test("the edge port sends the create, review, comment and reply requests", async () => {
  const { calls } = answer(
    json(pull("open", { number: 9, html_url: "https://x/9" }), 201),
    json({ html_url: "https://x/r" }),
    json({ html_url: "https://x/c" }, 201),
    json({}, 201),
  );
  const b = {
    kind: "githubPullRequest" as const,
    operation: "create" as const,
    repo: "acme/app",
    title: "T",
    head: "h",
    base: "main",
    draft: true,
  };
  same(await applyCreate(edgePort(), b), {
    resultSummary: "Opened pull request #9",
    resultUrl: "https://x/9",
  });
  expect(b).toHaveProperty("resultNumber", 9);
  same(
    await applyReview(edgePort(), {
      kind: "githubPullRequest",
      operation: "review",
      repo: "acme/app",
      pullNumber: 7,
      reviewEvent: "APPROVE",
      inlineComments: [{ path: "a.ts", line: 2, body: "b" }],
    }),
    {
      resultSummary: "Submitted APPROVE review on #7",
      resultUrl: "https://x/r",
    },
  );
  same(
    await applyComment(edgePort(), {
      kind: "githubPullRequest",
      operation: "comment",
      repo: "acme/app",
      pullNumber: 7,
      commentBody: "hi",
    }),
    { resultSummary: "Commented on #7", resultUrl: "https://x/c" },
  );
  // A write answering without a URL leaves `resultUrl` out entirely.
  same(
    await applyComment(edgePort(), {
      kind: "githubPullRequest",
      operation: "comment",
      repo: "acme/app",
      pullNumber: 7,
      commentBody: "re",
      replyToCommentId: 12,
    }),
    { resultSummary: "Replied to review comment on #7" },
  );
  expect(calls()).toStrictEqual([
    [
      "POST",
      "/repos/acme/app/pulls",
      { title: "T", body: "", head: "h", base: "main", draft: true },
    ],
    [
      "POST",
      "/repos/acme/app/pulls/7/reviews",
      {
        event: "APPROVE",
        comments: [{ path: "a.ts", line: 2, side: "RIGHT", body: "b" }],
      },
    ],
    ["POST", "/repos/acme/app/issues/7/comments", { body: "hi" }],
    ["POST", "/repos/acme/app/pulls/7/comments/12/replies", { body: "re" }],
  ]);
});

test("the edge's ready reads in prepare and writes once in apply", async () => {
  const { calls } = answer(
    json(pull("open", { draft: true })),
    json({
      data: { markPullRequestReadyForReview: { pullRequest: { title: "T" } } },
    }),
  );
  const prepared = await prepareGithubReady(config, ref, { number: 7 });
  same(prepared, {
    pullNumber: 7,
    nodeId: "PR_7",
    draft: true,
    title: "Add it",
  });
  expect(calls()).toStrictEqual([
    ["GET", "/repos/acme/app/pulls/7", undefined],
  ]);
  same(await applyGithubReady(config, ref, prepared), {
    resultSummary: "Marked pull request #7 ready for review",
    resultUrl: "https://github.com/acme/app/pull/7",
  });
  expect(calls().slice(1)).toStrictEqual([
    ["POST", "/graphql", { query: MARK_READY, variables: { id: "PR_7" } }],
  ]);
});

test("the edge's ready refuses a non-draft before the node id, and a draft without one", async () => {
  answer(json(pull("open", { node_id: undefined })));
  expect(
    await refusal(() => prepareGithubReady(config, ref, { number: 7 })),
  ).toBe("Pull request #7 is not an open draft; nothing was changed.");
  answer(json(pull("closed", { draft: true })));
  expect(
    await refusal(() => prepareGithubReady(config, ref, { number: 7 })),
  ).toBe("Pull request #7 is not an open draft; nothing was changed.");
  answer(json(pull("open", { draft: true, node_id: undefined })));
  expect(
    await refusal(() => prepareGithubReady(config, ref, { number: 7 })),
  ).toBe("GitHub pull request #7 has no GraphQL node id.");
  expect(
    await refusal(() => prepareGithubReady(config, ref, { number: 1.5 })),
  ).toBe("number must be a valid pull-request number.");
});

test("the edge's resolve reads in prepare and skips the write when already there", async () => {
  const thread = (isResolved: boolean) =>
    json({
      data: {
        node: {
          __typename: "PullRequestReviewThread",
          id: "T_1",
          isResolved,
          pullRequest: { number: 7, repository: { nameWithOwner: "acme/app" } },
        },
      },
    });
  const { calls } = answer(
    thread(true),
    thread(false),
    json({
      data: {
        resolveReviewThread: { thread: { id: "T_1", isResolved: true } },
      },
    }),
  );
  const already = await prepareGithubResolveThread(config, ref, {
    number: 7,
    threadId: " T_1 ",
    resolved: true,
  });
  same(already, {
    pullNumber: 7,
    threadId: "T_1",
    resolved: true,
    alreadyInState: true,
  });
  same(await applyGithubResolveThread(config, ref, already), {
    resultSummary: "Resolved review thread on #7",
    resultUrl: "https://github.com/acme/app/pull/7",
  });
  const open = await prepareGithubResolveThread(config, ref, {
    number: 7,
    threadId: "T_1",
    resolved: true,
  });
  await applyGithubResolveThread(config, ref, open);
  expect(calls()).toStrictEqual([
    ["POST", "/graphql", { query: REVIEW_THREAD_OF, variables: { id: "T_1" } }],
    ["POST", "/graphql", { query: REVIEW_THREAD_OF, variables: { id: "T_1" } }],
    ["POST", "/graphql", { query: RESOLVE, variables: { threadId: "T_1" } }],
  ]);
  expect(
    await refusal(() =>
      prepareGithubResolveThread(config, ref, {
        number: 7,
        threadId: " ",
        resolved: true,
      }),
    ),
  ).toBe("threadId must be a non-empty review-thread id.");
});

test("assign resolves '@me' only through its hook, keeping the list order", async () => {
  const resolveSelf = vi.fn(async () => "octo");
  const prepared = await prepareAssign(
    {
      number: 7,
      addAssignees: ["@me", "@me"],
      addReviewerTeams: ["org/core"],
      removeReviewers: ["@bob"],
    },
    { resolveSelf },
  );
  same(prepared, {
    fields: {
      pullNumber: 7,
      removeReviewers: ["bob"],
      addAssignees: ["octo"],
      addReviewerTeams: ["core"],
    },
    changes: [
      "request review: team:core",
      "cancel review request: bob",
      "assign: octo",
    ],
  });
  expect(resolveSelf).toHaveBeenCalledTimes(1);
  await prepareAssign({ number: 7, addAssignees: ["me"] }, { resolveSelf });
  expect(resolveSelf).toHaveBeenCalledTimes(1);
  expect(
    await refusal(() =>
      prepareAssign(
        { number: 7, addReviewers: ["@me"] },
        { resolveSelf: async () => null },
      ),
    ),
  ).toBe(
    "Could not resolve '@me': the configured GitHub token did not return an authenticated user.",
  );
  expect(
    await refusal(() => prepareAssign({ number: 7 }, { resolveSelf })),
  ).toBe(
    "Name at least one reviewer, reviewer team, or assignee to add or remove.",
  );
});

const assignBody = {
  kind: "githubPullRequest" as const,
  operation: "assign" as const,
  repo: "acme/app",
  pullNumber: 7,
  addReviewers: ["ann"],
  addAssignees: ["bob"],
  removeAssignees: ["cid"],
};

test("assign describes a failing step before naming the landed ones", async () => {
  const { calls } = answer(
    json({ html_url: "https://x/7" }, 201),
    json({ message: "Validation Failed" }, 422),
  );
  const describeError = vi.fn(() => "MAPPED");
  expect(
    await refusal(() => applyAssign(edgePort(), assignBody, { describeError })),
  ).toBe("MAPPED — already applied: request review: ann");
  expect(describeError).toHaveBeenCalledTimes(1);
  expect(calls()).toStrictEqual([
    [
      "POST",
      "/repos/acme/app/pulls/7/requested_reviewers",
      { reviewers: ["ann"] },
    ],
    ["POST", "/repos/acme/app/issues/7/assignees", { assignees: ["bob"] }],
  ]);
  // Without hooks the failing piece is the error's own message (Pandeck's).
  answer(json({ message: "Nope" }, 422));
  expect(await refusal(() => applyAssign(edgePort(), assignBody))).toMatch(
    /^GitHub API returned HTTP 422 for POST \/repos\/acme\/app\/pulls\/7\/requested_reviewers: /,
  );
});

test("assign stops before a later step without calling it a failed write", async () => {
  const { calls } = answer(json({ html_url: "https://x/7" }, 201));
  const describeError = vi.fn(() => "MAPPED");
  const stopBefore = vi.fn(() => "Out of time.");
  expect(
    await refusal(() =>
      applyAssign(edgePort(), assignBody, { describeError, stopBefore }),
    ),
  ).toBe("Out of time. — already applied: request review: ann");
  expect(describeError).not.toHaveBeenCalled();
  // Asked only between steps: the runner's fence covers the first write.
  expect(stopBefore).toHaveBeenCalledTimes(1);
  expect(calls()).toHaveLength(1);
});

test("assign without a stop applies every step in order", async () => {
  const { calls } = answer(
    json({}, 201),
    json({ html_url: "https://x/7" }, 201),
    json({ html_url: "https://x/other" }),
  );
  same(
    await applyAssign(edgePort(), assignBody, { stopBefore: () => undefined }),
    {
      resultSummary: "#7 — request review: ann; assign: bob; unassign: cid",
      resultUrl: "https://x/7",
    },
  );
  expect(calls().map(([method, path]) => `${method} ${path}`)).toStrictEqual([
    "POST /repos/acme/app/pulls/7/requested_reviewers",
    "POST /repos/acme/app/issues/7/assignees",
    "DELETE /repos/acme/app/issues/7/assignees",
  ]);
});

test("edit locks only the retarget and names it when the description fails", async () => {
  const events: string[] = [];
  const port = {
    ...edgePort(),
    async retargetPullRequest() {
      events.push("retarget");
    },
    async editPullRequestBody(): Promise<{ url?: string }> {
      events.push("body");
      throw new Error("HTTP 500 raw");
    },
  };
  async function lock<T>(what: string, run: () => Promise<T>): Promise<T> {
    events.push(`lock ${what}`);
    try {
      return await run();
    } finally {
      events.push("unlock");
    }
  }
  const b = { pullNumber: 7, base: "dev", prBody: "x" };
  expect(
    await refusal(() =>
      applyEdit(port, b, "https://x/pull/7", {
        lock,
        describeError: () => "MAPPED",
      }),
    ),
  ).toBe("MAPPED — already applied: Retargeted #7 onto dev");
  expect(events).toStrictEqual([
    "lock an approved base edit",
    "retarget",
    "unlock",
    "body",
  ]);
  // Without hooks: the error's own message, and no lock anywhere.
  expect(await refusal(() => applyEdit(port, b, "https://x/pull/7"))).toBe(
    "HTTP 500 raw — already applied: Retargeted #7 onto dev",
  );
  // A description alone that fails is just its own text.
  expect(
    await refusal(() => applyEdit(port, { pullNumber: 7, prBody: "x" }, "u")),
  ).toBe("HTTP 500 raw");
});

test("edit stops between the retarget and the description", async () => {
  const { calls } = answer(json({}));
  const describeError = vi.fn(() => "MAPPED");
  expect(
    await refusal(() =>
      applyEdit(
        edgePort(),
        { pullNumber: 7, base: "dev", prBody: "x" },
        "https://github.com/acme/app/pull/7",
        { describeError, stopBefore: () => "Out of time." },
      ),
    ),
  ).toBe("Out of time. — already applied: Retargeted #7 onto dev");
  expect(describeError).not.toHaveBeenCalled();
  expect(calls()).toStrictEqual([
    ["PATCH", "/repos/acme/app/pulls/7", { base: "dev" }],
  ]);
});

test("edit answers the pull link first, replaced by the edit's own", async () => {
  answer(json({}), json({ html_url: "https://x/7" }));
  same(
    await applyEdit(
      edgePort(),
      { pullNumber: 7, base: "dev", prBody: "x" },
      "https://github.com/acme/app/pull/7",
    ),
    {
      resultUrl: "https://x/7",
      resultSummary: "Retargeted #7 onto dev; Updated description on #7",
    },
  );
  answer(json({}));
  same(
    await applyEdit(
      edgePort(),
      { pullNumber: 7, base: "dev" },
      "https://github.com/acme/app/pull/7",
    ),
    {
      resultUrl: "https://github.com/acme/app/pull/7",
      resultSummary: "Retargeted #7 onto dev",
    },
  );
});

/** A port whose close answers `result`, recording the options it was given. */
function closingPort(result: PullRequestCloseResult) {
  const options: unknown[] = [];
  const port: PullRequestWritePort = {
    ...edgePort(),
    async closePullRequest(_n, given) {
      options.push(given);
      return result;
    },
  };
  return { port, options };
}

const closeBody = {
  pullNumber: 7,
  head: "feature",
  headSha: SHA,
  commentBody: "Why",
  deleteBranch: true,
};

test("close outcomes come from the provider result, never from text", async () => {
  const deleted = closingPort({
    number: 7,
    closed: true,
    headSha: SHA,
    commentUrl: "https://x/c",
    branchDeleted: true,
  });
  same(await applyClose(deleted.port, closeBody, "https://x/pull/7"), {
    resultSummary:
      "Closed #7 without merging. Posted the comment. Deleted feature.",
    resultUrl: "https://x/c",
    close: { closed: true, commentPosted: true, branchDeleted: true },
  });
  same(deleted.options, [
    { expectedHeadSha: SHA, comment: "Why", deleteBranch: true },
  ]);
  const kept = closingPort({
    number: 7,
    closed: true,
    headSha: SHA,
    branchDeleted: false,
    branchKeptReason: "another open pull request targets it.",
  });
  same(
    await applyClose(
      kept.port,
      { pullNumber: 7, head: "feature", headSha: SHA, deleteBranch: true },
      "https://x/pull/7",
    ),
    {
      resultSummary:
        "Closed #7 without merging. Warning: kept feature (another open pull request targets it).",
      resultUrl: "https://x/pull/7",
      close: { closed: true, commentPosted: false, branchDeleted: false },
    },
  );
  same(kept.options, [{ expectedHeadSha: SHA, deleteBranch: true }]);
  // Unconfirmed: `closed` is the result's false whatever the text says, and
  // an empty comment URL still means the comment was posted.
  const unconfirmed = closingPort({
    number: 7,
    closed: false,
    headSha: SHA,
    commentUrl: "",
    unconfirmedReason: "the close was sent but it still reads open.",
  });
  same(await applyClose(unconfirmed.port, closeBody, "https://x/pull/7"), {
    resultSummary:
      "Warning: sent the close for #7, but the close was sent but it still reads open. Posted the comment. Warning: kept feature (not deleted).",
    resultUrl: "https://x/pull/7",
    close: { closed: false, commentPosted: true, branchDeleted: false },
  });
  // The facts are the result's own fields, whatever reason accompanies them.
  const odd = closingPort({
    number: 7,
    closed: true,
    headSha: SHA,
    unconfirmedReason: "a stale reason.",
  });
  same(
    (
      await applyClose(
        odd.port,
        { pullNumber: 7, head: "feature", headSha: SHA },
        "https://x/pull/7",
      )
    ).close,
    { closed: true, commentPosted: false },
  );
  const silent = closingPort({ number: 7, closed: false, headSha: SHA });
  same(
    await applyClose(
      silent.port,
      { pullNumber: 7, head: "feature", headSha: SHA },
      "https://x/pull/7",
    ),
    {
      resultSummary:
        "Warning: sent the close for #7, but closure is unconfirmed.",
      resultUrl: "https://x/pull/7",
      close: { closed: false, commentPosted: false },
    },
  );
  // Not asked to delete: no `branchDeleted` at all.
  const plain = closingPort({ number: 7, closed: true, headSha: SHA });
  same(
    await applyClose(
      plain.port,
      { pullNumber: 7, head: "feature", headSha: SHA },
      "https://x/pull/7",
    ),
    {
      resultSummary: "Closed #7 without merging.",
      resultUrl: "https://x/pull/7",
      close: { closed: true, commentPosted: false },
    },
  );
  expect(
    await refusal(() =>
      applyClose(plain.port, { pullNumber: 7 }, "https://x/pull/7"),
    ),
  ).toBe("Close proposal is missing its pull-request number or bound head.");
});

test("close holds the lock around the whole provider close", async () => {
  const events: string[] = [];
  const port: PullRequestWritePort = {
    ...edgePort(),
    async closePullRequest() {
      events.push("close");
      return { number: 7, closed: true, headSha: SHA };
    },
  };
  await applyClose(port, closeBody, "u", {
    lock: async (what, run) => {
      events.push(`lock ${what}`);
      const result = await run();
      events.push("unlock");
      return result;
    },
  });
  expect(events).toStrictEqual(["lock an approved close", "close", "unlock"]);
});

test("the edge port's close prepares through one read and passes its hooks to the sequence", async () => {
  const { calls } = answer(
    json(pull("open")),
    json(pull("open")),
    json({ message: "Locked" }, 422),
  );
  same(await prepareClose(edgePort(), { number: 7, comment: " Why " }), {
    pullNumber: 7,
    head: "feature",
    base: "main",
    headSha: SHA,
    commentBody: "Why",
  });
  const describeError = vi.fn(() => "MAPPED");
  expect(
    await refusal(() =>
      applyClose(edgePort({ describeError }), closeBody, "u"),
    ),
  ).toBe(
    "The closing comment on pull request #7 could not be posted (MAPPED); nothing was closed.",
  );
  expect(calls()).toStrictEqual([
    ["GET", "/repos/acme/app/pulls/7", undefined],
    ["GET", "/repos/acme/app/pulls/7", undefined],
    ["POST", "/repos/acme/app/issues/7/comments", { body: "Why" }],
  ]);
  // A stop before the comment sends no write at all.
  const stopped = answer(json(pull("open")));
  expect(
    await refusal(() =>
      applyClose(
        edgePort({ stopBefore: () => "Out of time." }),
        closeBody,
        "u",
      ),
    ),
  ).toBe("Out of time.");
  expect(stopped.calls()).toStrictEqual([
    ["GET", "/repos/acme/app/pulls/7", undefined],
  ]);
});
