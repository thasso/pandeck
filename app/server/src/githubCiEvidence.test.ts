/**
 * A commit's CI outcome is read only from a complete, consistent pair of
 * answers for exactly the commit and repository asked for: one whole page of
 * check runs and one combined status. Everything else is refused, never
 * defaulted, and nothing but the outcome, counts, commit and repository ID is
 * kept.
 */
import { expect, test } from "vitest";
import {
  GithubCiRefusal,
  parseGithubCiEvidence,
  type GithubCiHalf,
} from "./githubCiEvidence.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";
const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
const expected = { owner: "acme", repo: "web", sha: SHA };

function run(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1,
    head_sha: SHA,
    name: SENTINEL,
    status: "completed",
    conclusion: "success",
    html_url: `https://elsewhere.example/${SENTINEL}`,
    output: { title: SENTINEL, summary: SENTINEL, text: SENTINEL },
    ...over,
  };
}

const status = (state: string): Record<string, unknown> => ({
  state,
  context: SENTINEL,
  description: SENTINEL,
  target_url: `https://elsewhere.example/${SENTINEL}`,
});

function checks(
  runs: unknown[],
  over: Record<string, unknown> = {},
  hasNextPage = false,
): GithubCiHalf {
  return {
    data: { total_count: runs.length, check_runs: runs, ...over },
    hasNextPage,
  };
}

/** The combined state GitHub reports for `rows`. */
function combinedState(rows: Record<string, unknown>[]): string {
  const states = rows.map((row) => row.state);
  if (states.includes("failure") || states.includes("error")) return "failure";
  if (states.length === 0 || states.includes("pending")) return "pending";
  return "success";
}

function combined(
  rows: Record<string, unknown>[],
  over: Record<string, unknown> = {},
  hasNextPage = false,
): GithubCiHalf {
  return {
    data: {
      sha: SHA,
      state: combinedState(rows),
      total_count: rows.length,
      statuses: rows,
      repository: { id: 4242, full_name: "Acme/Web", description: SENTINEL },
      ...over,
    },
    hasNextPage,
  };
}

const parse = (runs: GithubCiHalf, statuses: GithubCiHalf) =>
  parseGithubCiEvidence(runs, statuses, expected);

