/**
 * Client mode's gateway tool set (Task-1398): what a listing may add, the
 * per-boot state the catalog's remote group and the gate read, and the pi
 * open's wait for the first listing. Confluence (Task-1439 P3) accepts only
 * its three reads, GitHub (Task-1449) only its eleven, Google (Task-1575)
 * only its five.
 */
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import {
  CONFLUENCE_ATTACHMENT_MAX_BYTES,
  CONFLUENCE_DOWNLOAD_DEFAULT_BYTES,
} from "./confluenceDownload.ts";
import { updateConfluenceSettings } from "./confluenceSettings.ts";
import { updateGithubSettings } from "./githubSettings.ts";
import { updateGoogleSettings } from "./googleSettings.ts";
import { GatewayUnavailableError } from "./gatewayLink.ts";
import { fixtureFileTool } from "./gatewayTools/fileFixtureTool.ts";
import { createToolHost } from "./gatewayTools/host.ts";
import { EDGE_TOOLS } from "./gatewayTools/tools.ts";
import { createEdgeTools } from "./gatewayTools/index.ts";
import { subscribeIntegrationToolChanges } from "./integrationToolChanges.ts";
import { updateJiraSettings } from "./jiraSettings.ts";
import {
  acceptRemoteTools,
  applyListing,
  installRemoteToolPort,
  knownRemoteTools,
  markDisconnected,
  remoteFileLimits,
  remoteHiddenToolNames,
  remoteToolDispatchable,
  remoteToolGate,
  remoteToolsConnected,
  remoteToolsReady,
} from "./remoteTools.ts";
import {
  SLACK_CONVERSATION_READ_DESCRIPTION,
  SLACK_SEARCH_DESCRIPTION,
  SLACK_THREAD_READ_DESCRIPTION,
  SLACK_UNREAD_DESCRIPTION,
  slackConversationReadParamsSchema,
  slackSearchParamsSchema,
  slackThreadReadParamsSchema,
  slackUnreadParamsSchema,
} from "./slackRead.ts";
import { updateSlackSettings } from "./slackSettings.ts";
import { remoteToolsFor } from "./tools/gateway/remoteToolGroup.ts";
import {
  confluenceDownloadAttachmentTool,
  confluenceGetPageTool,
  confluenceLookupTool,
  confluenceMutatePageTool,
  confluenceSearchTool,
} from "./tools/confluence/confluenceTools.ts";

/** `jira_get_issue` as the edge lists it (`gatewayTools/jiraGetIssue.ts`). */
const JIRA_GET_ISSUE = {
  name: "jira_get_issue",
  description:
    "Fetch one Jira issue by key or id with your Atlassian account. Read-only. When you mention the issue, render its key as a Markdown link using the returned issueUrl.",
  inputSchema: {
    type: "object",
    properties: {
      issue: {
        type: "string",
        description: "Issue key such as OPS-73, or a numeric issue id.",
        pattern: "^(?:[A-Za-z][A-Za-z0-9_]*-\\d+|\\d+)$",
        maxLength: 120,
      },
      includeDescription: {
        type: "boolean",
        description: "Include the description as text and Markdown.",
        default: true,
      },
      includeComments: {
        type: "boolean",
        description: "Include the newest comments.",
        default: false,
      },
      maxComments: {
        type: "integer",
        description: "How many comments, newest first.",
        minimum: 1,
        maximum: 50,
        default: 10,
      },
    },
    required: ["issue"],
    additionalProperties: false,
  },
  effect: "read",
  actionKey: "jira:read",
};

/** The edge's four Slack reads as it lists them (`gatewayTools/slack*.ts`). */
const SLACK_READS = [
  ["slack_search", SLACK_SEARCH_DESCRIPTION, slackSearchParamsSchema],
  [
    "slack_conversation_read",
    SLACK_CONVERSATION_READ_DESCRIPTION,
    slackConversationReadParamsSchema,
  ],
  [
    "slack_thread_read",
    SLACK_THREAD_READ_DESCRIPTION,
    slackThreadReadParamsSchema,
  ],
  ["slack_unread", SLACK_UNREAD_DESCRIPTION, slackUnreadParamsSchema],
].map(([name, description, inputSchema]) => ({
  name,
  description,
  inputSchema,
  effect: "read",
  actionKey: "slack:read",
}));

/**
 * A Confluence tool as the edge lists it: the edge serves Pandeck's own
 * names, descriptions and schemas (`gatewayTools/confluence*.ts`).
 */
const confluenceListed = (
  local: { name: string; description: string; parameters: unknown },
  overrides: Record<string, unknown> = {},
) => ({
  name: local.name,
  description: local.description,
  inputSchema: local.parameters,
  effect: "read",
  actionKey: "confluence:read",
  ...overrides,
});

const CONFLUENCE_READS = [
  confluenceSearchTool,
  confluenceGetPageTool,
  confluenceLookupTool,
].map((local) => confluenceListed(local));

/** The download without its `file` limits, as a pre-1.2 edge would list it. */
const CONFLUENCE_DOWNLOAD = confluenceListed(confluenceDownloadAttachmentTool);

const tool = (overrides: Record<string, unknown>) => ({
  ...JIRA_GET_ISSUE,
  ...overrides,
});

let uninstall: () => void = () => {};
const install = () => {
  uninstall = installRemoteToolPort({
    callFile: () => Promise.reject(new Error("unused")),
    uploads: {
      open: () => Promise.reject(new Error("unused")),
      put: () => Promise.reject(new Error("unused")),
      release: () => {},
    },
    call: () => Promise.reject(new Error("unused")),
    prepare: () => Promise.reject(new Error("unused")),
    apply: () => Promise.reject(new Error("unused")),
  });
};

afterEach(() => {
  uninstall();
  vi.useRealTimers();
});

