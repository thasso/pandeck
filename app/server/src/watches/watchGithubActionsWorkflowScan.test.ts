/**
 * The workflow Watch transitions (`watchGithubActionsWorkflowScan.ts`): the
 * baseline, each Watch's own minimum sufficient prefix, continuity, attempt
 * progress, suppression after deletions, the 1,000-run bound and what a
 * matching check owes. Pure, synthetic runs; no reader.
 */
import { expect, test } from "vitest";
import {
  GITHUB_ACTIONS_RUN_ID_MAX,
  type GithubActionsRunConclusion,
} from "@assistant/shared/watches";
import type {
  GithubWorkflowRun,
  GithubWorkflowRunPrefix,
} from "../githubActionsWorkflowEvidence.ts";
import {
  advanceGithubWorkflowCursor,
  githubWorkflowBaseline,
  isGithubWorkflowCursor,
  selectGithubWorkflowMatches,
  type GithubWorkflowCursor,
  type GithubWorkflowFilter,
  type GithubWorkflowStep,
} from "./watchGithubActionsWorkflowScan.ts";

/** Run `n`, waiting or completed with `state`, at `attempt`. */
function run(
  n: number,
  state: "waiting" | GithubActionsRunConclusion = "success",
  attempt = 1,
): GithubWorkflowRun {
  const identity = {
    runNumber: n,
    runId: 70_000 + n,
    nodeId: `WFR_${n}`,
    attempt,
  };
  return state === "waiting"
    ? { ...identity, status: "waiting" }
    : { ...identity, status: "completed", conclusion: state };
}

/** Runs `from` down to `to`, all with `state`. */
const span = (
  from: number,
  to: number,
  state: "waiting" | GithubActionsRunConclusion = "success",
) => Array.from({ length: from - to + 1 }, (_, i) => run(from - i, state));

/**
 * One scan of `list` (the whole run list, newest first) that read `pages`
 * pages, at most ten: the default reads until the list ends or page ten.
 */
function scan(
  list: readonly GithubWorkflowRun[],
  pages = Math.min(10, Math.max(1, Math.ceil(list.length / 100))),
): GithubWorkflowRunPrefix {
  return {
    total: list.length,
    pages,
    runs: list.slice(0, pages * 100),
    end: list.length <= pages * 100,
  };
}

const step = (
  cursor: GithubWorkflowCursor,
  list: readonly GithubWorkflowRun[],
  filter: GithubWorkflowFilter = "completed",
  pages?: number,
): GithubWorkflowStep =>
  advanceGithubWorkflowCursor(cursor, scan(list, pages), filter);

/** The advanced step, failing the test otherwise. */
function advanced(result: GithubWorkflowStep) {
  if (result.kind !== "advanced")
    throw new Error(`expected advanced, got ${JSON.stringify(result)}`);
  return result;
}

const numbers = (items: readonly { runNumber: number }[]) =>
  items.map((item) => item.runNumber);

const baseline = (list: readonly GithubWorkflowRun[]) =>
  githubWorkflowBaseline(scan(list));

test("the plan's walk-through: a baseline consumes what exists, the next check matches new and followed completions, a restart repeats nothing", () => {
  const start = baseline([run(8, "failure"), run(7, "waiting")]);
  expect(start).toEqual({
    page: [
      {
        runNumber: 8,
        runId: 70_008,
        nodeId: "WFR_8",
        attempt: 1,
        status: "completed",
        conclusion: "failure",
      },
      {
        runNumber: 7,
        runId: 70_007,
        nodeId: "WFR_7",
        attempt: 1,
        status: "waiting",
      },
    ],
    tracked: [],
  });
  const list = [run(9, "cancelled"), run(8, "failure"), run(7, "timed_out")];
  const completed = advanced(step(start, list, "completed"));
  expect(completed.pages).toBe(1);
  expect(completed.completions).toEqual([
    { runNumber: 9, runId: 70_009, attempt: 1, conclusion: "cancelled" },
    { runNumber: 7, runId: 70_007, attempt: 1, conclusion: "timed_out" },
  ]);
  expect(numbers(completed.matches)).toEqual([9, 7]);
  const failures = advanced(step(start, list, "failures"));
  expect(failures.completions).toEqual(completed.completions);
  expect(numbers(failures.matches)).toEqual([7]);
  expect(failures.cursor).toEqual(completed.cursor);
  expect(selectGithubWorkflowMatches(completed.matches, "once")).toEqual({
    count: 1,
    runs: [
      { runNumber: 7, runId: 70_007, attempt: 1, conclusion: "timed_out" },
    ],
  });
  expect(
    numbers(selectGithubWorkflowMatches(completed.matches, "continuous")!.runs),
  ).toEqual([9, 7]);
  // The same answer again, as after a restart that kept the cursor.
  const again = advanced(step(completed.cursor, list));
  expect([again.completions, again.matches]).toEqual([[], []]);
  expect(again.cursor).toEqual(completed.cursor);
  // A completion the filter skips is still consumed: never matched later.
  const skipped = advanced(
    step(again.cursor, [run(10, "success"), ...list], "failures"),
  );
  expect([numbers(skipped.completions), skipped.matches]).toEqual([[10], []]);
  expect(
    selectGithubWorkflowMatches(skipped.matches, "continuous"),
  ).toBeUndefined();
  expect(
    advanced(step(skipped.cursor, [run(10, "success"), ...list], "completed"))
      .completions,
  ).toEqual([]);
});

