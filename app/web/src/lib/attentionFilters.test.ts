import { describe, expect, it } from "vitest";
import type { SessionListItem } from "@assistant/shared";
import {
  buildSessionInbox,
  inboxItemId,
  planInboxDrop,
} from "./sessionInbox.ts";
import {
  arrangeAttention,
  attentionDropBand,
  attentionFilterCount,
  attentionHistoryMatches,
  attentionProjectsBySession,
  DEFAULT_ATTENTION_FILTERS,
  filterAttentionInbox,
  groupAttentionByProject,
  holdAttentionArrangement,
  normalizeAttentionFilters,
} from "./attentionFilters.ts";

function session(
  partial: Partial<SessionListItem> & { id: string },
): SessionListItem {
  return {
    harness: "pi",
    agentType: "assistant",
    title: partial.id,
    createdAt: 1,
    updatedAt: 2,
    messageCount: 2,
    ...partial,
  };
}

function apply(
  sessions: SessionListItem[],
  filters = DEFAULT_ATTENTION_FILTERS,
  limit = 20,
  currentId?: string,
  keepIds = new Set<string>(),
) {
  const inbox = buildSessionInbox(sessions, {
    settledLimit: Number.MAX_SAFE_INTEGER,
  });
  return filterAttentionInbox(
    inbox,
    filters,
    attentionProjectsBySession(sessions, null),
    limit,
    currentId,
    keepIds,
  );
}

