/**
 * `createSession`: each engine's creation sequence, in its own order.
 *   pnpm --filter @assistant/server test src/harnesses/create.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";

const tmp = mkdtempSync(join(tmpdir(), "harness-create-test-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");

const { createSession, SessionIdTakenError } = await import("./create.ts");
const { harnessRegistry } = await import("./registry.ts");
const { claudeSdkStore } = await import("../claudeSdk/claudeSdkStore.ts");
const { installClaudeStateBuilder } =
  await import("../test/claudeSdkSession.ts");
installClaudeStateBuilder(claudeSdkStore);
const { piStore } = await import("../piSdk/piStore.ts");
const { openPiEngine } = await import("../piSdk/piEngineHost.ts");
const { sessionStore } = await import("../db/sessionStore.ts");
const { createCredentialProfile, patchCredentialProfile } =
  await import("../credentialProfiles.ts");
const worktreeStore = await import("../db/worktreeStore.ts");
const { canonicalPiSessionPath } = await import("../sessionStorage.ts");
const skillResolver = await import("../skills/skillResolver.ts");

afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

/**
 * A library whose current skills are `alpha`, so a freeze is told from the
 * empty fallback.
 */
function libraryHasAlpha() {
  vi.spyOn(skillResolver, "resolveSkillNames").mockReturnValue(["alpha"]);
}

const evidence = { hasAttachments: false };
const ordinaryProfileId = createCredentialProfile({
  name: "Ordinary",
  provider: "claude",
}).id;
const enterpriseProfileId = createCredentialProfile({
  name: "Enterprise",
  provider: "claude",
}).id;
patchCredentialProfile(enterpriseProfileId, { enterprise: true });

/** A stand-in Claude store that records what it was asked and what was in place. */
function claudeStore(order: string[]) {
  return vi
    .spyOn(claudeSdkStore, "acquire")
    .mockImplementation(
      (
        id: string,
        opts?: { agentType?: string; requiresEnterprise?: boolean },
      ) => {
        sessionStore.claimScope({
          id,
          harness: "claude-sdk",
          agentType: "developer",
          ...(opts?.requiresEnterprise ? { requiresEnterprise: true } : {}),
        });
        order.push(
          `acquire:conditions=${sessionStore.getPromptConditions(id) !== undefined}` +
            `:skills=${sessionStore.getSkills(id) ?? "none"}`,
        );
        return {
          sessionId: id,
          setTitle: (title: string) => order.push(`title:${title}`),
        } as never;
      },
    );
}

test("a Claude session is linked and frozen before it exists, then titled", async () => {
  const order: string[] = [];
  vi.spyOn(worktreeStore, "linkSessionToWorktree").mockImplementation(() => {
    order.push("link");
  });
  const acquire = claudeStore(order);
  libraryHasAlpha();

  await createSession({
    harness: "claude-sdk",
    id: "claude-new",
    agentType: "developer",
    modelId: "opus",
    thinkingLevel: "high",
    mode: "plan",
    worktree: { id: "wt-1", path: "/work/tree" },
    credentialProfileId: enterpriseProfileId,
    requiresEnterprise: true,
    promptEvidence: evidence,
    additionalSystemPrompt: "Be brief.",
    title: "Fix the build",
    peerTurnCap: 10,
  });

  assert.equal(order[0], "link");
  // Its current skills are frozen before it exists.
  assert.equal(order[1], 'acquire:conditions=true:skills=["alpha"]');
  assert.equal(order[2], "title:Fix the build");
  assert.equal(sessionStore.get("claude-new")?.requiresEnterprise, true);
  assert.equal(sessionStore.get("claude-new")?.peerTurnCap, 10);
  assert.deepEqual(acquire.mock.calls[0]?.[1], {
    agentType: "developer",
    credentialProfileId: enterpriseProfileId,
    requiresEnterprise: true,
    modelId: "opus",
    thinkingLevel: "high",
    cwd: "/work/tree",
    additionalSystemPrompt: "Be brief.",
    mode: "plan",
  });
});

