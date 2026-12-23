import { expect, test } from "vitest";
import {
  approvalGrantKeys,
  approvalGrantLabel,
  grantableAheadOfTime,
  GRANTABLE_OPERATIONS,
  requestableUpFront,
} from "./approvalGrants.ts";
import type {
  CoderWorkspaceApprovalBody,
  ScheduleChangeApprovalItem,
  WatchChangeApprovalBody,
} from "./protocol.ts";

test("a grant key is the operation, never the target", () => {
  expect(
    approvalGrantKeys({
      kind: "githubPullRequest",
      operation: "comment",
      repo: "org/repo",
      pullNumber: 1,
    }),
  ).toEqual(["github:comment"]);
  expect(approvalGrantKeys({ kind: "gmailArchive", items: [] })).toEqual([
    "gmailArchive",
  ]);
});

test("Watch grants cover one self-target operation, never a different target", () => {
  const body: WatchChangeApprovalBody = {
    kind: "watchChange",
    operation: "create",
    grantEligible: true,
    target: { sessionId: "s1", title: "Follow up", archived: false },
    settings: {
      name: "QA replies",
      frequency: "once",
      state: "active",
      pendingMatch: false,
      prompt: "Assess the reply.",
      source: {
        kind: "jiraComment",
        site: "watch-test.atlassian.net",
        issueKey: "TEST-42",
        issueId: "42",
        start: { kind: "now" },
      },
    },
  };
  for (const operation of [
    "create",
    "update",
    "pause",
    "resume",
    "delete",
  ] as const) {
    const key = `watch:${operation}`;
    expect(approvalGrantKeys({ ...body, operation })).toEqual([key]);
    expect(
      approvalGrantKeys({ ...body, operation, grantEligible: false }),
    ).toEqual([]);
    expect(requestableUpFront(key)?.key).toBe(key);
    expect(grantableAheadOfTime(key)).toBe(operation !== "delete");
  }
});

test("resolving and reopening review threads reuse the comment grant", () => {
  for (const resolved of [true, false])
    expect(
      approvalGrantKeys({
        kind: "githubPullRequest",
        operation: "resolveThread",
        repo: "acme/app",
        pullNumber: 42,
        threadId: "PRRT_one",
        resolved,
      }),
    ).toEqual(["github:comment"]);
});

test("a batch card needs every operation it mixes, once each", () => {
  expect(
    approvalGrantKeys({
      kind: "jiraIssue",
      items: [
        {
          clientId: "a",
          issueKey: "PA-1",
          operation: "comment",
          fieldChanges: [],
        },
        { clientId: "b", issueKey: "PA-2", fieldChanges: [] },
        {
          clientId: "c",
          issueKey: "PA-3",
          operation: "comment",
          fieldChanges: [],
        },
      ],
    }),
  ).toEqual(["jira:comment", "jira:edit"]);
});

test("a Jira upload has its own requestable grant and a mixed card needs both grants", () => {
  const key = "jira:uploadAttachment";
  expect(requestableUpFront(key)).toMatchObject({
    key,
    label: "Jira: upload attachments",
    covers: "Attach files to issues.",
    cardOnly: false,
  });
  expect(approvalGrantLabel(key)).toBe("Jira: upload attachments");
  expect(grantableAheadOfTime(key)).toBe(true);
  expect(
    approvalGrantKeys({
      kind: "jiraIssue",
      items: [
        {
          clientId: "a",
          issueKey: "PA-1",
          operation: "uploadAttachment",
          fieldChanges: [],
        },
        {
          clientId: "b",
          issueKey: "PA-1",
          operation: "comment",
          fieldChanges: [],
        },
      ],
    }),
  ).toEqual(["jira:comment", key]);
});

