import { afterEach, expect, test, vi } from "vitest";
import { GithubHttpError, type GithubTokenConfig } from "./githubClient.ts";
import {
  GithubMutationError,
  GithubWriteGraphqlError,
  GithubWriteHttpError,
} from "./githubMutationErrors.ts";
import { githubClosePullRequest } from "./githubPullRequestWrites.ts";
import {
  closePullRequestWith,
  deleteFinishedHeadBranch,
  type BranchDeletionOutcome,
  type CloseSteps,
} from "./pullRequestCloseSequence.ts";

const SHA = "a".repeat(40);
const MOVED = "b".repeat(40);
const STOP = "Stopped: out of time.";
const ref = { owner: "acme", repo: "app" };

interface Pull {
  state?: string;
  merged?: boolean;
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
}
const openPull = (sha = SHA): Pull => ({
  state: "open",
  head: { ref: "feature", sha, repo: { full_name: "acme/app" } },
});
const closedPull: Pull = { ...openPull(), state: "closed" };

/** Provider steps answering from a script, logging each call in order. */
function scripted(
  log: string[],
  script: {
    reads: Array<Pull | Error>;
    comment?: { url?: string } | Error;
    close?: Error;
    headedBy?: number[] | Error;
    targeting?: number[] | Error;
    remove?: BranchDeletionOutcome;
  },
): CloseSteps<Pull> {
  const settle = <T>(value: T | Error): T => {
    if (value instanceof Error) throw value;
    return value;
  };
  return {
    async read() {
      log.push("read");
      return settle(script.reads.shift() ?? new Error("Unexpected read"));
    },
    async postComment(body) {
      log.push(`comment ${body}`);
      return settle(script.comment ?? {});
    },
    async close() {
      log.push("close");
      if (script.close) throw script.close;
    },
    state: (pull) => ({
      state: pull?.state ?? "",
      merged: pull?.merged === true,
      headSha: pull?.head?.sha ?? "",
    }),
    async openPullsHeadedBy(branch) {
      log.push(`headed ${branch}`);
      return settle(script.headedBy ?? []);
    },
    async openPullsTargeting(branch) {
      log.push(`targeting ${branch}`);
      return settle(script.targeting ?? []);
    },
    async removeBranch(branch, headSha) {
      log.push(`remove ${branch} ${headSha}`);
      return script.remove ?? { branchDeleted: true };
    },
  };
}

/** A `stopBefore` that logs each check and answers from `answers` in turn. */
function stops(log: string[], ...answers: Array<string | undefined>) {
  return () => {
    log.push("stop?");
    return answers.shift();
  };
}

/** Marks every described piece, so a raw message embedded unmapped shows. */
const describeError = (error: unknown) =>
  `[${error instanceof Error ? error.constructor.name : typeof error}]`;

async function failure(promise: Promise<unknown>) {
  return promise.then(
    (value) => {
      throw new Error(`expected a refusal, got ${JSON.stringify(value)}`);
    },
    (error: unknown) => error,
  );
}

test("without hooks the order is today's: proof, comment, proof, close, confirm, dependents, delete", async () => {
  const log: string[] = [];
  const result = await closePullRequestWith(
    7,
    { expectedHeadSha: SHA, comment: " Why ", deleteBranch: true },
    ref,
    scripted(log, {
      reads: [openPull(), openPull(), closedPull],
      comment: { url: "https://example.test/c" },
    }),
  );
  expect(log).toStrictEqual([
    "read",
    "comment Why",
    "read",
    "close",
    "read",
    "headed feature",
    "targeting feature",
    `remove feature ${SHA}`,
  ]);
  expect(result).toStrictEqual({
    number: 7,
    closed: true,
    headSha: SHA,
    commentUrl: "https://example.test/c",
    branchDeleted: true,
  });
});

