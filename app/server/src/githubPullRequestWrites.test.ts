import { afterEach, expect, test, vi } from "vitest";
import { GithubHttpError, type GithubTokenConfig } from "./githubClient.ts";
import {
  GithubMutationError,
  GithubWriteGraphqlError,
  GithubWriteHttpError,
} from "./githubMutationErrors.ts";
import {
  applyMarkReady,
  applyReviewThreadResolution,
  commentPullRequest,
  createPullRequest,
  editPullRequestBody,
  githubOpenPullsTargeting,
  githubPullRequestState,
  prepareMarkReady,
  prepareReviewThreadResolution,
  readPullRequest,
  readPullRequestBody,
  replyToReviewComment,
  retargetPullRequest,
  reviewCommentBody,
  submitPullRequestReview,
  updateAssignees,
  updateReviewers,
} from "./githubPullRequestWrites.ts";

const config: GithubTokenConfig = {
  token: "fake-pr-write-token",
  apiBaseUrl: "https://api.github.com",
  stateless: true,
};
const ref = { owner: "acme", repo: "app" };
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
const UNRESOLVE =
  "mutation($threadId: ID!) { unresolveReviewThread(input: {threadId: $threadId}) { thread { id isResolved } } }";

/** Answer each request in order; record method, path with query, parsed body and signal. */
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
    signals: () => fetch.mock.calls.map(([, init]) => init.signal),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("each write and read sends today's request and returns today's result", async () => {
  const pull = {
    number: 12,
    title: "Add it",
    html_url: "https://github.com/acme/app/pull/12",
    state: "open",
  };
  const { calls } = answer(
    json(pull, 201),
    json({}),
    json({ body: null }),
    json({ html_url: "https://github.com/acme/app/pull/12" }),
    json({ html_url: "https://github.com/acme/app/pull/12#review" }),
    json({ html_url: "https://github.com/acme/app/pull/12#comment" }),
    json({ html_url: "" }),
    json({}),
    json({ html_url: "https://github.com/acme/app/pull/12" }),
    json([{ number: 13 }, { number: 14 }]),
  );
  expect(
    await createPullRequest(config, ref, {
      title: "Add it",
      head: "feature",
      base: "main",
      draft: true,
    }),
  ).toStrictEqual(pull);
  expect(await retargetPullRequest(config, ref, 12, "release")).toBeUndefined();
  expect(await readPullRequestBody(config, ref, 12)).toBe("");
  expect(await editPullRequestBody(config, ref, 12, "New body")).toStrictEqual({
    url: "https://github.com/acme/app/pull/12",
  });
  expect(
    await submitPullRequestReview(config, ref, 12, {
      event: "REQUEST_CHANGES",
      body: "Please fix",
      comments: [
        { path: "a.ts", line: 3, body: "Here" },
        {
          path: "b.ts",
          line: 9,
          side: "LEFT",
          body: "Try",
          suggestion: "const x = 1;",
        },
      ],
    }),
  ).toStrictEqual({ url: "https://github.com/acme/app/pull/12#review" });
  expect(await commentPullRequest(config, ref, 12, "Hello")).toStrictEqual({
    url: "https://github.com/acme/app/pull/12#comment",
  });
  // An explicit empty URL is kept; an absent one is absent.
  expect(
    await replyToReviewComment(config, ref, 12, 991, "Thanks"),
  ).toStrictEqual({ url: "" });
  expect(
    await updateReviewers(config, ref, 12, {
      action: "remove",
      users: ["octo"],
      teams: ["core"],
    }),
  ).toStrictEqual({});
  expect(
    await updateAssignees(config, ref, 12, { action: "add", names: ["octo"] }),
  ).toStrictEqual({ url: "https://github.com/acme/app/pull/12" });
  expect(
    await githubOpenPullsTargeting(config, ref, "feature/x"),
  ).toStrictEqual([13, 14]);
  expect(calls()).toStrictEqual([
    [
      "POST",
      "/repos/acme/app/pulls",
      { title: "Add it", body: "", head: "feature", base: "main", draft: true },
    ],
    ["PATCH", "/repos/acme/app/pulls/12", { base: "release" }],
    ["GET", "/repos/acme/app/pulls/12", undefined],
    ["PATCH", "/repos/acme/app/pulls/12", { body: "New body" }],
    [
      "POST",
      "/repos/acme/app/pulls/12/reviews",
      {
        event: "REQUEST_CHANGES",
        body: "Please fix",
        comments: [
          { path: "a.ts", line: 3, side: "RIGHT", body: "Here" },
          {
            path: "b.ts",
            line: 9,
            side: "LEFT",
            body: "Try\n\n```suggestion\nconst x = 1;\n```",
          },
        ],
      },
    ],
    ["POST", "/repos/acme/app/issues/12/comments", { body: "Hello" }],
    [
      "POST",
      "/repos/acme/app/pulls/12/comments/991/replies",
      { body: "Thanks" },
    ],
    [
      "DELETE",
      "/repos/acme/app/pulls/12/requested_reviewers",
      { reviewers: ["octo"], team_reviewers: ["core"] },
    ],
    ["POST", "/repos/acme/app/issues/12/assignees", { assignees: ["octo"] }],
    [
      "GET",
      "/repos/acme/app/pulls?state=open&base=feature%2Fx&per_page=10",
      undefined,
    ],
  ]);
});

