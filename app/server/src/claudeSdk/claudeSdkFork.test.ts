/**
 * Forking a claude-sdk session: the anchor capture that makes it possible, and
 * the branch itself.
 *
 * The SDK can only cut a transcript at a native message uuid, so every assistant
 * turn must carry the uuid it ENDED on — one of our entries aggregates several
 * native messages (thinking, text, each tool_use), and cutting at anything but
 * the last one would drop part of the turn the user chose to keep. That uuid
 * rides the turn's `messageCompleted` into the app log as `providerMessageId`,
 * which is what the fork later resolves.
 *
 * Run through the server Vitest suite:
 *   pnpm --filter @assistant/server test src/claudeSdk/claudeSdkFork.test.ts
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, test, vi } from "vitest";
import { enableClaudeSdkForTests } from "../test/claudeSdkEnabled.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedLegacyDefaultAccounts } from "../test/legacyDefaultAccounts.ts";

const tmp = mkdtempSync(join(tmpdir(), "claude-sdk-fork-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");

/**
 * An isolated Claude profile, registered the way the app does. A session bound
 * to one keeps its transcripts under the profile's own config root, which is
 * what the fork/delete routing has to follow.
 */
const ISOLATED_PROFILE = "cp_isolated";
mkdirSync(join(tmp, "data", "credential-profiles"), { recursive: true });
writeFileSync(
  join(tmp, "data", "credential-profiles", "profiles.json"),
  JSON.stringify([
    {
      id: ISOLATED_PROFILE,
      name: "Isolated",
      provider: "claude",
      enterprise: true,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "cp_personal",
      name: "Personal",
      provider: "claude",
      enterprise: false,
      createdAt: 1,
      updatedAt: 1,
    },
  ]),
);
// An install that still has its protected defaults: unbound sessions run as
// Default Claude.
await seedLegacyDefaultAccounts();

/** Worktree edges are a DB concern; drive them directly instead. */
const worktreeCwds = new Map<string, string>();
vi.mock("../worktrees/sessionCwd.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  worktreeCwdForSession: (sessionId: string) => worktreeCwds.get(sessionId),
}));

const { ClaudeSdkSession, installClaudeStateBuilder } =
  await import("../test/claudeSdkSession.ts");
const { claudeSdkStore } = await import("./claudeSdkStore.ts");
installClaudeStateBuilder(claudeSdkStore);
const { readClaudeSdkRecord, writeClaudeSdkRecord } =
  await import("./claudeSdkRecords.ts");
const { CLAUDE_SDK_STORE_DIR } = await import("../sessionStorage.ts");
const { SessionLogStore } = await import("../session/log/index.ts");
const { sessionRuntime } = await import("../session/runtimeInstance.ts");
const { claudeProfileSessionStore } = await import("./profileSessionStore.ts");
const { DEFAULT_CLAUDE_PROFILE_ID, patchCredentialProfile } =
  await import("../credentialProfiles.ts");
const { sessionStore } = await import("../db/sessionStore.ts");
const { linkSessionToWorktree, insertWorktree, markWorktreeRemovedForTests } =
  await import("../db/worktreeStore.ts");
const { CheckoutEdgeChangedError } = await import("../worktrees/sessionCwd.ts");
const { CWD } = await import("../config.ts");
type ClaudeSdkMessage = import("./sdkSeam.ts").ClaudeSdkMessage;
type ClaudeSdkSeam = import("./sdkSeam.ts").ClaudeSdkSeam;
type ClaudeQueryParams = import("./sdkSeam.ts").ClaudeQueryParams;
type AdapterEvent = import("../session/adapters/contract.ts").AdapterEvent;

const PROVIDER_SESSION = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

const stream = (event: unknown): ClaudeSdkMessage =>
  ({
    type: "stream_event",
    event,
    parent_tool_use_id: null,
    uuid: `evt-${Math.random()}`,
    session_id: PROVIDER_SESSION,
  }) as unknown as ClaudeSdkMessage;

/**
 * Two assistant sub-messages in ONE turn, as the CLI emits them: the visible
 * text streams first (that is what opens the live turn), then each committed
 * `assistant` message arrives with its own transcript uuid.
 */
function turnMessages(
  lastUuid = "native-last",
  sessionId = PROVIDER_SESSION,
): ClaudeSdkMessage[] {
  return [
    stream({ type: "message_start", message: { id: "msg_1" } }),
    stream({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    stream({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "the answer" },
    }),
    stream({ type: "content_block_stop", index: 0 }),
    {
      type: "assistant",
      session_id: sessionId,
      uuid: "native-first",
      message: {
        id: "msg_1",
        role: "assistant",
        model: "claude-sonnet-5",
        content: [{ type: "text", text: "thinking out loud" }],
      },
    },
    {
      type: "assistant",
      session_id: sessionId,
      uuid: lastUuid,
      message: {
        id: "msg_2",
        role: "assistant",
        model: "claude-sonnet-5",
        content: [{ type: "text", text: "the answer" }],
      },
    },
    {
      type: "result",
      subtype: "success",
      session_id: sessionId,
      uuid: "result-uuid",
      is_error: false,
      result: "the answer",
      num_turns: 1,
      total_cost_usd: 0.01,
      modelUsage: {},
    },
  ] as unknown as ClaudeSdkMessage[];
}

/** One turn that calls a tool and receives its result, as the CLI emits it. */
function toolTurnMessages(
  lastUuid: string,
  sessionId = PROVIDER_SESSION,
): ClaudeSdkMessage[] {
  return [
    stream({ type: "message_start", message: { id: "msg_t" } }),
    stream({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    stream({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "reading it" },
    }),
    stream({ type: "content_block_stop", index: 0 }),
    {
      type: "assistant",
      session_id: PROVIDER_SESSION,
      uuid: "native-tool-call",
      message: {
        id: "msg_t",
        role: "assistant",
        model: "claude-sonnet-5",
        content: [
          { type: "text", text: "reading it" },
          { type: "tool_use", id: "toolu_1", name: "Read", input: { p: "x" } },
        ],
      },
    },
    {
      type: "user",
      session_id: PROVIDER_SESSION,
      uuid: "native-tool-result",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "file body" },
        ],
      },
    },
    {
      type: "assistant",
      session_id: sessionId,
      uuid: lastUuid,
      message: {
        id: "msg_t2",
        role: "assistant",
        model: "claude-sonnet-5",
        content: [{ type: "text", text: "done" }],
      },
    },
    {
      type: "result",
      subtype: "success",
      session_id: PROVIDER_SESSION,
      uuid: "result-uuid",
      is_error: false,
      result: "done",
      num_turns: 1,
      total_cost_usd: 0.01,
      modelUsage: {},
    },
  ] as unknown as ClaudeSdkMessage[];
}

