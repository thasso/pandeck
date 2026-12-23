/**
 * Creating a GitHub Actions run Watch (`docs/watches.md`): one run named by
 * its exact link or by repository and run ID, always Once, refused rather
 * than corrected before any request; by hand on the open session's own
 * connection, and by an agent through a card that pins the account and the
 * run. A proposal proves the account and reads the run once to pin it,
 * owing nothing; execution reads the run again and owes a run already
 * completed then at once, in the same write as its cursor and history.
 * A stubbed GitHub REST API on the local PAT route; no live GitHub or
 * credentials.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubActionsRunCreate.test.ts
 */
import { randomUUID } from "node:crypto";
import type { ApprovalCard, ServerMessage } from "@assistant/shared";
import type { GithubActionsRunWatchCreate } from "@assistant/shared/watches";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Connection } from "../connection.ts";
import { approvalStore } from "../db/approvalStore.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { isGithubActionsRunWatch, watchStore } from "../db/watchStore.ts";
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
import { expectNoPrivateValues } from "../test/privateValues.ts";
import { watchTools } from "../tools/watchTools.ts";
import { validateClientMessage } from "../validateClientMessage.ts";
import { setDeliveryWake } from "../deliveryWake.ts";
import {
  changeWatch,
  previewWatchCreate,
  saveWatchCreate,
  watchDetailForUser,
} from "./watchCommands.ts";
import { GITHUB_WATCH_INTERVAL_MS } from "./watchGithubPolling.ts";

const TOKEN = "fake-github-actions-run-create-0001";
const SENTINEL = "SENTINEL-ACTIONS-RUN-CREATE-TEXT";
const RUN = 51288089270;
const RUN_URL = `https://github.com/acme/web/actions/runs/${RUN}`;
const RUN_PATH = `/repos/acme/web/actions/runs/${RUN}`;
const RUN_NODE = "WFR_kwLOActionsRunCreate";
const REPO_NODE = "R_kgDOActionsRunCreate";
const READS = ["/user", RUN_PATH];
const [read, manage] = watchTools;
/** What no summary, list, card or read may show of an Actions run Watch. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "actionsRunPin",
    "nodeId",
    "repositoryId",
    "repositoryNodeId",
    "cursor",
  ],
  texts: [RUN_NODE, REPO_NODE, "R_kgDO", "WFR_", TOKEN, SENTINEL, "local-pat"],
  values: ["Octo", "octo"],
  numbers: [42, 41],
};

const sessions: string[] = [];
let caller: string;
let connection: Connection;
let sent: ServerMessage[];
let calls: string[];
let user: { id: number; login: string };
let run: {
  status: string;
  conclusion: string | null;
  attempt: number;
  nodeId: string;
};
/** Runs before GitHub answers each request; may replace the answer. */
let onPath: ((path: string) => Response | Promise<Response> | void) | undefined;
let wakes: string[];

const fields = {
  kind: "create",
  source: "githubActionsRun",
  name: "  Run   finished ",
  url: RUN_URL,
  prompt: "Check the run.",
  frequency: "once",
} as const;
const TOOL_CREATE = {
  operation: "create",
  source: "githubActionsRun",
  name: "Run finished",
  repo: "acme/web",
  runId: RUN,
  prompt: "Check the run.",
  frequency: "once",
} as const;

function session() {
  const id = randomUUID();
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "GitHub Actions run session",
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
  calls = [];
  user = { id: 42, login: "Octo" };
  run = {
    status: "completed",
    conclusion: "failure",
    attempt: 1,
    nodeId: RUN_NODE,
  };
  onPath = undefined;
  wakes = [];
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      const custom = await onPath?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, bio: SENTINEL });
      if (path === RUN_PATH)
        return Response.json({
          id: RUN,
          node_id: run.nodeId,
          name: SENTINEL,
          head_branch: SENTINEL,
          status: run.status,
          conclusion: run.conclusion,
          run_attempt: run.attempt,
          html_url: RUN_URL,
          repository: { id: 41, node_id: REPO_NODE, full_name: "acme/web" },
        });
      return Response.json({ message: SENTINEL }, { status: 404 });
    }),
  );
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
  toolCallId: "github-actions-run-watch-call",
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
  if (!isGithubActionsRunWatch(row))
    throw new Error("Expected an Actions run Watch");
  return row;
}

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

