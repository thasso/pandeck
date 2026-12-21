/**
 * The lifecycle state is read only from a complete, consistent answer for
 * exactly the pull request asked for: `open,false,null`, `closed,false,null`
 * or `closed,true,<timestamp>`, same number, same base repository ignoring
 * case, a bounded node ID. Everything else is refused, never defaulted.
 */
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import {
  GithubLifecycleRefusal,
  parseGithubPullRequestLifecycle,
} from "./githubPullRequestLifecycle.ts";

const expected = { owner: "acme", repo: "web", number: 7 };

function pull(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 7,
    node_id: "PR_kwDOAbc123",
    state: "open",
    merged: false,
    merged_at: null,
    title: "SECRET-TITLE",
    body: "SECRET-BODY",
    html_url: "https://elsewhere.example/acme/web/pull/7",
    merge_commit_sha: "0123456789abcdef0123456789abcdef01234567",
    base: { repo: { full_name: "Acme/Web" } },
    ...over,
  };
}

test("the three consistent answers prove open, closed and merged, keeping only the minimal projection", () => {
  expect(parseGithubPullRequestLifecycle(pull(), expected)).toEqual({
    number: 7,
    nodeId: "PR_kwDOAbc123",
    state: "open",
  });
  expect(
    parseGithubPullRequestLifecycle(pull({ state: "closed" }), expected),
  ).toEqual({ number: 7, nodeId: "PR_kwDOAbc123", state: "closed" });
  expect(
    parseGithubPullRequestLifecycle(
      pull({
        state: "closed",
        merged: true,
        merged_at: "2026-12-01T10:20:30Z",
      }),
      expected,
    ),
  ).toEqual({
    number: 7,
    nodeId: "PR_kwDOAbc123",
    state: "merged",
    mergedAt: Date.parse("2026-12-01T10:20:30Z"),
  });
});