test("attempts: a retry counts once, a waiting retry is followed until it finishes, skipped attempts count once at the latest", () => {
  const list = [run(9, "cancelled"), run(8, "failure"), run(7, "timed_out")];
  const start = baseline(list);
  const retried = [
    run(9, "cancelled"),
    run(8, "startup_failure", 2),
    run(7, "timed_out"),
  ];
  for (const filter of ["failures", "completed"] as const) {
    const once = advanced(step(start, retried, filter));
    expect(once.matches).toEqual([
      {
        runNumber: 8,
        runId: 70_008,
        attempt: 2,
        conclusion: "startup_failure",
      },
    ]);
    expect(advanced(step(once.cursor, retried, filter)).completions).toEqual(
      [],
    );
  }
  const waiting = advanced(
    step(start, [
      run(9, "cancelled"),
      run(8, "waiting", 2),
      run(7, "timed_out"),
    ]),
  );
  expect(waiting.completions).toEqual([]);
  expect(waiting.cursor.page[1]).toEqual({
    runNumber: 8,
    runId: 70_008,
    nodeId: "WFR_8",
    attempt: 2,
    status: "waiting",
  });
  const done = advanced(
    step(
      waiting.cursor,
      [run(9, "cancelled"), run(8, "success", 2), run(7, "timed_out")],
      "failures",
    ),
  );
  expect([
    done.completions.map((c) => [c.runNumber, c.attempt, c.conclusion]),
    done.matches,
  ]).toEqual([[[8, 2, "success"]], []]);
  const third = advanced(
    step(start, [
      run(9, "cancelled"),
      run(8, "cancelled", 3),
      run(7, "timed_out"),
    ]),
  );
  expect(third.completions.map((c) => [c.runNumber, c.attempt])).toEqual([
    [8, 3],
  ]);
});

test("a run that goes back or changes identity is evidence, never a completion, and the cursor is kept", () => {
  const start = baseline([
    run(9, "cancelled"),
    run(8, "failure", 2),
    run(7, "waiting"),
  ]);
  const cases: [string, GithubWorkflowRun[]][] = [
    [
      "a lower attempt",
      [run(9, "cancelled"), run(8, "failure", 1), run(7, "waiting")],
    ],
    [
      "a finished attempt waiting again",
      [run(9, "cancelled"), run(8, "waiting", 2), run(7, "waiting")],
    ],
    [
      "the same attempt with another conclusion",
      [run(9, "cancelled"), run(8, "success", 2), run(7, "waiting")],
    ],
    [
      "a run ID under another number",
      [
        run(9, "cancelled"),
        { ...run(8, "failure", 2), runNumber: 6 },
        run(7, "waiting"),
      ],
    ],
    [
      "a known number under another run ID",
      [
        run(9, "cancelled"),
        { ...run(8, "failure", 2), runId: 1 },
        run(7, "waiting"),
      ],
    ],
    [
      "a known node under another run ID",
      [
        run(9, "cancelled"),
        run(8, "failure", 2),
        { ...run(7, "waiting"), nodeId: "WFR_9" },
      ],
    ],
    [
      "another node for a known run",
      [
        run(9, "cancelled"),
        { ...run(8, "failure", 2), nodeId: "WFR_x" },
        run(7, "waiting"),
      ],
    ],
  ];
  for (const [name, list] of cases)
    for (const filter of ["failures", "completed"] as const)
      expect([name, step(start, list, filter)]).toEqual([
        name,
        { kind: "error", error: "workflowEvidence" },
      ]);
});