test("a summary-only review sends neither an empty body nor comments", async () => {
  const { calls } = answer(json({}));
  expect(await submitPullRequestReview(config, ref, 3, {})).toStrictEqual({});
  expect(calls()).toStrictEqual([
    ["POST", "/repos/acme/app/pulls/3/reviews", { event: "COMMENT" }],
  ]);
  expect(reviewCommentBody({ body: "Plain" })).toBe("Plain");
});

test("the pull read maps state once, and answers null for an empty body", async () => {
  answer(
    json({
      number: 5,
      title: "T",
      html_url: "u",
      state: "closed",
      merged_at: "2026-01-01T00:00:00Z",
      mergeable: null,
      draft: true,
      head: { ref: "feature", sha: "abc" },
      base: { ref: "main" },
    }),
    new Response("null", { status: 200 }),
  );
  const pull = await readPullRequest(config, ref, 5);
  expect(githubPullRequestState(pull!)).toStrictEqual({
    number: 5,
    state: "merged",
    merged: true,
    mergeable: null,
    draft: true,
    headSha: "abc",
    headBranch: "feature",
    baseBranch: "main",
  });
  expect(await readPullRequest(config, ref, 5)).toBeNull();
});

test.each([undefined, "future-state", 23])(
  "GitHub detail refuses lifecycle %s",
  async (state) => {
    answer(
      json({ number: 5, title: "T", html_url: "u", state, merged: false }),
    );
    const pull = await readPullRequest(config, ref, 5);
    expect(() => githubPullRequestState(pull!)).toThrow(
      expect.objectContaining({ name: "PullRequestStateUnknownError" }),
    );
  },
);

