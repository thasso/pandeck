import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { GithubApiConfig } from "../../githubClient.ts";
import type { GithubBranchDeleteApprovalBody } from "@assistant/shared";

vi.mock("../../githubSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../githubSettings.ts")>()),
  githubWriteConfigFor: vi.fn(),
  getGithubDefaultOwner: vi.fn(() => ""),
}));

const { githubWriteConfigFor } = await import("../../githubSettings.ts");
// Importing the tools module also registers the real approval executor.
const { githubRerunActionsRunTool, githubDeleteBranchTool } =
  await import("./githubRepoWriteTools.ts");
const { resolveApproval, approvalsForSession, setApprovalBroadcastForTests } =
  await import("../../pendingApprovals.ts");

const config: GithubApiConfig = {
  token: "fake-repo-writes-token",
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

// V0 (Task-1629): preserve the request order and literal local results captured
// at 237506ebe680. A phase with no exchanges must make no requests at all.
type RecordedRequest = readonly [
  method: string,
  path: string,
  search: string,
  body: unknown,
];
type Exchange = readonly [
  request: RecordedRequest,
  response: (call: RecordedRequest) => Response,
];
function mockGithub(...exchanges: Exchange[]): RecordedRequest[] {
  const calls: RecordedRequest[] = [];
  globalThis.fetch = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const exchange = exchanges[calls.length];
      const call: RecordedRequest = [
        init?.method ?? "GET",
        url.pathname,
        url.search,
        init?.body == null ? undefined : JSON.parse(String(init.body)),
      ];
      calls.push(call);
      if (!exchange) throw new Error(`unexpected ${call[0]} ${call[1]}`);
      return exchange[1](call);
    },
  ) as typeof fetch;
  return calls;
}
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status });

beforeEach(() => {
  vi.mocked(githubWriteConfigFor).mockReturnValue(config);
  setApprovalBroadcastForTests(() => {});
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  setApprovalBroadcastForTests(null);
  vi.clearAllMocks();
});

const readRun: RecordedRequest = [
  "GET",
  "/repos/acme/app/actions/runs/55",
  "",
  undefined,
];
const readJob: RecordedRequest = [
  "GET",
  "/repos/acme/app/actions/jobs/9",
  "",
  undefined,
];
const rerunFailed: RecordedRequest = [
  "POST",
  "/repos/acme/app/actions/runs/55/rerun-failed-jobs",
  "",
  {},
];
const failedRun: Exchange = [
  readRun,
  () =>
    json({
      status: "completed",
      conclusion: "failure",
      run_attempt: 1,
      head_branch: "feature",
      html_url: "https://github.com/acme/app/actions/runs/55",
    }),
];
const accepted = () => new Response(null, { status: 201 });