test("continuity: new runs number consecutively down to the exact anchor; a hole, a missing anchor or a passed followed run is a gap", () => {
  const start = baseline([run(10, "success"), run(9, "waiting"), run(8)]);
  const gaps: [string, GithubWorkflowRun[]][] = [
    [
      "a hole among new runs",
      [run(13), run(11), run(10), run(9, "waiting"), run(8)],
    ],
    ["a hole above the anchor", [run(12), run(10), run(9, "waiting"), run(8)]],
    ["the anchor deleted", [run(11), run(9, "waiting"), run(8)]],
    ["the anchor deleted, nothing new", [run(9, "waiting"), run(8)]],
    ["the followed run deleted", [run(11), run(10), run(8)]],
    ["the followed run past the end", [run(11), run(10)]],
    ["an empty list", []],
  ];
  for (const [name, list] of gaps)
    expect([name, step(start, list)]).toEqual([
      name,
      { kind: "error", error: "workflowGap" },
    ]);
  // Older history may have holes; only new runs must connect.
  const holes = advanced(
    step(start, [run(11), run(10), run(9, "waiting"), run(5)]),
  );
  expect(numbers(holes.cursor.page)).toEqual([11, 10, 9, 5]);
});

test("a paused Watch catches up over two pages; a delayed completion of a run followed off the first page counts once, later", () => {
  const start = baseline([run(7, "waiting"), run(6)]);
  const caughtUp = [...span(157, 8, "failure"), run(7, "failure"), run(6)];
  expect(step(start, caughtUp, "completed", 1)).toEqual({ kind: "more" });
  const both = advanced(step(start, caughtUp, "failures"));
  expect(both.pages).toBe(2);
  expect(both.completions).toHaveLength(151);
  expect(selectGithubWorkflowMatches(both.matches, "continuous")).toEqual({
    count: 151,
    runs: [157, 156, 155].map((n) => ({
      runNumber: n,
      runId: 70_000 + n,
      attempt: 1,
      conclusion: "failure",
    })),
  });
  expect(
    numbers(selectGithubWorkflowMatches(both.matches, "once")!.runs),
  ).toEqual([7]);
  expect(numbers(both.cursor.page)).toEqual(numbers(span(157, 58)));
  expect(both.cursor.tracked).toEqual([]);
  expect(advanced(step(both.cursor, caughtUp)).completions).toEqual([]);

  // Followed off the first page: run 5 still waiting behind 120 new runs.
  const followed = advanced(
    step(baseline([run(5, "waiting")]), [...span(125, 6), run(5, "waiting")]),
  );
  expect(followed.cursor.tracked).toEqual([
    {
      runNumber: 5,
      runId: 70_005,
      nodeId: "WFR_5",
      attempt: 1,
      status: "waiting",
    },
  ]);
  expect(followed.completions).toHaveLength(120);
  const later = [...span(125, 6), run(5, "failure")];
  expect(step(followed.cursor, later, "completed", 1)).toEqual({
    kind: "more",
  });
  const delayed = advanced(step(followed.cursor, later));
  expect([
    delayed.pages,
    numbers(delayed.completions),
    delayed.cursor.tracked,
  ]).toEqual([2, [5], []]);
  expect(advanced(step(delayed.cursor, later)).completions).toEqual([]);
  // A followed run that disappears is a gap, passed or at the end.
  expect(step(followed.cursor, span(125, 6))).toEqual({
    kind: "error",
    error: "workflowGap",
  });
  expect(step(followed.cursor, [...span(125, 6), run(4)])).toEqual({
    kind: "error",
    error: "workflowGap",
  });
});