test("reopening Claude never reapplies a creation cap after override or reset", async () => {
  claudeStore([]);
  const exists = vi.spyOn(claudeSdkStore, "exists").mockReturnValue(false);
  const spec = {
    harness: "claude-sdk" as const,
    id: "cap-reopen",
    agentType: "assistant" as const,
    credentialProfileId: ordinaryProfileId,
    peerTurnCap: 10,
  };
  await createSession(spec);
  assert.equal(sessionStore.get(spec.id)?.peerTurnCap, 10);
  exists.mockReturnValue(true);
  sessionStore.setPeerTurnCap(spec.id, 12);
  await createSession(spec);
  assert.equal(sessionStore.get(spec.id)?.peerTurnCap, 12);
  sessionStore.setPeerTurnCap(spec.id, null);
  await createSession(spec);
  assert.equal(sessionStore.get(spec.id)?.peerTurnCap, undefined);
});

test("enterprise sessions refuse missing or ordinary accounts before creating either harness", async () => {
  const acquireClaude = vi.spyOn(claudeSdkStore, "acquire");
  const acquirePi = vi.spyOn(piStore, "acquireNew");
  const link = vi.spyOn(worktreeStore, "linkSessionToWorktree");

  for (const credentialProfileId of ["missing-profile", ordinaryProfileId]) {
    await assert.rejects(
      createSession({
        harness: "pi",
        agentType: "assistant",
        credentialProfileId,
        requiresEnterprise: true,
      }),
      /requires an enterprise account/i,
    );
  }

  assert.equal(acquireClaude.mock.calls.length, 0);
  assert.equal(acquirePi.mock.calls.length, 0);
  assert.equal(link.mock.calls.length, 0);
});

test("a Claude account changed after lookup is revalidated before creation", async () => {
  const acquire = vi.spyOn(claudeSdkStore, "acquire");
  const pending = createSession({
    harness: "claude-sdk",
    id: "enterprise-race",
    agentType: "assistant",
    credentialProfileId: enterpriseProfileId,
    requiresEnterprise: true,
  });
  patchCredentialProfile(enterpriseProfileId, { enterprise: false });
  try {
    await assert.rejects(pending, /requires an enterprise account/i);
    assert.equal(acquire.mock.calls.length, 0);
  } finally {
    patchCredentialProfile(enterpriseProfileId, { enterprise: true });
  }
});

test("pi revalidates enterprise metadata after async creation and disposes a refused session", async () => {
  const disposed = vi.fn();
  const storeWithOpen = piStore as unknown as {
    openEngine: (
      spec: import("../piSdk/piEngineHost.ts").PiEngineOpenSpec,
    ) => Promise<import("../piSdk/piEngineHost.ts").PiEngineOpened>;
  };
  vi.spyOn(storeWithOpen, "openEngine").mockImplementation((spec) =>
    openPiEngine(spec, {} as never, async () => {
      await Promise.resolve();
      return {
        session: {
          sessionId: "pi-enterprise-race",
          subscribe: () => () => {},
          dispose: disposed,
        } as never,
        notices: [],
      };
    }),
  );
  const pending = piStore.acquireNew("assistant", undefined, undefined, {
    credentialProfileId: enterpriseProfileId,
    requiresEnterprise: true,
  });
  patchCredentialProfile(enterpriseProfileId, { enterprise: false });
  try {
    await assert.rejects(pending, /requires an enterprise account/i);
    assert.equal(disposed.mock.calls.length, 1);
    assert.equal(sessionStore.get("pi-enterprise-race"), undefined);
  } finally {
    patchCredentialProfile(enterpriseProfileId, { enterprise: true });
  }
});

test("a named Claude id is checked against the disk too; a minted one is not", async () => {
  const otherHolder = vi.spyOn(harnessRegistry, "otherHolder");
  claudeStore([]);
  const named = await createSession({
    harness: "claude-sdk",
    id: "claude-named",
    agentType: "assistant",
    credentialProfileId: "profile-1",
  });
  const minted = await createSession({
    harness: "claude-sdk",
    agentType: "assistant",
    credentialProfileId: "profile-1",
  });
  assert.equal(named.sessionId, "claude-named");
  assert.notEqual(minted.sessionId, "claude-named");
  assert.deepEqual(otherHolder.mock.calls, [
    ["claude-named", "claude-sdk", { onDisk: true }],
    [minted.sessionId, "claude-sdk", { onDisk: false }],
  ]);
});