test("the default description is the error's own message, as Pandeck shows it", async () => {
  const comment = await failure(
    closePullRequestWith(
      7,
      { expectedHeadSha: SHA, comment: "Why" },
      ref,
      scripted([], {
        reads: [openPull()],
        comment: new Error("GitHub API returned HTTP 422 for POST /x: {}"),
      }),
    ),
  );
  expect(comment).toBeInstanceOf(GithubMutationError);
  expect(comment).toHaveProperty(
    "message",
    "The closing comment on pull request #7 could not be posted (GitHub API returned HTTP 422 for POST /x: {}); nothing was closed.",
  );
  expect(
    await closePullRequestWith(
      7,
      { expectedHeadSha: SHA, deleteBranch: true },
      ref,
      scripted([], {
        reads: [openPull(), closedPull],
        headedBy: new Error("list failed"),
      }),
    ),
  ).toStrictEqual({
    number: 7,
    closed: true,
    headSha: SHA,
    branchDeleted: false,
    branchKeptReason:
      "whether another open pull request uses it as head could not be checked (list failed)",
  });
  expect(
    await deleteFinishedHeadBranch(
      "feature",
      async () => {
        throw new Error("base list failed");
      },
      async () => ({ branchDeleted: true }),
    ),
  ).toStrictEqual({
    branchDeleted: false,
    branchKeptReason:
      "whether another open pull request targets it could not be checked (base list failed)",
  });
});

test("every failure the sequence embeds passes describeError first", async () => {
  const raw = () => new Error("RAW upstream text");
  const hooks = { describeError };

  const comment = await failure(
    closePullRequestWith(
      7,
      { expectedHeadSha: SHA, comment: "Why" },
      ref,
      scripted([], { reads: [openPull()], comment: raw() }),
      hooks,
    ),
  );
  expect(comment).toHaveProperty(
    "message",
    "The closing comment on pull request #7 could not be posted ([Error]); nothing was closed.",
  );

  const reproofRead = await failure(
    closePullRequestWith(
      7,
      { expectedHeadSha: SHA, comment: "Why" },
      ref,
      scripted([], { reads: [openPull(), raw()], comment: { url: "u" } }),
      hooks,
    ),
  );
  expect(reproofRead).toBeInstanceOf(GithubMutationError);
  expect(reproofRead).toHaveProperty(
    "message",
    "[Error] The closing comment was already posted (u).",
  );

  // Its own refusal also passes the describer (the edge vets own text too).
  const reproofMoved = await failure(
    closePullRequestWith(
      7,
      { expectedHeadSha: SHA, comment: "Why" },
      ref,
      scripted([], { reads: [openPull(), openPull(MOVED)], comment: {} }),
      hooks,
    ),
  );
  expect(reproofMoved).toHaveProperty(
    "message",
    "[GithubMutationError] The closing comment was already posted.",
  );

  const refused = await failure(
    closePullRequestWith(
      7,
      { expectedHeadSha: SHA },
      ref,
      scripted([], { reads: [openPull(), openPull()], close: raw() }),
      hooks,
    ),
  );
  expect(refused).toBeInstanceOf(GithubMutationError);
  expect(refused).toHaveProperty(
    "message",
    "[Error] Pull request #7 is still open.",
  );

  expect(
    await closePullRequestWith(
      7,
      { expectedHeadSha: SHA, deleteBranch: true },
      ref,
      scripted([], { reads: [openPull(), raw()], close: raw() }),
      hooks,
    ),
  ).toStrictEqual({
    number: 7,
    closed: false,
    headSha: SHA,
    unconfirmedReason:
      "the close request failed ([Error]) and whether it landed could not be confirmed ([Error]).",
    branchDeleted: false,
    branchKeptReason: "closure was not confirmed",
  });
  expect(
    await closePullRequestWith(
      7,
      { expectedHeadSha: SHA },
      ref,
      scripted([], { reads: [openPull(), raw()] }),
      hooks,
    ),
  ).toStrictEqual({
    number: 7,
    closed: false,
    headSha: SHA,
    unconfirmedReason:
      "the close was sent but its state could not be confirmed ([Error]).",
  });
  expect(
    await closePullRequestWith(
      7,
      { expectedHeadSha: SHA, deleteBranch: true },
      ref,
      scripted([], { reads: [openPull(), closedPull], headedBy: raw() }),
      hooks,
    ),
  ).toMatchObject({
    branchDeleted: false,
    branchKeptReason:
      "whether another open pull request uses it as head could not be checked ([Error])",
  });
  expect(
    await closePullRequestWith(
      7,
      { expectedHeadSha: SHA, deleteBranch: true },
      ref,
      scripted([], { reads: [openPull(), closedPull], targeting: raw() }),
      hooks,
    ),
  ).toMatchObject({
    branchDeleted: false,
    branchKeptReason:
      "whether another open pull request targets it could not be checked ([Error])",
  });
});