test("the anchor at position 100 needs one page, at 101 two; a retry counts at position 100 and not at 101 unless followed", () => {
  const anchor = baseline([run(1)]);
  const at100 = advanced(
    step(anchor, [...span(100, 2), run(1)], "completed", 1),
  );
  expect([
    at100.pages,
    at100.completions.length,
    at100.cursor.page.length,
  ]).toEqual([1, 99, 100]);
  const list101 = [...span(101, 2), run(1)];
  expect(step(anchor, list101, "completed", 1)).toEqual({ kind: "more" });
  const at101 = advanced(step(anchor, list101));
  expect([at101.pages, at101.completions.length]).toEqual([2, 100]);
  expect(numbers(at101.cursor.page)).toEqual(numbers(span(101, 2)));

  // A full page of completed runs and run 1 followed below it.
  const full = advanced(
    step(baseline([run(1, "waiting")]), [...span(101, 2), run(1, "waiting")]),
  ).cursor;
  expect([full.page.length, numbers(full.tracked)]).toEqual([100, [1]]);
  const retry100 = advanced(
    step(full, [...span(101, 3), run(2, "failure", 2), run(1, "waiting")]),
  );
  expect(retry100.completions.map((c) => [c.runNumber, c.attempt])).toEqual([
    [2, 2],
  ]);
  const retry101 = advanced(
    step(full, [
      run(102),
      ...span(101, 3),
      run(2, "failure", 2),
      run(1, "waiting"),
    ]),
  );
  expect(numbers(retry101.completions)).toEqual([102]);
  expect(numbers(retry101.cursor.page)).toEqual(numbers(span(102, 3)));
  expect(numbers(retry101.cursor.tracked)).toEqual([1]);
  // The followed run's retry counts wherever it is.
  const followedRetry = advanced(
    step(full, [run(102), ...span(101, 2), run(1, "failure", 2)]),
  );
  expect(
    followedRetry.completions.map((c) => [c.runNumber, c.attempt]),
  ).toEqual([
    [102, 1],
    [1, 2],
  ]);
});

test("a run followed at position 1,000 is reached; at 1,001 the Watch stops at the limit and keeps its place", () => {
  const start = baseline([run(1, "waiting")]);
  const reached = advanced(step(start, [...span(1_000, 2), run(1, "failure")]));
  expect([
    reached.pages,
    reached.completions.length,
    numbers(reached.matches).at(-1),
  ]).toEqual([10, 1_000, 1]);
  const stillWaiting = advanced(
    step(start, [...span(1_000, 2), run(1, "waiting")]),
  );
  expect([
    stillWaiting.cursor.page.length,
    numbers(stillWaiting.cursor.tracked),
  ]).toEqual([100, [1]]);
  expect(isGithubWorkflowCursor(stillWaiting.cursor)).toBe(true);
  expect(step(start, [...span(1_001, 2), run(1, "failure")])).toEqual({
    kind: "error",
    error: "workflowLimit",
  });
  // Shorter than ten pages and not yet ended: read on.
  expect(step(start, [...span(1_001, 2), run(1)], "completed", 9)).toEqual({
    kind: "more",
  });
});

test("an empty baseline takes every run up to the end of the list, at most 1,000", () => {
  const empty = baseline([]);
  expect(empty).toEqual({ page: [], tracked: [] });
  expect(advanced(step(empty, []))).toMatchObject({
    pages: 1,
    completions: [],
    cursor: empty,
  });
  const thousand = advanced(step(empty, span(1_000, 1, "failure"), "failures"));
  expect([thousand.pages, thousand.matches.length]).toEqual([10, 1_000]);
  expect(
    selectGithubWorkflowMatches(thousand.matches, "continuous"),
  ).toMatchObject({
    count: 1_000,
    runs: [{ runNumber: 1_000 }, { runNumber: 999 }, { runNumber: 998 }],
  });
  expect(selectGithubWorkflowMatches(thousand.matches, "once")).toMatchObject({
    count: 1,
    runs: [{ runNumber: 1 }],
  });
  expect(step(empty, span(1_001, 1))).toEqual({
    kind: "error",
    error: "workflowLimit",
  });
  expect(step(empty, span(250, 1), "completed", 2)).toEqual({ kind: "more" });
  expect(step(empty, [run(5), run(3)])).toEqual({
    kind: "error",
    error: "workflowGap",
  });
  const waiting = advanced(step(empty, [run(2, "waiting"), run(1)]));
  expect([
    numbers(waiting.completions),
    waiting.cursor.page[0]!.status,
  ]).toEqual([[1], "waiting"]);
});

