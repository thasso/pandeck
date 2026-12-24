/**
 * The edge's tool host (`host.ts`, Task-1397): schema refusals before any
 * run, settlement on schedule whatever a tool ignores, fixed failure texts,
 * and credential outcomes turned into fixed tool errors. Every value is fake.
 */
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { TOOL_CARD_PAYLOAD_MAX_BYTES } from "../mcp/tool.ts";
import { encodeAtlassianCredential } from "./atlassian.ts";
import {
  CardResult,
  ToolError,
  type AtlassianToolDescriptor,
  type SlackToolDescriptor,
} from "./descriptor.ts";
import type { CredentialOutcome } from "./toolCredential.ts";
import {
  createToolHost,
  effectiveDeadlineMs,
  longestDeadlineMs,
  mcpDeadlineMs,
  type ToolCaller,
} from "./host.ts";
import { fixtureFileTool } from "./fileFixtureTool.ts";
import { EDGE_TOOLS } from "./tools.ts";
import { GOOGLE_EDGE_READS } from "./googleReads.ts";

const SENTINEL = "SENTINEL-do-not-echo";
const FAKE = { site: "acme.atlassian.net", email: "a@x.test", token: "fake-1" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function tool(
  execute: AtlassianToolDescriptor["execute"],
  extra: Partial<AtlassianToolDescriptor> = {},
): AtlassianToolDescriptor {
  return {
    name: "probe",
    description: "A test tool.",
    inputSchema: {
      type: "object",
      properties: {
        issue: { type: "string", pattern: "^[A-Z]+-\\d+$", maxLength: 20 },
        count: { type: "integer", minimum: 1, maximum: 5, default: 2 },
        flag: { type: "boolean" },
      },
      required: ["issue"],
      additionalProperties: false,
    },
    effect: "read",
    actionKey: "probe:read",
    integration: "atlassian",
    execute,
    ...extra,
  };
}

function caller(
  outcome: () => Promise<CredentialOutcome> = () =>
    Promise.resolve({ ok: true, credential: encodeAtlassianCredential(FAKE) }),
  signal?: AbortSignal,
): ToolCaller {
  return {
    clientId: "client-1",
    exposed: () => true,
    credential: () => outcome(),
    ...(signal ? { signal } : {}),
  };
}

test("the registry lists Jira's, Confluence's, Slack's, GitHub's and Google's read tools with their schemas, effect and action key", () => {
  const host = createToolHost(EDGE_TOOLS, { log: () => {} });
  assert.deepEqual(
    host.list(() => true).map((t) => [t.name, t.effect, t.actionKey]),
    [
      ["jira_get_issue", "read", "jira:read"],
      ["jira_search_issues", "read", "jira:read"],
      ["jira_lookup", "read", "jira:read"],
      ["jira_download_attachment", "read", "jira:read"],
      ["confluence_search", "read", "confluence:read"],
      ["confluence_get_page", "read", "confluence:read"],
      ["confluence_lookup", "read", "confluence:read"],
      ["confluence_download_attachment", "read", "confluence:read"],
      ["slack_search", "read", "slack:read"],
      ["slack_conversation_read", "read", "slack:read"],
      ["slack_thread_read", "read", "slack:read"],
      ["slack_unread", "read", "slack:read"],
      // Task-1614: a file tool on the client link only.
      ["slack_file_read", "read", "slack:read"],
      ["github_list_repositories", "read", "github:read"],
      ["github_search_repositories", "read", "github:read"],
      ["github_search_code", "read", "github:read"],
      ["github_get_content", "read", "github:read"],
      ["github_search_issues", "read", "github:read"],
      ["github_get_issue", "read", "github:read"],
      ["github_get_pull_request", "read", "github:read"],
      ["github_org_activity", "read", "github:read"],
      ["github_list_actions_runs", "read", "github:read"],
      ["github_get_actions_run", "read", "github:read"],
      ["github_get_actions_job_log", "read", "github:read"],
      // Task-1551 B1: on the client link too; the /mcp-only ref checks not.
      ["github_list_notifications", "read", "github:read"],
      ["github_download_file", "read", "github:read"],
      ["google_calendar_list_events", "read", "google:calendar_list_events"],
      ["google_drive_search_files", "read", "google:drive_search_files"],
      ["google_drive_get_file", "read", "google:drive_get_file"],
      ["google_gmail_read", "read", "google:gmail_read"],
      ["google_meet_list_records", "read", "google:meet_list_records"],
      ["google_drive_preview", "read", "google:drive_preview"],
      ["google_gmail_thread_preview", "read", "google:gmail_thread_preview"],
      ["google_drive_download", "read", "google:drive_download"],
      ["jira_mutate_issue", "write", "jira:write"],
      ["confluence_mutate_page", "write", "confluence:write"],
      ["google_gmail_archive", "write", "google:write"],
      ["google_drive_upload", "write", "google:write"],
    ],
  );
  const [listed] = host.list(() => true);
  assert.deepEqual(listed!.inputSchema.required, ["issue"]);
  assert.equal(listed!.inputSchema.additionalProperties, false);
});

test("arguments failing the schema are refused before the tool runs", async () => {
  const execute = vi.fn(async () => ({}));
  const host = createToolHost([tool(execute)], { log: () => {} });
  const cases: [unknown, RegExp][] = [
    [{ issue: "OPS-1", [SENTINEL]: 1 }, /unknown property/],
    [{ issue: 7 }, /issue must be a string/],
    [{}, /issue is required/],
    [{ issue: "../x" }, /issue does not have the expected form/],
    [{ issue: "OPS-1", count: 9 }, /count is out of range/],
    [{ issue: "OPS-1", flag: "yes" }, /flag must be a boolean/],
    [[1], /an object is required/],
  ];
  for (const [args, message] of cases) {
    const answer = await host.call("probe", args, caller());
    assert.equal(answer.ok, false);
    assert.ok(!answer.ok && answer.code === "invalid_params");
    assert.match(answer.message, message);
    assert.doesNotMatch(answer.message, new RegExp(SENTINEL));
  }
  assert.equal(execute.mock.calls.length, 0);
  const unknown = await host.call(SENTINEL, {}, caller());
  assert.deepEqual(unknown, {
    ok: false,
    code: "unknown_tool",
    message: "No such tool.",
  });
});

test("defaults fill in and the result comes back as JSON", async () => {
  const host = createToolHost([tool(async (params) => ({ got: params }))], {
    log: () => {},
  });
  assert.deepEqual(await host.call("probe", { issue: "OPS-1" }, caller()), {
    ok: true,
    text: JSON.stringify({ got: { issue: "OPS-1", count: 2 } }),
  });
});

test("the opt-in card result obeys a separate UTF-8 byte limit and never reaches /mcp", async () => {
  let payload = "界".repeat(87_381) + "x";
  const flags: (true | undefined)[] = [];
  const host = createToolHost(
    [
      tool(
        async (_params, ctx) => {
          flags.push(ctx.cardPayload);
          return new CardResult({ cardShown: true }, payload);
        },
        { maxResultChars: 20 },
      ),
    ],
    { log: () => {} },
  );
  const args = { issue: "OPS-1" };
  const plain = { ok: true, text: '{"cardShown":true}' };
  const withCard = { ...caller(), cardPayload: true as const };
  assert.equal(Buffer.byteLength(payload), 262_144);
  assert.equal(Buffer.byteLength(payload), TOOL_CARD_PAYLOAD_MAX_BYTES);
  assert.deepEqual(await host.callForClient("probe", args, withCard), {
    ...plain,
    cardPayload: payload,
  });
  payload += "y";
  assert.equal(Buffer.byteLength(payload), 262_145);
  assert.deepEqual(await host.callForClient("probe", args, withCard), {
    ok: false,
    code: "result_too_large",
    message: "The tool's result is too large.",
  });
  assert.deepEqual(await host.callForClient("probe", args, caller()), plain);
  assert.deepEqual(await host.mcpCall("probe", args, withCard), plain);
  assert.deepEqual(flags, [true, true, undefined, undefined]);
});

test("a card's journal follows its outcome line only when the card is published", async () => {
  const lines: string[] = [];
  let payload = "card";
  let gate: Promise<void> = Promise.resolve();
  const host = createToolHost(
    [
      tool(async () => {
        await gate;
        return new CardResult({ cardShown: true }, payload, "journal 1");
      }),
    ],
    { log: (line) => lines.push(line) },
  );
  const args = { issue: "OPS-1" };
  const withCard = { ...caller(), cardPayload: true as const };
  const ok = /^tool probe client client-1 ok \d+ms$/;
  assert.deepEqual(await host.callForClient("probe", args, withCard), {
    ok: true,
    text: '{"cardShown":true}',
    cardPayload: "card",
  });
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, ok);
  assert.equal(lines[1], "journal 1");
  // No card answered: a plain route, /mcp, an oversized card, a cancel.
  lines.length = 0;
  assert.ok((await host.callForClient("probe", args, caller())).ok);
  assert.ok((await host.mcpCall("probe", args, withCard)).ok);
  payload = "x".repeat(TOOL_CARD_PAYLOAD_MAX_BYTES + 1);
  const big = await host.callForClient("probe", args, withCard);
  assert.ok(!big.ok && big.code === "result_too_large");
  payload = "card";
  let release!: () => void;
  gate = new Promise((resolve) => {
    release = resolve;
  });
  const controller = new AbortController();
  const pending = host.callForClient("probe", args, {
    ...caller(undefined, controller.signal),
    cardPayload: true as const,
  });
  controller.abort();
  const cancelled = await pending;
  release();
  assert.ok(!cancelled.ok && cancelled.code === "cancelled");
  assert.equal(lines.length, 4);
  assert.ok(!lines.includes("journal 1"));
});