describe("Attention filters and grouping", () => {
  it("normalizes stored preferences and excludes grouping from the filter count", () => {
    const filters = normalizeAttentionFilters({
      project: { kind: "project", projectId: " p " },
      statuses: ["working", "unknown", "working"],
      groupBy: "attention",
      sort: "activity",
    });
    expect(filters).toEqual({
      project: { kind: "project", projectId: "p" },
      statuses: ["working"],
      groupBy: "attention",
      sort: "activity",
    });
    expect(attentionFilterCount(filters)).toBe(2);
    expect(
      attentionFilterCount({
        ...DEFAULT_ATTENTION_FILTERS,
        groupBy: "project",
        sort: "activity",
      }),
    ).toBe(0);
  });

  it("reads the stored Project toggle as Project grouping and drops unknown choices", () => {
    expect(normalizeAttentionFilters({ byProject: true })).toMatchObject({
      groupBy: "project",
      sort: "manual",
    });
    expect(
      normalizeAttentionFilters({ groupBy: "status", sort: "title" }),
    ).toMatchObject({ groupBy: "none", sort: "manual" });
  });

  it("keeps Needs-you separate and filters statuses without mutating global counts", () => {
    const sessions = [
      session({ id: "waiting", attention: "approval" }),
      session({ id: "working", isStreaming: true }),
      session({ id: "idle" }),
    ];
    const inbox = buildSessionInbox(sessions);
    const view = filterAttentionInbox(
      inbox,
      { ...DEFAULT_ATTENTION_FILTERS, statuses: ["working"] },
      attentionProjectsBySession(sessions, null),
      20,
      undefined,
      new Set(),
    );
    expect(view.needsYou).toEqual([]);
    expect(view.active.map(inboxItemId)).toEqual(["working"]);
    expect(inbox.needsYou.map(inboxItemId)).toEqual(["waiting"]);
    expect(inbox.active).toHaveLength(2);
  });

  it("keeps a pending exit despite a changed status filter", () => {
    const view = apply(
      [session({ id: "leaving" })],
      { ...DEFAULT_ATTENTION_FILTERS, statuses: ["working"] },
      20,
      undefined,
      new Set(["leaving"]),
    );
    expect(view.active.map(inboxItemId)).toEqual(["leaving"]);
  });

  it("filters history before paging and includes a matching routed row beyond the page", () => {
    const sessions = [
      session({ id: "other", projectId: "q", settledAt: 50 }),
      session({ id: "first", projectId: "p", settledAt: 40 }),
      session({ id: "second", projectId: "p", settledAt: 30 }),
      session({ id: "routed", projectId: "p", settledAt: 20 }),
    ];
    const view = apply(
      sessions,
      {
        ...DEFAULT_ATTENTION_FILTERS,
        project: { kind: "project", projectId: "p" },
      },
      1,
      "routed",
    );
    expect(view.settled.map((row) => row.id)).toEqual(["first", "routed"]);
    expect(view.settledTotal).toBe(3);
    expect(view.settledHidden).toBe(1);
  });

  it("distinguishes archived from settled history and supports Unassigned", () => {
    const row = session({ id: "archived", archived: true });
    const projects = attentionProjectsBySession([row], null);
    const filters = {
      ...DEFAULT_ATTENTION_FILTERS,
      project: { kind: "unassigned" } as const,
      statuses: ["archived"] as const,
    };
    expect(
      attentionHistoryMatches(
        row,
        "archived",
        { ...filters, statuses: [...filters.statuses] },
        projects,
      ),
    ).toBe(true);
    expect(
      attentionHistoryMatches(
        row,
        "settled",
        { ...filters, statuses: [...filters.statuses] },
        projects,
      ),
    ).toBe(false);
  });

  it("groups in registry order, preserves within-Project order, and puts Unassigned last", () => {
    const rows = [
      { id: "b1", projectId: "b" },
      { id: "u", projectId: null },
      { id: "a1", projectId: "a" },
      { id: "unknown", projectId: "unknown" },
      { id: "b2", projectId: "b" },
    ];
    const groups = groupAttentionByProject(rows, (row) => row.projectId, [
      "a",
      "b",
    ]);
    expect(
      groups.map((group) => [
        group.projectId,
        group.items.map((row) => row.id),
      ]),
    ).toEqual([
      ["a", ["a1"]],
      ["b", ["b1", "b2"]],
      ["unknown", ["unknown"]],
      [null, ["u"]],
    ]);
    expect(rows.map((row) => row.id)).toEqual([
      "b1",
      "u",
      "a1",
      "unknown",
      "b2",
    ]);
  });

  describe("arrangement", () => {
    const sessions = [
      session({ id: "waiting", attention: "approval", createdAt: 1 }),
      session({ id: "failed", createdAt: 2, lastError: { at: 3 } as never }),
      session({ id: "running", isStreaming: true, createdAt: 3 }),
      session({ id: "idle-old", createdAt: 4, updatedAt: 50 }),
      session({ id: "idle-new", createdAt: 5, updatedAt: 10 }),
    ];
    const arrange = (
      list: SessionListItem[],
      filters: Parameters<typeof arrangeAttention>[2],
      hold?: Parameters<typeof arrangeAttention>[5],
    ) => {
      const inbox = buildSessionInbox(list);
      return arrangeAttention(
        inbox.needsYou,
        inbox.active,
        filters,
        () => null,
        [],
        hold,
      );
    };
    const ids = (arrangement: ReturnType<typeof arrange>) => ({
      needsYou: arrangement.needsYou.map((group) => [
        group.key,
        group.items.map(inboxItemId),
      ]),
      active: arrangement.active.map((group) => [
        group.key,
        group.items.map(inboxItemId),
      ]),
    });

    it("keeps manual order in one band when ungrouped", () => {
      expect(
        ids(arrange(sessions, { groupBy: "none", sort: "manual" })),
      ).toEqual({
        needsYou: [["all", ["waiting"]]],
        active: [["all", ["idle-new", "idle-old", "running", "failed"]]],
      });
    });

    it("bands by attention in rank order, omits empty bands, and keeps manual order inside", () => {
      const extra = session({ id: "idle-newest", createdAt: 6 });
      expect(
        ids(
          arrange([...sessions, extra], {
            groupBy: "attention",
            sort: "manual",
          }),
        ),
      ).toEqual({
        needsYou: [["tier-needs-you", ["waiting"]]],
        active: [
          ["tier-attention", ["failed"]],
          ["tier-working", ["running"]],
          ["tier-active", ["idle-newest", "idle-new", "idle-old"]],
        ],
      });
      expect(
        ids(
          arrange([session({ id: "only", isStreaming: true })], {
            groupBy: "attention",
            sort: "manual",
          }),
        ),
      ).toEqual({ needsYou: [], active: [["tier-working", ["only"]]] });
    });

    it("sorts by latest activity inside each band", () => {
      expect(
        ids(arrange(sessions, { groupBy: "attention", sort: "activity" }))
          .active[2],
      ).toEqual(["tier-active", ["idle-old", "idle-new"]]);
    });

    it("holds bands and activity order while held, and puts new items on top", () => {
      const filters = { groupBy: "attention", sort: "activity" } as const;
      const hold = holdAttentionArrangement(arrange(sessions, filters));
      const changed = sessions.map((row) =>
        row.id === "idle-new"
          ? { ...row, updatedAt: 100 }
          : row.id === "running"
            ? { ...row, isStreaming: false, attention: "approval" as const }
            : row,
      );
      const added = [...changed, session({ id: "fresh", updatedAt: 1 })];
      expect(ids(arrange(added, filters, hold))).toEqual({
        needsYou: [["tier-needs-you", ["waiting"]]],
        active: [
          ["tier-attention", ["failed"]],
          ["tier-working", ["running"]],
          ["tier-active", ["fresh", "idle-old", "idle-new"]],
        ],
      });
      expect(ids(arrange(added, filters))).toEqual({
        needsYou: [["tier-needs-you", ["running", "waiting"]]],
        active: [
          ["tier-attention", ["failed"]],
          ["tier-active", ["idle-new", "idle-old", "fresh"]],
        ],
      });
    });

    it("never holds manual order, so a drag lands while the pointer is on the list", () => {
      const filters = { groupBy: "attention", sort: "manual" } as const;
      const hold = holdAttentionArrangement(arrange(sessions, filters));
      const dragged = sessions.map((row) =>
        row.id === "idle-old" ? { ...row, inboxPosition: 99 } : row,
      );
      expect(ids(arrange(dragged, filters, hold)).active[2]).toEqual([
        "tier-active",
        ["idle-old", "idle-new"],
      ]);
    });
  });

  it("plans a Manual drop in a held band whose member moved to Needs you", () => {
    const filters = { groupBy: "attention", sort: "manual" } as const;
    const before = [
      session({ id: "run-a", isStreaming: true, createdAt: 1 }),
      session({ id: "run-b", isStreaming: true, createdAt: 2 }),
    ];
    const entered = buildSessionInbox(before);
    const hold = holdAttentionArrangement(
      arrangeAttention(
        entered.needsYou,
        entered.active,
        filters,
        () => null,
        [],
      ),
    );
    const moved = [
      { ...before[0]!, isStreaming: false, attention: "approval" as const },
      before[1]!,
    ];
    const inbox = buildSessionInbox(moved);
    expect(inbox.needsYou.map(inboxItemId)).toEqual(["run-a"]);
    const show = (rows: SessionListItem[]) => {
      const live = buildSessionInbox(rows);
      return arrangeAttention(
        live.needsYou,
        live.active,
        filters,
        () => null,
        [],
        hold,
      );
    };
    const shown = show(moved);
    expect(
      shown.active.map((group) => [group.key, group.items.map(inboxItemId)]),
    ).toEqual([["tier-working", ["run-b", "run-a"]]]);
    const displayed = new Map(
      [...shown.needsYou, ...shown.active].flatMap((group) =>
        group.items.map((item) => [inboxItemId(item), group.key] as const),
      ),
    );
    const band = attentionDropBand(
      inbox,
      "tier-working",
      "attention",
      () => null,
      displayed,
    );
    expect(band.map(inboxItemId)).toEqual(["run-b", "run-a"]);
    const positions = planInboxDrop(band, "run-a", "run-b");
    expect(positions).toBeDefined();
    const placed = moved.map((row) => {
      const entry = positions!.find(
        (position) => position.kind === "session" && position.id === row.id,
      );
      return entry ? { ...row, inboxPosition: entry.position } : row;
    });
    expect(show(placed).active[0]!.items.map(inboxItemId)).toEqual([
      "run-a",
      "run-b",
    ]);
  });
});
