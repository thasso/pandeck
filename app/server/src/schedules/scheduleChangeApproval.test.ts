/**
 * The `scheduleChange` approval card's grant and wire boundary
 * (`docs/schedules.md`, "Who may change what"): the `schedule` session grant
 * answers a card only when every row on it is a grant row, so a card-always
 * row (a new-session create, or a change to what one runs) always waits for
 * the user's click. The executor is a stand-in: this file proves the grant
 * and the edit shape, not what an approved card writes.
 *
 * Run with:
 *   pnpm --filter @assistant/server test src/schedules/scheduleChangeApproval.test.ts
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, test } from "vitest";
import type {
  ApprovalBody,
  ApprovalCard,
  ScheduleChangeApprovalItem,
} from "@assistant/shared";
import {
  approvalForId,
  approvalGrantsForSession,
  createApproval,
  grantApprovalForSession,
  hasPendingApproval,
  registerApprovalExecutor,
  resolveApproval,
  runAutoApprovals,
  setApprovalBroadcastForTests,
  setAutoApprovalDrainForTests,
} from "../pendingApprovals.ts";
import { validateClientMessage } from "../validateClientMessage.ts";

let executions: string[];

function scheduleRow(
  rowId: string,
  authority: ScheduleChangeApprovalItem["authority"],
): ScheduleChangeApprovalItem {
  return {
    rowId,
    operation: "update",
    scheduleId: `sched-${rowId}`,
    authority,
    changes: ["timing"],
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
      enabled: true,
    },
    nextOccurrences: [],
  };
}

function scheduleCard(
  sessionId: string,
  ...items: ScheduleChangeApprovalItem[]
): ApprovalCard {
  return createApproval({
    sessionId,
    kind: "scheduleChange",
    title: "Change a Schedule",
    body: { kind: "scheduleChange", items },
  });
}

beforeEach(() => {
  executions = [];
  setApprovalBroadcastForTests(
    () => {},
    () => {},
  );
  setAutoApprovalDrainForTests(async () => {});
  registerApprovalExecutor("scheduleChange", {
    async prepare(card: ApprovalCard): Promise<ApprovalBody> {
      return card.body;
    },
    async execute(card: ApprovalCard) {
      executions.push(card.id);
      return { resultSummary: "done" };
    },
  });
});

afterEach(() => {
  setApprovalBroadcastForTests(null);
  setAutoApprovalDrainForTests(null);
});

test("a held schedule grant runs an all-grant card on the idle edge", async () => {
  const session = `schedule-grant-${randomUUID()}`;
  grantApprovalForSession(session, "schedule");

  const card = scheduleCard(
    session,
    scheduleRow("a", "grant"),
    scheduleRow("b", "grant"),
  );
  expect(card.autoApproved).toBe(true);
  expect(hasPendingApproval(session)).toBe(false);

  await runAutoApprovals(session);
  expect(executions).toEqual([card.id]);
  expect(approvalForId(card.id)?.status).toBe("executed");
});

test("a held schedule grant never answers a card with a card-always row", async () => {
  const session = `schedule-grant-${randomUUID()}`;
  grantApprovalForSession(session, "schedule", true);

  for (const items of [
    [scheduleRow("a", "card")],
    [scheduleRow("a", "grant"), scheduleRow("b", "card")],
    [scheduleRow("a", "card"), scheduleRow("b", "grant")],
    [],
  ]) {
    const card = scheduleCard(session, ...items);
    expect(card.autoApproved).toBeUndefined();
    expect(approvalForId(card.id)?.status).toBe("pending");
  }
  await runAutoApprovals(session);
  expect(executions).toEqual([]);
});

test("approving a card-always card for the session grants nothing", async () => {
  const session = `schedule-grant-${randomUUID()}`;
  const first = scheduleCard(
    session,
    scheduleRow("a", "grant"),
    scheduleRow("b", "card"),
  );

  const { card } = await resolveApproval(first.id, "approved", undefined, {
    forSession: true,
  });

  expect(card.status).toBe("executed");
  expect(card.grantedForSession).toBeUndefined();
  expect(approvalGrantsForSession(session)).toEqual([]);
  expect(
    scheduleCard(session, scheduleRow("c", "grant")).autoApproved,
  ).toBeUndefined();
});

test("approving an all-grant card for the session grants schedule", async () => {
  const session = `schedule-grant-${randomUUID()}`;
  const first = scheduleCard(session, scheduleRow("a", "grant"));

  await resolveApproval(first.id, "approved", undefined, { forSession: true });

  expect(approvalGrantsForSession(session).map(({ key }) => key)).toEqual([
    "schedule",
  ]);
  expect(scheduleCard(session, scheduleRow("b", "grant")).autoApproved).toBe(
    true,
  );
  expect(
    scheduleCard(session, scheduleRow("c", "card")).autoApproved,
  ).toBeUndefined();
});

/* ------------------------------ wire boundary ------------------------------ */

