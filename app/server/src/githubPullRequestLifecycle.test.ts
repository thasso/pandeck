/**
 * The lifecycle state is read only from a complete, consistent answer for
 * exactly the pull request asked for: `open,false,null`, `closed,false,null`
 * or `closed,true,<timestamp>`, same number, same base repository ignoring
 * case, a bounded node ID. Everything else is refused, never defaulted.
 */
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
