/**
 * Creating and managing a GitHub Actions workflow Watch (`docs/watches.md`):
 * one repository, one workflow file and which completions count, Once or
 * Continuous, refused rather than corrected before any request; by hand on
 * the open session's own connection, and by an agent through a card that
 * pins the account, repository and workflow. Setup proves the account,
 * reads the repository, the workflow and its first run page, and saves only
 * the baseline: runs already finished never prompt. A proposal reads the
 * same and owes nothing; execution reads again and keeps the reviewed
 * settings, pins and target through every send. Agents see and manage a
 * workflow Watch only as the session it was created for. A stubbed GitHub
 * REST API on the local PAT route; no live GitHub or credentials.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubActionsWorkflowCreate.test.ts
 */
import { randomUUID } from "node:crypto";
import type { ApprovalCard, ServerMessage } from "@assistant/shared";
import type { GithubActionsWorkflowWatchCreate } from "@assistant/shared/watches";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Connection } from "../connection.ts";
import { approvalStore } from "../db/approvalStore.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { isGithubActionsWorkflowWatch, watchStore } from "../db/watchStore.ts";
import { setDeliveryWake } from "../deliveryWake.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import { hub } from "../hub.ts";
import {
  approvalForId,
  approvalsForSession,
  grantApprovalForSession,
  resolveApproval,
  revokeApprovalGrant,
  runAutoApprovals,
  setApprovalBroadcastForTests,
} from "../pendingApprovals.ts";
import {
  finishedRun,
  installWorkflowGithub,
  runRange,
  SETUP_READS,
  waitingRun,
  WORKFLOW_FILE,
  WORKFLOW_NODE,
  REPO_PATH,
  WORKFLOW_PINS,
  WORKFLOW_REPO_NODE,
  WORKFLOW_SENTINEL,
  WORKFLOW_TOKEN,
  type FakeWorkflowGithub,
} from "../test/githubWorkflowWatchFake.ts";
import { expectNoPrivateValues } from "../test/privateValues.ts";
import { watchTools } from "../tools/watchTools.ts";
import { validateClientMessage } from "../validateClientMessage.ts";
import {
  changeWatch,
  previewWatchCreate,
  saveWatchCreate,
  watchDetailForUser,
} from "./watchCommands.ts";
import { GITHUB_WATCH_INTERVAL_MS } from "./watchGithubPolling.ts";

const [read, manage] = watchTools;
/** What no summary, list, card or read may show of a workflow Watch. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "actionsWorkflowPin",
    "actionsWorkflowOwed",
    "actionsWorkflowSessionId",
    "nodeId",
    "repositoryId",
    "repositoryNodeId",
    "workflowId",
    "workflowNodeId",
    "cursor",
  ],
  texts: [
    WORKFLOW_NODE,
    WORKFLOW_REPO_NODE,
    "R_kgDO",
    "WFR_",
    WORKFLOW_TOKEN,
    WORKFLOW_SENTINEL,
    "local-pat",
  ],
  values: ["Octo", "octo"],
  numbers: [42, 41, 3160],
};

const sessions: string[] = [];
let caller: string;
let connection: Connection;
let sent: ServerMessage[];
let github: FakeWorkflowGithub;
let wakes: string[];

const fields = {
  kind: "create",
  source: "githubActionsWorkflow",
  name: "  Deploy   failed ",
  repo: "acme/web",
  workflowFile: WORKFLOW_FILE,
  event: "failures",
  prompt: "Check the deploy.",
  frequency: "continuous",
} as const;
const TOOL_CREATE = {
  operation: "create",
  source: "githubActionsWorkflow",
  name: "Deploy failed",
  repo: "acme/web",
  workflowFile: WORKFLOW_FILE,
  event: "failures",
  prompt: "Check the deploy.",
  frequency: "continuous",
} as const;

const DEFINITION = {
  name: "Deploy failed",
  source: {
    kind: "githubActionsWorkflow",
    repo: "acme/web",
    workflowFile: WORKFLOW_FILE,
    event: "failures",
  },
  reaction: { kind: "promptSession", prompt: "Check the deploy." },
  frequency: "continuous",
  authority: { route: "local-pat", accountId: 42, login: "octo" },
  actionsWorkflowPin: WORKFLOW_PINS,
};

function session() {
  const id = randomUUID();
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "GitHub workflow session",
    messageCount: 1,
  });
  sessions.push(id);
  return id;
}

function socket(out: ServerMessage[]) {
  return {
    OPEN: 1,
    readyState: 1,
    send: (raw: string) => out.push(JSON.parse(raw) as ServerMessage),
  } as unknown as ConstructorParameters<typeof Connection>[0];
}

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  updateGithubSettings({ enabled: true, token: WORKFLOW_TOKEN });
  github = installWorkflowGithub(
    new Map([
      [8, finishedRun("failure")],
      [7, waitingRun()],
    ]),
  );
  wakes = [];
  setDeliveryWake((sessionId) => void wakes.push(sessionId));
  caller = session();
  sent = [];
  connection = new Connection(socket(sent));
  vi.spyOn(connection, "viewingSessionId").mockImplementation(() => caller);
  vi.spyOn(connection, "wantsTopic").mockImplementation(
    (topic) => topic === "watches",
  );
  hub.register(connection);
  setApprovalBroadcastForTests(
    () => {},
    () => {},
  );
});

afterEach(() => {
  hub.unregister(connection);
  connection.dispose();
  setApprovalBroadcastForTests(null);
  setDeliveryWake(undefined);
  for (const id of sessions.splice(0)) sessionStore.remove(id);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function create(
  command: Record<string, unknown> = {},
  requestId = "create",
) {
  await connection.handle({
    type: "changeWatch",
    requestId,
    command: { ...fields, sessionId: caller, ...command },
  });
  return sent.find(
    (msg) => msg.type === "error" && msg.requestId === requestId,
  );
}

const ctx = () => ({
  toolCallId: "github-actions-workflow-watch-call",
  session: {
    sessionId: caller,
    harness: "pi" as const,
    agentType: "developer" as const,
  },
});

async function propose(request: Record<string, unknown> = TOOL_CREATE) {
  await manage!.execute({ request }, ctx());
  const card = approvalsForSession(caller).at(-1)!;
  expect(card.body.kind).toBe("watchChange");
  return card;
}

const approve = (card: ApprovalCard) =>
  resolveApproval(card.id, "approved", undefined, { forSession: false });

function only() {
  const rows = watchStore.forSession(caller);
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  if (!isGithubActionsWorkflowWatch(row))
    throw new Error("Expected a workflow Watch");
  return row;
}

const pageOf = (row: ReturnType<typeof only>) =>
  row.progress.cursor.actionsWorkflow.page.map((mark) => [
    mark.runNumber,
    mark.status,
  ]);

/** Rewrite a pending card's private server context, then reopen the DB. */
function restore(
  card: ApprovalCard,
  edit: (binding: Record<string, unknown>) => void,
) {
  const stored = approvalStore.get(card.id)!;
  edit(stored.context.createBinding as Record<string, unknown>);
  approvalStore.update(stored);
  closeDb();
}

