import { describe, expect, test } from "vitest";
import {
  normalizeTextScale,
  normalizeStoredPrefs,
  normalizeWorkflowRoleRuntimes,
  type Prefs,
} from "./usePrefs.ts";

describe("normalizeStoredPrefs", () => {
  const olderReasons = [
    "needs-review",
    "yours",
    "assigned",
    "team-review",
    "cleanup",
  ];

  test("A2-F6: hiding Following survives a reload", () => {
    const shown = olderReasons;
    const saved = JSON.parse(
      JSON.stringify({
        ...normalizeStoredPrefs({}),
        pullRequestShownReasons: shown,
      }),
    ) as Partial<Prefs>;
    expect(normalizeStoredPrefs(saved).pullRequestShownReasons).toEqual(shown);
  });

  test("a reason filter saved before Following existed is migrated once", () => {
    const legacy = (value: unknown) =>
      normalizeStoredPrefs({
        pullRequestReasonFilter: value,
      } as unknown as Partial<Prefs>);
    // Every reason then: every reason now, Following included.
    expect(legacy(olderReasons).pullRequestShownReasons).toContain("following");
    // A narrowed one stays narrowed.
    expect(legacy(["yours", "bogus"]).pullRequestShownReasons).toEqual([
      "yours",
    ]);
    // The old key is not written back: the migration cannot run again.
    expect("pullRequestReasonFilter" in legacy(olderReasons)).toBe(false);
    // The new key wins over a leftover old one.
    expect(
      normalizeStoredPrefs({
        pullRequestReasonFilter: olderReasons,
        pullRequestShownReasons: ["yours"],
      } as unknown as Partial<Prefs>).pullRequestShownReasons,
    ).toEqual(["yours"]);
  });

  test("preserves every active optional preference", () => {
    const optional = {
      lastModelKey: "provider:model",
      lastThinkingLevel: "high",
      workflowRoleRuntimes: {
        coordinator: { modelKey: "provider:model", thinkingLevel: "high" },
        roles: { implementer: [], reviewer: [], fixer: [], verdict: [] },
      },
      workflowRunLimits: { maxIterations: 3, maxReviewPasses: 2 },
    } satisfies Partial<Prefs>;
    expect(normalizeStoredPrefs(optional)).toMatchObject(optional);
  });

  test("drops retired calendar preferences and slots while keeping current settings", () => {
    const prefs = normalizeStoredPrefs({
      theme: "light",
      lastModelKey: "provider:model",
      worktreeReviewMode: "by-file",
      navSlots: ["sessions", "calendar", "tasks"],
      calendarView: "week",
      calendarShowWeekends: true,
      calendarShowTempo: true,
      calendarHourPx: 60,
      calendarDetailHeight: 400,
    } as unknown as Parameters<typeof normalizeStoredPrefs>[0]);
    expect(prefs.theme).toBe("light");
    expect(prefs.lastModelKey).toBe("provider:model");
    expect("worktreeReviewMode" in prefs).toBe(false);
    expect(prefs.navSlots).not.toContain("calendar");
    expect(Object.keys(prefs).some((key) => key.startsWith("calendar"))).toBe(
      false,
    );
  });

  test("drops the retired remembered new-session account: every new session starts on Automatic", () => {
    const prefs = normalizeStoredPrefs({
      lastModelKey: "provider:model",
      credentialProfileId: "work",
    } as unknown as Parameters<typeof normalizeStoredPrefs>[0]);
    expect(prefs.lastModelKey).toBe("provider:model");
    expect(Object.hasOwn(prefs, "credentialProfileId")).toBe(false);
  });
});

describe("normalizeTextScale", () => {
  test("keeps every supported value", () => {
    expect(normalizeTextScale(100)).toBe(100);
    expect(normalizeTextScale(110)).toBe(110);
    expect(normalizeTextScale(120)).toBe(120);
    expect(normalizeTextScale(130)).toBe(130);
  });

  test("coerces numeric strings to the supported value", () => {
    expect(normalizeTextScale("120")).toBe(120);
  });

  test("falls back to 100 for unknown, malformed, or out-of-range input", () => {
    expect(normalizeTextScale(undefined)).toBe(100);
    expect(normalizeTextScale(null)).toBe(100);
    expect(normalizeTextScale(0)).toBe(100);
    expect(normalizeTextScale(90)).toBe(100);
    expect(normalizeTextScale(140)).toBe(100);
    expect(normalizeTextScale(115)).toBe(100);
    expect(normalizeTextScale("huge")).toBe(100);
    expect(normalizeTextScale({})).toBe(100);
    expect(normalizeTextScale(NaN)).toBe(100);
  });
});

describe("normalizeWorkflowRoleRuntimes", () => {
  const coordinator = {
    modelKey: "claude-sdk:claude-haiku-4-5",
    thinkingLevel: "low" as const,
  };
  const sonnet = {
    modelKey: "claude-sdk:claude-sonnet-5",
    credentialProfileId: "acc-1",
    thinkingLevel: "medium" as const,
  };
  const gpt = {
    modelKey: "openai-codex:gpt-5.6",
    thinkingLevel: "high" as const,
  };

  test("keeps four role sets in today's shape", () => {
    const roles = {
      implementer: [sonnet],
      reviewer: [gpt],
      fixer: [],
      verdict: [sonnet],
    };
    expect(normalizeWorkflowRoleRuntimes({ coordinator, roles })).toEqual({
      coordinator,
      roles,
    });
  });

  test("repairs missing or malformed individual set arrays", () => {
    expect(
      normalizeWorkflowRoleRuntimes({
        roles: { implementer: [sonnet], reviewer: "bad", fixer: [gpt] },
      }),
    ).toEqual({
      roles: {
        implementer: [sonnet],
        reviewer: [],
        fixer: [gpt],
        verdict: [],
      },
    });
  });

  test("drops the superseded flat allowlist preference", () => {
    expect(
      normalizeWorkflowRoleRuntimes({ coordinator, workers: [sonnet] }),
    ).toBeUndefined();
  });

  test("answers nothing for nothing stored", () => {
    expect(normalizeWorkflowRoleRuntimes(undefined)).toBeUndefined();
    expect(normalizeWorkflowRoleRuntimes(null)).toBeUndefined();
    expect(normalizeWorkflowRoleRuntimes("workerA")).toBeUndefined();
  });
});
