/**
 * The edge's tool descriptors stay within what Pandeck accepts from a
 * listing (`remoteTools.ts`, Task-1398): the gateway's CI owns their prompt
 * budget, so a descriptor beyond these bounds fails here, not on a client.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import {
  CONFLUENCE_GET_PAGE_DESCRIPTION,
  CONFLUENCE_GET_PAGE_SCHEMA,
  CONFLUENCE_LOOKUP_DESCRIPTION,
  CONFLUENCE_LOOKUP_SCHEMA,
  CONFLUENCE_SEARCH_DESCRIPTION,
  CONFLUENCE_SEARCH_SCHEMA,
} from "../confluenceRead.ts";
import {
  CONFLUENCE_MUTATE_PAGE_DESCRIPTION,
  confluenceMutateParamsSchema,
} from "../confluenceMutate.ts";
import { confluenceGetPage } from "./confluenceGetPage.ts";
import { confluenceLookup } from "./confluenceLookup.ts";
import {
  confluenceDeleteSwitchFor,
  confluenceMutatePageTool,
} from "./confluenceMutatePage.ts";
import { confluenceSearch } from "./confluenceSearch.ts";
import {
  SLACK_FILE_READ_DESCRIPTION,
  slackFileReadParamsSchema,
} from "../slackFileRead.ts";
import { JIRA_LOOKUP_DESCRIPTION, lookupParamsSchema } from "../jiraLookup.ts";
import {
  JIRA_SEARCH_ISSUES_DESCRIPTION,
  searchIssuesParamsSchema,
} from "../jiraSearch.ts";
import {
  JIRA_MUTATE_ISSUE_DESCRIPTION,
  mutateIssueParamsSchema,
} from "../jiraMutate.ts";
import { createEdgeTools } from "./index.ts";
import { jiraLookup } from "./jiraLookup.ts";
import { googleDriveDownload } from "./googleDriveDownload.ts";
import { WRITE_DEADLINE_MS, jiraMutateIssue } from "./jiraMutateIssue.ts";
import { jiraSearchIssues } from "./jiraSearchIssues.ts";
import {
  SLACK_CONVERSATION_READ_DESCRIPTION,
  SLACK_SEARCH_DESCRIPTION,
  SLACK_THREAD_READ_DESCRIPTION,
  SLACK_UNREAD_DESCRIPTION,
  slackConversationReadParamsSchema,
  slackSearchParamsSchema,
  slackThreadReadParamsSchema,
  slackUnreadParamsSchema,
} from "../slackRead.ts";
import { slackConversationRead } from "./slackConversationRead.ts";
import { slackSearch } from "./slackSearch.ts";
import { slackThreadRead } from "./slackThreadRead.ts";
import { slackUnread } from "./slackUnread.ts";
import { EDGE_TOOLS } from "./tools.ts";

test("every edge tool's descriptor is within the client's bounds", () => {
  assert.ok(EDGE_TOOLS.length <= 64);
  assert.equal(
    new Set(EDGE_TOOLS.map((tool) => tool.name)).size,
    EDGE_TOOLS.length,
  );
  for (const tool of EDGE_TOOLS) {
    assert.match(tool.name, /^[a-z][a-z0-9_]{0,63}$/);
    assert.ok(
      tool.description.length >= 1 && tool.description.length <= 1_024,
      tool.name,
    );
    assert.equal(tool.inputSchema.type, "object");
    // Write tools carry the local write schemas (Task-1463): up to 8,192.
    assert.ok(
      JSON.stringify(tool.inputSchema).length <=
        (tool.effect === "write" ? 8_192 : 4_096),
      tool.name,
    );
    // The prefix names the product Pandeck maps the tool to.
    assert.match(
      tool.actionKey,
      /^(jira|slack|confluence|github|google):[a-z_]{1,32}$/,
      tool.name,
    );
  }
});

test("the edge's tools offer the host's listing", () => {
  const listed = createEdgeTools({ log: () => {} }).host.list(() => true);
  assert.deepEqual(
    listed.map((tool) => tool.name),
    [
      "jira_get_issue",
      "jira_search_issues",
      "jira_lookup",
      "jira_download_attachment",
      "confluence_search",
      "confluence_get_page",
      "confluence_lookup",
      "confluence_download_attachment",
      "slack_search",
      "slack_conversation_read",
      "slack_thread_read",
      "slack_unread",
      "slack_file_read",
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
      "github_list_notifications",
      "github_download_file",
      "google_calendar_list_events",
      "google_drive_search_files",
      "google_drive_get_file",
      "google_gmail_read",
      "google_meet_list_records",
      "google_drive_preview",
      "google_gmail_thread_preview",
      "google_drive_download",
      "jira_mutate_issue",
      "confluence_mutate_page",
      "google_gmail_archive",
      "google_drive_upload",
    ],
  );
  // Every tool but the /mcp-only ones (Task-1551 B1).
  assert.deepEqual(
    listed.map((tool) => tool.name),
    EDGE_TOOLS.filter((tool) => !tool.mcpOnly).map((tool) => tool.name),
  );
  const jira = listed.find((tool) => tool.name === "jira_get_issue");
  assert.ok(jira);
  assert.equal(jira.effect, "read");
  assert.equal(jira.actionKey, "jira:read");
  assert.equal(jira.inputSchema.additionalProperties, false);
  // Task-1614 (D1): the Slack file read is a client-link file tool with the
  // local definition, and absent from /mcp's listing.
  assert.deepEqual(
    listed.find((tool) => tool.name === "slack_file_read"),
    {
      name: "slack_file_read",
      description: SLACK_FILE_READ_DESCRIPTION,
      inputSchema: slackFileReadParamsSchema,
      effect: "read",
      actionKey: "slack:read",
      file: {
        limitParam: "maxDownloadBytes",
        defaultBytes: 10_485_760,
        maxBytes: 20_971_520,
      },
    },
  );
  const host = createEdgeTools({ log: () => {} }).host;
  assert.ok(host.mcpList(() => true).length > 0);
  assert.ok(
    !host.mcpList(() => true).some((tool) => tool.name === "slack_file_read"),
  );
});

test("search and lookup share the local tools' schema and description objects", () => {
  // Identity, not equality: one constant serves both, so they cannot drift.
  assert.ok(jiraSearchIssues.inputSchema === searchIssuesParamsSchema);
  assert.ok(jiraSearchIssues.description === JIRA_SEARCH_ISSUES_DESCRIPTION);
  assert.ok(jiraLookup.inputSchema === lookupParamsSchema);
  assert.ok(jiraLookup.description === JIRA_LOOKUP_DESCRIPTION);
});

test("the Slack tools share the local tools' schema and description objects", () => {
  const pairs = [
    [slackSearch, slackSearchParamsSchema, SLACK_SEARCH_DESCRIPTION],
    [
      slackConversationRead,
      slackConversationReadParamsSchema,
      SLACK_CONVERSATION_READ_DESCRIPTION,
    ],
    [
      slackThreadRead,
      slackThreadReadParamsSchema,
      SLACK_THREAD_READ_DESCRIPTION,
    ],
    [slackUnread, slackUnreadParamsSchema, SLACK_UNREAD_DESCRIPTION],
  ] as const;
  for (const [tool, schema, description] of pairs) {
    assert.ok(tool.inputSchema === schema, tool.name);
    assert.ok(tool.description === description, tool.name);
    assert.equal(tool.effect, "read");
    assert.equal(tool.actionKey, "slack:read");
    assert.equal(tool.integration, "slack");
  }
});

/** `value` with every `description` removed, at any depth. */
function withoutDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDescriptions);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "description")
      .map(([key, entry]) => [key, withoutDescriptions(entry)]),
  );
}

