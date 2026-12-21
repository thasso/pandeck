/**
 * The gateway tools (Task-1398, Slack Task-1455, Confluence Task-1439, GitHub
 * Task-1449, Google Task-1575): a call reaches the port
 * only while the gateway is connected, the tool's product is on and the
 * latest listing still offers the tool as a read tool; answers and refusals become fixed text, except the
 * gateway's own `tool_error` and `invalid_params` texts.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";

// A configured OAuth client, so a local Google path would refresh the stale
// token and the oracle would see it (`test/googleUseOracle.ts`).
vi.mock("../../config.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../config.ts")>()),
  GOOGLE_OAUTH_CLIENT_ID: "test-client",
  GOOGLE_OAUTH_CLIENT_SECRET: "test-client-value",
}));
import {
  getConfluenceToolConfig,
  updateConfluenceSettings,
} from "../../confluenceSettings.ts";
import { updateGithubSettings } from "../../githubSettings.ts";
import { GOOGLE_EDGE_READS } from "../../gatewayTools/googleReads.ts";
import { createToolHost } from "../../gatewayTools/host.ts";
import { renderProperty } from "../../googleRenderArgs.ts";
import { googleCalendarListEventsParamsSchema } from "../../googleReadSchemas.ts";
import { updateGoogleSettings } from "../../googleSettings.ts";
import { updateJiraSettings } from "../../jiraSettings.ts";
import type { ToolCallContext } from "../../mcp/tool.ts";
import { updateSlackSettings } from "../../slackSettings.ts";
import {
  RemoteToolRefusal,
  acceptRemoteTools,
  applyListing,
  installRemoteToolPort,
  markDisconnected,
  type RemoteToolAnswer,
} from "../../remoteTools.ts";
import {
  assertNoLocalGoogleUse,
  clearGoogleCredential,
  observeGoogleUse,
  seedStaleGoogleCredential,
} from "../../test/googleUseOracle.ts";
import {
  calendarRangeFake,
  calendarRouteBoundaryRow,
  calendarRouteRows,
} from "../../test/googleCalendarRangeFake.ts";
import { GOOGLE_TEST_TOKEN } from "../../test/googleReadFixtures.ts";
import {
  CALENDAR_CARD_GUIDANCE,
  CALENDAR_CARD_ROW_FIELDS,
  CALENDAR_FIRST_EVENT_CONTINUATION,
} from "../../test/googleCalendarCardFixture.ts";
import { remoteToolsFor } from "./remoteToolGroup.ts";

const listed = (overrides: Record<string, unknown> = {}) => ({
  name: "jira_get_issue",
  description: "Fetch one Jira issue.",
  inputSchema: { type: "object", properties: {} },
  effect: "read",
  actionKey: "jira:read",
  ...overrides,
});

interface PortCall {
  name: string;
  args: Record<string, unknown>;
  signal: AbortSignal;
  cardPayload?: true;
}

let calls: PortCall[] = [];
let answer: () => Promise<RemoteToolAnswer>;
let uninstall: () => void = () => {};

beforeEach(async () => {
  calls = [];
  answer = () => Promise.resolve({ ok: true, text: '{"key":"OPS-1"}' });
  uninstall = installRemoteToolPort({
    callFile: () => Promise.reject(new Error("unused")),
    uploads: {
      open: () => Promise.reject(new Error("unused")),
      put: () => Promise.reject(new Error("unused")),
      release: () => {},
    },
    call: (name, args, signal, options) => {
      calls.push({ name, args, signal, ...options });
      return answer();
    },
    prepare: () => Promise.reject(new Error("unused")),
    apply: () => Promise.reject(new Error("unused")),
  });
  await updateJiraSettings({ enabled: true });
});

afterEach(() => uninstall());

const ctx = (signal?: AbortSignal) =>
  ({ ...(signal ? { signal } : {}) }) as ToolCallContext;

function capture() {
  applyListing(acceptRemoteTools([listed()]));
  const tool = remoteToolsFor("jira").find((t) => t.name === "jira_get_issue");
  assert.ok(tool);
  return tool;
}

test("a listed tool is a read tool whose call answers the gateway's text", async () => {
  const tool = capture();
  assert.equal(tool.sideEffects, "none");
  assert.deepEqual(tool.parameters, { type: "object", properties: {} });
  const signal = new AbortController().signal;
  assert.deepEqual(await tool.execute({ issue: "OPS-1" }, ctx(signal)), {
    content: [{ type: "text", text: '{"key":"OPS-1"}' }],
  });
  assert.deepEqual(calls, [
    { name: "jira_get_issue", args: { issue: "OPS-1" }, signal },
  ]);
  // Without the caller's signal the port still gets one.
  await tool.execute({}, ctx());
  assert.ok(calls[1]!.signal instanceof AbortSignal);
});

test("every failure has fixed text; only tool_error and invalid_params carry the gateway's", async () => {
  const tool = capture();
  const cases: [RemoteToolAnswer | RemoteToolRefusal, string][] = [
    [
      { ok: false, code: "tool_error", message: "Issue not found." },
      "Issue not found.",
    ],
    [
      { ok: false, code: "invalid_params", message: "issue is required." },
      "issue is required.",
    ],
    [
      { ok: false, code: "unknown_tool", message: "SENTINEL" },
      "The gateway no longer offers jira_get_issue.",
    ],
    [
      { ok: false, code: "result_too_large", message: "SENTINEL" },
      "The gateway tool's result is too large.",
    ],
    [
      { ok: false, code: "timeout", message: "SENTINEL" },
      "The gateway tool timed out.",
    ],
    [
      { ok: false, code: "cancelled", message: "SENTINEL" },
      "The call was cancelled.",
    ],
    [
      { ok: false, code: "failed", message: "SENTINEL" },
      "jira_get_issue failed on the gateway.",
    ],
    [
      new RemoteToolRefusal("tools_unavailable"),
      "The credential gateway runs no tools.",
    ],
    [
      new RemoteToolRefusal("gateway_unavailable"),
      "The credential gateway is unreachable; try again shortly.",
    ],
  ];
  for (const [outcome, text] of cases) {
    answer = () =>
      outcome instanceof RemoteToolRefusal
        ? Promise.reject(outcome)
        : Promise.resolve(outcome);
    await assert.rejects(tool.execute({}, ctx()), { message: text });
  }
  answer = () => Promise.reject(new Error("SENTINEL"));
  await assert.rejects(tool.execute({}, ctx()), {
    message: "The credential gateway is unreachable; try again shortly.",
  });
  // An over-long gateway text is cut.
  answer = () =>
    Promise.resolve({
      ok: false,
      code: "tool_error",
      message: "x".repeat(900),
    });
  await assert.rejects(tool.execute({}, ctx()), (err: Error) => {
    assert.equal(err.message.length, 500);
    return true;
  });
});

test("a retained tool is refused before any port call once removed, turned write, disconnected or disabled", async () => {
  const tool = capture();
  const refused = async (message: string) => {
    await assert.rejects(tool.execute({}, ctx()), { message });
    assert.equal(calls.length, 0);
  };

  applyListing(acceptRemoteTools([listed({ name: "jira_other" })]));
  await refused("The gateway no longer offers jira_get_issue.");
  applyListing(acceptRemoteTools([listed({ effect: "write" })]));
  await refused("The gateway no longer offers jira_get_issue.");
  // The tool stays in the group for the boot.
  assert.ok(remoteToolsFor("jira").some((t) => t.name === "jira_get_issue"));

  applyListing(acceptRemoteTools([listed()]));
  markDisconnected();
  await refused("The credential gateway is unreachable; try again shortly.");

  applyListing(acceptRemoteTools([listed()]));
  await updateJiraSettings({ enabled: false });
  await refused("Jira tools are disabled. Enable them in Settings → Jira.");

  await updateJiraSettings({ enabled: true });
  await tool.execute({}, ctx());
  assert.equal(calls.length, 1);
});

test("a tool is rebuilt only when its descriptor changes", () => {
  const first = capture();
  assert.equal(remoteToolsFor("jira")[0], first);
  applyListing(acceptRemoteTools([listed({ description: "Newer." })]));
  const second = remoteToolsFor("jira")[0]!;
  assert.notEqual(second, first);
  assert.equal(second.description, "Newer.");
});

test("a Slack tool follows the Slack toggle, not Jira's, and passes the edge's text", async () => {
  const slackSearch = listed({
    name: "slack_search",
    description: "Search Slack messages.",
    actionKey: "slack:read",
  });
  applyListing(acceptRemoteTools([listed(), slackSearch]));
  assert.deepEqual(
    remoteToolsFor("slack").map((t) => [t.name, t.sideEffects]),
    [["slack_search", "none"]],
  );
  const tool = remoteToolsFor("slack")[0]!;

  // Slack off, Jira on: refused before any port call.
  updateSlackSettings({ enabled: false });
  await assert.rejects(tool.execute({ query: "x" }, ctx()), {
    message: "Slack tools are disabled. Enable them in Settings → Slack.",
  });
  assert.equal(calls.length, 0);

  // Slack on, Jira off: reaches the port with its name and arguments.
  updateSlackSettings({ enabled: true });
  await updateJiraSettings({ enabled: false });
  const signal = new AbortController().signal;
  await tool.execute({ query: "x" }, ctx(signal));
  assert.deepEqual(calls, [
    { name: "slack_search", args: { query: "x" }, signal },
  ]);

  // The edge's absent-credential text (`gatewayTools/toolCredential.ts`).
  const notConnected =
    "Slack is not connected for this user; connect it on the gateway's page.";
  answer = () =>
    Promise.resolve({ ok: false, code: "tool_error", message: notConnected });
  await assert.rejects(tool.execute({ query: "x" }, ctx()), {
    message: notConnected,
  });
  updateSlackSettings({ enabled: false });
});

test("a Confluence tool follows the Confluence toggle, not Jira's, with its own disabled text", async () => {
  const reads = [
    "confluence_search",
    "confluence_get_page",
    "confluence_lookup",
  ].map((name) =>
    listed({ name, description: `${name}.`, actionKey: "confluence:read" }),
  );
  applyListing(acceptRemoteTools([listed(), ...reads]));
  assert.deepEqual(
    remoteToolsFor("confluence").map((t) => [t.name, t.sideEffects]),
    [
      ["confluence_search", "none"],
      ["confluence_get_page", "none"],
      ["confluence_lookup", "none"],
    ],
  );
  const tool = remoteToolsFor("confluence")[0]!;
  // Built once while its descriptor stays.
  assert.equal(remoteToolsFor("confluence")[0], tool);
  try {
    // Confluence off, Jira on: refused before any port call, in the local
    // tools' own text.
    updateConfluenceSettings({ enabled: false });
    const disabled =
      "Confluence tools are disabled. Enable them in Settings → Confluence.";
    assert.throws(() => getConfluenceToolConfig(), { message: disabled });
    await assert.rejects(tool.execute({ query: "x" }, ctx()), {
      message: disabled,
    });
    assert.equal(calls.length, 0);

    // Confluence on, Jira off: reaches the port with its name and arguments.
    updateConfluenceSettings({ enabled: true });
    await updateJiraSettings({ enabled: false });
    const signal = new AbortController().signal;
    await tool.execute({ query: "x" }, ctx(signal));
    assert.deepEqual(calls, [
      { name: "confluence_search", args: { query: "x" }, signal },
    ]);
  } finally {
    updateConfluenceSettings({ enabled: false });
  }
});

test("a GitHub read follows the GitHub toggle, not Jira's, with its own disabled text (Task-1449)", async () => {
  const read = listed({
    name: "github_get_issue",
    description: "github_get_issue.",
    actionKey: "github:read",
  });
  applyListing(acceptRemoteTools([listed(), read]));
  assert.deepEqual(
    remoteToolsFor("github").map((t) => [t.name, t.sideEffects]),
    [["github_get_issue", "none"]],
  );
  const tool = remoteToolsFor("github")[0]!;
  try {
    // GitHub off, Jira on: refused before any port call.
    updateGithubSettings({ enabled: false });
    await assert.rejects(tool.execute({ repo: "acme/web", number: 1 }, ctx()), {
      message: "GitHub tools are disabled. Enable them in Settings → GitHub.",
    });
    assert.equal(calls.length, 0);

    // GitHub on, Jira off: reaches the port with its name and arguments.
    updateGithubSettings({ enabled: true });
    await updateJiraSettings({ enabled: false });
    const signal = new AbortController().signal;
    await tool.execute({ repo: "acme/web", number: 1 }, ctx(signal));
    assert.deepEqual(calls, [
      {
        name: "github_get_issue",
        args: { repo: "acme/web", number: 1 },
        signal,
      },
    ]);
  } finally {
    updateGithubSettings({ enabled: false });
  }
});

test("the gateway's notifications are a GitHub read through the port; ref checks are never taken from a listing (Task-1551 B1, Task-1615)", async () => {
  applyListing(
    acceptRemoteTools([
      listed({
        name: "github_list_notifications",
        description: "github_list_notifications.",
        actionKey: "github:read",
      }),
      listed({
        name: "github_get_ref_checks",
        description: "github_get_ref_checks.",
        actionKey: "github:read",
      }),
    ]),
  );
  assert.deepEqual(
    remoteToolsFor("github").map((t) => [t.name, t.sideEffects]),
    [["github_list_notifications", "none"]],
  );
  const tool = remoteToolsFor("github")[0]!;
  answer = () =>
    Promise.resolve({
      ok: true,
      text: '{"returned":0,"maxResults":5,"notifications":[]}',
    });
  try {
    updateGithubSettings({ enabled: true });
    const signal = new AbortController().signal;
    assert.deepEqual(
      await tool.execute({ maxResults: 5, all: true }, ctx(signal)),
      {
        content: [
          {
            type: "text",
            text: '{"returned":0,"maxResults":5,"notifications":[]}',
          },
        ],
      },
    );
    assert.deepEqual(calls, [
      {
        name: "github_list_notifications",
        args: { maxResults: 5, all: true },
        signal,
      },
    ]);
  } finally {
    updateGithubSettings({ enabled: false });
  }
});

test("Google card schemas and calls adapt render without changing unmarked text", async () => {
  const listings = GOOGLE_EDGE_READS.map((edge) =>
    listed({
      name: edge.name,
      inputSchema: edge.inputSchema,
      actionKey: `google:${edge.name.slice(7)}`,
    }),
  );
  applyListing(acceptRemoteTools([listed(), ...listings]));
  updateGoogleSettings({ enabled: true });
  const text = ' {"timeZone":"UTC"}\n';
  answer = () => Promise.resolve({ ok: true, text });
  seedStaleGoogleCredential();
  try {
    for (const edge of GOOGLE_EDGE_READS) {
      const tool = remoteToolsFor("google").find((t) => t.name === edge.name)!;
      const render = renderProperty(edge.name);
      if (!render) {
        assert.deepEqual(tool.parameters, edge.inputSchema);
        continue;
      }
      assert.deepEqual(tool.parameters, {
        ...edge.inputSchema,
        properties: {
          ...edge.inputSchema.properties,
          render,
          ...(edge.name === "google_calendar_list_events"
            ? {
                maxResults:
                  googleCalendarListEventsParamsSchema.properties.maxResults,
              }
            : {}),
        },
      });
      const observed = await observeGoogleUse(() =>
        tool.execute({ date: "2026-07-06", render: true }, ctx()),
      );
      assertNoLocalGoogleUse(observed);
      assert.deepEqual(observed.outcome, {
        ok: true,
        value: { content: [{ type: "text", text }] },
      });
      const flags =
        edge.name === "google_calendar_list_events"
          ? {
              detailLevel: "full",
              includeDescriptions: true,
              includeMeetRecords: true,
              includeMeetArtifacts: true,
              maxResults: 100,
            }
          : edge.name === "google_meet_list_records"
            ? {
                detailLevel: "full",
                includeSpaceDetails: true,
                includeParticipants: true,
                includeParticipantSessions: true,
                includeCalendarMatches: true,
                includeArtifacts: true,
              }
            : {};
      assert.deepEqual(calls.at(-1)!.args, { date: "2026-07-06", ...flags });
      assert.equal(
        calls.at(-1)!.cardPayload,
        edge.name === "google_calendar_list_events" ? true : undefined,
      );
      await tool.execute({ date: "2026-07-06", render: false }, ctx());
      assert.deepEqual(calls.at(-1)!.args, { date: "2026-07-06" });
      assert.equal(calls.at(-1)!.cardPayload, undefined);
    }
    const calendar = remoteToolsFor("google").find(
      (t) => t.name === "google_calendar_list_events",
    )!;
    await calendar.execute(
      {
        date: "2026-07-06",
        render: true,
        detailLevel: "standard",
        maxResults: 7,
      },
      ctx(),
    );
    assert.equal(calls.at(-1)!.args.detailLevel, "standard");
    assert.equal(calls.at(-1)!.args.maxResults, 7);
    assert.equal(
      googleCalendarListEventsParamsSchema.properties.maxResults.description,
      "Maximum events to return from offset on. Defaults to 25 (100 with render=true), maximum 500.",
    );
    assert.deepEqual(
      remoteToolsFor("jira")[0]!.parameters,
      listed().inputSchema,
    );

    const nativeSchema = {
      type: "object",
      properties: { render: { type: "boolean", description: "Edge native" } },
    };
    applyListing(
      acceptRemoteTools([
        listed({
          name: "google_calendar_list_events",
          actionKey: "google:calendar_list_events",
          inputSchema: nativeSchema,
        }),
      ]),
    );
    const native = remoteToolsFor("google").find(
      (t) => t.name === "google_calendar_list_events",
    )!;
    assert.deepEqual(native.parameters, nativeSchema);
    await native.execute({ render: true }, ctx());
    assert.deepEqual(calls.at(-1)!.args, { render: true });
  } finally {
    clearGoogleCredential();
  }
});

test("rendered Google answers correct guidance, preserve payload, and never turn errors into success (F001)", async () => {
  updateGoogleSettings({ enabled: true });
  const guidance =
    "The UI renders this result as a rich Google Workspace card. Do not duplicate the full result in text; only add concise context not already visible in the card. Use real links from the result for citations.";
  for (const nativeRender of [false, true]) {
    for (const edge of GOOGLE_EDGE_READS.filter((edge) =>
      renderProperty(edge.name),
    )) {
      applyListing(
        acceptRemoteTools([
          listed({
            name: edge.name,
            actionKey: `google:${edge.name.slice(7)}`,
            inputSchema: nativeRender
              ? {
                  ...edge.inputSchema,
                  properties: {
                    ...edge.inputSchema.properties,
                    render: { type: "boolean" },
                  },
                }
              : edge.inputSchema,
          }),
        ]),
      );
      const tool = remoteToolsFor("google").find((t) => t.name === edge.name)!;
      for (const mode of edge.name === "google_gmail_read"
        ? ["search", "thread", "message"]
        : [undefined]) {
        const payload = {
          mode,
          timeZone: "UTC",
          renderRequested: false,
          presentationGuidance: "Compact results are returned by default.",
          events: [{ title: "Fixture", nested: { retained: true } }],
          records: [],
          file: { id: "file-1" },
          text: "Document body",
          threads: [{ id: "thread-1", labels: ["STARRED"] }],
          messages: [{ id: "message-1" }],
        };
        const text = ` ${JSON.stringify(payload)}\n`;
        answer = () => Promise.resolve({ ok: true, text });
        const result = await tool.execute({ render: true, mode }, ctx());
        assert.deepEqual(
          result.content.map((block) =>
            block.type === "text" ? JSON.parse(block.text) : null,
          ),
          [
            {
              ...JSON.parse(text),
              renderRequested: true,
              presentationGuidance: guidance,
            },
          ],
        );
        for (const render of [undefined, false]) {
          assert.deepEqual(await tool.execute({ render, mode }, ctx()), {
            content: [{ type: "text", text }],
          });
        }
      }
      for (const text of [
        "SDK overflow: result saved to file",
        "null",
        "[]",
        '"text"',
        '{"error":"fixture refusal"}',
        '{"error":"fixture refusal","renderRequested":false}',
      ]) {
        answer = () => Promise.resolve({ ok: true, text });
        assert.deepEqual(await tool.execute({ render: true }, ctx()), {
          content: [{ type: "text", text }],
        });
      }
      for (const code of ["tool_error", "invalid_params"] as const) {
        answer = () =>
          Promise.resolve({ ok: false, code, message: "Fixture refusal" });
        await assert.rejects(tool.execute({ render: true }, ctx()), {
          message: "Fixture refusal",
        });
      }
    }
  }
});

test("a Calendar card reply keeps the edge's digest verbatim and never feeds the model the card", async () => {
  const name = "google_calendar_list_events";
  const edge = GOOGLE_EDGE_READS.find((entry) => entry.name === name)!;
  applyListing(acceptRemoteTools([edge]));
  updateGoogleSettings({ enabled: true });
  const tool = remoteToolsFor("google").find((entry) => entry.name === name)!;
  const text = JSON.stringify({
    cardShown: true,
    eventCount: 1,
    days: { "2026-07-06": [["10:00", "11:00", "Planning", null, "", 0]] },
    presentationGuidance: CALENDAR_CARD_GUIDANCE,
    rowFields: CALENDAR_CARD_ROW_FIELDS,
    continuation: CALENDAR_FIRST_EVENT_CONTINUATION,
    nextOffset: 1,
    timeZone: "Europe/Berlin",
  });
  const cardLink = "https://calendar.google.com/event?eid=card-only";
  const cardPayload = JSON.stringify({
    events: [{ title: "Planning", htmlLink: cardLink }],
  });
  answer = async () => ({ ok: true, text, cardPayload });
  try {
    const rendered = await tool.execute(
      { date: "2026-07-06", render: true },
      ctx(),
    );
    assert.deepEqual(rendered, {
      content: [{ type: "text", text }],
      cardPayload,
    });
    assert.equal(calls.at(-1)?.cardPayload, true);
    assert.ok(!JSON.stringify(rendered.content).includes(cardLink));
    const plain = await tool.execute({ date: "2026-07-06" }, ctx());
    assert.deepEqual(plain, { content: [{ type: "text", text }] });
    assert.equal(calls.at(-1)?.cardPayload, undefined);
  } finally {
    updateGoogleSettings({ enabled: false });
  }
});

test("Calendar keeps the edge's byte bound, disclosure, cursors and error text in client mode", async () => {
  const name = "google_calendar_list_events";
  const edge = GOOGLE_EDGE_READS.find((entry) => entry.name === name)!;
  applyListing(
    acceptRemoteTools([
      listed({
        name,
        description: edge.description,
        actionKey: edge.actionKey,
        inputSchema: edge.inputSchema,
      }),
    ]),
  );
  updateGoogleSettings({ enabled: true });
  const tool = remoteToolsFor("google").find((entry) => entry.name === name)!;
  const host = createToolHost([edge], { log: () => {} });
  let edgeText = "";
  answer = async () => {
    const request = calls.at(-1)!;
    const result = await host.call(request.name, request.args, {
      clientId: "synthetic-calendar-client",
      exposed: () => true,
      signal: request.signal,
      credential: async () => ({
        ok: true,
        credential: JSON.stringify({
          kind: "google-oauth",
          subject: "synthetic-subject",
          email: "calendar@example.test",
          scope:
            "https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/meetings.space.readonly",
          accessToken: GOOGLE_TEST_TOKEN,
          expiresAt: Date.now() + 100_000,
        }),
      }),
    });
    if (result.ok) edgeText = result.text;
    return result;
  };
  const args = {
    date: "2026-07-06",
    detailLevel: "full",
    timeZone: "Europe/Berlin",
  };
  try {
    for (const render of [false, true]) {
      calendarRangeFake({ rows: [calendarRouteBoundaryRow()] }).install();
      const nearLimit = await tool.execute({ ...args, render }, ctx());
      const boundaryContent = nearLimit.content[0];
      assert.ok(boundaryContent?.type === "text");
      assert.ok(Buffer.byteLength(boundaryContent.text) <= 4500);
      assert.ok(Buffer.byteLength(edgeText) >= 4228);
      assert.equal(
        JSON.parse(boundaryContent.text).events[0].id,
        "near-limit-complete",
      );

      calendarRangeFake({ rows: calendarRouteRows() }).install();
      const result = await tool.execute({ ...args, render }, ctx());
      const text =
        result.content[0]?.type === "text" ? result.content[0].text : "";
      assert.ok(Buffer.byteLength(text) <= 4500);
      if (!render) assert.equal(text, edgeText);
      const { presentationGuidance, renderRequested, ...data } =
        JSON.parse(text);
      const {
        presentationGuidance: edgeGuidance,
        renderRequested: edgeRender,
        ...edgeData
      } = JSON.parse(edgeText);
      assert.deepEqual(data, edgeData);
      assert.equal(renderRequested, render);
      assert.equal(edgeRender, false);
      assert.equal(presentationGuidance === edgeGuidance, !render);
      assert.equal(data.truncated, true);
      assert.equal(data.nextOffset, 1);
      assert.equal(data.firstEventNumber, 1);
      assert.equal(data.omittedEventCount, 1);
      assert.equal(data.moreBeyondFetched, false);
      assert.ok(data.continuation.includes("offset=1"));
      assert.ok(data.reducedFields.includes("markdownLink"));
      const tail = await tool.execute(
        { ...args, offset: data.nextOffset, render },
        ctx(),
      );
      const tailText =
        tail.content[0]?.type === "text" ? tail.content[0].text : "";
      assert.ok(Buffer.byteLength(tailText) <= 4500);
      const tailPage = JSON.parse(tailText);
      assert.deepEqual(tailPage.events, JSON.parse(edgeText).events);
      assert.ok(tailPage.events[0].omittedDetails.includes("location"));
      assert.equal(tailPage.firstEventNumber, 2);
    }
    await assert.rejects(
      tool.execute({ ...args, offset: 2001, render: true }, ctx()),
      {
        message:
          "offset must be a whole number from 0 to 2000; pass nextOffset from a truncated answer.",
      },
    );
    const sizeMessage =
      "The Calendar answer could not be reduced below the tool output limit. Narrow the date range or add a query.";
    answer = async () => ({
      ok: false,
      code: "tool_error",
      message: sizeMessage,
    });
    await assert.rejects(tool.execute({ ...args, render: true }, ctx()), {
      message: sizeMessage,
    });
  } finally {
    vi.unstubAllGlobals();
    updateGoogleSettings({ enabled: false });
  }
});

test("a Google read passes its arguments and the edge's text through, with the local disabled text, and uses no local Google credential (Task-1575 AC3, AC6)", async () => {
  const read = listed({
    name: "google_drive_get_file",
    description: "google_drive_get_file.",
    actionKey: "google:drive_get_file",
  });
  applyListing(acceptRemoteTools([listed(), read]));
  assert.deepEqual(
    remoteToolsFor("google").map((t) => [t.name, t.sideEffects]),
    [["google_drive_get_file", "none"]],
  );
  const tool = remoteToolsFor("google")[0]!;
  // An old local credential, Google on: any local use would show.
  seedStaleGoogleCredential();
  const edgeText =
    '{"file":{"id":"x"},"text":"t1574 fixture line","timeZone":"Europe/Berlin"}\n';
  try {
    await updateJiraSettings({ enabled: false });
    answer = () => Promise.resolve({ ok: true, text: edgeText });
    const signal = new AbortController().signal;
    const ok = await observeGoogleUse(() =>
      tool.execute({ fileId: "x", maxChars: 2000 }, ctx(signal)),
    );
    assertNoLocalGoogleUse(ok);
    assert.deepEqual(ok.requests, []);
    assert.ok(ok.outcome.ok);
    assert.deepEqual(ok.outcome.value, {
      content: [{ type: "text", text: edgeText }],
    });
    assert.deepEqual(calls, [
      {
        name: "google_drive_get_file",
        args: { fileId: "x", maxChars: 2000 },
        signal,
      },
    ]);

    // The edge's own failure text reaches the agent unchanged.
    answer = () =>
      Promise.resolve({
        ok: false,
        code: "tool_error",
        message: "Google found no such item, or this user cannot read it.",
      });
    const failed = await observeGoogleUse(() =>
      tool.execute({ fileId: "t1575-no-such-file" }, ctx()),
    );
    assertNoLocalGoogleUse(failed);
    assert.equal(failed.outcome.ok, false);
    assert.equal(
      (failed.outcome as { error: Error }).error.message,
      "Google found no such item, or this user cannot read it.",
    );

    // Google off: the local tools' text, before any port call.
    calls = [];
    updateGoogleSettings({ enabled: false });
    const off = await observeGoogleUse(() =>
      tool.execute({ fileId: "x" }, ctx()),
    );
    assertNoLocalGoogleUse(off);
    assert.equal(off.outcome.ok, false);
    assert.equal(
      (off.outcome as { error: Error }).error.message,
      "Google Workspace tools are disabled. Enable them in Settings → Google Workspace.",
    );
    assert.equal(calls.length, 0);
    await assert.rejects(tool.execute({ fileId: "x", render: true }, ctx()), {
      message:
        "Google Workspace tools are disabled. Enable them in Settings → Google Workspace.",
    });
    assert.equal(calls.length, 0);
  } finally {
    clearGoogleCredential();
  }
});