const DEFINITION = {
  name: "Run finished",
  source: { kind: "githubActionsRun", repo: "acme/web", runId: RUN },
  reaction: { kind: "promptSession", prompt: "Check the run." },
  frequency: "once",
  authority: { route: "local-pat", accountId: 42, login: "octo" },
  actionsRunPin: {
    nodeId: RUN_NODE,
    repositoryId: 41,
    repositoryNodeId: REPO_NODE,
  },
};

it("a link create of a run already completed proves the account, reads the run once and owes it at once, current, with its cursor and history, waking the open session", async () => {
  const before = Date.now();
  expect(await create()).toBeUndefined();
  expect(calls).toEqual(READS);
  const row = only();
  expect(row.definition).toEqual(DEFINITION);
  expect(row.progress.cursor).toEqual({ actionsRun: { attempt: 1 } });
  expect(row.progress.lastMatch).toEqual({
    id: expect.any(String),
    matchedAtMs: row.progress.lastCheckedAtMs,
    count: 1,
    actionsRun: {
      kind: "githubActionsRun",
      repo: "acme/web",
      runId: RUN,
      attempt: 1,
      conclusion: "failure",
      current: true,
    },
  });
  expect(row.progress.delivery).toMatchObject({ state: "pending" });
  const history = watchStore.detail(row.id)!.history;
  expect(history).toEqual([
    {
      id: row.progress.lastMatch!.id,
      count: 1,
      matchedAtMs: row.progress.lastCheckedAtMs,
      actionsRun: row.progress.lastMatch!.actionsRun,
      delivery: expect.objectContaining({ state: "pending" }),
    },
  ]);
  expect(row.nextCheckAtMs).toBeGreaterThanOrEqual(
    before + GITHUB_WATCH_INTERVAL_MS,
  );
  expect(wakes).toEqual([caller]);
  expect(watchStore.summary(row.id)).toMatchObject({
    frequency: "once",
    source: { kind: "githubActionsRun", repo: "acme/web", runId: RUN },
  });
  expect(watchStore.detail(row.id)!.source).toEqual({
    kind: "githubActionsRun",
    repo: "acme/web",
    runId: RUN,
  });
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

it("a repository and run ID create of a running run saves only its attempt: nothing owed, no wake", async () => {
  run = { ...run, status: "queued", conclusion: null, attempt: 3 };
  const { url: _url, ...byId } = { ...fields, repo: "acme/web", runId: RUN };
  await connection.handle({
    type: "changeWatch",
    requestId: "by-id",
    command: { ...byId, sessionId: caller },
  });
  expect(sent.find((msg) => msg.type === "error")).toBeUndefined();
  expect(calls).toEqual(READS);
  const row = only();
  expect(row.definition).toEqual(DEFINITION);
  expect(row.progress.cursor).toEqual({ actionsRun: { attempt: 3 } });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.progress.delivery).toBeUndefined();
  expect(watchStore.detail(row.id)!.history).toEqual([]);
  expect(wakes).toEqual([]);
});

it.each([
  [
    "a run GitHub can't find",
    () => Response.json({ message: SENTINEL }, { status: 404 }),
    "couldn't find the workflow run",
  ],
  [
    "a malformed run answer",
    () => Response.json({ id: RUN, status: SENTINEL }),
    "incomplete or inconsistent",
  ],
])(
  "%s refuses the create with its fixed text, writing nothing",
  async (_name, answer, text) => {
    onPath = (path) => (path === RUN_PATH ? answer() : undefined);
    const error = await create();
    expect(error).toMatchObject({ message: expect.stringContaining(text) });
    expect(JSON.stringify(error)).not.toContain(SENTINEL);
    expect(watchStore.list()).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

const UNSAFE_URLS = [
  `${RUN_URL}/`,
  `${RUN_URL}/attempts/2`,
  `${RUN_URL}/job/123`,
  `${RUN_URL}?check_suite_focus=true`,
  `${RUN_URL}#summary`,
  ` ${RUN_URL}`,
  `http://github.com/acme/web/actions/runs/${RUN}`,
  `https://www.github.com/acme/web/actions/runs/${RUN}`,
  `https://github.com:443/acme/web/actions/runs/${RUN}`,
  `https://user@github.com/acme/web/actions/runs/${RUN}`,
  `https://github.com/acme/web/actions/runs/0${RUN}`,
  "https://github.com/acme/web/actions/runs/0",
  "https://github.com/acme/web/actions/runs/1000000000000",
  "https://github.com/acme/%77eb/actions/runs/1",
  "https://github.com/acme/../actions/runs/1",
  "https://github.com/acme/web/pull/5",
];

it("a direct create takes exactly its own keys, refusing a missing, mixed, foreign or unsafe field and Continuous before any request", async () => {
  const base = { ...fields, sessionId: caller };
  const { url: _url, ...noLocator } = base;
  const byId = { ...noLocator, repo: "acme/web", runId: RUN };
  const { frequency: _frequency, ...noFrequency } = base;
  const bad: Array<Record<string, unknown>> = [
    noLocator,
    noFrequency,
    { ...base, frequency: "continuous" },
    { ...byId, frequency: "continuous" },
    { ...base, repo: "acme/web" },
    { ...base, runId: RUN },
    { ...byId, url: RUN_URL },
    { ...noLocator, repo: "acme/web" },
    { ...noLocator, runId: RUN },
    { ...byId, runId: 0 },
    { ...byId, runId: 1_000_000_000_000 },
    { ...byId, runId: String(RUN) },
    { ...byId, runId: 1.5 },
    { ...byId, repo: "https://github.com/acme/web" },
    { ...byId, repo: "acme/web/actions" },
    ...UNSAFE_URLS.map((url) => ({ ...base, url })),
    { ...base, url: "" },
    { ...base, start: "includeCurrent" },
    { ...base, attempt: 1 },
    { ...base, actionsRunPin: { nodeId: RUN_NODE } },
    { ...base, nodeId: RUN_NODE },
    { ...base, cursor: { actionsRun: { attempt: 1 } } },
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
          command as unknown as GithubActionsRunWatchCreate,
          () => {},
        ),
      () =>
        previewWatchCreate(command as unknown as GithubActionsRunWatchCreate),
    ])
      await expect(
        attempt().then(
          () => "accepted",
          () => "refused",
        ),
      ).resolves.toBe("refused");
    expect([command, calls]).toEqual([command, []]);
  }
  for (const command of [
    base,
    byId,
    { ...byId, runId: 1 },
    { ...byId, runId: 999_999_999_999 },
    { ...base, url: "https://github.com/Acme-1/web.site_x/actions/runs/7" },
  ])
    expect([command, validateClientMessage({ ...msg, command })]).toEqual([
      command,
      expect.objectContaining({ ok: true }),
    ]);
  expect(watchStore.list()).toEqual([]);
});