test("only a write's own HTTP rejection is typed; the message is unchanged", async () => {
  const upstream = {
    message: "Validation failed",
    errors: [{ message: "No" }],
  };
  const writes: Array<[string, () => Promise<unknown>]> = [
    [
      "POST /repos/acme/app/pulls",
      () =>
        createPullRequest(config, ref, { title: "T", head: "h", base: "b" }),
    ],
    [
      "PATCH /repos/acme/app/pulls/4",
      () => retargetPullRequest(config, ref, 4, "b"),
    ],
    [
      "PATCH /repos/acme/app/pulls/4",
      () => editPullRequestBody(config, ref, 4, "x"),
    ],
    [
      "POST /repos/acme/app/pulls/4/reviews",
      () => submitPullRequestReview(config, ref, 4, {}),
    ],
    [
      "POST /repos/acme/app/issues/4/comments",
      () => commentPullRequest(config, ref, 4, "x"),
    ],
    [
      "POST /repos/acme/app/pulls/4/comments/8/replies",
      () => replyToReviewComment(config, ref, 4, 8, "x"),
    ],
    [
      "POST /repos/acme/app/pulls/4/requested_reviewers",
      () => updateReviewers(config, ref, 4, { action: "add", users: ["o"] }),
    ],
    [
      "DELETE /repos/acme/app/issues/4/assignees",
      () => updateAssignees(config, ref, 4, { action: "remove", names: ["o"] }),
    ],
  ];
  for (const [request, send] of writes) {
    answer(json(upstream, 422));
    const error = await send().catch((failure: unknown) => failure);
    expect(error, request).toBeInstanceOf(GithubWriteHttpError);
    expect(error, request).toMatchObject({
      status: 422,
      reasons: ["Validation failed", "No"],
      message: `GitHub API returned HTTP 422 for ${request}: ${JSON.stringify(upstream)}`,
    });
  }
  const reads: Array<[string, () => Promise<unknown>]> = [
    ["GET /repos/acme/app/pulls/4", () => readPullRequest(config, ref, 4)],
    ["GET /repos/acme/app/pulls/4", () => readPullRequestBody(config, ref, 4)],
    ["GET /repos/acme/app/pulls/4", () => prepareMarkReady(config, ref, 4)],
    // The client's message names the path without its query.
    [
      "GET /repos/acme/app/pulls",
      () => githubOpenPullsTargeting(config, ref, "b"),
    ],
  ];
  for (const [request, read] of reads) {
    answer(json(upstream, 422));
    const error = await read().catch((failure: unknown) => failure);
    expect(error, request).toBeInstanceOf(GithubHttpError);
    expect(error, request).not.toBeInstanceOf(GithubWriteHttpError);
    expect(error, request).toHaveProperty(
      "message",
      `GitHub API returned HTTP 422 for ${request}: ${JSON.stringify(upstream)}`,
    );
  }
});

test("ready splits into a read and one POST; the POST alone carries typed rejections", async () => {
  const { calls } = answer(
    json({ number: 7, title: "Old", node_id: "PR_7", draft: true }),
    json({ data: { markPullRequestReadyForReview: { pullRequest: {} } } }),
  );
  const target = await prepareMarkReady(config, ref, 7);
  expect(target).toStrictEqual({ nodeId: "PR_7", draft: true, title: "Old" });
  expect(await applyMarkReady(config, 7, target)).toStrictEqual({
    title: "Old",
  });
  expect(calls()).toStrictEqual([
    ["GET", "/repos/acme/app/pulls/7", undefined],
    ["POST", "/graphql", { query: MARK_READY, variables: { id: "PR_7" } }],
  ]);

  // HTTP rejection of the POST: typed, today's message, parsed reasons.
  answer(json({ message: "Must have admin rights" }, 422));
  const http = await applyMarkReady(config, 7, target).catch(
    (failure: unknown) => failure,
  );
  expect(http).toBeInstanceOf(GithubWriteHttpError);
  expect(http).toMatchObject({
    status: 422,
    reasons: ["Must have admin rights"],
    message:
      'GitHub API returned HTTP 422 for POST /graphql: {"message":"Must have admin rights"}',
  });

  // GraphQL errors in a 200: typed, today's composed message, the reasons.
  answer(
    json({
      errors: [{ message: "Not a draft" }, {}, { message: "Locked" }],
    }),
  );
  const graphql = await applyMarkReady(config, 7, target).catch(
    (failure: unknown) => failure,
  );
  expect(graphql).toBeInstanceOf(GithubWriteGraphqlError);
  expect(graphql).toMatchObject({
    message: "GitHub could not mark pull request #7 ready: Not a draft; Locked",
    reasons: ["Not a draft", "Locked"],
  });

  // No pull request in a 200 answer: own text, not an upstream rejection.
  answer(json({ data: { markPullRequestReadyForReview: null } }));
  const unconfirmed = await applyMarkReady(config, 7, target).catch(
    (failure: unknown) => failure,
  );
  expect(unconfirmed).toBeInstanceOf(GithubMutationError);
  expect(unconfirmed).toHaveProperty(
    "message",
    "GitHub did not confirm pull request #7 was marked ready.",
  );

  answer(json({ number: 7, title: "Old", draft: true }));
  const nodeless = await prepareMarkReady(config, ref, 7).catch(
    (failure: unknown) => failure,
  );
  expect(nodeless).toBeInstanceOf(GithubMutationError);
  expect(nodeless).toHaveProperty(
    "message",
    "GitHub pull request #7 has no GraphQL node id.",
  );

  // A non-draft is reported by prepare; applying is the caller's choice.
  answer(json({ number: 7, title: "Old", node_id: "PR_7" }));
  expect(await prepareMarkReady(config, ref, 7)).toStrictEqual({
    nodeId: "PR_7",
    draft: false,
    title: "Old",
  });
});