test.each<[string, unknown]>([
  [
    "open but merged",
    pull({ merged: true, merged_at: "2026-12-01T10:20:30Z" }),
  ],
  ["merged without a time", pull({ state: "closed", merged: true })],
  [
    "closed unmerged with a merge time",
    pull({ state: "closed", merged_at: "2026-12-01T10:20:30Z" }),
  ],
  ["open with a merge time", pull({ merged_at: "2026-12-01T10:20:30Z" })],
  ["no merged flag", pull({ merged: undefined })],
  ["merged as a string", pull({ merged: "false" })],
  [
    "no merged_at field",
    (() => {
      const p = pull();
      delete p.merged_at;
      return p;
    })(),
  ],
  ["a state GitHub doesn't answer", pull({ state: "merged" })],
  [
    "an unparsable merge time",
    pull({ state: "closed", merged: true, merged_at: "yesterday" }),
  ],
  [
    "an impossible merge time",
    pull({ state: "closed", merged: true, merged_at: "2026-13-45T99:99:99Z" }),
  ],
  ["another number", pull({ number: 8 })],
  ["the number as a string", pull({ number: "7" })],
  [
    "another base repository",
    pull({ base: { repo: { full_name: "acme/api" } } }),
  ],
  ["a fork's name", pull({ base: { repo: { full_name: "other/web" } } })],
  ["no base repository", pull({ base: { repo: null } })],
  ["no base", pull({ base: undefined })],
  ["no node ID", pull({ node_id: undefined })],
  ["an empty node ID", pull({ node_id: "" })],
  ["an unbounded node ID", pull({ node_id: "x".repeat(129) })],
  ["a node ID with spaces", pull({ node_id: "PR 1" })],
  ["a list", [pull()]],
  ["null", null],
  ["a string", "open"],
])("refuses %s", (_name, data) => {
  let thrown: unknown;
  try {
    parseGithubPullRequestLifecycle(data, expected);
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(GithubLifecycleRefusal);
  expect((thrown as GithubLifecycleRefusal).kind).toBe("evidence");
  expect(String((thrown as Error).message)).not.toMatch(/SECRET|elsewhere/);
});

test.each([
  "2026-02-29T04:30:00Z",
  "2025-02-29T00:00:00Z",
  "2100-02-29T00:00:00Z",
  "2026-04-31T12:00:00Z",
  "2026-00-10T12:00:00Z",
  "2026-12-00T12:00:00Z",
  "2026-12-01T24:00:00Z",
  "2026-12-01T23:60:00Z",
  "2026-12-01T23:59:60Z",
])("refuses the impossible merge time %s rather than normalizing it", (at) => {
  expect(() =>
    parseGithubPullRequestLifecycle(
      pull({ state: "closed", merged: true, merged_at: at }),
      expected,
    ),
  ).toThrow(GithubLifecycleRefusal);
});

test.each([
  ["2024-02-29T23:59:59Z", Date.UTC(2024, 1, 29, 23, 59, 59)],
  ["2000-02-29T00:00:00Z", Date.UTC(2000, 1, 29)],
  ["2026-12-31T23:59:59.5Z", Date.UTC(2026, 11, 31, 23, 59, 59, 500)],
  ["2026-01-01T00:00:00.123456Z", Date.UTC(2026, 0, 1, 0, 0, 0, 123)],
])("keeps the valid merge time %s", (at, ms) => {
  expect(
    parseGithubPullRequestLifecycle(
      pull({ state: "closed", merged: true, merged_at: at }),
      expected,
    ).mergedAt,
  ).toBe(ms);
});

const HEAD = "0123456789ABCDEF0123456789abcdef01234567";

test("an open answer carries its full head SHA, lowercased, from the same answer; closed and merged ones never do", () => {
  const head = {
    sha: HEAD,
    ref: "SECRET-BRANCH",
    repo: { full_name: "fork/web" },
  };
  expect(parseGithubPullRequestLifecycle(pull({ head }), expected)).toEqual({
    number: 7,
    nodeId: "PR_kwDOAbc123",
    state: "open",
    headSha: HEAD.toLowerCase(),
  });
  expect(
    parseGithubPullRequestLifecycle(pull({ head, state: "closed" }), expected),
  ).toEqual({ number: 7, nodeId: "PR_kwDOAbc123", state: "closed" });
  expect(
    parseGithubPullRequestLifecycle(
      pull({
        head,
        state: "closed",
        merged: true,
        merged_at: "2026-12-01T10:20:30Z",
      }),
      expected,
    ).headSha,
  ).toBeUndefined();
});

test.each<[string, unknown]>([
  ["no head", undefined],
  ["a null head", null],
  ["a head without a SHA", { ref: "main" }],
  ["a short SHA", { sha: HEAD.slice(0, 7) }],
  ["a branch name", { sha: "main" }],
  ["a 41-character SHA", { sha: `${HEAD}0` }],
  ["a SHA-256 commit", { sha: HEAD.repeat(2).slice(0, 64) }],
  ["a numeric SHA", { sha: 1234 }],
])(
  "an open answer with %s still proves the lifecycle, without a head",
  (_name, head) => {
    const state = parseGithubPullRequestLifecycle(pull({ head }), expected);
    expect(state).toEqual({
      number: 7,
      nodeId: "PR_kwDOAbc123",
      state: "open",
    });
  },
);

/** The base branch key a conflict observation keeps: never the name. */
const keyOf = (ref: string) => createHash("sha256").update(ref).digest("hex");

test.each([true, false, null])(
  "an open answer with a head, a base branch and mergeable %s carries that verdict and only a key of the branch",
  (mergeable) => {
    const state = parseGithubPullRequestLifecycle(
      pull({
        head: { sha: HEAD, ref: "SECRET-BRANCH" },
        base: {
          ref: "SECRET-BASE",
          sha: "f".repeat(40),
          repo: { full_name: "Acme/Web" },
        },
        mergeable,
        mergeable_state: "dirty",
      }),
      expected,
    );
    expect(state).toEqual({
      number: 7,
      nodeId: "PR_kwDOAbc123",
      state: "open",
      headSha: HEAD.toLowerCase(),
      mergeability: { mergeable, baseKey: keyOf("SECRET-BASE") },
    });
    expect(JSON.stringify(state)).not.toMatch(/SECRET|dirty|ffff/);
  },
);

test("the base branch key is case-sensitive and ignores the base commit", () => {
  const read = (ref: string, sha: string) =>
    parseGithubPullRequestLifecycle(
      pull({
        head: { sha: HEAD },
        base: { ref, sha, repo: { full_name: "acme/web" } },
        mergeable: false,
      }),
      expected,
    ).mergeability?.baseKey;
  expect(read("main", "a".repeat(40))).toBe(read("main", "b".repeat(40)));
  expect(read("main", "a".repeat(40))).not.toBe(read("Main", "a".repeat(40)));
  expect(read("release/1", "a".repeat(40))).toBe(keyOf("release/1"));
});

test.each<[string, Record<string, unknown>]>([
  ["no mergeable field", { mergeable: undefined }],
  ["a string mergeable", { mergeable: "false" }],
  ["a numeric mergeable", { mergeable: 0 }],
  ["no base branch", { base: { repo: { full_name: "acme/web" } } }],
  ["an empty base branch", { baseRef: "" }],
  ["a base branch with surrounding whitespace", { baseRef: " main" }],
  ["a base branch with a control character", { baseRef: "ma\u0000in" }],
  ["a base branch with a newline", { baseRef: "main\n" }],
  ["an unbounded base branch", { baseRef: "b".repeat(256) }],
  ["a numeric base branch", { baseRef: 7 }],
  ["no head", { head: undefined }],
  ["a short head", { head: { sha: HEAD.slice(0, 7) } }],
])(
  "an open answer with %s still proves the lifecycle, without conflict evidence",
  (_name, over) => {
    const { baseRef, ...rest } = over;
    const answer = pull({
      head: { sha: HEAD },
      base: {
        ref: Object.hasOwn(over, "baseRef") ? baseRef : "main",
        repo: { full_name: "acme/web" },
      },
      mergeable: false,
      ...rest,
    });
    if (Object.hasOwn(over, "mergeable") && over.mergeable === undefined)
      delete answer.mergeable;
    const state = parseGithubPullRequestLifecycle(answer, expected);
    expect(state.state).toBe("open");
    expect(state.mergeability).toBeUndefined();
    expect(state.headSha).toBe(
      Object.hasOwn(over, "head") ? undefined : HEAD.toLowerCase(),
    );
  },
);

test("closed and merged answers never carry conflict evidence", () => {
  const extra = {
    head: { sha: HEAD },
    base: { ref: "main", repo: { full_name: "acme/web" } },
    mergeable: false,
  };
  expect(
    parseGithubPullRequestLifecycle(
      pull({ ...extra, state: "closed" }),
      expected,
    ),
  ).toEqual({ number: 7, nodeId: "PR_kwDOAbc123", state: "closed" });
  expect(
    parseGithubPullRequestLifecycle(
      pull({
        ...extra,
        state: "closed",
        merged: true,
        merged_at: "2026-12-01T10:20:30Z",
      }),
      expected,
    ).mergeability,
  ).toBeUndefined();
});

const RESULT = "C0FFEE00".repeat(5);
/** A merged answer with every part the landed-commit evidence rests on. */
function mergedPull(over: Record<string, unknown> = {}) {
  return pull({
    state: "closed",
    merged: true,
    merged_at: "2026-12-01T10:20:30Z",
    merge_commit_sha: RESULT,
    head: { sha: HEAD, ref: "SECRET-BRANCH" },
    base: {
      ref: "main",
      sha: "f".repeat(40),
      repo: { id: 4242, full_name: "Acme/Web" },
    },
    ...over,
  });
}

test("a merged answer carries its landed commit, head, base repository ID and only a key of the base branch", () => {
  const state = parseGithubPullRequestLifecycle(mergedPull(), expected);
  expect(state).toEqual({
    number: 7,
    nodeId: "PR_kwDOAbc123",
    state: "merged",
    mergedAt: Date.parse("2026-12-01T10:20:30Z"),
    mergedResult: {
      commitSha: RESULT.toLowerCase(),
      headSha: HEAD.toLowerCase(),
      baseRepositoryId: 4242,
      baseKey: keyOf("main"),
    },
  });
  expect(state.headSha).toBeUndefined();
  expect(state.mergeability).toBeUndefined();
  expect(JSON.stringify(state)).not.toMatch(/SECRET|ffff|"main"/);
});

test("open and closed answers never carry a landed commit, even with a test merge SHA", () => {
  for (const state of ["open", "closed"])
    expect(
      parseGithubPullRequestLifecycle(
        mergedPull({ state, merged: false, merged_at: null }),
        expected,
      ).mergedResult,
    ).toBeUndefined();
});

test.each<[string, Record<string, unknown>]>([
  ["no merge commit", { merge_commit_sha: null }],
  ["a short merge commit", { merge_commit_sha: RESULT.slice(0, 12) }],
  ["an all-zero merge commit", { merge_commit_sha: "0".repeat(40) }],
  ["a numeric merge commit", { merge_commit_sha: 1234 }],
  ["no head", { head: null }],
  ["a short head", { head: { sha: HEAD.slice(0, 7) } }],
  ["an all-zero head", { head: { sha: "0".repeat(40) } }],
  [
    "no base repository ID",
    { base: { ref: "main", repo: { full_name: "acme/web" } } },
  ],
  [
    "a string base repository ID",
    { base: { ref: "main", repo: { id: "4242", full_name: "acme/web" } } },
  ],
  [
    "a zero base repository ID",
    { base: { ref: "main", repo: { id: 0, full_name: "acme/web" } } },
  ],
  [
    "an unsafe base repository ID",
    {
      base: {
        ref: "main",
        repo: { id: Number.MAX_SAFE_INTEGER + 1, full_name: "acme/web" },
      },
    },
  ],
  ["no base branch", { base: { repo: { id: 4242, full_name: "acme/web" } } }],
  [
    "a base branch with edge space",
    { base: { ref: " main", repo: { id: 4242, full_name: "acme/web" } } },
  ],
])(
  "a merged answer with %s still proves the merge, without a landed commit",
  (_name, over) => {
    const state = parseGithubPullRequestLifecycle(mergedPull(over), expected);
    expect(state.state).toBe("merged");
    expect(state.mergedResult).toBeUndefined();
  },
);