function refused(runs: GithubCiHalf, statuses: GithubCiHalf): void {
  let error: unknown;
  try {
    parse(runs, statuses);
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(GithubCiRefusal);
  expect((error as GithubCiRefusal).kind).toBe("evidence");
  expect((error as Error).message).not.toContain(SENTINEL);
}

const queued = run({ status: "queued", conclusion: null });
const failed = run({ conclusion: "failure" });

test.each<[string, GithubCiHalf, GithubCiHalf, string]>([
  ["no rows on either side", checks([]), combined([]), "none"],
  ["a queued run", checks([queued]), combined([]), "pending"],
  [
    "a running run beside a passed status",
    checks([run({ status: "in_progress", conclusion: null })]),
    combined([status("success")]),
    "pending",
  ],
  [
    "a failed run while another still runs",
    checks([failed, queued]),
    combined([]),
    "failing",
  ],
  [
    "an errored status while a run still runs",
    checks([queued]),
    combined([status("error")]),
    "failing",
  ],
  [
    "everything finished, one failed",
    checks([run(), failed]),
    combined([status("success")]),
    "failure",
  ],
  [
    "everything finished, nothing failed",
    checks([
      run(),
      run({ conclusion: "skipped" }),
      run({ conclusion: "neutral" }),
    ]),
    combined([status("success")]),
    "success",
  ],
  [
    "status-only success",
    checks([]),
    combined([status("success"), status("success")]),
    "success",
  ],
  ["status-only pending", checks([]), combined([status("pending")]), "pending"],
  ["status-only failure", checks([]), combined([status("failure")]), "failure"],
  [
    "checks-only success with the empty legacy pending",
    checks([run()]),
    combined([]),
    "success",
  ],
])("%s: %s", (_name, runs, statuses, outcome) => {
  const evidence = parse(runs, statuses);
  expect(evidence.outcome).toBe(outcome);
  expect(evidence.sha).toBe(SHA);
  expect(evidence.repositoryId).toBe(4242);
  expect(JSON.stringify(evidence)).not.toContain(SENTINEL);
  expect(Object.keys(evidence).sort()).toEqual([
    "checkRuns",
    "outcome",
    "repositoryId",
    "sha",
    "statuses",
  ]);
});

test.each([
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
  "startup_failure",
  "stale",
])("a %s conclusion is a failure", (conclusion) => {
  expect(parse(checks([run({ conclusion })]), combined([])).outcome).toBe(
    "failure",
  );
});

test.each(["queued", "in_progress", "waiting", "requested", "pending"])(
  "a %s run with a null conclusion is running",
  (runStatus) => {
    expect(
      parse(
        checks([run({ status: runStatus, conclusion: null })]),
        combined([]),
      ).outcome,
    ).toBe("pending");
  },
);

test("counts both sets, each up to a whole page of 100", () => {
  const runs = Array.from({ length: 100 }, () => run());
  const rows = Array.from({ length: 100 }, () => status("success"));
  expect(parse(checks(runs), combined(rows))).toEqual({
    sha: SHA,
    repositoryId: 4242,
    outcome: "success",
    checkRuns: 100,
    statuses: 100,
  });
  expect(
    parseGithubCiEvidence(
      checks([run({ head_sha: SHA.toUpperCase() })]),
      combined([], { sha: SHA.toUpperCase() }),
      expected,
    ).outcome,
  ).toBe("success");
});

test.each<[string, GithubCiHalf, GithubCiHalf]>([
  // Run outcomes that prove nothing.
  [
    "a completed run without a conclusion",
    checks([run({ conclusion: null })]),
    combined([]),
  ],
  [
    "an unknown conclusion",
    checks([run({ conclusion: "maybe" })]),
    combined([]),
  ],
  [
    "a conclusion in another case",
    checks([run({ conclusion: "SUCCESS" })]),
    combined([]),
  ],
  [
    "the status word `error` as a run conclusion",
    checks([run({ conclusion: "error" })]),
    combined([]),
  ],
  ["a missing run status", checks([run({ status: undefined })]), combined([])],
  [
    "an unknown run status",
    checks([run({ status: "done", conclusion: null })]),
    combined([]),
  ],
  [
    "a running run with a conclusion",
    checks([run({ status: "queued", conclusion: "success" })]),
    combined([]),
  ],
  [
    "a running run with no conclusion field",
    checks([run({ status: "queued", conclusion: undefined })]),
    combined([]),
  ],
  ["a run that is not an object", checks([null]), combined([])],
  // Status rows and the combined state.
  ["an unknown status state", checks([]), combined([status("warning")])],
  ["a status without a state", checks([]), combined([{ context: SENTINEL }])],
  [
    "a combined success over a failed status",
    checks([]),
    combined([status("failure")], { state: "success" }),
  ],
  [
    "a combined success with no statuses",
    checks([]),
    combined([], { state: "success" }),
  ],
  [
    "a combined pending over passed statuses",
    checks([]),
    combined([status("success")], { state: "pending" }),
  ],
  [
    "a combined failure over a pending status",
    checks([]),
    combined([status("pending")], { state: "failure" }),
  ],
  ["a missing combined state", checks([]), combined([], { state: undefined })],
  // Missing or partial lists.
  [
    "missing check runs",
    { data: { total_count: 0 }, hasNextPage: false },
    combined([]),
  ],
  ["missing statuses", checks([]), combined([], { statuses: undefined })],
  [
    "a check-runs body that is not an object",
    { data: [], hasNextPage: false },
    combined([]),
  ],
  [
    "a status body that is not an object",
    checks([]),
    { data: "", hasNextPage: false },
  ],
  [
    "a missing check-runs count",
    checks([run()], { total_count: undefined }),
    combined([]),
  ],
  [
    "more check runs than counted",
    checks([run(), run()], { total_count: 1 }),
    combined([]),
  ],
  [
    "fewer check runs than counted",
    checks([run()], { total_count: 2 }),
    combined([]),
  ],
  [
    "more statuses than counted",
    checks([]),
    combined([status("success"), status("success")], { total_count: 1 }),
  ],
  [
    "fewer statuses than counted",
    checks([]),
    combined([status("success")], { total_count: 2 }),
  ],
  ["a negative count", checks([], { total_count: -1 }), combined([])],
  ["a fractional count", checks([run()], { total_count: 1.5 }), combined([])],
  [
    "101 check runs",
    checks(Array.from({ length: 101 }, () => run())),
    combined([]),
  ],
  [
    "101 statuses",
    checks([]),
    combined(Array.from({ length: 101 }, () => status("success"))),
  ],
  ["a next check-runs page", checks([run()], {}, true), combined([])],
  ["a next status page", checks([run()]), combined([], {}, true)],
  // Another commit or repository.
  [
    "a run of another commit",
    checks([run(), run({ head_sha: OTHER })]),
    combined([]),
  ],
  [
    "a run without a head commit",
    checks([run({ head_sha: undefined })]),
    combined([]),
  ],
  [
    "a combined status of another commit",
    checks([run()]),
    combined([], { sha: OTHER }),
  ],
  [
    "a combined status without a commit",
    checks([run()]),
    combined([], { sha: undefined }),
  ],
  [
    "another repository",
    checks([]),
    combined([], { repository: { id: 4242, full_name: "acme/api" } }),
  ],
  ["no repository", checks([]), combined([], { repository: undefined })],
  [
    "a repository without a name",
    checks([]),
    combined([], { repository: { id: 4242 } }),
  ],
  [
    "a repository without an ID",
    checks([]),
    combined([], { repository: { full_name: "acme/web" } }),
  ],
  [
    "a zero repository ID",
    checks([]),
    combined([], { repository: { id: 0, full_name: "acme/web" } }),
  ],
  [
    "a string repository ID",
    checks([]),
    combined([], { repository: { id: "4242", full_name: "acme/web" } }),
  ],
  [
    "an unsafe repository ID",
    checks([]),
    combined([], { repository: { id: 2 ** 60, full_name: "acme/web" } }),
  ],
])("refused: %s", (_name, runs, statuses) => {
  refused(runs, statuses);
});

test("a partial red is no proof either: a failure beside unproven evidence is refused", () => {
  refused(checks([failed, run({ conclusion: null })]), combined([]));
  refused(checks([failed]), combined([status("failure")], { total_count: 2 }));
});

test("only a full lowercase SHA is asked for", () => {
  for (const sha of [SHA.toUpperCase(), SHA.slice(0, 7), `${SHA}0`, "main"])
    expect(() =>
      parseGithubCiEvidence(checks([]), combined([]), { ...expected, sha }),
    ).toThrow(GithubCiRefusal);
});
