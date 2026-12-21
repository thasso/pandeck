/**
 * The state evidence of one GitHub issue: one repository-rooted metadata
 * document the edge forwards as an ordinary repository read, and an answer
 * that counts only as a literal issue of exactly that number in exactly
 * that repository with a literal state. Synthetic answers only, in the
 * shapes the protocol validation measured.
 */
import { expect, test } from "vitest";
import {
  decodeGithubApiRequest,
  encodeClientMessage,
} from "./gateway/clientMethods.ts";
import { matchGithubApi } from "./gateway/githubApi.ts";
import {
  GITHUB_ISSUE_STATE,
  GithubIssueRefusal,
  githubIssueObservation,
  githubIssueRefuse,
} from "./githubIssueEvidence.ts";
import { githubGraphqlDataOr } from "./githubThreadResolutionEvidence.ts";

const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
const TARGET = { owner: "acme", repo: "web", number: 26_242 };
const NODE = "I_kwDOAbc123_issue+/=-";

/** The issue node as GitHub shapes it. */
const issueNode = (over: Record<string, unknown> = {}) => ({
  __typename: "Issue",
  id: NODE,
  number: TARGET.number,
  state: "OPEN",
  repository: { nameWithOwner: "acme/web" },
  ...over,
});

/** An answer's `data` as GitHub shapes it for an issue. */
function issueData(
  over: Record<string, unknown> = {},
  root = "acme/web",
): Record<string, unknown> {
  return {
    repository: { nameWithOwner: root, issueOrPullRequest: issueNode(over) },
  };
}

/** The refusal kind `run` throws, after checking it carries no GitHub text. */
function refusal(run: () => unknown): GithubIssueRefusal["kind"] {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(GithubIssueRefusal);
    expect((err as Error).message).not.toContain(SENTINEL);
    return (err as GithubIssueRefusal).kind;
  }
  throw new Error("expected a GithubIssueRefusal");
}

test("the document: exactly the measured metadata query, an ordinary repository read at the edge with exactly owner, name and number; no text, link, author, label or timeline field", () => {
  expect(GITHUB_ISSUE_STATE).toBe(
    "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){nameWithOwner issueOrPullRequest(number:$number){__typename ... on Issue{id number state repository{nameWithOwner}}}}}",
  );
  const edgeId = (variables: Record<string, unknown>) =>
    matchGithubApi(
      decodeGithubApiRequest(
        encodeClientMessage({
          method: "POST",
          path: "/graphql",
          query: {},
          body: { query: GITHUB_ISSUE_STATE, variables },
        }),
      ),
    )?.id;
  for (const number of [1, 7, 2_147_483_647])
    expect(edgeId({ owner: "acme", name: "web", number })).toBe(
      "graphql.query",
    );
  // A pull request's fragment selects nothing; nothing but metadata is asked.
  expect(GITHUB_ISSUE_STATE).not.toMatch(/\bon PullRequest\b/);
  for (const field of [
    "title",
    "body",
    "bodyText",
    "url",
    "author",
    "login",
    "labels",
    "comments",
    "timelineItems",
    "stateReason",
    "closedAt",
  ])
    expect(GITHUB_ISSUE_STATE).not.toMatch(new RegExp(`\\b${field}\\b`));
});

test("an open and a closed issue: exactly that number and node ID, the state lowercased; repository names compare ignoring ASCII case", () => {
  expect(githubIssueObservation(issueData(), TARGET)).toEqual({
    number: TARGET.number,
    nodeId: NODE,
    state: "open",
  });
  expect(
    githubIssueObservation(
      issueData({
        state: "CLOSED",
        repository: { nameWithOwner: "ACME/Web" },
      }),
      TARGET,
    ),
  ).toEqual({ number: TARGET.number, nodeId: NODE, state: "closed" });
  expect(
    githubIssueObservation(issueData({}, "Acme/WEB"), {
      ...TARGET,
      owner: "ACME",
    }).state,
  ).toBe("open");
  // Only what the observation is: no extra field GitHub sent survives.
  expect(
    Object.keys(
      githubIssueObservation(
        issueData({ title: SENTINEL, extra: SENTINEL }),
        TARGET,
      ),
    ),
  ).toEqual(["number", "nodeId", "state"]);
});

test("a pull request of that number is its own refusal, never an issue; one of another repository proves nothing", () => {
  const pull = (root = "acme/web") => ({
    repository: {
      nameWithOwner: root,
      issueOrPullRequest: { __typename: "PullRequest" },
    },
  });
  expect(refusal(() => githubIssueObservation(pull(), TARGET))).toBe(
    "pullRequest",
  );
  expect(refusal(() => githubIssueObservation(pull("acme/api"), TARGET))).toBe(
    "evidence",
  );
  // A pull request answer carrying issue fields is still a pull request.
  expect(
    refusal(() =>
      githubIssueObservation(
        issueData({ __typename: "PullRequest", state: "CLOSED" }),
        TARGET,
      ),
    ),
  ).toBe("pullRequest");
});

