/**
 * A workflow run's identity and completion are read only from an answer that
 * proves exactly the run and repository asked for. Every completed outcome
 * maps to a fixed label, a later lowercase token to `other` and an explicit
 * null to `unavailable`; anything missing, malformed, contradictory or
 * unknown is refused, never defaulted. Nothing but the IDs, attempt, status
 * and label is kept. Expected results are written by hand.
 */
import { expect, test } from "vitest";
import {
  GithubActionsRunRefusal,
  assertGithubActionsRunLocator,
  isGithubActionsRunId,
  isGithubActionsRunPins,
  isSameGithubActionsRun,
  parseGithubActionsRun,
} from "./githubActionsRunEvidence.ts";

const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
const RUN_NODE = "WFR_kwLOAbCdEf8AAAAL8d2xKw";
const REPO_NODE = "R_kgDOAbCdEf";
const expected = { owner: "Acme", repo: "Web.app", runId: 51288089270 };

/** A whole answer for `acme/web.app` run 51288089270, attempt 2. */
function answer(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 51288089270,
    node_id: RUN_NODE,
    name: SENTINEL,
    display_title: SENTINEL,
    head_branch: SENTINEL,
    head_sha: "0123456789abcdef0123456789abcdef01234567",
    event: "push",
    status: "completed",
    conclusion: "failure",
    run_attempt: 2,
    html_url: "https://github.com/acme/web.app/actions/runs/51288089270",
    url: `https://elsewhere.example/${SENTINEL}`,
    actor: { login: SENTINEL, id: 9 },
    repository: {
      id: 41,
      node_id: REPO_NODE,
      full_name: "acme/web.app",
      html_url: `https://elsewhere.example/${SENTINEL}`,
    },
    head_repository: {
      id: 99,
      node_id: "R_fork",
      full_name: "fork/web.app",
    },
    ...over,
  };
}

const identity = {
  runId: 51288089270,
  nodeId: RUN_NODE,
  repositoryId: 41,
  repositoryNodeId: REPO_NODE,
  attempt: 2,
};

function refusal(run: () => unknown): GithubActionsRunRefusal {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(GithubActionsRunRefusal);
    const error = err as GithubActionsRunRefusal;
    expect(error.message).not.toContain(SENTINEL);
    return error;
  }
  throw new Error("expected a GithubActionsRunRefusal");
}

test("a completed run keeps only its IDs, attempt, status and fixed label; the fork's head repository and every text are ignored", () => {
  const run = parseGithubActionsRun(answer(), expected);
  expect(run).toEqual({
    runId: 51288089270,
    nodeId: "WFR_kwLOAbCdEf8AAAAL8d2xKw",
    repositoryId: 41,
    repositoryNodeId: "R_kgDOAbCdEf",
    attempt: 2,
    status: "completed",
    conclusion: "failure",
  });
  expect(JSON.stringify(run)).not.toContain(SENTINEL);
  expect(JSON.stringify(run)).not.toContain("fork");
});

test.each([
  ["success", "success"],
  ["failure", "failure"],
  ["cancelled", "cancelled"],
  ["timed_out", "timed_out"],
  ["action_required", "action_required"],
  ["neutral", "neutral"],
  ["skipped", "skipped"],
  ["stale", "stale"],
  ["startup_failure", "startup_failure"],
  ["a later token", "other"],
  ["a later token at 64 characters", "other"],
  ["an explicit null", "unavailable"],
] as const)("completed with %s concludes as %s", (name, label) => {
  const conclusion =
    name === "a later token"
      ? "deferred_2"
      : name === "a later token at 64 characters"
        ? `x${"a".repeat(63)}`
        : name === "an explicit null"
          ? null
          : name;
  expect(parseGithubActionsRun(answer({ conclusion }), expected)).toEqual({
    ...identity,
    status: "completed",
    conclusion: label,
  });
});

test.each(["queued", "in_progress", "requested", "waiting", "pending"])(
  "%s with a null conclusion is waiting, with its attempt",
  (status) => {
    expect(
      parseGithubActionsRun(
        answer({ status, conclusion: null, run_attempt: 3 }),
        expected,
      ),
    ).toEqual({ ...identity, attempt: 3, status: "waiting" });
  },
);