test("a foreign error is a fixed failure; its text reaches neither the answer nor the log", async () => {
  const lines: string[] = [];
  const host = createToolHost(
    [
      tool(async () => {
        throw new Error(SENTINEL);
      }),
    ],
    { log: (line) => lines.push(line) },
  );
  const answer = await host.call("probe", { issue: "OPS-1" }, caller());
  assert.deepEqual(answer, {
    ok: false,
    code: "failed",
    message: "probe failed.",
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^tool probe client client-1 failed \d+ms$/);
  assert.doesNotMatch(lines.join("\n"), new RegExp(SENTINEL));
});

test("a ToolError passes its text; an oversized result is refused", async () => {
  const host = createToolHost(
    [
      tool(async () => {
        throw new ToolError("Fixed edge text.");
      }),
      tool(async () => "x".repeat(50), { name: "big", maxResultChars: 10 }),
    ],
    { log: () => {} },
  );
  assert.deepEqual(await host.call("probe", { issue: "OPS-1" }, caller()), {
    ok: false,
    code: "tool_error",
    message: "Fixed edge text.",
  });
  const big = await host.call("big", { issue: "OPS-1" }, caller());
  assert.ok(!big.ok && big.code === "result_too_large");
});

test("the deadline answers timeout and aborts the tool's signal", async () => {
  let seen: AbortSignal | undefined;
  const host = createToolHost(
    [
      tool(
        (_params, ctx) =>
          new Promise((_resolve, reject) => {
            seen = ctx.signal;
            ctx.signal.addEventListener("abort", () => reject(new Error("x")));
          }),
      ),
    ],
    { deadlineMs: 30, log: () => {} },
  );
  const answer = await host.call("probe", { issue: "OPS-1" }, caller());
  assert.deepEqual(answer, {
    ok: false,
    code: "timeout",
    message: "The tool timed out.",
  });
  assert.equal(seen?.aborted, true);
});

test("a tool that ignores its signal and never settles still times out on schedule", async () => {
  const host = createToolHost([tool(() => new Promise(() => {}))], {
    deadlineMs: 40,
    log: () => {},
  });
  const started = Date.now();
  const answer = await host.call("probe", { issue: "OPS-1" }, caller());
  assert.ok(!answer.ok && answer.code === "timeout");
  assert.ok(Date.now() - started < 1_000, "settled near the deadline");
});

test("a caller abort answers cancelled", async () => {
  const controller = new AbortController();
  const host = createToolHost([tool(() => new Promise(() => {}))], {
    log: () => {},
  });
  const pending = host.call(
    "probe",
    { issue: "OPS-1" },
    caller(undefined, controller.signal),
  );
  setTimeout(() => controller.abort(), 10);
  assert.deepEqual(await pending, {
    ok: false,
    code: "cancelled",
    message: "The call was cancelled.",
  });
});

test("a credential read that never settles times out, or is cancelled", async () => {
  const never = () => new Promise<CredentialOutcome>(() => {});
  const run = vi.fn(async () => ({}));
  const host = createToolHost(
    [
      tool(async (_params, ctx) => {
        await ctx.credential();
        return run();
      }),
    ],
    { deadlineMs: 40, log: () => {} },
  );
  const timedOut = await host.call("probe", { issue: "OPS-1" }, caller(never));
  assert.ok(!timedOut.ok && timedOut.code === "timeout");
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 5);
  const cancelled = await host.call(
    "probe",
    { issue: "OPS-1" },
    caller(never, controller.signal),
  );
  assert.ok(!cancelled.ok && cancelled.code === "cancelled");
  assert.equal(run.mock.calls.length, 0);
});

