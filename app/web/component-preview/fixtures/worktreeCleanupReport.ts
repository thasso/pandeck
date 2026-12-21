import type { WorktreeCleanupReport } from "@assistant/shared";

const checkedAt = Date.UTC(2026, 9, 18, 12, 8, 24);
const head = "017a1823c6b919738873d6f54d2e668ae3f28f40";
const base = "581cc690c888162121f95690b274baace7be3c31";

/** A published branch where the only copies of QA work and review notes are local. */
export const cleanupReportFixture: Extract<
  WorktreeCleanupReport,
  { status: "inspected" }
> = {
  status: "inspected",
  worktreeId: "2bfa8929-6f83-458f-8db2-699959f0de95",
  checkedAt,
  checkout: "on-branch",
  head,
  headRef: "refs/heads/fix/reconnect-timeout",
  branchTip: head,
  preservation: "remote-history",
  content: {
    tracked: {
      count: 2,
      sample: [
        "app/server/src/workers/reconnect.ts",
        "app/server/src/workers/reconnect.test.ts",
      ],
    },
    untracked: { count: 1, sample: ["scratch/reconnect-checklist.md"] },
    ignored: { count: 2, sample: [".env.local", "runtime/worker-replay/"] },
    unaccounted: { count: 0, sample: [] },
    submodules: { count: 0, sample: [] },
  },
  localBase: { ref: "refs/heads/main", tip: base, relation: "behind" },
  remotes: {
    count: 2,
    sample: [
      {
        name: "origin",
        baseRef: "refs/heads/main",
        state: "checked",
        checkedAt: checkedAt + 415,
        refs: [
          {
            ref: "refs/heads/fix/reconnect-timeout",
            tip: head,
            relation: "contains",
          },
          { ref: "refs/heads/main", tip: base, relation: "behind" },
        ],
      },
      {
        name: "archive",
        state: "unreachable",
        checkedAt: checkedAt + 4500,
        refs: [],
      },
    ],
  },
  commits: {
    count: 2,
    sample: [head, "b60a674558233b37708271d1561b68ac95bfe021"],
  },
  outsideCheckedRefs: 0,
  details: {
    projectId: "pandeck",
    path: "/home/dev/worktrees/pandeck-reconnect-timeout",
    branch: "fix/reconnect-timeout",
    baseBranch: "main",
    purpose: "feature",
    purposeRecorded: true,
    purposeSource: "workflow-run",
    creatorId: "fixture-author",
    createdAt: checkedAt - 24 * 3600_000,
    lastActivityAt: checkedAt - 300_000,
    blockers: [
      "1 live coordinator may still act on it.",
      "A related pull request is open or was last seen open.",
    ],
    sessions: {
      count: 3,
      sample: [
        {
          id: "fixture-author",
          title: "Reproduce reconnect timeout",
          role: "holder",
          state: "settled",
          creator: true,
        },
        {
          id: "fixture-coordinator",
          title: "Worker reliability review",
          role: "coordinator",
          state: "live",
          creator: false,
        },
        {
          id: "fixture-review",
          title: "Review reconnect retry cases",
          role: "holder",
          state: "archived",
          creator: false,
        },
      ],
    },
    tasks: { count: 1, sample: ["1182"] },
    workflows: {
      count: 1,
      sample: [
        { id: 316, taskId: 1182, recipe: "code-delivery", state: "completed" },
      ],
    },
    pullRequests: {
      count: 1,
      sample: [
        {
          source: "card",
          provider: "github",
          repositoryKey: "example/pandeck",
          number: 213,
          url: "https://github.com/example/pandeck/pull/213",
          state: "open",
          baseBranch: "main",
          observedHead: head,
          observedAt: checkedAt - 220_000,
          current: {
            at: checkedAt + 232,
            state: "open",
            head,
            baseBranch: "main",
          },
        },
      ],
    },
    notes: {
      threads: {
        count: 1,
        sample: [
          {
            id: "local-thread",
            path: "app/server/src/workers/reconnect.ts",
            line: 42,
          },
        ],
      },
      reviewSets: { count: 0, sample: [] },
      mainThreads: {
        count: 1,
        sample: [
          {
            id: "main-thread",
            path: "app/server/src/workers/reconnect.test.ts",
            line: 91,
          },
        ],
      },
    },
  },
};

const empty = { count: 0, sample: [] };

/** A clean checkout whose branch has never been published. */
export const cleanUnverifiedFixture: typeof cleanupReportFixture = {
  ...cleanupReportFixture,
  preservation: "unverified-copy",
  content: {
    tracked: empty,
    untracked: empty,
    ignored: empty,
    unaccounted: empty,
    submodules: empty,
  },
  remotes: {
    count: 1,
    sample: [
      {
        name: "origin",
        state: "checked",
        checkedAt: checkedAt + 415,
        refs: [
          { ref: "refs/heads/main", tip: base, relation: "behind" },
          { ref: "refs/heads/fix/reconnect-timeout", relation: "absent" },
        ],
      },
    ],
  },
  outsideCheckedRefs: 2,
  details: {
    ...cleanupReportFixture.details,
    blockers: [],
    pullRequests: empty,
    notes: { threads: empty, reviewSets: empty, mainThreads: empty },
    sessions: {
      count: 1,
      sample: cleanupReportFixture.details.sessions.sample.slice(0, 1),
    },
  },
};
