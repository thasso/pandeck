/**
 * Client mode's Gmail archive (Task-1576): the remote `google_gmail_archive`
 * turns the edge's prepare answer, through the link's real decoder, into the
 * local `gmailArchive` card bound to the gateway's Google subject (AC10,
 * AC11, AC16); approving it applies on the gateway, through the real apply
 * decoder, with the archive's own uncertain text (AC12). No path reads the
 * local Google credential or fetches anything locally (AC14).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { ApprovalCard } from "@assistant/shared";
import { afterEach, beforeEach, describe, test, vi } from "vitest";

const localReads = vi.hoisted(() => ({ count: 0 }));

vi.mock("../../googleSettings.ts", async (importActual) => {
  const actual = await importActual<typeof import("../../googleSettings.ts")>();
  return {
    ...actual,
    getGoogleToolConfig: () => {
      localReads.count += 1;
      return actual.getGoogleToolConfig();
    },
    ensureGoogleAccessToken: (
      ...args: Parameters<typeof actual.ensureGoogleAccessToken>
    ) => {
      localReads.count += 1;
      return actual.ensureGoogleAccessToken(...args);
    },
  };
});

const { updateGoogleSettings } = await import("../../googleSettings.ts");
const { approvalStore } = await import("../../db/approvalStore.ts");
const { sessionStore } = await import("../../db/sessionStore.ts");
const {
  approvalForId,
  approvalsForSession,
  createApproval,
  resolveApproval,
  setApprovalBroadcastForTests,
  setAutoApprovalDrainForTests,
} = await import("../../pendingApprovals.ts");
const {
  RemoteToolRefusal,
  acceptRemoteTools,
  applyListing,
  installRemoteToolPort,
} = await import("../../remoteTools.ts");
const { decodeApplyAnswer, decodePrepareAnswer } =
  await import("../../gateway/clientMethods.ts");
const {
  GMAIL_ARCHIVE_DESCRIPTION,
  GMAIL_ARCHIVE_LABEL,
  gmailArchiveParamsSchema,
} = await import("../../gmailArchive.ts");
// The local executor registers on import; a gateway card must bypass it.
const { googleGmailArchiveTool } =
  await import("../google/googleGmailArchiveTools.ts");
const { remoteToolsFor } = await import("./remoteToolGroup.ts");
const { GATEWAY_CONTEXT } = await import("./remoteWriteRules.ts");
type RemoteApplyOutcome = Awaited<
  ReturnType<import("../../remoteTools.ts").RemoteToolPort["apply"]>
>;

const NAME = "google_gmail_archive";
const SUBJECT = "subject-a";
const UNEXPECTED_ANSWER =
  "The gateway answered something this server can't show as a proposal; nothing was prepared.";
const DISABLED =
  "Google Workspace tools are disabled. Enable them in Settings → Google Workspace. Nothing was written.";
const NOT_CLIENT_MODE =
  "This change was prepared on the credential gateway, which this server no longer uses. Nothing was written; ask for it again.";
const CANNOT_SEND =
  "This proposal can't be sent to the gateway. Nothing was written; ask for it again.";
const MAY_HAVE_ARCHIVED =
  "The gateway did not confirm the archive. Some of these emails may already be archived, and an archive already sent can still finish within about a minute. Wait a minute, then check the inbox; ask again only for what is still there. Don't approve the same archive again unchecked.";

const LISTING = [
  {
    name: NAME,
    description: "The edge's own one-call text.",
    inputSchema: { type: "object", properties: {} },
    effect: "write",
    actionKey: "google:write",
    twoPhase: true,
  },
];

const item = (n: number, thread = `thread-${n % 3}`) => ({
  messageId: `message-${n}`,
  threadId: thread,
  sender: `Sender ${n} <s${n}@example.com>`,
  subject: `Subject ${n}`,
  gmailUrl: `https://mail.google.com/mail/u/0/#all/${thread}`,
});
const items = (count: number) =>
  Array.from({ length: count }, (_, n) => item(n));

interface Prepared {
  name: string;
  args: unknown;
}
interface Sent {
  name: string;
  site: string;
  items: unknown[];
}
let prepared: Prepared[];
let sent: Sent[];
/** The edge's prepare answer as JSON, decoded by the link's decoder. */
let prepareJson: unknown;
/** The link's apply outcome; an `answer` holds the edge's JSON. */
let applyOutcome: (
  request: Sent,
) => { outcome: "answer"; json: unknown } | RemoteApplyOutcome;
let fetches: string[];
let sessionId: string;
let uninstall: () => void = () => {};