test("a credential resolved after the abort is dropped before the tool's next step", async () => {
  const fetch = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  let release!: (outcome: CredentialOutcome) => void;
  let fail!: (err: Error) => void;
  const late = () =>
    new Promise<CredentialOutcome>((resolve) => {
      release = resolve;
    });
  const lateRejection = () =>
    new Promise<CredentialOutcome>((_resolve, reject) => {
      fail = reject;
    });
  const host = createToolHost(EDGE_TOOLS, { deadlineMs: 30, log: () => {} });
  try {
    const answer = await host.call(
      "jira_get_issue",
      { issue: "OPS-73" },
      caller(late),
    );
    assert.ok(!answer.ok && answer.code === "timeout");
    release({ ok: true, credential: encodeAtlassianCredential(FAKE) });
    const second = await host.call(
      "jira_get_issue",
      { issue: "OPS-73" },
      caller(lateRejection),
    );
    assert.ok(!second.ok && second.code === "timeout");
    fail(new Error(SENTINEL));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(fetch.mock.calls.length, 0, "no Jira request after the abort");
    assert.deepEqual(rejections, []);
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

test("credential outcomes become fixed tool errors; an undecodable credential is never echoed", async () => {
  const lines: string[] = [];
  const host = createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) });
  const cases: [CredentialOutcome, string][] = [
    [
      { ok: false, absent: true },
      "Jira is not connected for this user; connect it in Pandeck's Settings.",
    ],
    [
      { ok: false, rejected: true },
      "Atlassian rejected the refresh; use Sign in with Atlassian on the gateway's page.",
    ],
    [{ ok: false, locked: true }, "The vault is locked."],
    [{ ok: false, unavailable: true }, "The vault did not answer; try again."],
    [
      { ok: true, credential: `{"site":"${SENTINEL}.evil.com"}` },
      "The stored Jira credential is invalid; reconnect Jira in Pandeck's Settings.",
    ],
  ];
  for (const [outcome, message] of cases)
    assert.deepEqual(
      await host.call(
        "jira_get_issue",
        { issue: "OPS-73" },
        caller(() => Promise.resolve(outcome)),
      ),
      { ok: false, code: "tool_error", message },
    );
  assert.doesNotMatch(lines.join("\n"), new RegExp(SENTINEL));
});

