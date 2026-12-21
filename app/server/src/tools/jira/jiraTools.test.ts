import { afterEach, describe, expect, test, vi } from "vitest";

// Mock the Jira config + network layer so jira_lookup runs offline. importActual
// keeps every other real export (normalizeProject/normalizeJiraUser/jiraBaseUrl/...)
// so only the credential + HTTP seams are stubbed.
vi.mock("../../jiraSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../jiraSettings.ts")>()),
  getJiraToolConfig: () => ({
    jiraHost: "example.atlassian.net",
    atlassianEmail: "a@b.c",
    atlassianToken: "t",
  }),
}));

vi.mock("../../jiraFieldCache.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../jiraFieldCache.ts")>()),
  getJiraFieldMap: vi.fn(async () => ({
    byId: new Map(),
    byNameLower: new Map(),
    fetchedAt: 1_000,
  })),
}));

vi.mock("../../jiraIssueLinkTypeCache.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../jiraIssueLinkTypeCache.ts")>()),
  getJiraIssueLinkTypes: vi.fn(async () => [
    { id: "1010", name: "Blocks", inward: "is blocked by", outward: "blocks" },
    {
      id: "1000",
      name: "Relates",
      inward: "relates to",
      outward: "relates to",
    },
  ]),
}));

vi.mock("../../jiraClient.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../jiraClient.ts")>()),
  // projects use /project/search (paged object); users use /user*/search (array);
  // a single issue fetch returns a minimal issue for mutation building.
  jiraGet: vi.fn(async (_config: unknown, path: string) => {
    if (path.includes("/user")) return [];
    if (path === "/rest/api/3/mypermissions")
      return {
        permissions: {
          ADD_COMMENTS: { havePermission: true },
          LINK_ISSUES: { havePermission: true },
        },
      };
    if (path === "/rest/api/3/issue/createmeta")
      return {
        projects: [
          {
            key: "OPS",
            issuetypes: [
              {
                name: "Task",
                fields: { description: { name: "Description" } },
              },
              {
                name: "Sub-task",
                fields: {
                  description: { name: "Description" },
                  labels: { name: "Labels" },
                },
              },
            ],
          },
        ],
      };
    if (path.endsWith("/editmeta"))
      return {
        fields: {
          summary: { name: "Summary" },
          description: { name: "Description" },
        },
      };
    if (/\/rest\/api\/3\/issue\/[^/]+$/.test(path))
      return {
        id: "10001",
        key: "NEB-1",
        fields: {
          summary: "Subject",
          status: { name: "Open" },
          issuelinks: [
            {
              id: "9001",
              type: {
                name: "Blocks",
                inward: "is blocked by",
                outward: "blocks",
              },
              outwardIssue: {
                key: "NEB-2",
                fields: { summary: "Target", status: { name: "Open" } },
              },
            },
          ],
        },
      };
    return { values: [], total: 0, isLast: true, startAt: 0 };
  }),
  jiraPost: vi.fn(async () => ({})),
  jiraPut: vi.fn(async () => ({})),
  jiraDelete: vi.fn(async () => ({})),
}));

import {
  BIG_ISSUES,
  JQL_BIG,
  JQL_FIELDS,
  JQL_PAGED,
  JQL_RENDER,
  PAGED_SEARCH_BODIES,
  fieldsSearchPayload,
  fixtureFieldMap,
  jiraReadAnswer,
  pagedSearchPayload,
  projectsLookupPayload,
  renderSearchPayload,
  usersLookupPayload,
} from "../../test/jiraReadFixtures.ts";
import { AtlassianHttpError } from "../../atlassian/atlassianFetch.ts";
import {
  attachmentsLookupPayload,
  issueAttachmentsBody,
} from "../../test/jiraAttachmentFixtures.ts";

// Importing jiraTools also registers the "jiraIssue" approval executor.
const {
  assistantJiraTools,
  jiraLookupTool,
  jiraGetIssueTool,
  jiraMutateIssueTool,
} = await import("./jiraTools.ts");
const { dropNulls } = await import("../../jiraLookup.ts");
const {
  approvalsForSession,
  reconcileLegacyPartialApprovalCard,
  resolveApproval,
  setApprovalBroadcastForTests,
} = await import("../../pendingApprovals.ts");
const { jiraGet, jiraPost, jiraPut, jiraDelete } =
  await import("../../jiraClient.ts");
const { getJiraFieldMap } = await import("../../jiraFieldCache.ts");
const defaultGetJiraFieldMap = vi
  .mocked(getJiraFieldMap)
  .getMockImplementation()!;
const defaultJiraGet = vi.mocked(jiraGet).getMockImplementation()!;
const defaultJiraPost = vi.mocked(jiraPost).getMockImplementation()!;
const defaultJiraPut = vi.mocked(jiraPut).getMockImplementation()!;

setApprovalBroadcastForTests(() => {});

let mutateSession = 0;
function runMutate(sessionId: string, items: unknown[]) {
  return jiraMutateIssueTool.execute(
    { items } as never,
    { session: { sessionId } } as never,
  );
}

function proposalItems(sessionId: string) {
  const card = approvalsForSession(sessionId).at(-1);
  if (!card || card.body.kind !== "jiraIssue")
    throw new Error("no jira approval staged");
  return card.body.items;
}

function runLookup(params: Record<string, unknown>) {
  return jiraLookupTool.execute(params as never, {} as never);
}

function parseText(
  result: Awaited<ReturnType<typeof runLookup>>,
): Record<string, unknown> {
  const text =
    result.content?.[0]?.type === "text" ? result.content[0].text : "";
  return JSON.parse(text) as Record<string, unknown>;
}

describe("dropNulls", () => {
  test("drops null/undefined/empty-string/empty-array but keeps false and 0", () => {
    expect(
      dropNulls({
        a: null,
        b: undefined,
        c: "",
        d: [],
        e: false,
        f: 0,
        g: "x",
        h: [1],
      }),
    ).toEqual({
      e: false,
      f: 0,
      g: "x",
      h: [1],
    });
  });
});

describe("jira_lookup kind dispatch + payload invariants", () => {
  test("kind=fields returns kind=fields, keeps the fields array even when empty, and omits null scalar keys", async () => {
    const payload = parseText(await runLookup({ kind: "fields" }));
    expect(payload.kind).toBe("fields");
    expect(Array.isArray(payload.fields)).toBe(true);
    expect(payload.fields).toEqual([]);
    // null scalars (query/custom/orderable/searchable) are omitted, not echoed as null.
    for (const key of ["query", "custom", "orderable", "searchable"]) {
      expect(key in payload).toBe(false);
    }
    // No value in the payload is literally null.
    expect(Object.values(payload).some((v) => v === null)).toBe(false);
  });

  test("kind=projects returns kind=projects with a projects array", async () => {
    const payload = parseText(
      await runLookup({ kind: "projects", maxResults: 5 }),
    );
    expect(payload.kind).toBe("projects");
    expect(Array.isArray(payload.projects)).toBe(true);
    expect(payload.projects).toEqual([]);
  });

  test("kind=users returns kind=users with a users array", async () => {
    const payload = parseText(
      await runLookup({ kind: "users", maxResults: 5 }),
    );
    expect(payload.kind).toBe("users");
    expect(Array.isArray(payload.users)).toBe(true);
    expect(payload.users).toEqual([]);
  });

  test("kind=issueLinkTypes returns cached link types with inward/outward phrases", async () => {
    const payload = parseText(await runLookup({ kind: "issueLinkTypes" }));
    expect(payload.kind).toBe("issueLinkTypes");
    expect(payload.linkTypes).toEqual([
      {
        id: "1010",
        name: "Blocks",
        inward: "is blocked by",
        outward: "blocks",
      },
      {
        id: "1000",
        name: "Relates",
        inward: "relates to",
        outward: "relates to",
      },
    ]);
  });

  test("kind=issueLinkTypes filters by query over name/inward/outward", async () => {
    const payload = parseText(
      await runLookup({ kind: "issueLinkTypes", query: "blocked" }),
    );
    expect(
      (payload.linkTypes as Array<{ name: string }>).map((type) => type.name),
    ).toEqual(["Blocks"]);
  });

  test("content text is compact (non-pretty) JSON", async () => {
    const result = await runLookup({ kind: "fields" });
    const text =
      result.content?.[0]?.type === "text" ? result.content[0].text : "";
    expect(text).not.toContain("\n");
    expect(text.startsWith("{")).toBe(true);
  });
});

