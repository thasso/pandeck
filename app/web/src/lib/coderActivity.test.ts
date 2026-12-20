import type { CoderActivityStatus } from "@assistant/shared";
import { expect, test } from "vitest";
import { coderActivityCopy } from "./coderActivity.ts";

const BUSY: CoderActivityStatus = {
  busy: true,
  reasons: { turns: 1, backgroundJobs: 0, monitors: 0, watches: 2 },
  report: { state: "pending" },
};

test("pending status shows current activity without claiming successful keep-alive", () => {
  expect(coderActivityCopy(BUSY)).toEqual({
    badge: "Busy",
    activity: "1 turn, 2 Watches",
    outcome: "Not reported to Coder yet.",
    failure: null,
  });
});

test("idle activity is distinct from a previous working report", () => {
  const copy = coderActivityCopy({
    busy: false,
    reasons: { turns: 0, backgroundJobs: 0, monitors: 0, watches: 0 },
    report: { state: "reported", as: "working", at: 0 },
  });
  expect(copy.badge).toBe("Idle");
  expect(copy.activity).toContain("No active Pandeck work.");
  expect(copy.outcome).toMatch(/^Reported working to Coder at .+/);
  expect(copy.outcome).not.toMatch(/extended|awake|deadline/i);
  expect(copy.failure).toBeNull();
});

test("a stale activity read and a failed report stay separate", () => {
  const copy = coderActivityCopy({
    ...BUSY,
    stale: true,
    report: {
      state: "failed",
      error: "timeout",
      at: 60_000,
      lastReportedAt: 0,
    },
  });
  expect(copy.badge).toBe("Unknown");
  expect(copy.activity).toBe("Current Pandeck activity is unavailable.");
  expect(copy.failure).toMatch(
    /^Report failed at .+ The Coder agent did not respond in time\.$/,
  );
  expect(copy.outcome).toMatch(/^Last successful report: .+/);
});