test("R1 previews dispatch privately but never enter agent catalogs", () => {
  install();
  updateGoogleSettings({ enabled: true });
  const rows = createToolHost(EDGE_TOOLS, { log: () => {} })
    .list(() => true)
    .filter((tool) =>
      ["google_drive_preview", "google_gmail_thread_preview"].includes(
        tool.name,
      ),
    );
  assert.equal(rows.length, 2);
  applyListing(acceptRemoteTools(rows));
  for (const row of rows) {
    assert.equal(remoteToolDispatchable(row.name), true);
    assert.equal(
      knownRemoteTools("google").some((tool) => tool.name === row.name),
      false,
    );
    assert.equal(
      remoteToolsFor("google").some((tool) => tool.name === row.name),
      false,
    );
    for (const bad of [
      { actionKey: "google:other" },
      { effect: "write" },
      { file: undefined },
      { description: "x".repeat(1025) },
      { inputSchema: { type: "array" } },
    ])
      assert.deepEqual(acceptRemoteTools([{ ...row, ...bad }]), []);
  }
});

test("Task-1551 D2: with every agent tool off for Pandeck the previews stay listed, unhidden and dispatchable", () => {
  install();
  updateGoogleSettings({ enabled: true });
  const host = createToolHost(EDGE_TOOLS, { log: () => {} });
  const previews = ["google_drive_preview", "google_gmail_thread_preview"];
  applyListing(acceptRemoteTools(host.list(() => true)));
  // The edge's listing when the user's policy turns every tool off: the host
  // keeps the client-only previews whatever the predicate says.
  const off = host.list(() => false);
  assert.deepEqual(off.map((tool) => tool.name).sort(), previews);
  applyListing(acceptRemoteTools(off), ["github_mutate_issue"]);
  const hidden = remoteHiddenToolNames();
  assert.ok(hidden.includes("google_drive_search_files"));
  assert.ok(hidden.includes("github_mutate_issue"));
  for (const name of previews) {
    assert.equal(hidden.includes(name), false);
    assert.equal(remoteToolDispatchable(name), true);
  }
});

test("the real jira_get_issue descriptor is accepted as listed", () => {
  assert.deepEqual(acceptRemoteTools([JIRA_GET_ISSUE]), [
    { ...JIRA_GET_ISSUE, product: "jira" },
  ]);
});

test("the edge's four real Slack descriptors are accepted as listed", () => {
  // Their descriptions and schemas are within the client's bounds as shipped.
  assert.deepEqual(
    acceptRemoteTools(SLACK_READS),
    SLACK_READS.map((read) => ({ ...read, product: "slack" })),
  );
});

test("each product's tools follow its own Settings toggle", async () => {
  install();
  applyListing(acceptRemoteTools([JIRA_GET_ISSUE, ...SLACK_READS]));
  assert.deepEqual(
    knownRemoteTools("slack").map((t) => t.name),
    [
      "slack_search",
      "slack_conversation_read",
      "slack_thread_read",
      "slack_unread",
    ],
  );
  assert.deepEqual(
    knownRemoteTools("jira").map((t) => t.name),
    ["jira_get_issue"],
  );

  updateSlackSettings({ enabled: true });
  await updateJiraSettings({ enabled: false });
  assert.equal(remoteToolDispatchable("slack_search"), true);
  assert.equal(remoteToolDispatchable("jira_get_issue"), false);
  assert.equal(remoteToolGate("slack"), true);
  assert.equal(remoteToolGate("jira"), false);

  updateSlackSettings({ enabled: false });
  await updateJiraSettings({ enabled: true });
  assert.equal(remoteToolDispatchable("slack_search"), false);
  assert.equal(remoteToolDispatchable("jira_get_issue"), true);
  assert.equal(remoteToolGate("slack"), false);
  assert.equal(remoteToolGate("jira"), true);

  await updateJiraSettings({ enabled: false });
});

test("Confluence accepts only its three reads when the download carries no file limits", () => {
  install();
  const listing = [
    ...CONFLUENCE_READS,
    CONFLUENCE_DOWNLOAD,
    // A write, properly declared: dropped by the read-only rule too.
    confluenceListed(confluenceMutatePageTool, {
      effect: "write",
      actionKey: "confluence:write",
    }),
    confluenceListed(confluenceSearchTool, { name: "confluence_other" }),
  ];
  const accepted = acceptRemoteTools(listing);
  assert.deepEqual(
    accepted,
    CONFLUENCE_READS.map((read) => ({ ...read, product: "confluence" })),
  );
  applyListing(accepted);
  assert.deepEqual(
    knownRemoteTools("confluence").map((t) => t.name),
    ["confluence_search", "confluence_get_page", "confluence_lookup"],
  );
});

test("the download entry without limits is otherwise valid: under an admitted read name it is accepted", () => {
  // Its own listing, so the duplicate-name rule plays no part.
  const swapped = { ...CONFLUENCE_DOWNLOAD, name: "confluence_lookup" };
  assert.deepEqual(acceptRemoteTools([swapped]), [
    { ...swapped, product: "confluence" },
  ]);
});

test("Jira and Slack keep no name list: any bounded read of theirs is accepted", () => {
  assert.deepEqual(
    acceptRemoteTools([
      tool({ name: "jira_unlisted_read" }),
      { ...SLACK_READS[0]!, name: "slack_unlisted_read" },
    ]).map((t) => [t.name, t.product]),
    [
      ["jira_unlisted_read", "jira"],
      ["slack_unlisted_read", "slack"],
    ],
  );
});

