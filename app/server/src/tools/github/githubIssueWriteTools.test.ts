import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { GithubApiConfig } from "../../githubClient.ts";
import type { GithubIssueApprovalBody } from "@assistant/shared";

vi.mock("../../githubSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../githubSettings.ts")>()),
  githubWriteConfigFor: vi.fn(),
  getGithubDefaultOwner: vi.fn(() => ""),
}));

vi.mock("../../pullRequestInventorySync.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../pullRequestInventorySync.ts")>()),
  invalidateGithubPullRequestWrite: vi.fn(),
}));

const { githubWriteConfigFor } = await import("../../githubSettings.ts");
const { invalidateGithubPullRequestWrite } =
  await import("../../pullRequestInventorySync.ts");
// Importing the tools module also registers the real approval executor.
const { githubMutateIssueTool } = await import("./githubIssueWriteTools.ts");
const {
  createApproval,
  resolveApproval,
  approvalsForSession,
  setApprovalBroadcastForTests,
} = await import("../../pendingApprovals.ts");

type EditFields = Pick<
  GithubIssueApprovalBody,
  | "state"
  | "stateReason"
  | "addAssignees"
  | "removeAssignees"
  | "addLabels"
  | "removeLabels"
>;
const config: GithubApiConfig = {
  token: "fake-issue-writes-token",
  apiBaseUrl: "https://api.github.com",
};
const originalFetch = globalThis.fetch;
const ctxFor = (sessionId: string) => ({
  toolCallId: "c",
  session: {
    sessionId,
    harness: "pi" as const,
    agentType: "assistant" as const,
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
type Exchange = readonly [request: RecordedRequest, response: () => Response];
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

async function propose(
  sessionId: string,
  params: Record<string, unknown>,
  reads: Exchange[],
  expected: {
    title: string;
    summary: string;
    body: GithubIssueApprovalBody;
    text: string;
  },
) {
  const calls = mockGithub(...reads);
  const result = await githubMutateIssueTool.execute(
    { repo: "acme/app", ...params },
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
    status: "pending",
    kind: "githubIssue",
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

async function approve(
  id: string,
  exchanges: Exchange[],
  expected: {
    status: "executed" | "failed";
    body: GithubIssueApprovalBody;
    resultSummary?: string;
    resultUrl?: string;
    error?: string;
  },
) {
  const calls = mockGithub(...exchanges);
  const { card } = await resolveApproval(id, "approved");
  expect(calls).toStrictEqual(exchanges.map(([request]) => request));
  expect({
    status: card.status,
    body: card.body,
    resultSummary: card.resultSummary,
    resultUrl: card.resultUrl,
    error: card.error,
  }).toStrictEqual({
    resultSummary: undefined,
    resultUrl: undefined,
    error: undefined,
    ...expected,
  });
}

const labelPageOne: RecordedRequest = [
  "GET",
  "/repos/acme/app/labels",
  "?per_page=100&page=1",
  undefined,
];
const labels: Exchange = [
  labelPageOne,
  () => json([{ name: "bug" }, { name: "Needs Triage" }]),
];

describe("github_mutate_issue", () => {
  test("create resolves @me and labels over two pages, flags new labels, and writes only on approval", async () => {
    const body = {
      kind: "githubIssue",
      operation: "create",
      repo: "acme/app",
      title: "Crash on start",
      issueBody: "Steps",
      assignees: ["alice", "me"],
      labels: ["bug", "Needs Triage", "flaky"],
      newLabels: ["flaky"],
    } satisfies GithubIssueApprovalBody;
    const id = await propose(
      "issue-create",
      {
        operation: "create",
        title: " Crash on start ",
        body: " Steps ",
        assignees: ["@me", "me"],
        labels: ["BUG", "needs triage", "flaky"],
      },
      [
        [["GET", "/user", "", undefined], () => json({ login: "alice" })],
        [
          labelPageOne,
          () =>
            json([
              { name: "bug" },
              ...Array.from({ length: 99 }, (_, i) => ({
                name: `filler-${i}`,
              })),
            ]),
        ],
        [
          ["GET", "/repos/acme/app/labels", "?per_page=100&page=2", undefined],
          () => json([{ name: "Needs Triage" }]),
        ],
      ],
      {
        title: "Create GitHub issue in acme/app",
        summary: "Crash on start",
        body,
        text: "Prepared a GitHub issue create proposal for acme/app pending your approval. Approving creates new label(s): flaky. Do not claim it succeeded until the approved result appears. When you ask the user to decide, link the card: [Create GitHub issue in acme/app](pa://approval/<card-id>).",
      },
    );
    await approve(
      id,
      [
        [
          [
            "POST",
            "/repos/acme/app/issues",
            "",
            {
              title: "Crash on start",
              body: "Steps",
              labels: ["bug", "Needs Triage", "flaky"],
              assignees: ["alice", "me"],
            },
          ],
          () =>
            json(
              {
                number: 12,
                html_url: "https://github.com/acme/app/issues/12",
                labels: ["bug", "Needs Triage", "flaky"],
                assignees: [{ login: "alice" }, { login: "me" }],
              },
              201,
            ),
        ],
      ],
      {
        status: "executed",
        body: { ...body, resultNumber: 12 },
        resultSummary: "Created acme/app#12",
        resultUrl: "https://github.com/acme/app/issues/12",
      },
    );
  });

  test("create stays executed when GitHub silently drops a label and an assignee", async () => {
    const body = {
      kind: "githubIssue",
      operation: "create",
      repo: "acme/app",
      title: "T",
      labels: ["bug"],
      assignees: ["octo"],
    } satisfies GithubIssueApprovalBody;
    const id = await propose(
      "issue-create-dropped",
      { operation: "create", title: "T", labels: ["bug"], assignees: ["octo"] },
      [labels],
      {
        title: "Create GitHub issue in acme/app",
        summary: "T",
        body,
        text: "Prepared a GitHub issue create proposal for acme/app pending your approval. Do not claim it succeeded until the approved result appears. When you ask the user to decide, link the card: [Create GitHub issue in acme/app](pa://approval/<card-id>).",
      },
    );
    await approve(
      id,
      [
        [
          [
            "POST",
            "/repos/acme/app/issues",
            "",
            { title: "T", body: "", labels: ["bug"], assignees: ["octo"] },
          ],
          () => json({ number: 13, labels: [], assignees: [] }, 201),
        ],
      ],
      {
        status: "executed",
        body: { ...body, resultNumber: 13 },
        resultSummary:
          "Created acme/app#13; warning: GitHub did not apply label bug, assignee octo (the token needs push access, and an assignee needs access to the repository)",
      },
    );
  });

  test.each([
    {
      name: "comment URL",
      response: { html_url: "https://github.com/acme/app/issues/9#c1" },
      url: "https://github.com/acme/app/issues/9#c1",
    },
    {
      name: "issue URL fallback",
      response: {},
      url: "https://github.com/acme/app/issues/9",
    },
  ])("comment returns the $name", async ({ name, response, url }) => {
    const body = {
      kind: "githubIssue",
      operation: "comment",
      repo: "acme/app",
      number: 9,
      commentBody: "Fixed in #10",
    } satisfies GithubIssueApprovalBody;
    const id = await propose(
      `issue-comment-${name}`,
      { operation: "comment", number: 9, comment: " Fixed in #10 " },
      [],
      {
        title: "Comment on acme/app#9",
        summary: "acme/app#9",
        body,
        text: "Prepared a GitHub issue comment proposal for acme/app#9 pending your approval. Do not claim it succeeded until the approved result appears. When you ask the user to decide, link the card: [Comment on acme/app#9](pa://approval/<card-id>).",
      },
    );
    await approve(
      id,
      [
        [
          [
            "POST",
            "/repos/acme/app/issues/9/comments",
            "",
            { body: "Fixed in #10" },
          ],
          () => json(response, 201),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "Commented on acme/app#9",
        resultUrl: url,
      },
    );
  });

  const editBody = {
    kind: "githubIssue",
    operation: "edit",
    repo: "acme/app",
    number: 8,
  } as const;
  const editText =
    "Prepared a GitHub issue edit proposal for acme/app#8 pending your approval. Do not claim it succeeded until the approved result appears. When you ask the user to decide, link the card: [Edit acme/app#8](pa://approval/<card-id>).";
  const readIssue: RecordedRequest = [
    "GET",
    "/repos/acme/app/issues/8",
    "",
    undefined,
  ];

  test.each([
    {
      name: "title and body snapshot",
      params: { title: " Renamed ", body: "" },
      response: () => json({ title: "Old title", body: "Old **description**" }),
      fields: {
        title: "Renamed",
        issueBody: "",
        previousTitle: "Old title",
        previousIssueBody: "Old **description**",
      },
      patch: { title: "Renamed", body: "" },
      summary: "retitle · replace description",
      resultSummary: "acme/app#8 — retitle, replace description",
    },
    {
      name: "only the changed field, with a null old body",
      params: { body: "New **description**" },
      response: () => json({ title: "Old title", body: null }),
      fields: { issueBody: "New **description**", previousIssueBody: "" },
      patch: { body: "New **description**" },
      summary: "replace description",
      resultSummary: "acme/app#8 — replace description",
    },
    {
      name: "no previous fields on snapshot failure",
      params: { title: "Renamed", body: "New **description**" },
      response: () => json({ message: "boom" }, 502),
      fields: { title: "Renamed", issueBody: "New **description**" },
      patch: { title: "Renamed", body: "New **description**" },
      summary: "retitle · replace description",
      resultSummary: "acme/app#8 — retitle, replace description",
    },
  ])(
    "edit records $name",
    async ({
      name,
      params,
      response,
      fields,
      patch,
      summary,
      resultSummary,
    }) => {
      const body = { ...editBody, ...fields };
      const id = await propose(
        `issue-edit-${name}`,
        { operation: "edit", number: 8, ...params },
        [[readIssue, response]],
        {
          title: "Edit acme/app#8",
          summary,
          body,
          text: editText,
        },
      );
      await approve(
        id,
        [
          [
            ["PATCH", "/repos/acme/app/issues/8", "", patch],
            () => json({ number: 8 }),
          ],
        ],
        {
          status: "executed",
          body,
          resultSummary,
          resultUrl: "https://github.com/acme/app/issues/8",
        },
      );
    },
  );

  test("an edit cancelled while preparing the snapshot proposes nothing", async () => {
    const sessionId = "issue-edit-aborted";
    // The test endpoint still answers the snapshot read despite cancellation.
    const calls = mockGithub([
      readIssue,
      () => json({ title: "Old", body: "" }),
    ]);
    await expect(
      githubMutateIssueTool.execute(
        { repo: "acme/app", operation: "edit", number: 8, title: "New" },
        {
          ...ctxFor(sessionId),
          signal: AbortSignal.abort(
            new DOMException("This operation was aborted", "AbortError"),
          ),
        } as never,
      ),
    ).rejects.toHaveProperty("message", "This operation was aborted");
    expect(calls).toStrictEqual([readIssue]);
    expect(approvalsForSession(sessionId)).toStrictEqual([]);
  });

  test.each([
    {
      name: "close with a reason",
      fields: { state: "closed", stateReason: "not_planned" },
      patch: { state: "closed", state_reason: "not_planned" },
      summary: "close (not planned)",
      resultSummary: "acme/app#8 — close (not planned)",
    },
    {
      name: "close without a reason",
      fields: { state: "closed" },
      patch: { state: "closed", state_reason: "completed" },
      summary: "close",
      resultSummary: "acme/app#8 — close",
    },
    {
      name: "reopen",
      fields: { state: "open" },
      patch: { state: "open" },
      summary: "reopen",
      resultSummary: "acme/app#8 — reopen",
    },
  ] as const)(
    "edit can $name",
    async ({ name, fields, patch, summary, resultSummary }) => {
      const body = { ...editBody, ...fields };
      const id = await propose(
        `issue-${name}`,
        { operation: "edit", number: 8, ...fields },
        [],
        {
          title: "Edit acme/app#8",
          summary,
          body,
          text: editText,
        },
      );
      await approve(
        id,
        [
          [
            ["PATCH", "/repos/acme/app/issues/8", "", patch],
            () => json({ state: fields.state }),
          ],
        ],
        {
          status: "executed",
          body,
          resultSummary,
          resultUrl: "https://github.com/acme/app/issues/8",
        },
      );
    },
  );

  test("edit assigns before unassigning and checks the returned logins case-insensitively", async () => {
    const body = {
      ...editBody,
      addAssignees: ["alice"],
      removeAssignees: ["octo"],
    };
    const id = await propose(
      "issue-assignees",
      {
        operation: "edit",
        number: 8,
        addAssignees: [" @alice ", "alice"],
        removeAssignees: ["@octo"],
      },
      [],
      {
        title: "Edit acme/app#8",
        summary: "assign alice · unassign octo",
        body,
        text: editText,
      },
    );
    await approve(
      id,
      [
        [
          [
            "POST",
            "/repos/acme/app/issues/8/assignees",
            "",
            { assignees: ["alice"] },
          ],
          () => json({ assignees: [{ login: "Alice" }, { login: "octo" }] }),
        ],
        [
          [
            "DELETE",
            "/repos/acme/app/issues/8/assignees",
            "",
            { assignees: ["octo"] },
          ],
          () => json({ assignees: [{ login: "Alice" }] }),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "acme/app#8 — assign alice; unassign octo",
        resultUrl: "https://github.com/acme/app/issues/8",
      },
    );
  });

  test("label adds and removes labels on a pull request and invalidates its inventory", async () => {
    const body = {
      kind: "githubIssue",
      operation: "label",
      repo: "acme/app",
      number: 7,
      addLabels: ["bug"],
      removeLabels: ["Needs Triage"],
    } satisfies GithubIssueApprovalBody;
    const id = await propose(
      "issue-label",
      {
        operation: "label",
        number: 7,
        addLabels: ["BUG"],
        removeLabels: ["Needs Triage"],
      },
      [labels],
      {
        title: "Change labels on acme/app#7",
        summary: "add label bug · remove label Needs Triage",
        body,
        text: "Prepared a GitHub issue label proposal for acme/app#7 pending your approval. Do not claim it succeeded until the approved result appears. When you ask the user to decide, link the card: [Change labels on acme/app#7](pa://approval/<card-id>).",
      },
    );
    await approve(
      id,
      [
        [
          ["POST", "/repos/acme/app/issues/7/labels", "", { labels: ["bug"] }],
          () => json([{ name: "bug" }]),
        ],
        [
          [
            "DELETE",
            "/repos/acme/app/issues/7/labels/Needs%20Triage",
            "",
            undefined,
          ],
          () => new Response(null, { status: 204 }),
        ],
      ],
      {
        status: "executed",
        body,
        resultSummary: "acme/app#7 — add label bug; remove label Needs Triage",
        resultUrl: "https://github.com/acme/app/issues/7",
      },
    );
    expect(invalidateGithubPullRequestWrite).toHaveBeenCalledWith(
      "acme",
      "app",
      7,
    );
  });

  const removeWip = {
    kind: "githubIssue",
    operation: "label",
    repo: "acme/app",
    number: 8,
    removeLabels: ["wip"],
  } satisfies GithubIssueApprovalBody;
  const removeWipError =
    'GitHub API returned HTTP 404 for DELETE /repos/acme/app/issues/8/labels/wip: {"message":"Not Found"}';
  test.each([
    {
      name: "label absent",
      read: () => json({ labels: [] }),
      output: {
        status: "executed",
        resultSummary: "acme/app#8 — remove label wip",
        resultUrl: "https://github.com/acme/app/issues/8",
      },
    },
    {
      name: "label still present",
      read: () => json({ labels: [{ name: "WIP" }] }),
      output: { status: "failed", error: removeWipError },
    },
    {
      name: "issue unreadable",
      read: () => json({ message: "Issue not found" }, 404),
      output: { status: "failed", error: removeWipError },
    },
  ] as const)(
    "reads the issue after a remove-label 404: $name",
    async ({ name, read, output }) => {
      const id = await propose(
        `issue-label-404-${name}`,
        { operation: "label", number: 8, removeLabels: ["wip"] },
        [],
        {
          title: "Change labels on acme/app#8",
          summary: "remove label wip",
          body: removeWip,
          text: "Prepared a GitHub issue label proposal for acme/app#8 pending your approval. Do not claim it succeeded until the approved result appears. When you ask the user to decide, link the card: [Change labels on acme/app#8](pa://approval/<card-id>).",
        },
      );
      await approve(
        id,
        [
          [
            ["DELETE", "/repos/acme/app/issues/8/labels/wip", "", undefined],
            () => json({ message: "Not Found" }, 404),
          ],
          [readIssue, read],
        ],
        { ...output, body: removeWip },
      );
    },
  );

  test.each([
    {
      name: "close",
      fields: { state: "closed" },
      summary: "close",
      exchanges: [
        [
          [
            "PATCH",
            "/repos/acme/app/issues/8",
            "",
            { state: "closed", state_reason: "completed" },
          ],
          () => json({ state: "open" }),
        ],
      ],
      error:
        "GitHub answered but did not close it on acme/app#8; the token needs push access, and an assignee needs access to the repository.",
    },
    {
      name: "reopen",
      fields: { state: "open" },
      summary: "reopen",
      exchanges: [
        [
          ["PATCH", "/repos/acme/app/issues/8", "", { state: "open" }],
          () => json({ state: "closed" }),
        ],
      ],
      error:
        "GitHub answered but did not reopen it on acme/app#8; the token needs push access, and an assignee needs access to the repository.",
    },
    {
      name: "assign",
      fields: { addAssignees: ["octo"] },
      summary: "assign octo",
      exchanges: [
        [
          [
            "POST",
            "/repos/acme/app/issues/8/assignees",
            "",
            { assignees: ["octo"] },
          ],
          () => json({ assignees: [] }),
        ],
      ],
      error:
        "GitHub answered but did not assign octo on acme/app#8; the token needs push access, and an assignee needs access to the repository.",
    },
    {
      name: "unassign",
      fields: { removeAssignees: ["octo"] },
      summary: "unassign octo",
      exchanges: [
        [
          [
            "DELETE",
            "/repos/acme/app/issues/8/assignees",
            "",
            { assignees: ["octo"] },
          ],
          () => json({ assignees: [{ login: "Octo" }] }),
        ],
      ],
      error:
        "GitHub answered but did not unassign octo on acme/app#8; the token needs push access, and an assignee needs access to the repository.",
    },
    {
      name: "add label",
      fields: { addLabels: ["bug"] },
      summary: "add label bug",
      exchanges: [
        [
          ["POST", "/repos/acme/app/issues/8/labels", "", { labels: ["bug"] }],
          () => json([]),
        ],
      ],
      error:
        "GitHub answered but did not add label bug on acme/app#8; the token needs push access, and an assignee needs access to the repository.",
    },
  ] satisfies Array<{
    name: string;
    fields: EditFields;
    summary: string;
    exchanges: Exchange[];
    error: string;
  }>)(
    "edit fails when GitHub answers 2xx but does not $name",
    async ({ name, fields, summary, exchanges, error }) => {
      const body = { ...editBody, ...fields };
      const id = await propose(
        `issue-ignored-${name}`,
        { operation: "edit", number: 8, ...fields },
        name === "add label" ? [labels] : [],
        {
          title: "Edit acme/app#8",
          summary,
          body,
          text: editText,
        },
      );
      await approve(id, exchanges, { status: "failed", body, error });
    },
  );

  test.each([
    {
      name: "one landed step",
      fields: {
        state: "closed",
        stateReason: "not_planned",
        addAssignees: ["alice"],
      },
      summary: "close (not planned) · assign alice",
      reads: [],
      exchanges: [
        [
          [
            "PATCH",
            "/repos/acme/app/issues/8",
            "",
            { state: "closed", state_reason: "not_planned" },
          ],
          () => json({ state: "closed" }),
        ],
        [
          [
            "POST",
            "/repos/acme/app/issues/8/assignees",
            "",
            { assignees: ["alice"] },
          ],
          () => json({ message: "boom" }, 422),
        ],
      ],
      error:
        'GitHub API returned HTTP 422 for POST /repos/acme/app/issues/8/assignees: {"message":"boom"} — already applied: close (not planned)',
    },
    {
      name: "two landed steps",
      fields: {
        state: "open",
        addAssignees: ["alice"],
        addLabels: ["bug"],
        removeLabels: ["wip"],
      },
      summary: "reopen · assign alice · add label bug · remove label wip",
      reads: [labels],
      exchanges: [
        [
          ["PATCH", "/repos/acme/app/issues/8", "", { state: "open" }],
          () => json({ state: "open" }),
        ],
        [
          [
            "POST",
            "/repos/acme/app/issues/8/assignees",
            "",
            { assignees: ["alice"] },
          ],
          () => json({ assignees: [{ login: "alice" }] }),
        ],
        [
          ["POST", "/repos/acme/app/issues/8/labels", "", { labels: ["bug"] }],
          () => json([]),
        ],
      ],
      error:
        "GitHub answered but did not add label bug on acme/app#8; the token needs push access, and an assignee needs access to the repository. — already applied: reopen; assign alice",
    },
  ] satisfies Array<{
    name: string;
    fields: EditFields;
    summary: string;
    reads: Exchange[];
    exchanges: Exchange[];
    error: string;
  }>)(
    "names $name and stops on a partial failure",
    async ({ name, fields, summary, reads, exchanges, error }) => {
      const body = { ...editBody, ...fields };
      const id = await propose(
        `issue-partial-${name}`,
        { operation: "edit", number: 8, ...fields },
        reads,
        {
          title: "Edit acme/app#8",
          summary,
          body,
          text: editText,
        },
      );
      await approve(id, exchanges, { status: "failed", body, error });
    },
  );

  test.each([
    {
      name: "unknown operation",
      input: { operation: "delete" },
      error: "operation must be create, edit, comment, or label.",
    },
    {
      name: "edit without number",
      input: { operation: "edit" },
      error: "edit needs the issue or pull-request number.",
    },
    {
      name: "label without number",
      input: { operation: "label", number: 0 },
      error: "label needs the issue or pull-request number.",
    },
    {
      name: "comment without number",
      input: { operation: "comment", number: Infinity },
      error: "comment needs the issue or pull-request number.",
    },
    {
      name: "blank create title",
      input: { operation: "create", title: " " },
      error: "create needs a non-empty title.",
    },
    {
      name: "blank comment",
      input: { operation: "comment", number: 8, comment: " " },
      error: "comment needs non-empty comment text.",
    },
    {
      name: "dot-only remove label",
      input: { operation: "label", number: 8, removeLabels: [".", ".."] },
      error:
        "Cannot remove label '.', '..': GitHub's remove-label URL cannot address a name of only dots. Remove it in the GitHub UI.",
    },
    {
      name: "control character in remove label",
      input: { operation: "label", number: 8, removeLabels: ["a\u0000b"] },
      error:
        'Cannot remove label "a\\u0000b": a label to remove must have at most 256 characters and no control characters.',
    },
    {
      name: "remove label longer than 256 characters",
      input: { operation: "label", number: 8, removeLabels: ["x".repeat(257)] },
      error: `Cannot remove label "${"x".repeat(257)}": a label to remove must have at most 256 characters and no control characters.`,
    },
    {
      name: "blank edit title",
      input: { operation: "edit", number: 8, title: " " },
      error: "title cannot be empty.",
    },
    {
      name: "reason when reopening",
      input: {
        operation: "edit",
        number: 8,
        state: "open",
        stateReason: "completed",
      },
      error: "stateReason applies only with state: closed.",
    },
    {
      name: "no edit fields",
      input: { operation: "edit", number: 8 },
      error: "Name at least one field to change.",
    },
    {
      name: "no labels",
      input: { operation: "label", number: 8, addLabels: [" "] },
      error: "Name at least one label to add or remove.",
    },
  ])(
    "refuses $name before any request or approval",
    async ({ name, input, error }) => {
      const sessionId = `issue-refused-${name}`;
      const calls = mockGithub();
      await expect(
        githubMutateIssueTool.execute(
          { repo: "acme/app", ...input },
          ctxFor(sessionId) as never,
        ),
      ).rejects.toHaveProperty("message", error);
      expect(calls).toStrictEqual([]);
      expect(approvalsForSession(sessionId)).toStrictEqual([]);
    },
  );

  test("refuses @me when the configured token cannot resolve a login", async () => {
    const sessionId = "issue-refused-self";
    // The local client caches a successful /user lookup by token.
    vi.mocked(githubWriteConfigFor).mockReturnValue({
      token: "fake-unresolved-user-token",
      apiBaseUrl: "https://api.github.com",
    });
    const user: RecordedRequest = ["GET", "/user", "", undefined];
    const calls = mockGithub([
      user,
      () => json({ message: "Unauthorized" }, 401),
    ]);
    await expect(
      githubMutateIssueTool.execute(
        {
          repo: "acme/app",
          operation: "edit",
          number: 8,
          addAssignees: ["@me"],
        },
        ctxFor(sessionId) as never,
      ),
    ).rejects.toHaveProperty(
      "message",
      "Could not resolve '@me': the configured GitHub token did not return an authenticated user.",
    );
    expect(calls).toStrictEqual([user]);
    expect(approvalsForSession(sessionId)).toStrictEqual([]);
  });

  test("executor refuses a stored proposal missing its issue number", async () => {
    const body = {
      kind: "githubIssue",
      operation: "comment",
      repo: "acme/app",
      commentBody: "Fixed",
    } satisfies GithubIssueApprovalBody;
    const { id } = createApproval({
      sessionId: "issue-malformed-card",
      kind: "githubIssue",
      title: "Malformed proposal",
      body,
    });
    await approve(id, [], {
      status: "failed",
      body,
      error: "Proposal is missing its issue number.",
    });
  });
});