test("the sequence's own refusals are own text", async () => {
  for (const [pull, message] of [
    [
      openPull(MOVED),
      `Pull request #7 head moved from ${SHA} to ${MOVED}; nothing was closed.`,
    ],
    [{ ...openPull(), merged: true }, "Pull request #7 is already merged."],
    [closedPull, "Pull request #7 is closed; nothing was closed."],
  ] as const) {
    const error = await failure(
      closePullRequestWith(
        7,
        { expectedHeadSha: SHA },
        ref,
        scripted([], { reads: [pull] }),
      ),
    );
    expect(error).toBeInstanceOf(GithubMutationError);
    expect(error).toHaveProperty("message", message);
  }
});

test("a stop before the comment refuses after the proof, with nothing written", async () => {
  const log: string[] = [];
  const describe = vi.fn(describeError);
  const error = await failure(
    closePullRequestWith(
      7,
      { expectedHeadSha: SHA, comment: "Why", deleteBranch: true },
      ref,
      scripted(log, { reads: [openPull()] }),
      { describeError: describe, stopBefore: stops(log, STOP) },
    ),
  );
  expect(error).toBeInstanceOf(GithubMutationError);
  expect(error).toHaveProperty("message", STOP);
  expect(describe).not.toHaveBeenCalled();
  expect(log).toStrictEqual(["read", "stop?"]);
});

test("a stop before the close refuses after the proof when there is no comment", async () => {
  const log: string[] = [];
  const error = await failure(
    closePullRequestWith(
      7,
      { expectedHeadSha: SHA },
      ref,
      scripted(log, { reads: [openPull()] }),
      { describeError, stopBefore: stops(log, STOP) },
    ),
  );
  expect(error).toBeInstanceOf(GithubMutationError);
  expect(error).toHaveProperty("message", STOP);
  expect(log).toStrictEqual(["read", "stop?"]);
});

test("a stop after the re-proof refuses the close and names the posted comment", async () => {
  const log: string[] = [];
  const describe = vi.fn(describeError);
  const error = await failure(
    closePullRequestWith(
      7,
      { expectedHeadSha: SHA, comment: "Why" },
      ref,
      scripted(log, {
        reads: [openPull(), openPull()],
        comment: { url: "https://example.test/c" },
      }),
      { describeError: describe, stopBefore: stops(log, undefined, STOP) },
    ),
  );
  expect(error).toBeInstanceOf(GithubMutationError);
  expect(error).toHaveProperty(
    "message",
    `${STOP} The closing comment was already posted (https://example.test/c).`,
  );
  expect(describe).not.toHaveBeenCalled();
  expect(log).toStrictEqual(["read", "stop?", "comment Why", "read", "stop?"]);
});

test("projectUrl vets the comment URL before any text: a dropped URL still counts as posted", async () => {
  const projectUrl = vi.fn((): string | undefined => undefined);
  const refusal = await failure(
    closePullRequestWith(
      7,
      { expectedHeadSha: SHA, comment: "Why" },
      ref,
      scripted([], {
        reads: [openPull(), openPull(MOVED)],
        comment: { url: "https://outside.example/c" },
      }),
      { describeError, projectUrl },
    ),
  );
  expect(refusal).toHaveProperty(
    "message",
    // The describer marks the re-proof's refusal; the note follows it.
    "[GithubMutationError] The closing comment was already posted.",
  );
  expect(projectUrl.mock.calls).toStrictEqual([["https://outside.example/c"]]);
  const closed = await closePullRequestWith(
    7,
    { expectedHeadSha: SHA, comment: "Why" },
    ref,
    scripted([], {
      reads: [openPull(), openPull(), closedPull],
      comment: { url: "https://outside.example/c" },
    }),
    { describeError, projectUrl },
  );
  expect(closed).toMatchObject({ closed: true, commentUrl: "" });
});

test("projectUrl's answer is the URL every text and the result carry", async () => {
  const log: string[] = [];
  const projectUrl = (url: string) => `${url}#vetted`;
  const error = await failure(
    closePullRequestWith(
      7,
      { expectedHeadSha: SHA, comment: "Why" },
      ref,
      scripted(log, {
        reads: [openPull(), openPull()],
        comment: { url: "https://github.com/acme/app/pull/7#c" },
      }),
      { describeError, projectUrl, stopBefore: stops(log, undefined, STOP) },
    ),
  );
  expect(error).toHaveProperty(
    "message",
    `${STOP} The closing comment was already posted (https://github.com/acme/app/pull/7#c#vetted).`,
  );
  expect(log).toStrictEqual(["read", "stop?", "comment Why", "read", "stop?"]);
  // A comment answer without a URL is not projected and still counts as posted.
  const quiet = vi.fn(projectUrl);
  await expect(
    closePullRequestWith(
      7,
      { expectedHeadSha: SHA, comment: "Why" },
      ref,
      scripted([], { reads: [openPull(), openPull(), closedPull] }),
      { describeError, projectUrl: quiet },
    ),
  ).resolves.toMatchObject({ closed: true, commentUrl: "" });
  expect(quiet).not.toHaveBeenCalled();
});