describe("assistantJiraTools registry", () => {
  test("exposes the consolidated 5-tool surface and no legacy discovery tools", () => {
    const names = assistantJiraTools.map((tool) => tool.name).sort();
    expect(names).toEqual([
      "jira_download_attachment",
      "jira_get_issue",
      "jira_lookup",
      "jira_mutate_issue",
      "jira_search_issues",
    ]);
    expect(names).not.toContain("jira_list_fields");
    expect(names).not.toContain("jira_list_projects");
    expect(names).not.toContain("jira_search_users");
  });
});

describe("jira_get_issue issue links", () => {
  test("surfaces normalized issueLinks with direction and relationship phrase", async () => {
    const result = await jiraGetIssueTool.execute(
      { issue: "NEB-1" } as never,
      {} as never,
    );
    const text =
      result.content?.[0]?.type === "text" ? result.content[0].text : "";
    const payload = JSON.parse(text) as {
      issue: { issueLinks: Array<Record<string, unknown>> };
    };
    expect(payload.issue.issueLinks).toEqual([
      {
        id: "9001",
        type: "Blocks",
        direction: "outward",
        relationship: "blocks",
        issue: {
          id: null,
          key: "NEB-2",
          issueUrl: "https://example.atlassian.net/browse/NEB-2",
          summary: "Target",
          issueType: null,
          status: "Open",
        },
      },
    ]);
  });
});

describe("jira_mutate_issue issue links (approval subsystem)", () => {
  test("builds an add link change resolving the type name and direction", async () => {
    const sid = `jira-mut-${(mutateSession += 1)}`;
    await runMutate(sid, [
      {
        issue: "NEB-1",
        linkChanges: [
          { op: "add", type: "blocks", direction: "outward", issue: "neb-2" },
        ],
      },
    ]);
    const link = proposalItems(sid)[0]!.linkChanges![0]!;
    expect(link).toMatchObject({
      op: "add",
      type: "Blocks",
      direction: "outward",
      relationship: "blocks",
      targetIssueKey: "NEB-2",
    });
  });

  test("rejects a remove link change without a linkId", async () => {
    await expect(
      runMutate(`jira-mut-${(mutateSession += 1)}`, [
        { issue: "NEB-1", linkChanges: [{ op: "remove" }] },
      ]),
    ).rejects.toThrow(/linkId/);
  });

  test("rejects an unknown link type", async () => {
    await expect(
      runMutate(`jira-mut-${(mutateSession += 1)}`, [
        {
          issue: "NEB-1",
          linkChanges: [
            { op: "add", type: "Nope", direction: "outward", issue: "NEB-2" },
          ],
        },
      ]),
    ).rejects.toThrow(/Unknown Jira issue link type/);
  });

  test("approving creates a link with outward=subject, inward=target and marks it ok", async () => {
    vi.mocked(jiraPost).mockClear();
    const sid = `jira-mut-${(mutateSession += 1)}`;
    await runMutate(sid, [
      {
        issue: "NEB-1",
        linkChanges: [
          { op: "add", type: "Blocks", direction: "outward", issue: "NEB-2" },
        ],
      },
    ]);
    const approvalId = approvalsForSession(sid).at(-1)!.id;
    const { card } = await resolveApproval(approvalId, "approved");
    expect(card.status).toBe("executed");
    expect(vi.mocked(jiraPost)).toHaveBeenCalledWith(
      expect.anything(),
      "/rest/api/3/issueLink",
      {
        type: { name: "Blocks" },
        inwardIssue: { key: "NEB-2" },
        outwardIssue: { key: "NEB-1" },
      },
    );
    expect(proposalItems(sid)[0]!.linkChanges![0]!.resultOk).toBe(true);
  });

  test("approving deletes a link by id for op=remove", async () => {
    vi.mocked(jiraDelete).mockClear();
    const sid = `jira-mut-${(mutateSession += 1)}`;
    await runMutate(sid, [
      { issue: "NEB-1", linkChanges: [{ op: "remove", linkId: "55555" }] },
    ]);
    const { card } = await resolveApproval(
      approvalsForSession(sid).at(-1)!.id,
      "approved",
    );
    expect(vi.mocked(jiraDelete)).toHaveBeenCalledWith(
      expect.anything(),
      "/rest/api/3/issueLink/55555",
    );
    expect(card.status).toBe("executed");
  });

  test("rejecting records the decision without any write", async () => {
    vi.mocked(jiraPost).mockClear();
    const sid = `jira-mut-${(mutateSession += 1)}`;
    await runMutate(sid, [
      {
        issue: "NEB-1",
        linkChanges: [
          { op: "add", type: "Blocks", direction: "outward", issue: "NEB-2" },
        ],
      },
    ]);
    const { card, outcomePrompt } = await resolveApproval(
      approvalsForSession(sid).at(-1)!.id,
      "rejected",
    );
    expect(card.status).toBe("rejected");
    expect(vi.mocked(jiraPost)).not.toHaveBeenCalled();
    expect(outcomePrompt).toContain("REJECTED");
  });
});

describe("legacy Jira approval reconciliation", () => {
  test("recovers a created issue key from the old post-create link failure shape", () => {
    const card = reconcileLegacyPartialApprovalCard({
      renderKind: "approval",
      id: "legacy",
      sessionId: "s1",
      kind: "jiraIssue",
      status: "failed",
      decision: "approved",
      title: "Create OPS issue",
      createdAt: 1,
      error:
        "All 1 Jira change(s) failed: add link Relates OPS-96↔OPS-95: permission denied",
      body: {
        kind: "jiraIssue",
        jiraHost: "example.atlassian.net",
        items: [
          {
            clientId: "c1",
            issueKey: "",
            operation: "create",
            createProjectKey: "OPS",
            createIssueType: "Sub-task",
            createSummary: "Test",
            fieldChanges: [],
          },
        ],
      },
    });
    expect(card).toMatchObject({
      status: "executed",
      resultSummary: "Created OPS-96 with warnings",
      resultUrl: "https://example.atlassian.net/browse/OPS-96",
    });
    // A successful execution CLEARS the error, so the key is gone rather than
    // present-and-undefined; assert what a reader sees.
    expect(card.error).toBeUndefined();
    if (card.body.kind !== "jiraIssue")
      throw new Error("unexpected approval kind");
    expect(card.body.items[0]).toMatchObject({
      issueKey: "OPS-96",
      resultIssueKey: "OPS-96",
      warning: expect.stringContaining("Issue created, but"),
    });
  });
});