test("a missing conclusion, a waiting run with one, an unknown or missing status and a malformed conclusion are each refused as evidence", () => {
  const { conclusion: _dropped, ...noConclusion } = answer();
  const cases: [string, unknown][] = [
    ["no conclusion field", noConclusion],
    [
      "no conclusion field while waiting",
      (({ conclusion: _c, ...rest }) => rest)(
        answer({ status: "queued" }) as { conclusion: unknown },
      ),
    ],
    ["in_progress with a conclusion", answer({ status: "in_progress" })],
    [
      "queued with an empty conclusion",
      answer({ status: "queued", conclusion: "" }),
    ],
    ["an unknown status", answer({ status: "paused", conclusion: null })],
    ["a status filter value", answer({ status: "success" })],
    ["status in upper case", answer({ status: "COMPLETED" })],
    ["no status", answer({ status: undefined })],
    ["a null status", answer({ status: null })],
    ["a conclusion in upper case", answer({ conclusion: "SUCCESS" })],
    ["a conclusion with a space", answer({ conclusion: "timed out" })],
    ["a conclusion starting with a digit", answer({ conclusion: "1x" })],
    ["a 65-character token", answer({ conclusion: `x${"a".repeat(64)}` })],
    ["an empty conclusion", answer({ conclusion: "" })],
    ["a numeric conclusion", answer({ conclusion: 0 })],
    ["a boolean conclusion", answer({ conclusion: false })],
    ["an object conclusion", answer({ conclusion: { SENTINEL } })],
    ["a seeded conclusion", answer({ conclusion: SENTINEL })],
  ];
  for (const [name, data] of cases)
    expect([
      name,
      refusal(() => parseGithubActionsRun(data, expected)).kind,
    ]).toEqual([name, "evidence"]);
});

test("the answer must be this run in this repository: another ID, path, link or shape is refused as evidence, never retargeted", () => {
  const repo = (over: Record<string, unknown>) => ({
    repository: { ...(answer().repository as object), ...over },
  });
  const cases: [string, unknown][] = [
    ["null", null],
    ["an array", [answer()]],
    ["text", "completed"],
    ["another run ID", answer({ id: 51288089271 })],
    ["the run ID as text", answer({ id: "51288089270" })],
    ["no run ID", answer({ id: undefined })],
    ["another repository", answer(repo({ full_name: "acme/api" }))],
    ["another owner", answer(repo({ full_name: "other/web.app" }))],
    ["the fork's name", answer(repo({ full_name: "fork/web.app" }))],
    ["no repository", answer({ repository: undefined })],
    ["a null repository", answer({ repository: null })],
    ["no full name", answer(repo({ full_name: undefined }))],
    [
      "a name with a third segment",
      answer(repo({ full_name: "acme/web.app/x" })),
    ],
    ["a name with a space", answer(repo({ full_name: "acme/web.app " }))],
    [
      "a non-ASCII name that folds to this one",
      answer(repo({ full_name: "acme/web.app".replace("a", "а") })),
    ],
    ["a zero repository ID", answer(repo({ id: 0 }))],
    ["a negative repository ID", answer(repo({ id: -41 }))],
    ["a fractional repository ID", answer(repo({ id: 41.5 }))],
    ["an unsafe repository ID", answer(repo({ id: 2 ** 53 }))],
    ["a repository ID as text", answer(repo({ id: "41" }))],
    ["no repository node", answer(repo({ node_id: undefined }))],
    ["an empty repository node", answer(repo({ node_id: "" }))],
    ["a repository node with a space", answer(repo({ node_id: "R 1" }))],
    ["a repository node of 257", answer(repo({ node_id: "R".repeat(257) }))],
    ["no run node", answer({ node_id: undefined })],
    ["a run node with a control", answer({ node_id: "WFR\u0000x" })],
    ["a non-ASCII run node", answer({ node_id: "WFR_é" })],
    ["a run node of 257", answer({ node_id: "W".repeat(257) })],
    ["a numeric run node", answer({ node_id: 7 })],
    ["no link", answer({ html_url: undefined })],
    [
      "a link with another case",
      answer({
        html_url: "https://github.com/Acme/web.app/actions/runs/51288089270",
      }),
    ],
    [
      "a link to an attempt",
      answer({
        html_url:
          "https://github.com/acme/web.app/actions/runs/51288089270/attempts/2",
      }),
    ],
    [
      "a link on another host",
      answer({
        html_url: "https://ghe.example/acme/web.app/actions/runs/51288089270",
      }),
    ],
    [
      "a link to another run",
      answer({
        html_url: "https://github.com/acme/web.app/actions/runs/51288089271",
      }),
    ],
    ["no attempt", answer({ run_attempt: undefined })],
    ["attempt zero", answer({ run_attempt: 0 })],
    ["a fractional attempt", answer({ run_attempt: 1.5 })],
    ["an attempt as text", answer({ run_attempt: "2" })],
    ["an unsafe attempt", answer({ run_attempt: 2 ** 53 })],
  ];
  for (const [name, data] of cases)
    expect([
      name,
      refusal(() => parseGithubActionsRun(data, expected)).kind,
    ]).toEqual([name, "evidence"]);
});

test("the repository is compared ignoring ASCII case only after its returned grammar passes; the link must use the returned spelling", () => {
  const run = parseGithubActionsRun(
    answer({
      repository: { id: 41, node_id: REPO_NODE, full_name: "ACME/Web.App" },
      html_url: "https://github.com/ACME/Web.App/actions/runs/51288089270",
    }),
    { owner: "acme", repo: "web.app", runId: 51288089270 },
  );
  expect(run).toEqual({
    ...identity,
    status: "completed",
    conclusion: "failure",
  });
});

