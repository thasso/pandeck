/**
 * The workflow evidence (`githubActionsWorkflowEvidence.ts`): what the file
 * grammar admits (and that the gateway's own copy agrees, through the real
 * matcher), and what a repository, workflow and run page answer must prove.
 * Synthetic answers only.
 */
import { expect, test } from "vitest";
import { decodeGithubApiRequest } from "./gateway/clientMethods.ts";
import { matchGithubApi } from "./gateway/githubApi.ts";
import {
  GithubWorkflowRefusal,
  extendGithubWorkflowRunPrefix,
  isGithubWorkflowFile,
  isGithubWorkflowPins,
  parseGithubWorkflow,
  parseGithubWorkflowRepository,
  parseGithubWorkflowRunsPage,
  type GithubWorkflowRunPrefix,
  type GithubWorkflowRunsPage,
} from "./githubActionsWorkflowEvidence.ts";

const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
const PINS = {
  repositoryId: 41,
  repositoryNodeId: "R_kgDOAbCdEf",
  workflowId: 3160,
  workflowNodeId: "W_kwDOAbCdEf4AAAAA",
};
const EXPECTED = { owner: "acme", repo: "web", file: "deploy.yml", pins: PINS };

/** One run row of workflow 3160, number `n`, completed failure. */
function row(n: number, over: Record<string, unknown> = {}) {
  const id = 9_000_000_000 + n;
  return {
    id,
    node_id: `WFR_${n}`,
    name: SENTINEL,
    display_title: SENTINEL,
    head_branch: SENTINEL,
    head_sha: SENTINEL,
    run_number: n,
    run_attempt: 1,
    event: "push",
    status: "completed",
    conclusion: "failure",
    workflow_id: 3160,
    path: ".github/workflows/deploy.yml",
    html_url: `https://github.com/acme/web/actions/runs/${id}`,
    actor: { login: SENTINEL },
    repository: { id: 41, node_id: "R_kgDOAbCdEf", full_name: "acme/web" },
    head_repository: { id: 99, node_id: "R_fork", full_name: "fork/web" },
    ...over,
  };
}

/** Rows numbered `from` down, `count` of them. */
const rows = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => row(from - i));

const next = (page: number, repository = "repositories/41") =>
  `<https://api.github.com/${repository}/actions/workflows/3160/runs?per_page=100&page=${page}>; rel="next"`;

/** A `rel` link-value naming page `page` of workflow 3160's runs. */
const relation = (
  rel: "prev" | "first" | "last",
  page: number,
  repository = "repositories/41",
) =>
  `<https://api.github.com/${repository}/actions/workflows/3160/runs?page=${page}&per_page=100>; rel="${rel}"`;

const parse = (
  body: unknown,
  link: string | null,
  page = 1,
): GithubWorkflowRunsPage =>
  parseGithubWorkflowRunsPage(body, link, EXPECTED, page);

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(GithubWorkflowRefusal);
    expect((err as Error).message).not.toContain(SENTINEL);
    return (err as GithubWorkflowRefusal).kind;
  }
  throw new Error("expected a refusal");
}

/** The gateway ID a GET of `path` matches; undefined when refused. */
function edgeId(path: string): string | undefined {
  try {
    return matchGithubApi(
      decodeGithubApiRequest({ json: { method: "GET", path, query: {} } }),
    )?.id;
  } catch {
    return undefined;
  }
}

/** `run` under another run ID, its web link following. */
const withId = (run: ReturnType<typeof row>, id: number) => ({
  ...run,
  id,
  html_url: `https://github.com/acme/web/actions/runs/${id}`,
});