const SLACK_VIEW = {
  kind: "slack-oauth",
  teamId: "THOST01",
  workspaceHost: "acme.slack.com",
  userId: "UHOST01",
  scope: "search:read",
  accessToken: "fake-access",
  expiresAt: 4_102_444_800_000,
};

/** A Slack probe: answers the team of the view it was handed. */
function slackTool(): SlackToolDescriptor {
  return {
    name: "slack_probe",
    description: "A test tool.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    effect: "read",
    actionKey: "probe:read",
    integration: "slack",
    execute: async (_params, ctx) => ({
      teamId: (await ctx.credential()).teamId,
    }),
  };
}

test("a Slack tool asks the vault for Slack and gets the decoded view", async () => {
  const asked: string[] = [];
  const atlassian = tool(async (_params, ctx) => ctx.credential());
  const host = createToolHost([slackTool(), atlassian], {
    log: () => {},
  });
  const answer = await host.call(
    "slack_probe",
    {},
    {
      clientId: "client-1",
      exposed: () => true,
      credential: (integration) => {
        asked.push(integration);
        return Promise.resolve({
          ok: true,
          credential: JSON.stringify(SLACK_VIEW),
        });
      },
    },
  );
  assert.deepEqual(answer, { ok: true, text: '{"teamId":"THOST01"}' });
  await host.call(
    "probe",
    { issue: "OPS-1" },
    {
      clientId: "client-1",
      exposed: () => true,
      credential: (integration) => {
        asked.push(integration);
        return Promise.resolve({ ok: false, absent: true });
      },
    },
  );
  assert.deepEqual(asked, ["slack", "atlassian"]);
});