test("a Claude id another engine holds is refused before anything is written", async () => {
  const acquire = vi.spyOn(claudeSdkStore, "acquire");
  const link = vi.spyOn(worktreeStore, "linkSessionToWorktree");
  sessionStore.upsert({ id: "pi-row", harness: "pi", agentType: "assistant" });
  await assert.rejects(
    createSession({
      harness: "claude-sdk",
      id: "pi-row",
      agentType: "assistant",
      worktree: { id: "wt-1", path: "/work/tree" },
      credentialProfileId: "profile-1",
    }),
    SessionIdTakenError,
  );

  const file = canonicalPiSessionPath("pi-on-disk");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  await assert.rejects(
    createSession({
      harness: "claude-sdk",
      id: "pi-on-disk",
      agentType: "assistant",
      credentialProfileId: "profile-1",
      promptEvidence: evidence,
    }),
    SessionIdTakenError,
  );
  assert.equal(acquire.mock.calls.length, 0);
  assert.equal(link.mock.calls.length, 0);
  assert.equal(sessionStore.getPromptConditions("pi-on-disk"), undefined);
});

test("a pi session is created first, then recorded, frozen, linked and titled", async () => {
  const order: string[] = [];
  const acquireNew = vi
    .spyOn(piStore, "acquireNew")
    .mockImplementation(async (kind, _model, _thinkingLevel, opts) => {
      sessionStore.claimScope({
        id: "pi-new",
        harness: "pi",
        agentType: kind,
        ...(opts?.requiresEnterprise ? { requiresEnterprise: true } : {}),
      });
      order.push("create");
      return {
        sessionId: "pi-new",
        sessionMode: "plan",
        rename: (title: string) => order.push(`title:${title}`),
      } as never;
    });
  vi.spyOn(worktreeStore, "linkSessionToWorktree").mockImplementation(() => {
    order.push(`link:skills=${sessionStore.getSkills("pi-new") ?? "none"}`);
  });
  libraryHasAlpha();

  await createSession({
    harness: "pi",
    peerTurnCap: 10,
    agentType: "developer",
    thinkingLevel: "low",
    mode: "plan",
    worktree: { id: "wt-1", path: "/work/tree" },
    credentialProfileId: enterpriseProfileId,
    requiresEnterprise: true,
    promptEvidence: evidence,
    purpose: "draft",
    title: "Plan the release",
  });

  assert.equal(order[0], "create");
  assert.equal(order[1], 'link:skills=["alpha"]', "frozen before the link");
  assert.equal(order[2], "title:Plan the release");
  assert.deepEqual(acquireNew.mock.calls[0], [
    "developer",
    undefined,
    "low",
    {
      cwd: "/work/tree",
      credentialProfileId: enterpriseProfileId,
      requiresEnterprise: true,
      promptEvidence: evidence,
      mode: "plan",
    },
  ]);
  const row = sessionStore.get("pi-new");
  assert.equal(row?.peerTurnCap, 10);
  assert.equal(row?.harness, "pi");
  assert.equal(row?.purpose, "draft");
  assert.equal(row?.mode, "plan");
  assert.equal(row?.credentialProfileId, enterpriseProfileId);
  assert.equal(row?.requiresEnterprise, true);
});

test("a session in a bare directory runs there and is linked to no worktree", async () => {
  const acquireNew = vi
    .spyOn(piStore, "acquireNew")
    .mockResolvedValue({ sessionId: "pi-bare" } as never);
  const link = vi.spyOn(worktreeStore, "linkSessionToWorktree");
  await createSession({
    harness: "pi",
    agentType: "workshop",
    cwd: "/main/checkout",
    credentialProfileId: "profile-2",
  });
  assert.equal(
    (acquireNew.mock.calls[0]?.[3] as { cwd?: string } | undefined)?.cwd,
    "/main/checkout",
  );
  assert.equal(link.mock.calls.length, 0);
});

test("a worktree named without its path, not live yet, is linked and runs in the app CWD", async () => {
  const links: string[] = [];
  vi.spyOn(worktreeStore, "linkSessionToWorktree").mockImplementation(
    (sessionId, worktreeId) => void links.push(`${sessionId}->${worktreeId}`),
  );
  const acquire = claudeStore([]);
  const acquireNew = vi
    .spyOn(piStore, "acquireNew")
    .mockResolvedValue({ sessionId: "pi-pending", rename() {} } as never);
  await createSession({
    harness: "claude-sdk",
    agentType: "developer",
    id: "claude-pending",
    worktree: { id: "wt-pending" },
    credentialProfileId: "profile-1",
  });
  await createSession({
    harness: "pi",
    agentType: "developer",
    worktree: { id: "wt-pending" },
    credentialProfileId: "profile-2",
  });
  assert.deepEqual(links, [
    "claude-pending->wt-pending",
    "pi-pending->wt-pending",
  ]);
  assert.ok(!("cwd" in (acquire.mock.calls[0]?.[1] ?? {})));
  assert.ok(!("cwd" in ((acquireNew.mock.calls[0]?.[3] as object) ?? {})));
});