test("a returned name that only case-folds to the requested one through Unicode (a Kelvin sign) is refused before any folding", () => {
  const kelvin = "\u212Acme/web.app";
  expect(kelvin.toLowerCase()).toBe("kcme/web.app");
  const data = answer({
    repository: { id: 41, node_id: REPO_NODE, full_name: kelvin },
    html_url: `https://github.com/${kelvin}/actions/runs/51288089270`,
  });
  expect(
    refusal(() =>
      parseGithubActionsRun(data, {
        owner: "kcme",
        repo: "web.app",
        runId: 51288089270,
      }),
    ).kind,
  ).toBe("evidence");
});

test("node IDs are opaque: any printable non-space ASCII of 1 to 256 characters is kept exactly", () => {
  const node = `!~${"Z".repeat(254)}`;
  expect(
    parseGithubActionsRun(
      answer({
        node_id: node,
        repository: { id: 41, node_id: "=", full_name: "acme/web.app" },
      }),
      expected,
    ),
  ).toMatchObject({ nodeId: node, repositoryNodeId: "=" });
});

test("a locator outside the Watch grammar or the twelve-digit run range is refused as locator, whatever the answer", () => {
  const cases: [string, { owner: string; repo: string; runId: number }][] = [
    ["run 0", { ...expected, runId: 0 }],
    ["a negative run", { ...expected, runId: -1 }],
    ["a fractional run", { ...expected, runId: 1.5 }],
    ["thirteen digits", { ...expected, runId: 1_000_000_000_000 }],
    ["NaN", { ...expected, runId: Number.NaN }],
    ["a run as text", { ...expected, runId: "7" as unknown as number }],
    ["an owner with a slash", { ...expected, owner: "acme/x" }],
    ["an owner starting with a hyphen", { ...expected, owner: "-acme" }],
    ["an owner of 40", { ...expected, owner: "a".repeat(40) }],
    ["an empty repo", { ...expected, repo: "" }],
    ["a dot repo", { ...expected, repo: "." }],
    ["a dot-dot repo", { ...expected, repo: ".." }],
    ["a repo with a space", { ...expected, repo: "web app" }],
    ["a non-ASCII repo", { ...expected, repo: "wеb" }],
    ["an owner not text", { ...expected, owner: 7 as unknown as string }],
  ];
  for (const [name, locator] of cases) {
    expect([
      name,
      refusal(() => assertGithubActionsRunLocator(locator)).kind,
    ]).toEqual([name, "locator"]);
    expect([
      name,
      refusal(() => parseGithubActionsRun(answer(), locator)).kind,
    ]).toEqual([name, "locator"]);
  }
  expect(() =>
    assertGithubActionsRunLocator({ ...expected, runId: 999_999_999_999 }),
  ).not.toThrow();
});

test("run IDs: 1 through 999,999,999,999 as safe integers only", () => {
  expect(
    [1, 7, 999_999_999_999].map((value) => isGithubActionsRunId(value)),
  ).toEqual([true, true, true]);
  expect(
    [0, -1, 1.5, 1_000_000_000_000, Number.NaN, Infinity, "7", null].map(
      (value) => isGithubActionsRunId(value),
    ),
  ).toEqual([false, false, false, false, false, false, false, false]);
});

test("pins are exactly the run node and the repository's ID and node; a run matches them only on all three", () => {
  const pins = {
    nodeId: RUN_NODE,
    repositoryId: 41,
    repositoryNodeId: REPO_NODE,
  };
  expect(isGithubActionsRunPins(pins)).toBe(true);
  for (const bad of [
    null,
    [],
    "pins",
    { ...pins, extra: 1 },
    { ...pins, nodeId: "" },
    { ...pins, nodeId: "W 1" },
    { ...pins, repositoryId: 0 },
    { ...pins, repositoryId: "41" },
    { ...pins, repositoryNodeId: undefined },
    { nodeId: RUN_NODE, repositoryId: 41 },
  ])
    expect([bad, isGithubActionsRunPins(bad)]).toEqual([bad, false]);
  const run = parseGithubActionsRun(answer(), expected);
  expect(isSameGithubActionsRun(run, pins)).toBe(true);
  expect(
    [
      { ...pins, nodeId: "WFR_other" },
      { ...pins, repositoryId: 42 },
      { ...pins, repositoryNodeId: "R_other" },
      { ...pins, nodeId: RUN_NODE.toLowerCase() },
    ].map((other) => isSameGithubActionsRun(run, other)),
  ).toEqual([false, false, false, false]);
});

test("refusals carry fixed texts naming no account, repository, run or answer", () => {
  expect(
    (["locator", "evidence", "account"] as const).map(
      (kind) => new GithubActionsRunRefusal(kind).message,
    ),
  ).toEqual([
    "The GitHub Actions run locator isn't valid.",
    "GitHub returned an incomplete or inconsistent workflow run answer.",
    "GitHub answered as another account than the one this check proved.",
  ]);
});