test("Confluence's tools follow Settings → Confluence, not Jira's toggle", async () => {
  install();
  applyListing(acceptRemoteTools([JIRA_GET_ISSUE, ...CONFLUENCE_READS]));
  try {
    updateConfluenceSettings({ enabled: false });
    await updateJiraSettings({ enabled: true });
    assert.equal(remoteToolDispatchable("confluence_search"), false);
    assert.equal(remoteToolDispatchable("jira_get_issue"), true);
    assert.equal(remoteToolGate("confluence"), false);
    assert.equal(remoteToolGate("jira"), true);

    updateConfluenceSettings({ enabled: true });
    await updateJiraSettings({ enabled: false });
    for (const name of [
      "confluence_search",
      "confluence_get_page",
      "confluence_lookup",
    ])
      assert.equal(remoteToolDispatchable(name), true, name);
    assert.equal(remoteToolDispatchable("jira_get_issue"), false);
    assert.equal(remoteToolGate("confluence"), true);
    assert.equal(remoteToolGate("jira"), false);
  } finally {
    updateConfluenceSettings({ enabled: false });
  }
});

/** The eleven GitHub reads Pandeck admits (Task-1449). */
const GITHUB_READ_NAMES = [
  "github_list_repositories",
  "github_search_repositories",
  "github_search_code",
  "github_get_content",
  "github_search_issues",
  "github_get_issue",
  "github_get_pull_request",
  "github_org_activity",
  "github_list_actions_runs",
  "github_get_actions_run",
  "github_get_actions_job_log",
  // On the gateway's personal access token (Task-1551 B1, Task-1615).
  "github_list_notifications",
];

test("GitHub accepts the edge's twelve real reads as listed, and only those (Task-1449, Task-1551 B1)", () => {
  const github = createEdgeTools({ log: () => {} })
    .host.list(() => true)
    .filter((t) => t.name.startsWith("github_"));
  // Beside the reads, the edge lists one GitHub file tool (Task-1566), which
  // Pandeck admits only as its FILE_TOOLS row (the file test below).
  assert.deepEqual(
    github.map((t) => t.name).sort(),
    [...GITHUB_READ_NAMES, "github_download_file"].sort(),
  );
  const edge = github.filter((t) => t.name !== "github_download_file");
  const reads = edge.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    effect: t.effect,
    actionKey: t.actionKey,
  }));
  const first = reads[0]!;
  const listing = [
    ...reads,
    // Each validly declared, each dropped: not on the closed list (the two
    // that run here), or a write.
    { ...first, name: "github_get_ref_checks" },
    { ...first, name: "github_watch_pull_request_checks" },
    { ...first, name: "github_create_issue", effect: "write" },
    {
      ...first,
      name: "github_mutate_issue",
      effect: "write",
      actionKey: "github:write",
    },
  ];
  const accepted = acceptRemoteTools(listing);
  assert.deepEqual(
    accepted,
    reads.map((read) => ({ ...read, product: "github" })),
  );
  // An admitted name declared as a write is dropped too.
  assert.deepEqual(
    acceptRemoteTools([
      { ...first, effect: "write", actionKey: "github:write" },
    ]),
    [],
  );
});

test("GitHub's reads follow Settings → GitHub, not Jira's toggle (Task-1449)", async () => {
  install();
  const read = createEdgeTools({ log: () => {} })
    .host.list(() => true)
    .find((t) => t.name === "github_get_issue")!;
  applyListing(acceptRemoteTools([JIRA_GET_ISSUE, read]));
  try {
    updateGithubSettings({ enabled: false });
    await updateJiraSettings({ enabled: true });
    assert.equal(remoteToolDispatchable("github_get_issue"), false);
    assert.equal(remoteToolGate("github"), false);

    updateGithubSettings({ enabled: true });
    await updateJiraSettings({ enabled: false });
    assert.equal(remoteToolDispatchable("github_get_issue"), true);
    assert.equal(remoteToolDispatchable("jira_get_issue"), false);
    assert.equal(remoteToolGate("github"), true);

    markDisconnected();
    assert.equal(remoteToolGate("github"), false);
  } finally {
    updateGithubSettings({ enabled: false });
  }
});

test("only bounded read tools of a mapped product are accepted", () => {
  const rejected = [
    tool({ name: "jira_write", effect: "write" }),
    tool({ name: "Bad-Name" }),
    tool({ name: "jira_long", description: "x".repeat(1_025) }),
    tool({ name: "jira_empty", description: "" }),
    tool({
      name: "jira_huge",
      inputSchema: { type: "object", description: "x".repeat(4_096) },
    }),
    tool({ name: "jira_array", inputSchema: { type: "array" } }),
    tool({ name: "jira_list", inputSchema: [] }),
    // Unmapped products stay out, however the prefix is spelled.
    tool({ name: "tempo_worklogs", actionKey: "tempo:read" }),
    tool({ name: "inherited_read", actionKey: "constructor:read" }),
    tool({ name: "confluence_upper", actionKey: "Confluence:read" }),
    tool({ name: "slack_upper", actionKey: "Slack:read" }),
    tool({ name: "slack_write", actionKey: "slack:read", effect: "write" }),
    tool({ name: "jira_no_key", actionKey: undefined }),
    "jira_get_issue",
    null,
  ];
  assert.deepEqual(acceptRemoteTools(rejected), []);
  assert.deepEqual(acceptRemoteTools({ tools: [JIRA_GET_ISSUE] }), []);
});

test("a write listed without twoPhase, as a P4b2-only edge lists it, is dropped while its read tools are accepted (Task-1463 AC13, P6b AC1)", () => {
  const mutate = tool({
    name: "jira_mutate_issue",
    description: "Create, edit, transition, comment on, link, rank issues.",
    inputSchema: {
      type: "object",
      properties: { items: { type: "array", items: { type: "object" } } },
      required: ["items"],
      additionalProperties: false,
    },
    effect: "write",
    actionKey: "jira:write",
  });
  assert.deepEqual(
    acceptRemoteTools([mutate, JIRA_GET_ISSUE]).map((t) => t.name),
    ["jira_get_issue"],
  );
});