test("a worktree named without its path runs in its live checkout on both engines", async () => {
  const path = join(tmp, "live-checkout");
  mkdirSync(path);
  worktreeStore.insertWorktree({
    id: "wt-live",
    projectId: "project",
    mainRepoRoot: tmp,
    path,
    branch: "live",
    baseBranch: "main",
    baseCommit: "base",
    status: "active",
    mergeStateJson: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    removedAt: null,
  });
  const acquire = claudeStore([]);
  const acquireNew = vi
    .spyOn(piStore, "acquireNew")
    .mockResolvedValue({ sessionId: "pi-live", rename() {} } as never);
  await createSession({
    harness: "claude-sdk",
    agentType: "developer",
    id: "claude-live",
    worktree: { id: "wt-live" },
    credentialProfileId: "profile-1",
  });
  await createSession({
    harness: "pi",
    agentType: "developer",
    worktree: { id: "wt-live" },
    credentialProfileId: "profile-2",
  });
  assert.equal(
    (acquire.mock.calls[0]?.[1] as { cwd?: string } | undefined)?.cwd,
    path,
  );
  assert.equal(
    (acquireNew.mock.calls[0]?.[3] as { cwd?: string } | undefined)?.cwd,
    path,
  );
});

test("an agent is never grafted onto a Claude session that already exists", async () => {
  const { SessionAgentConflictError } = await import("./create.ts");
  const agent = {
    name: "researcher",
    blob: "b".repeat(40),
    persona: "assistant" as const,
    provider: "claude-sdk",
    model: "opus",
    effort: "high" as const,
    runtimeSource: "definition" as const,
    denyTools: [],
    skills: [],
    body: "Research carefully.",
  };
  const acquire = vi
    .spyOn(claudeSdkStore, "acquire")
    .mockImplementation(
      (id: string) => ({ sessionId: id, setTitle() {} }) as never,
    );
  vi.spyOn(claudeSdkStore, "exists").mockReturnValue(true);
  const start = (id: string, name = "researcher") =>
    createSession({
      harness: "claude-sdk",
      id,
      agentType: "assistant",
      credentialProfileId: "profile-1",
      agent: { ...agent, name },
    });

  // A plain session under the id: it would keep its own runtime.
  await assert.rejects(start("existing-plain"), SessionAgentConflictError);
  assert.equal(sessionStore.getAgent("existing-plain"), undefined);

  // A session created as another agent.
  sessionStore.freezeAgent(
    "existing-other",
    JSON.stringify({ ...agent, name: "drafter" }),
  );
  await assert.rejects(start("existing-other"), SessionAgentConflictError);
  assert.equal(
    JSON.parse(sessionStore.getAgent("existing-other")!).name,
    "drafter",
  );
  assert.equal(acquire.mock.calls.length, 0);

  // Not even as the same agent: the session runs what it was created with,
  // not what this creation names (another account, say).
  sessionStore.freezeAgent("existing-same", JSON.stringify(agent));
  await assert.rejects(
    start("existing-same"),
    /already exists, and an agent only ever starts a new session/,
  );
  assert.equal(acquire.mock.calls.length, 0);
});

test("a second agent creation under a live Claude id is refused, not merged into it", async () => {
  const { SessionAgentConflictError } = await import("./create.ts");
  const agent = {
    name: "researcher",
    blob: "d".repeat(40),
    persona: "assistant" as const,
    provider: "claude-sdk",
    model: "opus",
    effort: "high" as const,
    runtimeSource: "definition" as const,
    denyTools: [],
    skills: [],
    body: "Research carefully.",
  };
  const start = (credentialProfileId: string) =>
    createSession({
      harness: "claude-sdk",
      id: "live-agent",
      agentType: "assistant",
      credentialProfileId,
      agent,
    });

  // The real store: the first creation makes the session.
  const first = await start("account-a");
  assert.equal(claudeSdkStore.get("live-agent"), first);
  // The same definition on another account would get that session back.
  await assert.rejects(start("account-b"), SessionAgentConflictError);
});

