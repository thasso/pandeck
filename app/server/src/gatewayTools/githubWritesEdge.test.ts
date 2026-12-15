import { afterEach, expect, test, vi } from "vitest";
import { FAKE_GITHUB_USER, startGithubFake } from "../test/githubFake.ts";
import { createToolHost, type ToolCaller } from "./host.ts";
import { EDGE_TOOLS } from "./tools.ts";

const ISSUE = "github_mutate_issue";
const RUN = "github_rerun_actions_run";
const DELETE = "github_delete_branch";
const bearerFixture = "test-bearer-".repeat(4);
const json = (data: unknown, status = 200) => Response.json(data, { status });
const ok = () => new Response(null, { status: 201 });
const repo = "acme/app";
const run = { repo, runId: 55 };
const issue = { repo, number: 8 };
const comment = { ...issue, operation: "comment", comment: "Review done" };
const sha = "a".repeat(40);
const moved = "b".repeat(40);
const runRead = ["GET", "/repos/acme/app/actions/runs/55", undefined] as const;
const jobRead = ["GET", "/repos/acme/app/actions/jobs/9", undefined] as const;
const runWrite = [
  "POST",
  "/repos/acme/app/actions/runs/55/rerun-failed-jobs",
  {},
] as const;
const issueRead = ["GET", "/repos/acme/app/issues/8", undefined] as const;
const labelRead = [
  "GET",
  "/repos/acme/app/labels?per_page=100&page=1",
  undefined,
] as const;
const defaultRun = {
  status: "completed",
  conclusion: "failure",
  run_attempt: 1,
  head_branch: "feature",
  html_url: "https://github.com/acme/app/actions/runs/55",
};
const stopped =
  "Not applied: the call ran out of time before this change; nothing was sent for it.";
const tooLong =
  "Preparing the changes took too long; nothing was written to GitHub. Try again with a smaller change.";