test("the edge's real confluence_mutate_page is accepted only as its reserved two-phase write, beside its Confluence read (Task-1463 P5b AC12, P6b)", () => {
  // As the edge lists them, deletes on: the write's own descriptor, unedited.
  const listed = createEdgeTools({
    log: () => {},
    atlassianScopes: ["delete:page:confluence", "delete:attachment:confluence"],
  })
    .host.list(() => true)
    .filter((t) =>
      ["confluence_mutate_page", "confluence_get_page"].includes(t.name),
    );
  assert.deepEqual(
    listed.map((t) => [t.name, t.effect]),
    [
      ["confluence_get_page", "read"],
      ["confluence_mutate_page", "write"],
    ],
  );
  assert.deepEqual(acceptRemoteTools([...listed].reverse()), [
    {
      name: "confluence_mutate_page",
      effect: "write",
      actionKey: "confluence:write",
      product: "confluence",
      kind: "confluencePage",
      twoPhase: true,
    },
    {
      ...listed[0],
      product: "confluence",
    },
  ]);
});

test("a name listed twice is not accepted; only the first 64 entries count", () => {
  assert.deepEqual(
    acceptRemoteTools([
      JIRA_GET_ISSUE,
      tool({ name: "jira_other" }),
      tool({ effect: "write" }),
    ]).map((t) => t.name),
    ["jira_other"],
  );
  const many = Array.from({ length: 70 }, (_, i) =>
    tool({ name: `jira_${i}` }),
  );
  const accepted = acceptRemoteTools(many);
  assert.equal(accepted.length, 64);
  assert.equal(accepted.at(-1)!.name, "jira_63");
});

test("listings grow the known set, replace the current one, and notify", () => {
  install();
  let changes = 0;
  const unsubscribe = subscribeIntegrationToolChanges(() => changes++);
  try {
    applyListing(acceptRemoteTools([JIRA_GET_ISSUE, tool({ name: "jira_b" })]));
    assert.equal(changes, 1);
    assert.equal(remoteToolsConnected(), true);
    assert.ok(remoteToolDispatchable("jira_get_issue") === false); // Jira off
    applyListing(
      acceptRemoteTools([tool({ name: "jira_b", description: "B" })]),
    );
    assert.deepEqual(
      knownRemoteTools("jira").map((t) => [
        t.name,
        "description" in t ? t.description : undefined,
      ]),
      [
        ["jira_get_issue", JIRA_GET_ISSUE.description],
        ["jira_b", "B"],
      ],
    );
    markDisconnected();
    assert.equal(changes, 3);
    assert.equal(remoteToolsConnected(), false);
  } finally {
    unsubscribe();
  }
});

test("a throwing subscriber is logged, never thrown into the link", () => {
  install();
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const unsubscribe = subscribeIntegrationToolChanges(() => {
    throw new Error("subscriber broke");
  });
  try {
    applyListing([]);
    markDisconnected();
    assert.equal(errors.mock.calls.length, 2);
  } finally {
    unsubscribe();
    errors.mockRestore();
  }
});

test("a pi open waits for the boot's first listing, even an empty one", async () => {
  // Not client mode: no wait.
  await remoteToolsReady(0);
  install();
  vi.useFakeTimers();
  let ready = false;
  const waiting = remoteToolsReady(10_000).then(() => (ready = true));
  await vi.advanceTimersByTimeAsync(9_000);
  assert.equal(ready, false);
  applyListing([]);
  await waiting;
  // After the first listing nothing waits, even while disconnected.
  markDisconnected();
  await remoteToolsReady(0);

  uninstall();
  install();
  const refused = remoteToolsReady(10_000);
  const rejection = assert.rejects(refused, GatewayUnavailableError);
  await vi.advanceTimersByTimeAsync(10_000);
  await rejection;
});

// ---------------------------------------------------------------------------
// Reserved write names (Task-1463 P6b v04, P6B-F4)