test("Slack credential outcomes become Slack's fixed texts; a view of the other kind is invalid", async () => {
  const fetch = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  const lines: string[] = [];
  const host = createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) });
  const invalid =
    "The stored Slack credential is invalid; reconnect Slack on the gateway's page.";
  const cases: [CredentialOutcome, string][] = [
    [
      { ok: false, absent: true },
      "Slack is not connected for this user; connect it on the gateway's page.",
    ],
    [
      { ok: false, rejected: true },
      "Slack rejected the credential; reconnect Slack on the gateway's page.",
    ],
    [{ ok: false, locked: true }, "The vault is locked."],
    [{ ok: false, unavailable: true }, "The vault did not answer; try again."],
    [
      { ok: true, credential: `{"kind":"slack-oauth","teamId":"${SENTINEL}"}` },
      invalid,
    ],
    // An Atlassian credential handed to a Slack tool.
    [{ ok: true, credential: encodeAtlassianCredential(FAKE) }, invalid],
  ];
  for (const [outcome, message] of cases)
    assert.deepEqual(
      await host.call(
        "slack_search",
        { query: "x" },
        caller(() => Promise.resolve(outcome)),
      ),
      { ok: false, code: "tool_error", message },
    );
  // A Slack view handed to a Jira tool.
  assert.deepEqual(
    await host.call(
      "jira_get_issue",
      { issue: "OPS-73" },
      caller(() =>
        Promise.resolve({ ok: true, credential: JSON.stringify(SLACK_VIEW) }),
      ),
    ),
    {
      ok: false,
      code: "tool_error",
      message:
        "The stored Jira credential is invalid; reconnect Jira in Pandeck's Settings.",
    },
  );
  assert.equal(fetch.mock.calls.length, 0, "no upstream request");
  assert.doesNotMatch(lines.join("\n"), new RegExp(SENTINEL));
});

test("each failure code answers a write tool's write-uncertain text; a read tool's texts are unchanged", async () => {
  const write = { effect: "write" as const, actionKey: "probe:write" };
  const cases = (effect: Partial<AtlassianToolDescriptor>) => [
    tool(() => new Promise(() => {}), { ...effect, name: "slow" }),
    tool(
      async () => {
        throw new Error(SENTINEL);
      },
      { ...effect, name: "broken" },
    ),
    tool(async () => "x".repeat(50), {
      ...effect,
      name: "big",
      maxResultChars: 10,
    }),
    tool(
      async () => {
        throw new ToolError("Fixed edge text.");
      },
      { ...effect, name: "refused" },
    ),
  ];
  const run = async (effect: Partial<AtlassianToolDescriptor>) => {
    const host = createToolHost(cases(effect), {
      deadlineMs: 30,
      log: () => {},
    });
    const controller = new AbortController();
    const cancelled = host.call(
      "slow",
      { issue: "OPS-1" },
      caller(undefined, controller.signal),
    );
    setTimeout(() => controller.abort(), 5);
    return [
      await host.call("slow", { issue: "OPS-1" }, caller()),
      await cancelled,
      await host.call("broken", { issue: "OPS-1" }, caller()),
      await host.call("big", { issue: "OPS-1" }, caller()),
      await host.call("refused", { issue: "OPS-1" }, caller()),
    ];
  };
  assert.deepEqual(await run(write), [
    {
      ok: false,
      code: "timeout",
      message:
        "The tool timed out; some changes may have been applied, so check before retrying.",
    },
    {
      ok: false,
      code: "cancelled",
      message:
        "The call was cancelled; some changes may have been applied, so check before retrying.",
    },
    {
      ok: false,
      code: "failed",
      message:
        "broken failed; some changes may have been applied, so check before retrying.",
    },
    {
      ok: false,
      code: "result_too_large",
      message:
        "The tool's result is too large; the changes may have been applied, so check before retrying.",
    },
    { ok: false, code: "tool_error", message: "Fixed edge text." },
  ]);
  assert.deepEqual(await run({}), [
    { ok: false, code: "timeout", message: "The tool timed out." },
    { ok: false, code: "cancelled", message: "The call was cancelled." },
    { ok: false, code: "failed", message: "broken failed." },
    {
      ok: false,
      code: "result_too_large",
      message: "The tool's result is too large.",
    },
    { ok: false, code: "tool_error", message: "Fixed edge text." },
  ]);
});

test("a tool's own deadline wins over the host's, and ctx.deadlineAt is when it fires", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  try {
    const seen: Array<{ at: number; deadlineAt: number }> = [];
    const slow = (name: string, deadlineMs?: number) =>
      tool(
        (_params, ctx) => {
          seen.push({ at: Date.now(), deadlineAt: ctx.deadlineAt });
          return new Promise(() => {});
        },
        { name, ...(deadlineMs !== undefined ? { deadlineMs } : {}) },
      );
    const host = createToolHost([slow("own", 500), slow("hosts")], {
      deadlineMs: 200,
      log: () => {},
    });
    const own = host.call("own", { issue: "OPS-1" }, caller());
    const hosts = host.call("hosts", { issue: "OPS-1" }, caller());
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(seen, [
      { at: 1_000_000, deadlineAt: 1_000_500 },
      { at: 1_000_000, deadlineAt: 1_000_200 },
    ]);
    let ownSettled = false;
    void own.then(() => (ownSettled = true));
    await vi.advanceTimersByTimeAsync(200);
    assert.ok(!(await hosts).ok);
    assert.equal(ownSettled, false);
    await vi.advanceTimersByTimeAsync(300);
    const answer = await own;
    assert.ok(!answer.ok && answer.code === "timeout");
  } finally {
    vi.useRealTimers();
  }
});