function seamOf(messages: ClaudeSdkMessage[]): ClaudeSdkSeam {
  return {
    query: () => ({
      async *[Symbol.asyncIterator]() {
        for (const message of messages) yield message;
      },
    }),
  };
}

// These suites drive Claude runs; the integration is off by default.
beforeEach(enableClaudeSdkForTests);

test("a turn's LAST native uuid becomes its fork anchor", async () => {
  const session = new ClaudeSdkSession("anchor-capture", {
    seam: () => Promise.resolve(seamOf(turnMessages())),
    providerSessionId: PROVIDER_SESSION,
    agentType: "workshop",
  });
  const completed: AdapterEvent[] = [];
  session.subscribeAdapterEvents((event) => {
    if (event.type === "messageCompleted") completed.push(event);
  });

  await session.createRuntimeAdapter().prompt("a question");

  assert.equal(completed.length, 1, "one durable assistant turn");
  const event = completed[0] as Extract<
    AdapterEvent,
    { type: "messageCompleted" }
  >;
  assert.equal(
    event.providerMessageId,
    "native-last",
    "the anchor is the turn's LAST native message, not the first",
  );
});

/** The message WITHOUT its uuid — absent, not present-and-undefined. */
function dropUuid(message: ClaudeSdkMessage): Omit<ClaudeSdkMessage, "uuid"> {
  const { uuid: _dropped, ...rest } = message as ClaudeSdkMessage & {
    uuid?: string;
  };
  return rest;
}

test("an anchor is not carried across turns", async () => {
  // A turn the provider never identified must stay unanchored rather than
  // inherit the previous turn's uuid, which would fork at the wrong place.
  const anonymous = turnMessages().map((message) =>
    (message as { type: string }).type === "assistant"
      ? (dropUuid(message) as ClaudeSdkMessage)
      : message,
  );
  const session = new ClaudeSdkSession("anchor-reset", {
    seam: () => Promise.resolve(seamOf(anonymous)),
    providerSessionId: PROVIDER_SESSION,
    agentType: "workshop",
  });
  const completed: AdapterEvent[] = [];
  session.subscribeAdapterEvents((event) => {
    if (event.type === "messageCompleted") completed.push(event);
  });

  await session.createRuntimeAdapter().prompt("a question");

  const event = completed[0] as Extract<
    AdapterEvent,
    { type: "messageCompleted" }
  >;
  assert.equal(
    event.providerMessageId,
    undefined,
    "no uuid reported means no anchor claimed",
  );
});

/**
 * Drive a parent the way the connection does: the session's adapter registered
 * with the runtime, prompts through the runtime, so the app-owned LOG (not the
 * session's legacy record) is what carries the conversation and its ids.
 */
async function runtimeParent(
  id: string,
  turns: string[],
  opts: {
    cwd?: string;
    credentialProfileId?: string;
    requiresEnterprise?: boolean;
  } = {},
): Promise<{
  parent: import("./ClaudeSdkSession.ts").ClaudeSdkSession;
  forkCalls: Array<{
    sessionId: string;
    options: { upToMessageId?: string; dir?: string; storeRoot?: string };
  }>;
}> {
  installSeam();
  const parent = claudeSdkStore.acquire(id, {
    agentType: "workshop",
    modelId: "sonnet",
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.credentialProfileId
      ? { credentialProfileId: opts.credentialProfileId }
      : {}),
    ...(opts.requiresEnterprise ? { requiresEnterprise: true } : {}),
  });
  sessionRuntime.createSession(id, parent.createRuntimeAdapter());
  for (const turn of turns) await sessionRuntime.prompt(id, turn);
  return { parent, forkCalls: seamCalls.fork };
}

/**
 * The store owns ONE seam for every session, so the turn a query replays is
 * swapped here between prompts — that is how a child's own turn can report a
 * different transcript uuid from the parent's.
 */
const seamCalls = {
  queries: [] as ClaudeQueryParams[],
  fork: [] as Array<{
    sessionId: string;
    options: { upToMessageId?: string; dir?: string; storeRoot?: string };
  }>,
  deletes: [] as Array<{ sessionId: string; storeRoot?: string }>,
  deleteDirs: [] as Array<string | undefined>,
  nextTurn: () => turnMessages(),
  forkedProviderSessionId: "forked-provider-session",
  onFork: undefined as (() => void) | undefined,
};

function installSeam(): void {
  seamCalls.queries.length = 0;
  seamCalls.fork.length = 0;
  seamCalls.deletes.length = 0;
  seamCalls.deleteDirs.length = 0;
  seamCalls.nextTurn = () => turnMessages();
  seamCalls.forkedProviderSessionId = "forked-provider-session";
  seamCalls.onFork = undefined;
  claudeSdkStore.setSeam(() =>
    Promise.resolve({
      query: (params) => {
        seamCalls.queries.push(params);
        return {
          async *[Symbol.asyncIterator]() {
            for (const message of seamCalls.nextTurn()) yield message;
          },
        };
      },
      forkSession: (sessionId, options) => {
        const { sessionStore, ...rest } = options;
        const storeRoot = (sessionStore as { root?: string } | undefined)?.root;
        seamCalls.fork.push({
          sessionId,
          options: {
            ...rest,
            ...(storeRoot !== undefined ? { storeRoot } : {}),
          },
        });
        // A provider fork REMAPS every uuid it copies, so the child transcript
        // shares no ids with its parent — which is exactly why a copied app-log
        // prefix must not carry the parent's anchors.
        seamCalls.onFork?.();
        return Promise.resolve({
          sessionId: seamCalls.forkedProviderSessionId,
        });
      },
      deleteSession: (sessionId, options) => {
        seamCalls.deleteDirs.push(options.dir);
        const storeRootValue = (
          options.sessionStore as { root?: string } | undefined
        )?.root;
        seamCalls.deletes.push({
          sessionId,
          ...(storeRootValue !== undefined
            ? { storeRoot: storeRootValue }
            : {}),
        });
        return Promise.resolve();
      },
    } satisfies ClaudeSdkSeam),
  );
}