/** A small valid schema and short description: only the field under test decides. */
const SMALL = {
  description: "A gateway write.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

const RESERVED = [
  { name: "jira_mutate_issue", product: "jira", other: "confluence" },
  { name: "confluence_mutate_page", product: "confluence", other: "jira" },
] as const;

const writeEntry = (
  name: string,
  product: string,
  overrides: Record<string, unknown> = {},
) => ({
  name,
  ...SMALL,
  effect: "write",
  actionKey: `${product}:write`,
  twoPhase: true,
  ...overrides,
});

/** Every way a reserved entry misses its write contract (v04 tests). */
const reservedRejections = (name: string, product: string, other: string) =>
  [
    [
      "effect read with the write action key and twoPhase",
      writeEntry(name, product, { effect: "read" }),
    ],
    [
      "effect read with the read action key",
      writeEntry(name, product, {
        effect: "read",
        actionKey: `${product}:read`,
        twoPhase: undefined,
      }),
    ],
    [
      "effect write without twoPhase",
      writeEntry(name, product, { twoPhase: undefined }),
    ],
    [
      "effect write with twoPhase false",
      writeEntry(name, product, { twoPhase: false }),
    ],
    [
      "the other product's write action key",
      writeEntry(name, product, { actionKey: `${other}:write` }),
    ],
  ] as const;

for (const { name, product, other } of RESERVED) {
  for (const [what, entry] of reservedRejections(name, product, other))
    test(`reserved ${name}: ${what} is rejected, never a read`, () => {
      assert.deepEqual(acceptRemoteTools([entry]), []);
    });

  test(`reserved ${name}: the full write contract is accepted as its write descriptor, without the listed description or schema`, () => {
    assert.deepEqual(acceptRemoteTools([writeEntry(name, product)]), [
      {
        name,
        effect: "write",
        actionKey: `${product}:write`,
        product,
        kind: product === "jira" ? "jiraIssue" : "confluencePage",
        twoPhase: true,
      },
    ]);
  });
}

test("a reserved name's description and schema are neither checked nor kept: missing, empty or oversized all accept (D1)", () => {
  for (const overrides of [
    { description: undefined, inputSchema: undefined },
    { description: "", inputSchema: [] },
    {
      description: "x".repeat(5_000),
      inputSchema: { type: "object", description: "x".repeat(8_000) },
    },
  ])
    assert.deepEqual(
      acceptRemoteTools([
        writeEntry("jira_mutate_issue", "jira", overrides),
      ]).map((t) => t.name),
      ["jira_mutate_issue"],
    );
});

test("the edge's real jira_mutate_issue, whose schema is over the read bound, is accepted as its write (D1 positive control)", () => {
  const listed = createEdgeTools({ log: () => {} })
    .host.list(() => true)
    .find((t) => t.name === "jira_mutate_issue")!;
  assert.ok(JSON.stringify(listed.inputSchema).length > 4_096);
  assert.equal(listed.twoPhase, true);
  assert.deepEqual(acceptRemoteTools([listed]), [
    {
      name: "jira_mutate_issue",
      effect: "write",
      actionKey: "jira:write",
      product: "jira",
      kind: "jiraIssue",
      twoPhase: true,
    },
  ]);
});

test("unmapped and prototype products are refused before the reserved branch; prototype names are not reserved", () => {
  assert.deepEqual(
    acceptRemoteTools([
      // A reserved name under an unmapped or prototype product.
      writeEntry("jira_mutate_issue", "tempo"),
      writeEntry("jira_mutate_issue", "constructor"),
      writeEntry("confluence_mutate_page", "toString"),
      // Names equal to properties of WRITE_TOOLS's prototype are not reserved:
      // under a mapped product they take the read path, which refuses writes.
      writeEntry("constructor", "jira"),
      writeEntry("hasOwnProperty", "jira"),
      writeEntry("toString", "slack"),
    ]),
    [],
  );
  // On the read path such a name is still an ordinary read.
  assert.deepEqual(
    acceptRemoteTools([tool({ name: "constructor" })]).map((t) => t.name),
    ["constructor"],
  );
});

test("other names keep their read behavior: a Jira and a Slack read are accepted, a non-reserved write is dropped", () => {
  assert.deepEqual(
    acceptRemoteTools([
      JIRA_GET_ISSUE,
      SLACK_READS[0],
      writeEntry("jira_other_write", "jira"),
      writeEntry("slack_post", "slack"),
    ]).map((t) => t.name),
    ["jira_get_issue", "slack_search"],
  );
});

test("dispatchable as two-phase only for a currently listed, accepted write of an enabled product", async () => {
  install();
  await updateJiraSettings({ enabled: true });
  try {
    applyListing(
      acceptRemoteTools([
        JIRA_GET_ISSUE,
        writeEntry("jira_mutate_issue", "jira"),
      ]),
    );
    assert.equal(
      remoteToolDispatchable("jira_mutate_issue", "two-phase"),
      true,
    );
    assert.equal(remoteToolDispatchable("jira_mutate_issue"), true);
    assert.equal(remoteToolDispatchable("jira_get_issue", "two-phase"), false);
    assert.equal(remoteToolDispatchable("jira_get_issue"), true);
    // A relisting without the write keeps it known but not dispatchable.
    applyListing(
      acceptRemoteTools([
        JIRA_GET_ISSUE,
        writeEntry("jira_mutate_issue", "jira", { twoPhase: undefined }),
      ]),
    );
    assert.equal(
      remoteToolDispatchable("jira_mutate_issue", "two-phase"),
      false,
    );
    assert.deepEqual(
      knownRemoteTools("jira").map((t) => t.name),
      ["jira_get_issue", "jira_mutate_issue"],
    );
    applyListing(
      acceptRemoteTools([
        JIRA_GET_ISSUE,
        writeEntry("jira_mutate_issue", "jira"),
      ]),
    );
    await updateJiraSettings({ enabled: false });
    assert.equal(
      remoteToolDispatchable("jira_mutate_issue", "two-phase"),
      false,
    );
    await updateJiraSettings({ enabled: true });
    markDisconnected();
    assert.equal(
      remoteToolDispatchable("jira_mutate_issue", "two-phase"),
      false,
    );
  } finally {
    await updateJiraSettings({ enabled: false });
  }
});

/** The edge's real download entry (Task-1441 P7a), as `tools.list` lists it. */
const edgeDownload = (): Record<string, unknown> => {
  const listed = createEdgeTools({ log: () => {} })
    .host.list(() => true)
    .find((entry) => entry.name === "confluence_download_attachment");
  assert.ok(listed);
  return JSON.parse(JSON.stringify(listed)) as Record<string, unknown>;
};

const LIMITS = {
  limitParam: "maxBytes",
  defaultBytes: CONFLUENCE_DOWNLOAD_DEFAULT_BYTES,
  maxBytes: CONFLUENCE_ATTACHMENT_MAX_BYTES,
};

test("the edge's real download is accepted as a file tool: its name, Confluence read key and limits, nothing else (AC7)", () => {
  const entry = edgeDownload();
  assert.deepEqual(entry.file, LIMITS);
  assert.deepEqual(acceptRemoteTools([entry]), [
    {
      name: "confluence_download_attachment",
      effect: "read",
      actionKey: "confluence:read",
      product: "confluence",
      file: LIMITS,
    },
  ]);
});

test("a file entry failing any one condition is dropped, never read as a read tool (AC7)", () => {
  const entry = edgeDownload();
  const variants: Array<[string, Record<string, unknown>]> = [
    ["a write", { ...entry, effect: "write" }],
    ["the write key", { ...entry, actionKey: "confluence:write" }],
    ["another product's key", { ...entry, actionKey: "jira:read" }],
    ["no file", { ...entry, file: undefined }],
    ["file not an object", { ...entry, file: "maxBytes" }],
    ["file an array", { ...entry, file: [] }],
    [
      "another limit argument",
      { ...entry, file: { ...LIMITS, limitParam: "size" } },
    ],
    [
      "maxBytes 0",
      { ...entry, file: { ...LIMITS, maxBytes: 0, defaultBytes: 0 } },
    ],
    [
      "maxBytes over the local cap",
      {
        ...entry,
        file: { ...LIMITS, maxBytes: CONFLUENCE_ATTACHMENT_MAX_BYTES + 1 },
      },
    ],
    [
      "maxBytes fractional",
      { ...entry, file: { ...LIMITS, maxBytes: 1024.5 } },
    ],
    ["maxBytes a string", { ...entry, file: { ...LIMITS, maxBytes: "1024" } }],
    ["defaultBytes 0", { ...entry, file: { ...LIMITS, defaultBytes: 0 } }],
    [
      "defaultBytes over maxBytes",
      { ...entry, file: { ...LIMITS, maxBytes: 10, defaultBytes: 11 } },
    ],
    [
      "defaultBytes missing",
      { ...entry, file: { limitParam: "maxBytes", maxBytes: 10 } },
    ],
  ];
  for (const [label, variant] of variants)
    assert.deepEqual(acceptRemoteTools([variant]), [], label);
  // The bounds themselves are inside: the cap equals the local tool's.
  assert.deepEqual(
    acceptRemoteTools([
      {
        ...entry,
        file: { limitParam: "maxBytes", maxBytes: 1, defaultBytes: 1 },
      },
    ]).map((tool) => "file" in tool && tool.file),
    [{ limitParam: "maxBytes", maxBytes: 1, defaultBytes: 1 }],
  );
});

/** The edge's real GitHub download entry (Task-1566), as listed. */
const edgeGithubDownload = (): Record<string, unknown> => {
  const listed = createEdgeTools({ log: () => {} })
    .host.list(() => true)
    .find((entry) => entry.name === "github_download_file");
  assert.ok(listed);
  return JSON.parse(JSON.stringify(listed)) as Record<string, unknown>;
};

const GITHUB_LIMITS = {
  limitParam: "maxBytes",
  defaultBytes: 25 * 1024 * 1024,
  maxBytes: 100 * 1024 * 1024,
};

test("the edge's real GitHub download is accepted as a file tool: github:read, maxBytes, 100 MiB at most (Task-1566 V6b)", () => {
  const entry = edgeGithubDownload();
  assert.deepEqual(entry.file, GITHUB_LIMITS);
  assert.deepEqual(acceptRemoteTools([entry]), [
    {
      name: "github_download_file",
      effect: "read",
      actionKey: "github:read",
      product: "github",
      file: GITHUB_LIMITS,
    },
  ]);
  const variants: Array<[string, Record<string, unknown>]> = [
    ["a write", { ...entry, effect: "write" }],
    ["the write key", { ...entry, actionKey: "github:write" }],
    ["another product's key", { ...entry, actionKey: "confluence:read" }],
    ["no file", { ...entry, file: undefined }],
    [
      "another limit argument",
      { ...entry, file: { ...GITHUB_LIMITS, limitParam: "maxDownloadBytes" } },
    ],
    [
      "maxBytes over 100 MiB",
      {
        ...entry,
        file: { ...GITHUB_LIMITS, maxBytes: 100 * 1024 * 1024 + 1 },
      },
    ],
    [
      "defaultBytes over maxBytes",
      { ...entry, file: { ...GITHUB_LIMITS, maxBytes: 10, defaultBytes: 11 } },
    ],
  ];
  for (const [label, variant] of variants)
    assert.deepEqual(acceptRemoteTools([variant]), [], label);
});

/** The edge's real Jira download entry (Task-1704 PR-A), as listed. */
const edgeJiraDownload = (): Record<string, unknown> => {
  const listed = createEdgeTools({ log: () => {} })
    .host.list(() => true)
    .find((entry) => entry.name === "jira_download_attachment");
  assert.ok(listed);
  return JSON.parse(JSON.stringify(listed)) as Record<string, unknown>;
};

/** The route contract's numbers: 50 MiB default, 100 MiB at most. */
const JIRA_FILE_LIMITS = {
  limitParam: "maxBytes",
  defaultBytes: 52_428_800,
  maxBytes: 104_857_600,
};

test("the edge's real Jira download is accepted as a file tool: jira:read, maxBytes, 104857600 at most (Task-1704 A12)", () => {
  const entry = edgeJiraDownload();
  assert.deepEqual(entry.file, JIRA_FILE_LIMITS);
  assert.deepEqual(acceptRemoteTools([entry]), [
    {
      name: "jira_download_attachment",
      effect: "read",
      actionKey: "jira:read",
      product: "jira",
      file: JIRA_FILE_LIMITS,
    },
  ]);
  const variants: Array<[string, Record<string, unknown>]> = [
    ["a write", { ...entry, effect: "write" }],
    ["the write key", { ...entry, actionKey: "jira:write" }],
    ["another product's key", { ...entry, actionKey: "confluence:read" }],
    ["no file", { ...entry, file: undefined }],
    [
      "another limit argument",
      {
        ...entry,
        file: { ...JIRA_FILE_LIMITS, limitParam: "maxDownloadBytes" },
      },
    ],
    [
      "maxBytes one past 104857600",
      { ...entry, file: { ...JIRA_FILE_LIMITS, maxBytes: 104_857_601 } },
    ],
    [
      "defaultBytes one past 104857600",
      {
        ...entry,
        file: {
          ...JIRA_FILE_LIMITS,
          maxBytes: 104_857_601,
          defaultBytes: 104_857_601,
        },
      },
    ],
    [
      "defaultBytes over maxBytes",
      {
        ...entry,
        file: { ...JIRA_FILE_LIMITS, maxBytes: 10, defaultBytes: 11 },
      },
    ],
  ];
  for (const [label, variant] of variants)
    assert.deepEqual(acceptRemoteTools([variant]), [], label);
  // The cap itself is inside.
  assert.deepEqual(
    acceptRemoteTools([
      {
        ...entry,
        file: {
          limitParam: "maxBytes",
          maxBytes: 104_857_600,
          defaultBytes: 104_857_600,
        },
      },
    ]).map((tool) => "file" in tool && tool.file),
    [
      {
        limitParam: "maxBytes",
        maxBytes: 104_857_600,
        defaultBytes: 104_857_600,
      },
    ],
  );
});

/** The edge's real Slack file read entry (Task-1614), as listed. */
const edgeSlackFileRead = (): Record<string, unknown> => {
  const listed = createEdgeTools({ log: () => {} })
    .host.list(() => true)
    .find((entry) => entry.name === "slack_file_read");
  assert.ok(listed);
  return JSON.parse(JSON.stringify(listed)) as Record<string, unknown>;
};

const SLACK_FILE_LIMITS = {
  limitParam: "maxDownloadBytes",
  defaultBytes: 10 * 1024 * 1024,
  maxBytes: 20 * 1024 * 1024,
};

test("the edge's real Slack file read is accepted as a file tool: slack:read, maxDownloadBytes, 20 MiB at most (Task-1614 V5)", () => {
  const entry = edgeSlackFileRead();
  assert.deepEqual(entry.file, SLACK_FILE_LIMITS);
  assert.deepEqual(acceptRemoteTools([entry]), [
    {
      name: "slack_file_read",
      effect: "read",
      actionKey: "slack:read",
      product: "slack",
      file: SLACK_FILE_LIMITS,
    },
  ]);
  const variants: Array<[string, Record<string, unknown>]> = [
    ["a write", { ...entry, effect: "write" }],
    ["the write key", { ...entry, actionKey: "slack:write" }],
    ["another product's key", { ...entry, actionKey: "github:read" }],
    ["no file", { ...entry, file: undefined }],
    [
      "another limit argument",
      { ...entry, file: { ...SLACK_FILE_LIMITS, limitParam: "maxBytes" } },
    ],
    [
      "maxBytes over 20 MiB",
      {
        ...entry,
        file: { ...SLACK_FILE_LIMITS, maxBytes: 20 * 1024 * 1024 + 1 },
      },
    ],
    [
      "defaultBytes over maxBytes",
      {
        ...entry,
        file: { ...SLACK_FILE_LIMITS, maxBytes: 10, defaultBytes: 11 },
      },
    ],
  ];
  for (const [label, variant] of variants)
    assert.deepEqual(acceptRemoteTools([variant]), [], label);
});

test("an entry that is not a file tool but carries `file` is dropped (R4 fail-closed)", () => {
  assert.deepEqual(acceptRemoteTools([tool({ file: LIMITS })]), []);
  assert.deepEqual(acceptRemoteTools([tool({ file: undefined })]), []);
  assert.deepEqual(
    acceptRemoteTools([
      confluenceListed(confluenceSearchTool, { file: LIMITS }),
    ]),
    [],
  );
  // Positive control: the same read without the key.
  assert.equal(acceptRemoteTools([tool({})]).length, 1);
});

test("a file tool's limits are offered only while it is dispatchable", () => {
  install();
  applyListing(acceptRemoteTools([...CONFLUENCE_READS, edgeDownload()]));
  try {
    updateConfluenceSettings({ enabled: false });
    assert.equal(remoteFileLimits("confluence_download_attachment"), undefined);
    updateConfluenceSettings({ enabled: true });
    assert.deepEqual(
      remoteFileLimits("confluence_download_attachment"),
      LIMITS,
    );
    // A read is never a file tool.
    assert.equal(remoteFileLimits("confluence_search"), undefined);
    // Relisted without it: known, but not offered.
    applyListing(acceptRemoteTools(CONFLUENCE_READS));
    assert.equal(remoteFileLimits("confluence_download_attachment"), undefined);
    applyListing(acceptRemoteTools([...CONFLUENCE_READS, edgeDownload()]));
    markDisconnected();
    assert.equal(remoteFileLimits("confluence_download_attachment"), undefined);
  } finally {
    updateConfluenceSettings({ enabled: false });
  }
});

test("the test-only file tool is never admitted, under its own key or a mapped product's (H3)", () => {
  const [listed] = createToolHost([fixtureFileTool()], {
    log: () => {},
  }).list(() => true);
  assert.ok(listed && "file" in listed);
  const entry = JSON.parse(JSON.stringify(listed)) as Record<string, unknown>;
  for (const actionKey of [
    "fixture:read",
    "confluence:read",
    "jira:read",
    "slack:read",
  ])
    assert.deepEqual(
      acceptRemoteTools([{ ...entry, actionKey }]),
      [],
      actionKey,
    );
});

const GOOGLE_READ_NAMES = [
  "google_calendar_list_events",
  "google_drive_search_files",
  "google_drive_get_file",
  "google_gmail_read",
  "google_meet_list_records",
];

/** The edge's real Google listing, including server-only previews. */
const GOOGLE_EDGE_NAMES = [
  ...GOOGLE_READ_NAMES,
  "google_drive_preview",
  "google_gmail_thread_preview",
  "google_drive_download",
  "google_gmail_archive",
  "google_drive_upload",
];

function edgeGoogleListing() {
  const listed = createEdgeTools({ log: () => {} })
    .host.list(() => true)
    .filter((t) => t.name.startsWith("google_"));
  assert.deepEqual(
    listed.map((t) => t.name),
    GOOGLE_EDGE_NAMES,
  );
  return listed.map(
    (t) => JSON.parse(JSON.stringify(t)) as Record<string, unknown>,
  );
}

/** The edge's five real Google reads, as the listing carries them. */
function edgeGoogleReads() {
  return edgeGoogleListing().filter((t) =>
    GOOGLE_READ_NAMES.includes(t.name as string),
  );
}

test("Google accepts the edge's five real reads as listed, and only those (Task-1575 AC1)", () => {
  const reads = edgeGoogleReads();
  const first = reads[0]!;
  const listing = [
    ...reads,
    // Each dropped: the archive declared as a read (Task-1576 admits it
    // only as its write), the download under another limit argument
    // (Task-1576 admits it only as its file tool), and a read not on the
    // closed list.
    { ...first, name: "google_gmail_archive" },
    {
      ...first,
      name: "google_drive_download",
      actionKey: "google:drive_download",
      file: { limitParam: "maxBytes", defaultBytes: 1024, maxBytes: 2048 },
    },
    { ...first, name: "google_drive_list_comments" },
  ];
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  assert.deepEqual(
    acceptRemoteTools(listing),
    reads.map((read) => ({ ...read, product: "google" })),
  );
  assert.deepEqual(log.mock.calls, [
    ["[remote-tools] dropped 3 gateway tool(s)"],
  ]);
  // An admitted name declared as a write is dropped too.
  assert.deepEqual(
    acceptRemoteTools([
      { ...first, effect: "write", actionKey: "google:write" },
    ]),
    [],
  );
});

test("Google accepts the edge's real archive as its two-phase write, after the reads, and only so (Task-1576 AC10)", () => {
  const listing = edgeGoogleListing();
  const archive = listing.find((t) => t.name === "google_gmail_archive")!;
  assert.deepEqual(
    acceptRemoteTools(listing).map((t) => t.name),
    GOOGLE_EDGE_NAMES,
  );
  assert.deepEqual(acceptRemoteTools([archive]), [
    {
      name: "google_gmail_archive",
      effect: "write",
      actionKey: "google:write",
      product: "google",
      kind: "gmailArchive",
      twoPhase: true,
    },
  ]);
  const { twoPhase: _twoPhase, ...oneCall } = archive;
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  log.mockClear();
  for (const variant of [
    { ...archive, actionKey: "google:read" },
    { ...archive, effect: "read" },
    { ...archive, actionKey: "jira:write" },
    oneCall,
  ])
    assert.deepEqual(acceptRemoteTools([variant]), [], JSON.stringify(variant));
  assert.deepEqual(
    log.mock.calls,
    Array.from({ length: 4 }, () => [
      "[remote-tools] dropped 1 gateway tool(s)",
    ]),
  );
});

test("Google accepts the edge's real Drive upload as its two-phase write behind the googleDriveUpload card, and only so (Task-1713)", () => {
  const upload = edgeGoogleListing().find(
    (t) => t.name === "google_drive_upload",
  )!;
  assert.deepEqual(acceptRemoteTools([upload]), [
    {
      name: "google_drive_upload",
      effect: "write",
      actionKey: "google:write",
      product: "google",
      kind: "googleDriveUpload",
      twoPhase: true,
    },
  ]);
  const { twoPhase: _twoPhase, ...oneCall } = upload;
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  log.mockClear();
  for (const variant of [
    { ...upload, actionKey: "google:read" },
    { ...upload, effect: "read" },
    { ...upload, actionKey: "jira:write" },
    oneCall,
  ])
    assert.deepEqual(acceptRemoteTools([variant]), [], JSON.stringify(variant));
  assert.deepEqual(
    log.mock.calls,
    Array.from({ length: 4 }, () => [
      "[remote-tools] dropped 1 gateway tool(s)",
    ]),
  );
});

test("Google accepts the edge's real Drive download as its file tool, within the 100 MiB cap, and only so (Task-1576 AC10)", () => {
  const download = edgeGoogleListing().find(
    (t) => t.name === "google_drive_download",
  )!;
  assert.deepEqual(acceptRemoteTools([download]), [
    {
      name: "google_drive_download",
      effect: "read",
      actionKey: "google:drive_download",
      product: "google",
      file: {
        limitParam: "maxDownloadBytes",
        defaultBytes: 52_428_800,
        maxBytes: 104_857_600,
      },
    },
  ]);
  const file = download.file as Record<string, unknown>;
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  log.mockClear();
  const variants = [
    { ...download, file: { ...file, limitParam: "maxBytes" } },
    { ...download, file: { ...file, maxBytes: 104_857_601 } },
    {
      ...download,
      file: { ...file, defaultBytes: 2048, maxBytes: 1024 },
    },
    { ...download, actionKey: "google:read" },
    { ...download, effect: "write" },
    { ...download, file: undefined },
  ];
  for (const variant of variants)
    assert.deepEqual(acceptRemoteTools([variant]), [], JSON.stringify(variant));
  assert.deepEqual(
    log.mock.calls,
    Array.from({ length: variants.length }, () => [
      "[remote-tools] dropped 1 gateway tool(s)",
    ]),
  );
  // A smaller edge cap is kept as listed.
  const [smaller] = acceptRemoteTools([
    { ...download, file: { ...file, defaultBytes: 1024, maxBytes: 2048 } },
  ]);
  assert.ok(smaller && "file" in smaller);
  assert.deepEqual(smaller.file, {
    limitParam: "maxDownloadBytes",
    defaultBytes: 1024,
    maxBytes: 2048,
  });
});

test("Google's reads follow Settings → Google Workspace and the connection, without a new listing (Task-1575 AC1)", async () => {
  install();
  await updateJiraSettings({ enabled: false });
  applyListing(acceptRemoteTools([JIRA_GET_ISSUE, ...edgeGoogleReads()]));
  assert.deepEqual(
    knownRemoteTools("google").map((t) => t.name),
    GOOGLE_READ_NAMES,
  );
  try {
    updateGoogleSettings({ enabled: false });
    assert.equal(remoteToolGate("google"), false);
    for (const name of GOOGLE_READ_NAMES)
      assert.equal(remoteToolDispatchable(name), false, name);

    updateGoogleSettings({ enabled: true });
    assert.equal(remoteToolGate("google"), true);
    for (const name of GOOGLE_READ_NAMES)
      assert.equal(remoteToolDispatchable(name), true, name);
    // Not Jira's toggle.
    assert.equal(remoteToolDispatchable("jira_get_issue"), false);

    markDisconnected();
    assert.equal(remoteToolGate("google"), false);
    assert.equal(remoteToolDispatchable("google_gmail_read"), false);
  } finally {
    updateGoogleSettings({ enabled: false });
  }
});