test("thread resolution splits into a checked read and one mutation", async () => {
  const node = (isResolved: boolean, number = 12, nameWithOwner = "Acme/App") =>
    json({
      data: {
        node: {
          __typename: "PullRequestReviewThread",
          id: "PRRT_1",
          isResolved,
          pullRequest: { number, repository: { nameWithOwner } },
        },
      },
    });
  const { calls } = answer(
    node(false),
    json({
      data: {
        resolveReviewThread: { thread: { id: "PRRT_1", isResolved: true } },
      },
    }),
    node(true),
    node(true),
    json({
      data: {
        unresolveReviewThread: { thread: { id: "PRRT_1", isResolved: false } },
      },
    }),
  );
  expect(
    await prepareReviewThreadResolution(config, ref, 12, "PRRT_1", true),
  ).toStrictEqual({ threadId: "PRRT_1", alreadyInState: false });
  await applyReviewThreadResolution(config, "PRRT_1", true);
  expect(
    await prepareReviewThreadResolution(config, ref, 12, "PRRT_1", true),
  ).toStrictEqual({ threadId: "PRRT_1", alreadyInState: true });
  expect(
    await prepareReviewThreadResolution(config, ref, 12, "PRRT_1", false),
  ).toStrictEqual({ threadId: "PRRT_1", alreadyInState: false });
  await applyReviewThreadResolution(config, "PRRT_1", false);
  const read = [
    "POST",
    "/graphql",
    {
      query: REVIEW_THREAD_OF,
      variables: { id: "PRRT_1" },
    },
  ];
  expect(calls()).toStrictEqual([
    read,
    ["POST", "/graphql", { query: RESOLVE, variables: { threadId: "PRRT_1" } }],
    read,
    read,
    [
      "POST",
      "/graphql",
      { query: UNRESOLVE, variables: { threadId: "PRRT_1" } },
    ],
  ]);
});