test("state projection wiring survives creation, persisted reopen, fork and resident updates", async () => {
  const { createSession } = await import("../harnesses/create.ts");
  const { buildSessionState } = await import("../sessionState.ts");
  const first = vi.fn(buildSessionState);
  const second = vi.fn(buildSessionState);
  claudeSdkStore.setStateBuilder(first);
  const created = await createSession({
    harness: "claude-sdk",
    id: "state-wiring-created",
    agentType: "assistant",
    credentialProfileId: DEFAULT_CLAUDE_PROFILE_ID,
    modelId: "sonnet",
  });
  const checkBroadcast = (
    session: import("../harness.ts").LiveSession,
    builder: typeof first,
  ) => {
    const sent = vi.fn();
    const viewer = { send: sent };
    session.addViewer(viewer);
    builder.mockClear();
    session.broadcastState();
    assert.equal(builder.mock.calls.length, 1);
    assert.equal(builder.mock.calls[0]![0], session.id);
    assert.equal(builder.mock.calls[0]![1].harness, "claude-sdk");
    assert.equal(sent.mock.calls[0]![0].type, "state");
    assert.equal(sent.mock.calls[0]![0].state.sessionId, session.id);
    session.removeViewer(viewer);
  };
  try {
    checkBroadcast(created, first);
    const { parent } = await runtimeParent("state-wiring-parent", [
      "fork fixture",
    ]);
    checkBroadcast(parent, first);
    const record = { ...parent.toRecord(), id: "state-wiring-reopened" };
    writeFileSync(
      join(tmp, "data", "claude-sdk", `${record.id}.json`),
      JSON.stringify(record),
    );
    const reopened = claudeSdkStore.acquire(record.id);
    assert.equal(
      reopened.nativeFacts().model?.id,
      parent.nativeFacts().model?.id,
    );
    checkBroadcast(reopened, first);
    const anchor = sessionRuntime
      .get(parent.id)!
      .clientTimeline()
      .find((entry) => entry.type === "message" && entry.role === "assistant")!;
    const child = await claudeSdkStore.forkSession(parent.id, {
      anchor: "native-last",
      keepThroughEntryId: anchor.id,
      forkOrigin: {
        harness: "claude-sdk",
        parentSessionId: parent.id,
        parentEntryId: anchor.id,
        position: "at",
      },
    });
    checkBroadcast(child, first);
    claudeSdkStore.setStateBuilder(second);
    for (const session of [created, parent, reopened, child]) {
      checkBroadcast(session, second);
      assert.equal(claudeSdkStore.acquire(session.id), session);
    }
  } finally {
    claudeSdkStore.setStateBuilder(buildSessionState);
  }
});

test("forking cuts the native transcript, the runtime log and the record alike", async () => {
  const skillDir = join(tmp, "data", "skills", "parent-skill-source");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    "---\nname: parent-skill\ndescription: Fork inheritance fixture\n---\n",
  );
  sessionStore.freezeSkills("fork-parent", '["parent-skill"]');
  const parentAgent = {
    name: "test-reviewer",
    blob: "0".repeat(40),
    persona: "developer",
    provider: "claude-sdk",
    model: "sonnet",
    effort: "high",
    runtimeSource: "definition",
    denyTools: ["bash"],
    skills: [],
    body: "Review the tests.",
  };
  sessionStore.freezeAgent("fork-parent", JSON.stringify(parentAgent));
  const { parent, forkCalls } = await runtimeParent("fork-parent", [
    "first",
    "second",
  ]);
  sessionStore.setPeerTurnCap("fork-parent", 10);

  // The id the CLIENT holds is a runtime log entry id — never the session
  // record's own `csa-*` id. Forking must accept exactly that.
  const timeline = sessionRuntime.get("fork-parent")!.clientTimeline();
  const firstAssistant = timeline.find(
    (entry) => entry.type === "message" && entry.role === "assistant",
  )!;
  assert.ok(
    !parent.toRecord().entries.some((entry) => entry.id === firstAssistant.id),
    "precondition: runtime ids and record ids are different id spaces",
  );

  const child = await claudeSdkStore.forkSession("fork-parent", {
    anchor: "native-last",
    keepThroughEntryId: firstAssistant.id,
    forkOrigin: {
      harness: "claude-sdk",
      parentSessionId: "fork-parent",
      parentEntryId: firstAssistant.id,
      position: "at",
    },
  });

  assert.deepEqual(
    forkCalls,
    [
      {
        sessionId: PROVIDER_SESSION,
        options: {
          upToMessageId: "native-last",
          dir: tmp,
          storeRoot: claudeProfileSessionStore(
            parent.toRecord().credentialProfileId,
          ).root,
        },
      },
    ],
    "the native transcript is cut at the anchor, in the parent's project dir",
  );

  // What the transport would send on attach: the child opens on the branched
  // conversation, not on an empty transcript beside a populated provider session.
  const childTimeline = sessionRuntime.forkAnchors(child.id, firstAssistant.id);
  // `connection.view()` brings the child live exactly like this; the runtime
  // rehydrates its log from disk, which is where the fork wrote the prefix.
  sessionRuntime.createSession(child.id, child.createRuntimeAdapter());
  const stream = sessionRuntime.openSessionStream(child.id, () => {});
  const childEntries = sessionRuntime.get(child.id)!.clientTimeline();
  stream.unsubscribe();
  assert.deepEqual(
    childEntries.map((entry) => entry.id),
    timeline.slice(0, timeline.indexOf(firstAssistant) + 1).map((e) => e.id),
    "the child's runtime log holds the parent's prefix, through the cut",
  );
  assert.equal(
    stream.snapshot.entries.length > 0,
    true,
    "and the attach snapshot carries it, so the chat is not empty",
  );
  // The provider fork remapped every uuid, so the parent's anchors name nothing
  // in the child's transcript. The copied prefix must therefore be UNANCHORED —
  // carrying `native-last` over would hand a second-generation fork an id the
  // provider cannot resolve.
  assert.equal(
    childTimeline.own,
    undefined,
    "the copied prefix carries no parent anchor",
  );
  assert.ok(
    childEntries.every((entry) => !("forkable" in entry && entry.forkable)),
    "and offers no fork point until the child anchors turns of its own",
  );

  const record = child.toRecord();
  assert.equal(
    record.providerSessionId,
    "forked-provider-session",
    "the child resumes the NEW native transcript, never the parent's",
  );
  assert.deepEqual(
    record.entries.map((entry) => entry.id),
    childEntries.map((entry) => entry.id),
    "the record is derived from the forked log, so the two cannot drift",
  );
  assert.deepEqual(
    readClaudeSdkRecord(join(process.env.DATA_DIR!, "claude-sdk"), child.id)
      ?.record.entries,
    record.entries,
    "the child's record is written whole on creation, inherited prefix included",
  );
  assert.equal(
    record.forkOrigin?.parentSessionId,
    "fork-parent",
    "the child records where it came from",
  );
  assert.notEqual(child.id, parent.id, "a fork is a NEW session");
  assert.equal(
    sessionStore.getSkills(child.id),
    '["parent-skill"]',
    "the child persists the parent's exact frozen skills without re-resolution",
  );
  assert.deepEqual(
    JSON.parse(sessionStore.getAgent(child.id) ?? "null"),
    parentAgent,
    "the child continues as the parent's frozen agent definition",
  );
  assert.equal(sessionStore.get(child.id)?.peerTurnCap, undefined);
  assert.deepEqual(
    sessionRuntime
      .get("fork-parent")!
      .clientTimeline()
      .map((e) => e.id),
    timeline.map((e) => e.id),
    "the parent's own transcript is left untouched",
  );

  await sessionRuntime.prompt(child.id, "continue the fork");
  const forkQuery = seamCalls.queries.at(-1)!;
  assert.equal(forkQuery.options?.resume, "forked-provider-session");
  assert.match(
    (forkQuery.options?.plugins as Array<{ path: string }> | undefined)?.[0]
      ?.path ?? "",
    /skills-runtime\/[0-9a-f]{64}$/,
    "the actual forked query mounts the inherited frozen skill plugin",
  );
  assert.match(
    (forkQuery.options?.systemPrompt as { append?: string } | undefined)
      ?.append ?? "",
    /## Agent definition: test-reviewer\n[\s\S]*Review the tests\.\n\nThis session does not have these tools, whatever the instructions above say: bash\.$/,
    "the forked query carries the agent's prompt layer",
  );
  assert.ok(
    !(forkQuery.options?.tools as string[] | undefined)?.includes("Bash"),
    "and leaves out the natives it denies",
  );
});