test("a Drive upload card needs the grant of its one operation (Task-1713)", () => {
  const attachment = {
    fileName: "a.pdf",
    mediaType: "application/pdf",
    size: 1,
    source: "/tmp/a.pdf",
    stagedAttachmentId: "gup-1",
    sha256: "0".repeat(64),
  };
  expect(
    approvalGrantKeys({
      kind: "googleDriveUpload",
      items: [
        {
          operation: "create",
          attachment,
          name: "a.pdf",
          folder: { id: "root", name: "My Drive", myDrive: true },
        },
      ],
    }),
  ).toEqual(["googleDrive:create"]);
  expect(
    approvalGrantKeys({
      kind: "googleDriveUpload",
      items: [
        {
          operation: "replace",
          attachment,
          target: {
            id: "f1",
            name: "a.pdf",
            mimeType: "application/pdf",
            headRevisionId: "r1",
          },
        },
      ],
    }),
  ).toEqual(["googleDrive:replace"]);
  expect(requestableUpFront("googleDrive:create")).toMatchObject({
    label: "Google Drive: upload new files",
    cardOnly: false,
  });
  expect(approvalGrantLabel("googleDrive:replace")).toBe(
    "Google Drive: replace file contents",
  );
  for (const key of ["googleDrive:create", "googleDrive:replace"])
    expect(grantableAheadOfTime(key)).toBe(true);
});

test("tag grants bind the exact checkout, destination, tag and commit", () => {
  const body = {
    kind: "gitTag" as const,
    repoPath: "/repo",
    remote: "origin",
    branch: "main",
    pushUrlFingerprint: "a".repeat(64),
    pushUrlDisplay: "ssh://example.test/repo",
    tag: "v0.1.0",
    targetSha: "b".repeat(40),
  };
  const [key] = approvalGrantKeys(body);
  expect(approvalGrantLabel(key!)).toBe("Publish tag v0.1.0");
  for (const changed of [
    { tag: "v0.2.0" },
    { targetSha: "c".repeat(40) },
    { repoPath: "/other" },
    { pushUrlFingerprint: "d".repeat(64) },
    { branch: "release" },
    { remote: "fork" },
  ])
    expect(approvalGrantKeys({ ...body, ...changed })).not.toEqual([key]);
});

test("grant labels read as provider: operation", () => {
  expect(approvalGrantLabel("jira:comment")).toBe("Jira: comment on issues");
  expect(approvalGrantLabel("github:create")).toBe(
    "GitHub: open pull requests",
  );
  expect(approvalGrantLabel("managedPullRequestMerge")).toBe(
    "Merge into the default branch",
  );
});

test("Coder workspace deletion has no grant key or up-front authorization", () => {
  const body: CoderWorkspaceApprovalBody = {
    kind: "coderWorkspace",
    v: 1,
    operation: "delete",
    impact: "delete",
    deploymentUrl: "https://coder.example.test",
    coderUserId: "owner",
    coderUsername: "fixture-owner",
    workspaceId: "workspace",
    workspaceName: "my-box",
    latestBuildId: "build",
    status: "stopped",
    templateName: "template",
  };
  expect(approvalGrantKeys(body)).toEqual([]);
  for (const key of ["coderWorkspace", "coderWorkspace:delete"]) {
    expect(
      GRANTABLE_OPERATIONS.some((operation) => operation.key === key),
    ).toBe(false);
    expect(grantableAheadOfTime(key)).toBe(false);
    expect(requestableUpFront(key)).toBeUndefined();
  }
});

test("a commit review override is never grantable", () => {
  expect(
    approvalGrantKeys({
      kind: "managedCommitOverride",
      worktreeId: "wt-1",
      branch: "t742-retry-backoff",
      reason: "The generated snapshot is one atomic change.",
      stagedOnly: false,
      commit: {
        status: "blocked",
        dryRun: true,
        forced: false,
        commitMessage: "Regenerate the API snapshot",
        blockers: [{ kind: "too_broad", reason: "Diff is very large." }],
        warnings: [],
        files: [{ path: "api.snap", status: "modified", additions: 900 }],
        totals: { files: 1, additions: 900, deletions: 0 },
      },
    }),
  ).toEqual([]);
});