test("the file grammar: one ASCII segment ending .yml or .yaml, no leading dot, at most 91 characters before the extension; the gateway's copy agrees through the real matcher", () => {
  const accepted = [
    "deploy.yml",
    "deploy.yaml",
    "CI.yml",
    "_x.yml",
    "-x.yml",
    "0.yaml",
    "a.b.c.yml",
    "build_and-test.v2.yaml",
    `${"a".repeat(91)}.yml`,
    `${"a".repeat(91)}.yaml`,
  ];
  const refused = [
    "",
    ".yml",
    ".deploy.yml",
    "deploy",
    "deploy.YML",
    "deploy.Yaml",
    "deploy.yml ",
    " deploy.yml",
    "deploy.json",
    "deploy.ymlx",
    "a/deploy.yml",
    ".github/workflows/deploy.yml",
    "de ploy.yml",
    "déploy.yml",
    "deploy%2eyml",
    "a\nb.yml",
    `${"a".repeat(92)}.yml`,
    "Deploy workflow",
  ];
  for (const file of accepted) {
    expect([file, isGithubWorkflowFile(file)]).toEqual([file, true]);
    expect([
      file,
      edgeId(`/repos/acme/web/actions/workflows/${encodeURIComponent(file)}`),
    ]).toEqual([file, "actions.workflow"]);
  }
  for (const file of refused) {
    expect([file, isGithubWorkflowFile(file)]).toEqual([file, false]);
    if (file !== "" && !file.includes("/"))
      expect([
        file,
        edgeId(`/repos/acme/web/actions/workflows/${encodeURIComponent(file)}`),
      ]).toEqual([file, undefined]);
  }
  for (const value of [undefined, null, 7, ["deploy.yml"]])
    expect(isGithubWorkflowFile(value)).toBe(false);
});

test("pins are exactly four valid IDs", () => {
  expect(isGithubWorkflowPins(PINS)).toBe(true);
  for (const pins of [
    {},
    { ...PINS, extra: 1 },
    { ...PINS, workflowId: 0 },
    { ...PINS, workflowId: 1_000_000_000_000 },
    { ...PINS, repositoryId: 1.5 },
    { ...PINS, workflowNodeId: "" },
    { ...PINS, repositoryNodeId: "R 1" },
    null,
    [PINS],
  ])
    expect(isGithubWorkflowPins(pins)).toBe(false);
});

test("the repository answer: its name ignoring case after the grammar, a positive ID and a node ID; anything else proves nothing", () => {
  const repo = { id: 41, node_id: "R_kgDOAbCdEf", full_name: "Acme/Web" };
  expect(
    parseGithubWorkflowRepository(
      { ...repo, description: SENTINEL },
      { owner: "acme", repo: "web" },
    ),
  ).toEqual({ repositoryId: 41, repositoryNodeId: "R_kgDOAbCdEf" });
  for (const body of [
    null,
    [],
    { ...repo, full_name: "acme/other" },
    { ...repo, full_name: "ACME/WEB/x" },
    { ...repo, full_name: "acme/webK" },
    { ...repo, id: 0 },
    { ...repo, id: "41" },
    { ...repo, node_id: "" },
    { ...repo, node_id: undefined },
  ])
    expect(
      refusal(() =>
        parseGithubWorkflowRepository(body, { owner: "acme", repo: "web" }),
      ),
    ).toBe("evidence");
  expect(
    refusal(() =>
      parseGithubWorkflowRepository(repo, { owner: "acme/x", repo: "web" }),
    ),
  ).toBe("locator");
});