describe("jira_mutate_issue create & comment", () => {
  test("create validates required fields, stages a create item, and posts on approval", async () => {
    await expect(
      runMutate("jira-c-x", [
        { operation: "create", issueType: "Task", summary: "x" },
      ]),
    ).rejects.toThrow(/projectKey/);

    vi.mocked(jiraPost).mockClear();
    vi.mocked(jiraPost).mockImplementationOnce(async () => ({
      key: "OPS-100",
    }));
    const sid = `jira-create-${(mutateSession += 1)}`;
    await runMutate(sid, [
      {
        operation: "create",
        projectKey: "ops",
        issueType: "Task",
        summary: "General engineering",
        description: "## Context\n\n- line 1\n- line 2",
      },
    ]);
    const staged = proposalItems(sid)[0]!;
    expect(staged.operation).toBe("create");
    expect(staged.createProjectKey).toBe("OPS");
    expect(staged.issueKey).toBe("");

    const { card } = await resolveApproval(
      approvalsForSession(sid).at(-1)!.id,
      "approved",
    );
    expect(card.status).toBe("executed");
    const call = vi
      .mocked(jiraPost)
      .mock.calls.find((c) => c[1] === "/rest/api/3/issue");
    expect(call).toBeTruthy();
    const createBody = call![2] as {
      fields: {
        project: { key: string };
        issuetype: { name: string };
        description: { type: string; content: Array<{ type: string }> };
      };
    };
    expect(createBody.fields.project.key).toBe("OPS");
    expect(createBody.fields.description).toMatchObject({
      type: "doc",
      content: [{ type: "heading" }, { type: "bulletList" }],
    });
    if (card.body.kind === "jiraIssue")
      expect(card.body.items[0]!.resultIssueKey).toBe("OPS-100");
  });

  test("rejects unsupported create fields before approval using Jira create metadata", async () => {
    vi.mocked(jiraGet).mockImplementation(async (config, path, query) => {
      if (path === "/rest/api/3/issue/createmeta") {
        return {
          projects: [
            { key: "OPS", issuetypes: [{ name: "Sub-task", fields: {} }] },
          ],
        } as never;
      }
      return defaultJiraGet(config, path, query) as never;
    });
    try {
      await expect(
        runMutate(`jira-create-meta-${(mutateSession += 1)}`, [
          {
            operation: "create",
            projectKey: "OPS",
            issueType: "Sub-task",
            summary: "Formatting test",
            parentIssue: "OPS-1",
            description: "**not on the screen**",
            labels: { add: ["test"] },
          },
        ]),
      ).rejects.toThrow(/Description, Labels cannot be set.*create screen/);
    } finally {
      vi.mocked(jiraGet).mockImplementation(defaultJiraGet);
    }
  });

  test("creates a sub-task with its parent and native issue links", async () => {
    vi.mocked(jiraPost).mockClear();
    vi.mocked(jiraPost)
      .mockImplementationOnce(async () => ({ key: "OPS-101" }))
      .mockImplementation(async () => ({}));
    const sid = `jira-subtask-${(mutateSession += 1)}`;
    await runMutate(sid, [
      {
        operation: "create",
        projectKey: "OPS",
        issueType: "Sub-task",
        summary: "Formatting test",
        parentIssue: "ops-1",
        linkChanges: [
          { op: "add", type: "Relates", direction: "outward", issue: "NEB-2" },
        ],
      },
    ]);
    const staged = proposalItems(sid)[0]!;
    expect(staged.createParentIssue).toBe("OPS-1");
    expect(staged.linkChanges?.[0]).toMatchObject({
      type: "Relates",
      targetIssueKey: "NEB-2",
    });

    const { card } = await resolveApproval(
      approvalsForSession(sid).at(-1)!.id,
      "approved",
    );
    expect(card.status).toBe("executed");
    const createCall = vi
      .mocked(jiraPost)
      .mock.calls.find((call) => call[1] === "/rest/api/3/issue");
    expect(createCall?.[2]).toMatchObject({
      fields: { parent: { key: "OPS-1" } },
    });
    expect(vi.mocked(jiraPost)).toHaveBeenCalledWith(
      expect.anything(),
      "/rest/api/3/issueLink",
      {
        type: { name: "Relates" },
        inwardIssue: { key: "NEB-2" },
        outwardIssue: { key: "OPS-101" },
      },
    );
  });

  test("reports a created issue with a warning when its post-create link fails", async () => {
    vi.mocked(jiraPost).mockClear();
    vi.mocked(jiraPost)
      .mockImplementationOnce(async () => ({ key: "OPS-102" }))
      .mockImplementationOnce(async () => {
        throw new Error("link denied");
      })
      .mockImplementation(async () => ({}));
    const sid = `jira-create-partial-${(mutateSession += 1)}`;
    await runMutate(sid, [
      {
        operation: "create",
        projectKey: "OPS",
        issueType: "Sub-task",
        summary: "Partial create",
        parentIssue: "OPS-1",
        linkChanges: [
          { op: "add", type: "Relates", direction: "outward", issue: "NEB-2" },
        ],
      },
    ]);

    const { card } = await resolveApproval(
      approvalsForSession(sid).at(-1)!.id,
      "approved",
    );
    expect(card.status).toBe("executed");
    if (card.body.kind !== "jiraIssue")
      throw new Error("unexpected approval kind");
    expect(card.body.items[0]).toMatchObject({ resultIssueKey: "OPS-102" });
    expect(card.body.items[0]!.error).toBeUndefined();
    expect(card.body.items[0]!.warning).toMatch(/Issue created.*link denied/);
    expect(card.resultSummary).toContain("1 warning");
  });

  test("edits summary and converts a Markdown description to ADF", async () => {
    vi.mocked(jiraPut).mockClear();
    const sid = `jira-edit-content-${(mutateSession += 1)}`;
    await runMutate(sid, [
      {
        issue: "NEB-1",
        summary: "Updated summary",
        description: "## Acceptance\n\n- **works**",
      },
    ]);
    expect(
      proposalItems(sid)[0]!.fieldChanges.map((change) => change.fieldId),
    ).toEqual(["summary", "description"]);

    const { card } = await resolveApproval(
      approvalsForSession(sid).at(-1)!.id,
      "approved",
    );
    expect(card.status).toBe("executed");
    expect(vi.mocked(jiraPut)).toHaveBeenCalledWith(
      expect.anything(),
      "/rest/api/3/issue/NEB-1",
      {
        fields: {
          summary: "Updated summary",
          description: expect.objectContaining({
            type: "doc",
            content: [
              {
                type: "heading",
                attrs: { level: 2 },
                content: expect.any(Array),
              },
              { type: "bulletList", content: expect.any(Array) },
            ],
          }),
        },
        update: {},
      },
    );
  });

  test("shows assignee and user-field changes by display name but writes account ids", async () => {
    vi.mocked(jiraGet).mockImplementation(async (config, path, query) => {
      if (path.startsWith("/rest/api/3/user/bulk"))
        return {
          values: [
            { accountId: "acc-1", displayName: "Ada Lovelace" },
            { accountId: "acc-2", displayName: "Grace Hopper" },
          ],
        } as never;
      return defaultJiraGet(config, path, query) as never;
    });
    vi.mocked(jiraPut).mockClear();
    const sid = `jira-edit-users-${(mutateSession += 1)}`;
    try {
      await runMutate(sid, [
        {
          issue: "NEB-1",
          assigneeAccountId: "acc-1",
          fields: {
            customfield_10050: [
              { accountId: "acc-2" },
              { accountId: "acc-gone" },
            ],
          },
        },
      ]);
    } finally {
      vi.mocked(jiraGet).mockImplementation(defaultJiraGet);
    }
    expect(
      proposalItems(sid)[0]!.fieldChanges.map(({ fieldId, to }) => ({
        fieldId,
        to,
      })),
    ).toEqual([
      { fieldId: "assignee", to: "Ada Lovelace" },
      { fieldId: "customfield_10050", to: "Grace Hopper, acc-gone" },
    ]);

    const { card } = await resolveApproval(
      approvalsForSession(sid).at(-1)!.id,
      "approved",
    );
    expect(card.status).toBe("executed");
    expect(vi.mocked(jiraPut)).toHaveBeenCalledWith(
      expect.anything(),
      "/rest/api/3/issue/NEB-1",
      {
        fields: {
          assignee: { accountId: "acc-1" },
          customfield_10050: [
            { accountId: "acc-2" },
            { accountId: "acc-gone" },
          ],
        },
        update: {},
      },
    );
  });

  test("stages an assignee by account id when Jira cannot resolve the name, and unassigns with null", async () => {
    vi.mocked(jiraGet).mockImplementation(async (config, path, query) => {
      if (path.startsWith("/rest/api/3/user/bulk"))
        throw new Error("Browse users denied");
      return defaultJiraGet(config, path, query) as never;
    });
    vi.mocked(jiraPut).mockClear();
    const sid = `jira-edit-users-${(mutateSession += 1)}`;
    try {
      await runMutate(sid, [
        { clientId: "a", issue: "NEB-1", assigneeAccountId: "acc-1" },
        { clientId: "b", issue: "NEB-1", assigneeAccountId: null },
      ]);
      await expect(
        runMutate(`jira-edit-users-${(mutateSession += 1)}`, [
          { issue: "NEB-1", assigneeAccountId: " " },
        ]),
      ).rejects.toThrow(/use null to unassign/);
    } finally {
      vi.mocked(jiraGet).mockImplementation(defaultJiraGet);
    }
    expect(proposalItems(sid).map((item) => item.fieldChanges[0]!.to)).toEqual([
      "acc-1",
      "Unassigned",
    ]);

    await resolveApproval(approvalsForSession(sid).at(-1)!.id, "approved");
    expect(
      vi
        .mocked(jiraPut)
        .mock.calls.map(
          (call) => (call[2] as { fields: { assignee: unknown } }).fields,
        ),
    ).toEqual([{ assignee: { accountId: "acc-1" } }, { assignee: null }]);
  });

  test("a call stopped during the user-name lookup creates no approval", async () => {
    const controller = new AbortController();
    vi.mocked(jiraGet).mockImplementation(async (config, path, query) => {
      if (path.startsWith("/rest/api/3/user/bulk")) {
        controller.abort();
        throw controller.signal.reason;
      }
      return defaultJiraGet(config, path, query) as never;
    });
    const sid = `jira-edit-users-${(mutateSession += 1)}`;
    try {
      await expect(
        jiraMutateIssueTool.execute(
          { items: [{ issue: "NEB-1", assigneeAccountId: "acc-1" }] } as never,
          { session: { sessionId: sid }, signal: controller.signal } as never,
        ),
      ).rejects.toThrow();
    } finally {
      vi.mocked(jiraGet).mockImplementation(defaultJiraGet);
    }
    expect(approvalsForSession(sid)).toEqual([]);
  });

  test("persists executor-mutated per-item diagnostics when an approved edit fails", async () => {
    vi.mocked(jiraPut).mockRejectedValueOnce(new Error("edit denied"));
    const sid = `jira-edit-failure-${(mutateSession += 1)}`;
    await runMutate(sid, [{ issue: "NEB-1", summary: "Will fail" }]);
    const { card } = await resolveApproval(
      approvalsForSession(sid).at(-1)!.id,
      "approved",
    );
    expect(card.status).toBe("failed");
    if (card.body.kind !== "jiraIssue")
      throw new Error("unexpected approval kind");
    expect(card.body.items[0]!.error).toBe("edit denied");
  });

  test("rejects a content edit before approval when Jira omits the field from editmeta", async () => {
    vi.mocked(jiraGet).mockImplementation(async (config, path, query) => {
      if (path.endsWith("/editmeta"))
        return { fields: { summary: { name: "Summary" } } } as never;
      return defaultJiraGet(config, path, query) as never;
    });
    try {
      await expect(
        runMutate(`jira-editmeta-${(mutateSession += 1)}`, [
          { issue: "NEB-1", description: "**not editable**" },
        ]),
      ).rejects.toThrow(/Description cannot be edited.*edit screen/);
    } finally {
      vi.mocked(jiraGet).mockImplementation(defaultJiraGet);
    }
  });

  test("rejects comments and links before approval when Jira permissions deny them", async () => {
    vi.mocked(jiraGet).mockImplementation(async (config, path, query) => {
      if (path === "/rest/api/3/mypermissions") {
        const permission = String(query?.permissions ?? "");
        return {
          permissions: { [permission]: { havePermission: false } },
        } as never;
      }
      return defaultJiraGet(config, path, query) as never;
    });
    try {
      await expect(
        runMutate(`jira-comment-permission-${(mutateSession += 1)}`, [
          { operation: "comment", issue: "NEB-1", commentBody: "Nope" },
        ]),
      ).rejects.toThrow(/ADD_COMMENTS/);
      await expect(
        runMutate(`jira-link-permission-${(mutateSession += 1)}`, [
          {
            issue: "NEB-1",
            linkChanges: [
              {
                op: "add",
                type: "Relates",
                direction: "outward",
                issue: "NEB-2",
              },
            ],
          },
        ]),
      ).rejects.toThrow(/LINK_ISSUES/);
    } finally {
      vi.mocked(jiraGet).mockImplementation(defaultJiraGet);
    }
  });

  test("comment requires issue + body and posts Markdown as ADF on approval", async () => {
    await expect(
      runMutate("jira-c-y", [{ operation: "comment", issue: "neb-1" }]),
    ).rejects.toThrow(/commentBody/);

    vi.mocked(jiraPost).mockClear();
    const sid = `jira-comment-${(mutateSession += 1)}`;
    await runMutate(sid, [
      {
        operation: "comment",
        issue: "neb-1",
        commentBody: "Progress: **shipped**.",
      },
    ]);
    expect(jiraGet).toHaveBeenCalledWith(
      expect.anything(),
      "/rest/api/3/mypermissions",
      {
        issueKey: "NEB-1",
        permissions: "ADD_COMMENTS",
      },
    );
    expect(proposalItems(sid)[0]!.operation).toBe("comment");

    const { card } = await resolveApproval(
      approvalsForSession(sid).at(-1)!.id,
      "approved",
    );
    expect(card.status).toBe("executed");
    const call = vi
      .mocked(jiraPost)
      .mock.calls.find((c) => String(c[1]).endsWith("/comment"));
    expect(call).toBeTruthy();
    expect(String(call![1])).toBe("/rest/api/3/issue/NEB-1/comment");
    expect(call![2]).toMatchObject({
      body: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: expect.arrayContaining([
              expect.objectContaining({
                text: "shipped",
                marks: [{ type: "strong" }],
              }),
            ]),
          },
        ],
      },
    });
  });
});