test("an agent row left by a creation that never finished binds its id", async () => {
  const { SessionAgentConflictError } = await import("./create.ts");
  const agent = {
    name: "reviewer",
    blob: "c".repeat(40),
    persona: "assistant" as const,
    provider: "claude-sdk",
    model: "opus",
    effort: "high" as const,
    runtimeSource: "definition" as const,
    denyTools: ["worktree_push"],
    skills: [],
    body: "Review only.",
  };
  const acquire = vi
    .spyOn(claudeSdkStore, "acquire")
    .mockImplementation(
      (id: string) => ({ sessionId: id, setTitle() {} }) as never,
    );
  // No Claude session exists: only the row the failed creation wrote first.
  vi.spyOn(claudeSdkStore, "exists").mockReturnValue(false);
  const start = (id: string, spec: Partial<typeof agent> | undefined) =>
    createSession({
      harness: "claude-sdk",
      id,
      agentType: "assistant",
      credentialProfileId: "profile-1",
      ...(spec ? { agent: { ...agent, ...spec } } : {}),
    });
  for (const id of ["abandoned-other", "abandoned-plain", "abandoned-edited"])
    sessionStore.freezeAgent(id, JSON.stringify(agent));

  await assert.rejects(
    start("abandoned-other", { name: "drafter", model: "sonnet" }),
    SessionAgentConflictError,
  );
  await assert.rejects(
    start("abandoned-plain", undefined),
    SessionAgentConflictError,
  );
  // Same name, but the definition changed since: the row would not describe it.
  await assert.rejects(
    start("abandoned-edited", { denyTools: [] }),
    /Session abandoned-edited is already bound to the "reviewer" agent as it was defined then \(AGENT\.md ccccccc\), not to the "reviewer" agent as it is defined now; start a new session to run it\./,
  );
  assert.equal(acquire.mock.calls.length, 0);

  // The same creation retried finishes it.
  sessionStore.freezeAgent("abandoned-same", JSON.stringify(agent));
  await start("abandoned-same", {});
  assert.equal(acquire.mock.calls.length, 1);
});

// --- Scheduled creation (Task-1501 §2a): the claim, the complete row and the
// `scheduled_by` link commit together, before the session is registered.

const { incoming } = await import("../db/links.ts");

type StoreInternalsForScheduled = {
  openEngine: (
    spec: import("../piSdk/piEngineHost.ts").PiEngineOpenSpec,
  ) => Promise<import("../piSdk/piEngineHost.ts").PiEngineOpened>;
};

/** Every model the canned engine is asked for, as a bare handle. */
const cannedModels = {
  models: {
    findForProfile: async (_profile: string, provider: string, id: string) => ({
      provider,
      id,
      name: id,
    }),
    availableForProfile: async () => [],
  },
};

/** pi creation on a canned engine that never reaches a provider. */
function cannedPiEngine(sessionId: string, disposed: () => void) {
  vi.spyOn(
    piStore as unknown as StoreInternalsForScheduled,
    "openEngine",
  ).mockImplementation((spec) =>
    openPiEngine(spec, cannedModels as never, async () => ({
      session: {
        sessionId,
        subscribe: () => () => {},
        setSessionName: () => {},
        dispose: disposed,
      } as never,
      notices: [],
    })),
  );
}

function scheduledLinks(scheduleId: string) {
  return incoming({ type: "schedule", id: scheduleId }, "scheduled_by").map(
    (link) => ({ from: link.fromId, metadata: link.metadata }),
  );
}

let scheduledSeq = 0;
function scheduledIds() {
  scheduledSeq += 1;
  return {
    scheduleId: `sch-created-${scheduledSeq}`,
    occurrenceId: `occ-created-${scheduledSeq}`,
  };
}