test("the workflow answer: its numeric ID and node, the exact path and the numeric API URL for this repository; never its name, state or branch", () => {
  const detail = {
    id: 3160,
    node_id: "W_kwDOAbCdEf4AAAAA",
    name: SENTINEL,
    path: ".github/workflows/deploy.yml",
    state: "disabled_manually",
    url: "https://api.github.com/repos/Acme/web/actions/workflows/3160",
    html_url: `https://github.com/acme/web/blob/${SENTINEL}/.github/workflows/deploy.yml`,
    badge_url: SENTINEL,
  };
  const locator = { owner: "acme", repo: "web", file: "deploy.yml" };
  expect(parseGithubWorkflow(detail, locator)).toEqual({
    workflowId: 3160,
    workflowNodeId: "W_kwDOAbCdEf4AAAAA",
  });
  for (const body of [
    null,
    { ...detail, id: 0 },
    { ...detail, id: 1_000_000_000_000 },
    { ...detail, id: "3160" },
    { ...detail, node_id: "" },
    { ...detail, path: ".github/workflows/Deploy.yml" },
    { ...detail, path: "deploy.yml" },
    { ...detail, path: ".github/workflows/deploy.yml@refs/heads/main" },
    { ...detail, url: undefined },
    {
      ...detail,
      url: "https://api.github.com/repos/acme/web/actions/workflows/3161",
    },
    {
      ...detail,
      url: "https://api.github.com/repos/acme/api/actions/workflows/3160",
    },
    {
      ...detail,
      url: "https://api.github.com/repositories/41/actions/workflows/3160",
    },
    {
      ...detail,
      url: "https://api.github.com/repos/acme/web/actions/workflows/deploy.yml",
    },
    {
      ...detail,
      url: "http://api.github.com/repos/acme/web/actions/workflows/3160",
    },
    {
      ...detail,
      url: "https://api.github.com:443/repos/acme/web/actions/workflows/3160",
    },
    {
      ...detail,
      url: "https://api.github.com/repos/acme/web/actions/workflows/3160/",
    },
  ])
    expect(refusal(() => parseGithubWorkflow(body, locator))).toBe("evidence");
  for (const file of ["deploy", "a/deploy.yml", ".deploy.yml"])
    expect(
      refusal(() => parseGithubWorkflow(detail, { ...locator, file })),
    ).toBe("locator");
});

test("a run page: every row proven even when no Watch needs it, only scalars kept, the repository and workflow pinned; the fork never counts", () => {
  const page = parse(
    {
      total_count: 3,
      workflow_runs: [
        row(9, {
          status: "completed",
          conclusion: "cancelled",
          run_attempt: 2,
        }),
        row(8, { status: "in_progress", conclusion: null }),
        row(7, { status: "completed", conclusion: null }),
      ],
    },
    null,
  );
  expect(page).toEqual({
    page: 1,
    total: 3,
    next: false,
    runs: [
      {
        runNumber: 9,
        runId: 9_000_000_009,
        nodeId: "WFR_9",
        attempt: 2,
        status: "completed",
        conclusion: "cancelled",
      },
      {
        runNumber: 8,
        runId: 9_000_000_008,
        nodeId: "WFR_8",
        attempt: 1,
        status: "waiting",
      },
      {
        runNumber: 7,
        runId: 9_000_000_007,
        nodeId: "WFR_7",
        attempt: 1,
        status: "completed",
        conclusion: "unavailable",
      },
    ],
  });
  expect(JSON.stringify(page)).not.toContain(SENTINEL);
  expect(JSON.stringify(page)).not.toContain("fork");
  // A real empty first page.
  expect(parse({ total_count: 0, workflow_runs: [] }, null)).toEqual({
    page: 1,
    total: 0,
    next: false,
    runs: [],
  });
});

