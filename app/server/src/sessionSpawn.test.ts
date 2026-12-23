/**
 * Agent-spawned peer sessions: proposal validation, approve-time edits, and
 * what one approval actually creates ([Task-553](pa://task/553)).
 *
 * The model/account/thinking pickers are the human's authority, so the
 * assertions here are mostly about WHERE a decision is allowed to fail: a row
 * the agent stated wrongly must cost a tool error with no card at all, while an
 * unavailable model must cost a note on a card the user can still fix.
 *
 * Session creation and peer delivery run through the injected deps: the real
 * ones drive `hub`, whose two harnesses have their own suites.
 */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type {
  ApprovalCard,
  ModelOption,
  SessionSpawnApprovalBody,
} from "@assistant/shared";
import { seedLegacyDefaultAccounts } from "./test/legacyDefaultAccounts.ts";

// Isolate DATA_DIR and enable the claude-sdk harness BEFORE the modules load,
// so a `claude-sdk` hint has real models to resolve against.
const tmp = mkdtempSync(join(tmpdir(), "session-spawn-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(join(tmp, "data", "settings"), { recursive: true });
writeFileSync(
  join(tmp, "data", "settings", "app.json"),
  JSON.stringify({ claudeSdk: { enabled: true } }),
);

vi.mock("./piSdk/models.ts", () => ({
  listModelsForProfile: vi.fn(async () => piModels),
  findModelForProfile: vi.fn(async () => ({
    provider: "openai-codex",
    id: "gpt-5",
  })),
  // The hub subscribes when it is built.
  subscribePickerModelsChanged: vi.fn(() => () => {}),
}));

const piModels: ModelOption[] = [
  {
    provider: "openai-codex",
    id: "gpt-5",
    name: "GPT-5",
    reasoning: true,
    supportedThinkingLevels: ["off", "low", "medium", "high"],
    contextWindow: 400_000,
  },
];

const { insertWorktree, updateWorktree, worktreeIdForSession } =
  await import("./db/worktreeStore.ts");
const { sessionStore } = await import("./db/sessionStore.ts");
const { hub } = await import("./hub.ts");
const piModelApi = await import("./piSdk/models.ts");
const worktreeResolve = await import("./worktrees/worktreeResolve.ts");
const { projectStore } = await import("./db/projectStore.ts");
const { createTask, deleteTask } = await import("./tasks.ts");
const { archiveInitiative, createInitiative, initiativeSummaryFor } =
  await import("./initiatives.ts");
const {
  buildSpawnProposal,
  prepareSpawnApproval,
  spawnApprovedPeers,
  setSessionSpawnDepsForTests,
  MAX_SPAWN_ROWS,
  MAX_SPAWN_TITLE_CHARS,
  SpawnProposalError,
} = await import("./sessionSpawn.ts");
const {
  resolveApproval,
  approvalsForSession,
  createApproval,
  setApprovalBroadcastForTests,
} = await import("./pendingApprovals.ts");
const { sessionSpawnTools, spawnableAgentsText } =
  await import("./tools/sessions/sessionSpawnTool.ts");
const { shouldAutoNamePiSession } = await import("./piSdk/titleState.ts");
const { getSettings, updateSettings } = await import("./settings.ts");
const {
  listCredentialProfiles,
  patchCredentialProfile,
  createCredentialProfile,
  setCredentialProfileEnabled,
} = await import("./credentialProfiles.ts");
const accountRouter = await import("./accountRouter.ts");
const {
  recordDirectPeerChild,
  resetDirectPeerChildrenForTests,
  setSessionPeerTurnCap,
} = await import("./peerSpawnRuntimes.ts");
const inspection = await import("./tools/sessions/sessionInspection.ts");
const { createSession } = await import("./harnesses/create.ts");
const { firstSendEngine } = await import("./harnesses/firstSend.ts");
const { claudeSdkStore } = await import("./claudeSdk/claudeSdkStore.ts");
const { piStore } = await import("./piSdk/piStore.ts");
const skillResolver = await import("./skills/skillResolver.ts");
const { agentKind, formatAgentManifest } =
  await import("./agents/agentLibrary.ts");
const { setAgentRuntimeSourcesForTests } =
  await import("./agents/agentRuntime.ts");
const { setAgentSpawnSourcesForTests } = await import("./agents/agentSpawn.ts");
const { LibraryStore } = await import("./library/libraryStore.ts");
const { sessionAgent } = await import("./agents/sessionAgent.ts");
const { buildClaudeSdkQueryOptions } = await import("./claudeSdk/options.ts");

const { peerPromptStore } = await import("./db/peerPromptStore.ts");
const { canonicalPiSessionPath } = await import("./sessionStorage.ts");
const peerPromptModule = await import("./peerPrompt.ts");
const { startHeldDirectPeers, waitingForSlotByChild } =
  await import("./heldDirectPeers.ts");

const spawnTool = sessionSpawnTools()[0]!;
const SENDER = "spawner-session";

/** Calls the injected deps recorded, so a test can assert what was created. */
interface Recorded {
  claude: Array<Record<string, unknown>>;
  pi: Array<Record<string, unknown>>;
  delivered: Array<Record<string, unknown>>;
  events: string[];
  /** Whether each child's spawn edge inherited grants when its prompt was delivered. */
  inheritsAtDelivery?: boolean[];
  windowsAtDelivery?: Array<number | undefined>;
}
let recorded: Recorded;
let createFails: string | undefined;
/** Runs inside the pi model lookup: the last await before creation. */
let duringPiLookup: (() => void) | undefined;
let duringIdAllocation: (() => void) | undefined;
let deliverFails = false;
/** Hand each opening prompt to the REAL peer-prompt engine after recording it. */
let realDelivery = false;
/** Runs inside the recorded delivery, before it is recorded. */
let beforeDeliver: (() => void) | undefined;
/** Awaited at the start of creation, by row title: an in-flight creation. */
let beforeCreate: ((title: string) => Promise<void>) | undefined;

function activeWorktree(id: string, projectId = "spawn-proj") {
  // A real worktree belongs to a registered Project; an unregistered id is
  // dropped rather than inherited, so the fixture has to be honest about it.
  projectStore.put({
    id: projectId,
    name: "Spawn Project",
    key: "SP",
    description: "",
    status: "active",
    localPaths: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  // The folder must really exist: resolution refuses a checkout that is gone,
  // since a session would otherwise silently run somewhere else.
  const path = join(tmp, id);
  mkdirSync(path, { recursive: true });
  insertWorktree({
    id,
    projectId,
    mainRepoRoot: join(tmp, "spawn-main"),
    path,
    branch: id,
    baseBranch: "main",
    baseCommit: "0".repeat(40),
    status: "active",
    mergeStateJson: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    removedAt: null,
  });
  return id;
}

const row = (patch: Record<string, unknown> = {}) => ({
  title: "Reviewer: auth",
  agentType: "assistant" as const,
  prompt: "Review the auth refactor and report back.",
  ...patch,
});

/** Run the tool and return the card it staged. */
async function propose(rows: Array<Record<string, unknown>>) {
  const result = await spawnTool.execute(
    { operation: "propose", sessions: rows } as never,
    {
      toolCallId: "call-1",
      session: {
        sessionId: SENDER,
        harness: "pi" as const,
        agentType: "developer" as const,
      },
    } as never,
  );
  return {
    result,
    card: approvalsForSession(SENDER).at(-1) as ApprovalCard,
  };
}

const bodyOf = (card: ApprovalCard) => card.body as SessionSpawnApprovalBody;

for (const enterprise of [false, true]) {
  test(`a retired compatible proposal model stays on its endpoint, enterprise=${enterprise}`, async () => {
    const endpoint = createCredentialProfile({
      name: "Endpoint A",
      provider: "openai-compatible",
    });
    const other = createCredentialProfile({
      name: "Endpoint B",
      provider: "openai-compatible",
    });
    patchCredentialProfile(endpoint.id, { enterprise });
    patchCredentialProfile(other.id, { enterprise: true });
    const offer = (provider: string): ModelOption => ({
      provider,
      id: "llama3",
      name: "Llama 3",
      reasoning: false,
      supportedThinkingLevels: ["off"],
      contextWindow: 32_000,
    });
    vi.mocked(piModelApi.listModelsForProfile).mockImplementation(async (id) =>
      id === endpoint.id || id === other.id ? [offer(id)] : piModels,
    );
    const sender = `compatible-proposer-${endpoint.id}`;
    sessionStore.upsert({
      id: sender,
      harness: "pi",
      agentType: "assistant",
      credentialProfileId: endpoint.id,
      provider: endpoint.id,
      model: "retired-model",
      thinkingLevel: "off",
      requiresEnterprise: enterprise,
    });
    const explicit = await buildSpawnProposal({
      senderSessionId: sender,
      rows: [
        row({ provider: endpoint.id, modelId: "llama3", thinkingLevel: "off" }),
      ],
    });
    expect(explicit.items[0]).toMatchObject({
      credentialProfileId: endpoint.id,
      provider: endpoint.id,
      modelId: "llama3",
    });
    const proposal = () =>
      buildSpawnProposal({ senderSessionId: sender, rows: [row()] });
    if (enterprise) {
      await expect(proposal()).rejects.toThrow(
        /No enabled enterprise account offers .*retired-model/,
      );
    } else {
      expect((await proposal()).items[0]).toMatchObject({
        credentialProfileId: endpoint.id,
        provider: endpoint.id,
        modelId: "llama3",
      });
      // A still-enabled B and subscription account must not rescue empty/disabled A.
      vi.mocked(piModelApi.listModelsForProfile).mockImplementation(
        async (id) =>
          id === endpoint.id ? [] : id === other.id ? [offer(id)] : piModels,
      );
      await expect(proposal()).rejects.toThrow(
        /No enabled provider account offers/,
      );
      setCredentialProfileEnabled(endpoint.id, false);
      await expect(proposal()).rejects.toThrow(
        /No enabled provider account offers/,
      );
    }
  });
}

// Runs on an install that still has its protected default accounts.
await seedLegacyDefaultAccounts();

test("a dead non-compatible hint never inherits the proposer's compatible endpoint", async () => {
  const endpoint = createCredentialProfile({
    name: "Reverse boundary endpoint",
    provider: "openai-compatible",
  });
  const sender = `reverse-compatible-proposer-${endpoint.id}`;
  sessionStore.upsert({
    id: sender,
    harness: "pi",
    agentType: "assistant",
    credentialProfileId: endpoint.id,
    provider: endpoint.id,
    model: "llama3",
    thinkingLevel: "off",
  });
  vi.mocked(piModelApi.listModelsForProfile).mockImplementation(async (id) =>
    id === endpoint.id
      ? [
          {
            provider: endpoint.id,
            id: "llama3",
            name: "Llama",
            reasoning: false,
            supportedThinkingLevels: ["off"],
            contextWindow: 32000,
          },
        ]
      : piModels,
  );
  const proposal = () =>
    buildSpawnProposal({
      senderSessionId: sender,
      rows: [
        row({
          provider: "openai-codex",
          modelId: "retired-non-compatible",
          thinkingLevel: "off",
        }),
      ],
    });
  const recovered = (await proposal()).items[0]!;
  expect(recovered.provider).not.toMatch(/^openai-compatible/);
  expect(recovered.modelWarning).toContain(
    "openai-codex/retired-non-compatible",
  );
  const subscriptions = listCredentialProfiles().filter(
    (profile) => profile.enabled && profile.provider !== "openai-compatible",
  );
  try {
    for (const profile of subscriptions)
      setCredentialProfileEnabled(profile.id, false);
    await expect(proposal()).rejects.toThrow(
      /No enabled provider account offers a model/,
    );
    // Missing provenance is enterprise-required; even an eligible endpoint is
    // not discovered without an account selection.
    patchCredentialProfile(endpoint.id, { enterprise: true });
    await expect(
      buildSpawnProposal({
        senderSessionId: "missing-reverse-proposer",
        rows: [row({ thinkingLevel: "off" })],
      }),
    ).rejects.toThrow(/No enabled enterprise account offers a runnable model/);
  } finally {
    for (const profile of subscriptions)
      setCredentialProfileEnabled(profile.id, true);
  }
});

/**
 * Survives `beforeEach`: every test mints unused ids, so no row an earlier test
 * froze or linked can answer for a new session.
 */
let counter = 0;

beforeEach(() => {
  setApprovalBroadcastForTests(() => {});
  vi.mocked(piModelApi.listModelsForProfile).mockImplementation(
    async () => piModels,
  );
  recorded = { claude: [], pi: [], delivered: [], events: [] };
  createFails = undefined;
  deliverFails = false;
  realDelivery = false;
  duringPiLookup = undefined;
  duringIdAllocation = undefined;
  beforeCreate = undefined;
  const standIn = (sessionId: string, harness: "pi" | "claude-sdk") =>
    ({ sessionId, harness, setTitle() {}, rename() {} }) as never;
  vi.spyOn(claudeSdkStore, "acquire").mockImplementation((id: string) =>
    standIn(id, "claude-sdk"),
  );
  vi.spyOn(piStore, "acquireNew").mockImplementation(async () =>
    standIn(`pi-session-${(counter += 1)}`, "pi"),
  );
  setSessionSpawnDepsForTests({
    newSessionId: () => {
      const id = `claude-session-${(counter += 1)}`;
      duringIdAllocation?.();
      return id;
    },
    findPiModel: async (_profile, provider, modelId) => {
      duringPiLookup?.();
      return { provider, id: modelId } as never;
    },
    create: async (spec) => {
      await beforeCreate?.(spec.title ?? "");
      if (createFails === spec.title) throw new Error("creation exploded");
      const cwd = spec.worktree?.path ?? spec.cwd;
      const started = {
        thinkingLevel: spec.thinkingLevel,
        agentType: spec.agentType,
        ...(cwd ? { cwd } : {}),
        credentialProfileId: spec.credentialProfileId,
        requiresEnterprise: spec.requiresEnterprise === true,
        title: spec.title,
        ...(spec.peerTurnCap !== undefined
          ? { peerTurnCap: spec.peerTurnCap }
          : {}),
        ...(spec.agent ? { agent: spec.agent } : {}),
      };
      if (spec.harness === "claude-sdk")
        recorded.claude.push({
          id: spec.id,
          modelId: spec.modelId,
          ...started,
        });
      else {
        const model = spec.model as unknown as { provider: string; id: string };
        recorded.pi.push({
          provider: model.provider,
          modelId: model.id,
          ...started,
          promptEvidence: spec.promptEvidence,
        });
      }
      // The real creation sequence (link, freeze, title) on stand-in engines.
      return createSession(spec);
    },
    deliver: async (input) => {
      // Provenance is durable BEFORE the opening prompt is delivered, and the
      // fresh spawn is coordinator-owned from that moment.
      const spawn = sessionStore
        .spawnedParentsByChildIds([input.targetSessionId])
        .get(input.targetSessionId);
      recorded.events.push(
        `deliver:${spawn ? `${spawn.parentSessionId}:${spawn.ownership}` : "unlinked"}`,
      );
      (recorded.inheritsAtDelivery ??= []).push(
        sessionStore.spawnGrantEdge(input.targetSessionId)?.inherits ?? false,
      );
      (recorded.windowsAtDelivery ??= []).push(
        sessionStore.get(input.targetSessionId)?.compactionWindow,
      );
      beforeDeliver?.();
      if (deliverFails) throw new Error("delivery exploded");
      recorded.delivered.push({ ...input });
      if (realDelivery) {
        // The stand-in engines write no transcript; a real target has one.
        const transcript = canonicalPiSessionPath(input.targetSessionId);
        mkdirSync(dirname(transcript), { recursive: true });
        writeFileSync(transcript, "");
        await peerPromptModule.sendPeerPrompt({ ...input });
        return;
      }
      // A held opening prompt is what the start pass reads, so it is stored as
      // the real delivery would store it.
      if (input.hold)
        peerPromptStore.enqueueRouted({
          conversationId: `conv-${input.targetSessionId}`,
          chainId: `chain-${input.targetSessionId}`,
          senderSessionId: input.senderSessionId,
          recipientSessionId: input.targetSessionId,
          participants: [input.senderSessionId, input.targetSessionId],
          maxHops: 10,
          prompt: input.prompt,
          responseRequested: input.responseRequested,
          held: input.hold,
        });
    },
  });
  sessionStore.upsert({
    id: SENDER,
    harness: "pi",
    agentType: "developer",
    provider: "openai-codex",
    model: "gpt-5",
    thinkingLevel: "high",
    mode: "build",
    requiresEnterprise: false,
  });
});

afterEach(() => {
  setApprovalBroadcastForTests(null);
  setSessionSpawnDepsForTests(null);
  beforeDeliver = undefined;
  updateSettings({ peerSpawnRuntimes: [] });
  patchCredentialProfile("default", { enterprise: false });
  // Waiting rows outlive a test in the shared database; nothing may start them.
  for (const held of peerPromptStore.heldFrom(SENDER))
    peerPromptStore.cancelOne(held.id, "test reset");
  resetDirectPeerChildrenForTests();
  setAgentSpawnSourcesForTests(null);
  setAgentRuntimeSourcesForTests(null);
  vi.restoreAllMocks();
});

/* ----------------------------- proposal shape ----------------------------- */

test("a proposal stages one pending card and creates nothing", async () => {
  const { result, card } = await propose([
    row(),
    row({ title: "Implementer" }),
  ]);

  expect(result.terminate).toBe(true);
  expect(card.kind).toBe("sessionSpawn");
  expect(card.status).toBe("pending");
  expect(bodyOf(card).items.map((item) => item.title)).toEqual([
    "Reviewer: auth",
    "Implementer",
  ]);
  expect(recorded.claude).toHaveLength(0);
  expect(recorded.pi).toHaveLength(0);
  expect(recorded.delivered).toHaveLength(0);
});

test("an un-hinted row inherits the proposing session's runtime", async () => {
  const { card } = await propose([row()]);

  const [item] = bodyOf(card).items;
  expect(item?.provider).toBe("openai-codex");
  expect(item?.modelId).toBe("gpt-5");
  expect(item?.thinkingLevel).toBe("high");
  expect(item?.modelWarning).toBeUndefined();
});

test.each(["coordinator", "user"] as const)(
  "an unpinned %s-owned proposal routes the inherited plan instead of preferring the proposer's account",
  async (owner) => {
    const routed = createCredentialProfile({
      name: "Routed peer",
      provider: "openai-codex",
    });
    sessionStore.upsert({
      id: SENDER,
      harness: "pi",
      agentType: "developer",
      credentialProfileId: "default",
    });
    const picker = vi
      .spyOn(accountRouter, "pickAccount")
      .mockResolvedValue({ profileId: routed.id });
    try {
      const body = await buildSpawnProposal({
        senderSessionId: SENDER,
        rows: [row({ owner })],
      });
      expect(body.items[0]).toMatchObject({
        owner,
        provider: "openai-codex",
        modelId: "gpt-5",
        thinkingLevel: "high",
        credentialProfileId: routed.id,
      });
      expect(picker).toHaveBeenCalledExactlyOnceWith({
        model: { provider: "openai-codex", modelId: "gpt-5" },
        thinkingLevel: "high",
        requiresEnterprise: false,
      });
    } finally {
      setCredentialProfileEnabled(routed.id, false);
    }
  },
);

test.each(
  [false, true].flatMap((tombstoned) =>
    (["coordinator", "user"] as const).map((owner) => ({ tombstoned, owner })),
  ),
)(
  "$owner-owned enterprise proposals survive approval with tombstoned source=$tombstoned",
  async ({ tombstoned, owner }) => {
    patchCredentialProfile("default", { enterprise: true });
    const enterpriseSender = `enterprise-spawn-source-${tombstoned}-${owner}`;
    sessionStore.upsert({
      id: enterpriseSender,
      harness: "pi",
      agentType: "developer",
      provider: "openai-codex",
      model: "gpt-5",
      thinkingLevel: "high",
      requiresEnterprise: true,
    });
    if (tombstoned) sessionStore.remove(enterpriseSender);
    const body = await buildSpawnProposal({
      senderSessionId: enterpriseSender,
      rows: [row({ owner })],
    });
    const card = createApproval({
      sessionId: enterpriseSender,
      kind: "sessionSpawn",
      title: "Start a session",
      body,
    });
    const [item] = bodyOf(card).items;
    expect(bodyOf(card).requiresEnterprise).toBe(true);
    expect(item?.provider).toBe("openai-codex");
    expect(item?.modelId).toBe("gpt-5");
    expect(item?.thinkingLevel).toBe("high");
    expect(item?.credentialProfileId).toBe("default");

    await resolveApproval(card.id, "approved");
    expect(recorded.pi[0]?.requiresEnterprise).toBe(true);
    const approved = approvalsForSession(enterpriseSender).find(
      ({ id }) => id === card.id,
    );
    const childId = bodyOf(approved!).items[0]?.resultSessionId;
    expect(childId).toBeTruthy();
    expect(sessionStore.get(childId!)?.requiresEnterprise).toBe(true);
  },
);

test("enterprise approvals refuse an explicit personal-account choice", async () => {
  const card = pendingCard({}, true);

  await expect(
    prepareSpawnApproval(card, {
      kind: "sessionSpawn",
      items: [{ rowId: "row_1", credentialProfileId: "default" }],
    }),
  ).rejects.toThrow(/not marked as enterprise/);
});

test("a thinking hint the model cannot do is lowered, never raised", async () => {
  const { card } = await propose([row({ thinkingLevel: "max" })]);

  expect(bodyOf(card).items[0]?.thinkingLevel).toBe("high");
});

test("an explicit unavailable provider hint never inherits or chooses a first available runtime", async () => {
  const picker = vi
    .spyOn(accountRouter, "pickAccount")
    .mockResolvedValue({ profileId: "default" });
  for (const hint of [
    { provider: " antigravity " },
    {
      provider: "antigravity",
      modelId: "gemini-fixture",
      requiresEnterprise: true,
    },
  ]) {
    await expect(
      buildSpawnProposal({ senderSessionId: SENDER, rows: [row(hint)] }),
    ).rejects.toThrow("Antigravity is not available in Pandeck yet.");
  }
  expect(picker).not.toHaveBeenCalled();
  expect(recorded.events).toEqual([]);
});

test("an unavailable model hint becomes a note, not a refusal", async () => {
  const { card } = await propose([
    row({ provider: "openai-codex", modelId: "gpt-9-imaginary" }),
  ]);

  const [item] = bodyOf(card).items;
  expect(item?.modelId).toBe("gpt-5");
  expect(item?.modelWarning).toContain("gpt-9-imaginary");
  expect(card.status).toBe("pending");
});

test("a model hint with no provider is still reported when it fails", async () => {
  // `modelId: "sonnet"` from an openai-codex parent resolves as
  // `openai-codex/sonnet` and fails. The card must say so — silently running
  // the parent's model would misrepresent what the agent asked for.
  const { card } = await propose([row({ modelId: "sonnet" })]);

  const [item] = bodyOf(card).items;
  expect(item?.modelId).toBe("gpt-5");
  expect(item?.modelWarning).toContain("openai-codex/sonnet");
});

/* --------------------------- refusals with no card ------------------------- */

test.each([
  ["no title", { title: "   " }],
  ["an overlong title", { title: "x".repeat(MAX_SPAWN_TITLE_CHARS + 1) }],
  ["an unknown persona", { agentType: "reviewer" }],
  ["no prompt", { prompt: "" }],
  ["an unknown worktree", { worktreeId: "wt-nope" }],
  ["a developer with no worktree", { agentType: "developer" }],
  ["an unknown project", { projectId: "no-such-project" }],
  ["an unknown Task", { taskId: "424242" }],
  ["an unknown Initiative", { initiativeId: "424242" }],
])("%s is refused before any card exists", async (_label, patch) => {
  const before = approvalsForSession(SENDER).length;
  await expect(propose([row(patch)])).rejects.toThrow();
  expect(approvalsForSession(SENDER)).toHaveLength(before);
});

test(`more than ${MAX_SPAWN_ROWS} rows is refused`, async () => {
  await expect(
    buildSpawnProposal({
      senderSessionId: SENDER,
      rows: Array.from({ length: MAX_SPAWN_ROWS + 1 }, () => ({
        title: "One",
        agentType: "assistant" as const,
        prompt: "hello",
      })),
    }),
  ).rejects.toBeInstanceOf(SpawnProposalError);
});

/* -------------------------------- targets --------------------------------- */

test("a project's MAIN checkout is a valid target, by its synthetic id", async () => {
  // `worktree_status` shows main checkouts as `main:<projectId>`, so an agent
  // will copy that id — resolution has to accept it like any other worktree.
  const repo = join(tmp, "mainrepo");
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  writeFileSync(join(repo, "readme.md"), "hi\n");
  git("add", "-A");
  git("commit", "-m", "init");
  projectStore.put({
    id: "main-spawn-proj",
    name: "Main Spawn Project",
    key: "MSP",
    description: "",
    status: "active",
    localPaths: [{ path: repo, kind: "repo", match: "prefix" }],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const { card } = await propose([
    row({ agentType: "developer", worktreeId: "main:main-spawn-proj" }),
  ]);

  const [item] = bodyOf(card).items;
  expect(item?.worktreeId).toBe("main:main-spawn-proj");
  expect(item?.projectId).toBe("main-spawn-proj");

  await resolveApproval(card.id, "approved");
  expect(recorded.pi[0]?.cwd).toBe(realpathSync(repo));
});

test("approved rows start in the shared resolver's whole target: a spawned folder, a nested main's root (AC12)", async () => {
  activeWorktree("wt-resolved");
  const root = join(tmp, "nested-main");
  const sub = join(root, "pkg");
  mkdirSync(sub, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  writeFileSync(join(sub, "readme.md"), "hi\n");
  git("add", "-A");
  git("commit", "-m", "init");
  projectStore.put({
    id: "nested-spawn-proj",
    name: "Nested Spawn Project",
    key: "NSP",
    description: "",
    status: "active",
    localPaths: [{ path: sub, kind: "repo", match: "prefix" }],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const { card } = await propose([
    row({
      title: "Spawned",
      agentType: "developer",
      worktreeId: "wt-resolved",
    }),
    row({
      title: "Nested",
      agentType: "developer",
      worktreeId: "main:nested-spawn-proj",
    }),
  ]);
  const [spawned, nested] = bodyOf(card).items;
  expect(spawned).toMatchObject({
    worktreeId: "wt-resolved",
    worktreeName: "wt-resolved",
    projectId: "spawn-proj",
  });
  expect(nested).toMatchObject({
    worktreeId: "main:nested-spawn-proj",
    worktreeName: "main",
    projectId: "nested-spawn-proj",
  });

  await resolveApproval(card.id, "approved");
  expect(recorded.pi.map((started) => started.cwd)).toEqual([
    join(tmp, "wt-resolved"),
    realpathSync(root),
  ]);
});

test("a developer row carries its worktree, project and Task into the card", async () => {
  activeWorktree("wt-dev");
  const task = createTask({
    title: "Refactor auth",
    source: { createdBy: "user" },
  });

  const { card } = await propose([
    row({ agentType: "developer", worktreeId: "wt-dev", taskId: task.id }),
  ]);

  const [item] = bodyOf(card).items;
  expect(item?.worktreeId).toBe("wt-dev");
  expect(item?.projectId).toBe("spawn-proj");
  expect(item?.taskId).toBe(task.id);
  expect(item?.taskTitle).toBe("Refactor auth");
});

/* ------------------------ approve-time settlement ------------------------- */

const pendingCard = (
  item: Partial<Record<string, unknown>> = {},
  requiresEnterprise = false,
): ApprovalCard =>
  createApproval({
    sessionId: SENDER,
    kind: "sessionSpawn",
    title: "Start a session",
    body: {
      kind: "sessionSpawn",
      ...(requiresEnterprise ? { requiresEnterprise: true } : {}),
      items: [
        {
          rowId: "row_1",
          title: "Reviewer",
          agentType: "assistant",
          prompt: "review",
          responseRequested: false,
          provider: "openai-codex",
          modelId: "gpt-5",
          credentialProfileId: "default",
          thinkingLevel: "medium",
          ...item,
        },
      ],
    },
  });

test("an edit for a row this card does not have is refused, card still pending", async () => {
  const { card } = await propose([row()]);

  await expect(
    resolveApproval(card.id, "approved", {
      kind: "sessionSpawn",
      items: [{ rowId: "row_nope", thinkingLevel: "low" }],
    }),
  ).rejects.toThrow(/no row/);
  expect(approvalsForSession(SENDER).at(-1)?.status).toBe("pending");
  expect(recorded.pi).toHaveLength(0);
});

test("an edit naming an account that cannot run the model is refused", async () => {
  const card = pendingCard({ provider: "claude-sdk", modelId: "sonnet" });

  await expect(
    prepareSpawnApproval(card, {
      kind: "sessionSpawn",
      items: [{ rowId: "row_1", credentialProfileId: "default" }],
    }),
  ).rejects.toThrow(/cannot run claude-sdk models/);
});

test("an edit naming a model the chosen account does not offer is refused", async () => {
  const card = pendingCard();

  await expect(
    prepareSpawnApproval(card, {
      kind: "sessionSpawn",
      items: [{ rowId: "row_1", modelId: "gpt-9-imaginary" }],
    }),
  ).rejects.toThrow(/no longer offers/);
});

test("an UNTOUCHED row is revalidated too, and a stale one blocks approval", async () => {
  // The proposal was written when this model existed; approving must not
  // create a session on a runtime the account can no longer run.
  const card = pendingCard({ modelId: "gpt-4-retired" });

  await expect(prepareSpawnApproval(card, undefined)).rejects.toThrow(
    /no longer offers/,
  );
});

test.each(["someone", null, 7, true, {}, []])(
  "invalid owner %j is refused at the wire and on a skipped approval row",
  async (owner) => {
    const { validateClientMessage } =
      await import("./validateClientMessage.ts");
    const edits = {
      kind: "sessionSpawn" as const,
      items: [{ rowId: "row_1", skip: true, owner }],
    };
    expect(
      validateClientMessage({
        type: "resolveApproval",
        approvalId: "appr_1",
        decision: "approved",
        edits,
      }).ok,
    ).toBe(false);
    await expect(
      prepareSpawnApproval(pendingCard(), edits as never),
    ).rejects.toThrow(/owner/);
  },
);

test("valid owner choices are accepted at the approval wire boundary", async () => {
  const { validateClientMessage } = await import("./validateClientMessage.ts");
  for (const owner of [undefined, "coordinator", "user"])
    expect(
      validateClientMessage({
        type: "resolveApproval",
        approvalId: "appr_1",
        decision: "approved",
        edits: { kind: "sessionSpawn", items: [{ rowId: "row_1", owner }] },
      }).ok,
    ).toBe(true);
});

test("approve-time account, model and effort refusals keep the spawn card's wording", async () => {
  const name = listCredentialProfiles().find(
    ({ id }) => id === "default",
  )!.name;
  const refusal = (card: ApprovalCard) =>
    prepareSpawnApproval(card, undefined).then(
      () => "settled",
      (error: Error) => error.message,
    );

  expect(
    await refusal(pendingCard({ provider: "claude-sdk", modelId: "sonnet" })),
  ).toBe(
    `"${name}" cannot run claude-sdk models — pick a matching account for "Reviewer".`,
  );
  expect(await refusal(pendingCard({ modelId: "gpt-4-retired" }))).toBe(
    `"${name}" no longer offers openai-codex/gpt-4-retired — pick another model for "Reviewer", or skip that row.`,
  );
  expect(await refusal(pendingCard({}, true))).toBe(
    'The account for "Reviewer" is not marked as enterprise — pick an enterprise account, or skip that row.',
  );
  setCredentialProfileEnabled("default", false);
  try {
    expect(await refusal(pendingCard({}, true))).toBe(
      'The account for "Reviewer" is not enabled — pick another one, or skip that row.',
    );
  } finally {
    setCredentialProfileEnabled("default", true);
  }
  // Effort is fitted down, never refused, on a spawn card.
  const body = await prepareSpawnApproval(
    pendingCard({ thinkingLevel: "max" }),
    undefined,
  );
  expect(body.kind === "sessionSpawn" && body.items[0]).toMatchObject({
    thinkingLevel: "high",
    modelName: "GPT-5",
    accountName: name,
  });
});

test("a skipped row is not revalidated: skipping a broken row is the way out", async () => {
  const card = pendingCard({ modelId: "gpt-4-retired" });

  const body = (await prepareSpawnApproval(card, {
    kind: "sessionSpawn",
    items: [{ rowId: "row_1", skip: true }],
  })) as SessionSpawnApprovalBody;

  expect(body.items[0]?.skipped).toBe(true);
});

test("a thinking level the newly picked model cannot do is clamped DOWN", async () => {
  // `xhigh` is above this model's ladder; the row must not silently keep it.
  const card = pendingCard({ thinkingLevel: "xhigh" });

  const body = (await prepareSpawnApproval(
    card,
    undefined,
  )) as SessionSpawnApprovalBody;

  expect(body.items[0]?.thinkingLevel).toBe("high");
});

test("resolution never rounds a thinking hint upward", async () => {
  // `minimal` is missing from the model's ladder. The answer is the greatest
  // supported level BELOW it, never the ceiling.
  const { card } = await propose([row({ thinkingLevel: "minimal" })]);

  expect(bodyOf(card).items[0]?.thinkingLevel).toBe("off");
});

test("the user's pick replaces the proposal's model and clears its note", async () => {
  const { card } = await propose([
    row({ provider: "openai-codex", modelId: "gpt-9-imaginary" }),
  ]);
  const rowId = bodyOf(card).items[0]!.rowId;

  const edited = (await prepareSpawnApproval(card, {
    kind: "sessionSpawn",
    items: [
      {
        rowId,
        provider: "openai-codex",
        modelId: "gpt-5",
        credentialProfileId: "default",
        thinkingLevel: "low",
      },
    ],
  })) as SessionSpawnApprovalBody;

  expect(edited.items[0]?.modelId).toBe("gpt-5");
  expect(edited.items[0]?.thinkingLevel).toBe("low");
  expect(edited.items[0]?.modelWarning).toBeUndefined();
});

/* -------------------------------- execution -------------------------------- */

test("approving creates each session and delivers its opening prompt", async () => {
  const { card } = await propose([
    row({ title: "Reviewer", responseRequested: true }),
    row({ title: "Implementer", provider: "claude-sdk", modelId: "sonnet" }),
  ]);

  const { card: done, outcomePrompt } = await resolveApproval(
    card.id,
    "approved",
  );

  expect(done.status).toBe("executed");
  expect(recorded.pi).toHaveLength(1);
  expect(recorded.pi[0]).toMatchObject({
    title: "Reviewer",
    modelId: "gpt-5",
    agentType: "assistant",
  });
  // Both harnesses are reachable from one batch, each on its own runtime.
  expect(recorded.claude).toHaveLength(1);
  expect(recorded.claude[0]).toMatchObject({
    title: "Implementer",
    modelId: "sonnet",
  });
  expect(recorded.delivered).toHaveLength(2);
  expect(recorded.events).toEqual([
    `deliver:${SENDER}:coordinator`,
    `deliver:${SENDER}:coordinator`,
  ]);
  // The opening prompt comes FROM the proposer, which is what gives the new
  // session a peer to answer — and, with no shared history, a fresh chain.
  expect(recorded.delivered[0]).toMatchObject({
    senderSessionId: SENDER,
    prompt: "Review the auth refactor and report back.",
    responseRequested: true,
  });
  // The agent reads its new ids out of the outcome, so they must be in it.
  for (const item of bodyOf(done).items)
    expect(outcomePrompt).toContain(item.resultSessionId);
});

test("coding peers are linked and freeze skills on both harness creation paths", async () => {
  activeWorktree("wt-skills");
  const path = join(tmp, "wt-skills");
  vi.spyOn(skillResolver, "resolveSkillNames").mockReturnValue(["alpha"]);
  const { card } = await propose([
    row({
      title: "Pi developer",
      agentType: "developer",
      worktreeId: "wt-skills",
    }),
    row({
      title: "Claude developer",
      agentType: "developer",
      provider: "claude-sdk",
      modelId: "sonnet",
      worktreeId: "wt-skills",
    }),
  ]);

  const { card: done } = await resolveApproval(card.id, "approved");

  expect(recorded.pi).toHaveLength(1);
  expect(recorded.claude).toHaveLength(1);
  for (const item of bodyOf(done).items) {
    expect(sessionStore.getSkills(item.resultSessionId!)).toBe('["alpha"]');
    expect(worktreeIdForSession(item.resultSessionId!)).toBe("wt-skills");
  }
  // What the engines were handed, not just what spawn asked for.
  expect(vi.mocked(claudeSdkStore.acquire).mock.calls[0]?.[1]?.cwd).toBe(path);
  expect(vi.mocked(piStore.acquireNew).mock.calls[0]?.[3]?.cwd).toBe(path);
});

// A coordinator already watching the worktree list must learn the peer's
// checkout is in ITS tree: the edge is written after creation broadcast it.
test("the worktree list is said again once the spawn edge exists", async () => {
  activeWorktree("wt-tree");
  const lists: string[][] = [];
  const { setWorktreeBroadcaster } =
    await import("./worktrees/worktreeEvents.ts");
  setWorktreeBroadcaster({
    broadcast: (msg) => {
      if (msg.type !== "worktreeList") return;
      const record = msg.worktrees.find((w) => w.id === "wt-tree");
      if (record) lists.push(record.treeSessionIds ?? []);
    },
    broadcastWorktree: () => {},
  });
  try {
    const { card } = await propose([
      row({
        title: "Tree peer",
        agentType: "developer",
        worktreeId: "wt-tree",
      }),
    ]);
    await resolveApproval(card.id, "approved");
    await vi.waitFor(() =>
      expect(lists.some((ids) => ids.includes(SENDER))).toBe(true),
    );
    expect(lists.at(-1)).toContain(SENDER);
  } finally {
    setWorktreeBroadcaster({
      broadcast: () => {},
      broadcastWorktree: () => {},
    });
  }
});

test("a skipped row creates nothing while the rest of the batch runs", async () => {
  const { card } = await propose([
    row({ title: "Reviewer" }),
    row({ title: "Implementer" }),
  ]);
  const skipRow = bodyOf(card).items[0]!.rowId;

  const { card: done } = await resolveApproval(card.id, "approved", {
    kind: "sessionSpawn",
    items: [{ rowId: skipRow, skip: true }],
  });

  expect(done.status).toBe("executed");
  expect(recorded.delivered).toHaveLength(1);
  expect(bodyOf(done).items[0]?.resultSessionId).toBeUndefined();
  expect(bodyOf(done).items[1]?.resultSessionId).toBeTruthy();
  expect(done.resultSummary).toContain("1 skipped");
});

test("one row failing does not abort the others", async () => {
  createFails = "Implementer";
  const { card } = await propose([
    row({ title: "Reviewer" }),
    row({ title: "Implementer" }),
  ]);

  const { card: done } = await resolveApproval(card.id, "approved");

  expect(done.status).toBe("executed");
  expect(bodyOf(done).items[0]?.resultSessionId).toBeTruthy();
  expect(bodyOf(done).items[1]?.error).toContain("creation exploded");
  expect(done.resultSummary).toContain("1 not created");
});

test("a session that failed delivery is still reported, never orphaned", async () => {
  deliverFails = true;
  const { card } = await propose([row({ title: "Reviewer" })]);

  const { card: done, outcomePrompt } = await resolveApproval(
    card.id,
    "approved",
  );

  // The session exists — hiding it because the prompt failed would leave a real
  // sidebar entry that neither the user nor the agent can account for.
  const [item] = bodyOf(done).items;
  expect(item?.resultSessionId).toBeTruthy();
  expect(item?.error).toContain("delivery exploded");
  expect(outcomePrompt).toContain(item!.resultSessionId!);
  expect(outcomePrompt).toContain("opening prompt failed");
  expect(
    sessionStore
      .spawnedParentsByChildIds([item!.resultSessionId!])
      .get(item!.resultSessionId!),
  ).toMatchObject({ parentSessionId: SENDER, ownership: "coordinator" });
  expect(recorded.events).toEqual([`deliver:${SENDER}:coordinator`]);
});

test("a Task deleted after the proposal stops the row BEFORE a session exists", async () => {
  const task = createTask({
    title: "Doomed task",
    source: { createdBy: "user" },
  });
  const { card } = await propose([row({ taskId: task.id })]);
  deleteTask(task.id);

  const { card: done } = await resolveApproval(card.id, "approved");

  expect(done.status).toBe("failed");
  expect(bodyOf(done).items[0]?.resultSessionId).toBeUndefined();
  expect(bodyOf(done).items[0]?.error).toContain("was deleted");
  expect(recorded.pi).toHaveLength(0);
});

test("a proposed initiativeId names the Initiative on the card and records the coordinator on approval", async () => {
  const initiative = String(
    createInitiative({ title: "Proposed coordination" }).initiative.id,
  );
  const { card } = await propose([row({ initiativeId: initiative })]);
  expect(bodyOf(card).items[0]).toMatchObject({
    initiativeId: initiative,
    initiativeTitle: "Proposed coordination",
  });

  const { card: done } = await resolveApproval(card.id, "approved");

  const sessionId = bodyOf(done).items[0]!.resultSessionId!;
  expect(initiativeSummaryFor(initiative)!.coordinatorSessionIds).toEqual([
    sessionId,
  ]);
});

test("an Initiative archived while the card waited still creates and delivers the session", async () => {
  const initiative = String(
    createInitiative({ title: "Archived while waiting" }).initiative.id,
  );
  const { card } = await propose([row({ initiativeId: initiative })]);
  archiveInitiative(initiative);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  const { card: done } = await resolveApproval(card.id, "approved");

  expect(bodyOf(done).items[0]?.resultSessionId).toBeDefined();
  expect(recorded.delivered).toHaveLength(1);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("coordinator"));
  warn.mockRestore();
});

test("a spawned session is bound to its Project and claims it in its evidence", async () => {
  activeWorktree("wt-ctx");
  const { card } = await propose([
    row({ agentType: "developer", worktreeId: "wt-ctx" }),
  ]);

  const { card: done } = await resolveApproval(card.id, "approved");

  // The claim and the context now come from one resolution, so a spawned
  // session gets the Project it was shown ([Task-554](pa://task/554)).
  const sessionId = bodyOf(done).items[0]!.resultSessionId!;
  expect(projectStore.sessionProjectOf(sessionId)).toBe("spawn-proj");
  expect(recorded.pi[0]?.promptEvidence).toEqual({
    hasAttachments: false,
    projectId: "spawn-proj",
  });
});

test("a worktree Task row still binds the Project the card showed", async () => {
  // The common spawn shape: a developer row in a worktree, working on a Task
  // that carries no Project of its own. The card names the worktree's Project,
  // so the session must actually get it.
  activeWorktree("wt-taskctx");
  const task = createTask({
    title: "Projectless work",
    source: { createdBy: "user" },
  });
  const { card } = await propose([
    row({ agentType: "developer", worktreeId: "wt-taskctx", taskId: task.id }),
  ]);
  expect(bodyOf(card).items[0]?.projectId).toBe("spawn-proj");

  const { card: done } = await resolveApproval(card.id, "approved");

  const sessionId = bodyOf(done).items[0]!.resultSessionId!;
  expect(recorded.pi[0]?.promptEvidence).toEqual({
    hasAttachments: false,
    projectId: "spawn-proj",
  });
  // Pinned, so the deferred first turn carries that Project too.
  expect(projectStore.sessionProjectOf(sessionId)).toBe("spawn-proj");
});

test("a Task with its OWN Project overrides the worktree's", async () => {
  activeWorktree("wt-override");
  projectStore.put({
    id: "other-proj",
    name: "Other Project",
    key: "OP",
    description: "",
    status: "active",
    localPaths: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const task = createTask({
    title: "Cross-project work",
    projectId: "other-proj",
    source: { createdBy: "user" },
  });
  const { card } = await propose([
    row({ agentType: "developer", worktreeId: "wt-override", taskId: task.id }),
  ]);

  await resolveApproval(card.id, "approved");

  expect(recorded.pi[0]?.promptEvidence).toEqual({
    hasAttachments: false,
    projectId: "other-proj",
  });
});

test("a Project removed after the proposal stops the row before creation", async () => {
  // The Project is an `in_project` edge and frozen prompt evidence, so starting
  // the session anyway would drop the very context the card displayed.
  projectStore.put({
    id: "doomed-proj",
    name: "Doomed Project",
    key: "DP",
    description: "",
    status: "active",
    localPaths: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const { card } = await propose([row({ projectId: "doomed-proj" })]);
  projectStore.remove("doomed-proj");

  const { card: done } = await resolveApproval(card.id, "approved");

  expect(done.status).toBe("failed");
  expect(bodyOf(done).items[0]?.resultSessionId).toBeUndefined();
  expect(bodyOf(done).items[0]?.error).toContain("removed from the registry");
  expect(recorded.pi).toHaveLength(0);
});

test("a worktree removed after the proposal fails that row legibly", async () => {
  activeWorktree("wt-doomed");
  const { card } = await propose([
    row({ agentType: "developer", worktreeId: "wt-doomed" }),
  ]);
  updateWorktree("wt-doomed", { status: "removed", removedAt: Date.now() });

  const { card: done } = await resolveApproval(card.id, "approved");

  expect(done.status).toBe("failed");
  expect(bodyOf(done).items[0]?.error).toContain("removed");
});

test("the agent's title reaches creation, so nothing is auto-named", async () => {
  const { card } = await propose([
    row({ title: "Reviewer: auth" }),
    row({ title: "Impl: auth", provider: "claude-sdk", modelId: "sonnet" }),
  ]);

  await resolveApproval(card.id, "approved");

  // A title present at creation is what suppresses naming on BOTH harnesses:
  // `setTitle` marks the Claude session named, and a stored pi title makes
  // `shouldAutoNamePiSession` false on the first prompt.
  expect(recorded.pi[0]?.title).toBe("Reviewer: auth");
  expect(recorded.claude[0]?.title).toBe("Impl: auth");
  expect(
    shouldAutoNamePiSession({
      sessionManager: { getBranch: () => [] },
      storedTitle: String(recorded.pi[0]?.title),
    }),
  ).toBe(false);
});

test("rejecting creates nothing and tells the agent so", async () => {
  const { card } = await propose([row()]);

  const { card: done, outcomePrompt } = await resolveApproval(
    card.id,
    "rejected",
  );

  expect(done.status).toBe("rejected");
  expect(recorded.pi).toHaveLength(0);
  expect(recorded.delivered).toHaveLength(0);
  expect(outcomePrompt).toContain("REJECTED");
});

/* ---------------------- direct spawn on approved runtimes ------------------ */

/** The accounts this fixture really has, so a roster row names a live one. */
function accountFor(provider: "openai-codex" | "claude"): string {
  const profile = listCredentialProfiles().find(
    (candidate) => candidate.provider === provider && candidate.enabled,
  );
  if (!profile) throw new Error(`no ${provider} account in the fixture`);
  return profile.id;
}

function approveRuntimes(
  rows: Array<Record<string, unknown>> = [
    {
      id: "pr_terra",
      name: "Codex implementer",
      relativeCost: "low",
      description: "Use for focused implementation and fixes.",
      credentialProfileId: accountFor("openai-codex"),
      provider: "openai-codex",
      modelId: "gpt-5",
      thinkingLevel: "medium",
      enabled: true,
    },
    {
      id: "pr_sonnet",
      name: "Claude reviewer",
      relativeCost: "high",
      description: "Use for final cross-family review.",
      credentialProfileId: accountFor("claude"),
      provider: "claude-sdk",
      modelId: "sonnet",
      thinkingLevel: "low",
      enabled: true,
    },
  ],
) {
  updateSettings({ peerSpawnRuntimes: rows as never });
  return getSettings().peerSpawnRuntimes;
}

/** The text block of a tool result, which is all these paths return. */
function textOf(result: { content: unknown[] }): string {
  const block = result.content[0] as { text?: string } | undefined;
  return String(block?.text ?? "");
}

async function runSpawnOperation(
  operation: "profiles" | "agents" | "spawn" | "propose",
  sessions?: Array<Record<string, unknown>>,
) {
  return await spawnTool.execute(
    { operation, ...(sessions ? { sessions } : {}) } as never,
    {
      toolCallId: `call-${operation}`,
      session: {
        sessionId: SENDER,
        harness: "pi" as const,
        agentType: "developer" as const,
      },
    } as never,
  );
}

/** Run the tool on the direct path and return its text. */
async function spawnDirect(rows: Array<Record<string, unknown>>) {
  return textOf(await runSpawnOperation("spawn", rows));
}

test.each(
  [false, true].flatMap((tombstoned) =>
    (["coordinator", "user"] as const).map((owner) => ({ tombstoned, owner })),
  ),
)(
  "$owner-owned direct peers refuse a personal runtime with tombstoned enterprise source=$tombstoned",
  async ({ tombstoned, owner }) => {
    approveRuntimes();
    const enterpriseSender = `enterprise-direct-source-${tombstoned}-${owner}`;
    sessionStore.upsert({
      id: enterpriseSender,
      harness: "pi",
      agentType: "developer",
      requiresEnterprise: true,
    });

    if (tombstoned) sessionStore.remove(enterpriseSender);
    const [result] = await spawnApprovedPeers({
      senderSessionId: enterpriseSender,
      rows: [{ ...row({ owner }), profileId: "pr_terra" }],
    });

    expect(result?.error).toMatch(/requires an enterprise account/i);
    expect(recorded.pi).toHaveLength(0);
    expect(recorded.delivered).toHaveLength(0);
  },
);

test.each(["claude", "openai-codex"] as const)(
  "an Automatic %s peer binds and reports the late account pick",
  async (provider) => {
    const target = createCredentialProfile({
      name: `Automatic peer ${provider}`,
      provider,
    });
    const modelProvider = provider === "claude" ? "claude-sdk" : "openai-codex";
    const modelId = provider === "claude" ? "sonnet" : "gpt-5";
    approveRuntimes([
      {
        id: "pr_auto",
        provider: modelProvider,
        modelId,
        thinkingLevel: "low",
        enabled: true,
      },
    ]);
    const picker = vi
      .spyOn(accountRouter, "pickAccount")
      .mockResolvedValueOnce({ profileId: accountFor(provider) })
      .mockResolvedValue({ profileId: target.id });
    try {
      const roster = textOf(await runSpawnOperation("profiles"));
      expect(roster).toContain("account Automatic");
      expect(picker).not.toHaveBeenCalled();
      const [result] = await spawnApprovedPeers({
        senderSessionId: SENDER,
        rows: [{ ...row(), profileId: "pr_auto" }],
      });
      expect(result?.error).toBeUndefined();
      expect(result?.runtime).toMatchObject({
        provider: modelProvider,
        modelId,
        thinkingLevel: "low",
        accountName: target.name,
      });
      expect(picker).toHaveBeenCalledTimes(2);
      expect(picker).toHaveBeenLastCalledWith({
        model: { provider: modelProvider, modelId },
        thinkingLevel: "low",
        requiresEnterprise: false,
      });
      expect(
        (provider === "claude" ? recorded.claude : recorded.pi)[0],
      ).toMatchObject({
        credentialProfileId: target.id,
        modelId,
        thinkingLevel: "low",
      });
    } finally {
      setCredentialProfileEnabled(target.id, false);
    }
  },
);

test.each(
  (["claude", "openai-codex"] as const).flatMap((provider) =>
    (["coordinator", "user"] as const).map((owner) => ({ provider, owner })),
  ),
)(
  "an enterprise Automatic $provider peer with owner=$owner routes within enterprise scope",
  async ({ provider, owner }) => {
    const target = createCredentialProfile({
      name: `Enterprise peer ${provider}`,
      provider,
    });
    patchCredentialProfile(target.id, { enterprise: true });
    const sender = `automatic-enterprise-${provider}-${(counter += 1)}`;
    sessionStore.upsert({
      id: sender,
      harness: "pi",
      agentType: "assistant",
      requiresEnterprise: true,
    });
    // Source tombstones retain the captured security requirement too.
    sessionStore.remove(sender);
    const modelProvider = provider === "claude" ? "claude-sdk" : "openai-codex";
    const modelId = provider === "claude" ? "sonnet" : "gpt-5";
    approveRuntimes([
      {
        id: "pr_auto",
        provider: modelProvider,
        modelId,
        thinkingLevel: "low",
        enabled: true,
      },
    ]);
    const picker = vi.spyOn(accountRouter, "pickAccount");
    try {
      const [result] = await spawnApprovedPeers({
        senderSessionId: sender,
        rows: [{ ...row({ owner }), profileId: "pr_auto" }],
      });
      expect(result?.error).toBeUndefined();
      expect(result?.sessionId).toBeTruthy();
      expect(picker).toHaveBeenCalledTimes(2);
      for (const [request] of picker.mock.calls)
        expect(request).toEqual({
          model: { provider: modelProvider, modelId },
          thinkingLevel: "low",
          requiresEnterprise: true,
        });
      expect(
        (provider === "claude" ? recorded.claude : recorded.pi)[0],
      ).toMatchObject({
        credentialProfileId: target.id,
        requiresEnterprise: true,
      });
      expect(sessionStore.get(result!.sessionId!)?.requiresEnterprise).toBe(
        true,
      );
    } finally {
      setCredentialProfileEnabled(target.id, false);
    }
  },
);

test.each([undefined, "default"])(
  "a reserved peer row refuses before routing or creating (pin %s)",
  async (credentialProfileId) => {
    approveRuntimes([
      {
        id: "pr_unavailable",
        provider: "antigravity",
        modelId: "gemini-fixture",
        thinkingLevel: "medium",
        enabled: true,
        ...(credentialProfileId ? { credentialProfileId } : {}),
      },
    ]);
    const picker = vi
      .spyOn(accountRouter, "pickAccount")
      .mockResolvedValue({ profileId: "default" });
    const [result] = await spawnApprovedPeers({
      senderSessionId: SENDER,
      rows: [{ ...row(), profileId: "pr_unavailable" }],
    });
    expect(result?.error).toContain(
      "Antigravity is not available in Pandeck yet.",
    );
    expect(result?.sessionId).toBeUndefined();
    expect(picker).not.toHaveBeenCalled();
    expect(recorded.events).toEqual([]);
  },
);

test("a peer approval withdrawn during the late Automatic pick creates nothing", async () => {
  approveRuntimes([
    {
      id: "pr_auto",
      provider: "openai-codex",
      modelId: "gpt-5",
      thinkingLevel: "medium",
      enabled: true,
    },
  ]);
  let calls = 0;
  vi.spyOn(accountRouter, "pickAccount").mockImplementation(async () => {
    if (++calls === 2) approveRuntimes([]);
    return { profileId: accountFor("openai-codex") };
  });
  const [result] = await spawnApprovedPeers({
    senderSessionId: SENDER,
    rows: [{ ...row(), profileId: "pr_auto" }],
  });
  expect(result?.error).toMatch(/changed while selecting/i);
  expect(result?.runtime).toBeUndefined();
  expect(recorded.pi).toHaveLength(0);
  expect(recorded.delivered).toHaveLength(0);
});

test('operation "profiles" lists family and user-authored selection metadata', async () => {
  approveRuntimes();

  const text = textOf(await runSpawnOperation("profiles"));

  // Enough for "prefer cross-model-family review" without inferring anything
  // from a provider string or a model name.
  expect(text).toContain("pr_terra");
  expect(text).toContain("family gpt");
  expect(text).toContain("user-set relative cost low");
  expect(text).toContain("Use for focused implementation and fixes.");
  expect(text).toContain("pr_sonnet");
  expect(text).toContain("family claude");
  expect(text).toContain("Use for final cross-family review.");
  expect(text).not.toContain("terminate");
  expect(recorded.pi).toHaveLength(0);
});

test('operation "profiles" states when no selection hint was provided', async () => {
  approveRuntimes([
    {
      id: "pr_terra",
      name: "Codex implementer",
      relativeCost: "unknown",
      credentialProfileId: accountFor("openai-codex"),
      provider: "openai-codex",
      modelId: "gpt-5",
      thinkingLevel: "medium",
      enabled: true,
    },
  ]);

  const text = textOf(await runSpawnOperation("profiles"));

  expect(text).toContain("user-set relative cost unknown");
  expect(text).toContain("No user selection hint provided.");
});

test('operation "profiles" remains available in persisted Plan mode', async () => {
  approveRuntimes();
  sessionStore.upsert({
    id: SENDER,
    harness: "pi",
    agentType: "developer",
    mode: "plan",
  });

  await expect(runSpawnOperation("profiles")).resolves.toBeTruthy();
  expect(recorded.pi).toHaveLength(0);
  expect(recorded.claude).toHaveLength(0);
});

test.each(["spawn", "propose"] as const)(
  'operation "%s" is refused in persisted Plan mode before any side effect',
  async (operation) => {
    approveRuntimes();
    sessionStore.upsert({
      id: SENDER,
      harness: "pi",
      agentType: "developer",
      mode: "plan",
    });
    const approvalsBefore = approvalsForSession(SENDER).length;
    const sessions = [
      {
        ...row(),
        ...(operation === "spawn" ? { profileId: "pr_terra" } : {}),
      },
    ];

    await expect(runSpawnOperation(operation, sessions)).rejects.toThrow(
      /Build-only.*profiles.*Plan mode/,
    );
    expect(approvalsForSession(SENDER)).toHaveLength(approvalsBefore);
    expect(recorded.pi).toHaveLength(0);
    expect(recorded.claude).toHaveLength(0);
    expect(recorded.delivered).toHaveLength(0);
  },
);

test("profiles, spawn and propose all remain available in Build mode", async () => {
  approveRuntimes();
  const approvalsBefore = approvalsForSession(SENDER).length;

  await expect(runSpawnOperation("profiles")).resolves.toBeTruthy();
  await spawnDirect([{ ...row(), profileId: "pr_terra" }]);
  await propose([row({ title: "Proposed reviewer" })]);

  expect(recorded.pi).toHaveLength(1);
  expect(recorded.delivered).toHaveLength(1);
  expect(approvalsForSession(SENDER)).toHaveLength(approvalsBefore + 1);
});

test("a direct batch creates both harnesses and reports ids, runtime and family", async () => {
  approveRuntimes();

  const text = await spawnDirect([
    { ...row({ title: "Implementer" }), profileId: "pr_terra" },
    { ...row({ title: "Reviewer" }), profileId: "pr_sonnet" },
  ]);

  expect(recorded.pi[0]).toMatchObject({
    title: "Implementer",
    modelId: "gpt-5",
    thinkingLevel: "medium",
  });
  expect(recorded.claude[0]).toMatchObject({
    title: "Reviewer",
    modelId: "sonnet",
    thinkingLevel: "low",
  });
  expect(recorded.delivered).toHaveLength(2);
  // The coordinator must be able to address and compare them without reading
  // anyone's transcript.
  for (const delivered of recorded.delivered)
    expect(text).toContain(String(delivered.targetSessionId));
  expect(text).toContain("family gpt");
  expect(text).toContain("family claude");
  expect(recorded.events).toEqual([
    `deliver:${SENDER}:coordinator`,
    `deliver:${SENDER}:coordinator`,
  ]);
});

test("a direct child keeps its spawn edge when opening-prompt delivery fails", async () => {
  approveRuntimes();
  deliverFails = true;

  const text = await spawnDirect([
    { ...row({ title: "Reviewer" }), profileId: "pr_terra" },
  ]);

  expect(text).toContain("created, but its opening prompt failed");
  const childId = text.match(/→ session ([A-Za-z0-9._-]+)/)?.[1];
  expect(childId).toBeTruthy();
  expect(
    sessionStore.spawnedParentsByChildIds([childId!]).get(childId!),
  ).toMatchObject({ parentSessionId: SENDER, ownership: "coordinator" });
  expect(recorded.events).toEqual([`deliver:${SENDER}:coordinator`]);
});

test("the child is told to report back to its coordinator, exactly once", async () => {
  approveRuntimes();

  await spawnDirect([
    {
      ...row({ title: "Implementer", prompt: "Do the work." }),
      profileId: "pr_terra",
    },
  ]);

  const prompt = String(recorded.delivered[0]?.prompt ?? "");
  expect(prompt).toContain("Do the work.");
  expect(prompt).toContain(SENDER);
  expect(prompt).toContain("session_send_prompt");
  expect(prompt.split("Reporting back to your coordinator").length - 1).toBe(1);
  // A coordinator that pastes the route in itself does not get it twice.
  recorded.delivered = [];
  await spawnDirect([
    { ...row({ title: "Second", prompt }), profileId: "pr_terra" },
  ]);
  expect(
    String(recorded.delivered[0]?.prompt ?? "").split(
      "Reporting back to your coordinator",
    ).length - 1,
  ).toBe(1);
});

test("a user-owned direct spawn keeps provenance, full prompt budget and no reporting route", async () => {
  approveRuntimes();
  const { MAX_PEER_PROMPT_CHARS } = await import("./peerPrompt.ts");
  const prompt = "x".repeat(MAX_PEER_PROMPT_CHARS);
  const text = await spawnDirect([
    {
      ...row({ title: "User work", owner: "user", prompt }),
      profileId: "pr_terra",
    },
  ]);
  const delivered = recorded.delivered[0]!;
  const childId = String(delivered.targetSessionId);
  expect(delivered).toMatchObject({
    senderSessionId: SENDER,
    prompt,
    responseRequested: false,
  });
  expect(recorded.events).toContain(`deliver:${SENDER}:taken-over`);
  expect(sessionStore.spawnedParentsByChildIds([childId]).get(childId)).toEqual(
    {
      parentSessionId: SENDER,
      ownership: "taken-over",
      takenOverAt: sessionStore.get(childId)!.createdAt,
    },
  );
  expect(text).toContain("owner user");
  expect(text).toContain("owe you no report");
  expect(text).not.toContain("were told to report back");
  const { sessionRunOutcomeNeedsUser } =
    await import("./sessionOutcomePolicy.ts");
  expect(
    sessionRunOutcomeNeedsUser(childId, "end", {
      kind: "agent",
      agentId: SENDER,
    }),
  ).toBe(true);
});

test.each(["spawn", "propose"] as const)(
  "%s refuses user ownership with an awaited reply or an invalid owner before effects",
  async (operation) => {
    approveRuntimes();
    for (const patch of [
      { owner: "user", responseRequested: true },
      { owner: "someone" },
      { owner: null },
    ]) {
      await expect(
        runSpawnOperation(operation, [
          {
            ...row(patch),
            ...(operation === "spawn" ? { profileId: "pr_terra" } : {}),
          },
        ]),
      ).rejects.toThrow(/owner/);
    }
    expect(recorded.delivered).toHaveLength(0);
    expect(recorded.pi).toHaveLength(0);
    expect(recorded.claude).toHaveLength(0);
  },
);

test("user-owned proposal approval and ownership edits honour the chosen owner", async () => {
  const { card } = await propose([
    row({ owner: "user", prompt: "Start my work." }),
    row({ title: "Helper", responseRequested: true }),
  ]);
  expect(bodyOf(card).items[0]).toMatchObject({
    owner: "user",
    responseRequested: false,
  });
  const { card: done, outcomePrompt } = await resolveApproval(
    card.id,
    "approved",
    {
      kind: "sessionSpawn",
      items: [{ rowId: bodyOf(card).items[1]!.rowId, owner: "user" }],
    },
  );
  expect(done.resultSummary).toContain(
    `"Helper" (${bodyOf(done).items[1]!.resultSessionId}, owner user, awaited reply withdrawn)`,
  );
  expect(outcomePrompt).toContain("owner user, awaited reply withdrawn");
  expect(bodyOf(done).items[1]?.responseRequestWithdrawn).toBe(true);
  expect(recorded.delivered).toHaveLength(2);
  for (const delivered of recorded.delivered) {
    expect(delivered.responseRequested).toBe(false);
    expect(delivered.prompt).not.toContain(
      "Reporting back to your coordinator",
    );
    const childId = String(delivered.targetSessionId);
    expect(
      sessionStore.spawnedParentsByChildIds([childId]).get(childId)?.ownership,
    ).toBe("taken-over");
  }
  // Hand back changes authority only, not the opening message or reply ledger.
  const { setSpawnOwnership } = await import("./spawnOwnership.ts");
  const childId = String(recorded.delivered[0]!.targetSessionId);
  expect(setSpawnOwnership(childId, "coordinator")).toBe("changed");
  expect(sessionStore.spawnedParentsByChildIds([childId]).get(childId)).toEqual(
    { parentSessionId: SENDER, ownership: "coordinator" },
  );
  expect(recorded.delivered).toHaveLength(2);
});

test("approval can hand a proposed user-owned row to the coordinator without creating a reply debt", async () => {
  const { card } = await propose([row({ owner: "user" })]);
  const { card: done, outcomePrompt } = await resolveApproval(
    card.id,
    "approved",
    {
      kind: "sessionSpawn",
      items: [{ rowId: bodyOf(card).items[0]!.rowId, owner: "coordinator" }],
    },
  );
  expect(done.resultSummary).toContain(
    `(${bodyOf(done).items[0]!.resultSessionId}, owner coordinator)`,
  );
  expect(outcomePrompt).toContain("owner coordinator");
  expect(outcomePrompt).not.toContain("awaited reply withdrawn");
  const delivered = recorded.delivered[0]!;
  expect(delivered.responseRequested).toBe(false);
  expect(
    sessionStore
      .spawnedParentsByChildIds([String(delivered.targetSessionId)])
      .get(String(delivered.targetSessionId))?.ownership,
  ).toBe("coordinator");
});

test("the user closes a spawned child's opening request from the owed-reply indicator (Task-1427)", async () => {
  // Spawn openers are requests the coordinator never sees a card for: the
  // owed-reply indicator, fed by the session list, is where they are closed.
  approveRuntimes();
  silentDrains();
  peerPromptModule.setPeerPromptAutoDeliverForTests(false);
  realDelivery = true;
  const { listSessions } = await import("./sessions.ts");
  try {
    await spawnDirect([{ ...row({ title: "Direct" }), profileId: "pr_terra" }]);
    const { card } = await propose([
      row({ title: "Proposed", responseRequested: true }),
    ]);
    await resolveApproval(card.id, "approved");
    const children = recorded.delivered.map((d) => String(d.targetSessionId));
    expect(children).toHaveLength(2);
    // Each opener delivered, and its turn ended without the answer.
    const openers = children.map((child) => {
      const opener = peerPromptStore
        .listUndeliveredForRecipient(child)
        .find((r) => r.senderSessionId === SENDER)!;
      expect(opener.responseRequested).toBe(true);
      peerPromptStore.claimNext(child, "test-drain", 1_000);
      peerPromptStore.markAdmitted(opener.id);
      peerPromptStore.markCompleted(opener.id);
      return opener;
    });
    // The list shows a session once it holds a conversation.
    sessionStore.upsert({
      id: SENDER,
      harness: "pi",
      agentType: "developer",
      messageCount: 2,
    });
    const sender = () =>
      listSessions([], () => Date.now()).find((s) => s.id === SENDER);
    expect(sender()?.awaitingRepliesFrom?.sort()).toEqual([...children].sort());
    const keys = sender()?.awaitingReplyKeys ?? {};
    for (const [i, child] of children.entries()) {
      expect(keys[child]).toEqual([
        peerPromptModule.peerRequestKey(openers[i]!),
      ]);
      peerPromptModule.withdrawPeerRequestByUser(SENDER, keys[child]![0]!);
      const closed = peerPromptStore.getById(openers[i]!.id)!;
      expect(closed.status).toBe("withdrawn");
      expect(closed.withdrawReason).toBe("closed by the user");
    }
    expect(sender()?.awaitingRepliesFrom).toBeUndefined();
    expect(sender()?.awaitingReplyKeys).toBeUndefined();
  } finally {
    sessionStore.upsert({
      id: SENDER,
      harness: "pi",
      agentType: "developer",
      messageCount: 0,
    });
    realDelivery = false;
    peerPromptModule.setPeerPromptAutoDeliverForTests(true);
    peerPromptModule.setHubForTests(undefined);
  }
});

test("a direct row may opt out of grant inheritance, fixed on its edge before delivery", async () => {
  approveRuntimes();

  const text = await spawnDirect([
    { ...row({ title: "Implementer" }), profileId: "pr_terra" },
    {
      ...row({ title: "Reviewer" }),
      profileId: "pr_terra",
      inheritGrants: false,
    },
    {
      ...row({ title: "Own work", owner: "user" }),
      profileId: "pr_terra",
      inheritGrants: false,
    },
  ]);

  expect(recorded.inheritsAtDelivery).toEqual([true, false, false]);
  const [inheriting, reviewer, user] = recorded.delivered.map((delivered) =>
    String(delivered.targetSessionId),
  );
  expect(sessionStore.spawnGrantEdge(inheriting!)?.inherits).toBe(true);
  expect(sessionStore.spawnGrantEdge(reviewer!)?.inherits).toBe(false);
  expect(sessionStore.spawnGrantEdge(user!)?.inherits).toBe(false);
  expect(text).toMatch(
    /"Reviewer" → session \S+ on .*, owner coordinator, doesn't inherit your approvals/,
  );
  expect(text).not.toMatch(/"Implementer" .*doesn't inherit/);
});

test("a proposed row's opt-out shows on the card and holds through approval", async () => {
  const { card } = await propose([
    row({ title: "Reviewer", inheritGrants: false }),
    row({ title: "Helper" }),
  ]);
  expect(bodyOf(card).items[0]?.inheritGrants).toBe(false);
  expect(bodyOf(card).items[1]).not.toHaveProperty("inheritGrants");

  const { card: done } = await resolveApproval(card.id, "approved", {
    kind: "sessionSpawn",
    items: [{ rowId: bodyOf(card).items[0]!.rowId, owner: "user" }],
  });
  expect(recorded.inheritsAtDelivery).toEqual([false, true]);
  const [reviewer, helper] = bodyOf(done).items.map(
    (item) => item.resultSessionId!,
  );
  expect(sessionStore.spawnGrantEdge(reviewer!)?.inherits).toBe(false);
  expect(sessionStore.spawnGrantEdge(helper!)?.inherits).toBe(true);
  expect(done.resultSummary).toContain(
    `"Reviewer" (${reviewer}, owner user, doesn't inherit your approvals)`,
  );
});

test.each(["spawn", "propose"] as const)(
  "%s refuses an inheritGrants that is not a boolean, before effects",
  async (operation) => {
    approveRuntimes();
    for (const value of ["no", null, 0]) {
      await expect(
        runSpawnOperation(operation, [
          {
            ...row({ inheritGrants: value }),
            ...(operation === "spawn" ? { profileId: "pr_terra" } : {}),
          },
        ]),
      ).rejects.toThrow(/inheritGrants must be true or false/);
    }
    expect(recorded.delivered).toHaveLength(0);
    expect(recorded.pi).toHaveLength(0);
    expect(recorded.claude).toHaveLength(0);
  },
);

test("a direct row awaits an answer unless it explicitly says otherwise", async () => {
  approveRuntimes();

  await spawnDirect([
    { ...row({ title: "Implementer" }), profileId: "pr_terra" },
    {
      ...row({ title: "Standby" }),
      profileId: "pr_terra",
      responseRequested: false,
    },
  ]);

  expect(recorded.delivered[0]?.responseRequested).toBe(true);
  expect(recorded.delivered[1]?.responseRequested).toBe(false);
});

test.each([
  ["provider", { provider: "claude-sdk" }],
  ["modelId", { modelId: "opus" }],
  ["thinkingLevel", { thinkingLevel: "max" }],
])(
  "a direct row naming %s is refused, and nothing is created",
  async (_label, patch) => {
    approveRuntimes();

    await expect(
      spawnDirect([{ ...row(), profileId: "pr_terra", ...patch }]),
    ).rejects.toThrow(/does not accept/);
    expect(recorded.pi).toHaveLength(0);
    expect(recorded.claude).toHaveLength(0);
  },
);

test.each([
  ["credentialProfileId", { credentialProfileId: "some-account" }],
  ["accountName", { accountName: "Work Codex" }],
])(
  "a direct row smuggling %s is refused, not silently dropped",
  async (_label, patch) => {
    // The schema says additionalProperties: false, but arguments arrive as raw
    // JSON — an ignored account hint would spawn successfully while hiding the
    // request it expressed, which is the one outcome this path must not have.
    approveRuntimes();

    await expect(
      spawnDirect([{ ...row(), profileId: "pr_terra", ...patch }]),
    ).rejects.toThrow(/not a field of a session request/);
    expect(recorded.pi).toHaveLength(0);
    expect(recorded.claude).toHaveLength(0);
  },
);

test.each([
  ["provider", "as a number", { provider: 7 }],
  ["modelId", "as null", { modelId: null }],
  ["thinkingLevel", "as an empty string", { thinkingLevel: "" }],
  ["provider", "as a blank string", { provider: "   " }],
])(
  "a direct row stating %s %s is refused, never quietly dropped",
  async (_field, _shape, patch) => {
    // The parser used to keep only non-empty strings, so these reached the
    // direct path as ABSENT and the batch started on the roster's runtime with
    // the caller's runtime request leaving no trace. A stated value is a
    // statement whatever its type.
    approveRuntimes();

    await expect(
      spawnDirect([{ ...row(), profileId: "pr_terra", ...patch }]),
    ).rejects.toThrow();
    expect(recorded.pi).toHaveLength(0);
    expect(recorded.claude).toHaveLength(0);
  },
);

test("a direct row stating a runtime hint is told which operation takes it", async () => {
  approveRuntimes();

  await expect(
    spawnDirect([{ ...row(), profileId: "pr_terra", provider: 7 }]),
  ).rejects.toThrow(/operation "spawn" does not accept/);
});

test("a proposal row stating a wrong-kind profileId is refused too", async () => {
  const before = approvalsForSession(SENDER).length;

  await expect(propose([{ ...row(), profileId: null }])).rejects.toThrow(
    /belongs to operation "spawn"/,
  );

  expect(approvalsForSession(SENDER)).toHaveLength(before);
});

test.each([
  ["worktreeId", { worktreeId: 7 }],
  ["taskId", { taskId: "" }],
  ["responseRequested", { responseRequested: "yes" }],
])(
  "a row whose %s is the wrong kind is refused, not ignored",
  async (_field, patch) => {
    approveRuntimes();

    await expect(
      spawnDirect([{ ...row(), profileId: "pr_terra", ...patch }]),
    ).rejects.toThrow();
    expect(recorded.pi).toHaveLength(0);
  },
);

test("an omitted field is still omitted: undefined is not a statement", async () => {
  approveRuntimes();

  const text = await spawnDirect([
    {
      ...row({ title: "Implementer" }),
      profileId: "pr_terra",
      provider: undefined,
      worktreeId: undefined,
    },
  ]);

  expect(text).toContain("session");
  expect(recorded.pi).toHaveLength(1);
});

test("a proposal row cannot smuggle an account either", async () => {
  const before = approvalsForSession(SENDER).length;

  await expect(
    propose([{ ...row(), credentialProfileId: "some-account" }]),
  ).rejects.toThrow(/not a field of a session request/);

  expect(approvalsForSession(SENDER)).toHaveLength(before);
});

test("a runtime hint at the top level of the call is refused", async () => {
  approveRuntimes();

  await expect(
    spawnTool.execute(
      {
        operation: "spawn",
        credentialProfileId: "some-account",
        sessions: [{ ...row(), profileId: "pr_terra" }],
      } as never,
      {
        toolCallId: "call-direct",
        session: {
          sessionId: SENDER,
          harness: "pi" as const,
          agentType: "developer" as const,
        },
      } as never,
    ),
  ).rejects.toThrow(/takes only "operation" and "sessions"/);
  expect(recorded.pi).toHaveLength(0);
});

test("an unknown profileId is refused rather than proposed", async () => {
  approveRuntimes();
  const cards = approvalsForSession(SENDER).length;

  const text = await spawnDirect([{ ...row(), profileId: "pr_typo" }]);

  // Silently degrading a typo into an approval card would let a mistyped id
  // widen what an agent may ask for.
  expect(text).toMatch(/not an approved peer runtime/i);
  expect(text).toContain("No session was started.");
  expect(text).not.toContain("They were told to report back");
  expect(text).not.toContain("Keep these ids");
  expect(recorded.pi).toHaveLength(0);
  expect(approvalsForSession(SENDER)).toHaveLength(cards);
});

test("a disabled roster row cannot be spawned on", async () => {
  approveRuntimes([
    {
      id: "pr_off",
      credentialProfileId: accountFor("openai-codex"),
      provider: "openai-codex",
      modelId: "gpt-5",
      thinkingLevel: "medium",
      enabled: false,
    },
  ]);

  const text = await spawnDirect([{ ...row(), profileId: "pr_off" }]);

  expect(text).toMatch(/disabled in settings/i);
  expect(recorded.pi).toHaveLength(0);
});

test("one direct row failing leaves the others created and says which broke", async () => {
  approveRuntimes();
  createFails = "Reviewer";

  const text = await spawnDirect([
    { ...row({ title: "Implementer" }), profileId: "pr_terra" },
    { ...row({ title: "Reviewer" }), profileId: "pr_sonnet" },
  ]);

  expect(recorded.pi).toHaveLength(1);
  expect(text).toContain("Implementer");
  expect(text).toMatch(/"Reviewer" NOT started/);
  expect(text).toContain("creation exploded");
});

test("a structural mistake costs a tool error with nothing created", async () => {
  approveRuntimes();

  await expect(
    spawnDirect([
      { ...row({ title: "Implementer" }), profileId: "pr_terra" },
      { ...row({ agentType: "developer" }), profileId: "pr_terra" },
    ]),
  ).rejects.toThrow(/must run in a worktree/);
  expect(recorded.pi).toHaveLength(0);
});

/**
 * Land a Settings edit inside the window the finding names: AFTER the row's
 * runtime was first resolved and BEFORE the session is created.
 *
 * `resolveWorktreeRow` is called twice per developer row — once by structural
 * validation, once by `spawnOne` — and only the second sits in that window, so
 * the edit rides the second call. Anything earlier would be caught by the first
 * resolution and would prove nothing.
 */
function editRosterDuringCreation(rows: Array<Record<string, unknown>>): void {
  const real = worktreeResolve.resolveWorktreeRow;
  let calls = 0;
  vi.spyOn(worktreeResolve, "resolveWorktreeRow").mockImplementation(
    async (id: string) => {
      calls += 1;
      if (calls === 2) approveRuntimes(rows);
      return await real(id);
    },
  );
}

test("a Settings edit during late discovery refuses the stale runtime", async () => {
  approveRuntimes();
  activeWorktree("wt-discovery-race");
  const realResolveWorktree = worktreeResolve.resolveWorktreeRow;
  let worktreeCalls = 0;
  let lateResolution = false;
  vi.spyOn(worktreeResolve, "resolveWorktreeRow").mockImplementation(
    async (id: string) => {
      worktreeCalls += 1;
      if (worktreeCalls === 2) lateResolution = true;
      return await realResolveWorktree(id);
    },
  );
  let discoveryStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    discoveryStarted = resolve;
  });
  let finishDiscovery!: () => void;
  const discoveryGate = new Promise<void>((resolve) => {
    finishDiscovery = resolve;
  });
  vi.mocked(piModelApi.listModelsForProfile).mockImplementation(async () => {
    if (lateResolution) {
      discoveryStarted();
      await discoveryGate;
    }
    return piModels;
  });

  const spawning = spawnDirect([
    {
      ...row({ title: "Implementer", agentType: "developer" }),
      profileId: "pr_terra",
      worktreeId: "wt-discovery-race",
    },
  ]);
  await started;
  approveRuntimes([
    {
      id: "pr_terra",
      credentialProfileId: accountFor("openai-codex"),
      provider: "openai-codex",
      modelId: "gpt-5",
      thinkingLevel: "medium",
      enabled: false,
    },
  ]);
  finishDiscovery();

  const text = await spawning;
  expect(text).toMatch(/disabled in settings/i);
  expect(text).toContain("NOT started on profile pr_terra");
  expect(text).not.toContain("family gpt");
  expect(recorded.pi).toHaveLength(0);
  expect(recorded.claude).toHaveLength(0);
  expect(recorded.delivered).toHaveLength(0);
});

test("a row disabled DURING the spawn is refused, not started", async () => {
  approveRuntimes();
  activeWorktree("wt-race");
  editRosterDuringCreation([
    {
      id: "pr_terra",
      credentialProfileId: accountFor("openai-codex"),
      provider: "openai-codex",
      modelId: "gpt-5",
      thinkingLevel: "medium",
      enabled: false,
    },
  ]);

  const text = await spawnDirect([
    {
      ...row({ title: "Implementer", agentType: "developer" }),
      profileId: "pr_terra",
      worktreeId: "wt-race",
    },
  ]);

  // A paid session on an approval the human has just withdrawn is the one
  // outcome this path must never have.
  expect(text).toMatch(/disabled in settings/i);
  expect(recorded.pi).toHaveLength(0);
  expect(recorded.claude).toHaveLength(0);
  vi.restoreAllMocks();
});

test("a row re-pointed DURING the spawn runs on the current approval", async () => {
  // Editing the row is the human exercising the authority the roster exists
  // for, so the session runs on what is approved NOW — and the result reports
  // that, never the reading taken before the edit.
  approveRuntimes();
  activeWorktree("wt-repoint");
  editRosterDuringCreation([
    {
      id: "pr_terra",
      name: "Repointed",
      relativeCost: "low",
      credentialProfileId: accountFor("claude"),
      provider: "claude-sdk",
      modelId: "sonnet",
      thinkingLevel: "low",
      enabled: true,
    },
  ]);

  const text = await spawnDirect([
    {
      ...row({ title: "Implementer", agentType: "developer" }),
      profileId: "pr_terra",
      worktreeId: "wt-repoint",
    },
  ]);

  expect(recorded.pi).toHaveLength(0);
  expect(recorded.claude[0]).toMatchObject({
    modelId: "sonnet",
    thinkingLevel: "low",
  });
  expect(text).toContain("sonnet");
  expect(text).not.toContain("gpt-5");
  vi.restoreAllMocks();
});

test("a direct developer row carries its worktree, Project and Task", async () => {
  approveRuntimes();
  activeWorktree("wt-direct");
  const task = createTask({
    title: "Direct work",
    source: { createdBy: "user" },
  });

  await spawnDirect([
    {
      ...row({ title: "Implementer", agentType: "developer" }),
      profileId: "pr_terra",
      worktreeId: "wt-direct",
      taskId: task.id,
    },
  ]);

  expect(recorded.pi[0]).toMatchObject({
    agentType: "developer",
    promptEvidence: { hasAttachments: false, projectId: "spawn-proj" },
  });
  expect(recorded.delivered[0]?.taskId).toBe(task.id);
});

test("a direct row's initiativeId records the child as coordinator before its prompt", async () => {
  approveRuntimes();
  const initiative = String(
    createInitiative({ title: "Driven by a spawn" }).initiative.id,
  );
  const archived = String(
    createInitiative({ title: "Archived before spawn" }).initiative.id,
  );
  archiveInitiative(archived);
  const coordinatorsAtDelivery: string[][] = [];
  beforeDeliver = () =>
    coordinatorsAtDelivery.push(
      initiativeSummaryFor(initiative)!.coordinatorSessionIds,
    );
  await spawnDirect([
    {
      ...row({ title: "Coordinator" }),
      profileId: "pr_terra",
      initiativeId: initiative,
    },
  ]);
  const child = String(recorded.delivered[0]?.targetSessionId);
  expect(coordinatorsAtDelivery).toEqual([[child]]);
  await expect(
    spawnDirect([
      {
        ...row({ title: "Too late" }),
        profileId: "pr_terra",
        initiativeId: archived,
      },
    ]),
  ).rejects.toThrow(/archived/);
});

test("mixed batches spend only counted slots and low-only batches bypass a full pool", async () => {
  approveRuntimes();
  vi.spyOn(inspection, "runtimeStateReader").mockResolvedValue(() => "running");
  for (let batch = 0; batch < 2; batch += 1) {
    const results = await spawnApprovedPeers({
      senderSessionId: SENDER,
      rows: ["pr_sonnet", "pr_sonnet", "pr_terra", "pr_terra"].map(
        (profileId) => ({ ...row(), profileId }),
      ),
    });
    expect(results.every((result) => result.sessionId && !result.error)).toBe(
      true,
    );
  }
  // The fifth counted row is created and waits; it is not refused.
  const waiting = await spawnDirect([{ ...row(), profileId: "pr_sonnet" }]);
  expect(waiting).toMatch(/^Started 0 sessions; 1 waiting for a slot\./);
  expect(waiting).toMatch(/waiting for a slot \(position 1\)/);
  expect(waiting).toMatch(
    /Your cap is 4 concurrent counted peer turns; the user can raise it in the session inspector\./,
  );
  expect(waiting).toMatch(/session_control cancel_queued_prompts/);
  expect(waiting).not.toMatch(/may run at once/);
  expect(recorded.delivered.at(-1)?.hold).toBeDefined();
  await spawnDirect([{ ...row(), profileId: "pr_terra" }]);
  expect(recorded.delivered.at(-1)?.hold).toBeUndefined();
  expect(recorded.claude).toHaveLength(5);
  expect(recorded.pi).toHaveLength(5);
});

test("an admitted Claude peer reaches creation without yielding after ID allocation", async () => {
  approveRuntimes();
  let yielded = false;
  duringIdAllocation = () =>
    queueMicrotask(() => {
      yielded = true;
    });
  duringPiLookup = () => {
    throw new Error("unexpected pi model lookup");
  };
  beforeCreate = async () => {
    expect(yielded).toBe(false);
  };

  const [result] = await spawnApprovedPeers({
    senderSessionId: SENDER,
    rows: [{ ...row(), profileId: "pr_sonnet", compactionWindow: 150_000 }],
  });

  expect(yielded).toBe(true);
  expect(result?.error).toBeUndefined();
  expect(recorded.claude).toEqual([
    expect.objectContaining({
      id: result?.sessionId,
      modelId: "sonnet",
      credentialProfileId: accountFor("claude"),
    }),
  ]);
  expect(recorded.windowsAtDelivery).toEqual([150_000]);
});

test.each(["disabled", "removed", "repointed", "account-disabled"])(
  "a runtime %s during the final pi lookup creates nothing",
  async (change) => {
    approveRuntimes();
    const account = accountFor("openai-codex");
    duringPiLookup = () => {
      if (change === "account-disabled") {
        setCredentialProfileEnabled(account, false);
        return;
      }
      updateSettings({
        peerSpawnRuntimes: getSettings().peerSpawnRuntimes.flatMap((runtime) =>
          runtime.id !== "pr_terra"
            ? [runtime]
            : change === "removed"
              ? []
              : [
                  {
                    ...runtime,
                    ...(change === "disabled"
                      ? { enabled: false }
                      : { modelId: "different-model" }),
                  },
                ],
        ),
      });
    };
    const [result] = await spawnApprovedPeers({
      senderSessionId: SENDER,
      rows: [{ ...row(), profileId: "pr_terra" }],
    }).finally(() => setCredentialProfileEnabled(account, true));
    expect(result?.error).toMatch(
      /no longer approved|disabled|changed|account/i,
    );
    expect(result?.sessionId).toBeUndefined();
    expect(recorded.pi).toHaveLength(0);
    expect(recorded.delivered).toHaveLength(0);
  },
);

test("a profile relabeled from low to counted during pi lookup refuses only that row", async () => {
  approveRuntimes();
  duringPiLookup = () =>
    updateSettings({
      peerSpawnRuntimes: getSettings().peerSpawnRuntimes.map((runtime) => ({
        ...runtime,
        relativeCost: "high",
      })),
    });
  const results = await spawnApprovedPeers({
    senderSessionId: SENDER,
    rows: [
      { ...row(), profileId: "pr_terra" },
      { ...row(), profileId: "pr_sonnet" },
    ],
  });
  expect(results[0]?.error).toMatch(/cost.*changed.*nothing was created/i);
  expect(results[0]?.sessionId).toBeUndefined();
  expect(results[1]?.sessionId).toBeTruthy();
  expect(recorded.pi).toHaveLength(0);
  expect(recorded.delivered).toHaveLength(1);
});

test("a counted profile relabeled low during lookup keeps its admitted slot", async () => {
  const runtimes = approveRuntimes();
  updateSettings({
    peerSpawnRuntimes: runtimes.map((runtime) => ({
      ...runtime,
      relativeCost: "high",
    })),
  });
  vi.spyOn(inspection, "runtimeStateReader").mockResolvedValue(() => "running");
  duringPiLookup = () => updateSettings({ peerSpawnRuntimes: runtimes });
  const results = await spawnApprovedPeers({
    senderSessionId: SENDER,
    rows: Array.from({ length: 4 }, () => ({
      ...row(),
      profileId: "pr_terra",
    })),
  });
  expect(results.every((result) => result.sessionId && !result.error)).toBe(
    true,
  );
  const [waiting] = await spawnApprovedPeers({
    senderSessionId: SENDER,
    rows: [{ ...row(), profileId: "pr_sonnet" }],
  });
  expect(waiting?.waitingForSlot).toEqual({ position: 1 });
});

/* ------------------------- waiting for a slot ----------------------------- */

/** Children this sender already runs, counted against its cap. */
function runningChildren(states: Map<string, string>, n: number): string[] {
  return Array.from({ length: n }, () => {
    const id = `busy-${(counter += 1)}`;
    recordDirectPeerChild({
      childSessionId: id,
      spawnerSessionId: SENDER,
      costClass: "counted",
      source: { kind: "profile", profileId: "pr_sonnet" },
      provider: "claude-sdk",
      modelId: "sonnet",
      thinkingLevel: "medium",
      credentialProfileId: "default",
      createdAt: Date.now(),
    });
    states.set(id, "running");
    return id;
  });
}

function childStates(): Map<string, string> {
  const states = new Map<string, string>();
  vi.spyOn(inspection, "runtimeStateReader").mockResolvedValue(
    (id: string) => (states.get(id) ?? "not_loaded") as never,
  );
  return states;
}

/** The held rows from SENDER, oldest first, by child. */
const heldChildren = () =>
  peerPromptStore.heldFrom(SENDER).map((row) => row.recipientSessionId);

function silentDrains() {
  peerPromptModule.setHubForTests({
    getLiveById: () => undefined,
    acquireById: async () => undefined,
    broadcastPeerPromptCardUpdate: () => {},
  });
  return vi
    .spyOn(peerPromptModule, "drainRecipient")
    .mockResolvedValue(undefined);
}

test("over-cap counted rows are created and wait instead of being refused", async () => {
  approveRuntimes();
  const states = childStates();
  silentDrains();
  try {
    runningChildren(states, 4);
    const results = await spawnApprovedPeers({
      senderSessionId: SENDER,
      rows: ["A", "B", "C"].map((title) => ({
        ...row({ title }),
        profileId: "pr_sonnet",
      })),
    });
    expect(results.map((r) => Boolean(r.sessionId && !r.error))).toEqual([
      true,
      true,
      true,
    ]);
    expect(recorded.delivered.map((d) => d.hold !== undefined)).toEqual([
      true,
      true,
      true,
    ]);
    expect(heldChildren()).toEqual(results.map((r) => r.sessionId));
    expect(results.map((r) => r.waitingForSlot?.position)).toEqual([1, 2, 3]);
    // The session list derives the same positions the result reported.
    const listed = waitingForSlotByChild();
    expect(results.map((r) => listed.get(r.sessionId!)?.position)).toEqual([
      1, 2, 3,
    ]);
  } finally {
    peerPromptModule.setHubForTests(undefined);
  }
});

test("a batch straddling the cap starts what fits and holds the rest, at any stored cap", async () => {
  approveRuntimes();
  const states = childStates();
  silentDrains();
  try {
    runningChildren(states, 3);
    await spawnApprovedPeers({
      senderSessionId: SENDER,
      rows: ["first", "second"].map((title) => ({
        ...row({ title }),
        profileId: "pr_sonnet",
      })),
    });
    expect(recorded.delivered.map((d) => d.hold !== undefined)).toEqual([
      false,
      true,
    ]);
    // A raised cap of 6 with 6 running behaves the same way, not as a fixed 4.
    for (const held of peerPromptStore.heldFrom(SENDER))
      peerPromptStore.cancelOne(held.id, "test reset");
    resetDirectPeerChildrenForTests();
    recorded.delivered = [];
    setSessionPeerTurnCap(SENDER, 6);
    runningChildren(states, 6);
    await spawnApprovedPeers({
      senderSessionId: SENDER,
      rows: [{ ...row({ title: "seventh" }), profileId: "pr_sonnet" }],
    });
    expect(recorded.delivered.map((d) => d.hold !== undefined)).toEqual([true]);
  } finally {
    setSessionPeerTurnCap(SENDER, null);
    peerPromptModule.setHubForTests(undefined);
  }
});

test("low-cost rows never wait; only the counted row of a mixed batch is held", async () => {
  approveRuntimes();
  const states = childStates();
  silentDrains();
  try {
    runningChildren(states, 4);
    const results = await spawnApprovedPeers({
      senderSessionId: SENDER,
      rows: ["pr_terra", "pr_sonnet", "pr_terra"].map((profileId) => ({
        ...row(),
        profileId,
      })),
    });
    expect(recorded.delivered.map((d) => d.hold !== undefined)).toEqual([
      false,
      true,
      false,
    ]);
    expect(results.map((r) => r.waitingForSlot?.position)).toEqual([
      undefined,
      1,
      undefined,
    ]);
  } finally {
    peerPromptModule.setHubForTests(undefined);
  }
});

test("an older held row still being created starts before a younger batch", async () => {
  approveRuntimes();
  const states = childStates();
  const drains = silentDrains();
  try {
    const busy = runningChildren(states, 4);
    let releaseA!: () => void;
    let creatingA!: () => void;
    const aGate = new Promise<void>((resolve) => (releaseA = resolve));
    const aEntered = new Promise<void>((resolve) => (creatingA = resolve));
    beforeCreate = async (title) => {
      if (title !== "A") return;
      creatingA();
      await aGate;
    };
    const batchA = spawnApprovedPeers({
      senderSessionId: SENDER,
      rows: [{ ...row({ title: "A" }), profileId: "pr_sonnet" }],
    });
    await aEntered;
    // A slot frees while A is still being created.
    states.set(busy[0]!, "idle");
    const [b] = await spawnApprovedPeers({
      senderSessionId: SENDER,
      rows: [{ ...row({ title: "B" }), profileId: "pr_sonnet" }],
    });
    // B's own batch-end pass did not start it ahead of A.
    expect(heldChildren()).toEqual([b!.sessionId]);
    expect(drains).not.toHaveBeenCalledWith(b!.sessionId);
    releaseA();
    const [a] = await batchA;
    await vi.waitFor(() => expect(drains).toHaveBeenCalledWith(a!.sessionId));
    expect(heldChildren()).toEqual([b!.sessionId]);
    expect(drains).not.toHaveBeenCalledWith(b!.sessionId);
    // The next free slot is B's.
    states.set(busy[1]!, "idle");
    await startHeldDirectPeers(SENDER);
    expect(drains).toHaveBeenCalledWith(b!.sessionId);
    expect(heldChildren()).toEqual([]);
  } finally {
    peerPromptModule.setHubForTests(undefined);
  }
});

test("an older held row whose creation fails gives its place to the next", async () => {
  approveRuntimes();
  const states = childStates();
  const drains = silentDrains();
  try {
    const busy = runningChildren(states, 4);
    let releaseA!: () => void;
    let creatingA!: () => void;
    const aGate = new Promise<void>((resolve) => (releaseA = resolve));
    const aEntered = new Promise<void>((resolve) => (creatingA = resolve));
    beforeCreate = async (title) => {
      if (title !== "A") return;
      creatingA();
      await aGate;
      throw new Error("creation exploded");
    };
    const batchA = spawnApprovedPeers({
      senderSessionId: SENDER,
      rows: [{ ...row({ title: "A" }), profileId: "pr_sonnet" }],
    });
    await aEntered;
    states.set(busy[0]!, "idle");
    const [b] = await spawnApprovedPeers({
      senderSessionId: SENDER,
      rows: [{ ...row({ title: "B" }), profileId: "pr_sonnet" }],
    });
    expect(heldChildren()).toEqual([b!.sessionId]);
    releaseA();
    const [a] = await batchA;
    expect(a?.sessionId).toBeUndefined();
    await vi.waitFor(() => expect(drains).toHaveBeenCalledWith(b!.sessionId));
    expect(heldChildren()).toEqual([]);
  } finally {
    peerPromptModule.setHubForTests(undefined);
  }
});

test("a proposal row may not name an approved runtime", async () => {
  approveRuntimes();

  await expect(propose([{ ...row(), profileId: "pr_terra" }])).rejects.toThrow(
    /belongs to operation "spawn"/,
  );
});

/* ------------------------------ agent rows -------------------------------- */

let agentsRoot = "";

/** Write one definition into the temp agents library. */
function writeAgent(patch: Record<string, unknown> = {}): void {
  const definition = {
    name: "test-reviewer",
    description: "Checks that new tests fail without the change.",
    persona: "developer",
    model: "sonnet",
    effort: "low",
    denyTools: ["worktree_push"],
    skills: [],
    body: "You are a test reviewer.",
    ...patch,
  };
  const folder = join(agentsRoot, String(definition.name));
  mkdirSync(folder, { recursive: true });
  // A `model` patch is the one listed model; `models` lists several.
  const { model, ...rest } = definition;
  writeFileSync(
    join(folder, "AGENT.md"),
    formatAgentManifest({ models: [model], ...rest } as never),
  );
}

/** A temp agents library on the fixture's real accounts and models. */
async function useAgents(): Promise<void> {
  agentsRoot = mkdtempSync(join(tmp, "agents-"));
  const store = new LibraryStore(agentKind, agentsRoot);
  await store.ensureInitialized();
  setAgentSpawnSourcesForTests({ library: () => store });
  setAgentRuntimeSourcesForTests({
    models: async () => [
      { ...piModels[0]!, provider: "claude-sdk", id: "sonnet", name: "Sonnet" },
      piModels[0]!,
    ],
    skillNames: async () => [],
    toolNames: async () => ["worktree_push"],
  });
}

const agentRow = (patch: Record<string, unknown> = {}) => ({
  title: "Reviewer: auth",
  prompt: "Review the auth refactor and report back.",
  agent: "test-reviewer",
  ...patch,
});

test.each(["sonnet", "gpt-5"])(
  "%s definition cap is creation-only, overridden by a spawn row and stored before delivery",
  async (model) => {
    await useAgents();
    writeAgent({ model, peerTurns: 10 });
    const worktreeId = activeWorktree(`wt-cap-agent-${model}`);
    sessionStore.setPeerTurnCap(SENDER, 6);
    const caps: Array<number | undefined> = [];
    setSessionSpawnDepsForTests({
      deliver: async ({ targetSessionId }) => {
        caps.push(sessionStore.get(targetSessionId)?.peerTurnCap);
      },
    });
    const results = await spawnApprovedPeers({
      senderSessionId: SENDER,
      rows: [
        { ...agentRow(), worktreeId },
        { ...agentRow(), worktreeId, peerTurnCap: 3 },
      ],
    });
    expect(results.every((result) => result.sessionId && !result.error)).toBe(
      true,
    );
    expect(caps).toEqual([10, 3]);
    expect(sessionStore.get(SENDER)?.peerTurnCap).toBe(6);
    sessionStore.setPeerTurnCap(SENDER, null);
  },
);

test("spawn row caps are validated for the whole batch before any creation and refused on proposals", async () => {
  approveRuntimes();
  sessionStore.setPeerTurnCap(SENDER, 6);
  try {
    for (const peerTurnCap of [7, 0, 17, 1.5, "4", null]) {
      await expect(
        spawnDirect([{ ...row(), profileId: "pr_terra", peerTurnCap }]),
      ).rejects.toThrow(/peerTurnCap/);
      expect(recorded.pi).toHaveLength(0);
      expect(recorded.claude).toHaveLength(0);
    }
    await expect(propose([row({ peerTurnCap: 3 })])).rejects.toThrow(/spawn/);
    const caps: Array<number | undefined> = [];
    setSessionSpawnDepsForTests({
      deliver: async ({ targetSessionId }) => {
        caps.push(sessionStore.get(targetSessionId)?.peerTurnCap);
      },
    });
    await spawnDirect([{ ...row(), profileId: "pr_terra", peerTurnCap: 6 }]);
    expect(caps).toEqual([6]);
    expect(sessionStore.get(SENDER)?.peerTurnCap).toBe(6);
  } finally {
    sessionStore.setPeerTurnCap(SENDER, null);
  }
});

test.each([
  ["claude-sdk", "sonnet", false],
  ["claude-sdk", "sonnet", true],
  ["pi", "gpt-5", false],
  ["pi", "gpt-5", true],
] as const)(
  "%s first send picked=%s applies the creation-time definition cap",
  async (harness, modelId, picked) => {
    await useAgents();
    writeAgent({ model: modelId, peerTurns: 10 });
    const provider = harness === "pi" ? "openai-codex" : "claude-sdk";
    const prepared = await firstSendEngine(harness).prepare(
      {
        type: "harnessSend",
        harness,
        id: `cap-first-${harness}-${picked}`,
        agentType: "developer",
        text: "Review",
        agent: "test-reviewer",
        ...(picked
          ? { modelProvider: provider, modelId, thinkingLevel: "low" }
          : {}),
      },
      accountFor(harness === "pi" ? "openai-codex" : "claude"),
    );
    expect("create" in prepared).toBe(true);
    if (!("create" in prepared)) return;
    writeAgent({ model: modelId, peerTurns: 12 });
    const created = await prepared.create({
      worktree: null,
      evidence: { hasAttachments: false },
      creating: () => undefined,
      exists: () => undefined,
    });
    expect("live" in created).toBe(true);
    if ("live" in created)
      expect(sessionStore.get(created.live.sessionId)?.peerTurnCap).toBe(12);
  },
);

test("card-approved agent creation takes the definition cap", async () => {
  await useAgents();
  writeAgent({ peerTurns: 10 });
  activeWorktree("wt-card-cap");
  const { card } = await propose([agentRow({ worktreeId: "wt-card-cap" })]);
  const caps: Array<number | undefined> = [];
  setSessionSpawnDepsForTests({
    deliver: async ({ targetSessionId }) => {
      caps.push(sessionStore.get(targetSessionId)?.peerTurnCap);
    },
  });
  const resolved = await resolveApproval(card.id, "approved");
  expect(resolved.card.status).toBe("executed");
  expect(caps).toEqual([10]);
});

test("an agent row runs as its definition and freezes it for the session", async () => {
  await useAgents();
  writeAgent();
  activeWorktree("wt-agent");

  const text = await spawnDirect([agentRow({ worktreeId: "wt-agent" })]);

  expect(recorded.claude[0]).toMatchObject({
    modelId: "sonnet",
    thinkingLevel: "low",
    agentType: "developer",
    credentialProfileId: accountFor("claude"),
  });
  const id = String(recorded.claude[0]!.id);
  // Claude creation froze it before the session existed.
  expect(JSON.parse(sessionStore.getAgent(id)!)).toMatchObject({
    name: "test-reviewer",
    persona: "developer",
    provider: "claude-sdk",
    model: "sonnet",
    effort: "low",
    denyTools: ["worktree_push"],
    body: "You are a test reviewer.",
  });
  expect(text).toContain(`session ${id} on agent test-reviewer`);
  expect(text).toContain("family claude");
  expect(text).not.toContain("relative cost");
  expect(recorded.delivered).toHaveLength(1);

  // Editing, then deleting, the definition changes new spawns only: what this
  // session's queries are built from is still the frozen copy.
  writeAgent({ body: "Edited after the spawn.", denyTools: [] });
  rmSync(join(agentsRoot, "test-reviewer"), { recursive: true });
  const options = buildClaudeSdkQueryOptions({
    cwd: tmp,
    abortController: new AbortController(),
    modelId: "sonnet",
    thinkingLevel: "low",
    agentType: "developer",
    agent: sessionAgent(id),
  });
  expect((options.systemPrompt as { append: string }).append).toMatch(
    /You are a test reviewer\.\n\nThis session does not have these tools, whatever the instructions above say: worktree_push\.$/,
  );
});

test.each(
  (["claude", "openai-codex"] as const).flatMap((provider) =>
    (["coordinator", "user"] as const).map((owner) => ({ provider, owner })),
  ),
)(
  "an enterprise sender spawns a named $provider definition with owner=$owner through the fixed-runtime picker",
  async ({ provider, owner }) => {
    await useAgents();
    writeAgent({
      persona: "assistant",
      model: provider === "claude" ? "sonnet" : "gpt-5",
    });
    const target = createCredentialProfile({
      name: `Enterprise definition ${provider}`,
      provider,
    });
    patchCredentialProfile(target.id, { enterprise: true });
    const sender = `definition-source-${provider}-${(counter += 1)}`;
    sessionStore.upsert({
      id: sender,
      harness: "pi",
      agentType: "assistant",
      requiresEnterprise: true,
      credentialProfileId: "default",
    });
    // Deleting the source during library discovery cannot relax this call.
    const store = new LibraryStore(agentKind, agentsRoot);
    setAgentSpawnSourcesForTests({
      library: () => {
        sessionStore.remove(sender);
        return store;
      },
    });
    const picker = vi.spyOn(accountRouter, "pickAccount");
    try {
      const results = await spawnApprovedPeers({
        senderSessionId: sender,
        rows: [
          {
            title: "Enterprise named agent",
            owner,
            prompt: "Review and report back.",
            agent: "test-reviewer",
          },
        ],
      });
      expect(results[0]?.error).toBeUndefined();
      expect(results[0]?.sessionId).toBeTruthy();
      expect(picker).toHaveBeenCalledTimes(2);
      for (const [request] of picker.mock.calls)
        expect(request).toEqual({
          model: {
            provider: provider === "claude" ? "claude-sdk" : "openai-codex",
            modelId: provider === "claude" ? "sonnet" : "gpt-5",
          },
          thinkingLevel: "low",
          requiresEnterprise: true,
        });
      const created =
        provider === "claude" ? recorded.claude[0] : recorded.pi[0];
      expect(created).toMatchObject({
        credentialProfileId: target.id,
        requiresEnterprise: true,
      });
      expect(sessionStore.get(results[0]!.sessionId!)?.requiresEnterprise).toBe(
        true,
      );
    } finally {
      setCredentialProfileEnabled(target.id, false);
    }
  },
);

test.each(
  (["claude", "openai-codex"] as const).flatMap((provider) =>
    (["coordinator", "user"] as const).map((owner) => ({ provider, owner })),
  ),
)(
  "an enterprise named $provider agent with owner=$owner refuses a personal pick without substitution",
  async ({ provider, owner }) => {
    await useAgents();
    writeAgent({
      persona: "assistant",
      model: provider === "claude" ? "sonnet" : "gpt-5",
    });
    const sender = `definition-personal-refusal-${provider}-${(counter += 1)}`;
    sessionStore.upsert({
      id: sender,
      harness: "pi",
      agentType: "developer",
      requiresEnterprise: true,
    });
    const picker = vi
      .spyOn(accountRouter, "pickAccount")
      .mockResolvedValue({ profileId: accountFor(provider) });
    await expect(
      spawnApprovedPeers({
        senderSessionId: sender,
        rows: [
          {
            title: "Enterprise refusal",
            owner,
            prompt: "Review.",
            agent: "test-reviewer",
          },
        ],
      }),
    ).rejects.toThrow(/requires an enterprise account/);
    expect(picker).toHaveBeenCalledTimes(1);
    expect(recorded.claude).toHaveLength(0);
    expect(recorded.pi).toHaveLength(0);
    expect(recorded.delivered).toHaveLength(0);
  },
);

test("an assistant agent on a pi model hands its definition to pi creation", async () => {
  await useAgents();
  writeAgent({ name: "researcher", persona: "assistant", model: "gpt-5" });

  await spawnDirect([agentRow({ agent: "researcher" })]);

  expect(recorded.pi[0]).toMatchObject({
    agentType: "assistant",
    modelId: "gpt-5",
    agent: { name: "researcher", persona: "assistant", model: "gpt-5" },
  });
});

test("an agent row is validated like any row before anything exists", async () => {
  await useAgents();
  writeAgent();

  await expect(spawnDirect([agentRow()])).rejects.toThrow(
    /must run in a worktree/,
  );
  await expect(spawnDirect([agentRow({ agent: "nobody" })])).rejects.toThrow(
    /no agent definition named "nobody"/,
  );
  expect(recorded.claude).toHaveLength(0);
  expect(recorded.pi).toHaveLength(0);
});

test.each([
  [{ profileId: "pr_terra" }, /names an agent and sets profileId/],
  [{ agentType: "assistant" }, /names an agent and sets agentType/],
  [
    { thinkingLevel: "high" },
    /sets thinkingLevel, which an agent row does not accept: the definition decides the effort/,
  ],
  [
    { provider: "claude-sdk" },
    /sets provider, which an agent row does not accept/,
  ],
  [
    { modelId: "opus" },
    /does not list "opus"; it runs only on sonnet\. To run it on another model, use operation "propose"/,
  ],
])("an agent row stating %o is refused", async (patch, error) => {
  await useAgents();
  writeAgent({ persona: "assistant" });
  await expect(spawnDirect([agentRow(patch)])).rejects.toThrow(error);
  expect(recorded.claude).toHaveLength(0);
  expect(recorded.pi).toHaveLength(0);
});

test("an agent row runs on another model its definition lists, with the same role", async () => {
  await useAgents();
  writeAgent({ models: ["sonnet", "gpt-5"] });
  activeWorktree("wt-agent-listed");

  const text = await spawnDirect([
    agentRow({ worktreeId: "wt-agent-listed", modelId: "gpt-5" }),
  ]);

  expect(recorded.claude).toHaveLength(0);
  expect(recorded.pi[0]).toMatchObject({
    agentType: "developer",
    modelId: "gpt-5",
    agent: {
      name: "test-reviewer",
      persona: "developer",
      provider: "openai-codex",
      model: "gpt-5",
      runtimeSource: "definition",
      denyTools: ["worktree_push"],
      body: "You are a test reviewer.",
    },
  });
  expect(text).toContain("on agent test-reviewer");
});

test("an agent spawn reports and freezes its account-health model fallback", async () => {
  await useAgents();
  writeAgent({ persona: "assistant", models: ["gpt-5", "sonnet"] });
  const until = Date.now() + 60_000;
  const picker = vi
    .spyOn(accountRouter, "pickAccount")
    .mockImplementation(async (request) =>
      request.model.provider === "openai-codex"
        ? {
            profileId: accountFor("openai-codex"),
            degraded: "no-eligible-account",
            limited: { until },
          }
        : { profileId: accountFor("claude") },
    );

  const text = await spawnDirect([agentRow()]);

  expect(recorded.pi).toHaveLength(0);
  expect(recorded.claude[0]).toMatchObject({
    modelId: "sonnet",
    thinkingLevel: "low",
  });
  const reason = `gpt-5 has no eligible account, selected account limited until ${new Date(until).toISOString()}; used sonnet`;
  expect(text).toContain(reason);
  expect(
    sessionAgent(String(recorded.claude[0]!.id))?.modelFallbackReason,
  ).toBe(reason);
  expect(picker.mock.calls.map(([request]) => request.model.modelId)).toEqual([
    "gpt-5",
    "sonnet",
    "gpt-5",
    "sonnet",
  ]);
});

test("model fallback keeps the inherited enterprise requirement on every pick", async () => {
  await useAgents();
  writeAgent({ persona: "assistant", models: ["gpt-5", "sonnet"] });
  const sender = `enterprise-fallback-${(counter += 1)}`;
  sessionStore.upsert({
    id: sender,
    harness: "pi",
    agentType: "developer",
    requiresEnterprise: true,
  });
  const enterprise = createCredentialProfile({
    name: "Enterprise fallback",
    provider: "claude",
  });
  patchCredentialProfile(enterprise.id, { enterprise: true });
  const picker = vi
    .spyOn(accountRouter, "pickAccount")
    .mockImplementation(async (request) =>
      request.model.modelId === "gpt-5"
        ? {
            profileId: accountFor("openai-codex"),
            degraded: "no-eligible-account",
          }
        : { profileId: enterprise.id },
    );
  try {
    const results = await spawnApprovedPeers({
      senderSessionId: sender,
      rows: [
        {
          title: "Enterprise fallback",
          prompt: "Review.",
          agent: "test-reviewer",
          requiresEnterprise: false,
        },
      ],
    });
    expect(results[0]?.sessionId).toBeTruthy();
    expect(
      picker.mock.calls.every(
        ([request]) => request.requiresEnterprise === true,
      ),
    ).toBe(true);
    expect(recorded.claude[0]).toMatchObject({
      credentialProfileId: enterprise.id,
      requiresEnterprise: true,
    });
  } finally {
    setCredentialProfileEnabled(enterprise.id, false);
  }
});

test("an explicit modelId never substitutes another listed model for a benched pick", async () => {
  await useAgents();
  writeAgent({ persona: "assistant", models: ["gpt-5", "sonnet"] });
  const picker = vi.spyOn(accountRouter, "pickAccount").mockResolvedValue({
    profileId: accountFor("openai-codex"),
    degraded: "no-eligible-account",
    limited: { until: Date.now() + 60_000 },
  });

  const text = await spawnDirect([agentRow({ modelId: "gpt-5" })]);

  expect(recorded.pi[0]).toMatchObject({ modelId: "gpt-5" });
  expect(recorded.claude).toHaveLength(0);
  expect(text).not.toContain("used sonnet");
  expect(
    picker.mock.calls.every(([request]) => request.model.modelId === "gpt-5"),
  ).toBe(true);
});

test("the late routing read chooses the fallback, not the early healthy default", async () => {
  await useAgents();
  writeAgent({ persona: "assistant", models: ["gpt-5", "sonnet"] });
  let reads = 0;
  vi.spyOn(accountRouter, "pickAccount").mockImplementation(async (request) => {
    if (request.model.modelId === "sonnet")
      return { profileId: accountFor("claude") };
    reads += 1;
    return {
      profileId: accountFor("openai-codex"),
      ...(reads > 1 ? { degraded: "no-eligible-account" as const } : {}),
    };
  });

  const text = await spawnDirect([agentRow()]);

  expect(recorded.pi).toHaveLength(0);
  expect(recorded.claude[0]).toMatchObject({ modelId: "sonnet" });
  expect(text).toContain("gpt-5 has no eligible account; used sonnet");
});

test("a late fallback from a low agent runtime to a counted one refuses creation", async () => {
  await useAgents();
  writeAgent({
    persona: "assistant",
    models: ["gpt-5", "sonnet"],
    effort: "medium",
  });
  approveRuntimes();
  let reads = 0;
  vi.spyOn(accountRouter, "pickAccount").mockImplementation(async (request) => {
    if (request.model.modelId === "sonnet")
      return { profileId: accountFor("claude") };
    reads += 1;
    return {
      profileId: accountFor("openai-codex"),
      ...(reads > 1 ? { degraded: "no-eligible-account" as const } : {}),
    };
  });
  const text = await spawnDirect([agentRow()]);
  expect(text).toMatch(/cost.*changed.*nothing was created/i);
  expect(recorded.pi).toHaveLength(0);
  expect(recorded.claude).toHaveLength(0);
  expect(recorded.delivered).toHaveLength(0);
});

test("an agent's low-cost fallback needs no slot even when its default model counts", async () => {
  await useAgents();
  writeAgent({ persona: "assistant", models: ["gpt-5", "sonnet"] });
  const runtimes = approveRuntimes();
  updateSettings({
    peerSpawnRuntimes: runtimes.map((runtime) => ({
      ...runtime,
      relativeCost: runtime.id === "pr_sonnet" ? "low" : "high",
    })),
  });
  vi.spyOn(inspection, "runtimeStateReader").mockResolvedValue(() => "running");
  await spawnApprovedPeers({
    senderSessionId: SENDER,
    rows: Array.from({ length: 4 }, () => ({
      ...row(),
      profileId: "pr_terra",
    })),
  });
  vi.spyOn(accountRouter, "pickAccount").mockImplementation(async (request) =>
    request.model.modelId === "gpt-5"
      ? {
          profileId: accountFor("openai-codex"),
          degraded: "no-eligible-account",
        }
      : { profileId: accountFor("claude") },
  );
  const text = await spawnDirect([agentRow()]);
  expect(text).toContain("used sonnet");
  expect(recorded.claude).toHaveLength(1);
  expect(recorded.delivered).toHaveLength(5);
});

test("an unavailable default refuses and names the listed models that can run", async () => {
  await useAgents();
  writeAgent({ persona: "assistant", models: ["gemini", "gpt-5"] });

  await expect(spawnDirect([agentRow()])).rejects.toThrow(
    /cannot run on its default model "gemini": .* Its listed models that resolve now: gpt-5 \(openai-codex\/gpt-5\); name one as modelId\./,
  );
  expect(recorded.pi).toHaveLength(0);

  // Naming the one that can run is the caller's explicit choice.
  await spawnDirect([agentRow({ modelId: "gpt-5" })]);
  expect(recorded.pi[0]).toMatchObject({ modelId: "gpt-5" });
});

test("a proposal may name an agent: the user picks the runtime, the role stays", async () => {
  await useAgents();
  writeAgent({ name: "researcher", persona: "assistant", model: "gpt-5" });
  await expect(propose([{ ...row(), agent: "researcher" }])).rejects.toThrow(
    /names an agent and sets agentType/,
  );
  const { agentType: _persona, ...withoutPersona } = row();

  // Without hints the card starts from the definition's default runtime.
  const { card: plain } = await propose([
    { ...withoutPersona, agent: "researcher" },
  ]);
  expect(bodyOf(plain).items[0]).toMatchObject({
    agent: "researcher",
    agentType: "assistant",
    provider: "openai-codex",
    modelId: "gpt-5",
  });

  // A model the definition does not list, approved in the card.
  const { card } = await propose([
    {
      ...withoutPersona,
      agent: "researcher",
      provider: "claude-sdk",
      modelId: "sonnet",
      thinkingLevel: "high",
    },
  ]);
  expect(bodyOf(card).items[0]).toMatchObject({
    agent: "researcher",
    provider: "claude-sdk",
    modelId: "sonnet",
  });
  const { card: done } = await resolveApproval(card.id, "approved");
  expect(done.status).toBe("executed");
  const id = String(recorded.claude[0]!.id);
  expect(JSON.parse(sessionStore.getAgent(id)!)).toMatchObject({
    name: "researcher",
    persona: "assistant",
    provider: "claude-sdk",
    model: "sonnet",
    effort: "high",
    runtimeSource: "approval",
    denyTools: ["worktree_push"],
    body: "You are a test reviewer.",
  });
  expect(JSON.parse(sessionStore.getAgent(id)!)).not.toHaveProperty(
    "pinnedModel",
  );
});

test("a card for an agent whose persona changed while it waited stays pending", async () => {
  await useAgents();
  writeAgent({ name: "researcher", persona: "assistant", model: "gpt-5" });
  const { agentType: _persona, ...withoutPersona } = row();
  const { card } = await propose([{ ...withoutPersona, agent: "researcher" }]);
  activeWorktree("wt-persona-moved");
  writeAgent({ name: "researcher", persona: "developer", model: "gpt-5" });

  await expect(resolveApproval(card.id, "approved")).rejects.toThrow(
    /now runs as the developer persona, not the assistant this card was proposed for/,
  );
  expect(approvalsForSession(SENDER).at(-1)?.status).toBe("pending");
  expect(recorded.pi).toHaveLength(0);
  expect(recorded.claude).toHaveLength(0);
});

test.each([
  [
    "deleted",
    () => rmSync(join(agentsRoot, "test-reviewer"), { recursive: true }),
  ],
  [
    "re-pointed to another persona",
    () => writeAgent({ persona: "assistant", models: ["sonnet", "gpt-5"] }),
  ],
  ["dropping the chosen model", () => writeAgent({ models: ["sonnet"] })],
])(
  "a direct agent row whose definition is %s during the pi lookup is not created",
  async (label, mutate) => {
    await useAgents();
    writeAgent({ models: ["sonnet", "gpt-5"] });
    const worktreeId = `wt-agent-pi-race-${label.replaceAll(" ", "-")}`;
    activeWorktree(worktreeId);
    duringPiLookup = mutate;

    const text = await spawnDirect([
      agentRow({ worktreeId, modelId: "gpt-5" }),
    ]);

    expect(text).toContain("No session was started.");
    expect(text).toMatch(/nothing was created|Nothing was created/);
    expect(recorded.pi).toHaveLength(0);
    expect(recorded.delivered).toHaveLength(0);
  },
);

test("a disabled default account is discovered only for fallback, never used to start", async () => {
  await useAgents();
  writeAgent({
    persona: "assistant",
    models: ["sonnet", "gpt-5"],
    effort: "medium",
    denyTools: [],
  });
  setAgentRuntimeSourcesForTests(null);
  const account = accountFor("claude");
  const fallbackAccount = accountFor("openai-codex");
  setAgentSpawnSourcesForTests({
    library: () => new LibraryStore(agentKind, agentsRoot),
    accountFor: ({ model }) => ({
      profileId: model.provider === "claude-sdk" ? null : fallbackAccount,
    }),
  });
  setCredentialProfileEnabled(account, false);
  try {
    const text = await spawnDirect([agentRow()]);
    expect(recorded.pi).toHaveLength(1);
    expect(recorded.claude).toHaveLength(0);
    expect(text).toMatch(/sonnet has no enabled account in scope; used gpt-5/);
    expect(recorded.pi[0]?.agent).toMatchObject({
      modelFallbackReason: expect.stringMatching(/used gpt-5/),
    });
  } finally {
    setCredentialProfileEnabled(account, true);
  }
});

test("an agent admitted low refuses a conflicting cost added during pi lookup", async () => {
  await useAgents();
  writeAgent({ persona: "assistant", model: "gpt-5", effort: "medium" });
  const runtimes = approveRuntimes();
  duringPiLookup = () =>
    updateSettings({
      peerSpawnRuntimes: [
        ...runtimes,
        { ...runtimes[0]!, id: "conflict", relativeCost: "high" },
      ],
    });
  const text = await spawnDirect([agentRow()]);
  expect(text).toMatch(/cost.*changed.*nothing was created/i);
  expect(recorded.pi).toHaveLength(0);
  expect(recorded.delivered).toHaveLength(0);
});

test("a card-approved agent is read after the pi lookup, not before it", async () => {
  await useAgents();
  writeAgent({ name: "researcher", persona: "assistant", model: "sonnet" });
  const { agentType: _persona, ...withoutPersona } = row();
  const { card } = await propose([
    {
      ...withoutPersona,
      agent: "researcher",
      provider: "openai-codex",
      modelId: "gpt-5",
    },
  ]);
  duringPiLookup = () =>
    writeAgent({ name: "researcher", persona: "developer", model: "sonnet" });

  const { card: done } = await resolveApproval(card.id, "approved");

  expect(done.status).toBe("failed");
  expect(bodyOf(done).items[0]?.error).toMatch(
    /now runs as the developer persona, not the assistant this card was proposed for/,
  );
  expect(recorded.pi).toHaveLength(0);
});

test("a row without an agent needs agentType", async () => {
  const { agentType: _omitted, ...withoutPersona } = row();
  await expect(
    spawnDirect([{ ...withoutPersona, profileId: "pr_terra" }]),
  ).rejects.toThrow(/agentType is required unless the row names an agent/);
});

test("a definition re-pointed to another persona during the spawn is refused", async () => {
  await useAgents();
  writeAgent();
  activeWorktree("wt-agent-race");
  const real = worktreeResolve.resolveWorktreeRow;
  let calls = 0;
  vi.spyOn(worktreeResolve, "resolveWorktreeRow").mockImplementation(
    async (id: string) => {
      calls += 1;
      if (calls === 2) writeAgent({ persona: "assistant" });
      return await real(id);
    },
  );

  const text = await spawnDirect([agentRow({ worktreeId: "wt-agent-race" })]);

  expect(text).toContain("No session was started.");
  expect(text).toMatch(/changed persona to assistant/);
  expect(recorded.claude).toHaveLength(0);
});

test("a definition edited during the spawn runs as the CURRENT one", async () => {
  await useAgents();
  writeAgent();
  activeWorktree("wt-agent-edit");
  const real = worktreeResolve.resolveWorktreeRow;
  let calls = 0;
  vi.spyOn(worktreeResolve, "resolveWorktreeRow").mockImplementation(
    async (id: string) => {
      calls += 1;
      if (calls === 2) writeAgent({ effort: "high", body: "Edited." });
      return await real(id);
    },
  );

  await spawnDirect([agentRow({ worktreeId: "wt-agent-edit" })]);

  expect(recorded.claude[0]).toMatchObject({ thinkingLevel: "high" });
  const id = String(recorded.claude[0]!.id);
  expect(JSON.parse(sessionStore.getAgent(id)!)).toMatchObject({
    effort: "high",
    body: "Edited.",
  });
});

test.each([
  ["definition false, row unset", false, undefined, false],
  ["row true over definition false", false, true, true],
  ["row false over definition true", true, false, false],
  ["no definition default, row unset", undefined, undefined, true],
] as const)(
  "a direct agent row's inheritance: %s",
  async (label, definition, rowValue, inherits) => {
    await useAgents();
    writeAgent(definition === undefined ? {} : { inheritGrants: definition });
    const worktreeId = `wt-agent-inherit-${label.replaceAll(" ", "-")}`;
    activeWorktree(worktreeId);

    const text = await spawnDirect([
      agentRow({
        worktreeId,
        ...(rowValue === undefined ? {} : { inheritGrants: rowValue }),
      }),
    ]);

    const id = String(recorded.claude[0]!.id);
    expect(sessionStore.spawnGrantEdge(id)?.inherits).toBe(inherits);
    expect(recorded.inheritsAtDelivery).toEqual([inherits]);
    if (inherits) expect(text).not.toContain("doesn't inherit your approvals");
    else expect(text).toContain("doesn't inherit your approvals");
  },
);

test("a direct agent row takes its inheritance default from the definition it is created from", async () => {
  await useAgents();
  writeAgent({ inheritGrants: false });
  activeWorktree("wt-agent-inherit-edit");
  const real = worktreeResolve.resolveWorktreeRow;
  let calls = 0;
  vi.spyOn(worktreeResolve, "resolveWorktreeRow").mockImplementation(
    async (id: string) => {
      calls += 1;
      if (calls === 2) writeAgent({ inheritGrants: true });
      return await real(id);
    },
  );

  const text = await spawnDirect([
    agentRow({ worktreeId: "wt-agent-inherit-edit" }),
  ]);

  const id = String(recorded.claude[0]!.id);
  expect(sessionStore.spawnGrantEdge(id)?.inherits).toBe(true);
  expect(text).not.toContain("doesn't inherit your approvals");
});

test.each([
  ["before approval", false],
  ["before approval", true],
  ["during the pi lookup", false],
  ["during the pi lookup", true],
] as const)(
  "a proposed agent row's inheritance is fixed on the card: definition flipped %s from %s",
  async (when, proposed) => {
    await useAgents();
    const researcher = { name: "researcher", persona: "assistant" };
    writeAgent({ ...researcher, model: "sonnet", inheritGrants: proposed });
    const { agentType: _persona, ...withoutPersona } = row();
    const { card } = await propose([
      {
        ...withoutPersona,
        agent: "researcher",
        ...(when === "during the pi lookup"
          ? { provider: "openai-codex", modelId: "gpt-5" }
          : {}),
      },
    ]);
    if (proposed)
      expect(bodyOf(card).items[0]).not.toHaveProperty("inheritGrants");
    else expect(bodyOf(card).items[0]?.inheritGrants).toBe(false);

    const flip = () =>
      writeAgent({ ...researcher, model: "sonnet", inheritGrants: !proposed });
    if (when === "before approval") flip();
    else duringPiLookup = flip;

    const { card: done } = await resolveApproval(card.id, "approved");

    expect(done.status).toBe("executed");
    const child = bodyOf(done).items[0]!.resultSessionId!;
    expect(sessionStore.spawnGrantEdge(child)?.inherits).toBe(proposed);
    expect(recorded.inheritsAtDelivery).toEqual([proposed]);
  },
);

test("an explicit row value beats a proposed agent's definition default", async () => {
  await useAgents();
  writeAgent({
    name: "researcher",
    persona: "assistant",
    model: "sonnet",
    inheritGrants: false,
  });
  const { agentType: _persona, ...withoutPersona } = row();
  const { card } = await propose([
    { ...withoutPersona, agent: "researcher", inheritGrants: true },
  ]);
  expect(bodyOf(card).items[0]).not.toHaveProperty("inheritGrants");
});

test('operation "agents" is bounded like agent_list, with the true total', () => {
  const agents = Array.from({ length: 260 }, (_, at) => ({
    name: `agent-${at}`,
    problem: `${"x".repeat(1000)} reason ${at}`,
  }));
  const text = spawnableAgentsText(agents);
  expect(text).toMatch(/^Agent definitions \(260, the first 200 listed\)/);
  expect(text).toContain("- agent-199: CANNOT SPAWN");
  expect(text).not.toContain("agent-200:");
  expect(text).toContain("60 more not listed");
  expect(text).not.toContain("reason 0");
  // A cut reason points where the whole one is; agent_get has none.
  expect(text).toContain("spawning it refuses with the whole reason");
  expect(text).not.toContain("agent_get");
  expect(text.length).toBeLessThan(200 * 400);
});

test('operation "agents" lists definitions and stays available in Plan', async () => {
  await useAgents();
  writeAgent();
  writeAgent({ name: "stale", model: "gemini" });
  writeAgent({
    name: "fallback",
    persona: "assistant",
    models: ["gemini", "gpt-5"],
  });
  sessionStore.upsert({
    id: SENDER,
    harness: "pi",
    agentType: "developer",
    mode: "plan",
  });

  const text = textOf(await runSpawnOperation("agents"));

  expect(text).toContain("- test-reviewer: Checks that new tests fail");
  expect(text).toContain("developer on claude-sdk/sonnet, low effort, account");
  expect(text).toContain("needs a worktreeId");
  expect(text).toMatch(/- stale: CANNOT SPAWN — .*gemini/);
  // A default that cannot run still leaves the listed models that can.
  expect(text).toMatch(
    /- fallback: Checks that new tests fail[^\n]*\n {2}its default model cannot run — [^\n]*"gemini"[^\n]*\n {2}other listed models that resolve now, named as modelId: gpt-5 \(openai-codex\/gpt-5, low effort\)/,
  );
  await expect(
    spawnTool.execute(
      { operation: "agents", sessions: [agentRow()] } as never,
      { session: { sessionId: SENDER } } as never,
    ),
  ).rejects.toThrow(/operation "agents" takes no sessions/);
});

/* ---------------------- per-row enterprise requests ----------------------- */

test.each(["spawn", "propose"] as const)(
  "%s refuses a requiresEnterprise that is not a boolean",
  async (operation) => {
    approveRuntimes();
    const runtime = operation === "spawn" ? { profileId: "pr_terra" } : {};
    for (const value of ["yes", null, 1])
      await expect(
        runSpawnOperation(operation, [
          row({ ...runtime, requiresEnterprise: value }),
        ]),
      ).rejects.toThrow(
        "sessions[0].requiresEnterprise must be true or false.",
      );
    expect(recorded.pi).toHaveLength(0);
  },
);

test("an ordinary proposer's enterprise row is sealed per row through approval", async () => {
  patchCredentialProfile("default", { enterprise: true });
  const { card } = await propose([
    row({ title: "Enterprise", requiresEnterprise: true }),
    row({ title: "Ordinary", requiresEnterprise: false }),
  ]);

  expect(bodyOf(card).requiresEnterprise).toBeUndefined();
  const [enterprise, ordinary] = bodyOf(card).items;
  expect(enterprise).toMatchObject({
    requiresEnterprise: true,
    credentialProfileId: "default",
  });
  expect(ordinary?.requiresEnterprise).toBeUndefined();

  const { card: done } = await resolveApproval(card.id, "approved");
  expect(done.status).toBe("executed");
  expect(recorded.pi.map((created) => created.requiresEnterprise)).toEqual([
    true,
    false,
  ]);
  const [enterpriseChild, ordinaryChild] = bodyOf(done).items.map(
    (item) => item.resultSessionId!,
  );
  expect(sessionStore.get(enterpriseChild!)?.requiresEnterprise).toBe(true);
  expect(sessionStore.get(ordinaryChild!)?.requiresEnterprise).not.toBe(true);
});

test("an enterprise row with no enterprise account refuses the proposal clearly", async () => {
  const before = approvalsForSession(SENDER).length;
  await expect(propose([row({ requiresEnterprise: true })])).rejects.toThrow(
    /No enabled enterprise account offers openai-codex\/gpt-5/,
  );
  expect(approvalsForSession(SENDER)).toHaveLength(before);
});

test("false cannot relax an enterprise source on either path", async () => {
  patchCredentialProfile("default", { enterprise: true });
  const sender = `enterprise-false-source-${(counter += 1)}`;
  sessionStore.upsert({
    id: sender,
    harness: "pi",
    agentType: "developer",
    provider: "openai-codex",
    model: "gpt-5",
    thinkingLevel: "high",
    requiresEnterprise: true,
  });
  const body = await buildSpawnProposal({
    senderSessionId: sender,
    rows: [row({ requiresEnterprise: false })],
  });
  expect(body.requiresEnterprise).toBe(true);
  expect(body.items[0]?.requiresEnterprise).toBe(true);

  patchCredentialProfile("default", { enterprise: false });
  approveRuntimes();
  const [result] = await spawnApprovedPeers({
    senderSessionId: sender,
    rows: [{ ...row(), profileId: "pr_terra", requiresEnterprise: false }],
  });
  expect(result?.error).toMatch(/requires an enterprise account/i);
  expect(recorded.pi).toHaveLength(0);
});

test("a sealed enterprise row survives delayed approval and refuses a personal edit", async () => {
  patchCredentialProfile("default", { enterprise: true });
  const { card } = await propose([row({ requiresEnterprise: true })]);
  const rowId = bodyOf(card).items[0]!.rowId;
  const personal = createCredentialProfile({
    name: "Personal codex",
    provider: "openai-codex",
  });
  try {
    await expect(
      resolveApproval(card.id, "approved", {
        kind: "sessionSpawn",
        // A forged browser field cannot lift the sealed requirement either.
        items: [
          {
            rowId,
            credentialProfileId: personal.id,
            requiresEnterprise: false,
          } as never,
        ],
      }),
    ).rejects.toThrow(/not marked as enterprise/);
    expect(
      approvalsForSession(SENDER).find(({ id }) => id === card.id)?.status,
    ).toBe("pending");

    const { card: done } = await resolveApproval(card.id, "approved", {
      kind: "sessionSpawn",
      items: [{ rowId, thinkingLevel: "low" }],
    });
    expect(done.status).toBe("executed");
    expect(bodyOf(done).items[0]?.requiresEnterprise).toBe(true);
    expect(recorded.pi[0]).toMatchObject({
      credentialProfileId: "default",
      thinkingLevel: "low",
      requiresEnterprise: true,
    });
  } finally {
    setCredentialProfileEnabled(personal.id, false);
  }
});

test("an approved enterprise row refuses an account demoted before creation", async () => {
  patchCredentialProfile("default", { enterprise: true });
  const { card } = await propose([row({ requiresEnterprise: true })]);
  duringPiLookup = () =>
    patchCredentialProfile("default", { enterprise: false });

  const { card: done } = await resolveApproval(card.id, "approved");

  expect(done.status).toBe("failed");
  expect(bodyOf(done).items[0]?.error).toMatch(
    /requires an enterprise account/,
  );
  expect(recorded.pi).toHaveLength(0);
});

test("an ordinary sender's Automatic enterprise row routes within enterprise scope beside an ordinary row", async () => {
  const target = createCredentialProfile({
    name: "Enterprise codex",
    provider: "openai-codex",
  });
  patchCredentialProfile(target.id, { enterprise: true });
  approveRuntimes([
    {
      id: "pr_auto",
      provider: "openai-codex",
      modelId: "gpt-5",
      thinkingLevel: "low",
      enabled: true,
    },
  ]);
  const picker = vi.spyOn(accountRouter, "pickAccount");
  try {
    const text = await spawnDirect([
      row({
        title: "Enterprise",
        profileId: "pr_auto",
        requiresEnterprise: true,
      }),
      row({ title: "Ordinary", profileId: "pr_auto" }),
    ]);

    expect(text).toContain("Started 2 sessions.");
    expect(
      picker.mock.calls.map(([request]) => request.requiresEnterprise),
    ).toEqual([true, true, false, false]);
    expect(recorded.pi[0]).toMatchObject({
      credentialProfileId: target.id,
      requiresEnterprise: true,
    });
    expect(recorded.pi[1]?.requiresEnterprise).toBe(false);
  } finally {
    setCredentialProfileEnabled(target.id, false);
  }
});

test("an enterprise row refuses a personal pin without blocking its ordinary neighbour", async () => {
  approveRuntimes();

  const text = await spawnDirect([
    row({
      title: "Enterprise",
      profileId: "pr_terra",
      requiresEnterprise: true,
    }),
    row({ title: "Ordinary", profileId: "pr_terra" }),
  ]);

  expect(text).toMatch(
    /"Enterprise" NOT started on profile pr_terra: This session requires an enterprise account/,
  );
  expect(text).toContain("Started 1 session.");
  expect(recorded.pi).toHaveLength(1);
  expect(recorded.pi[0]).toMatchObject({
    title: "Ordinary",
    requiresEnterprise: false,
  });
});

test("an enterprise row runs on an enterprise pin and persists the requirement", async () => {
  approveRuntimes();
  patchCredentialProfile(accountFor("openai-codex"), { enterprise: true });

  const [result] = await spawnApprovedPeers({
    senderSessionId: SENDER,
    rows: [{ ...row(), profileId: "pr_terra", requiresEnterprise: true }],
  });

  expect(result?.error).toBeUndefined();
  expect(recorded.pi[0]).toMatchObject({
    credentialProfileId: accountFor("openai-codex"),
    requiresEnterprise: true,
  });
  expect(sessionStore.get(result!.sessionId!)?.requiresEnterprise).toBe(true);
});

test("an enterprise Automatic row with no enterprise account is refused clearly", async () => {
  approveRuntimes([
    {
      id: "pr_auto",
      provider: "openai-codex",
      modelId: "gpt-5",
      thinkingLevel: "low",
      enabled: true,
    },
  ]);

  const text = await spawnDirect([
    row({ profileId: "pr_auto", requiresEnterprise: true }),
  ]);

  expect(text).toContain("No session was started.");
  expect(text).toContain(
    "no enabled enterprise account is available for this peer runtime",
  );
  expect(recorded.pi).toHaveLength(0);
});

test.each([99_999, 1.5, "x", 1_200_000])(
  "invalid row window %s creates neither session nor card",
  async (compactionWindow) => {
    approveRuntimes();
    const count = approvalsForSession(SENDER).length;
    await expect(
      propose([
        row({ provider: "claude-sdk", modelId: "opus", compactionWindow }),
      ]),
    ).rejects.toThrow(/compaction window|compactionWindow/);
    expect(approvalsForSession(SENDER)).toHaveLength(count);
    expect(recorded.delivered).toHaveLength(0);
    expect(recorded.claude).toHaveLength(0);
  },
);

test("a smaller model re-pick clamps the sealed row with the shared decision and persists its approval note", async () => {
  const { card } = await propose([
    row({ provider: "claude-sdk", modelId: "opus", compactionWindow: 300_000 }),
  ]);
  const edits = {
    kind: "sessionSpawn" as const,
    items: [
      {
        rowId: bodyOf(card).items[0]!.rowId,
        provider: "claude-sdk",
        modelId: "sonnet",
        credentialProfileId: accountFor("claude"),
      },
    ],
  };
  const prepared = (await prepareSpawnApproval(
    card,
    edits,
  )) as SessionSpawnApprovalBody;
  const { estimateSpawnCompactionWindow } = await import("@assistant/shared");
  expect(prepared.items[0]?.compactionWindow).toMatchObject(
    estimateSpawnCompactionWindow(
      { provider: "claude-sdk", contextWindow: 200_000 },
      { tokens: 300_000, source: "row", rowAbove: "clamp" },
    ),
  );
  const { card: done, outcomePrompt } = await resolveApproval(
    card.id,
    "approved",
    edits,
  );
  const item = bodyOf(done).items[0]!;
  expect(item.compactionWindow?.tokens).toBe(200_000);
  expect(sessionStore.get(item.resultSessionId!)?.compactionWindow).toBe(
    200_000,
  );
  expect(
    sessionStore.get(item.resultSessionId!)?.compactionWindowNote,
  ).toContain("On approval:");
  expect(outcomePrompt).toContain("On approval:");
});

function actualPiWindow(contextWindow: number, underlyingReserve: number) {
  vi.spyOn(hub, "getLiveById").mockImplementation(
    (sessionId: string) =>
      ({
        live: true,
        sessionId,
        compactionWindowStatus: () => ({
          contextWindow,
          underlyingReserve,
          live: { applied: "pending" },
        }),
        applyCompactionWindow: async () => ({}),
        broadcastState() {},
      }) as never,
  );
  setSessionSpawnDepsForTests({
    findPiModel: async (_profile, provider, id) =>
      ({ provider, id, contextWindow }) as never,
    deliver: async (input) => {
      recorded.delivered.push({
        ...input,
        stored: sessionStore.get(input.targetSessionId)?.compactionWindow,
        note: sessionStore.get(input.targetSessionId)?.compactionWindowNote,
      });
    },
  });
  vi.mocked(piModelApi.listModelsForProfile).mockResolvedValue([
    { ...piModels[0]!, contextWindow },
  ]);
}

test.each(["direct", "approved"] as const)(
  "%s pi requests reconcile before delivery and report actual values",
  async (path) => {
    await useAgents();
    writeAgent({
      persona: "assistant",
      model: "gpt-5",
      compactionWindow: 250_000,
    });
    approveRuntimes();
    actualPiWindow(272_000, 72_000);
    if (path === "direct") {
      const [result] = await spawnApprovedPeers({
        senderSessionId: SENDER,
        rows: [agentRow()],
      });
      expect(result?.compactionWindow).toMatchObject({
        tokens: 200_000,
        note: expect.stringMatching(/250,000.*200,000/),
      });
    } else {
      const { card } = await propose([agentRow()]);
      expect(bodyOf(card).items[0]?.compactionWindow?.tokens).toBe(250_000);
      const { card: done, outcomePrompt } = await resolveApproval(
        card.id,
        "approved",
      );
      expect(bodyOf(done).items[0]?.compactionWindow).toMatchObject({
        tokens: 200_000,
        note: expect.stringMatching(/250,000.*200,000/),
      });
      expect(outcomePrompt).toContain("200,000");
    }
    expect(recorded.delivered).toHaveLength(1);
    expect(recorded.delivered[0]).toMatchObject({
      stored: 200_000,
      note: expect.stringMatching(/250,000.*200,000/),
    });
  },
);

test.each(
  (["direct", "approved"] as const).flatMap((path) => [
    {
      path,
      source: "row" as const,
      request: 220_000,
      context: 272_000,
      reserve: 72_000,
      actual: 200_000,
    },
    {
      path,
      source: "definition" as const,
      request: 150_000,
      context: 272_000,
      reserve: 190_000,
      actual: 82_000,
    },
    {
      path,
      source: "definition" as const,
      request: 260_000,
      context: 272_000,
      reserve: 10_000,
      actual: 255_616,
    },
    {
      path,
      source: "definition" as const,
      request: 12_000,
      context: 16_000,
      reserve: 16_384,
      actual: null,
    },
  ]),
)(
  "$path $source window $request becomes $actual before delivery",
  async ({ path, source, request, context, reserve, actual }) => {
    await useAgents();
    writeAgent({
      persona: "assistant",
      model: "gpt-5",
      compactionWindow: request,
    });
    approveRuntimes();
    actualPiWindow(context, reserve);
    const input =
      source === "row" ? { ...row(), compactionWindow: request } : agentRow();
    if (path === "direct") {
      const rows =
        source === "row"
          ? [{ ...row(), profileId: "pr_terra", compactionWindow: request }]
          : [agentRow()];
      const [result] = await spawnApprovedPeers({
        senderSessionId: SENDER,
        rows,
      });
      expect(result?.error).toBeUndefined();
      expect(result?.compactionWindow?.tokens).toBe(actual);
    } else {
      const { card } = await propose([input]);
      const { card: done } = await resolveApproval(card.id, "approved");
      expect(bodyOf(done).items[0]?.error).toBeUndefined();
      expect(bodyOf(done).items[0]?.compactionWindow?.tokens).toBe(actual);
    }
    expect(recorded.delivered).toHaveLength(1);
    expect(recorded.delivered[0]?.stored).toBe(actual ?? undefined);
  },
);

test.each(["direct", "approved"] as const)(
  "%s estimate-none becomes an actual window with a truthful persisted note",
  async (path) => {
    await useAgents();
    writeAgent({
      persona: "assistant",
      model: "gpt-5",
      compactionWindow: 12_000,
    });
    actualPiWindow(16_000, 1_000);
    let id: string;
    if (path === "direct") {
      const [result] = await spawnApprovedPeers({
        senderSessionId: SENDER,
        rows: [agentRow()],
      });
      id = result!.sessionId!;
      expect(result?.compactionWindow?.tokens).toBe(12_000);
    } else {
      const { card } = await propose([agentRow()]);
      expect(bodyOf(card).items[0]?.compactionWindow?.tokens).toBeNull();
      const { card: done, outcomePrompt } = await resolveApproval(
        card.id,
        "approved",
      );
      id = bodyOf(done).items[0]!.resultSessionId!;
      expect(outcomePrompt).toContain("12,000");
    }
    expect(sessionStore.get(id)?.compactionWindow).toBe(12_000);
    expect(sessionStore.get(id)?.compactionWindowNote).toMatch(
      /12,000.*estimate.*found no range/,
    );
    expect(recorded.delivered[0]?.stored).toBe(12_000);
  },
);

test.each(["direct", "approved"] as const)(
  "%s row actual trigger below 100k fails closed with its created id",
  async (path) => {
    approveRuntimes();
    actualPiWindow(272_000, 190_000);
    if (path === "direct") {
      const [result] = await spawnApprovedPeers({
        senderSessionId: SENDER,
        rows: [{ ...row(), profileId: "pr_terra", compactionWindow: 150_000 }],
      });
      expect(result?.sessionId).toBeTruthy();
      expect(result?.error).toMatch(/opening prompt was not delivered/);
      expect(
        sessionStore.get(result!.sessionId!)?.compactionWindow,
      ).toBeUndefined();
    } else {
      const { card } = await propose([row({ compactionWindow: 150_000 })]);
      const { card: done } = await resolveApproval(card.id, "approved");
      expect(bodyOf(done).items[0]?.resultSessionId).toBeTruthy();
      expect(bodyOf(done).items[0]?.error).toMatch(
        /opening prompt was not delivered/,
      );
    }
    expect(recorded.delivered).toHaveLength(0);
  },
);

test.each(["direct", "approved"] as const)(
  "%s save failure prevents delivery",
  async (path) => {
    approveRuntimes();
    vi.spyOn(sessionStore, "setCompactionWindow").mockImplementation(() => {
      throw new Error("disk full");
    });
    if (path === "direct") {
      const [result] = await spawnApprovedPeers({
        senderSessionId: SENDER,
        rows: [{ ...row(), profileId: "pr_sonnet", compactionWindow: 150_000 }],
      });
      expect(result?.sessionId).toBeTruthy();
      expect(result?.error).toContain("disk full");
    } else {
      const { card } = await propose([
        row({
          provider: "claude-sdk",
          modelId: "sonnet",
          compactionWindow: 150_000,
        }),
      ]);
      const { card: done } = await resolveApproval(card.id, "approved");
      expect(bodyOf(done).items[0]?.resultSessionId).toBeTruthy();
      expect(bodyOf(done).items[0]?.error).toContain("disk full");
    }
    expect(recorded.delivered).toHaveLength(0);
  },
);

test("a held row stores its window before the opener; a failed save leaves no held or queued opener", async () => {
  approveRuntimes();
  sessionStore.setPeerTurnCap(SENDER, 1);
  const states = childStates();
  runningChildren(states, 1);
  silentDrains();
  const child = await spawnApprovedPeers({
    senderSessionId: SENDER,
    rows: [{ ...row(), profileId: "pr_sonnet", compactionWindow: 150_000 }],
  });
  expect(child[0]?.error).toBeUndefined();
  expect(recorded.delivered[0]?.hold).toBeDefined();
  expect(recorded.windowsAtDelivery).toEqual([150_000]);
  expect(sessionStore.get(child[0]!.sessionId!)?.compactionWindow).toBe(
    150_000,
  );
  vi.spyOn(sessionStore, "setCompactionWindow").mockImplementation(() => {
    throw new Error("disk full");
  });
  const [failed] = await spawnApprovedPeers({
    senderSessionId: SENDER,
    rows: [{ ...row(), profileId: "pr_sonnet", compactionWindow: 150_000 }],
  });
  expect(failed?.sessionId).toBeTruthy();
  expect(failed?.error).toContain("disk full");
  expect(
    peerPromptStore
      .heldFrom(SENDER)
      .some((p) => p.recipientSessionId === failed!.sessionId),
  ).toBe(false);
  await startHeldDirectPeers(SENDER);
  const { closeDb } = await import("./db/index.ts");
  closeDb();
  await startHeldDirectPeers(SENDER);
  expect(
    peerPromptStore.listUndeliveredForRecipient(failed!.sessionId!),
  ).toEqual([]);
  expect(
    recorded.delivered.some((p) => p.targetSessionId === failed!.sessionId),
  ).toBe(false);
  peerPromptModule.setHubForTests(undefined);
});

test("row wins over definition; approval seals the default even when the file changes", async () => {
  await useAgents();
  writeAgent({
    persona: "assistant",
    model: "sonnet",
    compactionWindow: 120_000,
  });
  const [result] = await spawnApprovedPeers({
    senderSessionId: SENDER,
    rows: [agentRow({ compactionWindow: 180_000 })],
  });
  expect(result?.compactionWindow?.tokens).toBe(180_000);
  const { card } = await propose([agentRow()]);
  writeAgent({
    persona: "assistant",
    model: "sonnet",
    compactionWindow: 190_000,
  });
  const { card: done } = await resolveApproval(card.id, "approved");
  expect(
    sessionStore.get(bodyOf(done).items[0]!.resultSessionId!)?.compactionWindow,
  ).toBe(120_000);
});

test("an ordinary sender's enterprise agent row routes its definition within enterprise scope", async () => {
  await useAgents();
  writeAgent({ persona: "assistant", model: "gpt-5" });
  const target = createCredentialProfile({
    name: "Enterprise agent codex",
    provider: "openai-codex",
  });
  patchCredentialProfile(target.id, { enterprise: true });
  const picker = vi.spyOn(accountRouter, "pickAccount");
  try {
    const text = await spawnDirect([agentRow({ requiresEnterprise: true })]);

    expect(text).toContain("Started 1 session.");
    for (const [request] of picker.mock.calls)
      expect(request.requiresEnterprise).toBe(true);
    expect(recorded.pi[0]).toMatchObject({
      credentialProfileId: target.id,
      requiresEnterprise: true,
    });
  } finally {
    setCredentialProfileEnabled(target.id, false);
  }
});