/** Every `description` in `value`, by its path. */
function descriptionsOf(value: unknown, path = ""): Map<string, unknown> {
  const found = new Map<string, unknown>();
  if (typeof value !== "object" || value === null) return found;
  for (const [key, entry] of Object.entries(value)) {
    const at = path ? `${path}.${key}` : key;
    if (key === "description") found.set(at, entry);
    else for (const [p, d] of descriptionsOf(entry, at)) found.set(p, d);
  }
  return found;
}

test("jira_mutate_issue is the edge's write tool, with its own deadline", () => {
  assert.equal(jiraMutateIssue.name, "jira_mutate_issue");
  assert.equal(jiraMutateIssue.effect, "write");
  assert.equal(jiraMutateIssue.actionKey, "jira:write");
  assert.equal(jiraMutateIssue.integration, "atlassian");
  assert.equal(jiraMutateIssue.maxResultChars, 60_000);
  assert.equal(jiraMutateIssue.deadlineMs, WRITE_DEADLINE_MS);
  assert.equal(WRITE_DEADLINE_MS, 45_000);
  assert.ok(EDGE_TOOLS.includes(jiraMutateIssue));
  // Measured with the local upload operation and source fields.
  assert.equal(JSON.stringify(jiraMutateIssue.inputSchema).length, 6_280);
  assert.equal(JSON.stringify(mutateIssueParamsSchema).length, 6_403);
});