test("a run page refuses rows that are malformed, of another workflow or repository, duplicated or out of order", () => {
  const one = (bad: Record<string, unknown>) => ({
    total_count: 2,
    workflow_runs: [row(9), bad],
  });
  const cases: [string, unknown, string][] = [
    ["a row without an ID", one({ ...row(8), id: undefined }), "evidence"],
    ["a string ID", one({ ...row(8), id: "9000000008" }), "evidence"],
    ["a 13-digit ID", one({ ...row(8), id: 1_000_000_000_000 }), "evidence"],
    ["another workflow", one(row(8, { workflow_id: 3161 })), "evidence"],
    ["a string workflow", one(row(8, { workflow_id: "3160" })), "evidence"],
    [
      "another path",
      one(row(8, { path: ".github/workflows/ci.yml" })),
      "evidence",
    ],
    ["a dynamic path", one(row(8, { path: "dynamic/pages/x" })), "evidence"],
    ["no run number", one(row(8, { run_number: undefined })), "evidence"],
    ["a zero run number", one(row(8, { run_number: 0 })), "evidence"],
    ["no attempt", one(row(8, { run_attempt: undefined })), "evidence"],
    ["an unknown status", one(row(8, { status: "paused" })), "evidence"],
    ["no conclusion", one({ ...row(8), conclusion: undefined }), "evidence"],
    [
      "a waiting run with a conclusion",
      one(row(8, { status: "queued", conclusion: "success" })),
      "evidence",
    ],
    [
      "another web link",
      one(row(8, { html_url: "https://github.com/acme/web/actions/runs/1" })),
      "evidence",
    ],
    [
      "another repository name",
      one(
        row(8, {
          repository: {
            id: 41,
            node_id: "R_kgDOAbCdEf",
            full_name: "acme/api",
          },
          html_url: "https://github.com/acme/api/actions/runs/9000000008",
        }),
      ),
      "evidence",
    ],
    [
      "another repository ID",
      one(
        row(8, {
          repository: {
            id: 42,
            node_id: "R_kgDOAbCdEf",
            full_name: "acme/web",
          },
        }),
      ),
      "repository",
    ],
    [
      "another repository node",
      one(
        row(8, {
          repository: { id: 41, node_id: "R_other", full_name: "acme/web" },
        }),
      ),
      "repository",
    ],
    ["a duplicate run ID", one(withId(row(8), 9_000_000_009)), "evidence"],
    ["a duplicate node", one(row(8, { node_id: "WFR_9" })), "evidence"],
    ["a duplicate number", one(row(8, { run_number: 9 })), "evidence"],
    ["ascending numbers", one(row(10)), "evidence"],
    ["a row that is a list", one([row(8)] as never), "evidence"],
  ];
  for (const [name, body, kind] of cases)
    expect([name, refusal(() => parse(body, null))]).toEqual([name, kind]);
});

test("a run page holds exactly the rows its total leaves for it, a safe nonnegative total, and an object body", () => {
  const cases: [string, unknown, number][] = [
    ["not an object", [row(1)], 1],
    ["no total", { workflow_runs: [] }, 1],
    ["a negative total", { total_count: -1, workflow_runs: [] }, 1],
    ["a fractional total", { total_count: 1.5, workflow_runs: [row(1)] }, 1],
    ["a string total", { total_count: "1", workflow_runs: [row(1)] }, 1],
    [
      "an unsafe total",
      { total_count: 2 ** 53, workflow_runs: rows(100, 100) },
      1,
    ],
    ["no list", { total_count: 0 }, 1],
    ["a short page", { total_count: 3, workflow_runs: rows(3, 2) }, 1],
    ["a long page", { total_count: 1, workflow_runs: rows(3, 2) }, 1],
    ["rows past the total", { total_count: 0, workflow_runs: rows(1, 1) }, 1],
    [
      "a short full page",
      { total_count: 150, workflow_runs: rows(150, 99) },
      1,
    ],
    ["a short last page", { total_count: 150, workflow_runs: rows(50, 49) }, 2],
  ];
  for (const [name, body, page] of cases)
    expect([
      name,
      refusal(() =>
        parse(body, page === 1 && name.includes("full") ? next(2) : null, page),
      ),
    ]).toEqual([name, "evidence"]);
  for (const page of [0, 11, 1.5])
    expect(
      refusal(() => parse({ total_count: 0, workflow_runs: [] }, null, page)),
    ).toBe("locator");
});