test("a scheduled Claude creation commits its complete row and link before it registers, titled from the first sync", async () => {
  const link = scheduledIds();
  const id = `claude-scheduled-${scheduledSeq}`;
  const seenAtAdmit: unknown[] = [];
  const upsert = vi.spyOn(sessionStore, "upsert");
  const live = await createSession({
    harness: "claude-sdk",
    id,
    agentType: "assistant",
    modelId: "sonnet",
    thinkingLevel: "low",
    credentialProfileId: enterpriseProfileId,
    requiresEnterprise: true,
    peerTurnCap: 4,
    title: "Roadmap update — Mon 30 Nov",
    promptEvidence: { projectId: "pandeck" },
    scheduled: {
      admit: () =>
        seenAtAdmit.push(
          sessionStore.get(id),
          claudeSdkStore.get(id),
          scheduledLinks(link.scheduleId).length,
        ),
      link,
    },
  });
  assert.equal(live.sessionId, id);
  // Nothing of the session existed when the claim was admitted.
  assert.deepEqual(seenAtAdmit, [undefined, undefined, 0]);
  const row = sessionStore.get(id);
  assert.equal(row?.scope, "user");
  assert.equal(row?.harness, "claude-sdk");
  assert.equal(row?.agentType, "assistant");
  assert.equal(row?.title, "Roadmap update — Mon 30 Nov");
  assert.equal(row?.provider, "claude");
  assert.equal(row?.model, "sonnet");
  assert.equal(row?.thinkingLevel, "low");
  assert.equal(row?.credentialProfileId, enterpriseProfileId);
  assert.equal(row?.requiresEnterprise, true);
  assert.equal(row?.peerTurnCap, 4);
  assert.deepEqual(scheduledLinks(link.scheduleId), [
    { from: id, metadata: { occurrenceId: link.occurrenceId } },
  ]);
  // The first registry sync (the store's, with its message count) already
  // carries the scheduled title, before the creation's own `setTitle`.
  const firstSync = upsert.mock.calls.find(
    ([input]) => input.id === id && input.messageCount !== undefined,
  )?.[0];
  assert.equal(firstSync?.title, "Roadmap update — Mon 30 Nov");
  // A top-level user session: no worktree edge.
  assert.equal(worktreeStore.worktreeIdForSession(id), undefined);
});

test("a lost Claude claim registers nothing and writes no row or link", async () => {
  const link = scheduledIds();
  const id = `claude-lost-${scheduledSeq}`;
  await assert.rejects(
    createSession({
      harness: "claude-sdk",
      id,
      agentType: "assistant",
      modelId: "sonnet",
      thinkingLevel: "low",
      credentialProfileId: ordinaryProfileId,
      title: "Lost",
      scheduled: {
        admit: () => {
          throw new Error("claim lost");
        },
        link,
      },
    }),
    /claim lost/,
  );
  assert.equal(claudeSdkStore.get(id), undefined);
  assert.equal(sessionStore.get(id), undefined);
  assert.deepEqual(scheduledLinks(link.scheduleId), []);
});

test("a Claude row and link write that throws rolls both back and registers nothing", async () => {
  const link = scheduledIds();
  const id = `claude-rollback-${scheduledSeq}`;
  await assert.rejects(
    createSession({
      harness: "claude-sdk",
      id,
      agentType: "assistant",
      modelId: "sonnet",
      thinkingLevel: "low",
      credentialProfileId: ordinaryProfileId,
      title: "Rolled back",
      // An occurrence id the link metadata cannot serialize: the link write
      // throws after the row write, inside the same transaction.
      scheduled: {
        admit: () => {},
        link: { ...link, occurrenceId: 1n as never },
      },
    }),
  );
  assert.equal(claudeSdkStore.get(id), undefined);
  assert.equal(sessionStore.get(id), undefined);
  assert.deepEqual(scheduledLinks(link.scheduleId), []);
});

test("a scheduled Claude creation refuses an id that already has a row", async () => {
  const link = scheduledIds();
  const id = `claude-existing-${scheduledSeq}`;
  sessionStore.upsert({ id, harness: "claude-sdk", agentType: "assistant" });
  let admitted = false;
  await assert.rejects(
    createSession({
      harness: "claude-sdk",
      id,
      agentType: "assistant",
      modelId: "sonnet",
      thinkingLevel: "low",
      credentialProfileId: ordinaryProfileId,
      title: "Existing",
      scheduled: { admit: () => (admitted = true), link },
    }),
  );
  assert.equal(admitted, false, "never admitted onto an existing row");
  assert.deepEqual(scheduledLinks(link.scheduleId), []);
});