it("the published watch_manage schema refuses what the runtime refuses", async () => {
  const { repo: _repo, runId: _runId, ...noLocator } = TOOL_CREATE;
  const valid = [
    TOOL_CREATE,
    { ...noLocator, url: RUN_URL },
    { ...TOOL_CREATE, runId: 999_999_999_999 },
  ];
  const invalid = [
    { ...TOOL_CREATE, frequency: "continuous" },
    noLocator,
    { ...TOOL_CREATE, url: RUN_URL },
    { ...TOOL_CREATE, runId: 0 },
    { ...TOOL_CREATE, runId: 1_000_000_000_000 },
    { ...TOOL_CREATE, runId: String(RUN) },
    { ...TOOL_CREATE, start: "includeCurrent" },
    { ...TOOL_CREATE, actionsRunPin: { nodeId: RUN_NODE } },
  ];
  for (const request of valid)
    expect([request, Value.Check(manage!.parameters, { request })]).toEqual([
      request,
      true,
    ]);
  for (const request of invalid)
    await expect(manage!.execute({ request }, ctx())).rejects.toThrow();
  for (const url of UNSAFE_URLS)
    await expect(
      manage!.execute({ request: { ...noLocator, url } }, ctx()),
    ).rejects.toThrow();
  expect(calls).toEqual([]);
  expect(approvalsForSession(caller)).toEqual([]);
});