test("a second-generation fork uses the CHILD's own uuid, never the parent's", async () => {
  const { forkCalls } = await runtimeParent("gen1", ["first"]);
  // Provider ids are unique in persisted metadata, even across this suite's fixtures.
  seamCalls.forkedProviderSessionId = "gen1-provider-child";
  const gen1Timeline = sessionRuntime.get("gen1")!.clientTimeline();
  const gen1Assistant = gen1Timeline.find(
    (entry) => entry.type === "message" && entry.role === "assistant",
  )!;
  const child = await claudeSdkStore.forkSession("gen1", {
    anchor: "native-last",
    keepThroughEntryId: gen1Assistant.id,
    forkOrigin: { harness: "claude-sdk", parentSessionId: "gen1" },
  });

  // The child runs a turn of its own; its transcript reports ITS uuid.
  sessionRuntime.createSession(child.id, child.createRuntimeAdapter());
  seamCalls.nextTurn = () =>
    turnMessages("native-child", "gen1-provider-child");
  await sessionRuntime.prompt(child.id, "carry on");

  const childTimeline = sessionRuntime.get(child.id)!.clientTimeline();
  const inherited = childTimeline.filter((entry) =>
    gen1Timeline.some((parentEntry) => parentEntry.id === entry.id),
  );
  const own = childTimeline.filter(
    (entry) => !gen1Timeline.some((p) => p.id === entry.id),
  );
  assert.ok(
    inherited.every((entry) => !("forkable" in entry && entry.forkable)),
    "inherited entries stay unforkable — their uuids died with the remap",
  );
  const ownAssistant = own.find(
    (entry) => entry.type === "message" && entry.role === "assistant",
  )!;
  assert.equal(
    "forkable" in ownAssistant && ownAssistant.forkable,
    true,
    "the child's OWN turn is anchored, so it can be forked",
  );

  await claudeSdkStore.forkSession(child.id, {
    anchor: sessionRuntime.forkAnchors(child.id, ownAssistant.id).own!,
    keepThroughEntryId: ownAssistant.id,
    forkOrigin: { harness: "claude-sdk", parentSessionId: child.id },
  });
  assert.deepEqual(
    forkCalls.at(-1),
    {
      sessionId: "gen1-provider-child",
      options: {
        upToMessageId: "native-child",
        dir: tmp,
        storeRoot: claudeProfileSessionStore(
          child.toRecord().credentialProfileId,
        ).root,
      },
    },
    "the grandchild is cut from the CHILD's transcript at the CHILD's uuid",
  );
});

test("a fork that cannot be completed leaves no orphan transcript", async () => {
  // The provider cut is not undoable and PA pinned retention to a decade, so a
  // native transcript nothing references would sit on disk for ten years. The
  // app-side cut is validated FIRST, and anything that still fails afterwards is
  // compensated.
  const { forkCalls } = await runtimeParent("fork-orphan", ["first"]);

  await assert.rejects(
    () =>
      claudeSdkStore.forkSession("fork-orphan", {
        anchor: "native-last",
        keepThroughEntryId: "e999-deadbeef",
        forkOrigin: { harness: "claude-sdk", parentSessionId: "fork-orphan" },
      }),
    /no longer available/,
  );
  assert.deepEqual(
    forkCalls,
    [],
    "an unusable app-side cut is refused BEFORE the provider transcript is cut",
  );

  // And when the failure lands after the provider cut, the transcript is taken
  // back out rather than left behind.
  const timeline = sessionRuntime.get("fork-orphan")!.clientTimeline();
  const assistant = timeline.find(
    (entry) => entry.type === "message" && entry.role === "assistant",
  )!;
  const boom = new Error("persist failed");
  const sessionsBefore = claudeSdkStore.list().map((session) => session.id);
  const originalPersist = claudeSdkStore.persist.bind(claudeSdkStore);
  claudeSdkStore.persist = () => {
    throw boom;
  };
  try {
    await assert.rejects(
      () =>
        claudeSdkStore.forkSession("fork-orphan", {
          anchor: "native-last",
          keepThroughEntryId: assistant.id,
          forkOrigin: { harness: "claude-sdk", parentSessionId: "fork-orphan" },
        }),
      /persist failed/,
      "the original failure is what surfaces",
    );
  } finally {
    claudeSdkStore.persist = originalPersist;
  }
  assert.deepEqual(
    seamCalls.deletes.map((call) => call.sessionId),
    ["forked-provider-session"],
    "the now-unreferenced native transcript is deleted",
  );
  assert.deepEqual(
    claudeSdkStore
      .list()
      .map((session) => session.id)
      .filter((id) => !sessionsBefore.includes(id)),
    [],
    "and the half-registered session is unwound, not left in the store",
  );
});