test("old runs back on the first page after deletions are a silent baseline: their finish is consumed unmatched, only a later retry there counts, and they are never followed off the page", () => {
  const start = advanced(step(baseline([run(100)]), span(200, 100))).cursor;
  expect(numbers(start.page)).toEqual(numbers(span(200, 101)));
  // Runs 150 to 101 deleted: 100 to 51 return to the first page.
  const back = [
    ...span(200, 151),
    ...span(100, 61),
    run(60, "waiting"),
    ...span(59, 1),
  ];
  const silent = advanced(step(start, back));
  expect([silent.pages, silent.completions]).toEqual([1, []]);
  expect(silent.cursor.page.find((mark) => mark.runNumber === 60)).toEqual({
    runNumber: 60,
    runId: 70_060,
    nodeId: "WFR_60",
    attempt: 1,
    status: "waiting",
    suppressed: true,
  });
  expect(silent.cursor.tracked).toEqual([]);
  const finished = back.map((r) =>
    r.runNumber === 60 ? run(60, "failure") : r,
  );
  const consumed = advanced(step(silent.cursor, finished));
  expect(consumed.completions).toEqual([]);
  expect(
    consumed.cursor.page.find((mark) => mark.runNumber === 60)!.status,
  ).toBe("completed");
  const retried = back.map((r) =>
    r.runNumber === 60 ? run(60, "failure", 2) : r,
  );
  expect(
    advanced(step(silent.cursor, retried)).completions.map((c) => [
      c.runNumber,
      c.attempt,
    ]),
  ).toEqual([[60, 2]]);
  // Pushed off the first page while waiting: dropped, never followed.
  const pushed = advanced(step(silent.cursor, [...span(250, 201), ...back]));
  expect(pushed.pages).toBe(1);
  expect(pushed.cursor.tracked).toEqual([]);
  expect(pushed.cursor.page.some((mark) => mark.runNumber === 60)).toBe(false);
});

test("Watches over one scan each judge their own minimum prefix: a deeper page changes nothing for a shallower one, and without it the deeper one only asks for more", () => {
  const list = [
    run(160, "failure"),
    ...span(159, 6),
    run(5, "waiting"),
    run(4),
  ];
  const shallow = baseline([run(159), run(158)]);
  const deep = advanced(
    step(baseline([run(5, "waiting")]), span(5, 5, "waiting")),
  ).cursor;
  const onePage = step(shallow, list, "failures", 1);
  const twoPages = step(shallow, list, "failures", 2);
  expect(advanced(onePage).pages).toBe(1);
  expect(twoPages).toEqual(onePage);
  expect(numbers(advanced(onePage).matches)).toEqual([160]);
  expect(step(deep, list, "failures", 1)).toEqual({ kind: "more" });
  expect(advanced(step(deep, list, "failures", 2)).pages).toBe(2);
});

test("only a cursor whose invariants hold is accepted, and advancing any other throws", () => {
  const good = advanced(
    step(baseline([run(1, "waiting")]), [...span(101, 2), run(1, "waiting")]),
  ).cursor;
  expect(isGithubWorkflowCursor(good)).toBe(true);
  const mark = good.page[0]!;
  const bad: [string, unknown][] = [
    ["null", null],
    ["a list", []],
    ["an extra key", { ...good, extra: 1 }],
    ["no tracked", { page: good.page }],
    [
      "tracked beside a short page",
      { page: good.page.slice(1), tracked: good.tracked },
    ],
    [
      "a page of 101",
      { page: [run(200), ...good.page].map((r) => ({ ...r })), tracked: [] },
    ],
    ["ascending numbers", { page: [...good.page].reverse(), tracked: [] }],
    [
      "a duplicate run ID",
      { page: [mark, { ...good.page[1]!, runId: mark.runId }], tracked: [] },
    ],
    [
      "a duplicate node",
      { page: [mark, { ...good.page[1]!, nodeId: mark.nodeId }], tracked: [] },
    ],
    [
      "a completed tracked run",
      { page: good.page, tracked: [run(1, "failure")] },
    ],
    [
      "a suppressed tracked run",
      { page: good.page, tracked: [{ ...good.tracked[0]!, suppressed: true }] },
    ],
    [
      "a tracked run above the page",
      { page: good.page, tracked: [run(500, "waiting")] },
    ],
    [
      "an unknown conclusion",
      { page: [{ ...mark, conclusion: "won" }], tracked: [] },
    ],
    [
      "a waiting run with a conclusion",
      { page: [{ ...run(1, "waiting"), conclusion: "failure" }], tracked: [] },
    ],
    [
      "a completed suppressed run",
      { page: [{ ...mark, suppressed: true }], tracked: [] },
    ],
    [
      "suppressed false",
      { page: [{ ...run(1, "waiting"), suppressed: false }], tracked: [] },
    ],
    // Only a row below a reached anchor can be suppressed: never the anchor.
    [
      "a suppressed anchor",
      {
        page: [{ ...run(10, "waiting"), suppressed: true }, run(7)],
        tracked: [],
      },
    ],
    [
      "a page run ID past twelve digits",
      {
        page: good.page.map((other, at) =>
          at === 1 ? { ...other, runId: GITHUB_ACTIONS_RUN_ID_MAX + 1 } : other,
        ),
        tracked: good.tracked,
      },
    ],
    [
      "a tracked run ID past twelve digits",
      {
        page: good.page,
        tracked: [
          { ...good.tracked[0]!, runId: GITHUB_ACTIONS_RUN_ID_MAX + 1 },
        ],
      },
    ],
    ["attempt 0", { page: [{ ...mark, attempt: 0 }], tracked: [] }],
    ["an empty node", { page: [{ ...mark, nodeId: "" }], tracked: [] }],
    ["an extra mark key", { page: [{ ...mark, name: "x" }], tracked: [] }],
    [
      "more than 1,000 runs",
      { page: span(2_000, 1_901), tracked: span(1_900, 999, "waiting") },
    ],
  ];
  expect(
    bad
      .filter(([, value]) => isGithubWorkflowCursor(value))
      .map(([name]) => name),
  ).toEqual([]);
  for (const [name, value] of bad) {
    expect([name, isGithubWorkflowCursor(value)]).toEqual([name, false]);
    expect(() =>
      advanceGithubWorkflowCursor(
        value as GithubWorkflowCursor,
        scan([]),
        "completed",
      ),
    ).toThrow(TypeError);
  }
  expect(
    isGithubWorkflowCursor({
      page: span(2_000, 1_901),
      tracked: span(1_900, 1_001, "waiting"),
    }),
  ).toBe(true);
  // The largest run ID a run answer proves is kept, on the page and tracked.
  expect(
    isGithubWorkflowCursor({
      page: [
        mark,
        ...good.page.slice(1, -1),
        { ...good.page.at(-1)!, runId: GITHUB_ACTIONS_RUN_ID_MAX },
      ],
      tracked: [{ ...good.tracked[0]!, runId: GITHUB_ACTIONS_RUN_ID_MAX - 1 }],
    }),
  ).toBe(true);
});