it("a proposal proves the account and reads the run to pin it, owing nothing; execution reads again and owes the run completed then", async () => {
  run = { ...run, status: "in_progress", conclusion: null };
  const card = await propose();
  expect(calls).toEqual(READS);
  expect(card.body).toMatchObject({
    operation: "create",
    settings: {
      frequency: "once",
      source: { kind: "githubActionsRun", repo: "acme/web", runId: RUN },
    },
  });
  expect(card.body).not.toHaveProperty("settings.pendingMatch", true);
  expectNoPrivateValues(card.body, PRIVATE);
  expect(watchStore.list()).toEqual([]);
  run = { ...run, status: "completed", conclusion: "success", attempt: 2 };
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(READS);
  const row = only();
  expect(row.definition).toEqual(DEFINITION);
  expect(row.progress.cursor).toEqual({ actionsRun: { attempt: 2 } });
  expect(row.progress.lastMatch).toMatchObject({
    count: 1,
    actionsRun: { attempt: 2, conclusion: "success", current: true },
  });
  expect(wakes).toEqual([caller]);
});

it("a completion the proposal saw doesn't count when execution sees a rerun running", async () => {
  const card = await propose();
  run = { ...run, status: "queued", conclusion: null, attempt: 2 };
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(READS);
  const row = only();
  expect(row.progress.cursor).toEqual({ actionsRun: { attempt: 2 } });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(wakes).toEqual([]);
});