it("a direct create proves the account, reads the repository, the workflow and page 1 once and saves only the baseline: nothing owed, no history, no wake", async () => {
  const before = Date.now();
  expect(await create()).toBeUndefined();
  expect(github.calls).toEqual(SETUP_READS);
  const row = only();
  expect(row.definition).toEqual(DEFINITION);
  expect(pageOf(row)).toEqual([
    [8, "completed"],
    [7, "waiting"],
  ]);
  expect(row.progress.cursor.actionsWorkflow.tracked).toEqual([]);
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.progress.delivery).toBeUndefined();
  expect(row.progress.actionsWorkflowSessionId).toBe(caller);
  expect(watchStore.detail(row.id)!.history).toEqual([]);
  expect(wakes).toEqual([]);
  expect(row.nextCheckAtMs).toBeGreaterThanOrEqual(
    before + GITHUB_WATCH_INTERVAL_MS,
  );
  expect(watchStore.summary(row.id)).toMatchObject({
    frequency: "continuous",
    source: DEFINITION.source,
  });
  expect(watchStore.detail(row.id)!.source).toEqual(DEFINITION.source);
  expectNoPrivateValues(
    [
      watchStore.summary(row.id),
      watchStore.list(),
      watchStore.detail(row.id),
      sent,
    ],
    PRIVATE,
  );
});

it("an empty workflow is a valid baseline", async () => {
  github.runs = new Map();
  expect(await create({ frequency: "once", event: "completed" })).toBe(
    undefined,
  );
  expect(only().progress.cursor.actionsWorkflow).toEqual({
    page: [],
    tracked: [],
  });
});

it("setup reads only the first page, however long the workflow's history", async () => {
  github.runs = runRange(250, 1);
  expect(await create()).toBeUndefined();
  expect(github.calls).toEqual(SETUP_READS);
  expect(pageOf(only())).toHaveLength(100);
});