test("a fork keeps the parent's title but still names itself", async () => {
  // A title alone marks a session as already named, which would leave two
  // identically-titled rows forever — and strand the child on the default title
  // when the parent never got a real one.
  const { parent } = await runtimeParent("fork-naming", ["first"]);
  parent.setTitle("Parent title");
  const timeline = sessionRuntime.get("fork-naming")!.clientTimeline();
  const assistant = timeline.find(
    (entry) => entry.type === "message" && entry.role === "assistant",
  )!;

  const child = await claudeSdkStore.forkSession("fork-naming", {
    anchor: "native-last",
    keepThroughEntryId: assistant.id,
    forkOrigin: { harness: "claude-sdk", parentSessionId: "fork-naming" },
  });

  assert.equal(
    child.toRecord().title,
    "Parent title",
    "the fork is recognizable in the list straight away",
  );
  assert.equal(
    child.listItem(0).forkAutoRenamePending,
    true,
    "but it is flagged as still awaiting its own name",
  );
  child.setTitle("Child's own title");
  assert.equal(
    child.listItem(0).forkAutoRenamePending,
    undefined,
    "and naming it clears the pending flag",
  );
});

test("the app-log cut keeps the whole turn, tool results included", async () => {
  // Tool results are appended AFTER the assistant row that declared the calls,
  // while the provider transcript carries them BEFORE the anchored message.
  // Cutting at the assistant row alone would render tool calls with no output.
  installSeam();
  const parent = claudeSdkStore.acquire("fork-tools", {
    agentType: "workshop",
    modelId: "sonnet",
  });
  sessionRuntime.createSession("fork-tools", parent.createRuntimeAdapter());
  seamCalls.nextTurn = () => toolTurnMessages("native-last");
  await sessionRuntime.prompt("fork-tools", "read the file");
  seamCalls.nextTurn = () => turnMessages("native-second");
  await sessionRuntime.prompt("fork-tools", "and again");

  const timeline = sessionRuntime.get("fork-tools")!.clientTimeline();
  const toolTurn = timeline.find(
    (entry) => entry.type === "message" && entry.role === "assistant",
  )!;
  const child = await claudeSdkStore.forkSession("fork-tools", {
    anchor: "native-last",
    keepThroughEntryId: toolTurn.id,
    forkOrigin: { harness: "claude-sdk", parentSessionId: "fork-tools" },
  });

  const childEntries = child.toRecord().entries;
  const results = childEntries.filter(
    (entry) => entry.type === "message" && entry.role === "toolResult",
  );
  assert.equal(
    results.length,
    1,
    "the retained turn's tool result came along with its call",
  );
  assert.equal(
    childEntries.some(
      (entry) =>
        entry.type === "message" &&
        entry.role === "user" &&
        entry.content.some(
          (block) => block.type === "text" && block.text === "and again",
        ),
    ),
    false,
    "but the cut still stops before the next prompt",
  );
});

test("forking refuses an entry that is not in the parent's log", async () => {
  await runtimeParent("fork-missing-entry", ["only turn"]);
  await assert.rejects(
    () =>
      claudeSdkStore.forkSession("fork-missing-entry", {
        anchor: "native-last",
        keepThroughEntryId: "e999-deadbeef",
        forkOrigin: {
          harness: "claude-sdk",
          parentSessionId: "fork-missing-entry",
        },
      }),
    /no longer available/,
    "an unknown entry fails loudly instead of copying the whole conversation",
  );
});

test("forking a named-profile session cuts inside THAT profile's root", async () => {
  // Isolated profiles keep their transcripts under a private CLAUDE_CONFIG_DIR.
  // The mutation runs in-process with no env, so without an explicit store it
  // reads the default root and reports "Session not found" — for most sessions
  // on a machine that uses profiles at all.
  const { forkCalls } = await runtimeParent("fork-profiled", ["first"], {
    credentialProfileId: ISOLATED_PROFILE,
  });
  const timeline = sessionRuntime.get("fork-profiled")!.clientTimeline();
  const assistant = timeline.find(
    (entry) => entry.type === "message" && entry.role === "assistant",
  )!;

  await claudeSdkStore.forkSession("fork-profiled", {
    anchor: "native-last",
    keepThroughEntryId: assistant.id,
    forkOrigin: { harness: "claude-sdk", parentSessionId: "fork-profiled" },
  });

  assert.equal(
    forkCalls.at(-1)?.options.storeRoot,
    claudeProfileSessionStore(ISOLATED_PROFILE).root,
    "the cut is bound to the session's own profile root",
  );
  assert.notEqual(
    forkCalls.at(-1)?.options.storeRoot,
    claudeProfileSessionStore(DEFAULT_CLAUDE_PROFILE_ID).root,
    "and not to the protected default root, where that transcript is absent",
  );
});