test("jira_mutate_issue keeps the local schema's structure exactly", () => {
  assert.deepEqual(
    withoutDescriptions(jiraMutateIssue.inputSchema),
    withoutDescriptions(mutateIssueParamsSchema),
  );
  assert.equal(jiraMutateIssue.inputSchema.additionalProperties, false);
});

test("jira_mutate_issue differs from the local tool in exactly four prose strings", () => {
  const edge = descriptionsOf(jiraMutateIssue.inputSchema);
  const local = descriptionsOf(mutateIssueParamsSchema);
  assert.deepEqual([...edge.keys()], [...local.keys()]);
  const changed = [...edge.keys()].filter(
    (path) => edge.get(path) !== local.get(path),
  );
  assert.deepEqual(
    changed.map((path) => [path, local.get(path), edge.get(path)]),
    [
      [
        "properties.items.description",
        "Jira issue mutation proposals. No writes happen until explicit user approval in the UI.",
        "Jira issue changes, applied in this call.",
      ],
      [
        "properties.items.items.properties.projectKey.description",
        "create: project key for the new issue, e.g. OPS. Consider the Project Registry to align with our own projects.",
        "create: project key for the new issue, e.g. OPS.",
      ],
      [
        "properties.items.items.properties.fields.description",
        "Advanced field updates keyed by Jira field id or name. Values are sent as Jira REST field values after approval.",
        "Advanced field updates keyed by Jira field id or name. Values are sent as Jira REST field values.",
      ],
    ],
  );
  // The fourth: the tool description, which says the call writes at once and
  // that an interrupt neither stops it nor proves nothing changed (AC16).
  assert.notEqual(jiraMutateIssue.description, JIRA_MUTATE_ISSUE_DESCRIPTION);
  assert.ok(jiraMutateIssue.description.length <= 1_024);
  for (const clause of [
    "This tool writes in one call: the client asks the user to approve it, and Jira changes as soon as it runs.",
    "Interrupting the call does not stop it; it may still be writing.",
    "After a timeout or interrupt, wait 60 s (150 s if it uploaded files) before reading the issues and before any retry: an early unchanged read does not prove nothing will change.",
    // Task-1470 AC13: uploads on /mcp, and the longer retry wait after one.
    "uploadAttachment attaches files sent via gateway_upload_begin.",
    "never set the Cost Center",
    "Use it only when the user explicitly asks for the change",
  ])
    assert.ok(jiraMutateIssue.description.includes(clause), clause);
});