/**
 * A miniature ranked Jira: one mutable order that the mocked Agile rank call
 * actually rearranges, so a test asserts the sequence Jira would end up with
 * rather than the calls we happened to make.
 */
type StubIssue = {
  key: string;
  project: string;
  level: number;
  parent?: string;
};

function rankStub(
  issues: StubIssue[],
  options: {
    boardProjects?: string[];
    permission?: boolean;
    failRankFor?: string;
  } = {},
) {
  const order = issues.map((issue) => issue.key);
  const byKey = new Map(issues.map((issue) => [issue.key, issue]));
  const ordered = (keys: string[]) => order.filter((key) => keys.includes(key));

  vi.mocked(jiraGet).mockImplementation(async (config, path, query) => {
    if (path === "/rest/api/3/mypermissions")
      return {
        permissions: {
          SCHEDULE_ISSUES: { havePermission: options.permission !== false },
        },
      } as never;
    const issueMatch = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(path);
    if (issueMatch) {
      const key = decodeURIComponent(issueMatch[1]!);
      const issue = byKey.get(key);
      if (!issue)
        throw new Error(
          `Jira API returned HTTP 404 for GET /rest/api/3/issue/${key}: {"errorMessages":["Issue does not exist"]}`,
        );
      return {
        id: key,
        key,
        fields: {
          summary: `${key} summary`,
          project: { key: issue.project },
          issuetype: {
            name: issue.level > 0 ? "Epic" : "Task",
            hierarchyLevel: issue.level,
          },
          parent: issue.parent ? { key: issue.parent } : null,
        },
      } as never;
    }
    if (/\/board\/\d+\/project$/.test(path))
      return {
        values: (options.boardProjects ?? ["OPS"]).map((key) => ({ key })),
      } as never;
    if (/\/board\/\d+\/epic$/.test(path))
      return {
        values: order
          .filter((key) => (byKey.get(key)?.level ?? 0) > 0)
          .map((key) => ({ key })),
      } as never;
    if (/\/board\/\d+\/backlog$/.test(path))
      return {
        issues: order
          .filter((key) => (byKey.get(key)?.level ?? 0) === 0)
          .map((key) => ({ key })),
      } as never;
    return defaultJiraGet(config, path, query) as never;
  });

  vi.mocked(jiraPost).mockImplementation(
    async (config, path, body, query, callOptions) => {
      if (path === "/rest/api/3/search/jql") {
        const jql = String((body as { jql?: string })?.jql ?? "");
        const parent = /^parent = "([^"]+)"/.exec(jql);
        const keys = parent
          ? order.filter((key) => byKey.get(key)?.parent === parent[1])
          : ordered([...jql.matchAll(/"([^"]+)"/g)].map((m) => m[1]!));
        return { issues: keys.map((key) => ({ key })) } as never;
      }
      return defaultJiraPost(config, path, body, query, callOptions) as never;
    },
  );

  vi.mocked(jiraPut).mockImplementation(async (config, path, body) => {
    if (path !== "/rest/agile/1.0/issue/rank")
      return defaultJiraPut(config, path, body) as never;
    const request = body as {
      issues: string[];
      rankBeforeIssue?: string;
      rankAfterIssue?: string;
    };
    const moving = request.issues[0]!;
    if (options.failRankFor === moving)
      throw new Error(
        "Jira API returned HTTP 403 for PUT /rest/agile/1.0/issue/rank",
      );
    const anchor = request.rankBeforeIssue ?? request.rankAfterIssue!;
    order.splice(order.indexOf(moving), 1);
    const at = order.indexOf(anchor);
    order.splice(request.rankBeforeIssue ? at : at + 1, 0, moving);
    return {} as never;
  });

  return { order };
}