describe("github_rerun_actions_run", () => {
  test.each([
    {
      name: "failed jobs (default)",
      params: { runId: 55 },
      exchanges: [failedRun, [rerunFailed, accepted]],
      text: '{"repo":"acme/app","runId":55,"rerun":"failed-jobs","previousConclusion":"failure","newAttempt":2,"headBranch":"feature","url":"https://github.com/acme/app/actions/runs/55"}',
      details: {
        repo: "acme/app",
        runId: 55,
        rerun: "failed-jobs",
        previousConclusion: "failure",
        newAttempt: 2,
        headBranch: "feature",
        url: "https://github.com/acme/app/actions/runs/55",
      },
    },
    {
      name: "all jobs on a succeeded run",
      params: { runId: 55, failedOnly: false },
      exchanges: [
        [
          readRun,
          () =>
            json({
              status: "completed",
              conclusion: "success",
              run_attempt: 1,
              head_branch: "feature",
              html_url: "https://github.com/acme/app/actions/runs/55",
            }),
        ],
        [["POST", "/repos/acme/app/actions/runs/55/rerun", "", {}], accepted],
      ],
      text: '{"repo":"acme/app","runId":55,"rerun":"all-jobs","previousConclusion":"success","newAttempt":2,"headBranch":"feature","url":"https://github.com/acme/app/actions/runs/55"}',
      details: {
        repo: "acme/app",
        runId: 55,
        rerun: "all-jobs",
        previousConclusion: "success",
        newAttempt: 2,
        headBranch: "feature",
        url: "https://github.com/acme/app/actions/runs/55",
      },
    },
    {
      name: "all jobs (null fallbacks)",
      params: { runId: 55, failedOnly: false },
      exchanges: [
        [readRun, () => json({ status: "completed" })],
        [["POST", "/repos/acme/app/actions/runs/55/rerun", "", {}], accepted],
      ],
      text: '{"repo":"acme/app","runId":55,"rerun":"all-jobs","previousConclusion":null,"newAttempt":null,"headBranch":null,"url":null}',
      details: {
        repo: "acme/app",
        runId: 55,
        rerun: "all-jobs",
        previousConclusion: null,
        newAttempt: null,
        headBranch: null,
        url: null,
      },
    },
    {
      name: "one job on a succeeded run (overrides failedOnly and truncates positive IDs)",
      params: { runId: 55.8, jobId: 9.2, failedOnly: true },
      exchanges: [
        [
          readRun,
          () =>
            json({
              status: "completed",
              conclusion: "success",
              run_attempt: 4,
              head_branch: "main",
              html_url: "https://github.com/acme/app/actions/runs/55",
            }),
        ],
        [readJob, () => json({ id: 9, run_id: 55, status: "completed" })],
        [["POST", "/repos/acme/app/actions/jobs/9/rerun", "", {}], accepted],
      ],
      text: '{"repo":"acme/app","runId":55,"rerun":"job","jobId":9,"previousConclusion":"success","newAttempt":5,"headBranch":"main","url":"https://github.com/acme/app/actions/runs/55"}',
      details: {
        repo: "acme/app",
        runId: 55,
        rerun: "job",
        jobId: 9,
        previousConclusion: "success",
        newAttempt: 5,
        headBranch: "main",
        url: "https://github.com/acme/app/actions/runs/55",
      },
    },
  ] satisfies Array<{
    name: string;
    params: { runId: number; jobId?: number; failedOnly?: boolean };
    exchanges: Exchange[];
    text: string;
    details: unknown;
  }>)(
    "reruns $name immediately",
    async ({ name, params, exchanges, text, details }) => {
      const sessionId = `rerun-${name}`;
      const calls = mockGithub(...exchanges);
      const result = await githubRerunActionsRunTool.execute(
        { repo: "acme/app", ...params },
        ctxFor(sessionId) as never,
      );
      expect(calls).toStrictEqual(exchanges.map(([request]) => request));
      expect(result).toStrictEqual({
        content: [{ type: "text", text }],
        details,
      });
      expect(approvalsForSession(sessionId)).toStrictEqual([]);
    },
  );

  test.each([
    {
      name: "invalid run id",
      params: { runId: 0 },
      exchanges: [],
      error: "runId must be a positive id.",
    },
    {
      name: "invalid job id",
      params: { runId: 55, jobId: Infinity },
      exchanges: [],
      error: "jobId must be a positive id.",
    },
    {
      name: "job from another run",
      params: { runId: 55, jobId: 9 },
      exchanges: [
        failedRun,
        [readJob, () => json({ run_id: 77, status: "completed" })],
      ],
      error: "Job 9 belongs to run 77, not run 55.",
    },
    {
      name: "unfinished run",
      params: { runId: 55, jobId: 9 },
      exchanges: [
        [readRun, () => json({ status: "in_progress", conclusion: null })],
      ],
      error: "Run 55 is still in_progress; only a finished run can be re-run.",
    },
    {
      name: "unfinished job",
      params: { runId: 55, jobId: 9 },
      exchanges: [
        failedRun,
        [readJob, () => json({ run_id: 55, status: "in_progress" })],
      ],
      error: "Job 9 is still in_progress; only a finished job can be re-run.",
    },
    {
      name: "failedOnly on a succeeded run",
      params: { runId: 55, failedOnly: true },
      exchanges: [
        [readRun, () => json({ status: "completed", conclusion: "success" })],
      ],
      error:
        "Run 55 succeeded, so it has no failed jobs to re-run; pass failedOnly: false to re-run every job.",
    },
    {
      name: "422 from the rerun POST",
      params: { runId: 55 },
      exchanges: [
        failedRun,
        [rerunFailed, () => json({ message: "This run cannot be rerun" }, 422)],
      ],
      error:
        'GitHub API returned HTTP 422 for POST /repos/acme/app/actions/runs/55/rerun-failed-jobs: {"message":"This run cannot be rerun"}',
    },
  ] satisfies Array<{
    name: string;
    params: { runId: number; jobId?: number; failedOnly?: boolean };
    exchanges: Exchange[];
    error: string;
  }>)(
    "throws the literal for $name",
    async ({ name, params, exchanges, error }) => {
      const sessionId = `rerun-${name}`;
      const calls = mockGithub(...exchanges);
      await expect(
        githubRerunActionsRunTool.execute(
          { repo: "acme/app", ...params },
          ctxFor(sessionId) as never,
        ),
      ).rejects.toHaveProperty("message", error);
      expect(calls).toStrictEqual(exchanges.map(([request]) => request));
      expect(approvalsForSession(sessionId)).toStrictEqual([]);
    },
  );
});