it.each([
  [
    "a workflow GitHub can't find",
    (path: string) =>
      path.endsWith(`/workflows/${WORKFLOW_FILE}`)
        ? Response.json({ message: WORKFLOW_SENTINEL }, { status: 404 })
        : undefined,
    "couldn't find this workflow file",
  ],
  [
    "a malformed run page",
    (path: string) =>
      path.endsWith("/runs")
        ? Response.json({ total_count: 1, workflow_runs: [{ id: 1 }] })
        : undefined,
    "incomplete or inconsistent",
  ],
  [
    "a repository GitHub can't find",
    (path: string) =>
      path === "/repos/acme/web"
        ? Response.json({ message: WORKFLOW_SENTINEL }, { status: 404 })
        : undefined,
    "",
  ],
])(
  "%s refuses the create with its fixed text, writing nothing",
  async (_name, answer, text) => {
    github.override = answer;
    const error = await create();
    expect(error).toMatchObject({ message: expect.stringContaining(text) });
    expect(JSON.stringify(error)).not.toContain(WORKFLOW_SENTINEL);
    expect(watchStore.list()).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

const UNSAFE_FILES = [
  ".github/workflows/deploy.yml",
  "deploy",
  "deploy.yml.txt",
  "deploy.YML",
  ".yml",
  "../deploy.yml",
  "dep loy.yml",
  "dep%20loy.yml",
  " deploy.yml",
  "deploy.yml ",
  `${"a".repeat(92)}.yml`,
  "",
];

it("a direct create takes exactly its own keys, refusing a missing, mixed, foreign or unsafe field before any request", async () => {
  const base = { ...fields, sessionId: caller };
  const omit = (key: keyof typeof base) => {
    const copy: Record<string, unknown> = { ...base };
    delete copy[key];
    return copy;
  };
  const bad: Array<Record<string, unknown>> = [
    omit("repo"),
    omit("workflowFile"),
    omit("event"),
    omit("frequency"),
    { ...base, event: "failure" },
    { ...base, event: "success" },
    { ...base, event: ["failures"] },
    { ...base, frequency: "always" },
    { ...base, repo: "https://github.com/acme/web" },
    { ...base, repo: "acme/web/actions" },
    { ...base, repo: "acme" },
    ...UNSAFE_FILES.map((workflowFile) => ({ ...base, workflowFile })),
    { ...base, workflowFile: 7 },
    {
      ...base,
      url: "https://github.com/acme/web/actions/workflows/deploy.yml",
    },
    { ...base, runId: 1 },
    { ...base, number: 1 },
    { ...base, start: "includeCurrent" },
    { ...base, workflowId: 3160 },
    { ...base, actionsWorkflowPin: WORKFLOW_PINS },
    { ...base, cursor: { actionsWorkflow: { page: [], tracked: [] } } },
    { ...base, source: "githubActionsRun", runId: 1 },
  ];
  const msg = { type: "changeWatch", requestId: "r" };
  for (const command of bad) {
    expect([command, validateClientMessage({ ...msg, command })]).toEqual([
      command,
      expect.objectContaining({ ok: false }),
    ]);
    for (const attempt of [
      () =>
        saveWatchCreate(
          command as unknown as GithubActionsWorkflowWatchCreate,
          () => {},
        ),
      () =>
        previewWatchCreate(
          command as unknown as GithubActionsWorkflowWatchCreate,
        ),
    ])
      await expect(
        attempt().then(
          () => "accepted",
          () => "refused",
        ),
      ).resolves.toBe("refused");
    expect([command, github.calls]).toEqual([command, []]);
  }
  for (const command of [
    base,
    { ...base, frequency: "once" },
    { ...base, event: "completed" },
    { ...base, workflowFile: "ci.yaml" },
    { ...base, workflowFile: "a.yml" },
    { ...base, workflowFile: `${"a".repeat(91)}.yml` },
    { ...base, workflowFile: "_build-1.2.yml" },
    { ...base, repo: "Acme-1/web.site_x" },
  ])
    expect([command, validateClientMessage({ ...msg, command })]).toEqual([
      command,
      expect.objectContaining({ ok: true }),
    ]);
  expect(watchStore.list()).toEqual([]);
});

it("the published watch_manage schema refuses what the runtime refuses", async () => {
  const valid = [
    TOOL_CREATE,
    { ...TOOL_CREATE, frequency: "once" },
    { ...TOOL_CREATE, event: "completed" },
    { ...TOOL_CREATE, workflowFile: `${"a".repeat(91)}.yml` },
    { ...TOOL_CREATE, workflowFile: "a.yml" },
    { ...TOOL_CREATE, workflowFile: "-.yml" },
    { ...TOOL_CREATE, workflowFile: "a.yaml" },
    { ...TOOL_CREATE, workflowFile: `${"a".repeat(91)}.yaml` },
  ];
  const { event: _event, ...noEvent } = TOOL_CREATE;
  const { workflowFile: _file, ...noFile } = TOOL_CREATE;
  const invalid = [
    noEvent,
    noFile,
    { ...TOOL_CREATE, event: "failure" },
    { ...TOOL_CREATE, runId: 1 },
    {
      ...TOOL_CREATE,
      url: "https://github.com/acme/web/actions/workflows/deploy.yml",
    },
    { ...TOOL_CREATE, start: "includeCurrent" },
    { ...TOOL_CREATE, actionsWorkflowPin: WORKFLOW_PINS },
    ...UNSAFE_FILES.map((workflowFile) => ({ ...TOOL_CREATE, workflowFile })),
  ];
  for (const request of valid)
    expect([request, Value.Check(manage!.parameters, { request })]).toEqual([
      request,
      true,
    ]);
  for (const request of invalid)
    await expect(manage!.execute({ request }, ctx())).rejects.toThrow();
  expect(github.calls).toEqual([]);
  expect(approvalsForSession(caller)).toEqual([]);
});

/** The published schema's workflow create fields. */
function workflowCreateSchema(): Record<string, any> {
  const variants = (
    manage!.parameters as unknown as {
      properties: { request: { oneOf: Array<Record<string, any>> } };
    }
  ).properties.request.oneOf;
  return variants.find(
    (variant) =>
      variant.properties?.source?.const === "githubActionsWorkflow" &&
      variant.properties?.operation?.const === "create",
  )!.properties;
}

it("the schema's workflow file bounds are the runtime grammar's: 5 to 96 characters", async () => {
  expect(workflowCreateSchema().workflowFile).toMatchObject({
    minLength: 5,
    maxLength: 96,
  });
  const msg = { type: "changeWatch", requestId: "r" };
  const base = { ...fields, sessionId: caller };
  for (const [workflowFile, accepted] of [
    ["a.yml", true],
    [`${"a".repeat(91)}.yaml`, true],
    [".yml", false],
    [`${"a".repeat(92)}.yaml`, false],
  ] as const) {
    const request = { ...TOOL_CREATE, workflowFile };
    expect([
      workflowFile,
      Value.Check(manage!.parameters, { request }),
    ]).toEqual([workflowFile, accepted]);
    expect([
      workflowFile,
      validateClientMessage({ ...msg, command: { ...base, workflowFile } }).ok,
    ]).toEqual([workflowFile, accepted]);
  }
  // A shortest name passes the schema and the runtime and reaches GitHub,
  // which here knows only deploy.yml.
  github.calls = [];
  await expect(
    manage!.execute(
      { request: { ...TOOL_CREATE, workflowFile: "a.yml" } },
      ctx(),
    ),
  ).rejects.toThrow("couldn't find this workflow file");
  expect(github.calls).toContain("/repos/acme/web/actions/workflows/a.yml");
});

it("the published event description states what setup and later checks see, without promising every attempt", () => {
  const text = workflowCreateSchema().event.description as string;
  for (const claim of [
    "Setup is silent: attempts already finished never match, and unfinished runs among the newest 100 are followed.",
    "Later checks read the newest 100 runs and page deeper for new runs back to the last checkpoint and for followed unfinished runs, at most 1,000 runs.",
    "A rerun of a run last seen finished is picked up only within the newest 100;",
    "once followed, a run's latest attempt matches when it finishes, even deeper or after a newer attempt replaced it.",
    "GitHub can replace attempts between checks",
  ])
    expect(text).toContain(claim);
  for (const wrong of [
    "Runs finished before setup never match",
    "each later finished attempt, a rerun included, matches once",
    "pages deeper only for runs it already follows",
    "matches only if a check sees it among the newest 100",
  ])
    expect(text).not.toContain(wrong);
});

it("a proposal reads what setup reads and owes nothing; execution reads again and its baseline is what it saw then, so runs finished meanwhile never prompt", async () => {
  const card = await propose();
  expect(github.calls).toEqual(SETUP_READS);
  expect(card.body).toMatchObject({
    operation: "create",
    settings: {
      frequency: "continuous",
      source: DEFINITION.source,
    },
  });
  expectNoPrivateValues(card.body, PRIVATE);
  expect(watchStore.list()).toEqual([]);
  github.runs.set(9, finishedRun("failure"));
  github.runs.set(7, finishedRun("timed_out"));
  github.calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(github.calls).toEqual(SETUP_READS);
  const row = only();
  expect(row.definition).toEqual(DEFINITION);
  expect(pageOf(row)).toEqual([
    [9, "completed"],
    [8, "completed"],
    [7, "completed"],
  ]);
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.progress.actionsWorkflowSessionId).toBe(caller);
  expect(wakes).toEqual([]);
});

it.each([
  ["another account", () => void (github.user = { id: 43, login: "Octo" })],
  ["a replaced workflow", () => void (github.workflowNode = "W_kwDOReplaced")],
  ["a disabled integration", () => updateGithubSettings({ enabled: false })],
])(
  "refuses execution after %s, with no Watch written",
  async (_name, change) => {
    const card = await propose();
    change();
    github.calls = [];
    const result = await approve(card);
    updateGithubSettings({ enabled: true });
    expect(result.card.status).toBe("failed");
    expect(approvalForId(card.id)?.error).not.toContain(WORKFLOW_SENTINEL);
    expect(approvalForId(card.id)?.error).not.toContain("W_kwDO");
    expect(watchStore.forSession(caller)).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

it.each<[string, (binding: Record<string, unknown>) => void]>([
  ["a missing workflow pin", (b) => void delete b.actionsWorkflowPin],
  [
    "a swapped workflow node",
    (b) =>
      void ((b.actionsWorkflowPin as Record<string, unknown>).workflowNodeId =
        "W_kwDOSwapped"),
  ],
  [
    "an extra pin key",
    (b) => void ((b.actionsWorkflowPin as Record<string, unknown>).page = 1),
  ],
  [
    "another workflow file in its source",
    (b) =>
      void ((b.source as Record<string, unknown>).workflowFile = "other.yml"),
  ],
  [
    "another event in its source",
    (b) => void ((b.source as Record<string, unknown>).event = "completed"),
  ],
  [
    "an extra key",
    (b) => void (b.cursor = { actionsWorkflow: { page: [], tracked: [] } }),
  ],
  ["a missing authority", (b) => void delete b.authority],
  ["a run Watch's pin", (b) => void (b.actionsRunPin = { nodeId: "WFR_1" })],
])(
  "refuses a restored create with %s, writing nothing",
  async (_name, edit) => {
    const card = await propose();
    restore(card, edit);
    github.calls = [];
    expect((await approve(card)).card.status).toBe("failed");
    expect(watchStore.forSession(caller)).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

it("a session grant executes the create with the same reads", async () => {
  grantApprovalForSession(caller, "watch:create");
  const card = await propose();
  github.calls = [];
  await runAutoApprovals(caller, false);
  expect(approvalForId(card.id)?.status).toBe("executed");
  expect(github.calls).toEqual(SETUP_READS);
  expect(only().definition).toEqual(DEFINITION);
});

/**
 * Each send of a create, direct or approved: execution proves the reviewed
 * repository before it reads the workflow it names.
 */
const CUTS = [
  ["the account read", 1],
  ["the repository read", 2],
  ["the workflow read", 3],
  ["the page read", 4],
] as const;

it.each(CUTS)(
  "a granted create whose grant is revoked during %s sends nothing after it and writes nothing",
  async (_name, cut) => {
    grantApprovalForSession(caller, "watch:create");
    const card = await propose();
    github.calls = [];
    github.override = () => {
      if (github.calls.length === cut)
        revokeApprovalGrant(caller, "watch:create");
    };
    await runAutoApprovals(caller, false);
    expect(approvalForId(card.id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("revoked"),
    });
    expect(github.calls).toHaveLength(cut);
    expect(watchStore.list()).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

/** The repository GitHub answers with now, unlike the one the card reviewed. */
const REPOSITORY_ANSWERS = [
  [
    "missing",
    () => Response.json({ message: WORKFLOW_SENTINEL }, { status: 404 }),
  ],
  [
    "replaced",
    () =>
      Response.json({
        id: 56,
        node_id: "R_kgDOReplaced",
        full_name: "acme/web",
      }),
  ],
] as const;

it.each(
  (["by approval", "by grant"] as const).flatMap((how) =>
    (["an empty", "a nonempty"] as const).flatMap((workflow) =>
      REPOSITORY_ANSWERS.map(
        ([repository, answer]) => [how, workflow, repository, answer] as const,
      ),
    ),
  ),
)(
  "a create executed %s for %s workflow whose repository is now %s reads nothing past the repository and inserts nothing",
  async (how, workflow, _repository, answer) => {
    if (workflow === "an empty") github.runs = new Map();
    if (how === "by grant") grantApprovalForSession(caller, "watch:create");
    const card = await propose();
    expect(github.calls).toEqual(SETUP_READS);
    github.calls = [];
    github.override = (path: string) =>
      path === REPO_PATH ? answer() : undefined;
    if (how === "by grant") await runAutoApprovals(caller, false);
    else await approve(card);
    expect(approvalForId(card.id)?.status).toBe("failed");
    expect(approvalForId(card.id)?.error).not.toContain(WORKFLOW_SENTINEL);
    expect(github.calls).toEqual(SETUP_READS.slice(0, 2));
    expect(watchStore.list()).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

it.each(["an empty", "a nonempty"])(
  "control: a create executed for %s workflow whose repository is the reviewed one inserts its baseline",
  async (workflow) => {
    if (workflow === "an empty") github.runs = new Map();
    const card = await propose();
    github.calls = [];
    expect((await approve(card)).card.status).toBe("executed");
    expect(github.calls).toEqual(SETUP_READS);
    expect(only().definition).toEqual(DEFINITION);
  },
);

it.each(CUTS)(
  "a manual create whose view moves away during %s sends nothing after it",
  async (_name, cut) => {
    const other = session();
    github.override = () => {
      if (github.calls.length === cut)
        vi.mocked(connection.viewingSessionId).mockReturnValue(other);
    };
    expect(await create()).toBeDefined();
    expect(github.calls).toHaveLength(cut);
    expect(watchStore.list()).toEqual([]);
  },
);

/** The card's stored record, replaced as another writer or a restore could. */
function replaceCard(
  card: ApprovalCard,
  edit: (stored: {
    settings: Record<string, unknown> & { source: Record<string, unknown> };
    binding: Record<string, unknown> & { source: Record<string, unknown> };
  }) => void,
) {
  const stored = approvalStore.get(card.id)!;
  const body = stored.card.body as unknown as {
    settings: Record<string, unknown> & { source: Record<string, unknown> };
  };
  edit({
    settings: body.settings,
    binding: stored.context.createBinding as Record<string, unknown> & {
      source: Record<string, unknown>;
    },
  });
  approvalStore.update(stored);
}

type Replacement = Parameters<Parameters<typeof replaceCard>[1]>[0];
const CARD_REPLACEMENTS = [
  [
    "another workflow on the card and its binding",
    (r: Replacement) => {
      r.settings.source.workflowFile = "other.yml";
      r.binding.source.workflowFile = "other.yml";
    },
  ],
  [
    "another event on the card and its binding",
    (r: Replacement) => {
      r.settings.source.event = "completed";
      r.binding.source.event = "completed";
    },
  ],
  [
    "its private workflow pin swapped",
    (r: Replacement) =>
      void ((
        r.binding.actionsWorkflowPin as Record<string, unknown>
      ).workflowId = 3161),
  ],
  [
    "Once on the card",
    (r: Replacement) => void (r.settings.frequency = "once"),
  ],
] as const;

it.each(
  CUTS.flatMap(([stage, cut]) =>
    CARD_REPLACEMENTS.map(([name, edit]) => [name, stage, cut, edit] as const),
  ),
)(
  "an executing create whose card has %s during %s sends nothing more, writes nothing and wakes nothing",
  async (_name, _stage, cut, edit) => {
    const card = await propose();
    github.calls = [];
    github.override = () => {
      if (github.calls.length === cut) replaceCard(card, edit);
    };
    expect((await approve(card)).card.status).toBe("failed");
    expect(github.calls).toHaveLength(cut);
    expect(watchStore.list()).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

it("watch_read lists the workflow, never the account, pins or cursor", async () => {
  expect(await create()).toBeUndefined();
  const listed = await read!.execute({}, ctx());
  expect(listed.details).toMatchObject({
    watches: [{ frequency: "continuous", source: DEFINITION.source }],
  });
  expectNoPrivateValues(listed.details, PRIVATE);
  const detail = await read!.execute({ id: only().id }, ctx());
  expect(detail.details).toMatchObject({ source: DEFINITION.source });
  expectNoPrivateValues(detail.details, PRIVATE);
});

/** A paused Watch, nothing owed. */
async function pausedWatch(): Promise<string> {
  expect(await create()).toBeUndefined();
  const { id } = only();
  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  return id;
}

it("an edit can rename, reprompt and switch Once and Continuous, by hand or by card, reading nothing and keeping the cursor; the source never changes", async () => {
  const id = await pausedWatch();
  const cursor = structuredClone(only().progress.cursor);
  let { version } = watchStore.get(id)!;
  github.calls = [];
  await changeWatch(
    { kind: "update", id, version, edit: { frequency: "once" } },
    () => false,
  );
  expect(only().definition.frequency).toBe("once");
  ({ version } = watchStore.get(id)!);
  const card = await propose({
    operation: "update",
    id,
    version,
    edit: { name: "Renamed", prompt: "Look again.", frequency: "continuous" },
  });
  expect((await approve(card)).card.status).toBe("executed");
  expect(github.calls).toEqual([]);
  expect(only()).toMatchObject({
    definition: {
      ...DEFINITION,
      name: "Renamed",
      reaction: { kind: "promptSession", prompt: "Look again." },
      frequency: "continuous",
    },
    progress: { cursor },
  });
  ({ version } = watchStore.get(id)!);
  for (const edit of [
    { event: "completed" },
    { workflowFile: "other.yml" },
    { repo: "acme/other" },
  ])
    await expect(
      manage!.execute(
        { request: { operation: "update", id, version, edit } },
        ctx(),
      ),
    ).rejects.toThrow();
  expect(only().definition.source).toEqual(DEFINITION.source);
});

it("an agent resume proves the Watch's own account again and reads no workflow, keeping the cursor", async () => {
  const id = await pausedWatch();
  const cursor = structuredClone(only().progress.cursor);
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "resume", id, version });
  expectNoPrivateValues(card.body, PRIVATE);
  github.calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(github.calls).toEqual(["/user"]);
  expect(only()).toMatchObject({ state: "active", progress: { cursor } });
});

it("an agent resume of a Watch restored with a damaged cursor is refused at proposal: no card and no read", async () => {
  const id = await pausedWatch();
  const progress = structuredClone(
    watchStore.get(id)!.progress,
  ) as unknown as Record<string, unknown>;
  progress.cursor = {
    actionsWorkflow: { page: [{ runNumber: 0 }], tracked: [] },
  };
  getDb()
    .prepare("UPDATE session_watches SET progress_json = ? WHERE id = ?")
    .run(JSON.stringify(progress), id);
  closeDb();
  const { version } = watchStore.get(id)!;
  github.calls = [];
  await expect(
    manage!.execute({ request: { operation: "resume", id, version } }, ctx()),
  ).rejects.toThrow("saved progress can't be read");
  expect(approvalsForSession(caller)).toEqual([]);
  expect(github.calls).toEqual([]);
  expect(watchStore.get(id)!.state).toBe("paused");
});

it("an edit card whose Watch's workflow pin was replaced after the proposal changes nothing", async () => {
  const id = await pausedWatch();
  const { version } = watchStore.get(id)!;
  const card = await propose({
    operation: "update",
    id,
    version,
    edit: { name: "Renamed" },
  });
  const definition = structuredClone(
    watchStore.get(id)!.definition,
  ) as unknown as Record<string, unknown>;
  (definition.actionsWorkflowPin as Record<string, unknown>).workflowNodeId =
    "W_kwDOSwapped";
  getDb()
    .prepare("UPDATE session_watches SET definition_json = ? WHERE id = ?")
    .run(JSON.stringify(definition), id);
  closeDb();
  const replaced = watchStore.get(id)!;
  expect((await approve(card)).card.status).toBe("failed");
  expect(watchStore.get(id)!.version).toBe(version);
  expect(watchStore.get(id)!.definition).toEqual(replaced.definition);
});

it("a resume whose card is replaced during its account proof is refused before any write", async () => {
  const id = await pausedWatch();
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "resume", id, version });
  github.calls = [];
  github.override = (path) => {
    if (path !== "/user") return;
    const stored = approvalStore.get(card.id)!;
    (
      stored.card.body as unknown as { settings: { name: string } }
    ).settings.name = "Swapped";
    approvalStore.update(stored);
  };
  expect((await approve(card)).card.status).toBe("failed");
  expect(github.calls).toEqual(["/user"]);
  expect(watchStore.get(id)!.state).toBe("paused");
});

it("control: a paused Watch can be removed by card", async () => {
  const id = await pausedWatch();
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "delete", id, version });
  github.calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(github.calls).toEqual([]);
  expect(watchStore.get(id)).toBeUndefined();
});

describe("an agent reads and manages a workflow Watch only as the session it was created for", () => {
  const BINDING = "actionsWorkflowSessionId";
  let enterprise: string;
  const ctxOf = (sessionId: string) => ({
    ...ctx(),
    session: { ...ctx().session, sessionId },
  });
  const rawOf = (id: string) =>
    getDb().prepare("SELECT * FROM session_watches WHERE id = ?").get(id);
  const historyOf = (id: string) =>
    getDb()
      .prepare("SELECT * FROM session_watch_history WHERE watch_id = ?")
      .all(id);
  const ids = (details: unknown) =>
    (details as { watches: Array<{ id: string }> }).watches.map(({ id }) => id);

  beforeEach(() => {
    enterprise = randomUUID();
    sessionStore.upsert({
      id: enterprise,
      harness: "pi",
      agentType: "developer",
      title: "Enterprise session",
      messageCount: 1,
      requiresEnterprise: true,
    });
    sessions.push(enterprise);
  });

  /** A workflow Watch made by hand on that session's own connection. */
  async function watchOn(sessionId: string): Promise<string> {
    const own = caller;
    caller = sessionId;
    try {
      expect(await create({}, `create-${randomUUID()}`)).toBeUndefined();
    } finally {
      caller = own;
    }
    return watchStore.forSession(sessionId).at(-1)!.id;
  }

  /** Damage what is stored, as a restart then reads it. */
  function rewrite(
    id: string,
    edit: (
      definition: Record<string, unknown>,
      progress: Record<string, unknown>,
    ) => void,
  ) {
    const stored = rawOf(id) as {
      definition_json: string;
      progress_json: string;
    };
    const definition = JSON.parse(stored.definition_json) as Record<
      string,
      unknown
    >;
    const progress = JSON.parse(stored.progress_json) as Record<
      string,
      unknown
    >;
    edit(definition, progress);
    getDb()
      .prepare(
        "UPDATE session_watches SET definition_json = ?, progress_json = ? WHERE id = ?",
      )
      .run(JSON.stringify(definition), JSON.stringify(progress), id);
    closeDb();
  }

  function move(id: string, sessionId: string) {
    getDb()
      .prepare("UPDATE session_watches SET session_id = ? WHERE id = ?")
      .run(sessionId, id);
    closeDb();
  }

  const request = (operation: string, id: string) => ({
    operation,
    id,
    version: watchStore.get(id)!.version,
    ...(operation === "update" ? { edit: { name: "Renamed" } } : {}),
  });

  /** Everything an agent may not see or change of this Watch, from `from`. */
  async function hidden(id: string, from: string) {
    const stored = rawOf(id);
    const history = historyOf(id);
    const absent = await read!.execute({ id: randomUUID() }, ctxOf(from)).then(
      () => undefined,
      (error: Error) => error.message,
    );
    expect(absent).toBe("Watch not found.");
    github.calls = [];
    await expect(read!.execute({ id }, ctxOf(from))).rejects.toThrow(absent);
    for (const operation of ["pause", "delete", "update", "resume"])
      await expect(
        manage!.execute({ request: request(operation, id) }, ctxOf(from)),
      ).rejects.toThrow(absent);
    expect(approvalsForSession(from)).toEqual([]);
    expect(github.calls).toEqual([]);
    expect(rawOf(id)).toEqual(stored);
    expect(historyOf(id)).toEqual(history);
  }

  it("a Watch whose row names an ordinary session but whose binding names the enterprise one is neither listed, read nor managed there, and never offered to the original", async () => {
    const consistent = await watchOn(enterprise);
    const moved = await watchOn(enterprise);
    const healthy = await watchOn(caller);
    move(moved, caller);
    github.calls = [];
    const listed = await read!.execute({}, ctxOf(caller));
    expect(ids(listed.details)).toEqual([healthy]);
    expect(listed.details).toMatchObject({ count: 1, truncated: false });
    const first = await read!.execute({ maxResults: 1 }, ctxOf(caller));
    expect(ids(first.details)).toEqual([healthy]);
    await hidden(moved, caller);
    const own = await read!.execute({}, ctxOf(enterprise));
    expect(ids(own.details)).toEqual([consistent]);
    await hidden(moved, enterprise);
    await hidden(consistent, caller);
    expect(github.calls).toEqual([]);
  });

  it.each<[string, (p: Record<string, unknown>, other: string) => void]>([
    ["no session binding", (p) => void delete p[BINDING]],
    ["a malformed session binding", (p) => void (p[BINDING] = 7)],
    ["an empty session binding", (p) => void (p[BINDING] = "")],
    ["another session's binding", (p, other) => void (p[BINDING] = other)],
  ])(
    "a Watch with %s is hidden from agents, but its user still sees, pauses and removes it, its bytes kept",
    async (_name, damage) => {
      const id = await watchOn(caller);
      const healthy = await watchOn(caller);
      rewrite(id, (_d, p) => damage(p, enterprise));
      expect(ids((await read!.execute({}, ctxOf(caller))).details)).toEqual([
        healthy,
      ]);
      await hidden(id, caller);
      await hidden(id, enterprise);
      const stored = rawOf(id) as { progress_json: string };
      expect(watchDetailForUser(id)).toMatchObject({ id });
      await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
      expect(watchStore.get(id)!.state).toBe("paused");
      expect((rawOf(id) as typeof stored).progress_json).toBe(
        stored.progress_json,
      );
      await changeWatch({ kind: "delete", id }, () => false);
      expect(watchStore.get(id)).toBeUndefined();
      expect(watchStore.get(healthy)!.state).toBe("active");
    },
  );

  it.each<
    [
      string,
      (
        d: Record<string, unknown>,
        p: Record<string, unknown>,
        other: string,
      ) => void,
    ]
  >([
    [
      "another kind's record carrying another session's binding",
      (d, p, other) => {
        d.source = { kind: "githubIssueState", repo: "acme/web", number: 7 };
        p[BINDING] = other;
      },
    ],
    [
      "a record whose source is lost, carrying another session's binding",
      (d, p, other) => {
        delete d.source;
        p[BINDING] = other;
      },
    ],
    [
      "an Actions run record carrying the workflow binding of another session",
      (d, p, other) => {
        d.source = { kind: "githubActionsRun", repo: "acme/web", runId: 1 };
        p[BINDING] = other;
      },
    ],
    [
      "a record whose source is lost, with run evidence beside its workflow pin",
      (d, p) => {
        delete d.source;
        d.actionsRunPin = {
          nodeId: "WFR_1",
          repositoryId: 41,
          repositoryNodeId: WORKFLOW_REPO_NODE,
        };
        delete p[BINDING];
      },
    ],
  ])(
    "workflow evidence on %s never makes it the row's",
    async (_name, damage) => {
      const id = await watchOn(caller);
      const healthy = await watchOn(caller);
      rewrite(id, (d, p) => damage(d, p, enterprise));
      expect(ids((await read!.execute({}, ctxOf(caller))).details)).toEqual([
        healthy,
      ]);
      await hidden(id, caller);
      expect(watchDetailForUser(id)).toMatchObject({ id });
    },
  );

  it("control: a lost source whose binding still names its own session reads as before", async () => {
    const id = await watchOn(caller);
    rewrite(id, (d) => void delete d.source);
    expect(ids((await read!.execute({}, ctxOf(caller))).details)).toEqual([id]);
    expect((await read!.execute({ id }, ctxOf(caller))).details).toMatchObject({
      id,
    });
  });

  it("control: unrelated damage on a same-session Watch keeps its reads, pause and removal, and refuses its edit and resume", async () => {
    const id = await watchOn(caller);
    rewrite(
      id,
      (_d, p) =>
        void (p.cursor = { actionsWorkflow: { page: 7, tracked: [] } }),
    );
    const stored = rawOf(id) as { progress_json: string };
    expect(ids((await read!.execute({}, ctxOf(caller))).details)).toEqual([id]);
    expect((await read!.execute({ id }, ctxOf(caller))).details).toMatchObject({
      id,
      sessionId: caller,
      state: "active",
    });
    await expect(
      manage!.execute({ request: request("update", id) }, ctxOf(caller)),
    ).rejects.toThrow("saved progress can't be read");
    github.calls = [];
    const pause = await propose(request("pause", id));
    expect((await approve(pause)).card.status).toBe("executed");
    expect(watchStore.get(id)!.state).toBe("paused");
    expect((rawOf(id) as typeof stored).progress_json).toBe(
      stored.progress_json,
    );
    await expect(
      manage!.execute({ request: request("resume", id) }, ctxOf(caller)),
    ).rejects.toThrow("saved progress can't be read");
    const removal = await propose(request("delete", id));
    expect((await approve(removal)).card.status).toBe("executed");
    expect(watchStore.get(id)).toBeUndefined();
    expect(github.calls).toEqual([]);
  });

  it("control: a healthy Watch in another visible ordinary session is listed, read and paused by card from here", async () => {
    const other = session();
    const id = await watchOn(other);
    const listed = await read!.execute(
      { targetSessionId: other },
      ctxOf(caller),
    );
    expect(ids(listed.details)).toEqual([id]);
    github.calls = [];
    const pause = await propose(request("pause", id));
    expect(pause.body).toMatchObject({
      grantEligible: false,
      target: { sessionId: other },
    });
    expect((await approve(pause)).card.status).toBe("executed");
    expect(watchStore.get(id)!.state).toBe("paused");
    expect(github.calls).toEqual([]);
  });

  it.each(["pause", "delete"])(
    "a %s card issued before the binding stopped agreeing changes nothing",
    async (operation) => {
      const id = await watchOn(caller);
      const card = await propose(request(operation, id));
      rewrite(id, (_d, p) => void (p[BINDING] = enterprise));
      const stored = rawOf(id);
      github.calls = [];
      expect((await approve(card)).card.status).toBe("failed");
      expect(rawOf(id)).toEqual(stored);
      expect(github.calls).toEqual([]);
    },
  );

  it("a granted pause whose Watch's binding stopped agreeing before the idle edge changes nothing", async () => {
    const id = await watchOn(caller);
    grantApprovalForSession(caller, "watch:pause");
    const card = await propose(request("pause", id));
    expect(card.autoApproved).toBe(true);
    rewrite(id, (_d, p) => void (p[BINDING] = enterprise));
    const stored = rawOf(id);
    await runAutoApprovals(caller, false);
    expect(approvalForId(card.id)?.status).toBe("failed");
    expect(rawOf(id)).toEqual(stored);
  });

  it("a resume whose binding stops agreeing during its account proof writes nothing", async () => {
    const id = await watchOn(caller);
    await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
    const card = await propose(request("resume", id));
    github.calls = [];
    github.override = (path) => {
      if (path !== "/user") return;
      const stored = rawOf(id) as { progress_json: string };
      const progress = JSON.parse(stored.progress_json) as Record<
        string,
        unknown
      >;
      progress[BINDING] = enterprise;
      getDb()
        .prepare("UPDATE session_watches SET progress_json = ? WHERE id = ?")
        .run(JSON.stringify(progress), id);
    };
    expect((await approve(card)).card.status).toBe("failed");
    expect(github.calls).toEqual(["/user"]);
    expect(watchStore.get(id)!.state).toBe("paused");
  });
});