function restoreJiraMocks() {
  vi.mocked(jiraGet).mockImplementation(defaultJiraGet);
  vi.mocked(jiraPost).mockImplementation(defaultJiraPost);
  vi.mocked(jiraPut).mockImplementation(defaultJiraPut);
}

/** Stage a rank proposal and approve it, returning the card and its item. */
async function runRank(items: unknown[]) {
  const sid = `jira-rank-${(mutateSession += 1)}`;
  await runMutate(sid, items);
  const staged = proposalItems(sid)[0]!;
  const { card } = await resolveApproval(
    approvalsForSession(sid).at(-1)!.id,
    "approved",
  );
  if (card.body.kind !== "jiraIssue")
    throw new Error("unexpected approval kind");
  return { card, staged, item: card.body.items[0]! };
}

describe("jira_mutate_issue rank", () => {
  afterEach(() => restoreJiraMocks());

  test("top ranks an epic before the board's current first epic", async () => {
    const stub = rankStub([
      { key: "OPS-1", project: "OPS", level: 1 },
      { key: "OPS-2", project: "OPS", level: 1 },
      { key: "OPS-9", project: "OPS", level: 1 },
    ]);
    const { card, staged, item } = await runRank([
      {
        operation: "rank",
        rankIssues: ["OPS-9"],
        rankPosition: "top",
        rankBoardId: 5,
      },
    ]);
    expect(staged.rankScope).toEqual({
      kind: "board",
      boardId: 5,
      epics: true,
    });
    expect(staged.rankSteps).toEqual([
      { issueKey: "OPS-9", placement: "before", relativeToIssueKey: "OPS-1" },
    ]);
    expect(vi.mocked(jiraPut)).toHaveBeenCalledWith(
      expect.anything(),
      "/rest/agile/1.0/issue/rank",
      { issues: ["OPS-9"], rankBeforeIssue: "OPS-1" },
    );
    expect(card.status).toBe("executed");
    expect(stub.order).toEqual(["OPS-9", "OPS-1", "OPS-2"]);
    expect(item.rankResultOrder).toEqual(["OPS-9", "OPS-1", "OPS-2"]);
    expect(card.resultSummary).toContain("order now OPS-9 → OPS-1 → OPS-2");
  });

  test("bottom ranks after the last issue of the board backlog", async () => {
    const stub = rankStub([
      { key: "OPS-10", project: "OPS", level: 0 },
      { key: "OPS-11", project: "OPS", level: 0 },
      { key: "OPS-12", project: "OPS", level: 0 },
    ]);
    const { staged, item } = await runRank([
      {
        operation: "rank",
        rankIssues: ["OPS-10"],
        rankPosition: "bottom",
        rankBoardId: 5,
      },
    ]);
    expect(staged.rankScope).toEqual({
      kind: "board",
      boardId: 5,
      epics: false,
    });
    expect(staged.rankSteps).toEqual([
      { issueKey: "OPS-10", placement: "after", relativeToIssueKey: "OPS-12" },
    ]);
    expect(stub.order).toEqual(["OPS-11", "OPS-12", "OPS-10"]);
    expect(item.rankResultOrder).toEqual(["OPS-11", "OPS-12", "OPS-10"]);
  });

  test("before and after place an issue against a named target", async () => {
    const before = rankStub([
      { key: "OPS-10", project: "OPS", level: 0 },
      { key: "OPS-11", project: "OPS", level: 0 },
      { key: "OPS-12", project: "OPS", level: 0 },
    ]);
    const beforeRun = await runRank([
      {
        operation: "rank",
        rankIssues: ["ops-12"],
        rankPosition: "before",
        rankTargetIssue: "ops-11",
      },
    ]);
    expect(beforeRun.staged.rankIssueKeys).toEqual(["OPS-12"]);
    expect(before.order).toEqual(["OPS-10", "OPS-12", "OPS-11"]);
    // No scope was read, so the observed order covers the issues involved.
    expect(beforeRun.item.rankResultOrder).toEqual(["OPS-12", "OPS-11"]);
    restoreJiraMocks();

    const after = rankStub([
      { key: "OPS-10", project: "OPS", level: 0 },
      { key: "OPS-11", project: "OPS", level: 0 },
      { key: "OPS-12", project: "OPS", level: 0 },
    ]);
    await runRank([
      {
        operation: "rank",
        rankIssues: ["OPS-10"],
        rankPosition: "after",
        rankTargetIssue: "OPS-12",
      },
    ]);
    expect(after.order).toEqual(["OPS-11", "OPS-12", "OPS-10"]);
  });

  test("an ordered batch lands in the requested sequence under its parent", async () => {
    const stub = rankStub([
      { key: "OPS-1", project: "OPS", level: 1 },
      { key: "OPS-11", project: "OPS", level: 0, parent: "OPS-1" },
      { key: "OPS-12", project: "OPS", level: 0, parent: "OPS-1" },
      { key: "OPS-13", project: "OPS", level: 0, parent: "OPS-1" },
      { key: "OPS-14", project: "OPS", level: 0, parent: "OPS-1" },
    ]);
    const { staged, item } = await runRank([
      {
        operation: "rank",
        rankIssues: ["OPS-13", "OPS-11", "OPS-12"],
        rankPosition: "top",
        rankParentIssue: "OPS-1",
      },
    ]);
    expect(staged.rankSteps).toEqual([
      { issueKey: "OPS-13", placement: "before", relativeToIssueKey: "OPS-14" },
      { issueKey: "OPS-11", placement: "after", relativeToIssueKey: "OPS-13" },
      { issueKey: "OPS-12", placement: "after", relativeToIssueKey: "OPS-11" },
    ]);
    expect(stub.order).toEqual([
      "OPS-1",
      "OPS-13",
      "OPS-11",
      "OPS-12",
      "OPS-14",
    ]);
    expect(item.rankResultOrder).toEqual([
      "OPS-13",
      "OPS-11",
      "OPS-12",
      "OPS-14",
    ]);
  });

  test("a failed rank call reports exactly which operations applied", async () => {
    const stub = rankStub(
      [
        { key: "OPS-1", project: "OPS", level: 1 },
        { key: "OPS-11", project: "OPS", level: 0, parent: "OPS-1" },
        { key: "OPS-12", project: "OPS", level: 0, parent: "OPS-1" },
        { key: "OPS-13", project: "OPS", level: 0, parent: "OPS-1" },
        { key: "OPS-14", project: "OPS", level: 0, parent: "OPS-1" },
      ],
      { failRankFor: "OPS-12" },
    );
    const { card, item } = await runRank([
      {
        operation: "rank",
        rankIssues: ["OPS-13", "OPS-12", "OPS-11"],
        rankPosition: "bottom",
        rankParentIssue: "OPS-1",
      },
    ]);
    expect(card.status).toBe("failed");
    expect(item.error).toContain("Applied: OPS-13.");
    expect(item.error).toContain("Not attempted: OPS-11.");
    expect(item.rankSteps?.map((step) => step.resultOk)).toEqual([
      true,
      false,
      undefined,
    ]);
    // The applied step stands on its own; the untouched issues stayed put
    // rather than being ranked against an issue that never moved.
    expect(stub.order).toEqual([
      "OPS-1",
      "OPS-11",
      "OPS-12",
      "OPS-14",
      "OPS-13",
    ]);
    expect(item.rankResultOrder).toEqual([
      "OPS-11",
      "OPS-12",
      "OPS-14",
      "OPS-13",
    ]);
  });

  test("rejects cross-project, cross-level, unknown and unbounded rank requests", async () => {
    rankStub([
      { key: "OPS-1", project: "OPS", level: 1 },
      { key: "OPS-11", project: "OPS", level: 0, parent: "OPS-1" },
      { key: "NEB-2", project: "NEB", level: 0 },
    ]);
    const rank = (item: Record<string, unknown>) =>
      runMutate(`jira-rank-bad-${(mutateSession += 1)}`, [
        { operation: "rank", ...item },
      ]);

    await expect(
      rank({
        rankIssues: ["OPS-11"],
        rankPosition: "before",
        rankTargetIssue: "NEB-2",
      }),
    ).rejects.toThrow(/different projects/);
    await expect(
      rank({
        rankIssues: ["OPS-11"],
        rankPosition: "before",
        rankTargetIssue: "OPS-1",
      }),
    ).rejects.toThrow(/different levels/);
    await expect(
      rank({
        rankIssues: ["OPS-404"],
        rankPosition: "before",
        rankTargetIssue: "OPS-11",
      }),
    ).rejects.toThrow(/OPS-404 could not be read for ranking/);
    await expect(
      rank({ rankIssues: ["OPS-11"], rankPosition: "top" }),
    ).rejects.toThrow(/rankBoardId or rankParentIssue/);
    await expect(
      rank({ rankIssues: ["OPS-11"], rankPosition: "before" }),
    ).rejects.toThrow(/requires rankTargetIssue/);
    await expect(
      rank({
        rankIssues: ["OPS-11", "OPS-11"],
        rankPosition: "top",
        rankBoardId: 5,
      }),
    ).rejects.toThrow(/lists OPS-11 twice/);
    await expect(
      rank({
        rankIssues: ["OPS-11"],
        rankPosition: "top",
        rankParentIssue: "OPS-11",
      }),
    ).rejects.toThrow(/is not a child of OPS-11/);
  });

  test("rejects a board that does not cover the issues' project", async () => {
    rankStub(
      [
        { key: "OPS-10", project: "OPS", level: 0 },
        { key: "OPS-11", project: "OPS", level: 0 },
      ],
      { boardProjects: ["NEB"] },
    );
    await expect(
      runMutate(`jira-rank-board-${(mutateSession += 1)}`, [
        {
          operation: "rank",
          rankIssues: ["OPS-10"],
          rankPosition: "top",
          rankBoardId: 7,
        },
      ]),
    ).rejects.toThrow(/board 7 does not cover project OPS/);
  });

  test("rejects a rank the Jira SCHEDULE_ISSUES permission denies", async () => {
    rankStub(
      [
        { key: "OPS-10", project: "OPS", level: 0 },
        { key: "OPS-11", project: "OPS", level: 0 },
      ],
      { permission: false },
    );
    await expect(
      runMutate(`jira-rank-perm-${(mutateSession += 1)}`, [
        {
          operation: "rank",
          rankIssues: ["OPS-10"],
          rankPosition: "after",
          rankTargetIssue: "OPS-11",
        },
      ]),
    ).rejects.toThrow(/SCHEDULE_ISSUES/);
  });

  test("surfaces a multi-status rank entry failure as an error", async () => {
    rankStub([
      { key: "OPS-10", project: "OPS", level: 0 },
      { key: "OPS-11", project: "OPS", level: 0 },
    ]);
    vi.mocked(jiraPut).mockImplementationOnce(
      async () =>
        ({
          entries: [
            { issueId: 10, status: 403, errors: ["No rank permission"] },
          ],
        }) as never,
    );
    const { card, item } = await runRank([
      {
        operation: "rank",
        rankIssues: ["OPS-10"],
        rankPosition: "after",
        rankTargetIssue: "OPS-11",
      },
    ]);
    expect(card.status).toBe("failed");
    expect(item.error).toContain("No rank permission");
    expect(item.rankSteps?.[0]?.resultOk).toBe(false);
  });
});