function install(): void {
  uninstall();
  uninstall = installRemoteToolPort({
    callFile: () => Promise.reject(new Error("unused")),
    uploads: {
      open: () => Promise.reject(new Error("unused")),
      put: () => Promise.reject(new Error("unused")),
      release: () => {},
    },
    call: () => Promise.reject(new Error("unused")),
    prepare: (name, args) => {
      prepared.push({ name, args: structuredClone(args) });
      // As the link does: an answer its decoder refuses is undecodable.
      try {
        return Promise.resolve(decodePrepareAnswer({ json: prepareJson }));
      } catch {
        return Promise.reject(new RemoteToolRefusal("undecodable"));
      }
    },
    apply: (name, site, applied) => {
      const request = { name, site, items: structuredClone(applied) };
      sent.push(request);
      const outcome = applyOutcome(request);
      if (!("json" in outcome)) return Promise.resolve(outcome);
      try {
        return Promise.resolve({
          outcome: "answer",
          answer: decodeApplyAnswer({ json: outcome.json }),
        });
      } catch {
        return Promise.resolve({ outcome: "undecodable" });
      }
    },
  });
}

/** The edge's success: every id, each `possible`. */
const archived = (request: Sent) => ({
  outcome: "answer" as const,
  json: {
    ok: true,
    effects: "possible",
    results: request.items.map((entry) => ({
      messageId: (entry as { messageId: string }).messageId,
      effects: "possible",
    })),
  },
});

beforeEach(() => {
  prepared = [];
  sent = [];
  fetches = [];
  localReads.count = 0;
  sessionId = `remote-gmail-${randomUUID()}`;
  sessionStore.upsert({
    id: sessionId,
    harness: "pi",
    agentType: "assistant",
    title: sessionId,
  });
  vi.stubGlobal("fetch", (input: unknown) => {
    fetches.push(String(input));
    return Promise.reject(new Error("no local fetch in client mode"));
  });
  setApprovalBroadcastForTests(() => {});
  setAutoApprovalDrainForTests(async () => {});
  prepareJson = { ok: true, site: SUBJECT, items: [item(1)], warnings: [] };
  applyOutcome = archived;
  install();
  updateGoogleSettings({ enabled: true });
  applyListing(acceptRemoteTools(LISTING));
  // Only the counted reads below: the setup's own are not the client's.
  localReads.count = 0;
});

afterEach(() => {
  uninstall();
  uninstall = () => {};
  vi.unstubAllGlobals();
  updateGoogleSettings({ enabled: false });
  setApprovalBroadcastForTests(null);
  setAutoApprovalDrainForTests(null);
  // AC14: no outcome reads the local Google credential or fetches.
  assert.equal(localReads.count, 0, "local Google reads");
  assert.deepEqual(fetches, [], "local fetches");
});

const ctx = () =>
  ({
    session: { sessionId, harness: "pi", agentType: "assistant" },
    toolCallId: "call-9",
    signal: new AbortController().signal,
  }) as const;

const remote = () =>
  remoteToolsFor("google").find((tool) => tool.name === NAME)!;

const refusedPrepare = async (
  args: Record<string, unknown>,
  message: string,
) => {
  await assert.rejects(remote().execute(args, ctx()), (err: unknown) => {
    assert.equal((err as Error).message, message);
    return true;
  });
  assert.deepEqual(approvalsForSession(sessionId), []);
};