test("a scheduled pi creation commits its complete row and link before it registers", async () => {
  piStore.setHost({
    sessionRowsChanged: () => {},
    noteRunStarted: () => {},
    checkPendingReload: () => {},
    isReloadQueued: () => false,
    buildSessionState: () => ({}) as never,
  } as never);
  const link = scheduledIds();
  const id = `pi-scheduled-${scheduledSeq}`;
  const disposed = vi.fn();
  cannedPiEngine(id, disposed);
  const seenAtAdmit: unknown[] = [];
  const live = await createSession({
    harness: "pi",
    agentType: "assistant",
    model: { provider: "openai-compatible", id: "chosen" } as never,
    thinkingLevel: "off",
    credentialProfileId: ordinaryProfileId,
    peerTurnCap: 3,
    title: "Standup — Tue 1 Dec",
    scheduled: {
      admit: () =>
        seenAtAdmit.push(sessionStore.get(id), piStore.getLiveById(id)),
      link,
    },
  });
  assert.equal(live.sessionId, id);
  assert.deepEqual(seenAtAdmit, [undefined, undefined]);
  assert.ok(piStore.getLiveById(id));
  const row = sessionStore.get(id);
  assert.equal(row?.scope, "user");
  assert.equal(row?.harness, "pi");
  assert.equal(row?.title, "Standup — Tue 1 Dec");
  assert.equal(row?.provider, "openai-compatible");
  assert.equal(row?.model, "chosen");
  assert.equal(row?.thinkingLevel, "off");
  assert.equal(row?.credentialProfileId, ordinaryProfileId);
  assert.equal(row?.peerTurnCap, 3);
  assert.deepEqual(scheduledLinks(link.scheduleId), [
    { from: id, metadata: { occurrenceId: link.occurrenceId } },
  ]);
  assert.equal(disposed.mock.calls.length, 0);
});

test("a lost pi claim or a failed pi row and link write discards the engine and registers nothing", async () => {
  for (const scheduled of [
    {
      admit: () => {
        throw new Error("claim lost");
      },
    },
    { admit: () => {}, bad: true },
  ]) {
    const link = scheduledIds();
    const id = `pi-refused-${scheduledSeq}`;
    const disposed = vi.fn();
    cannedPiEngine(id, disposed);
    await assert.rejects(
      createSession({
        harness: "pi",
        agentType: "assistant",
        model: { provider: "openai-compatible", id: "chosen" } as never,
        thinkingLevel: "off",
        credentialProfileId: ordinaryProfileId,
        title: "Refused",
        scheduled: {
          admit: scheduled.admit,
          link:
            "bad" in scheduled ? { ...link, occurrenceId: 1n as never } : link,
        },
      }),
    );
    assert.equal(disposed.mock.calls.length, 1, "the engine is discarded");
    assert.equal(piStore.getLiveById(id), undefined);
    assert.equal(sessionStore.get(id), undefined);
    assert.deepEqual(scheduledLinks(link.scheduleId), []);
    vi.restoreAllMocks();
  }
});

// --- The session state's Schedule back-link (Task-1501 M5): read from the
// durable `scheduled_by` link on every build, never stored on the row.

test("a scheduled session's state names the Schedule that started it, read from its link", async () => {
  const { buildSessionState } = await import("../sessionState.ts");
  const { removeLink } = await import("../db/links.ts");
  const facts = {
    harness: "claude-sdk",
    agentType: "assistant",
    kind: "assistant",
    thinkingLevel: "low",
  } as const;
  const link = scheduledIds();
  const id = `claude-backlinked-${scheduledSeq}`;
  await createSession({
    harness: "claude-sdk",
    id,
    agentType: "assistant",
    modelId: "sonnet",
    thinkingLevel: "low",
    credentialProfileId: ordinaryProfileId,
    title: "Backlinked",
    scheduled: { admit: () => {}, link },
  });
  assert.deepEqual(buildSessionState(id, facts).startedBySchedule, {
    scheduleId: link.scheduleId,
  });

  // An ordinary session names none, and carries no key at all.
  const ordinary = `claude-unscheduled-${scheduledSeq}`;
  await createSession({
    harness: "claude-sdk",
    id: ordinary,
    agentType: "assistant",
    modelId: "sonnet",
    thinkingLevel: "low",
    credentialProfileId: ordinaryProfileId,
    title: "Ordinary",
  });
  assert.equal(
    "startedBySchedule" in buildSessionState(ordinary, facts),
    false,
  );

  // The link is the only source: once it is gone, so is the back-link.
  removeLink({ type: "session", id }, "scheduled_by", {
    type: "schedule",
    id: link.scheduleId,
  });
  assert.equal("startedBySchedule" in buildSessionState(id, facts), false);
});