type StubSprint = {
  id: number;
  name: string;
  state: string;
  startDate?: string;
  endDate?: string;
  goal?: string;
  originBoardId?: number;
};

function sprintStub(
  sprints: StubSprint[],
  options: {
    boards?: Array<{ id: number; type: string }>;
    /** Jira lists more boards than the page returned. */
    moreBoards?: boolean;
    /** Rows Jira serves per page, whatever maxResults asked for. */
    pageSize?: number;
    /** The sprint closes before the approved write lands: dates are ignored. */
    closeOnUpdate?: boolean;
  } = {},
) {
  const byId = new Map(sprints.map((sprint) => [sprint.id, { ...sprint }]));
  const boards = options.boards ?? [{ id: 42, type: "scrum" }];
  vi.mocked(jiraGet).mockImplementation(async (config, path, query) => {
    const sprintMatch = /^\/rest\/agile\/1\.0\/sprint\/(\d+)$/.exec(path);
    if (sprintMatch) {
      const sprint = byId.get(Number(sprintMatch[1]));
      if (!sprint)
        throw new AtlassianHttpError(
          `Jira API returned HTTP 404 for GET ${path}: {"errorMessages":["Sprint does not exist"]}`,
          404,
        );
      return sprint as never;
    }
    if (path === "/rest/agile/1.0/board")
      return { values: boards, isLast: !options.moreBoards } as never;
    const boardMatch = /^\/rest\/agile\/1\.0\/board\/(\d+)\/sprint$/.exec(path);
    if (boardMatch) {
      const boardId = Number(boardMatch[1]);
      if (boards.find((board) => board.id === boardId)?.type === "kanban")
        throw new AtlassianHttpError(
          `Jira API returned HTTP 400 for GET ${path}: {"errorMessages":["The board does not support sprints"]}`,
          400,
        );
      const page = (query ?? {}) as {
        state?: string;
        startAt?: number;
        maxResults?: number;
      };
      const states = String(page.state ?? "").split(",");
      const all = [...byId.values()].filter(
        (sprint) =>
          sprint.originBoardId === boardId && states.includes(sprint.state),
      );
      const startAt = page.startAt ?? 0;
      const size = Math.min(
        page.maxResults ?? 50,
        options.pageSize ?? Number.POSITIVE_INFINITY,
      );
      const values = all.slice(startAt, startAt + size);
      return {
        isLast: startAt + values.length >= all.length,
        values,
      } as never;
    }
    return defaultJiraGet(config, path, query) as never;
  });
  vi.mocked(jiraPost).mockImplementation(
    async (config, path, body, query, callOptions) => {
      const sprintMatch = /^\/rest\/agile\/1\.0\/sprint\/(\d+)$/.exec(path);
      if (!sprintMatch)
        return defaultJiraPost(config, path, body, query, callOptions) as never;
      const sprint = byId.get(Number(sprintMatch[1]))!;
      const update = { ...(body as Record<string, string>) };
      if (options.closeOnUpdate) {
        sprint.state = "closed";
        delete update.startDate;
        delete update.endDate;
      }
      Object.assign(sprint, update);
      return sprint as never;
    },
  );
  return { byId };
}

const SPRINT_25: StubSprint = {
  id: 5149,
  name: "STAR Sprint 25",
  state: "future",
  startDate: "2026-09-15T07:00:00.000Z",
  endDate: "2026-09-22T07:00:00.000Z",
  originBoardId: 42,
};