test("docs/workers.md states A3's interrupt clauses for the edge write (AC16, fix-4)", () => {
  const docs = readFileSync(
    new URL("../../../../docs/workers.md", import.meta.url),
    "utf8",
  ).replace(/\s+/g, " ");
  for (const clause of [
    "An interrupted write therefore keeps running until it completes or reaches its 45 s deadline",
    "Esc never reaches the call's `ctx.signal`, because the stateless handler cannot connect that separate `notifications/cancelled` POST to the call.",
  ])
    assert.ok(docs.includes(clause), clause);
});

test("the local Jira schema and both tool descriptions match the approved copy", () => {
  // The local pins include the upload copy. The edge description gained the
  // /mcp upload operation and its retry wait (Task-1470 AC13).
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  assert.equal(
    sha(JSON.stringify(mutateIssueParamsSchema)),
    "0dabc2fbd358fadcab92466501627324f89b3a4691fc1a47a52c2be1d43150f6",
  );
  assert.equal(
    sha(JIRA_MUTATE_ISSUE_DESCRIPTION),
    "9092a8e1bf56f0a5a93d3651d92623454c8937b78e86a13f09d69170f4bee01d",
  );
  assert.equal(
    sha(jiraMutateIssue.description),
    "da51e5bbc7b443782ded9e95a4136971aed4eceaf54a4de3a803d868fab3768f",
  );
});

test("the Confluence reads share the local tools' schema and description objects", () => {
  const triples = [
    [confluenceSearch, CONFLUENCE_SEARCH_SCHEMA, CONFLUENCE_SEARCH_DESCRIPTION],
    [
      confluenceGetPage,
      CONFLUENCE_GET_PAGE_SCHEMA,
      CONFLUENCE_GET_PAGE_DESCRIPTION,
    ],
    [confluenceLookup, CONFLUENCE_LOOKUP_SCHEMA, CONFLUENCE_LOOKUP_DESCRIPTION],
  ] as const;
  for (const [tool, schema, description] of triples) {
    // Identity, not equality: one constant serves both, so they cannot drift.
    assert.ok(tool.inputSchema === schema, tool.name);
    assert.ok(tool.description === description, tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    assert.equal(tool.effect, "read");
    assert.equal(tool.actionKey, "confluence:read");
    assert.equal(tool.integration, "atlassian");
    assert.equal(tool.maxResultChars, undefined, `${tool.name}: 60,000`);
  }
});

const confluenceMutatePage = confluenceMutatePageTool(
  confluenceDeleteSwitchFor(undefined),
);

test("confluence_mutate_page is an edge write tool, with the write deadline", () => {
  assert.equal(confluenceMutatePage.name, "confluence_mutate_page");
  assert.equal(confluenceMutatePage.effect, "write");
  assert.equal(confluenceMutatePage.actionKey, "confluence:write");
  assert.equal(confluenceMutatePage.integration, "atlassian");
  assert.equal(confluenceMutatePage.maxResultChars, 60_000);
  assert.equal(confluenceMutatePage.deadlineMs, WRITE_DEADLINE_MS);
  assert.ok(EDGE_TOOLS.some((tool) => tool.name === "confluence_mutate_page"));
  // Measured: the edge schema is 2,625 characters, the local one 2,725.
  assert.equal(JSON.stringify(confluenceMutatePage.inputSchema).length, 2_625);
  assert.equal(JSON.stringify(confluenceMutateParamsSchema).length, 2_725);
});

test("confluence_mutate_page keeps the local schema's structure exactly, closed at the root and per item", () => {
  assert.deepEqual(
    withoutDescriptions(confluenceMutatePage.inputSchema),
    withoutDescriptions(confluenceMutateParamsSchema),
  );
  const schema = confluenceMutatePage.inputSchema as unknown as {
    additionalProperties?: unknown;
    properties: { items: { items: { additionalProperties?: unknown } } };
  };
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.items.items.additionalProperties, false);
});