async function proposeDelete(
  sessionId: string,
  branches: string[],
  reads: Exchange[],
  expected: {
    title: string;
    summary: string;
    body: GithubBranchDeleteApprovalBody;
    text: string;
  },
) {
  const calls = mockGithub(...reads);
  const result = await githubDeleteBranchTool.execute(
    { repo: "acme/app", branches },
    ctxFor(sessionId) as never,
  );
  expect(calls).toStrictEqual(reads.map(([request]) => request));
  const cards = approvalsForSession(sessionId);
  expect(cards).toHaveLength(1);
  const { id, createdAt, ...card } = cards[0]!;
  expect(createdAt).toEqual(expect.any(Number));
  expect(card).toStrictEqual({
    renderKind: "approval",
    sessionId,
    sourceToolCallId: "c",
    kind: "githubBranchDelete",
    status: "pending",
    title: expected.title,
    summary: expected.summary,
    body: expected.body,
  });
  expect(result).toStrictEqual({
    content: [{ type: "text", text: expected.text.replace("<card-id>", id) }],
    terminate: true,
  });
  return id;
}

async function approveDelete(
  id: string,
  exchanges: Exchange[],
  expected: {
    body: GithubBranchDeleteApprovalBody;
    status: "executed" | "failed";
    error?: string;
    resultSummary?: string;
    resultUrl?: string;
  },
) {
  const calls = mockGithub(...exchanges);
  const { card } = await resolveApproval(id, "approved");
  expect(calls).toStrictEqual(exchanges.map(([request]) => request));
  expect({
    status: card.status,
    body: card.body,
    error: card.error,
    resultSummary: card.resultSummary,
    resultUrl: card.resultUrl,
  }).toStrictEqual({
    error: undefined,
    resultSummary: undefined,
    resultUrl: undefined,
    ...expected,
  });
}