describe("jira_lookup sprints", () => {
  afterEach(() => restoreJiraMocks());

  test("lists a board's active and future sprints with ids and dates", async () => {
    sprintStub([
      SPRINT_25,
      {
        id: 5148,
        name: "STAR Sprint 24",
        state: "active",
        startDate: "2026-09-29T07:00:00.000Z",
        endDate: "2026-10-06T07:00:00.000Z",
        originBoardId: 42,
      },
      { id: 5100, name: "STAR Sprint 1", state: "closed", originBoardId: 42 },
    ]);
    const payload = parseText(
      await runLookup({ kind: "sprints", boardId: 42 }),
    );
    expect(payload.kind).toBe("sprints");
    expect(payload.states).toEqual(["active", "future"]);
    expect(payload.sprints).toEqual([
      expect.objectContaining({ id: 5148, state: "active" }),
      expect.objectContaining({
        id: 5149,
        name: "STAR Sprint 25",
        startDate: "2026-09-15T07:00:00.000Z",
        endDate: "2026-09-22T07:00:00.000Z",
        boardId: 42,
      }),
    ]);
  });

  test("resolves a project's boards and skips boards without sprints", async () => {
    sprintStub([SPRINT_25], {
      boards: [
        { id: 7, type: "kanban" },
        { id: 42, type: "scrum" },
      ],
    });
    const payload = parseText(
      await runLookup({ kind: "sprints", projectKey: "star", query: "25" }),
    );
    expect(payload.projectKey).toBe("STAR");
    expect(payload.boardsWithoutSprints).toEqual([7]);
    expect(payload.sprints).toEqual([expect.objectContaining({ id: 5149 })]);
  });

  test("only Jira's own 400 marks a board without sprints, never a message quoting one", async () => {
    const path = "/rest/agile/1.0/board/42/sprint";
    const failures: [string, Error][] = [
      [
        "a 403 whose body quotes HTTP 400",
        new AtlassianHttpError(
          `Jira API returned HTTP 403 for GET ${path}: {"errorMessages":["Upstream request failed, previously HTTP 400"]}`,
          403,
        ),
      ],
      ["a non-HTTP error quoting HTTP 400", new Error("proxy said HTTP 400")],
    ];
    for (const [label, failure] of failures) {
      sprintStub([SPRINT_25]);
      const inner = vi.mocked(jiraGet).getMockImplementation()!;
      vi.mocked(jiraGet).mockImplementation(async (...args) => {
        if (args[1] === path) throw failure;
        return inner(...args);
      });
      await expect(
        runLookup({ kind: "sprints", projectKey: "star" }),
        label,
      ).rejects.toBe(failure);
    }
  });

  test("pages by the rows Jira returned, not the rows it was asked for", async () => {
    sprintStub(
      Array.from({ length: 75 }, (_, i) => ({
        id: i + 1,
        name: `S${i + 1}`,
        state: "future",
        originBoardId: 42,
      })),
      { pageSize: 25 },
    );
    const payload = parseText(
      await runLookup({ kind: "sprints", boardId: 42, maxResults: 200 }),
    );
    expect(payload.totalMatched).toBe(75);
    expect(payload.exhausted).toBe(true);
    expect(
      (payload.sprints as Array<{ id: number }>).map((sprint) => sprint.id),
    ).toEqual(Array.from({ length: 75 }, (_, i) => i + 1));
  });

  test("never reports a capped read as exhaustive", async () => {
    sprintStub(
      Array.from({ length: 520 }, (_, i) => ({
        id: i + 1,
        name: i === 510 ? "Needle" : `S${i + 1}`,
        state: "closed",
        originBoardId: 42,
      })),
      { moreBoards: true },
    );
    const payload = parseText(
      await runLookup({
        kind: "sprints",
        projectKey: "STAR",
        query: "needle",
        sprintStates: ["closed"],
      }),
    );
    // The only match sits past the 500-sprint window.
    expect(payload.totalMatched).toBe(0);
    expect(payload.exhausted).toBe(false);
    expect(payload.boardsTruncated).toBe(true);
    expect(payload.sprintReadCappedOnBoards).toEqual([42]);
    expect(payload.note).toMatch(/Pass boardId/);
    expect(payload.note).toMatch(/Narrow sprintStates/);
  });

  test("orders closed sprints by end instant, not by the offset-bearing text", async () => {
    sprintStub([
      {
        id: 1,
        name: "Earlier",
        state: "closed",
        endDate: "2026-10-10T10:00:00.000+12:00",
        originBoardId: 42,
      },
      {
        id: 2,
        name: "Later",
        state: "closed",
        endDate: "2026-10-10T09:00:00.000-12:00",
        originBoardId: 42,
      },
      { id: 3, name: "Undated", state: "closed", originBoardId: 42 },
    ]);
    const payload = parseText(
      await runLookup({
        kind: "sprints",
        boardId: 42,
        sprintStates: ["closed"],
      }),
    );
    expect(
      (payload.sprints as Array<{ id: number }>).map((sprint) => sprint.id),
    ).toEqual([2, 1, 3]);
  });

  test("requires a board or a project", async () => {
    await expect(runLookup({ kind: "sprints" })).rejects.toThrow(
      /requires boardId or projectKey/,
    );
  });
});