test.each([
  ["gateway off", false],
  ["gateway on", true],
] as const)(
  "a fork of a stored parent with no account runs, prompts and compacts as the default's DATA_DIR account, and stays unbound (%s)",
  async (label, gatewayOn) => {
    const home = mkdtempSync(join(tmpdir(), "claude-fork-home-"));
    const previousHome = process.env.HOME;
    const previousKey = process.env.ANTHROPIC_API_KEY;
    process.env.HOME = home;
    process.env.ANTHROPIC_API_KEY = "ambient-api-key";
    const defaultDir = join(
      tmp,
      "data",
      "credential-profiles",
      DEFAULT_CLAUDE_PROFILE_ID,
      "claude",
    );
    mkdirSync(defaultDir, { recursive: true });
    writeFileSync(
      join(defaultDir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "test-token" } }),
    );
    const gateway = gatewayOn
      ? await (
          await import("../test/gatewayLink.ts")
        ).startGatewayLinkForTests()
      : undefined;
    try {
      // A legacy parent: its row and record name no account, and it is never
      // acquired (acquiring would default it), only read from disk.
      installSeam();
      const parentId = `unbound-parent-${gatewayOn ? "on" : "off"}`;
      sessionStore.upsert({
        id: parentId,
        scope: "user",
        harness: "claude-sdk",
        agentType: "workshop",
      });
      const parent = new ClaudeSdkSession(parentId, {
        seam: async () => ({
          query: () => ({
            async *[Symbol.asyncIterator]() {
              for (const message of turnMessages()) yield message;
            },
          }),
        }),
        agentType: "workshop",
        modelId: "sonnet",
        cwd: tmp,
      });
      sessionRuntime.createSession(parentId, parent.createRuntimeAdapter());
      await sessionRuntime.prompt(parentId, "first");
      writeClaudeSdkRecord(
        CLAUDE_SDK_STORE_DIR,
        parent.toRecordMeta(),
        parent.committedTimeline(),
        undefined,
      );
      parent.dispose();
      assert.equal(parent.toRecordMeta().credentialProfileId, undefined);
      assert.equal(sessionStore.get(parentId)?.credentialProfileId, undefined);
      assert.equal(claudeSdkStore.get(parentId), undefined);

      const firstAssistant = sessionRuntime
        .get(parentId)!
        .clientTimeline()
        .find(
          (entry) => entry.type === "message" && entry.role === "assistant",
        )!;
      const child = await claudeSdkStore.forkSession(parentId, {
        anchor: "native-last",
        keepThroughEntryId: firstAssistant.id,
        forkOrigin: {
          harness: "claude-sdk",
          parentSessionId: parentId,
          parentEntryId: firstAssistant.id,
          position: "at",
        },
      });
      assert.equal(
        seamCalls.fork.at(-1)?.options.storeRoot,
        defaultDir,
        "the native cut runs in the default's DATA_DIR root",
      );

      sessionRuntime.createSession(child.id, child.createRuntimeAdapter());
      await sessionRuntime.prompt(child.id, "continue");
      const promptEnv = seamCalls.queries.at(-1)?.options?.env ?? {};
      await child.compactContext();
      const compactEnv = seamCalls.queries.at(-1)?.options?.env ?? {};
      for (const [what, env] of [
        ["prompt", promptEnv],
        ["compact", compactEnv],
      ] as const) {
        assert.equal(env.CLAUDE_CONFIG_DIR, defaultDir, `${label} ${what}`);
        assert.equal(env.ANTHROPIC_API_KEY, undefined, `${label} ${what}`);
        assert.ok(
          !Object.values(env).includes("ambient-api-key"),
          `${label} ${what}`,
        );
        assert.equal(
          env.ANTHROPIC_BASE_URL !== undefined,
          gatewayOn,
          `${label} ${what}: leased only with a link`,
        );
      }
      if (gateway)
        assert.ok(
          gateway
            .engineLeases()
            .some(
              (lease) =>
                lease.profileId === DEFAULT_CLAUDE_PROFILE_ID &&
                lease.owner.sessionId === child.id,
            ),
        );
      assert.equal(child.toRecord().credentialProfileId, undefined);
      assert.equal(sessionStore.get(child.id)?.credentialProfileId, undefined);
      assert.equal(existsSync(join(home, ".claude")), false);
    } finally {
      await gateway?.close();
      process.env.HOME = previousHome;
      if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousKey;
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("a Claude SDK fork refuses an enterprise-required parent bound to a personal account", async () => {
  await runtimeParent("fork-enterprise-personal", ["first"], {
    credentialProfileId: "cp_personal",
    requiresEnterprise: true,
  });
  const timeline = sessionRuntime
    .get("fork-enterprise-personal")!
    .clientTimeline();
  const assistant = timeline.find(
    (entry) => entry.type === "message" && entry.role === "assistant",
  )!;

  await assert.rejects(
    claudeSdkStore.forkSession("fork-enterprise-personal", {
      anchor: "native-last",
      keepThroughEntryId: assistant.id,
      forkOrigin: {
        harness: "claude-sdk",
        parentSessionId: "fork-enterprise-personal",
      },
    }),
    /requires an enterprise account/i,
  );
  assert.equal(seamCalls.fork.length, 0);
  assert.equal(
    sessionStore.get("fork-enterprise-personal")?.requiresEnterprise,
    true,
  );
  assert.ok(sessionRuntime.get("fork-enterprise-personal"));
});

test("a Claude SDK fork cleans up when its bound profile loses enterprise during the native fork", async () => {
  patchCredentialProfile(ISOLATED_PROFILE, { enterprise: true });
  await runtimeParent("fork-enterprise-race", ["first"], {
    credentialProfileId: ISOLATED_PROFILE,
    requiresEnterprise: true,
  });
  const timeline = sessionRuntime.get("fork-enterprise-race")!.clientTimeline();
  const assistant = timeline.find(
    (entry) => entry.type === "message" && entry.role === "assistant",
  )!;
  seamCalls.onFork = () =>
    patchCredentialProfile(ISOLATED_PROFILE, { enterprise: false });

  try {
    await assert.rejects(
      claudeSdkStore.forkSession("fork-enterprise-race", {
        anchor: "native-last",
        keepThroughEntryId: assistant.id,
        forkOrigin: {
          harness: "claude-sdk",
          parentSessionId: "fork-enterprise-race",
        },
      }),
      /requires an enterprise account/i,
    );
  } finally {
    patchCredentialProfile(ISOLATED_PROFILE, { enterprise: true });
  }

  assert.equal(seamCalls.fork.length, 1);
  assert.deepEqual(seamCalls.deletes.at(-1), {
    sessionId: "forked-provider-session",
    storeRoot: claudeProfileSessionStore(ISOLATED_PROFILE).root,
  });
  assert.equal(
    sessionStore.get("fork-enterprise-race")?.requiresEnterprise,
    true,
  );
  assert.ok(sessionRuntime.get("fork-enterprise-race"));
});

test("a Claude SDK fork refuses a personal account for a tombstoned enterprise parent", async () => {
  await runtimeParent("fork-enterprise-personal", ["first"], {
    credentialProfileId: "cp_personal",
    requiresEnterprise: true,
  });
  sessionStore.remove("fork-enterprise-personal");
  const timeline = sessionRuntime
    .get("fork-enterprise-personal")!
    .clientTimeline();
  const assistant = timeline.find(
    (entry) => entry.type === "message" && entry.role === "assistant",
  )!;

  await assert.rejects(
    claudeSdkStore.forkSession("fork-enterprise-personal", {
      anchor: "native-last",
      keepThroughEntryId: assistant.id,
      forkOrigin: {
        harness: "claude-sdk",
        parentSessionId: "fork-enterprise-personal",
      },
    }),
    /requires an enterprise account/i,
  );
  assert.equal(seamCalls.fork.length, 0);
  assert.equal(
    sessionStore.getIncludingDeleted("fork-enterprise-personal")
      ?.requiresEnterprise,
    true,
  );
  assert.ok(sessionRuntime.get("fork-enterprise-personal"));
});

test("a Claude SDK fork deletes the child if the account loses enterprise during the native fork", async () => {
  patchCredentialProfile(ISOLATED_PROFILE, { enterprise: true });
  await runtimeParent("fork-enterprise-race", ["first"], {
    credentialProfileId: ISOLATED_PROFILE,
    requiresEnterprise: true,
  });
  const timeline = sessionRuntime.get("fork-enterprise-race")!.clientTimeline();
  const assistant = timeline.find(
    (entry) => entry.type === "message" && entry.role === "assistant",
  )!;
  const claim = vi.spyOn(sessionStore, "claimScope");
  seamCalls.onFork = () =>
    patchCredentialProfile(ISOLATED_PROFILE, { enterprise: false });

  try {
    await assert.rejects(
      claudeSdkStore.forkSession("fork-enterprise-race", {
        anchor: "native-last",
        keepThroughEntryId: assistant.id,
        forkOrigin: {
          harness: "claude-sdk",
          parentSessionId: "fork-enterprise-race",
        },
      }),
      /requires an enterprise account/i,
    );
  } finally {
    patchCredentialProfile(ISOLATED_PROFILE, { enterprise: true });
    claim.mockRestore();
  }

  assert.equal(seamCalls.fork.length, 1);
  assert.deepEqual(seamCalls.deletes.at(-1), {
    sessionId: "forked-provider-session",
    storeRoot: claudeProfileSessionStore(ISOLATED_PROFILE).root,
  });
  assert.equal(claim.mock.calls.length, 0);
  assert.equal(
    sessionStore.get("fork-enterprise-race")?.requiresEnterprise,
    true,
  );
  assert.ok(sessionRuntime.get("fork-enterprise-race"));
});

test("a Claude SDK fork claims its enterprise requirement before persisting the child", async () => {
  await runtimeParent("fork-enterprise", ["first"], {
    credentialProfileId: ISOLATED_PROFILE,
    requiresEnterprise: true,
  });
  const timeline = sessionRuntime.get("fork-enterprise")!.clientTimeline();
  const assistant = timeline.find(
    (entry) => entry.type === "message" && entry.role === "assistant",
  )!;

  const child = await claudeSdkStore.forkSession("fork-enterprise", {
    anchor: "native-last",
    keepThroughEntryId: assistant.id,
    forkOrigin: {
      harness: "claude-sdk",
      parentSessionId: "fork-enterprise",
    },
  });

  assert.equal(sessionStore.get(child.id)?.requiresEnterprise, true);
});

test("deleting a session takes its native transcript with it", async () => {
  // PA pinned `cleanupPeriodDays` to a decade so forks always have something to
  // cut from; that makes PA responsible for removal, or every deleted session
  // orphans a transcript for ten years.
  await runtimeParent("fork-doomed", ["first"], {
    credentialProfileId: ISOLATED_PROFILE,
  });

  claudeSdkStore.remove("fork-doomed");
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(
    seamCalls.deletes,
    [
      {
        sessionId: PROVIDER_SESSION,
        storeRoot: claudeProfileSessionStore(ISOLATED_PROFILE).root,
      },
    ],
    "the native transcript is deleted from the session's own profile root",
  );
});

test("the cut stops at the turn's own tool results, not at later cards", async () => {
  // Rows after a turn can be app-only — a `/commit` card, a provider notice —
  // with no message in the provider transcript, and a synthetic host-command
  // turn has no user row to stop at. Walking to the next prompt would copy them
  // past the native cut and show the child history the model never saw.
  installSeam();
  const parent = claudeSdkStore.acquire("fork-cards", {
    agentType: "workshop",
    modelId: "sonnet",
  });
  sessionRuntime.createSession("fork-cards", parent.createRuntimeAdapter());
  seamCalls.nextTurn = () => toolTurnMessages("native-last");
  await sessionRuntime.prompt("fork-cards", "read the file");
  // A host-command card lands after the turn, with no further prompt.
  parent.beginSyntheticTool("commit", {});
  parent.finishSyntheticCard({
    kind: "commit",
    commit: {
      subject: "a commit",
      body: "",
      sha: "abc1234",
      files: [],
    } as never,
  });

  const timeline = sessionRuntime.get("fork-cards")!.clientTimeline();
  const assistant = timeline.find(
    (entry) => entry.type === "message" && entry.role === "assistant",
  )!;
  const child = await claudeSdkStore.forkSession("fork-cards", {
    anchor: "native-last",
    keepThroughEntryId: assistant.id,
    forkOrigin: { harness: "claude-sdk", parentSessionId: "fork-cards" },
  });

  const entries = child.toRecord().entries;
  assert.equal(
    entries.filter(
      (entry) => entry.type === "message" && entry.role === "toolResult",
    ).length,
    1,
    "the retained turn keeps its own tool result",
  );
  assert.equal(
    entries.some((entry) => entry.type === "command.result"),
    false,
    "but the later host-command card stays behind the cut",
  );
});

test("forking follows the worktree EDGE, not a stale persisted cwd", async () => {
  // A session linked or handed off after creation keeps its original cwd on the
  // record AND on the live instance; the edge is the source of truth. Getting
  // this wrong looks for the native transcript in the wrong project dir and
  // leaves the child running in the wrong checkout.
  const edgeCwd = join(tmp, "moved-worktree");
  const { forkCalls } = await runtimeParent("fork-moved", ["first"], {
    cwd: join(tmp, "original"),
  });
  worktreeCwds.set("fork-moved", edgeCwd);

  const timeline = sessionRuntime.get("fork-moved")!.clientTimeline();
  const assistant = timeline.find(
    (entry) => entry.type === "message" && entry.role === "assistant",
  )!;
  const child = await claudeSdkStore.forkSession("fork-moved", {
    anchor: "native-last",
    keepThroughEntryId: assistant.id,
    forkOrigin: { harness: "claude-sdk", parentSessionId: "fork-moved" },
  });

  assert.equal(
    forkCalls[0]?.options.dir,
    edgeCwd,
    "the transcript is looked up in the EDGE's project dir",
  );
  assert.equal(
    child.cwd,
    edgeCwd,
    "and the child executes there, without waiting for its own edge to be copied",
  );
});

function storedCut(id: string, cwd: string) {
  installSeam();
  seamCalls.forkedProviderSessionId = randomUUID();
  const anchor = randomUUID();
  const log = new SessionLogStore().open(id);
  const entry = log.append({
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "answer" }],
    createdAt: new Date().toISOString(),
    stopReason: "end",
    providerMessageId: anchor,
  });
  sessionStore.upsert({ id, harness: "claude-sdk", agentType: "developer" });
  writeClaudeSdkRecord(
    CLAUDE_SDK_STORE_DIR,
    {
      id,
      cwd,
      providerSessionId: randomUUID(),
      title: "Synthetic parent",
      agentType: "developer",
      createdAt: 1,
      updatedAt: 1,
    },
    log.clientTimeline(),
    undefined,
  );
  return {
    anchor,
    keepThroughEntryId: entry.id,
    forkOrigin: { harness: "claude-sdk" as const, parentSessionId: id },
  };
}