test("the effective and longest deadlines", () => {
  assert.equal(effectiveDeadlineMs({}), 30_000);
  assert.equal(effectiveDeadlineMs({}, 1_000), 1_000);
  assert.equal(effectiveDeadlineMs({ deadlineMs: 45_000 }, 1_000), 45_000);
  assert.equal(longestDeadlineMs([]), 30_000);
  assert.equal(longestDeadlineMs([{}, {}], 1_000), 1_000);
  assert.equal(
    longestDeadlineMs(
      [{}, { deadlineMs: 45_000 }, { deadlineMs: 2_000 }],
      1_000,
    ),
    45_000,
  );
  // The file download's 150 s (Task-1441 P7a), on `/mcp` too (P7b).
  assert.equal(longestDeadlineMs(EDGE_TOOLS), 150_000);
  assert.equal(longestDeadlineMs(EDGE_TOOLS, 60_000), 150_000);
  assert.equal(mcpDeadlineMs(EDGE_TOOLS), 150_000);
});

test("the two enriched Google reads extend /mcp's bound; other Google reads stay at 30 s", () => {
  const deadlines = GOOGLE_EDGE_READS.map((tool) => [
    tool.name,
    effectiveDeadlineMs(tool),
  ]);
  assert.deepEqual(deadlines, [
    ["google_calendar_list_events", 120_000],
    ["google_drive_search_files", 30_000],
    ["google_drive_get_file", 30_000],
    ["google_gmail_read", 30_000],
    ["google_meet_list_records", 120_000],
  ]);
  assert.equal(mcpDeadlineMs(GOOGLE_EDGE_READS), 120_000);
  // createEdgeTools passes this effective maximum to MCP; mcp.ts adds its
  // existing 5 s lifecycle margin, without a wall-clock wait in this test.
  assert.equal(mcpDeadlineMs(GOOGLE_EDGE_READS) + 5_000, 125_000);
});

test("the /mcp bound counts only the tools /mcp lists: a file tool without file.mcp is left out (P7b N2a)", () => {
  // The upload consumers raise the bound on their own (Task-1470 AC12),
  // Drive's upload among them (Task-1713 M3).
  const uploads = EDGE_TOOLS.filter((tool) => tool.uploadRefs);
  assert.deepEqual(
    uploads.map((tool) => tool.name),
    ["jira_mutate_issue", "confluence_mutate_page", "google_drive_upload"],
  );
  assert.equal(mcpDeadlineMs(uploads), 145_000);
  const writes = EDGE_TOOLS.filter((tool) => !tool.file && !tool.uploadRefs);
  const download = EDGE_TOOLS.filter((tool) => tool.file);
  // The Jira, Confluence, GitHub and Drive downloads, all 150 s (Task-1704,
  // Task-1566, Task-1576), and the Slack file read, 150 s without file.mcp
  // (Task-1614).
  assert.deepEqual(
    download.map((tool) => tool.name),
    [
      "jira_download_attachment",
      "confluence_download_attachment",
      "slack_file_read",
      "github_download_file",
      "google_drive_download",
    ],
  );
  const slackFile = download.filter((tool) => tool.name === "slack_file_read");
  assert.equal(slackFile[0]?.deadlineMs, 150_000);
  assert.equal(slackFile[0]?.file?.mcp, undefined);
  assert.equal(mcpDeadlineMs([...writes, ...slackFile]), 120_000);
  const hidden = fixtureFileTool({ deadlineMs: 200_000 });
  assert.equal(longestDeadlineMs([...writes, hidden]), 200_000);
  // The visible Google enrichment reads make this 120 s; the hidden file
  // tool still does not affect the /mcp deadline.
  assert.equal(mcpDeadlineMs([...writes, hidden]), 120_000);
  assert.equal(mcpDeadlineMs([...writes, ...download, hidden]), 150_000);
});