test("confluence_mutate_page differs from the local tool in exactly two schema strings and its description", () => {
  const edge = descriptionsOf(confluenceMutatePage.inputSchema);
  const local = descriptionsOf(confluenceMutateParamsSchema);
  assert.deepEqual([...edge.keys()], [...local.keys()]);
  const changed = [...edge.keys()].filter(
    (path) => edge.get(path) !== local.get(path),
  );
  assert.deepEqual(changed, [
    "properties.items.description",
    "properties.items.items.properties.placement.description",
  ]);
  assert.equal(
    edge.get("properties.items.description"),
    "Confluence changes, applied in this call.",
  );
  const placement = String(
    edge.get("properties.items.items.properties.placement.description"),
  );
  assert.ok(placement.includes("defaults to append"), placement);
  assert.ok(placement.includes("DESTROYS every macro, layout and image"));
  // The third: the tool description (C3): one call, interrupts, the gate.
  assert.notEqual(
    confluenceMutatePage.description,
    CONFLUENCE_MUTATE_PAGE_DESCRIPTION,
  );
  // Measured: 977 characters (Task-1470 AC13's upload clause).
  assert.equal(confluenceMutatePage.description.length, 977);
  for (const clause of [
    "This tool writes in one call: the client asks the user to approve it, and Confluence changes as soon as it runs.",
    "Use it only when the user explicitly asks to write to Confluence",
    "Interrupting the call does not stop it; it may still be writing.",
    "After a timeout or interrupt, wait 60 s (150 s if it uploaded files) before reading the pages and before any retry: an early unchanged read does not prove nothing will change.",
    "uploadAttachment attaches files sent via gateway_upload_begin",
    "deletes work only where this gateway enables them",
    "Prefer append over replace",
  ])
    assert.ok(confluenceMutatePage.description.includes(clause), clause);
});

test("docs/workers.md names confluence_mutate_page under the interrupt limitation", () => {
  const docs = readFileSync(
    new URL("../../../../docs/workers.md", import.meta.url),
    "utf8",
  ).replace(/\s+/g, " ");
  for (const clause of [
    "`confluence_mutate_page` shares this limitation",
    "An interrupted write therefore keeps running until it completes or reaches its 45 s deadline",
  ])
    assert.ok(docs.includes(clause), clause);
});

test("google_drive_download is the edge's Drive file tool, single files within the gateway's cap (Task-1576 AC7)", () => {
  assert.equal(googleDriveDownload.name, "google_drive_download");
  assert.equal(googleDriveDownload.integration, "google");
  assert.equal(googleDriveDownload.effect, "read");
  assert.equal(googleDriveDownload.actionKey, "google:drive_download");
  assert.equal(googleDriveDownload.deadlineMs, 150_000);
  assert.equal(googleDriveDownload.maxResultChars, 60_000);
  assert.equal(googleDriveDownload.phases, undefined);
  assert.ok(EDGE_TOOLS.includes(googleDriveDownload));
  const schema = googleDriveDownload.inputSchema;
  assert.deepEqual(Object.keys(schema.properties), [
    "fileId",
    "exportMimeType",
    "maxDownloadBytes",
  ]);
  assert.deepEqual(schema.required, ["fileId"]);
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.maxDownloadBytes?.type, "number");
  assert.ok(JSON.stringify(schema).length <= 4_096);
  assert.ok(googleDriveDownload.description.length <= 1_024);
  assert.doesNotMatch(googleDriveDownload.description, /ZIP|maxFiles/);
  const { mcp, ...file } = googleDriveDownload.file!;
  assert.deepEqual(file, {
    limitParam: "maxDownloadBytes",
    defaultBytes: 50 * 1024 * 1024,
    maxBytes: 100 * 1024 * 1024,
  });
  // Task-1714 AC1: /mcp has the client's limits, the address above 11 MiB.
  assert.equal(mcp?.defaultBytes, 50 * 1024 * 1024);
  assert.equal(mcp?.maxBytes, 100 * 1024 * 1024);
  const listed = createEdgeTools({ log: () => {} })
    .host.list(() => true)
    .find((tool) => tool.name === "google_drive_download");
  assert.deepEqual(listed?.file, file);
  assert.equal(listed?.twoPhase, undefined);
});