test("a stop before the deletion keeps the branch of a confirmed close", async () => {
  const log: string[] = [];
  const result = await closePullRequestWith(
    7,
    { expectedHeadSha: SHA, deleteBranch: true },
    ref,
    scripted(log, { reads: [openPull(), closedPull] }),
    { describeError, stopBefore: stops(log, undefined, STOP) },
  );
  expect(result).toStrictEqual({
    number: 7,
    closed: true,
    headSha: SHA,
    branchDeleted: false,
    branchKeptReason:
      "the call ran out of time before the branch could be deleted",
  });
  expect(log).toStrictEqual([
    "read",
    "stop?",
    "close",
    "read",
    "headed feature",
    "targeting feature",
    "stop?",
  ]);
});

test("with a stop that never fires, every write is preceded by its check", async () => {
  const log: string[] = [];
  await closePullRequestWith(
    7,
    { expectedHeadSha: SHA, comment: "Why", deleteBranch: true },
    ref,
    scripted(log, { reads: [openPull(), openPull(), closedPull] }),
    { describeError, stopBefore: stops(log) },
  );
  expect(log).toStrictEqual([
    "read",
    "stop?",
    "comment Why",
    "read",
    "stop?",
    "close",
    "read",
    "headed feature",
    "targeting feature",
    "stop?",
    `remove feature ${SHA}`,
  ]);
});

/* -------------------- GitHub's steps, through fetch -------------------- */

const config: GithubTokenConfig = {
  token: "fake-close-token",
  apiBaseUrl: "https://api.github.com",
  stateless: true,
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });
const DELETE_REF =
  "mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }";
const githubPull = (state: string, sha = SHA) => ({
  number: 7,
  title: "T",
  html_url: "https://github.com/acme/app/pull/7",
  state,
  head: {
    ref: "feature",
    sha,
    repo: { full_name: "acme/app", node_id: "R_1" },
  },
});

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

afterEach(() => vi.unstubAllGlobals());

const PROOF = ["GET", "/repos/acme/app/pulls/7", undefined];
const HEADED = [
  "GET",
  "/repos/acme/app/pulls?state=open&head=acme%3Afeature&per_page=10",
  undefined,
];
const TARGETING = [
  "GET",
  "/repos/acme/app/pulls?state=open&base=feature&per_page=10",
  undefined,
];

test("GitHub's close sends today's requests, each under its own signal", async () => {
  const parent = new AbortController();
  const { calls, signals } = answer(
    json(githubPull("open")),
    json({ html_url: "https://github.com/acme/app/pull/7#c" }, 201),
    json(githubPull("open")),
    json(githubPull("closed")),
    json(githubPull("closed")),
    json([
      { number: 7, head: { ref: "feature", repo: { full_name: "acme/app" } } },
    ]),
    json([]),
    json({ data: { updateRefs: { clientMutationId: null } } }),
  );
  expect(
    await githubClosePullRequest(
      config,
      ref,
      7,
      { expectedHeadSha: SHA, comment: "Why", deleteBranch: true },
      {},
      parent.signal,
    ),
  ).toStrictEqual({
    number: 7,
    closed: true,
    headSha: SHA,
    commentUrl: "https://github.com/acme/app/pull/7#c",
    branchDeleted: true,
  });
  expect(calls()).toStrictEqual([
    PROOF,
    ["POST", "/repos/acme/app/issues/7/comments", { body: "Why" }],
    PROOF,
    ["PATCH", "/repos/acme/app/pulls/7", { state: "closed" }],
    PROOF,
    HEADED,
    TARGETING,
    [
      "POST",
      "/graphql",
      {
        query: DELETE_REF,
        variables: {
          input: {
            repositoryId: "R_1",
            refUpdates: [
              {
                name: "refs/heads/feature",
                beforeOid: SHA,
                afterOid: "0".repeat(40),
                force: true,
              },
            ],
          },
        },
      },
    ],
  ]);
  const sent = signals();
  expect(new Set(sent).size).toBe(sent.length);
  parent.abort();
  expect(sent.every((signal) => signal?.aborted)).toBe(true);
});