test("anything that is not exactly that issue with a literal state proves nothing: never closed by default, never another repository's or number's issue", () => {
  const malformed: [string, Record<string, unknown>][] = [
    ["another root repository", issueData({}, "acme/api")],
    ["another owner", issueData({}, "other/web")],
    ["a moved issue", issueData({ repository: { nameWithOwner: "acme/new" } })],
    ["no root name", { repository: { issueOrPullRequest: issueNode() } }],
    ["a missing issue repository", issueData({ repository: null })],
    ["an issue repository list", issueData({ repository: ["acme/web"] })],
    [
      "a numeric repository name",
      issueData({ repository: { nameWithOwner: 7 } }),
    ],
    ["another number", issueData({ number: TARGET.number + 1 })],
    ["a string number", issueData({ number: String(TARGET.number) })],
    ["a missing number", issueData({ number: undefined })],
    ["a lowercase state", issueData({ state: "open" })],
    ["a merged state", issueData({ state: "MERGED" })],
    ["a null state", issueData({ state: null })],
    ["a missing state", issueData({ state: undefined })],
    ["a boolean state", issueData({ state: true })],
    ["an empty node ID", issueData({ id: "" })],
    ["a node ID with a space", issueData({ id: "I_kw DO" })],
    ["a node ID with a newline", issueData({ id: `${NODE}\n` })],
    ["an oversized node ID", issueData({ id: "I".repeat(257) })],
    ["a numeric node ID", issueData({ id: 7 })],
    ["a missing node ID", issueData({ id: undefined })],
    ["another type", issueData({ __typename: "Discussion" })],
    ["a missing type", issueData({ __typename: undefined })],
    ["a lowercase type", issueData({ __typename: "issue" })],
  ];
  const containers: [string, Record<string, unknown>][] = [
    ["no repository", {}],
    ["a null repository", { repository: null }],
    ["a repository list", { repository: [] }],
    [
      "a null node",
      { repository: { nameWithOwner: "acme/web", issueOrPullRequest: null } },
    ],
    ["no node", { repository: { nameWithOwner: "acme/web" } }],
    [
      "a node list",
      { repository: { nameWithOwner: "acme/web", issueOrPullRequest: [] } },
    ],
  ];
  const outcomes = [...malformed, ...containers].map(([name, data]) => [
    name,
    refusal(() => githubIssueObservation(data, TARGET)),
  ]);
  expect(outcomes).toEqual(
    [...malformed, ...containers].map(([name]) => [name, "evidence"]),
  );
  // An invalid requested number proves nothing either.
  for (const number of [0, -1, 1.5, 2_147_483_648, Number.NaN])
    expect(
      refusal(() =>
        githubIssueObservation(issueData({ number }), { ...TARGET, number }),
      ),
    ).toBe("evidence");
});

test("the envelope: any errors count for nothing, partial data included; a rate limit is throttled with the answer's own hint; no data is evidence", () => {
  const read = (body: unknown, exhausted = false, retryAt?: number) =>
    githubIssueObservation(
      githubGraphqlDataOr(body, exhausted, retryAt, githubIssueRefuse),
      TARGET,
    );
  expect(read({ data: issueData() }).state).toBe("open");
  const kinds: [unknown, boolean, GithubIssueRefusal["kind"]][] = [
    [{ data: issueData(), errors: [{ message: SENTINEL }] }, false, "evidence"],
    [
      {
        data: { repository: null },
        errors: [{ type: "NOT_FOUND", message: SENTINEL }],
      },
      false,
      "evidence",
    ],
    [{ data: issueData(), errors: [] }, false, "evidence"],
    [{ data: null }, false, "evidence"],
    [{}, false, "evidence"],
    [[issueData()], false, "evidence"],
    [SENTINEL, false, "evidence"],
    [
      { data: issueData(), errors: [{ type: "RATE_LIMITED", message: "x" }] },
      false,
      "throttled",
    ],
    [{ errors: [{ message: "API rate limit exceeded" }] }, false, "throttled"],
    [{ errors: [{ message: SENTINEL }] }, true, "throttled"],
  ];
  for (const [body, exhausted, kind] of kinds)
    expect([body, refusal(() => read(body, exhausted))]).toEqual([body, kind]);
  let limited: unknown;
  try {
    read({ errors: [{ type: "RATE_LIMITED" }] }, false, 1_234);
  } catch (err) {
    limited = err;
  }
  expect(limited).toBeInstanceOf(GithubIssueRefusal);
  expect([
    (limited as GithubIssueRefusal).kind,
    (limited as GithubIssueRefusal).retryAt,
  ]).toEqual(["throttled", 1_234]);
});

test("repository names fold ASCII letters only: a Unicode character that lowercases to an ASCII one never names the repository", () => {
  const target = { owner: "kit", repo: "web", number: TARGET.number };
  const kelvin = "\u212A"; // KELVIN SIGN, `k` under full Unicode lowercasing
  expect(`${kelvin}it/web`.toLowerCase()).toBe("kit/web");
  const own = (name: string) => ({ repository: { nameWithOwner: name } });
  expect(
    githubIssueObservation(issueData(own("KIT/Web"), "Kit/WEB"), target).state,
  ).toBe("open");
  expect(
    refusal(() =>
      githubIssueObservation(
        issueData(own("kit/web"), `${kelvin}it/web`),
        target,
      ),
    ),
  ).toBe("evidence");
  expect(
    refusal(() =>
      githubIssueObservation(
        issueData(own(`${kelvin}it/web`), "kit/web"),
        target,
      ),
    ),
  ).toBe("evidence");
});