function resolveWith(edits: unknown): { ok: boolean; reason?: string } {
  const result = validateClientMessage({
    type: "resolveApproval",
    approvalId: "appr_1",
    decision: "approved",
    edits,
  });
  return result.ok ? { ok: true } : { ok: false, reason: result.reason };
}

test("schedule change edits carry a prompt, a zone-less timing and a whole runtime per row", () => {
  for (const items of [
    [],
    [{ rowId: "row_1" }],
    [{ rowId: "row_1", prompt: "" }],
    [{ rowId: "row_1", prompt: "Update the roadmap." }],
    [
      {
        rowId: "row_1",
        timing: { kind: "once", date: "2026-12-01", time: "15:45" },
      },
    ],
    [
      {
        rowId: "row_1",
        timing: {
          kind: "weekly",
          days: ["mon", "thu"],
          time: "11:00",
          startsOn: "2026-12-01",
        },
      },
    ],
    // An empty runtime is every field back to the agent's default.
    [{ rowId: "row_1", runtime: {} }],
    [
      {
        rowId: "row_1",
        runtime: {
          provider: "claude-sdk",
          modelId: "opus",
          thinkingLevel: "high",
          credentialProfileId: "acct-1",
        },
      },
    ],
    [{ rowId: "row_1", runtime: { thinkingLevel: "low" } }],
    [
      { rowId: "row_1", prompt: "a" },
      { rowId: "row_2", runtime: { credentialProfileId: "acct-2" } },
    ],
  ])
    expect(
      resolveWith({ kind: "scheduleChange", items }),
      JSON.stringify(items),
    ).toEqual({ ok: true });
});

const REFUSED_EDITS: Array<readonly [string, unknown]> = [
  ["items not an array", { kind: "scheduleChange", items: {} }],
  ["a row that is not an object", { kind: "scheduleChange", items: ["row_1"] }],
  ["a row without rowId", { kind: "scheduleChange", items: [{ prompt: "a" }] }],
  [
    "a non-string prompt",
    { kind: "scheduleChange", items: [{ rowId: "r", prompt: 7 }] },
  ],
  [
    "a timing with a zone",
    {
      kind: "scheduleChange",
      items: [
        {
          rowId: "r",
          timing: {
            kind: "daily",
            time: "11:00",
            timeZone: "Europe/Berlin",
          },
        },
      ],
    },
  ],
  [
    "an unknown timing kind",
    {
      kind: "scheduleChange",
      items: [{ rowId: "r", timing: { kind: "hourly", time: "11:00" } }],
    },
  ],
  [
    "a once timing without a date",
    {
      kind: "scheduleChange",
      items: [{ rowId: "r", timing: { kind: "once", time: "11:00" } }],
    },
  ],
  [
    "a runtime that is not an object",
    { kind: "scheduleChange", items: [{ rowId: "r", runtime: "opus" }] },
  ],
  [
    "a model without its provider",
    {
      kind: "scheduleChange",
      items: [{ rowId: "r", runtime: { modelId: "opus" } }],
    },
  ],
  [
    "an unknown thinking level",
    {
      kind: "scheduleChange",
      items: [{ rowId: "r", runtime: { thinkingLevel: "extreme" } }],
    },
  ],
  [
    "an empty account id",
    {
      kind: "scheduleChange",
      items: [{ rowId: "r", runtime: { credentialProfileId: "" } }],
    },
  ],
  [
    "a foreign runtime key",
    {
      kind: "scheduleChange",
      items: [{ rowId: "r", runtime: { requiresEnterprise: false } }],
    },
  ],
  // Authority, the controller, the target and the name are sealed or not
  // editable on the card: an edit never carries them.
  ...["authority", "controlledBy", "target", "name", "skip", "enabled"].map(
    (key) =>
      [
        `a row naming ${key}`,
        {
          kind: "scheduleChange",
          items: [{ rowId: "r", [key]: key === "skip" ? true : "card" }],
        },
      ] as const,
  ),
];

test.each(REFUSED_EDITS)("schedule change edits refuse %s", (_label, edits) => {
  expect(resolveWith(edits).ok).toBe(false);
});