test("GitHub's write rejections reach the describer typed; its reads do not", async () => {
  const seen: unknown[] = [];
  const hooks = {
    describeError: (error: unknown) => {
      seen.push(error);
      return "MAPPED";
    },
  };
  answer(json(githubPull("open")), json({ message: "Comment refused" }, 422));
  expect(
    await failure(
      githubClosePullRequest(
        config,
        ref,
        7,
        { expectedHeadSha: SHA, comment: "Why" },
        hooks,
      ),
    ),
  ).toHaveProperty(
    "message",
    "The closing comment on pull request #7 could not be posted (MAPPED); nothing was closed.",
  );

  answer(
    json(githubPull("open")),
    json({ message: "Close refused" }, 422),
    json(githubPull("open")),
  );
  expect(
    await failure(
      githubClosePullRequest(config, ref, 7, { expectedHeadSha: SHA }, hooks),
    ),
  ).toHaveProperty("message", "MAPPED Pull request #7 is still open.");

  answer(
    json(githubPull("open")),
    json(githubPull("closed")),
    json(githubPull("closed")),
    json({ message: "Server error" }, 500),
  );
  expect(
    await githubClosePullRequest(
      config,
      ref,
      7,
      { expectedHeadSha: SHA, deleteBranch: true },
      hooks,
    ),
  ).toMatchObject({
    closed: true,
    branchDeleted: false,
    branchKeptReason:
      "whether another open pull request uses it as head could not be checked (MAPPED)",
  });

  answer(
    json(githubPull("open")),
    json(githubPull("closed")),
    json(githubPull("closed")),
    json([]),
    json([]),
    json({ errors: [{ message: "Reference moved" }] }),
  );
  expect(
    await githubClosePullRequest(
      config,
      ref,
      7,
      { expectedHeadSha: SHA, deleteBranch: true },
      hooks,
    ),
  ).toStrictEqual({
    number: 7,
    closed: true,
    headSha: SHA,
    branchDeleted: false,
    branchDeleteError: "MAPPED",
  });

  expect(seen.map((error) => error?.constructor)).toStrictEqual([
    GithubWriteHttpError,
    GithubWriteHttpError,
    GithubHttpError,
    GithubWriteGraphqlError,
  ]);
  expect(seen[0]).toHaveProperty("reasons", ["Comment refused"]);
  expect(seen[3]).toHaveProperty("reasons", ["Reference moved"]);
});

test("GitHub's deletion error keeps today's text by default", async () => {
  answer(
    json(githubPull("open")),
    json(githubPull("closed")),
    json(githubPull("closed")),
    json([]),
    json([]),
    json({ errors: [{ message: "Reference moved" }] }),
  );
  expect(
    await githubClosePullRequest(config, ref, 7, {
      expectedHeadSha: SHA,
      deleteBranch: true,
    }),
  ).toStrictEqual({
    number: 7,
    closed: true,
    headSha: SHA,
    branchDeleted: false,
    branchDeleteError: "GitHub GraphQL query failed: Reference moved",
  });
});

test("GitHub's close stopped after its reads sends no further write", async () => {
  // Before the comment: only the proof was sent.
  let { calls } = answer(json(githubPull("open")));
  expect(
    await failure(
      githubClosePullRequest(
        config,
        ref,
        7,
        { expectedHeadSha: SHA, comment: "Why", deleteBranch: true },
        { describeError, stopBefore: () => STOP },
      ),
    ),
  ).toHaveProperty("message", STOP);
  expect(calls()).toStrictEqual([PROOF]);

  // Before the deletion: closed and confirmed, the branch kept, no `updateRefs`.
  ({ calls } = answer(
    json(githubPull("open")),
    json(githubPull("closed")),
    json(githubPull("closed")),
    json([]),
    json([]),
  ));
  const checks = [undefined, STOP];
  expect(
    await githubClosePullRequest(
      config,
      ref,
      7,
      { expectedHeadSha: SHA, deleteBranch: true },
      { describeError, stopBefore: () => checks.shift() },
    ),
  ).toStrictEqual({
    number: 7,
    closed: true,
    headSha: SHA,
    branchDeleted: false,
    branchKeptReason:
      "the call ran out of time before the branch could be deleted",
  });
  expect(calls()).toStrictEqual([
    PROOF,
    ["PATCH", "/repos/acme/app/pulls/7", { state: "closed" }],
    PROOF,
    HEADED,
    TARGETING,
  ]);
});
