import { describe, expect, it } from "vitest";
import type { ApprovalCard, DisplayMessage } from "@assistant/shared";
import {
  newSessionScheduleCardShown,
  pendingApprovalCards,
} from "./approvalCards.ts";

function message(id: string, patch: Partial<ApprovalCard>): DisplayMessage {
  return {
    id: `approval-${id}`,
    role: "assistant",
    blocks: [
      {
        kind: "approval",
        approval: {
          renderKind: "approval",
          id,
          sessionId: "s1",
          kind: "commit",
          status: "pending",
          title: id,
          createdAt: 0,
          body: { kind: "commit", message: "wip", files: ["a.ts"] },
          ...patch,
        } as ApprovalCard,
      },
    ],
  };
}

describe("pendingApprovalCards", () => {
  it("names only cards that wait on the user, oldest first", () => {
    const cards = pendingApprovalCards([
      message("later", { createdAt: 2 }),
      message("done", { status: "executed" }),
      // A session grant covers it: it runs on the next idle edge unclicked.
      message("granted", { autoApproved: true }),
      message("earlier", { createdAt: 1 }),
    ]);

    expect(cards.map((card) => card.id)).toEqual(["earlier", "later"]);
  });
});

describe("newSessionScheduleCardShown", () => {
  const target = (kind: "newSession" | "session") =>
    kind === "newSession"
      ? {
          kind,
          agentType: "assistant",
          agent: "roadmap-agent",
          projectId: "proj-1",
          runtime: {},
        }
      : { kind, sessionId: "s2" };
  const row = (
    after: "newSession" | "session",
    before?: "newSession" | "session",
  ) => ({
    rowId: "row_0",
    operation: before ? "update" : "create",
    authority: "card",
    ...(before ? { before: { name: "Roadmap", target: target(before) } } : {}),
    after: { name: "Roadmap", target: target(after) },
    nextOccurrences: [],
  });
  const schedule = (
    items: object[],
    patch: Partial<ApprovalCard> = {},
  ): DisplayMessage =>
    message("sched", {
      kind: "scheduleChange",
      body: { kind: "scheduleChange", items } as ApprovalCard["body"],
      ...patch,
    });

  it("is true for a card naming a new-session target, pending or resolved", () => {
    expect(newSessionScheduleCardShown([schedule([row("newSession")])])).toBe(
      true,
    );
    // A resolved card still draws its target line with the Project name.
    expect(
      newSessionScheduleCardShown([
        schedule([row("newSession")], { status: "executed" }),
      ]),
    ).toBe(true);
    // An update moving a schedule off a new-session target still names it.
    expect(
      newSessionScheduleCardShown([schedule([row("session", "newSession")])]),
    ).toBe(true);
  });

  it("is false without one: other cards, other-session targets, nothing", () => {
    expect(newSessionScheduleCardShown([])).toBe(false);
    expect(newSessionScheduleCardShown([message("commit", {})])).toBe(false);
    expect(newSessionScheduleCardShown([schedule([row("session")])])).toBe(
      false,
    );
  });
});