test("the Link: exactly one next page, this workflow's page n + 1, exactly when the total leaves more rows; the numeric or the named repository form, either query order; every other form refused", () => {
  const full = { total_count: 150, workflow_runs: rows(150, 100) };
  const lastOne = `<https://api.github.com/repositories/41/actions/workflows/3160/runs?per_page=100&page=2>; rel="last"`;
  for (const link of [
    next(2),
    next(2, "repos/acme/web"),
    next(2, "repos/ACME/Web"),
    `<https://api.github.com/repositories/41/actions/workflows/3160/runs?page=2&per_page=100>; rel="next"`,
    `${next(2)}, ${lastOne}`,
    `${lastOne},${next(2)}`,
  ])
    expect([link, parse(full, link).next]).toEqual([link, true]);
  const refused = [
    null,
    "",
    lastOne,
    next(3),
    next(1),
    next(2, "repositories/42"),
    next(2, "repos/acme/api"),
    next(2, "repos/acme/web/x"),
    next(2, "repos/acme%2Fweb"),
    next(2).replace("3160", "3161"),
    next(2).replace("https://", "http://"),
    next(2).replace("api.github.com", "api.github.com:443"),
    next(2).replace("api.github.com", "user@api.github.com"),
    next(2).replace("api.github.com", "api.github.com.evil.test"),
    next(2).replace("page=2", "page=02"),
    next(2).replace("page=2", "page=%32"),
    next(2).replace("per_page=100", "per_page=50"),
    next(2).replace("&page=2", "&page=2&page=3"),
    next(2).replace("&page=2", "&page=2&status=completed"),
    next(2).replace("&page=2", "&page=2#x"),
    next(2).replace("/runs?", "/runs/?"),
    next(2).replace("/actions/", "/actions/./"),
    next(2).replace('rel="next"', "rel=next"),
    next(2).replace('rel="next"', 'rel="next last"'),
    next(2).replace('rel="next"', 'rel="Next"'),
    next(2).replace('rel="next"', 'rel="next"; title="x"'),
    next(2).replace('rel="next"', 'rel="alternate"'),
    `${next(2)}, ${next(2)}`,
    `${next(2)}, ${next(2, "repos/acme/web")}`,
    `${next(2)},`,
    `${next(2)} junk`,
    `<${SENTINEL}>; rel="next"`,
    // Page 1 has no previous or first page to name.
    `<https://api.github.com/repositories/41/actions/workflows/3160/runs?per_page=100&page=1>; rel="prev", ${next(2)}, <https://api.github.com/repositories/41/actions/workflows/3160/runs?per_page=100&page=1>; rel="first"`,
  ];
  for (const link of refused)
    expect([link, refusal(() => parse(full, link))]).toEqual([
      link,
      "evidence",
    ]);
  // The last page names none; a next relation there is refused, a prev kept.
  const last = { total_count: 150, workflow_runs: rows(50, 50) };
  expect(parse(last, null, 2).next).toBe(false);
  expect(
    parse(
      last,
      `<https://api.github.com/repositories/41/actions/workflows/3160/runs?per_page=100&page=1>; rel="prev"`,
      2,
    ).next,
  ).toBe(false);
  expect(refusal(() => parse(last, next(3), 2))).toBe("evidence");
  // An empty list names none either.
  expect(
    refusal(() => parse({ total_count: 0, workflow_runs: [] }, next(2))),
  ).toBe("evidence");
  // Page 10 of a longer list names page 11: checked, never a reason to stop.
  const tenth = { total_count: 1_001, workflow_runs: rows(101, 100) };
  expect(parse(tenth, next(11), 10).next).toBe(true);
  expect(refusal(() => parse(tenth, null, 10))).toBe("evidence");
  expect(refusal(() => parse(tenth, next(12), 10))).toBe("evidence");
});