describe("github_delete_branch", () => {
  const readRepo: RecordedRequest = ["GET", "/repos/acme/app", "", undefined];
  const repo: Exchange = [
    readRepo,
    () => json({ default_branch: "main", node_id: "R_app" }),
  ];
  const a = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const b = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const acceptedDelete = () =>
    json({ data: { updateRefs: { clientMutationId: null } } });
  const readTopic: RecordedRequest = [
    "GET",
    "/repos/acme/app/branches/topic",
    "",
    undefined,
  ];
  const readOld: RecordedRequest = [
    "GET",
    "/repos/acme/app/branches/feat/old",
    "",
    undefined,
  ];
  const deleteTopic: RecordedRequest = [
    "POST",
    "/graphql",
    "",
    {
      query:
        "mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }",
      variables: {
        input: {
          repositoryId: "R_app",
          refUpdates: [
            {
              name: "refs/heads/topic",
              beforeOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              afterOid: "0000000000000000000000000000000000000000",
              force: true,
            },
          ],
        },
      },
    },
  ];
  const deleteOld: RecordedRequest = [
    "POST",
    "/graphql",
    "",
    {
      query:
        "mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }",
      variables: {
        input: {
          repositoryId: "R_app",
          refUpdates: [
            {
              name: "refs/heads/feat/old",
              beforeOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              afterOid: "0000000000000000000000000000000000000000",
              force: true,
            },
          ],
        },
      },
    },
  ];
  const topic: Exchange = [
    readTopic,
    () => json({ protected: false, commit: { sha: a } }),
  ];
  const old: Exchange = [
    readOld,
    () => json({ protected: false, commit: { sha: b } }),
  ];
  const empty = () => json([]);
  const topicReads: Exchange[] = [
    topic,
    [
      [
        "GET",
        "/repos/acme/app/pulls",
        "?state=open&per_page=5&head=acme%3Atopic",
        undefined,
      ],
      empty,
    ],
    [
      [
        "GET",
        "/repos/acme/app/pulls",
        "?state=open&per_page=5&base=topic",
        undefined,
      ],
      empty,
    ],
  ];
  const headRead: RecordedRequest = [
    "GET",
    "/repos/acme/app/pulls",
    "?state=open&per_page=5&head=acme%3Afeat%2Fold",
    undefined,
  ];
  const baseRead: RecordedRequest = [
    "GET",
    "/repos/acme/app/pulls",
    "?state=open&per_page=5&base=feat%2Fold",
    undefined,
  ];
  const topicBody = {
    kind: "githubBranchDelete",
    repo: "acme/app",
    items: [{ branch: "topic", headSha: a }],
  } satisfies GithubBranchDeleteApprovalBody;
  const topicCard = {
    title: "Delete branch topic",
    summary: "acme/app",
    body: topicBody,
    text: "Prepared deleting topic in acme/app pending your approval. Do not claim it succeeded until the approved result appears. When you ask the user to decide, link the card: [Delete branch topic](pa://approval/<card-id>).",
  };

  test("normalizes and deduplicates branches and lists open PRs using the branch as head or base", async () => {
    const body = {
      kind: "githubBranchDelete",
      repo: "acme/app",
      items: [
        {
          branch: "feat/old",
          headSha: b,
          openPullRequests: [
            {
              number: 4,
              title: "Old work",
              url: "https://github.com/acme/app/pull/4",
              role: "head",
            },
            {
              number: 5,
              title: "Stacked work",
              url: "https://github.com/acme/app/pull/5",
              role: "base",
            },
          ],
        },
      ],
    } satisfies GithubBranchDeleteApprovalBody;
    const id = await proposeDelete(
      "branch-delete",
      [" refs/heads/feat/old ", "feat/old", " ", "refs/heads/"],
      [
        repo,
        old,
        [
          headRead,
          () =>
            json([
              {
                number: 4,
                title: "Old work",
                html_url: "https://github.com/acme/app/pull/4",
              },
            ]),
        ],
        [
          baseRead,
          () =>
            json([
              {
                number: 5,
                title: "Stacked work",
                html_url: "https://github.com/acme/app/pull/5",
              },
            ]),
        ],
      ],
      {
        title: "Delete branch feat/old",
        summary: "acme/app · 2 open pull request(s) affected",
        body,
        text: "Prepared deleting feat/old in acme/app pending your approval. 2 open pull request(s) still use these branches and would be closed. Do not claim it succeeded until the approved result appears. When you ask the user to decide, link the card: [Delete branch feat/old](pa://approval/<card-id>).",
      },
    );
    await approveDelete(id, [repo, old, [deleteOld, acceptedDelete]], {
      status: "executed",
      body: { ...body, items: [{ ...body.items[0]!, deleted: true }] },
      resultSummary: "Deleted feat/old in acme/app",
      resultUrl: "https://github.com/acme/app/branches",
    });
  });

  test.each([
    {
      name: "zero normalized branches",
      branches: [" ", "refs/heads/"],
      reads: [],
      error: "Name at least one branch.",
    },
    {
      name: "more than twenty branches",
      branches: Array.from({ length: 21 }, (_, i) => `topic-${i}`),
      reads: [],
      error: "At most 20 branches per proposal.",
    },
    {
      name: "the default branch",
      branches: ["main"],
      reads: [repo],
      error: "main is the repository's default branch.",
    },
    {
      name: "a protected branch",
      branches: ["release"],
      reads: [
        repo,
        [
          ["GET", "/repos/acme/app/branches/release", "", undefined],
          () => json({ protected: true, commit: { sha: a } }),
        ],
      ],
      error: "release is a protected branch.",
    },
    {
      name: "a missing branch",
      branches: ["gone"],
      reads: [
        repo,
        [
          ["GET", "/repos/acme/app/branches/gone", "", undefined],
          () => json({ message: "Branch not found" }, 404),
        ],
      ],
      error: "Branch gone does not exist.",
    },
    {
      name: "a branch with no SHA",
      branches: ["topic"],
      reads: [repo, [readTopic, () => json({ protected: false, commit: {} })]],
      error: "GitHub returned no commit for branch topic.",
    },
  ] satisfies Array<{
    name: string;
    branches: string[];
    reads: Exchange[];
    error: string;
  }>)(
    "refuses $name without making a card",
    async ({ name, branches, reads, error }) => {
      const sessionId = `branch-refused-${name}`;
      const calls = mockGithub(...reads);
      await expect(
        githubDeleteBranchTool.execute(
          { repo: "acme/app", branches },
          ctxFor(sessionId) as never,
        ),
      ).rejects.toHaveProperty("message", error);
      expect(calls).toStrictEqual(reads.map(([request]) => request));
      expect(approvalsForSession(sessionId)).toStrictEqual([]);
    },
  );

  test("executor refuses a repo with no node id before attempting any deletion", async () => {
    const id = await proposeDelete(
      "branch-no-node",
      ["topic"],
      [repo, ...topicReads],
      topicCard,
    );
    await approveDelete(
      id,
      [[readRepo, () => json({ default_branch: "main" })]],
      {
        status: "failed",
        body: topicBody,
        error: "GitHub returned no node id for acme/app; nothing was deleted.",
      },
    );
  });

  const moved =
    "topic moved to bbbbbbbbbbbb since the proposal (aaaaaaaaaaaa); not deleted.";
  const movedTopic: Exchange = [
    readTopic,
    () => json({ protected: false, commit: { sha: b } }),
  ];
  test("executor leaves a branch that moved while the card waited alone", async () => {
    const id = await proposeDelete(
      "branch-moved",
      ["topic"],
      [repo, ...topicReads],
      topicCard,
    );
    await approveDelete(id, [repo, movedTopic], {
      status: "failed",
      body: {
        ...topicBody,
        items: [{ branch: "topic", headSha: a, error: moved }],
      },
      error: moved,
    });
  });

  test("a push between the executor's read and delete hits the atomic beforeOid check", async () => {
    const id = await proposeDelete(
      "branch-race",
      ["topic"],
      [repo, ...topicReads],
      topicCard,
    );
    let tip = a;
    const error =
      "GitHub GraphQL query failed: A ref was updated since beforeOid";
    await approveDelete(
      id,
      [
        repo,
        [
          readTopic,
          () => {
            const answer = json({ protected: false, commit: { sha: tip } });
            tip = b;
            return answer;
          },
        ],
        [
          deleteTopic,
          (call) => {
            const { variables } = call[3] as {
              variables: {
                input: { refUpdates: Array<{ beforeOid: string }> };
              };
            };
            return variables.input.refUpdates[0]?.beforeOid === tip
              ? acceptedDelete()
              : json({
                  data: null,
                  errors: [{ message: "A ref was updated since beforeOid" }],
                });
          },
        ],
      ],
      {
        status: "failed",
        body: { ...topicBody, items: [{ branch: "topic", headSha: a, error }] },
        error,
      },
    );
    expect(tip).toBe(b);
  });

  const batchBody = {
    kind: "githubBranchDelete",
    repo: "acme/app",
    items: [
      { branch: "topic", headSha: a },
      { branch: "feat/old", headSha: b },
    ],
  } satisfies GithubBranchDeleteApprovalBody;
  const batchCard = {
    title: "Delete 2 branches",
    summary: "acme/app",
    body: batchBody,
    text: "Prepared deleting topic, feat/old in acme/app pending your approval. Do not claim it succeeded until the approved result appears. When you ask the user to decide, link the card: [Delete 2 branches](pa://approval/<card-id>).",
  };
  const batchReads: Exchange[] = [
    repo,
    ...topicReads,
    old,
    [headRead, empty],
    [baseRead, empty],
  ];

  test("mixed success continues after a failed row and reports both outcomes and the branches URL", async () => {
    const id = await proposeDelete(
      "branch-mixed",
      ["topic", "feat/old"],
      batchReads,
      batchCard,
    );
    await approveDelete(
      id,
      [repo, movedTopic, old, [deleteOld, acceptedDelete]],
      {
        status: "executed",
        body: {
          ...batchBody,
          items: [
            { branch: "topic", headSha: a, error: moved },
            { branch: "feat/old", headSha: b, deleted: true },
          ],
        },
        resultSummary:
          "Deleted feat/old in acme/app; failed: topic moved to bbbbbbbbbbbb since the proposal (aaaaaaaaaaaa); not deleted.",
        resultUrl: "https://github.com/acme/app/branches",
      },
    );
  });

  test("all failed joins both row errors in proposal order and does not report a URL", async () => {
    const id = await proposeDelete(
      "branch-all-failed",
      ["topic", "feat/old"],
      batchReads,
      batchCard,
    );
    await approveDelete(
      id,
      [
        repo,
        movedTopic,
        old,
        [
          deleteOld,
          () =>
            json({ data: null, errors: [{ message: "Ref deletion denied" }] }),
        ],
      ],
      {
        status: "failed",
        body: {
          ...batchBody,
          items: [
            { branch: "topic", headSha: a, error: moved },
            {
              branch: "feat/old",
              headSha: b,
              error: "GitHub GraphQL query failed: Ref deletion denied",
            },
          ],
        },
        error:
          "topic moved to bbbbbbbbbbbb since the proposal (aaaaaaaaaaaa); not deleted.; GitHub GraphQL query failed: Ref deletion denied",
      },
    );
  });
});