describe("prepare: the edge's proposal becomes the local card (AC10, AC11, AC16)", () => {
  test("the remote tool is the local definition", () => {
    const tool = remote();
    assert.equal(tool.label, GMAIL_ARCHIVE_LABEL);
    assert.equal(tool.label, googleGmailArchiveTool.label);
    assert.equal(tool.description, GMAIL_ARCHIVE_DESCRIPTION);
    assert.equal(tool.description, googleGmailArchiveTool.description);
    assert.deepEqual(tool.parameters, gmailArchiveParamsSchema);
    assert.deepEqual(tool.parameters, googleGmailArchiveTool.parameters);
  });

  test.each([1, 11, 200])(
    "%i item(s) become one card with the local texts and the subject bound",
    async (count) => {
      prepareJson = {
        ok: true,
        site: SUBJECT,
        items: items(count),
        warnings: [],
      };
      const args = {
        threadIds: [" thread-0 ", "thread-1", "thread-0", "thread-2"],
      };
      const result = await remote().execute(args, ctx());
      assert.deepEqual(prepared, [{ name: NAME, args }]);
      const [card] = approvalsForSession(sessionId);
      assert.ok(card);
      const emails = count === 1 ? "1 email" : `${count} emails`;
      assert.equal(card.kind, "gmailArchive");
      assert.equal(card.title, `Archive ${emails}`);
      assert.equal(card.summary, `${emails} in 3 threads`);
      assert.equal(card.sourceToolCallId, "call-9");
      assert.deepEqual(card.body, {
        kind: "gmailArchive",
        items: items(count),
      });
      assert.deepEqual(approvalStore.get(card.id)?.context, {
        googleSubject: SUBJECT,
        ...GATEWAY_CONTEXT,
      });
      assert.equal(result.terminate, true);
      assert.deepEqual(result.content, [
        {
          type: "text",
          text: `Prepared one Gmail approval for ${emails}. Nothing has been archived yet. Do not claim the archive happened until the approved result appears. When you ask the user to decide, link the card: [Archive ${emails}](pa://approval/${card.id}).`,
        },
      ]);
    },
  );

  test("a subject of 253 binds; 254, 255, a space or an empty one is refused", async () => {
    prepareJson = {
      ok: true,
      site: "s".repeat(253),
      items: [item(1)],
      warnings: [],
    };
    await remote().execute({ threadIds: ["thread-1"] }, ctx());
    const [card] = approvalsForSession(sessionId);
    assert.equal(
      approvalStore.get(card!.id)?.context?.googleSubject,
      "s".repeat(253),
    );
    for (const site of ["s".repeat(254), "s".repeat(255), "evil host", ""]) {
      sessionId = `remote-gmail-${randomUUID()}`;
      prepareJson = { ok: true, site, items: [item(1)], warnings: [] };
      await refusedPrepare({ threadIds: ["thread-1"] }, UNEXPECTED_ANSWER);
    }
  });

  test("items the closed check refuses, warnings or a Jira proposal never become a card", async () => {
    const jiraItem = {
      clientId: "item-1",
      issueKey: "OPS-1",
      operation: "comment",
      issueUrl: "https://acme.atlassian.net/browse/OPS-1",
      commentBody: "Done",
      fieldChanges: [],
    };
    const answers = [
      { ok: true, site: SUBJECT, items: [jiraItem], warnings: [] },
      { ok: true, site: SUBJECT, items: [item(1)], warnings: ["careful"] },
      { ok: true, site: SUBJECT, items: [], warnings: [] },
      { ok: true, site: SUBJECT, items: items(201), warnings: [] },
      {
        ok: true,
        site: SUBJECT,
        items: [{ ...item(1), extra: 1 }],
        warnings: [],
      },
      {
        ok: true,
        site: SUBJECT,
        items: [{ ...item(1), gmailUrl: "https://evil.example/" }],
        warnings: [],
      },
      { ok: true, site: SUBJECT, items: [item(1), item(1)], warnings: [] },
    ];
    for (const answer of answers) {
      prepareJson = answer;
      await refusedPrepare({ threadIds: ["thread-1"] }, UNEXPECTED_ANSWER);
    }
  });

  test("the edge's refusal shows its text with nothing written", async () => {
    prepareJson = {
      ok: false,
      code: "tool_error",
      message:
        "Google did not grant Gmail archive permission; connect Google again on the gateway's page and allow it.",
    };
    await refusedPrepare(
      { threadIds: ["thread-1"] },
      "Google did not grant Gmail archive permission; connect Google again on the gateway's page and allow it. Nothing was written.",
    );
    prepareJson = {
      ok: false,
      code: "tool_error",
      message:
        "The gateway's Google account id cannot be bound to a proposal; nothing was written.",
    };
    await refusedPrepare(
      { threadIds: ["thread-1"] },
      "The gateway's Google account id cannot be bound to a proposal; nothing was written.",
    );
  });

  test("with Google turned off the call is refused unprepared", async () => {
    updateGoogleSettings({ enabled: false });
    await refusedPrepare({ threadIds: ["thread-1"] }, DISABLED);
    assert.deepEqual(prepared, []);
  });
});