test("thread resolution refuses with today's texts, as own refusals", async () => {
  const refusals: Array<[() => Promise<unknown>, string]> = [
    [
      () => prepareReviewThreadResolution(config, ref, 0, "PRRT_1", true),
      "number must be a valid pull-request number.",
    ],
    [
      () => prepareReviewThreadResolution(config, ref, 3, " ", true),
      "threadId must be a non-empty review-thread id.",
    ],
    [
      () =>
        prepareReviewThreadResolution(
          config,
          ref,
          3,
          "PRRT_1",
          "yes" as unknown as boolean,
        ),
      "resolved must be a boolean.",
    ],
  ];
  const { calls } = answer();
  for (const [prepare, message] of refusals) {
    const error = await prepare().catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(GithubMutationError);
    expect(error).toHaveProperty("message", message);
  }
  expect(calls()).toStrictEqual([]);

  answer(
    json({
      data: {
        node: {
          __typename: "PullRequestReviewThread",
          id: "PRRT_1",
          isResolved: false,
          pullRequest: { number: 4, repository: { nameWithOwner: "acme/app" } },
        },
      },
    }),
  );
  const foreign = await prepareReviewThreadResolution(
    config,
    ref,
    3,
    "PRRT_1",
    true,
  ).catch((failure: unknown) => failure);
  expect(foreign).toBeInstanceOf(GithubMutationError);
  expect(foreign).toHaveProperty(
    "message",
    "Review thread does not belong to pull request acme/app#3, or is unavailable.",
  );

  // The read's GraphQL failure is not a write rejection.
  answer(json({ errors: [{ message: "Could not resolve to a node" }] }));
  const unreadable = await prepareReviewThreadResolution(
    config,
    ref,
    3,
    "PRRT_1",
    true,
  ).catch((failure: unknown) => failure);
  expect(unreadable).not.toBeInstanceOf(GithubWriteGraphqlError);
  expect(unreadable).toHaveProperty(
    "message",
    "GitHub GraphQL query failed: Could not resolve to a node",
  );

  answer(json({ errors: [{ message: "Not allowed" }] }));
  const rejected = await applyReviewThreadResolution(
    config,
    "PRRT_1",
    true,
  ).catch((failure: unknown) => failure);
  expect(rejected).toBeInstanceOf(GithubWriteGraphqlError);
  expect(rejected).toMatchObject({
    message: "GitHub GraphQL query failed: Not allowed",
    reasons: ["Not allowed"],
  });

  answer(
    json({
      data: {
        resolveReviewThread: { thread: { id: "PRRT_1", isResolved: false } },
      },
    }),
  );
  const unconfirmed = await applyReviewThreadResolution(
    config,
    "PRRT_1",
    true,
  ).catch((failure: unknown) => failure);
  expect(unconfirmed).toBeInstanceOf(GithubMutationError);
  expect(unconfirmed).toHaveProperty(
    "message",
    "GitHub did not confirm the requested review-thread state; read the thread again before retrying.",
  );
});

test("every request gets a fresh 8-second timeout that also follows the caller's cancellation", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const parent = new AbortController();
  const { signals } = answer(
    json({ number: 7, title: "Old", node_id: "PR_7", draft: true }),
    json({ data: { markPullRequestReadyForReview: { pullRequest: {} } } }),
    json({}),
    json({}),
  );
  const target = await prepareMarkReady(config, ref, 7, parent.signal);
  await applyMarkReady(config, 7, target, parent.signal);
  await retargetPullRequest(config, ref, 7, "main", parent.signal);
  await commentPullRequest(config, ref, 7, "x", parent.signal);
  expect(timeout.mock.calls).toStrictEqual([
    [8_000],
    [8_000],
    [8_000],
    [8_000],
  ]);
  const sent = signals();
  expect(new Set(sent).size).toBe(4);
  expect(sent.some((signal) => signal?.aborted)).toBe(false);
  parent.abort();
  expect(sent.every((signal) => signal?.aborted)).toBe(true);
});

test("a cancelled write meets its cancelled signal in the request and is not a typed rejection", async () => {
  const parent = new AbortController();
  parent.abort();
  // Like a real fetch, the request refuses a cancelled signal before sending.
  const fetch = vi.fn(async (_url: URL, init: RequestInit) => {
    init.signal?.throwIfAborted();
    return json({});
  });
  vi.stubGlobal("fetch", fetch);
  const error = await commentPullRequest(
    config,
    ref,
    7,
    "x",
    parent.signal,
  ).catch((failure: unknown) => failure);
  expect(error).toHaveProperty("name", "AbortError");
  expect(error).not.toBeInstanceOf(GithubWriteHttpError);
  // Pandeck's provider always handed the cancelled signal to the request
  // (`tools/pullRequestReviewPort.test.ts` pins one call); it is not dropped
  // before it.
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true);
});