const checkedEdge = "main:absent-test-project";
test.each([
  { name: "replaced", actual: checkedEdge, expected: "wt-wrong" },
  { name: "new", actual: checkedEdge, expected: undefined },
  { name: "lost", actual: undefined, expected: checkedEdge },
])(
  "the Claude store refuses a $name expected edge before any native cut",
  async ({ name, actual, expected }) => {
    const id = `claude-edge-${name}`;
    const cut = storedCut(id, tmp);
    if (actual) linkSessionToWorktree(id, actual);
    const snapshot = () => ({
      rows: sessionStore
        .list({ scopes: "all", includeDeleted: true })
        .map(({ id }) => id)
        .sort(),
      live: claudeSdkStore
        .list()
        .map(({ id }) => id)
        .sort(),
      records: readdirSync(CLAUDE_SDK_STORE_DIR).sort(),
    });
    const before = snapshot();
    await assert.rejects(
      claudeSdkStore.forkSession(id, { ...cut, expectedWorktreeId: expected }),
      CheckoutEdgeChangedError,
    );
    assert.deepEqual(seamCalls.fork, []);
    assert.deepEqual(seamCalls.queries, []);
    assert.deepEqual(seamCalls.deletes, []);
    assert.deepEqual(snapshot(), before);
  },
);