describe("jira_mutate_issue sprint", () => {
  afterEach(() => restoreJiraMocks());

  test("stages only the changed dates and applies them as a partial update", async () => {
    const stub = sprintStub([SPRINT_25]);
    const sid = `jira-sprint-${(mutateSession += 1)}`;
    await runMutate(sid, [
      {
        operation: "sprint",
        sprintId: 5149,
        sprintName: "STAR Sprint 25",
        sprintStartDate: "2026-10-13T09:00:00+02:00",
        sprintEndDate: "2026-10-20T09:00:00+02:00",
      },
    ]);
    const card = approvalsForSession(sid).at(-1)!;
    expect(card.title).toBe("Edit sprint STAR Sprint 25");
    const staged = proposalItems(sid)[0]!;
    expect(staged.sprint).toEqual({
      sprintId: 5149,
      name: "STAR Sprint 25",
      state: "future",
      boardId: 42,
      // The unchanged name is not part of the write.
      changes: [
        {
          field: "startDate",
          from: "2026-09-15T07:00:00.000Z",
          to: "2026-10-13T07:00:00.000Z",
        },
        {
          field: "endDate",
          from: "2026-09-22T07:00:00.000Z",
          to: "2026-10-20T07:00:00.000Z",
        },
      ],
    });
    expect(vi.mocked(jiraPost)).not.toHaveBeenCalledWith(
      expect.anything(),
      "/rest/agile/1.0/sprint/5149",
      expect.anything(),
    );

    const { card: resolved } = await resolveApproval(card.id, "approved");
    expect(vi.mocked(jiraPost)).toHaveBeenCalledWith(
      expect.anything(),
      "/rest/agile/1.0/sprint/5149",
      {
        startDate: "2026-10-13T07:00:00.000Z",
        endDate: "2026-10-20T07:00:00.000Z",
      },
    );
    expect(resolved.status).toBe("executed");
    expect(stub.byId.get(5149)?.startDate).toBe("2026-10-13T07:00:00.000Z");
    expect(resolved.resultSummary).toContain(
      "STAR Sprint 25 now 2026-10-13T07:00:00.000Z – 2026-10-20T07:00:00.000Z",
    );
    if (resolved.body.kind !== "jiraIssue") throw new Error("unexpected kind");
    expect(resolved.body.items[0]!.resultIssueUrl).toContain(
      "jql=sprint%20%3D%205149",
    );
  });

  test("rejects requests that cannot be applied before staging", async () => {
    sprintStub([
      SPRINT_25,
      { id: 5000, name: "Old", state: "closed", originBoardId: 42 },
    ]);
    const sid = `jira-sprint-${(mutateSession += 1)}`;
    await expect(runMutate(sid, [{ operation: "sprint" }])).rejects.toThrow(
      /requires sprintId/,
    );
    await expect(
      runMutate(sid, [{ operation: "sprint", sprintId: 5149 }]),
    ).rejects.toThrow(/at least one of/);
    await expect(
      runMutate(sid, [
        { operation: "sprint", sprintId: 5149, sprintStartDate: "2026-10-13" },
      ]),
    ).rejects.toThrow(/ISO 8601 date-time with an offset/);
    for (const impossible of [
      "2026-02-29T09:00:00Z",
      "2026-04-31T09:00:00Z",
      "2026-10-13T24:00:00Z",
    ])
      await expect(
        runMutate(sid, [
          { operation: "sprint", sprintId: 5149, sprintEndDate: impossible },
        ]),
      ).rejects.toThrow(/real ISO 8601 date-time/);
    await expect(
      runMutate(sid, [
        {
          operation: "sprint",
          sprintId: 5149,
          sprintEndDate: "2026-09-01T09:00:00Z",
        },
      ]),
    ).rejects.toThrow(/before it starts/);
    await expect(
      runMutate(sid, [
        {
          operation: "sprint",
          sprintId: 5149,
          sprintStartDate: "2026-09-15T09:00:00+02:00",
        },
      ]),
    ).rejects.toThrow(/already has the requested values/);
    await expect(
      runMutate(sid, [
        {
          operation: "sprint",
          sprintId: 5000,
          sprintEndDate: "2026-10-20T09:00:00Z",
        },
      ]),
    ).rejects.toThrow(/closed/);
    await expect(
      runMutate(sid, [{ operation: "sprint", sprintId: 1, sprintGoal: "x" }]),
    ).rejects.toThrow(/could not be read/);
    // Only Jira's own 403/404 gets the sprint-id hint, never a body quoting one.
    const inner = vi.mocked(jiraGet).getMockImplementation()!;
    const quoting = new AtlassianHttpError(
      'Jira API returned HTTP 500 for GET /rest/agile/1.0/sprint/2: {"errorMessages":["after HTTP 404"]}',
      500,
    );
    vi.mocked(jiraGet).mockImplementation(async (...args) => {
      if (args[1] === "/rest/agile/1.0/sprint/2") throw quoting;
      return inner(...args);
    });
    await expect(
      runMutate(sid, [{ operation: "sprint", sprintId: 2, sprintGoal: "x" }]),
    ).rejects.toBe(quoting);
    expect(approvalsForSession(sid)).toHaveLength(0);
  });

  test("fails a date edit Jira ignored because the sprint closed before approval", async () => {
    sprintStub([{ ...SPRINT_25, state: "active" }], { closeOnUpdate: true });
    const sid = `jira-sprint-${(mutateSession += 1)}`;
    await runMutate(sid, [
      {
        operation: "sprint",
        sprintId: 5149,
        sprintEndDate: "2026-10-20T09:00:00Z",
      },
    ]);
    const { card } = await resolveApproval(
      approvalsForSession(sid).at(-1)!.id,
      "approved",
    );
    expect(card.status).toBe("failed");
    if (card.body.kind !== "jiraIssue") throw new Error("unexpected kind");
    const item = card.body.items[0]!;
    expect(item.error).toMatch(
      /kept the sprint's end unchanged; the sprint is closed/,
    );
    expect(item.resultIssueUrl).toBeUndefined();
    // What Jira holds is still recorded, so the card shows the real dates.
    expect(item.sprint?.result?.endDate).toBe("2026-09-22T07:00:00.000Z");
  });

  test("warns when only part of a sprint edit landed", async () => {
    sprintStub([{ ...SPRINT_25, state: "active" }], { closeOnUpdate: true });
    const sid = `jira-sprint-${(mutateSession += 1)}`;
    await runMutate(sid, [
      {
        operation: "sprint",
        sprintId: 5149,
        sprintName: "STAR Sprint 25b",
        sprintEndDate: "2026-10-20T09:00:00Z",
      },
    ]);
    const { card } = await resolveApproval(
      approvalsForSession(sid).at(-1)!.id,
      "approved",
    );
    expect(card.status).toBe("executed");
    if (card.body.kind !== "jiraIssue") throw new Error("unexpected kind");
    const item = card.body.items[0]!;
    expect(item.error).toBeUndefined();
    expect(item.warning).toMatch(/kept the sprint's end unchanged/);
    expect(item.sprint?.result?.name).toBe("STAR Sprint 25b");
    expect(card.resultSummary).toContain("1 warning(s)");
  });
});

/**
 * Characterization of the local search and lookup payloads (Task-1439),
 * written before the read path moved to shared modules: the edge's tools
 * answer the same text from the same fixtures (`test/jiraReadFixtures.ts`).
 */
describe("jira_search_issues and jira_lookup payloads", () => {
  const HOST = "example.atlassian.net";
  const searchTool = assistantJiraTools.find(
    (tool) => tool.name === "jira_search_issues",
  )!;
  const posts: unknown[] = [];

  function answerFromFixtures() {
    posts.length = 0;
    vi.mocked(getJiraFieldMap).mockImplementation(
      async () => fixtureFieldMap(1_000) as never,
    );
    vi.mocked(jiraGet).mockImplementation(async (_config, path, query) => {
      const answer = jiraReadAnswer("GET", path, query ?? {}, undefined);
      if (answer === undefined) throw new Error(`unexpected GET ${path}`);
      return answer as never;
    });
    vi.mocked(jiraPost).mockImplementation(async (_config, path, body) => {
      posts.push(body);
      const answer = jiraReadAnswer("POST", path, {}, body);
      if (answer === undefined) throw new Error(`unexpected POST ${path}`);
      return answer as never;
    });
  }

  function textOf(result: Awaited<ReturnType<typeof runLookup>>): string {
    return result.content?.[0]?.type === "text" ? result.content[0].text : "";
  }

  function runSearch(params: Record<string, unknown>) {
    return searchTool.execute(params as never, {} as never);
  }

  afterEach(() => {
    restoreJiraMocks();
    vi.mocked(getJiraFieldMap).mockImplementation(defaultGetJiraFieldMap);
  });

  test("a compact search pages past startAt and reports where to go on", async () => {
    answerFromFixtures();
    const result = await runSearch({
      jql: JQL_PAGED,
      maxResults: 3,
      startAt: 2,
    });
    const expected = pagedSearchPayload(HOST);
    expect(textOf(result)).toBe(JSON.stringify(expected));
    expect(result.details).toEqual(expected);
    expect(posts).toEqual(
      PAGED_SEARCH_BODIES.map((body) => ({
        nextPageToken: undefined,
        ...body,
      })),
    );
  });

  test("a rendered search returns columns, render fields and descriptions", async () => {
    answerFromFixtures();
    const result = await runSearch({
      jql: JQL_RENDER,
      maxResults: 1,
      render: true,
      renderFields: ["key", "summary", "Story Points"],
    });
    expect(textOf(result)).toBe(JSON.stringify(renderSearchPayload(HOST)));
  });

  test("named fields resolve through the field map; unknown names are reported", async () => {
    answerFromFixtures();
    const result = await runSearch({
      jql: JQL_FIELDS,
      maxResults: 1,
      fields: ["summary", "Story Points", "Sprint", "No Such Field"],
    });
    expect(textOf(result)).toBe(JSON.stringify(fieldsSearchPayload(HOST)));
  });

  test("a thousand compact rows come back whole, past 60,000 characters", async () => {
    answerFromFixtures();
    const result = await runSearch({ jql: JQL_BIG, maxResults: 1000 });
    const text = textOf(result);
    expect(text.length).toBeGreaterThan(60_000);
    const payload = JSON.parse(text) as {
      returned: number;
      exhausted: boolean;
    };
    expect(payload.returned).toBe(BIG_ISSUES);
    expect(payload.exhausted).toBe(true);
  });

  test("kind=projects lists the projects Jira returned", async () => {
    answerFromFixtures();
    const result = await runLookup({
      kind: "projects",
      query: "op",
      maxResults: 2,
    });
    expect(textOf(result)).toBe(JSON.stringify(projectsLookupPayload(HOST)));
  });

  test("kind=users lists the users Jira returned", async () => {
    answerFromFixtures();
    const result = await runLookup({
      kind: "users",
      query: "ada",
      maxResults: 2,
    });
    expect(textOf(result)).toBe(JSON.stringify(usersLookupPayload(HOST)));
  });

  // A4 (Task-1704): the payload `gatewayTools/jiraLookup.test.ts` holds the
  // edge to, written out by hand in the fixture.
  test("kind=attachments answers the hand-written page, and a missing issue reads nothing", async () => {
    const seen: { path: string; query: unknown }[] = [];
    vi.mocked(jiraGet).mockImplementation(async (_config, path, query) => {
      seen.push({ path, query });
      if (path === "/rest/api/3/issue/OPS-1")
        return issueAttachmentsBody() as never;
      throw new Error(`unexpected GET ${path}`);
    });
    const result = await runLookup({
      kind: "attachments",
      issue: "OPS-1",
      maxResults: 2,
    });
    expect(textOf(result)).toBe(JSON.stringify(attachmentsLookupPayload(HOST)));
    expect(seen).toEqual([
      { path: "/rest/api/3/issue/OPS-1", query: { fields: "attachment" } },
    ]);
    seen.length = 0;
    await expect(runLookup({ kind: "attachments" })).rejects.toThrow(
      /^kind=attachments requires issue \(an issue key or id, e\.g\. OPS-73\)\.$/,
    );
    expect(seen).toEqual([]);
  });

  test("input refusals keep their texts", async () => {
    answerFromFixtures();
    await expect(
      runLookup({ kind: "users", assignableOnly: true }),
    ).rejects.toThrow(/^projectKey is required when assignableOnly=true\.$/);
    await expect(runLookup({ kind: "sprints", boardId: -1 })).rejects.toThrow(
      /^kind=sprints boardId must be a positive integer\.$/,
    );
    await expect(runLookup({ kind: "sprints" })).rejects.toThrow(
      /^kind=sprints requires boardId or projectKey\.$/,
    );
    await expect(runSearch({ jql: "  ", maxResults: 1 })).rejects.toThrow(
      /^jql must not be empty\.$/,
    );
    await expect(
      runSearch({ jql: "x".repeat(5001), maxResults: 1 }),
    ).rejects.toThrow(/^jql is too long\.$/);
    expect(posts).toEqual([]);
  });
});