test("every relation the Link supplies is checked, none required but next: prev, first and last name this workflow's pages as the total and this page place them; an empty first page names none", () => {
  const body = (total: number, page: number) => {
    const before = (page - 1) * 100;
    const count = Math.max(0, Math.min(100, total - before));
    return { total_count: total, workflow_runs: rows(total - before, count) };
  };
  const accepted: [string, number, number, string | null][] = [
    ["first of two, next only", 150, 1, next(2)],
    [
      "first of two, next and last",
      150,
      1,
      `${next(2)}, ${relation("last", 2)}`,
    ],
    ["first of four, last first", 350, 1, `${relation("last", 4)}, ${next(2)}`],
    [
      "a middle page, all four",
      350,
      2,
      `${relation("prev", 1)}, ${next(3)}, ${relation("last", 4)}, ${relation("first", 1)}`,
    ],
    [
      "a middle page, the named form",
      350,
      3,
      `${relation("prev", 2, "repos/ACME/web")}, ${next(4, "repos/acme/Web")}, ${relation("first", 1, "repos/acme/web")}`,
    ],
    ["a middle page, next only", 350, 2, next(3)],
    [
      "the last page, prev and first",
      150,
      2,
      `${relation("prev", 1)}, ${relation("first", 1)}`,
    ],
    ["the last page, nothing", 150, 2, null],
    ["an empty first page, nothing", 0, 1, null],
    [
      "page 10 of 1,001 advertising page 11",
      1_001,
      10,
      `${relation("prev", 9)}, ${next(11)}, ${relation("last", 11)}, ${relation("first", 1)}`,
    ],
    ["page 10 of 5,000", 5_000, 10, `${next(11)}, ${relation("last", 50)}`],
  ];
  // Every case at once: a refusal names its kind, an acceptance its page.
  const outcome = (total: number, number: number, link: string | null) => {
    try {
      return parse(body(total, number), link, number).page;
    } catch (err) {
      return err instanceof GithubWorkflowRefusal ? err.kind : String(err);
    }
  };
  expect(
    accepted.map(([name, total, number, link]) => [
      name,
      outcome(total, number, link),
    ]),
  ).toEqual(accepted.map(([name, , number]) => [name, number]));
  const refused: [string, number, number, string][] = [
    ["an empty first page naming a last page", 0, 1, relation("last", 2)],
    ["an empty first page naming a previous page", 0, 1, relation("prev", 1)],
    ["an empty first page naming an empty first URI", 0, 1, '<>; rel="first"'],
    [
      "an empty first page naming its own first page",
      0,
      1,
      relation("first", 1),
    ],
    ["an empty first page naming its own last page", 0, 1, relation("last", 1)],
    [
      "page 1 naming a previous page",
      150,
      1,
      `${relation("prev", 1)}, ${next(2)}`,
    ],
    [
      "page 1 naming a first page",
      150,
      1,
      `${next(2)}, ${relation("first", 1)}`,
    ],
    [
      "a last page past the total",
      150,
      1,
      `${next(2)}, ${relation("last", 3)}`,
    ],
    [
      "a last page short of the total",
      350,
      1,
      `${next(2)}, ${relation("last", 3)}`,
    ],
    ["a last page that is this page", 150, 2, relation("last", 2)],
    ["a previous page two back", 350, 3, `${relation("prev", 1)}, ${next(4)}`],
    [
      "a previous page that is this page",
      350,
      2,
      `${relation("prev", 2)}, ${next(3)}`,
    ],
    [
      "a first page that is not page 1",
      350,
      3,
      `${relation("first", 2)}, ${next(4)}`,
    ],
    [
      "page 10 naming a last page 10",
      1_001,
      10,
      `${next(11)}, ${relation("last", 10)}`,
    ],
    ["an empty previous URI", 150, 2, '<>; rel="prev"'],
    [
      "a previous page of another workflow",
      150,
      2,
      relation("prev", 1).replace("3160", "3161"),
    ],
    [
      "a previous page of another repository",
      150,
      2,
      relation("prev", 1, "repositories/42"),
    ],
    [
      "a first page of another repository by name",
      150,
      2,
      relation("first", 1, "repos/acme/api"),
    ],
    [
      "a last page with another page size",
      150,
      1,
      `${next(2)}, ${relation("last", 2).replace("per_page=100", "per_page=50")}`,
    ],
    [
      "a last page over http",
      150,
      1,
      `${next(2)}, ${relation("last", 2).replace("https://", "http://")}`,
    ],
    [
      "a last page with a sentinel",
      150,
      1,
      `${next(2)}, <${SENTINEL}>; rel="last"`,
    ],
  ];
  expect(
    refused.map(([name, total, number, link]) => [
      name,
      outcome(total, number, link),
    ]),
  ).toEqual(refused.map(([name]) => [name, "evidence"]));
});

