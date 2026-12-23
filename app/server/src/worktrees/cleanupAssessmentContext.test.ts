import { describe, expect, it } from "vitest";
import {
  assessmentContext,
  type InspectedReport,
} from "./cleanupAssessmentContext.ts";

const empty = { count: 0, sample: [] };
const head = "a".repeat(40);
const report: InspectedReport = {
  checkedAt: 10,
  worktreeId: "fixture",
  status: "inspected",
  checkout: "on-branch",
  head,
  branchTip: head,
  preservation: "remote-history",
  localBase: { ref: "refs/heads/main", tip: head, relation: "contains" },
  commits: empty,
  remotes: {
    count: 1,
    sample: [
      {
        name: "origin",
        state: "checked",
        checkedAt: 10,
        refs: [{ ref: "refs/heads/main", relation: "contains", tip: head }],
      },
    ],
  },
  content: {
    tracked: empty,
    untracked: empty,
    ignored: empty,
    unaccounted: empty,
    submodules: empty,
  },
  details: {
    projectId: "fixture",
    path: "/never-in-the-prompt",
    branch: "feature",
    baseBranch: "main",
    purpose: "feature",
    purposeRecorded: true,
    createdAt: 1,
    lastActivityAt: 5,
    blockers: [],
    sessions: empty,
    tasks: empty,
    workflows: empty,
    pullRequests: empty,
    inventoryObservedAt: 8,
    notes: { threads: empty, reviewSets: empty, mainThreads: empty },
  },
};
const activity = {
  sessions: { ...empty, omitted: false, partial: false },
  tasks: { ...empty, omitted: false, partial: false },
};

describe("assessment guardrails", () => {
  it("only allows a removal recommendation on complete, independently backed evidence", () => {
    const context = assessmentContext(report, activity, []);
    expect(context.mayRemove).toBe(true);
    expect(context.flags).toContain("check-removal");
    expect(context.data.files).toMatchObject({
      untracked: { count: 0, partial: false },
    });
    expect(JSON.stringify(context.data)).not.toContain("/never-in-the-prompt");
  });

  it.each<Partial<InspectedReport>>([
    { checkout: "off-branch" },
    { preservation: "delivered" },
    {
      remotes: {
        count: 1,
        sample: [{ ...report.remotes!.sample[0]!, local: true }],
      },
    },
    { content: { ...report.content!, tracked: { ...empty, partial: true } } },
    { details: { ...report.details, inventoryObservedAt: 0 } },
    {
      details: {
        ...report.details,
        notes: {
          ...report.details.notes!,
          mainThreads: { count: 1, sample: [{ id: "local-note" }] },
        },
      },
    },
    {
      details: {
        ...report.details,
        blockers: ["A live session is still here."],
      },
    },
  ])("prevents a removal recommendation for %o", (patch) => {
    const context = assessmentContext({ ...report, ...patch }, activity, []);
    expect(context.mayRemove).toBe(false);
    expect(context.flags).not.toContain("check-removal");
  });
});