test("the Claude store forks when the expected edge matches", async () => {
  const id = "claude-edge-match";
  const cut = storedCut(id, tmp);
  linkSessionToWorktree(id, checkedEdge);
  assert.ok(
    await claudeSdkStore.forkSession(id, {
      ...cut,
      expectedWorktreeId: checkedEdge,
    }),
  );
  assert.equal(seamCalls.fork.length, 1);
});

test("the Claude store uses app cwd for an unlinked cut and its compensation", async () => {
  const id = "fork-removed-cwd";
  const edge = "wt-removed-cwd";
  const cwd = join(tmp, "dead-checkout");
  const cut = storedCut(id, cwd);
  insertWorktree({
    id: edge,
    projectId: "fixture",
    mainRepoRoot: tmp,
    path: cwd,
    branch: edge,
    baseBranch: "main",
    baseCommit: "0".repeat(40),
    status: "active",
    mergeStateJson: null,
    branchCleanupOid: null,
    createdAt: 1,
    updatedAt: 1,
    removedAt: null,
  });
  linkSessionToWorktree(id, edge);
  markWorktreeRemovedForTests(edge);
  const fork = () =>
    claudeSdkStore.forkSession(id, {
      ...cut,
      expectedWorktreeId: edge,
      unlinked: true,
    });
  const child = await fork();
  assert.equal(child.cwd, CWD);
  assert.equal(seamCalls.fork[0]?.options.dir, CWD);
  const failure = new Error("injected pre-registration failure");
  seamCalls.forkedProviderSessionId = randomUUID();
  const copy = vi
    .spyOn(sessionRuntime, "forkLog")
    .mockImplementationOnce(() => {
      throw failure;
    });
  try {
    await assert.rejects(fork(), failure);
  } finally {
    copy.mockRestore();
  }
  assert.equal(seamCalls.fork[1]?.options.dir, CWD);
  assert.deepEqual(seamCalls.deleteDirs, [CWD]);
});

test("forking refuses a session that has never run", async () => {
  claudeSdkStore.setSeam(() => Promise.resolve(seamOf([])));
  claudeSdkStore.acquire("never-ran", { agentType: "workshop" });
  await assert.rejects(
    () =>
      claudeSdkStore.forkSession("never-ran", {
        anchor: "native-last",
        keepThroughEntryId: "whatever",
        forkOrigin: { harness: "claude-sdk", parentSessionId: "never-ran" },
      }),
    /never run/,
    "no provider session means there is no transcript to cut",
  );
});

test("a fork inherits its parent's scope instead of landing in the user's", async () => {
  // An internal parent (Task-492): the child of a session the user's sidebar
  // never shows must not become a session it does.
  installSeam();
  const parent = claudeSdkStore.acquire("fork-scope-parent", {
    agentType: "workshop",
    modelId: "sonnet",
    scope: "internal",
  });
  sessionRuntime.createSession(
    "fork-scope-parent",
    parent.createRuntimeAdapter(),
  );
  await sessionRuntime.prompt("fork-scope-parent", "first");
  const anchor = sessionRuntime
    .get("fork-scope-parent")!
    .clientTimeline()
    .find((entry) => entry.type === "message" && entry.role === "assistant")!;

  const child = await claudeSdkStore.forkSession("fork-scope-parent", {
    anchor: "native-last",
    keepThroughEntryId: anchor.id,
    forkOrigin: {
      harness: "claude-sdk",
      parentSessionId: "fork-scope-parent",
      parentEntryId: anchor.id,
      position: "at",
    },
  });

  assert.equal(sessionStore.get(child.id)?.scope, "internal");
  assert.equal(
    sessionStore.liveDefaultScopeGate([child.id])(child.id),
    false,
    "the child is out of the default projection, like its parent",
  );
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});