/** A proven page of `count` rows numbered from `from` down, `total` in all. */
function page(
  number: number,
  total: number,
  from: number,
  count: number,
): GithubWorkflowRunsPage {
  return parse(
    { total_count: total, workflow_runs: rows(from, count) },
    total > number * 100 ? next(number + 1) : null,
    number,
  );
}

test("a prefix grows page by page from page 1 with the same total; a page that moved between reads, repeating or skipping order, is refused and the shorter prefix stays as it was", () => {
  const first = extendGithubWorkflowRunPrefix(
    undefined,
    page(1, 250, 250, 100),
  );
  expect([first.pages, first.runs.length, first.end, first.total]).toEqual([
    1,
    100,
    false,
    250,
  ]);
  const second = extendGithubWorkflowRunPrefix(first, page(2, 250, 150, 100));
  const third = extendGithubWorkflowRunPrefix(second, page(3, 250, 50, 50));
  expect([third.pages, third.runs.length, third.end]).toEqual([3, 250, true]);
  expect(third.runs.map((run) => run.runNumber)).toEqual(
    Array.from({ length: 250 }, (_, i) => 250 - i),
  );
  expect(first.runs).toHaveLength(100);

  const torn: [string, () => unknown][] = [
    [
      "page 2 first",
      () => extendGithubWorkflowRunPrefix(undefined, page(2, 250, 150, 100)),
    ],
    [
      "a skipped page",
      () => extendGithubWorkflowRunPrefix(first, page(3, 250, 50, 50)),
    ],
    // A run arrived between reads: page 2 starts with page 1's last row.
    [
      "a repeated row",
      () => extendGithubWorkflowRunPrefix(first, page(2, 250, 151, 100)),
    ],
    [
      "a changed total",
      () => extendGithubWorkflowRunPrefix(first, page(2, 251, 150, 100)),
    ],
    [
      "a page past the end",
      () => extendGithubWorkflowRunPrefix(third, page(4, 250, 0, 0)),
    ],
    [
      "a repeated run ID under another number",
      () =>
        extendGithubWorkflowRunPrefix(
          first,
          parse(
            {
              total_count: 250,
              workflow_runs: [
                withId(row(150), 9_000_000_250),
                ...rows(149, 99),
              ],
            },
            next(3),
            2,
          ),
        ),
    ],
  ];
  for (const [name, run] of torn)
    expect([name, refusal(run)]).toEqual([name, "evidence"]);
  // A deleted row shifts the rest: older numbers with gaps are fine here.
  const gapped = extendGithubWorkflowRunPrefix(first, page(2, 250, 140, 100));
  expect(gapped.runs[100]!.runNumber).toBe(140);
});

test("1,000 runs end within ten pages; 1,001 leave a checked page 11 that is never part of the prefix", () => {
  const scan = (total: number): GithubWorkflowRunPrefix => {
    let prefix: GithubWorkflowRunPrefix | undefined;
    for (let n = 1; n <= 10; n++)
      prefix = extendGithubWorkflowRunPrefix(
        prefix,
        page(n, total, total - (n - 1) * 100, 100),
      );
    return prefix!;
  };
  const thousand = scan(1_000);
  expect([thousand.pages, thousand.runs.length, thousand.end]).toEqual([
    10,
    1_000,
    true,
  ]);
  const more = scan(1_001);
  expect([more.pages, more.runs.length, more.end]).toEqual([10, 1_000, false]);
  expect(more.runs.at(-1)!.runNumber).toBe(2);
});