it.each([
  ["another account", () => void (user = { id: 43, login: "Octo" })],
  ["a replaced run", () => void (run.nodeId = "WFR_kwLOReplaced")],
  ["a disabled integration", () => updateGithubSettings({ enabled: false })],
])(
  "refuses execution after %s, with no Watch written",
  async (_name, change) => {
    const card = await propose();
    change();
    calls = [];
    const result = await approve(card);
    updateGithubSettings({ enabled: true });
    expect(result.card.status).toBe("failed");
    expect(approvalForId(card.id)?.error).not.toContain(SENTINEL);
    expect(approvalForId(card.id)?.error).not.toContain("WFR_");
    expect(watchStore.forSession(caller)).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

it.each<[string, (binding: Record<string, unknown>) => void]>([
  ["a missing run pin", (b) => void delete b.actionsRunPin],
  [
    "a swapped run node",
    (b) =>
      void ((b.actionsRunPin as Record<string, unknown>).nodeId =
        "WFR_kwLOSwapped"),
  ],
  [
    "an extra pin key",
    (b) => void ((b.actionsRunPin as Record<string, unknown>).attempt = 1),
  ],
  [
    "another run in its source",
    (b) => void ((b.source as Record<string, unknown>).runId = RUN + 1),
  ],
  ["an extra key", (b) => void (b.cursor = { actionsRun: { attempt: 1 } })],
  ["a missing authority", (b) => void delete b.authority],
])("refuses a restored create with %s, writing nothing", async (name, edit) => {
  const card = await propose();
  restore(card, edit);
  calls = [];
  expect((await approve(card)).card.status).toBe("failed");
  // A well-formed but swapped pin is refused by the pinned run read;
  // anything malformed before any request.
  expect(calls).toEqual(name === "a swapped run node" ? READS : []);
  expect(watchStore.forSession(caller)).toEqual([]);
  expect(wakes).toEqual([]);
});

it("a session grant executes the create with the same reads", async () => {
  grantApprovalForSession(caller, "watch:create");
  const card = await propose();
  calls = [];
  await runAutoApprovals(caller, false);
  expect(approvalForId(card.id)?.status).toBe("executed");
  expect(calls).toEqual(READS);
  expect(only().definition.actionsRunPin.nodeId).toBe(RUN_NODE);
});

const CUTS = [
  ["the account read", 1],
  ["the run read", 2],
] as const;

it.each(CUTS)(
  "a granted create whose grant is revoked during %s sends nothing after it and writes nothing",
  async (_name, cut) => {
    grantApprovalForSession(caller, "watch:create");
    const card = await propose();
    calls = [];
    onPath = () => {
      if (calls.length === cut) revokeApprovalGrant(caller, "watch:create");
    };
    await runAutoApprovals(caller, false);
    expect(approvalForId(card.id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("revoked"),
    });
    expect(calls).toHaveLength(cut);
    expect(watchStore.list()).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

it.each(CUTS)(
  "a manual create whose view moves away during %s sends nothing after it",
  async (_name, cut) => {
    const other = session();
    onPath = () => {
      if (calls.length === cut)
        vi.mocked(connection.viewingSessionId).mockReturnValue(other);
    };
    expect(await create()).toBeDefined();
    expect(calls).toHaveLength(cut);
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

const CARD_REPLACEMENTS = [
  [
    "another run on the card and its binding",
    (r: Parameters<Parameters<typeof replaceCard>[1]>[0]) => {
      r.settings.source.runId = RUN + 1;
      r.binding.source.runId = RUN + 1;
    },
  ],
  [
    "its private run pin swapped",
    (r: Parameters<Parameters<typeof replaceCard>[1]>[0]) =>
      void ((r.binding.actionsRunPin as Record<string, unknown>).nodeId =
        "WFR_kwLOSwapped"),
  ],
  [
    "Continuous on the card",
    (r: Parameters<Parameters<typeof replaceCard>[1]>[0]) =>
      void (r.settings.frequency = "continuous"),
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
    calls = [];
    onPath = () => {
      if (calls.length === cut) replaceCard(card, edit);
    };
    expect((await approve(card)).card.status).toBe("failed");
    expect(calls).toHaveLength(cut);
    expect(watchStore.list()).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

it("watch_read lists the run, never the account, pins or cursor", async () => {
  expect(await create()).toBeUndefined();
  const listed = await read!.execute({}, ctx());
  expect(listed.details).toMatchObject({
    watches: [
      {
        frequency: "once",
        source: { kind: "githubActionsRun", repo: "acme/web", runId: RUN },
      },
    ],
  });
  expectNoPrivateValues(listed.details, PRIVATE);
  const detail = await read!.execute({ id: only().id }, ctx());
  expect(detail.details).toMatchObject({
    source: { kind: "githubActionsRun", repo: "acme/web", runId: RUN },
  });
  expectNoPrivateValues(detail.details, PRIVATE);
});

/** A paused Watch of a running run, nothing owed. */
async function pausedWatch(): Promise<string> {
  run = { ...run, status: "in_progress", conclusion: null };
  expect(await create()).toBeUndefined();
  const { id } = only();
  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  return id;
}

it("an edit can rename and reprompt but never make it Continuous, by hand or by card", async () => {
  const id = await pausedWatch();
  const { version } = watchStore.get(id)!;
  await expect(
    changeWatch(
      { kind: "update", id, version, edit: { frequency: "continuous" } },
      () => false,
    ),
  ).rejects.toThrow();
  await expect(
    manage!.execute(
      {
        request: {
          operation: "update",
          id,
          version,
          edit: { frequency: "continuous" },
        },
      },
      ctx(),
    ),
  ).rejects.toThrow();
  expect(approvalsForSession(caller)).toEqual([]);
  const card = await propose({
    operation: "update",
    id,
    version,
    edit: { name: "Renamed", prompt: "Look again." },
  });
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual([]);
  expect(only()).toMatchObject({
    definition: {
      ...DEFINITION,
      name: "Renamed",
      reaction: { kind: "promptSession", prompt: "Look again." },
    },
    progress: { cursor: { actionsRun: { attempt: 1 } } },
  });
});

it("an agent resume proves the Watch's own account again and reads no run, keeping the cursor", async () => {
  const id = await pausedWatch();
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "resume", id, version });
  expectNoPrivateValues(card.body, PRIVATE);
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(["/user"]);
  expect(only()).toMatchObject({
    state: "active",
    progress: { cursor: { actionsRun: { attempt: 1 } } },
  });
});

it("an agent resume of a Watch restored with a damaged cursor is refused at proposal: no card and no read", async () => {
  const id = await pausedWatch();
  const progress = structuredClone(
    watchStore.get(id)!.progress,
  ) as unknown as Record<string, unknown>;
  progress.cursor = { actionsRun: { attempt: 0 } };
  getDb()
    .prepare("UPDATE session_watches SET progress_json = ? WHERE id = ?")
    .run(JSON.stringify(progress), id);
  closeDb();
  const { version } = watchStore.get(id)!;
  calls = [];
  await expect(
    manage!.execute({ request: { operation: "resume", id, version } }, ctx()),
  ).rejects.toThrow("saved progress can't be read");
  expect(approvalsForSession(caller)).toEqual([]);
  expect(calls).toEqual([]);
  expect(watchStore.get(id)!.state).toBe("paused");
});

it("an edit card whose Watch's run pin was replaced after the proposal changes nothing", async () => {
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
  (definition.actionsRunPin as Record<string, unknown>).nodeId =
    "WFR_kwLOSwapped";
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
  calls = [];
  onPath = (path) => {
    if (path !== "/user") return;
    const stored = approvalStore.get(card.id)!;
    (
      stored.card.body as unknown as { settings: { name: string } }
    ).settings.name = "Swapped";
    approvalStore.update(stored);
  };
  expect((await approve(card)).card.status).toBe("failed");
  expect(calls).toEqual(["/user"]);
  expect(watchStore.get(id)!.state).toBe("paused");
});

it("control: a paused Watch can be removed by card", async () => {
  const id = await pausedWatch();
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "delete", id, version });
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual([]);
  expect(watchStore.get(id)).toBeUndefined();
});

describe("an agent reads and manages an Actions run Watch only as the session it was created for", () => {
  const BINDING = "actionsRunSessionId";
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
    // A running run: nothing owed, so nothing but a control writes.
    run = { ...run, status: "in_progress", conclusion: null };
  });

  /** An Actions run Watch made by hand on that session's own connection. */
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

  /** The proposal an agent makes for this Watch, as `watch_read` gave it. */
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
    calls = [];
    await expect(read!.execute({ id }, ctxOf(from))).rejects.toThrow(absent);
    for (const operation of ["pause", "delete", "update"])
      await expect(
        manage!.execute({ request: request(operation, id) }, ctxOf(from)),
      ).rejects.toThrow(absent);
    expect(approvalsForSession(from)).toEqual([]);
    expect(calls).toEqual([]);
    expect(rawOf(id)).toEqual(stored);
    expect(historyOf(id)).toEqual(history);
  }

  it("a Watch whose row names an ordinary session but whose binding names the enterprise one is neither listed, read nor managed there, and never offered to the original", async () => {
    const consistent = await watchOn(enterprise);
    const moved = await watchOn(enterprise);
    const healthy = await watchOn(caller);
    move(moved, caller);
    calls = [];
    const listed = await read!.execute({}, ctxOf(caller));
    expect(ids(listed.details)).toEqual([healthy]);
    expect(listed.details).toMatchObject({ count: 1, truncated: false });
    // Left out before the limit and the state filter, not after.
    const first = await read!.execute({ maxResults: 1 }, ctxOf(caller));
    expect(ids(first.details)).toEqual([healthy]);
    expect(first.details).toMatchObject({ count: 1, truncated: false });
    const active = await read!.execute({ state: "active" }, ctxOf(caller));
    expect(ids(active.details)).toEqual([healthy]);
    expect(
      (await read!.execute({ id: healthy }, ctxOf(caller))).details,
    ).toMatchObject({ id: healthy, sessionId: caller });
    await hidden(moved, caller);
    // Never redirected to the session its binding names either.
    const own = await read!.execute({}, ctxOf(enterprise));
    expect(ids(own.details)).toEqual([consistent]);
    await hidden(moved, enterprise);
    // The enterprise rule itself is unchanged.
    await hidden(consistent, caller);
    expect(calls).toEqual([]);
  });

  it.each<[string, (p: Record<string, unknown>, other: string) => void]>([
    ["no session binding", (p) => void delete p[BINDING]],
    ["a malformed session binding", (p) => void (p[BINDING] = 7)],
    ["an empty session binding", (p) => void (p[BINDING] = "")],
    ["another session's binding", (p, other) => void (p[BINDING] = other)],
  ])(
    "a Watch with %s is hidden from agents, but its user still sees and controls it",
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
      "a record whose source is lost, with issue evidence beside only its run pin",
      (d, p) => {
        delete d.source;
        d.issueNodeId = "I_kwDOMixed";
        delete p[BINDING];
        p.cursor = {};
      },
    ],
  ])("run evidence on %s never makes it the row's", async (_name, damage) => {
    const id = await watchOn(caller);
    const healthy = await watchOn(caller);
    rewrite(id, (d, p) => damage(d, p, enterprise));
    expect(ids((await read!.execute({}, ctxOf(caller))).details)).toEqual([
      healthy,
    ]);
    await hidden(id, caller);
    expect(watchDetailForUser(id)).toMatchObject({ id });
  });

  it("control: a lost source whose binding still names its own session reads as before", async () => {
    const id = await watchOn(caller);
    rewrite(id, (d) => void delete d.source);
    expect(ids((await read!.execute({}, ctxOf(caller))).details)).toEqual([id]);
    expect((await read!.execute({ id }, ctxOf(caller))).details).toMatchObject({
      id,
    });
  });

  it("control: unrelated damage on a same-session Watch keeps its reads, pause and removal, and refuses its resume as before", async () => {
    const id = await watchOn(caller);
    rewrite(id, (_d, p) => void (p.cursor = { actionsRun: { attempt: 0 } }));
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
    calls = [];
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
    expect(calls).toEqual([]);
  });

  it("control: a healthy Watch in another visible ordinary session is listed, read and paused by card from here", async () => {
    const other = session();
    const id = await watchOn(other);
    const listed = await read!.execute(
      { targetSessionId: other },
      ctxOf(caller),
    );
    expect(ids(listed.details)).toEqual([id]);
    expect((await read!.execute({ id }, ctxOf(caller))).details).toMatchObject({
      id,
      sessionId: other,
    });
    calls = [];
    const pause = await propose(request("pause", id));
    expect(pause.body).toMatchObject({
      grantEligible: false,
      target: { sessionId: other },
    });
    expect((await approve(pause)).card.status).toBe("executed");
    expect(watchStore.get(id)!.state).toBe("paused");
    expect(calls).toEqual([]);
  });

  it.each(["pause", "delete"])(
    "a %s card issued before the binding stopped agreeing changes nothing",
    async (operation) => {
      const id = await watchOn(caller);
      const card = await propose(request(operation, id));
      rewrite(id, (_d, p) => void (p[BINDING] = enterprise));
      const stored = rawOf(id);
      calls = [];
      expect((await approve(card)).card.status).toBe("failed");
      expect(rawOf(id)).toEqual(stored);
      expect(calls).toEqual([]);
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

  it("control: a granted pause of a consistent Watch still runs on the idle edge", async () => {
    const id = await watchOn(caller);
    grantApprovalForSession(caller, "watch:pause");
    const card = await propose(request("pause", id));
    expect(card.autoApproved).toBe(true);
    await runAutoApprovals(caller, false);
    expect(approvalForId(card.id)?.status).toBe("executed");
    expect(watchStore.get(id)!.state).toBe("paused");
  });

  it("a resume whose binding stops agreeing during its account proof writes nothing", async () => {
    const id = await watchOn(caller);
    await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
    const card = await propose(request("resume", id));
    calls = [];
    onPath = (path) => {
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
    expect(calls).toEqual(["/user"]);
    expect(watchStore.get(id)!.state).toBe("paused");
  });
});