function gmailCard(
  cardItems: object[] = [item(1)],
  context: Record<string, unknown> = { googleSubject: SUBJECT },
): ApprovalCard {
  return createApproval({
    sessionId,
    kind: "gmailArchive",
    title: "Archive 1 email",
    body: { kind: "gmailArchive", items: cardItems as never },
    context: { ...context, ...GATEWAY_CONTEXT },
  });
}

const approve = (card: ApprovalCard) => resolveApproval(card.id, "approved");

async function failedWith(card: ApprovalCard): Promise<string> {
  const { card: decided } = await approve(card);
  assert.equal(decided.status, "failed");
  return decided.error!;
}

describe("apply: an approved card archives on the gateway (AC12)", () => {
  test.each([1, 200])(
    "%i item(s) archive with the local summary",
    async (count) => {
      const card = gmailCard(items(count));
      const { card: decided } = await approve(card);
      assert.deepEqual(sent, [
        { name: NAME, site: SUBJECT, items: items(count) },
      ]);
      assert.equal(decided.status, "executed");
      assert.equal(
        decided.resultSummary,
        count === 1 ? "Archived 1 email" : `Archived ${count} emails`,
      );
      assert.equal(decided.resultUrl, undefined);
      assert.deepEqual(
        (approvalForId(card.id)!.body as { items: object[] }).items,
        items(count),
      );
    },
  );

  test("the edge's certified refusal says nothing was written", async () => {
    applyOutcome = () => ({
      outcome: "answer",
      json: {
        ok: false,
        code: "tool_error",
        message:
          "The gateway's Google account changed since this proposal was prepared; nothing was written. Ask for a new proposal.",
        effects: "none",
      },
    });
    assert.equal(
      await failedWith(gmailCard()),
      "The gateway's Google account changed since this proposal was prepared; nothing was written. Ask for a new proposal.",
    );
    applyOutcome = () => ({
      outcome: "answer",
      json: {
        ok: false,
        code: "tool_error",
        message: "Not applied: the request ended before this change started.",
        effects: "none",
      },
    });
    assert.equal(
      await failedWith(gmailCard()),
      "Not applied: the request ended before this change started. Nothing was written.",
    );
  });

  test("every uncertain outcome says the emails may already be archived", async () => {
    const outcomes: Array<[string, typeof applyOutcome]> = [
      [
        "edge possible",
        () => ({
          outcome: "answer",
          json: {
            ok: false,
            code: "tool_error",
            message:
              "Gmail did not confirm the archive; some of these emails may already be archived. Check the inbox before asking again.",
            effects: "possible",
            itemEffects: ["possible"],
          },
        }),
      ],
      [
        "edge timeout",
        () => ({
          outcome: "answer",
          json: {
            ok: false,
            code: "timeout",
            message: "The tool timed out.",
            effects: "possible",
          },
        }),
      ],
      ["link timeout", () => ({ outcome: "timeout" })],
      ["lost", () => ({ outcome: "lost" })],
      ["undecodable", () => ({ outcome: "undecodable" })],
      [
        "another id",
        () => ({
          outcome: "answer",
          json: {
            ok: true,
            effects: "possible",
            results: [{ messageId: "message-9", effects: "possible" }],
          },
        }),
      ],
      [
        "an extra key",
        () => ({
          outcome: "answer",
          json: {
            ok: true,
            effects: "possible",
            results: [
              { messageId: "message-1", effects: "possible", url: "x" },
            ],
          },
        }),
      ],
      [
        "a missing record",
        () => ({
          outcome: "answer",
          json: { ok: true, effects: "possible", results: [] },
        }),
      ],
    ];
    for (const [label, outcome] of outcomes) {
      applyOutcome = outcome;
      assert.equal(await failedWith(gmailCard()), MAY_HAVE_ARCHIVED, label);
    }
  });

  test("a card without a bindable subject is never sent", async () => {
    for (const context of [
      {},
      { googleSubject: "s".repeat(254) },
      { googleSubject: "evil host" },
      { googleSubject: 7 },
    ]) {
      assert.equal(
        await failedWith(gmailCard([item(1)], context)),
        CANNOT_SEND,
      );
    }
    assert.equal(
      await failedWith(gmailCard([{ ...item(1), extra: 1 }])),
      CANNOT_SEND,
    );
    assert.deepEqual(sent, []);
  });

  test("out of client mode a gateway card is refused, never archived locally", async () => {
    const card = gmailCard();
    uninstall();
    assert.equal(await failedWith(card), NOT_CLIENT_MODE);
    assert.deepEqual(sent, []);
  });
});