test("the agent-definition grant says it covers persona changes too", () => {
  // A persona decides the tools: granting this lets an assistant definition
  // become a developer with Bash, Edit and Write without another card.
  const agents = GRANTABLE_OPERATIONS.find(
    (operation) => operation.key === "agentDefinition",
  );
  expect(agents?.label).toMatch(/persona/);
  expect(agents?.covers).toMatch(/persona/);
  expect(approvalGrantLabel("agentDefinition")).toMatch(/persona/);
});

test("a grant request card is never grantable, so no grant answers the next one", () => {
  expect(
    approvalGrantKeys({
      kind: "approvalGrantsRequest",
      reason: "Long delivery run",
      items: [
        {
          key: "managedPullRequestMerge",
          label: "Merge",
          covers: "Merge",
          cardOnly: true,
          inheritable: true,
        },
      ],
      peerTurnCap: { current: 4, requested: 8 },
    }),
  ).toEqual([]);
});

test("every listed key is requestable up front, card-only ones too; tags and keyless kinds never", () => {
  expect(requestableUpFront("jira:edit")?.cardOnly).toBe(false);
  expect(requestableUpFront("managedPullRequestMerge")?.cardOnly).toBe(true);
  for (const operation of GRANTABLE_OPERATIONS)
    expect(requestableUpFront(operation.key)).toBe(operation);
  for (const key of [
    "gitTag:/repo:origin:main:fp:v1:abc",
    "settingsInput",
    "managedCommitOverride",
    "approvalGrantsRequest",
    "nope",
  ])
    expect(requestableUpFront(key)).toBeUndefined();
});

/** One queued Schedule operation with the authority the server sealed on it. */
function scheduleRow(
  rowId: string,
  authority: ScheduleChangeApprovalItem["authority"],
): ScheduleChangeApprovalItem {
  return {
    rowId,
    operation: "disable",
    scheduleId: `sched-${rowId}`,
    authority,
    after: {
      name: "Roadmap update",
      prompt: "Update the roadmap.",
      timing: {
        kind: "weekly",
        days: ["mon"],
        time: "11:00",
        timeZone: "Europe/Berlin",
      },
      target: { kind: "session", sessionId: "other-session" },
      enabled: false,
    },
    nextOccurrences: [],
  };
}

test("a Schedule change card takes the schedule grant only when every row is a grant row", () => {
  const card = (...items: ScheduleChangeApprovalItem[]) =>
    approvalGrantKeys({ kind: "scheduleChange", items });

  expect(card(scheduleRow("a", "grant"))).toEqual(["schedule"]);
  expect(card(scheduleRow("a", "grant"), scheduleRow("b", "grant"))).toEqual([
    "schedule",
  ]);
  // A card-always row (a new-session create, or what one runs) is never
  // covered by a grant, so neither is the card that carries it.
  expect(card(scheduleRow("a", "grant"), scheduleRow("b", "card"))).toEqual([]);
  expect(card(scheduleRow("a", "card"), scheduleRow("b", "grant"))).toEqual([]);
  expect(card(scheduleRow("a", "card"))).toEqual([]);
  expect(card()).toEqual([]);
  // The enterprise requirement does not change what the card performs.
  expect(
    approvalGrantKeys({
      kind: "scheduleChange",
      requiresEnterprise: true,
      items: [scheduleRow("a", "grant")],
    }),
  ).toEqual(["schedule"]);
});

test("the schedule grant reads as agreed, and may be granted ahead of time", () => {
  const schedule = GRANTABLE_OPERATIONS.find(
    (operation) => operation.key === "schedule",
  );
  expect(schedule).toEqual({
    key: "schedule",
    label: "Schedules: manage other Schedules",
    covers:
      "Create, change, switch on or off and delete Schedules for other sessions, and change any Schedule this session does not control. For new-session Schedules: rename, retime, switch on or off and delete. Never creates a new-session Schedule or changes what one runs — its prompt, target or runtime.",
    cardOnly: false,
  });
  expect(approvalGrantLabel("schedule")).toBe(
    "Schedules: manage other Schedules",
  );
  expect(grantableAheadOfTime("schedule")).toBe(true);
  expect(requestableUpFront("schedule")).toBe(schedule);
});