test("a damaged cursor never stands in for progress: a suppressed anchor would skip its own completion and is refused before any advance; suppression below the anchor stays valid", () => {
  const start = baseline([run(10, "waiting"), run(7)]);
  const later = [run(11, "failure"), run(10, "failure")];
  expect(numbers(advanced(step(start, later)).matches)).toEqual([11, 10]);
  const damaged = {
    page: [{ ...start.page[0]!, suppressed: true as const }, start.page[1]!],
    tracked: [],
  };
  // Accepted, it would match 11 alone and lose 10's completion for good.
  expect(
    isGithubWorkflowCursor(damaged)
      ? numbers(advanced(step(damaged, later)).matches)
      : "refused",
  ).toBe("refused");
  expect(() => step(damaged, later)).toThrow(TypeError);
  // A suppressed run below a reached anchor is legitimate, and so are its
  // later finish (consumed unmatched) and its retry (counted).
  const below = advanced(
    step(baseline([run(10, "waiting"), run(7)]), [
      run(11, "failure"),
      run(10, "waiting"),
      run(8, "waiting"),
      run(7),
    ]),
  ).cursor;
  expect(
    below.page.map(
      (mark) => mark.status === "waiting" && mark.suppressed === true,
    ),
  ).toEqual([false, false, true, false]);
  expect(isGithubWorkflowCursor(below)).toBe(true);
  const finished = advanced(
    step(below, [
      run(11, "failure"),
      run(10, "failure"),
      run(8, "failure"),
      run(7),
    ]),
  );
  expect(numbers(finished.matches)).toEqual([10]);
  const retried = advanced(
    step(below, [
      run(11, "failure"),
      run(10, "waiting"),
      run(8, "failure", 2),
      run(7),
    ]),
  );
  expect(retried.matches.map((m) => [m.runNumber, m.attempt])).toEqual([
    [8, 2],
  ]);
});

test("a selection is a fresh copy, Once the lowest run number whatever the order", () => {
  const matches = [run(3, "failure"), run(9, "failure"), run(5, "failure")].map(
    (r) => ({
      runNumber: r.runNumber,
      runId: r.runId,
      attempt: r.attempt,
      conclusion: "failure" as const,
    }),
  );
  const continuous = selectGithubWorkflowMatches(matches, "continuous")!;
  expect([continuous.count, numbers(continuous.runs)]).toEqual([3, [9, 5, 3]]);
  continuous.runs[0]!.runNumber = 1;
  expect(numbers(matches)).toEqual([3, 9, 5]);
  expect(selectGithubWorkflowMatches(matches, "once")).toEqual({
    count: 1,
    runs: [matches[0]],
  });
  expect(selectGithubWorkflowMatches([], "once")).toBeUndefined();
});