const nothing = " Nothing was written to GitHub.";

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
  const host = createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) });
  return {
    calls,
    headers,
    lines,
    call: (name: string, args: object) =>
      host.mcpCall(name, args, {
        clientId: "client-test",
        exposed: () => true,
        credential: async () => ({
          ok: true,
          credential: JSON.stringify({
            kind: "github-oauth",
            login: "dev",
            githubUserId: FAKE_GITHUB_USER.id,
            accessToken: bearerFixture,
          }),
        }),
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

const repoRead = ["GET", "/repos/acme/app", undefined] as const;
const repoAnswer: Exchange = [
  repoRead,
  () => json({ default_branch: "main", node_id: "R_app" }),
];
const branchRead = (name: string): Request => [
  "GET",
  `/repos/acme/app/branches/${name}`,
  undefined,
];
const branchTip = (name: string, tip = sha): Exchange => [
  branchRead(name),
  () => json({ commit: { sha: tip }, protected: false }),
];
const headRead = (name: string): Request => [
  "GET",
  `/repos/acme/app/pulls?state=open&per_page=5&head=acme%3A${encodeURIComponent(name)}`,
  undefined,
];
const baseRead = (name: string): Request => [
  "GET",
  `/repos/acme/app/pulls?state=open&per_page=5&base=${encodeURIComponent(name)}`,
  undefined,
];
const branchPrep = (
  name: string,
  head: object[] = [],
  base: object[] = [],
): Exchange[] => [
  branchTip(name),
  [headRead(name), () => json(head)],
  [baseRead(name), () => json(base)],
];
const deleteWrite = (branch: string): Request => [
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
const graphError = () => json({ errors: [{ message: "Ref changed" }] });
const branchUrl = "https://github.com/acme/app/branches";

test("the registry exposes three writes only on MCP, with a 45s deadline and no phases", () => {
  for (const name of [ISSUE, RUN, DELETE]) {
    const descriptor = EDGE_TOOLS.find((tool) => tool.name === name)!;
    expect(descriptor).toMatchObject({
      name,
      integration: "github",
      actionKey: "github:write",
      effect: "write",
      mcpOnly: true,
      deadlineMs: 45_000,
    });
    expect(descriptor).not.toHaveProperty("phases");
  }
});

test("issue create uses the V0 alias and two label pages, then the same single POST without a card", async () => {
  await succeeded(
    ISSUE,
    {
      repo,
      operation: "create",
      title: " Crash on start ",
      body: " Steps ",
      assignees: ["@me", "me"],
      labels: ["BUG", "needs triage", "flaky"],
    },
    [
      [["GET", "/user", undefined], () => json({ login: "alice" })],
      [
        labelRead,
        () =>
          json([
            { name: "bug" },
            ...Array.from({ length: 99 }, (_, i) => ({ name: `filler-${i}` })),
          ]),
      ],
      [
        ["GET", "/repos/acme/app/labels?per_page=100&page=2", undefined],
        () => json([{ name: "Needs Triage" }]),
      ],
      [
        [
          "POST",
          "/repos/acme/app/issues",
          {
            title: "Crash on start",
            body: "Steps",
            labels: ["bug", "Needs Triage", "flaky"],
            assignees: ["alice", "me"],
          },
        ],
        () =>
          json({
            number: 12,
            html_url: "https://github.com/acme/app/issues/12",
            labels: ["bug", "Needs Triage", "flaky"],
            assignees: [{ login: "alice" }, { login: "me" }],
          }),
      ],
    ],
    {
      repo,
      operation: "create",
      number: 12,
      summary: "Created acme/app#12",
      url: "https://github.com/acme/app/issues/12",
      newLabels: ["flaky"],
    },
  );
});

test("issue create retains silent-drop warning and omits the absent URL", async () => {
  await succeeded(
    ISSUE,
    {
      repo,
      operation: "create",
      title: "T",
      labels: ["bug"],
      assignees: ["octo"],
    },
    [
      [labelRead, () => json([{ name: "bug" }])],
      [
        [
          "POST",
          "/repos/acme/app/issues",
          { title: "T", body: "", labels: ["bug"], assignees: ["octo"] },
        ],
        () => json({ number: 13, labels: [], assignees: [] }),
      ],
    ],
    {
      repo,
      operation: "create",
      number: 13,
      summary:
        "Created acme/app#13; warning: GitHub did not apply label bug, assignee octo (the token needs push access, and an assignee needs access to the repository)",
    },
  );
});

const commentWrite = [
  "POST",
  "/repos/acme/app/issues/8/comments",
  { body: "Review done" },
] as const;
test.each([
  [{}, "https://github.com/acme/app/issues/8"],
  [
    { html_url: "https://github.com/acme/app/issues/8#c1" },
    "https://github.com/acme/app/issues/8#c1",
  ],
] as const)(
  "comment projects the PR timeline URL or its issue fallback",
  async (body, url) => {
    await succeeded(ISSUE, comment, [[commentWrite, () => json(body)]], {
      repo,
      operation: "comment",
      number: 8,
      summary: "Commented on acme/app#8",
      url,
    });
  },
);

test.each([
  [
    { title: " Renamed ", body: "" },
    { title: "Renamed", body: "" },
    {},
    "retitle, replace description",
  ],
  [
    { body: "New **description**" },
    { body: "New **description**" },
    {},
    "replace description",
  ],
  [
    { title: "Renamed", body: "New **description**" },
    { title: "Renamed", body: "New **description**" },
    {},
    "retitle, replace description",
  ],
  [
    { state: "closed", stateReason: "not_planned" },
    { state: "closed", state_reason: "not_planned" },
    { state: "closed" },
    "close (not planned)",
  ],
  [
    { state: "closed" },
    { state: "closed", state_reason: "completed" },
    { state: "closed" },
    "close",
  ],
  [{ state: "open" }, { state: "open" }, { state: "open" }, "reopen"],
] as const)(
  "edit sends the V0 PATCH for %j without a card-only snapshot",
  async (fields, patch, response, change) => {
    await succeeded(
      ISSUE,
      { ...issue, operation: "edit", ...fields },
      [[["PATCH", "/repos/acme/app/issues/8", patch], () => json(response)]],
      {
        repo,
        operation: "edit",
        number: 8,
        summary: `acme/app#8 — ${change}`,
        url: "https://github.com/acme/app/issues/8",
      },
    );
  },
);

test("issue assignees apply in add-then-remove order", async () => {
  await succeeded(
    ISSUE,
    {
      ...issue,
      operation: "edit",
      addAssignees: [" @alice ", "alice"],
      removeAssignees: ["@octo"],
    },
    [
      [
        [
          "POST",
          "/repos/acme/app/issues/8/assignees",
          { assignees: ["alice"] },
        ],
        () => json({ assignees: [{ login: "Alice" }, { login: "octo" }] }),
      ],
      [
        [
          "DELETE",
          "/repos/acme/app/issues/8/assignees",
          { assignees: ["octo"] },
        ],
        () => json({ assignees: [{ login: "Alice" }] }),
      ],
    ],
    {
      repo,
      operation: "edit",
      number: 8,
      summary: "acme/app#8 — assign alice; unassign octo",
      url: "https://github.com/acme/app/issues/8",
    },
  );
});

test("issue labels add and remove using the same endpoints as V0", async () => {
  await succeeded(
    ISSUE,
    {
      ...issue,
      operation: "label",
      addLabels: ["BUG"],
      removeLabels: ["Needs Triage"],
    },
    [
      [labelRead, () => json([{ name: "bug" }])],
      [
        ["POST", "/repos/acme/app/issues/8/labels", { labels: ["bug"] }],
        () => json([{ name: "bug" }]),
      ],
      [
        ["DELETE", "/repos/acme/app/issues/8/labels/Needs%20Triage", undefined],
        () => new Response(null, { status: 204 }),
      ],
    ],
    {
      repo,
      operation: "label",
      number: 8,
      summary: "acme/app#8 — add label bug; remove label Needs Triage",
      url: "https://github.com/acme/app/issues/8",
    },
  );
});

const removeLabel = { ...issue, operation: "label", removeLabels: ["wip"] };
const remove404: Exchange = [
  ["DELETE", "/repos/acme/app/issues/8/labels/wip", undefined],
  () => json({ message: "Missing label" }, 404),
];
test("a remove-label 404 succeeds only if the GET confirms its absence", async () => {
  await succeeded(
    ISSUE,
    removeLabel,
    [remove404, [issueRead, () => json({ labels: [] })]],
    {
      repo,
      operation: "label",
      number: 8,
      summary: "acme/app#8 — remove label wip",
      url: "https://github.com/acme/app/issues/8",
    },
  );
});
test.each([() => json({ labels: [{ name: "WIP" }] }), () => json({}, 404)])(
  "a remove-label 404 with label still present or an unreadable issue is mapped",
  async (response) => {
    await refused(
      ISSUE,
      removeLabel,
      [remove404, [issueRead, response]],
      "GitHub refused the change (HTTP 404): Missing label",
    );
  },
);

test.each([
  [{ operation: "edit" }, "edit needs the issue or pull-request number."],
  [
    { operation: "label", number: 0 },
    "label needs the issue or pull-request number.",
  ],
  [{ operation: "comment" }, "comment needs the issue or pull-request number."],
  [{ operation: "create", title: " " }, "create needs a non-empty title."],
  [
    { operation: "comment", number: 8, comment: " " },
    "comment needs non-empty comment text.",
  ],
  [
    { operation: "label", number: 8, removeLabels: [".", ".."] },
    "Cannot remove label '.', '..': GitHub's remove-label URL cannot address a name of only dots. Remove it in the GitHub UI.",
  ],
  [
    { operation: "label", number: 8, removeLabels: ["a\u0000b"] },
    'Cannot remove label "a\\u0000b": a label to remove must have at most 256 characters and no control characters.',
  ],
  [
    { operation: "label", number: 8, removeLabels: ["x".repeat(257)] },
    `Cannot remove label "${"x".repeat(257)}": a label to remove must have at most 256 characters and no control characters.`,
  ],
  [{ operation: "edit", number: 8, title: " " }, "title cannot be empty."],
  [
    { operation: "edit", number: 8, state: "open", stateReason: "completed" },
    "stateReason applies only with state: closed.",
  ],
  [{ operation: "edit", number: 8 }, "Name at least one field to change."],
  [
    { operation: "label", number: 8, addLabels: [" "] },
    "Name at least one label to add or remove.",
  ],
] as const)(
  "invalid issue input %j makes no request",
  async (input, message) => {
    await refused(ISSUE, { repo, ...input }, [], message + nothing);
  },
);

test("issue alias resolution failure has exactly one GET and the core's text", async () => {
  await refused(
    ISSUE,
    { ...issue, operation: "edit", addAssignees: ["@me"] },
    [[["GET", "/user", undefined], () => json({}, 401)]],
    "Could not resolve '@me': the configured GitHub token did not return an authenticated user." +
      nothing,
  );
});

test.each([
  [
    { state: "closed" },
    "PATCH",
    "",
    { state: "closed", state_reason: "completed" },
    { state: "open" },
    "close it",
  ],
  [
    { state: "open" },
    "PATCH",
    "",
    { state: "open" },
    { state: "closed" },
    "reopen it",
  ],
  [
    { addAssignees: ["octo"] },
    "POST",
    "/assignees",
    { assignees: ["octo"] },
    { assignees: [] },
    "assign octo",
  ],
  [
    { removeAssignees: ["octo"] },
    "DELETE",
    "/assignees",
    { assignees: ["octo"] },
    { assignees: [{ login: "Octo" }] },
    "unassign octo",
  ],
  [
    { addLabels: ["bug"] },
    "POST",
    "/labels",
    { labels: ["bug"] },
    [],
    "add label bug",
  ],
] as const)(
  "a 2xx that silently ignores %j fails the apply",
  async (fields, method, suffix, body, response, action) => {
    const reads: Exchange[] =
      suffix === "/labels" ? [[labelRead, () => json([{ name: "bug" }])]] : [];
    await refused(
      ISSUE,
      { ...issue, operation: "edit", ...fields },
      [
        ...reads,
        [
          [method, `/repos/acme/app/issues/8${suffix}`, body],
          () => json(response),
        ],
      ],
      `GitHub answered but did not ${action} on acme/app#8; the token needs push access, and an assignee needs access to the repository.`,
    );
  },
);

test("issue partial after retitle maps the failed assignee write and reports the landed step", async () => {
  await refused(
    ISSUE,
    { ...issue, operation: "edit", title: "Renamed", addAssignees: ["alice"] },
    [
      [
        ["PATCH", "/repos/acme/app/issues/8", { title: "Renamed" }],
        () => json({}),
      ],
      [
        [
          "POST",
          "/repos/acme/app/issues/8/assignees",
          { assignees: ["alice"] },
        ],
        () => json({ message: "Bad assignee" }, 422),
      ],
    ],
    "GitHub refused the change (HTTP 422): Bad assignee — already applied: retitle",
  );
});

test("issue partial after two steps names both and sends no later removal", async () => {
  await refused(
    ISSUE,
    {
      ...issue,
      operation: "edit",
      state: "open",
      addAssignees: ["alice"],
      addLabels: ["bug"],
      removeLabels: ["wip"],
    },
    [
      [labelRead, () => json([{ name: "bug" }])],
      [
        ["PATCH", "/repos/acme/app/issues/8", { state: "open" }],
        () => json({ state: "open" }),
      ],
      [
        [
          "POST",
          "/repos/acme/app/issues/8/assignees",
          { assignees: ["alice"] },
        ],
        () => json({ assignees: [{ login: "alice" }] }),
      ],
      [
        ["POST", "/repos/acme/app/issues/8/labels", { labels: ["bug"] }],
        () => json([]),
      ],
    ],
    "GitHub answered but did not add label bug on acme/app#8; the token needs push access, and an assignee needs access to the repository. — already applied: reopen; assign alice",
  );
});

test.each([
  [
    {},
    [[runWrite, ok]],
    {
      rerun: "failed-jobs",
      previousConclusion: "failure",
      newAttempt: 2,
      headBranch: "feature",
      url: "https://github.com/acme/app/actions/runs/55",
    },
    defaultRun,
  ],
  [
    { failedOnly: false },
    [[["POST", "/repos/acme/app/actions/runs/55/rerun", {}], ok]],
    {
      rerun: "all-jobs",
      previousConclusion: null,
      newAttempt: null,
      headBranch: null,
      url: null,
    },
    { status: "completed" },
  ],
  [
    { failedOnly: false },
    [[["POST", "/repos/acme/app/actions/runs/55/rerun", {}], ok]],
    {
      rerun: "all-jobs",
      previousConclusion: "success",
      newAttempt: 2,
      headBranch: "feature",
      url: "https://github.com/acme/app/actions/runs/55",
    },
    { ...defaultRun, conclusion: "success" },
  ],
  [
    { jobId: 9.2, runId: 55.8, failedOnly: true },
    [
      [jobRead, () => json({ status: "completed", run_id: 55 })],
      [["POST", "/repos/acme/app/actions/jobs/9/rerun", {}], ok],
    ],
    {
      rerun: "job",
      jobId: 9,
      previousConclusion: "success",
      newAttempt: 5,
      headBranch: "main",
      url: "https://github.com/acme/app/actions/runs/55",
    },
    {
      ...defaultRun,
      conclusion: "success",
      run_attempt: 4,
      head_branch: "main",
    },
  ],
] satisfies Array<[object, Exchange[], object, object]>)(
  "rerun parity: %j",
  async (input, rest, output, data) => {
    await succeeded(
      RUN,
      { ...run, ...input },
      [[runRead, () => json(data)], ...rest],
      { repo, runId: 55, ...output },
    );
  },
);

test.each([
  [{ runId: 0 }, [], "runId must be a positive id."],
  [{ jobId: 0 }, [], "jobId must be a positive id."],
  [
    { jobId: 9 },
    [
      [runRead, () => json(defaultRun)],
      [jobRead, () => json({ run_id: 77, status: "completed" })],
    ],
    "Job 9 belongs to run 77, not run 55.",
  ],
  [
    { jobId: 9 },
    [[runRead, () => json({ status: "in_progress" })]],
    "Run 55 is still in_progress; only a finished run can be re-run.",
  ],
  [
    { jobId: 9 },
    [
      [runRead, () => json(defaultRun)],
      [jobRead, () => json({ run_id: 55, status: "in_progress" })],
    ],
    "Job 9 is still in_progress; only a finished job can be re-run.",
  ],
  [
    { failedOnly: true },
    [[runRead, () => json({ status: "completed", conclusion: "success" })]],
    "Run 55 succeeded, so it has no failed jobs to re-run; pass failedOnly: false to re-run every job.",
  ],
] satisfies Array<[object, Exchange[], string]>)(
  "rerun refuses %j without a POST",
  async (input, reads, message) => {
    await refused(RUN, { ...run, ...input }, reads, message + nothing);
  },
);

test("create POST 422 passes only message and errors[].message", async () => {
  await refused(
    ISSUE,
    { repo, operation: "create", title: "T" },
    [
      [
        ["POST", "/repos/acme/app/issues", { title: "T", body: "" }],
        () =>
          json(
            {
              message: "Validation failed",
              errors: [{ message: "Title denied", resource: "do not show" }],
              internal: "do not show",
            },
            422,
          ),
      ],
    ],
    "GitHub refused the change (HTTP 422): Validation failed; Title denied",
  );
});

test.each([
  [
    "comment 422 without reasons",
    () => json({ errors: [{ code: "internal" }] }, 422),
    "GitHub refused the change (HTTP 422).",
  ],
  [
    "network failure",
    () => Promise.reject(new Error("network diagnostic with request body")),
    "The request to GitHub failed; the change may or may not have been applied.",
  ],
  [
    "307 redirect",
    () =>
      new Response(null, {
        status: 307,
        headers: { location: "https://api.github.com/never-send-here" },
      }),
    "GitHub answered with a redirect that is not followed.",
  ],
] as const)(
  "host maps %s on a single POST without replay",
  async (_name, response, message) => {
    await refused(ISSUE, comment, [[commentWrite, response]], message);
  },
);

test.each([
  [422, "GitHub refused the change (HTTP 422): Cannot rerun"],
  [
    401,
    "GitHub rejected the credential; reconnect GitHub on the gateway's page.",
  ],
  [500, "GitHub answered HTTP 500."],
] as const)("host maps rerun POST HTTP %i", async (status, message) => {
  await refused(
    RUN,
    run,
    [
      [runRead, () => json(defaultRun)],
      [runWrite, () => json({ message: "Cannot rerun" }, status)],
    ],
    message,
  );
});

test("host maps rerun POST 401 under a PAT route to the PAT-specific text", async () => {
  const github = await startGithubFake();
  try {
    const pat = github.addPat(FAKE_GITHUB_USER);
    const call = await refused(
      RUN,
      run,
      [
        [runRead, () => json(defaultRun)],
        [runWrite, () => json({}, 401)],
      ],
      "GitHub rejected the personal access token; replace it on the gateway's page.",
      {
        credential: async () => ({ ok: false, absent: true }),
        githubPat: async () => ({
          ok: true,
          credential: JSON.stringify({
            kind: "github-pat",
            v: 1,
            login: FAKE_GITHUB_USER.login,
            githubUserId: FAKE_GITHUB_USER.id,
            tokenKind: "classic",
            token: pat,
            addedAt: 1234,
          }),
        }),
      },
    );
    expect(call.headers).toEqual([`Bearer ${pat}`, `Bearer ${pat}`]);
    expect(call.lines).toContain(
      "github route github_rerun_actions_run client client-test pat",
    );
  } finally {
    await github.close();
  }
});

const pullsHead = [
  {
    number: 4,
    title: "HEAD TITLE",
    html_url: "https://github.com/acme/app/pull/4",
  },
];
const pullsBase = [{ number: 5, title: "BASE TITLE" }];
test.each([{}, { closePullRequests: false }])(
  "QB1 refuses head and base PRs without explicit true (%j)",
  async (opt) => {
    await refused(
      DELETE,
      { repo, branches: ["topic"], ...opt },
      [repoAnswer, ...branchPrep("topic", pullsHead, pullsBase)],
      "Not deleted: topic is used by open pull request(s) #4 (head), #5 (base). Pass closePullRequests: true to delete and close them. Nothing was written to GitHub.",
    );
  },
);

test("QB1 names the capped PR list and warns when there may be more", async () => {
  await refused(
    DELETE,
    { repo, branches: ["topic"] },
    [
      repoAnswer,
      ...branchPrep(
        "topic",
        Array.from({ length: 5 }, (_, i) => ({ number: i + 1 })),
      ),
    ],
    "Not deleted: topic is used by open pull request(s) #1 (head), #2 (head), #3 (head), #4 (head), #5 (head) (and possibly more). Pass closePullRequests: true to delete and close them. Nothing was written to GitHub.",
  );
});

test("QB1 explicit opt-in keeps delete query and variables in V0 order and lists the observed PRs", async () => {
  await succeeded(
    DELETE,
    {
      repo,
      branches: [" refs/heads/feat/old ", "feat/old", " ", "refs/heads/"],
      closePullRequests: true,
    },
    [
      repoAnswer,
      ...branchPrep("feat/old", pullsHead, pullsBase),
      repoAnswer,
      branchTip("feat/old"),
      [deleteWrite("feat/old"), deleted],
    ],
    {
      repo,
      deleted: ["feat/old"],
      failed: [],
      closedPullRequests: [
        { branch: "feat/old", number: 4, role: "head" },
        { branch: "feat/old", number: 5, role: "base" },
      ],
      url: branchUrl,
    },
  );
});

test.each([
  [[" ", "refs/heads/"], [], "Name at least one branch."],
  [
    Array.from({ length: 21 }, (_, i) => `topic-${i}`),
    [],
    "At most 20 branches per proposal.",
  ],
  [["main"], [repoAnswer], "main is the repository's default branch."],
  [
    ["release"],
    [
      repoAnswer,
      [branchRead("release"), () => json({ protected: true, commit: { sha } })],
    ],
    "release is a protected branch.",
  ],
  [
    ["gone"],
    [repoAnswer, [branchRead("gone"), () => json({}, 404)]],
    "Branch gone does not exist.",
  ],
  [
    ["topic"],
    [repoAnswer, [branchRead("topic"), () => json({ commit: {} })]],
    "GitHub returned no commit for branch topic.",
  ],
] satisfies Array<[string[], Exchange[], string]>)(
  "branch prepare refusal (%j) writes nothing",
  async (branches, reads, message) => {
    await refused(DELETE, { repo, branches }, reads, message + nothing);
  },
);

test("branch apply with no node id only re-reads the repo", async () => {
  await refused(
    DELETE,
    { repo, branches: ["topic"] },
    [
      repoAnswer,
      ...branchPrep("topic"),
      [repoRead, () => json({ default_branch: "main" })],
    ],
    "GitHub returned no node id for acme/app; nothing was deleted.",
  );
});

test("the final branch tip read refuses to delete a moved tip", async () => {
  await refused(
    DELETE,
    { repo, branches: ["topic"] },
    [repoAnswer, ...branchPrep("topic"), repoAnswer, branchTip("topic", moved)],
    "topic moved to bbbbbbbbbbbb since the proposal (aaaaaaaaaaaa); not deleted.",
  );
});

test("the GraphQL compare is still enforced if a push lands after the final branch read", async () => {
  await refused(
    DELETE,
    { repo, branches: ["topic"] },
    [
      repoAnswer,
      ...branchPrep("topic"),
      repoAnswer,
      branchTip("topic"),
      [deleteWrite("topic"), graphError],
    ],
    "GitHub refused the change: Ref changed",
  );
});

test("mixed branch success maps the rejected GraphQL row and keeps the successful row", async () => {
  await succeeded(
    DELETE,
    { repo, branches: ["topic", "feat/old"] },
    [
      repoAnswer,
      ...branchPrep("topic"),
      ...branchPrep("feat/old"),
      repoAnswer,
      branchTip("topic"),
      [deleteWrite("topic"), graphError],
      branchTip("feat/old"),
      [deleteWrite("feat/old"), deleted],
    ],
    {
      repo,
      deleted: ["feat/old"],
      failed: [
        { branch: "topic", error: "GitHub refused the change: Ref changed" },
      ],
      url: branchUrl,
    },
  );
});

test("all-failed branch apply joins mapped row errors, in order, as tool_error", async () => {
  await refused(
    DELETE,
    { repo, branches: ["topic", "feat/old"] },
    [
      repoAnswer,
      ...branchPrep("topic"),
      ...branchPrep("feat/old"),
      repoAnswer,
      branchTip("topic", moved),
      branchTip("feat/old"),
      [deleteWrite("feat/old"), graphError],
    ],
    "topic moved to bbbbbbbbbbbb since the proposal (aaaaaaaaaaaa); not deleted.; GitHub refused the change: Ref changed",
  );
});

test("the branch cutoff refuses later rows without their apply reads or writes", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  await succeeded(
    DELETE,
    { repo, branches: ["topic", "second", "third"] },
    [
      repoAnswer,
      ...branchPrep("topic"),
      ...branchPrep("second"),
      ...branchPrep("third"),
      repoAnswer,
      branchTip("topic"),
      [
        deleteWrite("topic"),
        () => {
          vi.setSystemTime(38_001);
          return deleted();
        },
      ],
    ],
    {
      repo,
      deleted: ["topic"],
      failed: [
        { branch: "second", error: stopped },
        { branch: "third", error: stopped },
      ],
      url: branchUrl,
    },
  );
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

test.each([23_000, 23_001])(
  "rerun read settling at absolute time %i cannot cross the fence even when the timer hasn't fired",
  async (time) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const readStarted = deferred<void>();
    const result = deferred<Response>();
    const call = fixture([
      [
        runRead,
        () => {
          readStarted.resolve();
          return result.promise;
        },
      ],
    ]);
    const pending = call.call(RUN, run);
    await readStarted.promise;
    vi.setSystemTime(time);
    result.resolve(json(defaultRun));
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
    name: RUN,
    params: { ...run, jobId: 9 },
    reads: [[runRead, () => json(defaultRun)]],
    late: jobRead,
    value: () => json({ status: "completed", run_id: 55 }),
  },
  {
    name: ISSUE,
    params: { ...issue, operation: "label", addLabels: ["bug"] },
    reads: [],
    late: labelRead,
    value: () => json([{ name: "bug" }]),
  },
  {
    name: DELETE,
    params: { repo, branches: ["topic"] },
    reads: [
      repoAnswer,
      branchTip("topic"),
      [headRead("topic"), () => json([])],
    ],
    late: baseRead("topic"),
    value: () => json([]),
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

test("host removes credentials in upstream URL and branch names, refusal messages, and logs", async () => {
  const matcher = new RegExp(bearerFixture);
  const rerun = fixture([
    [
      runRead,
      () =>
        json({
          ...defaultRun,
          head_branch: bearerFixture,
          html_url: `https://github.com/acme/app/${bearerFixture}`,
        }),
    ],
    [runWrite, ok],
  ]);
  const result = await rerun.call(RUN, run);
  expect(result).toStrictEqual({
    ok: true,
    text: '{"repo":"acme/app","runId":55,"rerun":"failed-jobs","previousConclusion":"failure","newAttempt":2,"headBranch":null,"url":null}',
  });
  expect(rerun.lines[0]).toBe(
    "github route github_rerun_actions_run client client-test user",
  );
  expect(rerun.lines[1]).toMatch(
    /^tool github_rerun_actions_run client client-test ok \d+ms$/,
  );
  rerun.exact();

  await succeeded(
    ISSUE,
    comment,
    [[commentWrite, () => json({ html_url: "https://example.test/no" })]],
    {
      repo,
      operation: "comment",
      number: 8,
      summary: "Commented on acme/app#8",
    },
  );
  const branch = fixture([
    repoAnswer,
    ...branchPrep(bearerFixture),
    repoAnswer,
    branchTip(bearerFixture),
    [deleteWrite(bearerFixture), deleted],
  ]);
  expect(
    await branch.call(DELETE, { repo, branches: [bearerFixture] }),
  ).toStrictEqual({
    ok: true,
    text: '{"repo":"acme/app","deleted":["[redacted]"],"failed":[],"url":"https://github.com/acme/app/branches"}',
  });
  branch.exact();
  const failure = await refused(
    ISSUE,
    comment,
    [[commentWrite, () => json({ message: `Invalid ${bearerFixture}` }, 422)]],
    "GitHub refused the change (HTTP 422): Invalid [redacted]",
  );
  expect(
    JSON.stringify([...rerun.lines, ...branch.lines, ...failure.lines]),
  ).not.toMatch(matcher);
});
